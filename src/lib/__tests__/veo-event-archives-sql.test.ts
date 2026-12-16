import { beforeAll, afterAll, it, expect } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
import { encodeEventKey, packCompletedEvents, restoreArchive, sha256 } from '../veo-event-archive-codec.mjs';
import { runEventArchive, readEventArchiveRecord } from '../veo-event-archive-worker.mjs';

let db: PGlite;
const page='00000000-0000-4000-8000-000000000001',tenant='00000000-0000-4000-8000-000000000002';
const owner='00000000-0000-4000-8000-000000000003',other='00000000-0000-4000-8000-000000000004';
const read=async(sql:string,args:any[]=[]) => (await db.query<any>(sql,args)).rows;
async function isolated(work:()=>Promise<void>) {await db.exec('BEGIN');try{await work();}finally{await db.exec('ROLLBACK');}}
async function start(){
 await db.exec("UPDATE app_private.veo_event_archive_control SET enabled=true,backup_verified_at=now(),backup_reference='fixture'");
 return (await read('SELECT veo_event_archive_begin(true) token'))[0].token;
}
async function event(key='123:messaging:m_YWJj',status='done',payload:any={}) {
 await db.query(`INSERT INTO veo_event_inbox(event_key,page_id,occurred_at,received_at,payload,status,attempts)
   VALUES($1,$2,now()-interval '9 days',now()-interval '8 days',$3,$4,2)`,[key,page,JSON.stringify(payload),status]);
 return (await read('SELECT row_to_json(i)::text line FROM veo_event_inbox i WHERE event_key=$1',[key]))[0]?.line;
}
async function prepared(token:string,lines:string[]) {
 const chunk=(await packCompletedEvents(lines,new Map([[page,tenant]]))).chunks[0];
 const m=(await read('SELECT veo_event_archive_prepare($1,$2,$3,$4,$5,$6) m',
  [token,chunk.manifest.id,page,lines,chunk.compressed.length,sha256(chunk.compressed)]))[0].m;
 for(const[bucket,version]of[['veo-event-archives','primary-v1'],['veo-event-archive-backups','backup-v1']])
  await db.query('INSERT INTO storage.objects(id,bucket_id,name,metadata,version) VALUES(gen_random_uuid(),$1,$2,$3,$4)',
   [bucket,m.object_path,JSON.stringify({size:m.compressed_bytes}),version]);
 return m;
}
const commit=(token:string,m:any,lines:string[])=>read('SELECT veo_event_archive_commit($1,$2,$3,$4,$5) n',[token,m.id,lines,'primary-v1','backup-v1']);
beforeAll(async()=>{
 db=await PGlite.create();
 await db.exec(`CREATE ROLE anon;CREATE ROLE authenticated;CREATE ROLE service_role;CREATE SCHEMA app_private;CREATE SCHEMA storage;
  CREATE TABLE app_private.schema_migrations(version text PRIMARY KEY,description text);
  CREATE TABLE veo_tenants(id uuid PRIMARY KEY,launch_at timestamptz);
  CREATE TABLE pages(id uuid PRIMARY KEY,veo_tenant_id uuid,veo_enabled boolean);
  CREATE TABLE veo_accounts(user_id uuid PRIMARY KEY,tenant_id uuid,role text,active boolean);
  CREATE TABLE veo_contact_identity_sync(page_id uuid,last_checked_at timestamptz,last_error text);
  CREATE TABLE conversation_export_jobs(id uuid PRIMARY KEY,page_id uuid,status text);
  CREATE TABLE veo_event_inbox(event_key text PRIMARY KEY,page_id uuid NOT NULL REFERENCES pages(id),occurred_at timestamptz NOT NULL,
   payload jsonb NOT NULL,status text NOT NULL DEFAULT 'queued',attempts integer NOT NULL DEFAULT 0,lease_until timestamptz,last_error text,
   next_attempt_at timestamptz NOT NULL DEFAULT now(),received_at timestamptz NOT NULL DEFAULT now(),conversation_key text);
  CREATE TABLE storage.buckets(id text PRIMARY KEY,public boolean);
  CREATE TABLE storage.objects(id uuid PRIMARY KEY,bucket_id text,name text,metadata jsonb,version text,UNIQUE(bucket_id,name));
  ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;ALTER TABLE storage.buckets ENABLE ROW LEVEL SECURITY;
  GRANT USAGE ON SCHEMA storage TO anon,authenticated;
  GRANT SELECT ON storage.objects,storage.buckets TO anon,authenticated;
  CREATE POLICY broad_read ON storage.objects FOR SELECT TO anon,authenticated USING(true);
  CREATE POLICY broad_read ON storage.buckets FOR SELECT TO anon,authenticated USING(true);
  INSERT INTO veo_tenants VALUES('${tenant}',now()-interval '30 days');
  INSERT INTO pages VALUES('${page}','${tenant}',true);
  INSERT INTO veo_accounts VALUES('${owner}','${tenant}','owner',true),('${other}','${tenant}','member',true);
  INSERT INTO storage.buckets VALUES('veo-event-archives',false),('veo-event-archive-backups',false),('receipts',false);
  CREATE TABLE fixture_health(value jsonb);
  INSERT INTO fixture_health VALUES('{"metrics_fresh":true,"resource_metrics_fresh":true,"resource_pressure":false,"disk_available_bytes":1073741824,
   "resources":{"memory_available_bytes":134217728,"load_1m":0.2,"load_5m":0.2,"cpu_count":2}}');
  CREATE FUNCTION veo_storage_status() RETURNS jsonb LANGUAGE sql AS $$SELECT value FROM fixture_health$$;
  CREATE FUNCTION veo_can_page(actor uuid,pg uuid) RETURNS boolean LANGUAGE sql AS $$
   SELECT EXISTS(SELECT 1 FROM veo_accounts a JOIN pages p ON p.veo_tenant_id=a.tenant_id WHERE a.user_id=actor AND a.active AND p.id=pg)$$;
  CREATE FUNCTION veo_scope(actor uuid) RETURNS jsonb LANGUAGE sql AS $$SELECT jsonb_build_object('launch_at','2026-01-01','page_ids',jsonb_build_array('${page}'))$$;
  CREATE FUNCTION veo_dashboard(actor uuid,day date) RETURNS jsonb LANGUAGE sql AS $$SELECT jsonb_build_object('last_event_at',
   (SELECT max(occurred_at) FROM veo_event_inbox WHERE page_id=p.id)) FROM pages p LIMIT 1$$;
  CREATE TABLE capture_count(n integer);INSERT INTO capture_count VALUES(0);
  CREATE FUNCTION fixture_capture() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN UPDATE capture_count SET n=n+1;RETURN NEW;END$$;
  CREATE TRIGGER fixture_capture AFTER INSERT ON veo_event_inbox FOR EACH ROW EXECUTE FUNCTION fixture_capture();
  SET timezone='UTC';SET datestyle='ISO,YMD';`);
 const old=fs.readFileSync('supabase/migrations/202611130006_veo_automatic_contact_collection.sql','utf8').replace(/\r\n/g,'\n')
  .match(/CREATE FUNCTION veo_collection_status\(p_actor uuid\)[\s\S]*?END \$\$;/)![0];
 await db.exec(old);
 await db.exec(fs.readFileSync('supabase/migrations/202611250001_veo_collection_health_read.sql','utf8'));
 // Match schemaMigrationPlan's newline normalization. The next migration
 // compares a multiline function body against an exact SQL literal.
 await db.exec(fs.readFileSync('supabase/migrations/202612020002_veo_completed_event_archives.sql','utf8').replace(/\r\n?/g,'\n'));
 await db.exec(fs.readFileSync('supabase/migrations/202612150008_veo_archive_key_index.sql','utf8'));
},30000);
afterAll(async()=>{await db?.close();});
it('installs disabled and preserves every business row until enabled and backed up',async()=>{
 expect((await read('SELECT veo_event_archive_begin(true) token'))[0].token).toBeNull();
 await isolated(async()=>{
  await db.exec('UPDATE app_private.veo_event_archive_control SET enabled=true');
  expect((await read('SELECT veo_event_archive_begin(true) token'))[0].token).toBeNull();
 });
});
it('matches the JavaScript codec byte-for-byte, including unsigned IDs, channels and exact fallbacks',async()=>{
 for(const key of ['123:messaging:m_YWJj','123:standby:m_YWJj','123:changes:'+'a'.repeat(64),
  '18446744073709551615:messaging:m_AA','00123:messaging:m_YWJj','123:messaging:m_AB','123:messaging:m_YWJj\n','future:😺']) {
  const actual=(await read("SELECT encode(app_private.veo_archive_key($1),'hex') key",[key]))[0].key;
  expect(actual).toBe(encodeEventKey(key).toString('hex'));
 }
});
it('moves only fully verified rows atomically and suppresses late duplicates without firing capture again',async()=>isolated(async()=>{
 const token=await start(),line=await event(),m=await prepared(token,[line]);
 const before=(await read('SELECT veo_collection_status($1) value',[owner]))[0].value;
 const dashboard=(await read('SELECT veo_dashboard($1,current_date) value',[owner]))[0].value;
 expect((await commit(token,m,[line]))[0].n).toBe(1);
 expect(await read('SELECT * FROM veo_event_inbox')).toHaveLength(0);
 expect((await read('SELECT veo_collection_status($1) value',[owner]))[0].value).toEqual(before);
 expect((await read('SELECT veo_dashboard($1,current_date) value',[owner]))[0].value).toEqual(dashboard);
 expect((await commit(token,m,[line]))[0].n).toBe(1);
 const captures=(await read('SELECT n FROM capture_count'))[0].n;
 expect(await event()).toBeUndefined();
 expect((await read('SELECT n FROM capture_count'))[0].n).toBe(captures);
 expect((await read('SELECT count(*)::int n FROM app_private.veo_event_archive_keys'))[0].n).toBe(1);
 await event('123:standby:m_YWJj','queued');expect(await read('SELECT * FROM veo_event_inbox')).toHaveLength(1);
}));
it('rejects a requeued or changed source and rolls back all earlier rows in the batch',async()=>isolated(async()=>{
 const token=await start(),a=await event('one'),b=await event('two'),m=await prepared(token,[a,b]);
 await db.exec("UPDATE veo_event_inbox SET status='queued' WHERE event_key='two';SAVEPOINT rejected");
 await expect(commit(token,m,[a,b])).rejects.toMatchObject({code:'PVA01'});
 await db.exec('ROLLBACK TO rejected');
 expect(await read('SELECT * FROM veo_event_inbox')).toHaveLength(2);
 expect(await read('SELECT * FROM app_private.veo_event_archive_keys')).toHaveLength(0);
}));
it('keeps pending work, retained payloads, recent rows and failed rows out of the candidate selection',async()=>isolated(async()=>{
 const token=await start();await event('eligible');await event('queued','queued');await event('payload','done',{text:'retained'});await event('recent');await event('error');
 await db.exec("UPDATE veo_event_inbox SET received_at=now() WHERE event_key='recent';UPDATE veo_event_inbox SET last_error='retry' WHERE event_key='error'");
 const next=(await read('SELECT veo_event_archive_next($1) value',[token]))[0].value;
 expect(next.kind).toBe('rows');expect(next.rows.map((r:any)=>JSON.parse(r.record_text).event_key)).toEqual(['eligible']);
}));
it('requires both private file versions and rejects overwritten objects',async()=>isolated(async()=>{
 const token=await start(),line=await event(),m=await prepared(token,[line]);
 await db.exec("UPDATE storage.objects SET version='changed' WHERE bucket_id='veo-event-archive-backups';SAVEPOINT rejected");
 await expect(commit(token,m,[line])).rejects.toThrow('backup unavailable');await db.exec('ROLLBACK TO rejected');
 expect(await read('SELECT * FROM veo_event_inbox')).toHaveLength(1);
}));
it('preserves export offsets by deferring retirement for every unfinished export',async()=>isolated(async()=>{
 const token=await start(),line=await event(),m=await prepared(token,[line]);
 await db.query("INSERT INTO conversation_export_jobs VALUES(gen_random_uuid(),$1,'running')",[page]);await db.exec('SAVEPOINT rejected');
 await expect(commit(token,m,[line])).rejects.toMatchObject({code:'55P03'});await db.exec('ROLLBACK TO rejected');
 expect(await read('SELECT * FROM veo_event_inbox')).toHaveLength(1);
 await db.exec("UPDATE conversation_export_jobs SET status='completed'");expect((await commit(token,m,[line]))[0].n).toBe(1);
}));
it('retains exact replay guards and owner access even when new archiving is switched off',async()=>isolated(async()=>{
 const token=await start(),line=await event(),m=await prepared(token,[line]);await commit(token,m,[line]);
 await db.exec('UPDATE app_private.veo_event_archive_control SET enabled=false');expect(await event()).toBeUndefined();
 expect((await read('SELECT veo_event_archive_record($1,$2,$3) value',[owner,page,'123:messaging:m_YWJj']))[0].value.ordinal).toBe(0);
 await db.exec('SAVEPOINT forbidden');await expect(read('SELECT veo_event_archive_record($1,$2,$3)',[other,page,'123:messaging:m_YWJj'])).rejects.toMatchObject({code:'42501'});
 await db.exec('ROLLBACK TO forbidden');
}));
it('restrictive storage policies override pre-existing broad client access',async()=>isolated(async()=>{
 const token=await start(),line=await event(),m=await prepared(token,[line]);
 await db.exec('SET LOCAL ROLE authenticated');
 expect(await read('SELECT * FROM storage.objects')).toHaveLength(0);
 expect((await read('SELECT id FROM storage.buckets')).map(r=>r.id)).toEqual(['receipts']);
 await db.exec('RESET ROLE');expect(m).toBeTruthy();
}));
it('fences expired workers, honors pressure and releases only the matching lease',async()=>isolated(async()=>{
 const token=await start();await db.query('SELECT veo_event_archive_finish($1)',[other]);
 expect((await read('SELECT worker_token FROM app_private.veo_event_archive_control'))[0].worker_token).toBe(token);
 await db.exec("UPDATE app_private.veo_event_archive_control SET lease_until=now()-interval '1 second';SAVEPOINT rejected");
 await expect(read('SELECT veo_event_archive_next($1)',[token])).rejects.toMatchObject({code:'55P03'});await db.exec('ROLLBACK TO rejected');
 await db.exec(`UPDATE fixture_health SET value=jsonb_set(value,'{resource_pressure}','true');SAVEPOINT pressured`);
 await expect(read('SELECT veo_event_archive_begin(true)')).rejects.toMatchObject({code:'55P03'});await db.exec('ROLLBACK TO pressured');
}));
it('client roles have no execute or table access to maintenance and replay identities',async()=>{
 expect((await read(`SELECT has_function_privilege('anon','veo_event_archive_begin(boolean)','EXECUTE') anon,
  has_function_privilege('authenticated','veo_event_archive_commit(uuid,uuid,text[],text,text)','EXECUTE') auth,
  has_function_privilege('service_role','veo_event_archive_begin(boolean)','EXECUTE') service,
  has_table_privilege('authenticated','app_private.veo_event_archive_keys','SELECT') raw`))[0]).toEqual({anon:false,auth:false,service:true,raw:false});
});

function storageAdapter() {
 const objects=new Map<string,Buffer>();let corruptBackup=false;
 const adapter:any={rpc:async(name:string,args:any)=>{
  await db.exec('SAVEPOINT adapter_rpc');
  try {
   const values=Object.values(args),placeholders=values.map((_,i)=>'$'+(i+1)).join(',');
   const rows=await read(`SELECT public.${name}(${placeholders}) value`,values);
   await db.exec('RELEASE adapter_rpc');return{data:rows[0]?.value,error:null};
  }catch(error:any){await db.exec('ROLLBACK TO adapter_rpc;RELEASE adapter_rpc');return{data:null,error:{code:error.code}};}
 },storage:{getBucket:async()=>({data:{public:false}}),from:(bucket:string)=>({
  upload:async(objectPath:string,bytes:Buffer)=>{
   const key=bucket+'/'+objectPath;
   if(objects.has(key))return{error:{statusCode:409,message:'already exists'}};
   objects.set(key,Buffer.from(bytes));
   await db.query('INSERT INTO storage.objects VALUES(gen_random_uuid(),$1,$2,$3,gen_random_uuid()::text)',
    [bucket,objectPath,JSON.stringify({size:bytes.length})]);return{data:{path:objectPath}};
  },download:async(objectPath:string)=>{
   const bytes=objects.get(bucket+'/'+objectPath);
   if(!bytes)return{error:{statusCode:404,message:'not found'}};
   const copy=Buffer.from(bytes);if(corruptBackup&&bucket==='veo-event-archive-backups')copy[12]^=255;
   return{data:{arrayBuffer:async()=>copy}};
  }
 })}};
 return{adapter,setCorrupt:(value:boolean)=>{corruptBackup=value;},objects};
}
it.each([1,3])('gzip level %s verifies two copies, commits once and serves an authorized exact record',async(gzipLevel)=>isolated(async()=>{
 await db.exec("UPDATE app_private.veo_event_archive_control SET enabled=true,backup_verified_at=now(),backup_reference='fixture'");
 const line=await event(),fixture=storageAdapter();
 const result=await runEventArchive(fixture.adapter,{enabled:true,manual:true,maxBatches:1,gzipLevel});
 expect(result.archived_rows).toBe(1);expect(result.batches).toBe(1);expect(fixture.objects.size).toBe(2);
 expect(await readEventArchiveRecord(fixture.adapter,owner,page,'123:messaging:m_YWJj')).toBe(line);
 expect(await event()).toBeUndefined();
}));
it('corrupt downloads retain originals; a later invocation resumes the same immutable objects',async()=>isolated(async()=>{
 await db.exec("UPDATE app_private.veo_event_archive_control SET enabled=true,backup_verified_at=now(),backup_reference='fixture'");
 await event();const fixture=storageAdapter();fixture.setCorrupt(true);
 await expect(runEventArchive(fixture.adapter,{enabled:true,manual:true,maxBatches:1})).rejects.toThrow('checksum');
 expect(await read('SELECT * FROM veo_event_inbox')).toHaveLength(1);
 expect((await read("SELECT count(*)::int n FROM app_private.veo_event_archives WHERE state='staged'"))[0].n).toBe(1);
 fixture.setCorrupt(false);
 expect((await runEventArchive(fixture.adapter,{enabled:true,manual:true,maxBatches:1})).archived_rows).toBe(1);
 expect(fixture.objects.size).toBe(2);expect(await read('SELECT * FROM veo_event_inbox')).toHaveLength(0);
}));
it('disabled application flag performs no database or storage work',async()=>{
 expect(await runEventArchive(null,{enabled:false})).toEqual({skipped:'disabled',archived_rows:0,batches:0});
});
it('unsupported compression levels are rejected before database or storage work',async()=>{
 await expect(runEventArchive(null,{enabled:true,gzipLevel:6})).rejects.toThrow('Supported archive gzip levels');
});
it.each(['55P03','57014','SUPABASE_RATE_LIMITED','SUPABASE_CIRCUIT_OPEN','SUPABASE_CAPACITY_BUSY'])(
 'defers admission rejection %s after one request, without touching storage or releasing an unknown lease',async(code)=>{
 const calls:string[]=[];const adapter:any={rpc:async(name:string)=>{calls.push(name);return{error:{code}};},storage:{getBucket:()=>{throw Error('Storage must not be touched');}}};
 expect(await runEventArchive(adapter,{enabled:true})).toEqual({archived_rows:0,batches:0,scans:0,deferred:true});
 expect(calls).toEqual(['veo_event_archive_begin']);
});
it('honors an RPC HTTP 429 even when its error body has no rate-limit code',async()=>{
 const calls:string[]=[];const adapter:any={rpc:async(name:string)=>{calls.push(name);return{status:429,error:{message:'Slow down'}};}};
 expect((await runEventArchive(adapter,{enabled:true})).deferred).toBe(true);expect(calls).toEqual(['veo_event_archive_begin']);
});
it('stops immediately on a backup upload rate limit and resumes safely after its durable lease expires',async()=>isolated(async()=>{
 await db.exec("UPDATE app_private.veo_event_archive_control SET enabled=true,backup_verified_at=now(),backup_reference='fixture'");
 await event();const fixture=storageAdapter(),calls:string[]=[],originalRpc=fixture.adapter.rpc,originalFrom=fixture.adapter.storage.from;
 fixture.adapter.rpc=async(name:string,args:any)=>{calls.push(name);return originalRpc(name,args);};
 fixture.adapter.storage.from=(bucket:string)=>{const client=originalFrom(bucket);return bucket==='veo-event-archive-backups'
  ?{...client,upload:async()=>({error:{statusCode:429,message:'Slow down'}})}:client;};
 const result=await runEventArchive(fixture.adapter,{enabled:true,manual:true});
 expect(result).toMatchObject({archived_rows:0,batches:0,deferred:true});expect(calls.at(-1)).toBe('veo_event_archive_prepare');
 expect(calls).not.toContain('veo_event_archive_finish');expect(fixture.objects.size).toBe(1);
 const originalBytes=Buffer.from(fixture.objects.values().next().value!);
 expect(await read('SELECT * FROM veo_event_inbox')).toHaveLength(1);
 expect((await runEventArchive(fixture.adapter,{enabled:true,manual:true})).skipped).toBe('busy_or_not_due');
 await db.exec("UPDATE app_private.veo_event_archive_control SET lease_until=now()-interval '1 second'");fixture.adapter.storage.from=originalFrom;
 expect((await runEventArchive(fixture.adapter,{enabled:true,manual:true,maxBatches:1,gzipLevel:3})).archived_rows).toBe(1);
 for(const bytes of fixture.objects.values())expect(bytes.equals(originalBytes)).toBe(true);
 expect(fixture.objects.size).toBe(2);expect(await read('SELECT * FROM veo_event_inbox')).toHaveLength(0);
}));
it('retains confirmed progress when lease release is unavailable and does not retry cleanup',async()=>isolated(async()=>{
 await db.exec("UPDATE app_private.veo_event_archive_control SET enabled=true,backup_verified_at=now(),backup_reference='fixture'");
 await event();const fixture=storageAdapter(),calls:string[]=[],originalRpc=fixture.adapter.rpc;
 fixture.adapter.rpc=async(name:string,args:any)=>{calls.push(name);return name==='veo_event_archive_finish'?{status:429,error:{code:'SUPABASE_RATE_LIMITED'}}:originalRpc(name,args);};
 expect(await runEventArchive(fixture.adapter,{enabled:true,manual:true,maxBatches:1})).toMatchObject({archived_rows:1,batches:1,deferred:true});
 expect(calls.filter(name=>name==='veo_event_archive_finish')).toHaveLength(1);expect(await read('SELECT * FROM veo_event_inbox')).toHaveLength(0);
}));

async function installLosslessRetention() {
 await db.exec(`CREATE SCHEMA cron;CREATE TABLE cron.job_run_details(end_time timestamptz);
  CREATE TABLE app_private.veo_storage_state(singleton boolean PRIMARY KEY,maintenance_at timestamptz,maintenance_cleared integer);
  INSERT INTO app_private.veo_storage_state VALUES(true,NULL,0);`);
 const retention=fs.readFileSync('supabase/migrations/202611100001_veo_storage_protection.sql','utf8')
  .replace(/\r\n?/g,'\n').match(/CREATE FUNCTION veo_storage_maintenance\(\)[\s\S]*?END \$\$;/)![0];
 await db.exec(retention);
 for(const file of ['202612020005_veo_fuller_event_archives.sql','202612030002_veo_lossless_event_retention.sql',
  '202612030002_veo_lossless_event_retention.sql']) {
  await db.exec(fs.readFileSync('supabase/migrations/'+file,'utf8').replace(/\r\n?/g,'\n').replace(/^\s*(BEGIN|COMMIT);\s*$/gm,''));
 }
}
it('archives complete nonempty payloads through both verified copies and restores the exact original row',async()=>isolated(async()=>{
 await installLosslessRetention();await db.exec("UPDATE app_private.veo_event_archive_control SET enabled=true,backup_verified_at=now(),backup_reference='fixture'");
 const payload={object:'page',entry:[{id:'123',messaging:[{sender:{id:'customer'},message:{mid:'m_full',text:'Complete original message — 日本語 😊',attachments:[{type:'image',payload:{url:'https://example.test/image'}}]}}]}],unknown:{values:[null,false,0,1.25],nested:{text:'keep every field'}}};
 const line=await event('123:messaging:m_full','done',payload);
 const fixture=storageAdapter();
 expect(await runEventArchive(fixture.adapter,{enabled:true,manual:true,maxBatches:1,gzipLevel:3})).toMatchObject({archived_rows:1,batches:1});
 expect(fixture.objects.size).toBe(2);
 expect(await read('SELECT * FROM veo_event_inbox')).toHaveLength(0);
 expect(await readEventArchiveRecord(fixture.adapter,owner,page,'123:messaging:m_full')).toBe(line);
 const manifest=(await read('SELECT * FROM app_private.veo_event_archives WHERE state=\'committed\''))[0];
 for(const bytes of fixture.objects.values()) expect((await restoreArchive(bytes,{...manifest,sha256:manifest.raw_sha256})).records).toEqual([line]);
 expect(await event('123:messaging:m_full','queued',payload)).toBeUndefined();
}));
it('preserves old payloads when archives are disabled or deferred, without disabling retention monitoring',async()=>isolated(async()=>{
 await installLosslessRetention();
 const line=await event('preserved','done',{text:'Must survive even when hosting or archive storage is unavailable'});
 await db.exec("INSERT INTO cron.job_run_details VALUES(now()-interval '8 days'),(now())");
 const result=(await read('SELECT veo_storage_maintenance() result'))[0].result;
 expect(result.completed_event_payloads_cleared).toBe(0);
 expect((await read('SELECT row_to_json(i)::text line FROM veo_event_inbox i'))[0].line).toBe(line);
 expect((await read('SELECT maintenance_at FROM app_private.veo_storage_state'))[0].maintenance_at).not.toBeNull();
 expect(await read('SELECT * FROM cron.job_run_details')).toHaveLength(1);
 expect((await read('SELECT veo_event_archive_begin(true) token'))[0].token).toBeNull();
}));
it('keeps recent, leased, pending, failed, oversized and export-blocked full payloads in the live inbox',async()=>isolated(async()=>{
 await installLosslessRetention();const token=await start();
 await event('good','done',{text:'eligible'});await event('pending','queued',{text:'pending'});
 for(const key of ['recent','leased','failed','large'])await event(key,'done',{text:key==='large'?'x'.repeat(10000):key});
 await db.exec("UPDATE veo_event_inbox SET received_at=now() WHERE event_key='recent';UPDATE veo_event_inbox SET lease_until=now() WHERE event_key='leased';UPDATE veo_event_inbox SET last_error='keep' WHERE event_key='failed'");
 const rows=(await read('SELECT veo_event_archive_next($1) result',[token]))[0].result.rows;
 expect(rows.map((row:any)=>JSON.parse(row.record_text).event_key)).toEqual(['good']);
 await db.query("INSERT INTO conversation_export_jobs VALUES(gen_random_uuid(),$1,'failed')",[page]);
 expect((await read('SELECT veo_event_archive_next($1) result',[token]))[0].result.kind).not.toBe('rows');
 expect(await read('SELECT * FROM veo_event_inbox')).toHaveLength(6);
}));
it('retains full originals and rolls back retirement if any payload changes after staging',async()=>isolated(async()=>{
 await installLosslessRetention();const token=await start();
 const a=await event('full-a','done',{text:'original a'}),b=await event('full-b','done',{text:'original b'}),m=await prepared(token,[a,b]);
 await db.exec(`UPDATE veo_event_inbox SET payload='{"text":"changed"}' WHERE event_key='full-b';SAVEPOINT stale_full_payload`);
 await expect(commit(token,m,[a,b])).rejects.toMatchObject({code:'PVA01'});await db.exec('ROLLBACK TO stale_full_payload');
 expect(await read('SELECT * FROM veo_event_inbox')).toHaveLength(2);
 expect(await read('SELECT * FROM app_private.veo_event_archive_keys')).toHaveLength(0);
}));

it('reads a verified laptop copy after SQL authorization without downloading either cloud object',async()=>isolated(async()=>{
 const token=await start(),line=await event(),m=await prepared(token,[line]);await commit(token,m,[line]);
 const fixture=storageAdapter();let cloudReads=0,localReads=0;
 fixture.adapter.storage.from=()=>{cloudReads++;throw Error('Cloud read should not be needed');};
 const bytes=(await packCompletedEvents([line],new Map([[page,tenant]]))).chunks[0].compressed;
 const result=await readEventArchiveRecord(fixture.adapter,owner,page,'123:messaging:m_YWJj',{
  laptopRead:async(manifest:any)=>{localReads++;expect(manifest.compressed_sha256).toBe(sha256(bytes));return bytes;},
 });
 expect(result).toBe(line);expect(localReads).toBe(1);expect(cloudReads).toBe(0);
}));
it('never contacts the laptop when SQL denies the user or has no archive pointer',async()=>isolated(async()=>{
 const fixture=storageAdapter();let reads=0;
 const laptopRead=async()=>{reads++;throw Error('Must not contact storage');};
 await expect(readEventArchiveRecord(fixture.adapter,other,page,'key',{laptopRead})).rejects.toThrow();
 expect(await readEventArchiveRecord(fixture.adapter,owner,page,'missing',{laptopRead})).toBeNull();expect(reads).toBe(0);
}));
it('uses cloud recovery when the laptop is offline, missing, or returns corrupt bytes',async()=>isolated(async()=>{
 await db.exec("UPDATE app_private.veo_event_archive_control SET enabled=true,backup_verified_at=now(),backup_reference='fixture'");
 const line=await event(),fixture=storageAdapter();await runEventArchive(fixture.adapter,{enabled:true,manual:true,maxBatches:1});
 for(const laptopRead of [async()=>{throw Error('Laptop offline');},async()=>null,async()=>Buffer.from('corrupt')]) {
  expect(await readEventArchiveRecord(fixture.adapter,owner,page,'123:messaging:m_YWJj',{laptopRead})).toBe(line);
 }
}));
it('checks owner access again after fetching a laptop archive and rejects revocation',async()=>isolated(async()=>{
 const token=await start(),line=await event(),m=await prepared(token,[line]);await commit(token,m,[line]);
 const fixture=storageAdapter(),bytes=(await packCompletedEvents([line],new Map([[page,tenant]]))).chunks[0].compressed;
 await db.exec('SAVEPOINT access_before_download');
 await expect(readEventArchiveRecord(fixture.adapter,owner,page,'123:messaging:m_YWJj',{
  laptopRead:async()=>{await db.query('UPDATE veo_accounts SET active=false WHERE user_id=$1',[owner]);return bytes;},
 })).rejects.toThrow();
 await db.exec('ROLLBACK TO access_before_download');
}));
it('stops on cancellation instead of sending cloud recovery requests after the caller disconnects',async()=>isolated(async()=>{
 const token=await start(),line=await event(),m=await prepared(token,[line]);await commit(token,m,[line]);
 const fixture=storageAdapter(),controller=new AbortController();let cloudReads=0;
 fixture.adapter.storage.from=()=>{cloudReads++;throw Error('Must not fetch after cancellation');};
 await expect(readEventArchiveRecord(fixture.adapter,owner,page,'123:messaging:m_YWJj',{
  signal:controller.signal,laptopRead:async()=>{controller.abort();throw Error('Disconnected');},
 })).rejects.toThrow();expect(cloudReads).toBe(0);
}));

it('keeps SQL rows until the Head returns an authentic device copy and then restores the exact record', async()=>isolated(async()=>{
 const {sealArchive, restoreBrowserCopy} = await import('../browser-archive-encryption');
 const oldSecret = process.env.NEXTAUTH_SECRET;
 process.env.NEXTAUTH_SECRET = 'isolated-browser-archive-test';
 try {
  await db.exec("UPDATE app_private.veo_event_archive_control SET enabled=true,backup_verified_at=now(),backup_reference='fixture'");
  const line=await event(), fixture=storageAdapter();
  let saved: Buffer | undefined;
  const options={enabled:true, manual:true, tenantId:tenant, maxBatches:1};
  expect((await runEventArchive(fixture.adapter,{...options,beforeCommit:(m:any,bytes:Buffer)=>{
   saved=sealArchive(bytes,owner,tenant,m.id);return false;
  }})).archived_rows).toBe(0);
  expect(await read('SELECT * FROM veo_event_inbox')).toHaveLength(1);
  expect((await runEventArchive(fixture.adapter,{...options,beforeCommit:(m:any,bytes:Buffer)=>{
   const corrupt=Buffer.from(saved!);corrupt[corrupt.length-1]^=1;
   expect(()=>restoreBrowserCopy(corrupt,owner,tenant,m.id)).toThrow();
   expect(()=>restoreBrowserCopy(saved!,other,tenant,m.id)).toThrow();
   expect(()=>restoreBrowserCopy(saved!,owner,page,m.id)).toThrow();
   return restoreBrowserCopy(saved!,owner,tenant,m.id).equals(bytes);
  }})).archived_rows).toBe(1);
  expect(await readEventArchiveRecord(fixture.adapter,owner,page,'123:messaging:m_YWJj')).toBe(line);
 } finally {if(oldSecret===undefined)delete process.env.NEXTAUTH_SECRET;else process.env.NEXTAUTH_SECRET=oldSecret;}
}));

it('recovers a missing or damaged primary but refuses two bad copies',async()=>isolated(async()=>{
 await db.exec("UPDATE app_private.veo_event_archive_control SET enabled=true,backup_verified_at=now(),backup_reference='fixture'");
 const line=await event(),fixture=storageAdapter();
 await runEventArchive(fixture.adapter,{enabled:true,manual:true,maxBatches:1});
 const {archiveSnapshot,verifyArchivePair}=await import('../../../scripts/lib/veo-verified-pair.mjs');
 const [m]=await archiveSnapshot(db);
 const report={replacedVersionPairs:0,downloads:0,bytes:0};
 expect(await verifyArchivePair(fixture.adapter,m,report)).toEqual([line]);
 expect(report.downloads).toBe(2);
 const primary=[...fixture.objects.keys()].find(k=>k.startsWith('veo-event-archives/'))!;
 const fetch=()=>readEventArchiveRecord(fixture.adapter,owner,page,'123:messaging:m_YWJj',{laptopRead:async()=>null});
 fixture.objects.set(primary,Buffer.from('damaged'));
 await expect(verifyArchivePair(fixture.adapter,m,report)).rejects.toThrow();
 expect(await fetch()).toBe(line);
 fixture.objects.delete(primary);
 expect(await fetch()).toBe(line);
 fixture.setCorrupt(true);
 await expect(fetch()).rejects.toThrow('Verified event archive unavailable');
}));

it('retains distinct byte keys and rejects duplicate positions, nulls and duplicate keys independently',async()=>isolated(async()=>{
 const token=await start(),line=await event(),m=await prepared(token,[line]);
 await commit(token,m,[line]);
 await db.exec(`INSERT INTO app_private.veo_event_archive_keys
   SELECT convert_to(n,'UTF8'),archive_number,ord FROM app_private.veo_event_archives
   CROSS JOIN (VALUES('40704',1),('122335',2)) nums(n,ord)`);
 for(const [expr,ordinal,code] of [["convert_to('another','UTF8')",1,'23505'],["convert_to('40704','UTF8')",3,'23P01'],['NULL',4,'23502']] as const){
  await db.exec('SAVEPOINT invalid');
  await expect(db.exec(`INSERT INTO app_private.veo_event_archive_keys SELECT ${expr},archive_number,${ordinal} FROM app_private.veo_event_archives`)).rejects.toMatchObject({code});
  await db.exec('ROLLBACK TO invalid');
 }
 expect(await read('SELECT * FROM app_private.veo_event_archive_keys')).toHaveLength(3);
}));

it('uses the fullest Page batch and retains the smaller Page for the next hourly run',async()=>isolated(async()=>{
 await db.exec("UPDATE app_private.veo_event_archive_control SET enabled=true,backup_verified_at=now(),backup_reference='fixture'");
 await db.query("INSERT INTO pages VALUES($1,$2,true)",[other,tenant]);
 await event('one');
 await event('two');
 await event('three');
 await db.query("UPDATE veo_event_inbox SET page_id=$1 WHERE event_key IN ('two','three')",[other]);
 const {adapter}=storageAdapter();
 const rpc=adapter.rpc;
 adapter.rpc=async(name:string,args:unknown)=>{
  const response=await rpc(name,args);
  if(name==='veo_event_archive_next'&&response.data?.rows){
   response.data.rows.sort((a:any,b:any)=>Number(JSON.parse(b.record_text).page_id===page)-Number(JSON.parse(a.record_text).page_id===page));
  }
  return response;
 };
 expect(await runEventArchive(adapter,{enabled:true,maxBatches:1,gzipLevel:3})).toMatchObject({archived_rows:2,batches:1});
 expect(await read('SELECT event_key FROM veo_event_inbox')).toEqual([{event_key:'one'}]);
 expect(await runEventArchive(adapter,{enabled:true,maxBatches:1})).toMatchObject({skipped:'busy_or_not_due'});
 await db.exec("UPDATE app_private.veo_event_archive_control SET next_run_at=now()-interval '1 second'");
 expect(await runEventArchive(adapter,{enabled:true,maxBatches:1})).toMatchObject({archived_rows:1,batches:1});
}));

it('fills one Page using exact UTF-8 line sizes without claiming unfinished work',async()=>isolated(async()=>{
 await installLosslessRetention();
 await db.exec(fs.readFileSync('supabase/migrations/202612150015_veo_dense_archive_batches.sql','utf8')
   .replace(/\r\n?/g,'\n').replace(/^\s*(BEGIN|COMMIT);\s*$/gm,''));
 const token=await start();
 await event('blocked','queued');
 await db.query('INSERT INTO pages VALUES($1,$2,true)',[other,tenant]);
 await db.query(`INSERT INTO veo_event_inbox(event_key,page_id,occurred_at,received_at,payload,status)
   VALUES('second-page',$1,now()-interval '9 days',now()-interval '8 days','{}','done')`,[other]);
 await db.query(`INSERT INTO veo_event_inbox(event_key,page_id,occurred_at,received_at,payload,status,attempts)
   SELECT 'wide-'||n,$1,now()-interval '9 days',now()-interval '8 days',
    jsonb_build_object('body',repeat(chr(8364),500+n%100)),'done',0 FROM generate_series(1,300) n`,[page]);
 const result=(await read('SELECT veo_event_archive_next($1) result',[token]))[0].result;
 const lines=result.rows.map((r:any)=>r.record_text);
 const bytes=Buffer.byteLength(lines.join('\n')+'\n');
 expect(bytes).toBeLessThanOrEqual(262144);
 expect(bytes).toBeGreaterThan(259000);
 expect(lines.length).toBeLessThan(250);
 expect(lines.every((l:string)=>JSON.parse(l).event_key.startsWith('wide-') && JSON.parse(l).page_id===page)).toBe(true);
 expect(new Set(lines).size).toBe(lines.length);
 await db.query("INSERT INTO conversation_export_jobs VALUES(gen_random_uuid(),$1,'running')",[other]);
 await db.query("INSERT INTO conversation_export_jobs VALUES(gen_random_uuid(),$1,'failed')",[page]);
 expect((await read('SELECT veo_event_archive_next($1) result',[token]))[0].result.kind).not.toBe('rows');
 expect((await read('SELECT count(*)::int n FROM veo_event_inbox'))[0].n).toBe(302);
}));
