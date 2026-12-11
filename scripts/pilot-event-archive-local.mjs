// Isolated synthetic-data pilot. This script never reads environment credentials
// and never opens a network connection, Vercel function or production database.
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { encodeEventKey, decodeEventKey, packCompletedEvents, restoreArchive,
  readAuthorizedArchiveRecord, pilotTableSql, sha256 } from './lib/event-archive-pilot.mjs';

const rows = 25000;
const workspace = process.cwd();
const runId = new Date().toISOString().replace(/\D/g, '');
const directory = path.resolve('.vercel', 'archive-local-pilot-' + runId);
assert(directory.startsWith(workspace + path.sep), 'Pilot must stay in this workspace');
await fs.mkdir(directory, { recursive: true });
const report = { at: new Date().toISOString(), data: 'synthetic only', local_only: true,
  production_connections: 0, vercel_invocations: 0, private_storage_requests: 0,
  production_rows_modified: 0, source_rows: rows, scenarios: [],
  limitations: ['Synthetic records cannot establish production compression ratio or total database savings',
    'Local PostgreSQL 18 WASM cannot establish PostgreSQL 17 or Vercel runtime/load',
    'Storage metadata columns/indexes below are a conservative fixture, not a fresh live schema measurement',
    'The real private-bucket, network and PostgreSQL 17 pilot remains separate'] };
let db;
const files = new Set();
const reportFile = path.join(directory, 'report.json');
const save = () => fs.writeFile(reportFile, JSON.stringify(report, null, 2));
await save();
const hash = text => createHash('sha512').update(text).digest();
const percent = (before, after) => +(100 * (1 - after / before)).toFixed(2);
const pageIds = Array.from({ length: 8 }, (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`);
const tenantByPage = new Map(pageIds.map((id, i) => [id, `00000000-0000-4000-9000-${String(1 + i % 2).padStart(12, '0')}`]));
const fixtureSql = `
 CREATE SCHEMA storage;
 CREATE TABLE storage.buckets(id text PRIMARY KEY,name text NOT NULL UNIQUE,owner uuid,created_at timestamptz,
   updated_at timestamptz,public boolean NOT NULL,file_size_limit bigint,allowed_mime_types text[],owner_id text);
 CREATE TABLE storage.objects(id uuid PRIMARY KEY,bucket_id text NOT NULL,name text NOT NULL,owner uuid,
   created_at timestamptz,updated_at timestamptz,last_accessed_at timestamptz,metadata jsonb,
   path_tokens text[] GENERATED ALWAYS AS(string_to_array(name,'/')) STORED,version text,owner_id text,
   user_metadata jsonb,archived_at timestamptz,is_delete_marker boolean,is_versioned boolean,UNIQUE(bucket_id,name));
 CREATE INDEX ON storage.objects(bucket_id);
 CREATE INDEX ON storage.objects(name text_pattern_ops);
 CREATE INDEX ON storage.objects(bucket_id,name text_pattern_ops);
 CREATE INDEX ON storage.objects(updated_at);
 CREATE TABLE public.veo_event_inbox(event_key text PRIMARY KEY,page_id uuid NOT NULL,occurred_at timestamptz NOT NULL,
   payload jsonb NOT NULL,status text NOT NULL,attempts integer NOT NULL,lease_until timestamptz,last_error text,
   next_attempt_at timestamptz,received_at timestamptz NOT NULL,conversation_key text);
 CREATE INDEX veo_events_conversation_pending ON public.veo_event_inbox(conversation_key,received_at,event_key) WHERE status<>'done';
 CREATE INDEX veo_event_retention_due ON public.veo_event_inbox(received_at) WHERE status='done' AND payload<>'{}'::jsonb;
 CREATE INDEX veo_event_profile_sources ON public.veo_event_inbox(page_id,coalesce(payload#>>'{entry,0,messaging,0,sender,id}',payload#>>'{entry,0,standby,0,sender,id}'))
   WHERE coalesce(payload#>>'{entry,0,messaging,0,message,text}',payload#>>'{entry,0,standby,0,message,text}') IS NOT NULL;
 CREATE INDEX veo_events_waiting_customers ON public.veo_event_inbox(conversation_key,received_at)
   WHERE status<>'done' AND (payload#>>'{entry,0,messaging,0,message,text}') IS NOT NULL;
`;
function generateRows(retiredPercent) {
  return Array.from({ length: rows }, (_, i) => {
    const page = i % 8, fbId = String(1000000000000000n + BigInt(page)), client = String(2000000000000000n + BigInt(i % 1300));
    const channel = i % 101 === 0 ? 'changes' : i % 19 === 0 ? 'standby' : 'messaging';
    const mid = 'm_' + hash('message-' + i).toString('base64url');
    const tail = channel === 'changes' ? sha256(Buffer.from('change-' + i)) : mid;
    const eventKey = i % 211 === 0 ? 'future-format:exact:' + mid : fbId + ':' + channel + ':' + tail;
    const retired = i % 100 < retiredPercent;
    const at = new Date(Date.UTC(2026, 10, 1) + i * 73000).toISOString().replace('.000Z', '.123456+00:00');
    const payload = retired ? {} : { object: 'page', entry: [{ id: fbId, time: 1793494800000 + i * 73000,
      [channel]: [{ sender: { id: client }, recipient: { id: fbId }, timestamp: 1793494800000 + i * 73000,
        message: { mid, text: 'Synthetic customer inquiry ' + (i % 71) + ': please send the package details and delivery timeline.',
          metadata: hash('metadata-' + (i % 90)).subarray(0, 16).toString('hex') } }] }] };
    return JSON.stringify({ event_key: eventKey, page_id: pageIds[page], occurred_at: at, payload,
      status: 'done', attempts: i % 17 === 0 ? 2 : 1, lease_until: null, last_error: null,
      next_attempt_at: at, received_at: at, conversation_key: null });
  });
}
async function sizes() {
  const names = ['pilot_event_base', 'pilot_manifest', 'pilot_replay_text', 'pilot_replay_binary', 'pilot_replay_compact', 'pilot_object_metadata', 'pilot_bucket_metadata'];
  const result = [];
  for (const name of names) result.push({ name, ...(await db.query('SELECT pg_table_size($1::regclass)::text table_bytes,pg_indexes_size($1::regclass)::text index_bytes,pg_total_relation_size($1::regclass)::text total_bytes', ['pg_temp.' + name])).rows[0] });
  return result;
}
async function rollbackChecks(chunk, source) {
  await db.exec('CREATE TEMP TABLE pilot_transition_source AS SELECT * FROM pg_temp.pilot_event_base WITH NO DATA');
  await db.query('INSERT INTO pg_temp.pilot_transition_source SELECT * FROM json_populate_recordset(NULL::pg_temp.pilot_transition_source,$1::json)', ['[' + source.join(',') + ']']);
  const key = chunk.records[0].data.event_key;
  await db.exec('BEGIN');
  await db.query('DELETE FROM pg_temp.pilot_transition_source WHERE event_key=$1', [key]);
  await db.exec('ROLLBACK');
  assert.equal((await db.query('SELECT count(*)::int n FROM pg_temp.pilot_transition_source WHERE event_key=$1', [key])).rows[0].n, 1);
  // Simulate a requeue before retirement: exact comparison detects the change.
  await db.query("UPDATE pg_temp.pilot_transition_source SET status='queued' WHERE event_key=$1", [key]);
  const changed = (await db.query('SELECT row_to_json(i)::text record_text FROM pg_temp.pilot_transition_source i WHERE event_key=$1', [key])).rows[0].record_text;
  assert(changed !== chunk.records[0].text, 'A changed source must fail exact retirement precondition');
  assert.equal(JSON.parse(changed).status, 'queued');
  await db.exec('DROP TABLE pg_temp.pilot_transition_source');
}
try {
  db = await PGlite.create();
  report.local_version = (await db.query('SELECT version() version')).rows[0].version;
  await db.exec(fixtureSql);
  for (const retiredPercent of [58, 100]) {
    const scenario = { retired_payload_percent: retiredPercent, source_rows: rows, completed: false };
    report.scenarios.push(scenario);
    console.log(JSON.stringify({ stage: 'local_scenario', retired_payload_percent: retiredPercent, rows }));
    await db.exec(pilotTableSql);
    const generated = generateRows(retiredPercent), importStart = performance.now();
    const importTimes = [];
    for (let offset = 0; offset < generated.length; offset += 250) {
      const start = performance.now();
      await db.query('INSERT INTO pg_temp.pilot_event_base SELECT * FROM json_populate_recordset(NULL::pg_temp.pilot_event_base,$1::json)', ['[' + generated.slice(offset, offset + 250).join(',') + ']']);
      importTimes.push(performance.now() - start);
    }
    scenario.local_baseline_import_ms = +(performance.now() - importStart).toFixed(2);
    scenario.max_local_250_row_insert_ms = +Math.max(...importTimes).toFixed(2);
    const canonical = (await db.query('SELECT row_to_json(i)::text record_text FROM pg_temp.pilot_event_base i')).rows.map(row => row.record_text);
    const start = performance.now(), packed = await packCompletedEvents(canonical, tenantByPage);
    assert.equal(packed.oversize, 0);
    scenario.local_pack_and_compress_ms = +(performance.now() - start).toFixed(2);
    scenario.chunks = packed.chunks.length;
    scenario.raw_archive_bytes = packed.chunks.reduce((n, c) => n + c.raw.length, 0);
    scenario.gzip_bytes = packed.chunks.reduce((n, c) => n + c.compressed.length, 0);
    scenario.serialized_json_reduction_percent = percent(scenario.raw_archive_bytes, scenario.gzip_bytes);
    const keyByArchive = new Map(),keyByNumber=new Map();
    let restoredRows = 0, keyBytes = 0, binaryBytes = 0, fallbackRows = 0, restoreMs = 0;
    const bucket = 'isolated-archive-pilot';
    await db.query(`INSERT INTO pg_temp.pilot_bucket_metadata(id,name,public,file_size_limit,allowed_mime_types)
      VALUES($1,$1,false,262144,ARRAY['application/gzip'])`, [bucket]);
    for (const chunk of packed.chunks) {
      const m = chunk.manifest, file = path.join(directory, m.id + '.gz');
      assert(path.dirname(file) === directory, 'Archive path escapes pilot directory');
      files.add(file);
      await fs.writeFile(file, chunk.compressed, { flag: 'wx' });
      const readback = await fs.readFile(file), restoreStart = performance.now();
      const restored = await restoreArchive(readback, m);
      assert(restored.raw.equals(chunk.raw), 'File readback changed archive bytes');
      restoredRows += restored.records.length; restoreMs += performance.now() - restoreStart;
      const scope = { tenantId: m.tenant_id, pageIds: new Set([m.page_id]), authorizeRecord: () => true };
      const pointer = { archive_id: m.id, ordinal: 0, event_key: chunk.records[0].data.event_key };
      assert(await readAuthorizedArchiveRecord(readback, m, pointer, scope) === chunk.records[0].text);
      await assert.rejects(readAuthorizedArchiveRecord(readback, m, pointer, { ...scope, authorizeRecord: () => false }));
      const archiveNumber=(await db.query(`INSERT INTO pg_temp.pilot_manifest(id,tenant_id,page_id,bucket,object_path,codec,row_count,raw_bytes,compressed_bytes,raw_sha256,first_at,last_at)
        VALUES($1,$2,$3,$4,$5,1,$6,$7,$8,$9,$10,$11) RETURNING archive_number`, [m.id, m.tenant_id, m.page_id, bucket, path.basename(file), m.row_count,
        m.raw_bytes, m.compressed_bytes, Buffer.from(m.sha256, 'hex'), m.first_at, m.last_at])).rows[0].archive_number;
      const textRows = [], binaryRows = [],compactRows=[];
      for (let ordinal = 0; ordinal < chunk.records.length; ordinal++) {
        const key = chunk.records[ordinal].data.event_key, encoded = encodeEventKey(key);
        assert(decodeEventKey(encoded) === key, 'Lossless ID codec mismatch');
        keyBytes += Buffer.byteLength(key); binaryBytes += encoded.length; fallbackRows += Number(encoded[0] === 0);
        textRows.push({ event_key: key, archive_id: m.id, ordinal });
        binaryRows.push({ event_key: '\\x' + encoded.toString('hex'), archive_id: m.id, ordinal });
        compactRows.push({event_key:'\\x'+encoded.toString('hex'),archive_number:archiveNumber,ordinal});
      }
      keyByArchive.set(m.id, chunk.records.map(row => row.data.event_key));
      keyByNumber.set(archiveNumber,chunk.records.map(row=>row.data.event_key));
      await db.query('INSERT INTO pg_temp.pilot_replay_text SELECT * FROM json_populate_recordset(NULL::pg_temp.pilot_replay_text,$1::json)', [JSON.stringify(textRows)]);
      await db.query('INSERT INTO pg_temp.pilot_replay_binary SELECT * FROM json_populate_recordset(NULL::pg_temp.pilot_replay_binary,$1::json)', [JSON.stringify(binaryRows)]);
      await db.query('INSERT INTO pg_temp.pilot_replay_compact SELECT * FROM json_populate_recordset(NULL::pg_temp.pilot_replay_compact,$1::json)',[JSON.stringify(compactRows)]);
      const duplicates = await db.query('INSERT INTO pg_temp.pilot_replay_binary SELECT * FROM json_populate_recordset(NULL::pg_temp.pilot_replay_binary,$1::json) ON CONFLICT(event_key) DO NOTHING RETURNING event_key', [JSON.stringify(binaryRows)]);
      assert.equal(duplicates.rows.length, 0, 'A retry inserted duplicate replay keys');
      const compactDuplicates=await db.query('INSERT INTO pg_temp.pilot_replay_compact SELECT * FROM json_populate_recordset(NULL::pg_temp.pilot_replay_compact,$1::json) ON CONFLICT(event_key) DO NOTHING RETURNING event_key',[JSON.stringify(compactRows)]);
      assert.equal(compactDuplicates.rows.length,0,'A retry inserted duplicate compact keys');
      await db.query(`INSERT INTO pg_temp.pilot_object_metadata(id,bucket_id,name,metadata,version,user_metadata,created_at,updated_at)
        VALUES($1,$2,$3,$4::jsonb,$5,'{}',now(),now())`, [randomUUID(), bucket, path.basename(file), JSON.stringify({ size: readback.length,
          mimetype: 'application/gzip', eTag: sha256(readback), cacheControl: '0', lastModified: report.at }), randomUUID()]);
      if(keyByArchive.size%8===0) {scenario.chunks_verified=keyByArchive.size;scenario.rows_verified=restoredRows;await save();}
    }
    const pointers = (await db.query('SELECT event_key,archive_id,ordinal FROM pg_temp.pilot_replay_binary')).rows;
    assert.equal(pointers.length, rows);
    for (const p of pointers) assert(decodeEventKey(p.event_key) === keyByArchive.get(p.archive_id)[p.ordinal], 'Stored replay pointer differs');
    const compactPointers=(await db.query('SELECT event_key,archive_number,ordinal FROM pg_temp.pilot_replay_compact')).rows;
    assert.equal(compactPointers.length,rows);
    for(const p of compactPointers) assert(decodeEventKey(p.event_key)===keyByNumber.get(p.archive_number)[p.ordinal],'Stored compact pointer differs');
    const firstNumber=compactPointers[0].archive_number,firstOrdinal=compactPointers[0].ordinal;
    await assert.rejects(db.query('INSERT INTO pg_temp.pilot_replay_compact VALUES($1,$2,$3)',
      [encodeEventKey('another-exact-key'),firstNumber,firstOrdinal]),error=>error.code==='23505');
    assert.equal(restoredRows, rows);
    await rollbackChecks(packed.chunks[0], canonical.slice(0, 500));
    scenario.verification = { file_restore_rows: restoredRows, every_original_byte_verified: true,
      every_stored_key_pointer_verified: true, all_duplicate_retries_added_zero_rows: true,
      denied_record_access_verified: true, transaction_rollback_preserves_source: true, changed_source_retirement_refused: true,
      every_compact_pointer_verified:true,duplicate_compact_ordinal_rejected:true };
    scenario.local_decompress_and_verify_ms = +restoreMs.toFixed(2);
    scenario.key_codec = { original_bytes: keyBytes, binary_bytes: binaryBytes, fallback_rows: fallbackRows,
      reduction_percent: percent(keyBytes, binaryBytes) };
    scenario.relations = await sizes();
    const size = name => Number(scenario.relations.find(row => row.name === name).total_bytes);
    const overhead = size('pilot_manifest') + size('pilot_object_metadata') + size('pilot_bucket_metadata');
    const baseline = size('pilot_event_base'), textCandidate = size('pilot_replay_text') + overhead,
      binaryCandidate = size('pilot_replay_binary') + overhead,compactCandidate=size('pilot_replay_compact')+overhead;
    scenario.storage = { baseline_table_and_indexes_bytes: baseline, manifest_and_storage_metadata_bytes: overhead,
      text_ledger_candidate_database_bytes: textCandidate, binary_ledger_candidate_database_bytes: binaryCandidate,
      compact_pointer_candidate_database_bytes:compactCandidate,
      text_ledger_database_reduction_percent: percent(baseline, textCandidate),
      binary_ledger_database_reduction_percent: percent(baseline, binaryCandidate), separate_archive_file_bytes: scenario.gzip_bytes,
      compact_pointer_database_reduction_percent:percent(baseline,compactCandidate),
      compact_pointer_database_and_archive_reduction_percent:percent(baseline,compactCandidate+scenario.gzip_bytes),
      total_database_and_archive_reduction_percent: percent(baseline, binaryCandidate + scenario.gzip_bytes),
      includes: 'All replay ledger indexes, pointer uniqueness, manifests, fixture object metadata and indexes, fixture bucket metadata',
      excludes: 'Active queue, backup copies, migration overlap/WAL and physical source reclamation' };
    await db.exec('DROP TABLE pg_temp.pilot_replay_text,pg_temp.pilot_replay_binary,pg_temp.pilot_replay_compact,pg_temp.pilot_manifest,pg_temp.pilot_object_metadata,pg_temp.pilot_bucket_metadata,pg_temp.pilot_event_base');
    for (const file of files) { await fs.unlink(file); files.delete(file); }
    scenario.completed = true;
    await save();
    console.log(JSON.stringify({ retired_payload_percent: retiredPercent, storage: scenario.storage, verification: scenario.verification }));
  }
  report.passed = report.scenarios.every(s => s.completed);
} catch (error) {
  report.passed = false; report.error = { name: error.name, code: error.code, message: error.message }; process.exitCode = 1;
} finally {
  for (const file of files) { assert(path.dirname(file) === directory); await fs.unlink(file).catch(() => {}); }
  await db?.close();
  report.synthetic_archive_files_removed = !(await fs.readdir(directory)).some(file => file.endsWith('.gz'));
  report.finished_at = new Date().toISOString(); await save();
  console.log(JSON.stringify({ passed: report.passed, report: reportFile, production_connections: 0,
    vercel_invocations: 0, archive_files_removed: report.synthetic_archive_files_removed }));
}
