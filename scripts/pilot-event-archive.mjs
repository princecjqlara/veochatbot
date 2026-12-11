// Copy-only PostgreSQL 17 / real private Storage pilot. No source UPDATE/DELETE,
// application deployment, permanent archive tables, or live ingestion changes.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { parseEnv } from 'node:util';
import pg from 'pg';
import { createClient } from '@supabase/supabase-js';
import { assertProjectCredentials, sqlIdentifier } from './lib/database-migration-safety.mjs';
import { encodeEventKey, decodeEventKey, packCompletedEvents, restoreArchive,
  readAuthorizedArchiveRecord, sha256, pilotTableSql } from './lib/event-archive-pilot.mjs';

assert(process.argv[2] === 'run', 'Usage: node scripts/pilot-event-archive.mjs run');
const env = parseEnv(fs.readFileSync('.env.local', 'utf8'));
const project = 'mjuluaqrvbnycisnarzi';
const target = assertProjectCredentials(env, project);
assert(env.DATABASE_POOLER_URL_5432, 'Session pooler is required for temporary tables');
const runId = new Date().toISOString().replace(/\D/g, '') + '-' + randomBytes(3).toString('hex');
const directory = '.vercel/archive-pilot-' + runId;
fs.mkdirSync(directory, { recursive: true });
const bucket = 'veo-archive-pilot-' + runId;
const report = { at: new Date().toISOString(), run_id: runId, project, copy_only: true,
  production_event_rows_modified: 0, customer_messages_sent: 0, vercel_pilot_invocations: 0,
  raw_records_persisted_locally: 0, temporary_tables_removed: false, bucket_removed: false,
  bucket, queries: [], storage_requests: [], health: [], canaries: {}, chunks: [] };
const db = new pg.Client({ connectionString: target.connectionString,
  ssl: { rejectUnauthorized: false }, application_name: 'veo-copy-only-archive-pilot',
  connectionTimeoutMillis: 8000, query_timeout: 4500 });
db.on('error', () => {});
const api = createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY,
  { auth: { persistSession: false, autoRefreshToken: false }, global: {
    fetch: (url, options) => fetch(url, { ...options, signal: AbortSignal.timeout(10000) }) } });
const ownedPaths = [];
const deadline = Date.now() + 180000;
let connected = false, bucketCreated = false, tablesCreated = false, bucketAttempted = false,
  stage = 'connect', chunks = [], sample = [];
const temps = ['pilot_replay_text', 'pilot_replay_binary', 'pilot_replay_compact', 'pilot_object_metadata', 'pilot_bucket_metadata', 'pilot_event_base', 'pilot_manifest'];
const save = () => fs.writeFileSync(directory + '/report.json', JSON.stringify(report, null, 2));
const progress = value => { stage = value; console.log(JSON.stringify({ stage })); save(); };
async function query(name, sql, values) {
  const start = performance.now();
  try {
    const result = await db.query(sql, values);
    report.queries.push({ name, ms: +(performance.now() - start).toFixed(2) });
    return result;
  } catch (error) {
    report.queries.push({ name, ms: +(performance.now() - start).toFixed(2), code: error.code }); throw error;
  }
}
async function readonly(name, sql, values) {
  await db.query('BEGIN READ ONLY');
  try { const result = await query(name, sql, values); await db.query('COMMIT'); return result; }
  catch (error) { await db.query('ROLLBACK'); throw error; }
}
async function capacity(label) {
  assert(Date.now()<deadline,'DEFER: pilot time budget reached');
  const checkpoint=(await readonly('capacity_checkpoint_'+label,`SELECT metrics_checked_at::text,metrics_ok_at::text,
    resource_metrics_at::text,resource_paused_until::text,
    extract(epoch FROM clock_timestamp()-resource_metrics_at)::float8 resource_age_seconds,
    extract(epoch FROM clock_timestamp()-metrics_ok_at)::float8 disk_age_seconds,
    metrics_checked_at=metrics_ok_at successful_check
    FROM app_private.veo_storage_state WHERE singleton`)).rows[0];
  report.last_capacity_checkpoint={label,...checkpoint};
  assert(checkpoint&&checkpoint.resource_age_seconds!==null&&checkpoint.disk_age_seconds!==null
    &&checkpoint.resource_age_seconds>=-10&&checkpoint.resource_age_seconds<90
    &&checkpoint.disk_age_seconds>=-10&&checkpoint.disk_age_seconds<90&&checkpoint.successful_check===true,
    'DEFER: current successful host monitoring required');
  const h = (await readonly('health_' + label, 'SELECT veo_storage_status() health')).rows[0].health;
  report.health.push({ label, ...h });
  assert(h.metrics_fresh && h.resource_metrics_fresh && h.resource_pressure === false, 'DEFER: fresh healthy host required');
  assert(Date.now() - Date.parse(h.resource_metrics_at) < 90000, 'DEFER: current resource metrics required');
  assert(h.resources.memory_available_bytes >= 96 * 1048576 && h.resources.load_5m < h.resources.cpu_count * 1.25,
    'DEFER: memory/CPU headroom required');
  assert(h.disk_available_bytes > 536870912 + 32 * 1048576, 'DEFER: physical disk reserve required');
  return h;
}
async function shadowWrite(name, sql, values) {
  assert(Date.now()<deadline,'DEFER: pilot time budget reached');
  await db.query('BEGIN');
  try {
    const held = (await db.query("SELECT pg_try_advisory_xact_lock(hashtextextended('veo-heavy-background-capacity',0)) held")).rows[0].held;
    assert(held, 'DEFER: background maintenance capacity busy');
    const result = await query(name, sql, values); await db.query('COMMIT'); return result;
  } catch (error) { await db.query('ROLLBACK'); throw error; }
}
async function storage(name, operation, allowError = false) {
  if(!name.startsWith('remove_')) assert(Date.now()<deadline,'DEFER: pilot time budget reached');
  const start = performance.now(), result = await operation();
  report.storage_requests.push({ name, ms: +(performance.now() - start).toFixed(2),
    status: result.error ? String(result.error.statusCode || result.error.status || 'error') : 'ok' });
  if (!allowError) assert(!result.error, 'Storage operation failed: ' + name);
  return result;
}
async function canaries(label, iterations = 7) {
  const keys = sample.slice(0, 12).map(text => JSON.parse(text).event_key), times = [];
  for (let i = 0; i < iterations; i++) {
    const start = performance.now();
    const count = (await readonly('indexed_source_canary_' + label,
      'SELECT count(*)::int n FROM public.veo_event_inbox WHERE event_key=ANY($1::text[])', [keys])).rows[0].n;
    assert.equal(count, keys.length, 'Source identity disappeared during pilot');
    times.push(performance.now() - start);
  }
  times.sort((a,b)=>a-b);
  report.canaries[label] = { queries: iterations, total_transaction_p50_ms: +times[Math.floor(times.length * .5)].toFixed(2),
    total_transaction_p95_ms: +times[Math.ceil(times.length * .95) - 1].toFixed(2) };
}
async function protectedState() {
  const state = (await readonly('source_structure', `SELECT jsonb_build_object(
    'heaps',(SELECT jsonb_agg(jsonb_build_array(c.relname,c.relfilenode) ORDER BY c.relname)
      FROM pg_class c WHERE c.oid IN('public.veo_event_inbox'::regclass,'public.veo_calendar_messages'::regclass)),
    'indexes',(SELECT jsonb_agg(pg_get_indexdef(i.indexrelid) ORDER BY i.indexrelid) FROM pg_index i
      WHERE i.indrelid IN('public.veo_event_inbox'::regclass,'public.veo_calendar_messages'::regclass)),
    'triggers',(SELECT jsonb_agg(pg_get_triggerdef(t.oid) ORDER BY t.oid) FROM pg_trigger t
      WHERE t.tgrelid IN('public.veo_event_inbox'::regclass,'public.veo_calendar_messages'::regclass)),
    'functions',(SELECT jsonb_agg(pg_get_functiondef(p.oid) ORDER BY p.oid) FROM pg_proc p
      JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public'
      AND p.proname IN('veo_ingest_event','veo_claim_events','veo_calendar_capture_message','veo_storage_maintenance'))
    ) state`)).rows[0].state;
  return sha256(JSON.stringify(state));
}
try {
  await db.connect(); connected = true;
  await db.query("SET statement_timeout='2500ms';SET lock_timeout='200ms';SET idle_in_transaction_session_timeout='5s';SET work_mem='1MB';SET maintenance_work_mem='4MB';SET max_parallel_workers_per_gather=0;SET max_parallel_maintenance_workers=0;SET jit=off;SET temp_buffers='2MB';SET timezone='UTC'");
  stage = 'capacity_preflight';
  report.before = await capacity('before');
  report.production_version = (await readonly('version', 'SHOW server_version')).rows[0].server_version;
  assert(report.production_version.startsWith('17.'), 'Pilot requires expected production PostgreSQL 17');
  const policies = (await readonly('storage_access_policies', "SELECT policyname FROM pg_policies WHERE schemaname='storage' AND tablename IN('objects','buckets')")).rows;
  assert.equal(policies.length, 0, 'Review existing Storage policies before copying private records');
  const beforeDefinition = await protectedState();
  const statsSql = `SELECT xact_commit,xact_rollback,temp_bytes,deadlocks,blk_read_time,blk_write_time
    FROM pg_stat_database WHERE datname=current_database()`;
  report.stats_before = (await readonly('stats_before', statsSql)).rows[0];
  progress('bounded_sample');
  const sampleSql = `SELECT row_to_json(i)::text record_text FROM public.veo_event_inbox i
    TABLESAMPLE SYSTEM (0.8) REPEATABLE (409) WHERE status='done' LIMIT 3000`;
  const plan = (await readonly('sample_plan', 'EXPLAIN (FORMAT JSON) ' + sampleSql)).rows[0]['QUERY PLAN'][0].Plan;
  const nodes = []; const inspect = node => { nodes.push(node['Node Type']); (node.Plans || []).forEach(inspect); }; inspect(plan);
  assert(nodes.every(node => ['Limit', 'Sample Scan'].includes(node)), 'Refuse an unbounded/spilling sample plan');
  sample = (await readonly('source_sample', sampleSql)).rows.map(row => row.record_text);
  assert(sample.length >= 1000 && sample.reduce((n,text)=>n+Buffer.byteLength(text),0) <= 4*1048576, 'Sample outside pilot limits');
  const pageIds = [...new Set(sample.map(text => JSON.parse(text).page_id))];
  const pageRows = (await readonly('sample_tenancy', 'SELECT id,veo_tenant_id FROM public.pages WHERE id=ANY($1::uuid[])', [pageIds])).rows;
  const tenantByPage = new Map(pageRows.map(row => [row.id, row.veo_tenant_id]));
  const packStart = performance.now(), packed = await packCompletedEvents(sample, tenantByPage);
  chunks = packed.chunks;
  assert.equal(packed.oversize, 0, 'Oversized records need a separate pilot');
  assert(chunks.length <= 24, 'Too many small archive files for this pilot');
  report.sample_rows = sample.length;
  report.retired_rows = sample.filter(text => Object.keys(JSON.parse(text).payload).length === 0).length;
  report.local_compress_ms = +(performance.now()-packStart).toFixed(2);
  report.uncompressed_bytes = chunks.reduce((n,c)=>n+c.raw.length,0);
  report.compressed_bytes = chunks.reduce((n,c)=>n+c.compressed.length,0);
  await canaries('before'); await capacity('before_shadow_tables');
  progress('temporary_postgres_tables');
  await shadowWrite('create_temporary_shadow_tables', pilotTableSql);
  tablesCreated = true;
  for (let offset = 0; offset < sample.length; offset += 250) {
    if (offset % 1000 === 0) await capacity('baseline_' + offset);
    await shadowWrite('copy_baseline_250', 'INSERT INTO pg_temp.pilot_event_base SELECT * FROM json_populate_recordset(NULL::pg_temp.pilot_event_base,$1::json)',
      ['[' + sample.slice(offset,offset+250).join(',') + ']']);
  }
  const baselineRestored = (await query('baseline_value_preservation', 'SELECT row_to_json(i)::text record_text FROM pg_temp.pilot_event_base i')).rows.map(row=>row.record_text);
  const baselineSet=new Set(baselineRestored);
  assert(baselineRestored.length===sample.length&&sample.every(text=>baselineSet.has(text)), 'Temporary baseline values differ');
  assert.equal((await readonly('verify_new_bucket_name', 'SELECT count(*)::int n FROM storage.buckets WHERE id=$1',[bucket])).rows[0].n,0,'Pilot bucket already exists');
  bucketAttempted = true;
  const created = await storage('create_private_bucket', ()=>api.storage.createBucket(bucket,
    { public:false,fileSizeLimit:262144,allowedMimeTypes:['application/gzip','application/octet-stream'] }));
  bucketCreated = true; report.bucket_created = true; save();
  assert(created.data, 'Private test bucket was not created');
  // Establish access boundaries with synthetic bytes before uploading records.
  ownedPaths.push('access-probe.bin'); report.owned_paths = ownedPaths; save();
  await storage('upload_access_probe', ()=>api.storage.from(bucket).upload('access-probe.bin', randomBytes(32),
    {contentType:'application/octet-stream',upsert:false,cacheControl:'0'}));
  for (const [name,route,headers] of [
    ['public','/storage/v1/object/public/'+bucket+'/access-probe.bin',{}],
    ['anonymous','/storage/v1/object/authenticated/'+bucket+'/access-probe.bin',
      {apikey:env.NEXT_PUBLIC_SUPABASE_ANON_KEY,Authorization:'Bearer '+env.NEXT_PUBLIC_SUPABASE_ANON_KEY}]]) {
    const response = await fetch(env.NEXT_PUBLIC_SUPABASE_URL+route,{headers,signal:AbortSignal.timeout(8000),cache:'no-store'});
    await response.arrayBuffer();
    report.storage_requests.push({name:'deny_'+name,status:response.status});
    assert(!response.ok, 'Private archive readable without service authorization');
  }
  await db.query('BEGIN READ ONLY');
  try {
    await db.query('SET LOCAL ROLE authenticated');
    const visible = (await query('deny_authenticated_role', 'SELECT count(*)::int n FROM storage.objects WHERE bucket_id=$1',[bucket])).rows[0].n;
    assert.equal(visible,0,'Authenticated role can see private archive metadata');
  } finally { await db.query('ROLLBACK'); }
  report.private_access_verified_before_data_upload = true;
  progress('private_upload_restore_and_compact_ids');
  let encodedBytes=0, originalKeyBytes=0, fallback=0, roundtrips=0;
  const chunkByNumber=new Map();
  for (let index=0;index<chunks.length;index++) {
    if (index%2===0) await capacity('archive_'+index);
    const chunk=chunks[index],m=chunk.manifest,path=m.id+'.jsonl.gz';
    ownedPaths.push(path); report.owned_paths=ownedPaths; save();
    await storage('upload_archive',()=>api.storage.from(bucket).upload(path,chunk.compressed,
      {contentType:'application/gzip',upsert:false,cacheControl:'0'}));
    const file=await storage('download_archive',()=>api.storage.from(bucket).download(path));
    const bytes=Buffer.from(await file.data.arrayBuffer()),restored=await restoreArchive(bytes,m);
    assert(restored.raw.equals(chunk.raw),'Downloaded archive bytes differ');
    const pointer={archive_id:m.id,ordinal:0,event_key:chunk.records[0].data.event_key};
    const authorized=await readAuthorizedArchiveRecord(bytes,m,pointer,{tenantId:m.tenant_id,pageIds:new Set([m.page_id]),authorizeRecord:()=>true});
    assert(authorized===chunk.records[0].text,'Authorized archive record differs');
    await assert.rejects(readAuthorizedArchiveRecord(bytes,m,pointer,{tenantId:randomUUID(),pageIds:new Set([m.page_id]),authorizeRecord:()=>true}));
    const altered=Buffer.from(bytes);altered[Math.min(12,altered.length-1)]^=0xff;
    await assert.rejects(restoreArchive(altered,m));
    const archiveNumber=(await shadowWrite('insert_manifest',`INSERT INTO pg_temp.pilot_manifest
      (id,tenant_id,page_id,bucket,object_path,codec,row_count,raw_bytes,compressed_bytes,raw_sha256,first_at,last_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING archive_number`,
      [m.id,m.tenant_id,m.page_id,bucket,path,m.codec,m.row_count,m.raw_bytes,m.compressed_bytes,Buffer.from(m.sha256,'hex'),m.first_at,m.last_at])).rows[0].archive_number;
    chunkByNumber.set(archiveNumber,chunk);
    const textLedger=[],binaryLedger=[],compactLedger=[];
    chunk.records.forEach((row,ordinal)=>{
      const key=row.data.event_key,encoded=encodeEventKey(key);
      assert(decodeEventKey(encoded)===key,'Exact identity roundtrip differs');
      originalKeyBytes+=Buffer.byteLength(key);encodedBytes+=encoded.length;fallback+=Number(encoded[0]===0);roundtrips++;
      textLedger.push({event_key:key,archive_id:m.id,ordinal});
      binaryLedger.push({event_key:'\\x'+encoded.toString('hex'),archive_id:m.id,ordinal});
      compactLedger.push({event_key:'\\x'+encoded.toString('hex'),archive_number:archiveNumber,ordinal});
    });
    await shadowWrite('insert_exact_text_ledger', 'INSERT INTO pg_temp.pilot_replay_text SELECT * FROM json_populate_recordset(NULL::pg_temp.pilot_replay_text,$1::json)',[JSON.stringify(textLedger)]);
    await shadowWrite('insert_exact_binary_ledger','INSERT INTO pg_temp.pilot_replay_binary SELECT * FROM json_populate_recordset(NULL::pg_temp.pilot_replay_binary,$1::json)',[JSON.stringify(binaryLedger)]);
    await shadowWrite('insert_compact_pointer_ledger','INSERT INTO pg_temp.pilot_replay_compact SELECT * FROM json_populate_recordset(NULL::pg_temp.pilot_replay_compact,$1::json)',[JSON.stringify(compactLedger)]);
    const duplicate=await shadowWrite('reject_duplicate_replay','INSERT INTO pg_temp.pilot_replay_binary SELECT * FROM json_populate_recordset(NULL::pg_temp.pilot_replay_binary,$1::json) ON CONFLICT(event_key) DO NOTHING RETURNING event_key',[JSON.stringify(binaryLedger)]);
    assert.equal(duplicate.rowCount,0,'Duplicate replay marker was inserted');
    const compactDuplicate=await shadowWrite('reject_duplicate_compact_replay','INSERT INTO pg_temp.pilot_replay_compact SELECT * FROM json_populate_recordset(NULL::pg_temp.pilot_replay_compact,$1::json) ON CONFLICT(event_key) DO NOTHING RETURNING event_key',[JSON.stringify(compactLedger)]);
    assert.equal(compactDuplicate.rowCount,0,'Duplicate compact replay marker was inserted');
    report.chunks.push({rows:m.row_count,raw_bytes:m.raw_bytes,compressed_bytes:m.compressed_bytes,
      complete_restore_verified:true,corruption_rejected:true,unauthorized_record_rejected:true,duplicate_markers_inserted:duplicate.rowCount});
    save();
    if(index===Math.floor(chunks.length/2)) await canaries('during');
  }
  const first=chunks[0],firstPath=first.manifest.id+'.jsonl.gz';
  const repeat=await storage('retry_upload_without_overwrite',()=>api.storage.from(bucket).upload(firstPath,first.compressed,
    {contentType:'application/gzip',upsert:false}),true);
  assert(repeat.error,'Duplicate immutable object should not be overwritten');
  const recovered=await storage('resume_download_existing_archive',()=>api.storage.from(bucket).download(firstPath));
  assert(Buffer.from(await recovered.data.arrayBuffer()).equals(first.compressed),'Existing archive changed on retry');
  report.idempotent_upload_retry_verified=true;
  report.identity_codec={roundtrips,original_key_bytes:originalKeyBytes,encoded_key_bytes:encodedBytes,exact_utf8_fallback_rows:fallback};
  const pointers=(await query('read_back_binary_pointers','SELECT event_key,archive_id,ordinal FROM pg_temp.pilot_replay_binary')).rows;
  const byArchive=new Map(chunks.map(chunk=>[chunk.manifest.id,chunk]));
  for(const p of pointers) assert(decodeEventKey(p.event_key)===byArchive.get(p.archive_id).records[p.ordinal].data.event_key,'Stored pointer identity differs');
  assert.equal(pointers.length,sample.length);
  const compactPointers=(await query('read_back_compact_pointers','SELECT event_key,archive_number,ordinal FROM pg_temp.pilot_replay_compact')).rows;
  assert.equal(compactPointers.length,sample.length);
  for(const p of compactPointers) assert(decodeEventKey(p.event_key)===chunkByNumber.get(p.archive_number).records[p.ordinal].data.event_key,'Stored compact pointer identity differs');
  report.all_stored_pointers_verified=true;
  const columns=(await readonly('storage_column_shapes',`SELECT attname FROM pg_attribute
    WHERE attrelid='storage.objects'::regclass AND attnum>0 AND NOT attisdropped AND attgenerated='' ORDER BY attnum`)).rows.map(row=>sqlIdentifier(row.attname)).join(',');
  await shadowWrite('copy_actual_object_metadata_and_indexes',`INSERT INTO pg_temp.pilot_object_metadata(${columns})
    SELECT ${columns} FROM storage.objects WHERE bucket_id=$1 AND name<>'access-probe.bin'`,[bucket]);
  const metadataCount=(await query('metadata_count','SELECT count(*)::int n FROM pg_temp.pilot_object_metadata')).rows[0].n;
  assert.equal(metadataCount,chunks.length);
  const bucketColumns=(await readonly('bucket_column_shapes',`SELECT attname FROM pg_attribute
    WHERE attrelid='storage.buckets'::regclass AND attnum>0 AND NOT attisdropped AND attgenerated='' ORDER BY attnum`)).rows.map(row=>sqlIdentifier(row.attname)).join(',');
  await shadowWrite('copy_actual_bucket_metadata_and_indexes',`INSERT INTO pg_temp.pilot_bucket_metadata(${bucketColumns})
    SELECT ${bucketColumns} FROM storage.buckets WHERE id=$1`,[bucket]);
  report.relations=[];
  for(const name of temps) report.relations.push({name,...(await query('measure_'+name,
    'SELECT pg_table_size($1::regclass)::text table_bytes,pg_indexes_size($1::regclass)::text index_bytes,pg_total_relation_size($1::regclass)::text total_bytes',
    ['pg_temp.'+name])).rows[0]});
  const size=name=>Number(report.relations.find(row=>row.name===name).total_bytes);
  const fixed=size('pilot_manifest')+size('pilot_object_metadata')+size('pilot_bucket_metadata'),baseline=size('pilot_event_base');
  const text=size('pilot_replay_text')+fixed,binary=size('pilot_replay_binary')+fixed,compact=size('pilot_replay_compact')+fixed;
  report.net={baseline_bytes:baseline,manifest_and_object_metadata_bytes:fixed,text_candidate_bytes:text,binary_candidate_bytes:binary,
    text_database_saving_percent:+(100*(1-text/baseline)).toFixed(2),binary_database_saving_percent:+(100*(1-binary/baseline)).toFixed(2),
    compact_pointer_candidate_bytes:compact,compact_pointer_database_saving_percent:+(100*(1-compact/baseline)).toFixed(2),
    archive_file_bytes:report.compressed_bytes,includes:'Exact replay keys, pointer uniqueness, manifest search indexes and current Storage object/bucket metadata/index shapes',
    excludes:'Active queue, file backup copies, migration overlap/WAL; sample is not a production capacity guarantee'};
  report.source_structure_preserved=(await protectedState())===beforeDefinition;
  assert(report.source_structure_preserved,'A protected source structure changed');
  report.stats_after=(await readonly('stats_after',statsSql)).rows[0];
  report.acceptance={archive_restore:true,exact_replay_lookup:true,private_access:true,
    high_impact_candidate:report.net.compact_pointer_database_saving_percent>=35,
    full_migration_approved:false,remaining:'Staging ingestion integration, requeue/retention/export readers, real app authorization and load validation; physical reclaim and growth allowance'};
  report.pilot_checks_passed=true;
} catch(error) {
  report.pilot_checks_passed=false;report.error={stage,name:error.name,code:error.code,message:error.message};
  report.deferred=error.message.startsWith('DEFER:')||['57014','55P03'].includes(error.code);
  process.exitCode=1;
} finally {
  progress('cleanup_pilot_copies');
  if(connected) await db.query('ROLLBACK').catch(()=>{});
  // A network timeout can follow a successful creation. Reconcile this run's
  // previously absent random bucket before deciding that no cleanup is needed.
  if(bucketAttempted&&!bucketCreated&&connected) {
    try {bucketCreated=(await readonly('reconcile_bucket_creation','SELECT 1 FROM storage.buckets WHERE id=$1',[bucket])).rowCount===1;}
    catch(error){report.cleanup_error={message:'Could not reconcile pilot bucket creation',code:error.code};process.exitCode=1;}
  }
  if(bucketCreated) {
    try {
      if(ownedPaths.length) await storage('remove_only_this_pilot_objects',()=>api.storage.from(bucket).remove(ownedPaths));
      const remaining=(await readonly('verify_pilot_objects_removed','SELECT count(*)::int n FROM storage.objects WHERE bucket_id=$1',[bucket])).rows[0].n;
      assert.equal(remaining,0,'Pilot objects remain');
      await storage('remove_only_this_pilot_bucket',()=>api.storage.deleteBucket(bucket));report.bucket_removed=true;
    } catch(error) {report.cleanup_error={message:error.message,code:error.code};process.exitCode=1;}
  } else report.bucket_removed=true;
  if(connected) {
    try {
      if(tablesCreated) {
        await db.query('DROP TABLE IF EXISTS '+temps.map(name=>'pg_temp.'+sqlIdentifier(name)).join(','));
        const remaining=(await db.query('SELECT count(*)::int n FROM pg_class WHERE relnamespace=pg_my_temp_schema() AND relname=ANY($1::text[])',[temps])).rows[0].n;
        assert.equal(remaining,0);
      }
      report.temporary_tables_removed=true;
      if(sample.length) await canaries('after');
      if(tablesCreated||bucketAttempted) report.after=(await readonly('health_after_cleanup','SELECT veo_storage_status() health')).rows[0].health;
    } catch(error) {report.cleanup_or_final_check_error={message:error.message,code:error.code};process.exitCode=1;}
  }
  await db.end().catch(()=>{});
  report.passed=report.pilot_checks_passed===true&&report.bucket_removed&&report.temporary_tables_removed&&!report.cleanup_or_final_check_error&&!report.cleanup_error;
  report.finished_at=new Date().toISOString();save();
  console.log(JSON.stringify({passed:report.passed,deferred:report.deferred,report:directory+'/report.json',sample_rows:report.sample_rows,
    chunks:report.chunks.length,net:report.net,identity_codec:report.identity_codec,canaries:report.canaries,
    bucket_removed:report.bucket_removed,temporary_tables_removed:report.temporary_tables_removed,error:report.error}));
}
