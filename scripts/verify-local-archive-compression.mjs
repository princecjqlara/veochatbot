// Verify a completed bounded local run against its immutable local backups and
// the existing deployed archive reader. No source DML, uploads or retries.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { parseEnv } from 'node:util';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { createRequire } from 'node:module';
import pg from 'pg';
import { createClient } from '@supabase/supabase-js';
import { assertProjectCredentials } from './lib/database-migration-safety.mjs';
import { restoreArchive, sha256 } from '../src/lib/veo-event-archive-codec.mjs';
import { readEventArchiveRecord } from '../src/lib/veo-event-archive-worker.mjs';

const runFile=path.resolve(process.argv[2]||'');
assert(path.dirname(runFile)===path.resolve('.vercel/lossless-next-step')&&/^backfill-\d+\.json$/.test(path.basename(runFile)),'Pass one local backfill receipt');
const run=JSON.parse(fs.readFileSync(runFile,'utf8'));
assert(run.passed&&run.gzip_level===3&&run.result.archived_rows>0,'Successful level-3 archive run required');
const root='.vercel/event-archive-backups',backup=JSON.parse(fs.readFileSync(root+'/manifest.json','utf8'));
assert(backup.complete&&backup.project===run.project,'Complete matching local archive backup required');
const report={at:new Date().toISOString(),gzip_level:3,raw_records_logged:0,customer_messages_sent:0,source_rows_changed:0,
    production_uploads:0,retries:0,archives:[],vercel_requests:0,supabase_requests:0,direct_reader_checks:0};
const zip=promisify(gzip);let db,canary;
try{
    const committed=backup.archives.filter(m=>Date.parse(m.committed_at)>=Date.parse(run.at)&&Date.parse(m.committed_at)<=Date.parse(run.finished_at)+5000);
    assert.equal(committed.reduce((n,m)=>n+m.row_count,0),run.result.archived_rows,'Backup does not cover every record committed by this run');
    for(const m of committed){
        assert(/^[a-f0-9-]{36}$/.test(m.id));const bytes=fs.readFileSync(root+'/'+m.id+'.gz');
        assert.equal(sha256(bytes),m.compressed_sha256);
        const restored=await restoreArchive(bytes,{...m,sha256:m.raw_sha256});
        const fresh=Date.parse(m.created_at)>=Date.parse(run.at);
        const baseline=await zip(restored.raw,{level:1});
        if(fresh){assert(bytes.equals(await zip(restored.raw,{level:3})),'Fresh archive does not match selected compression');canary??={manifest:m,line:restored.records[0]};}
        report.archives.push({rows:m.row_count,raw_bytes:m.raw_bytes,actual_compressed_bytes:bytes.length,
            gzip_1_bytes_for_same_records:baseline.length,newly_created_level_3_verified:fresh});
    }
    assert(canary,'This run only resumed earlier files; no fresh level-3 canary exists');
    const fresh=report.archives.filter(m=>m.newly_created_level_3_verified);
    report.new_level_3_rows=fresh.reduce((n,m)=>n+m.rows,0);
    report.actual_compressed_bytes=fresh.reduce((n,m)=>n+m.actual_compressed_bytes,0);
    report.gzip_1_bytes_for_same_records=fresh.reduce((n,m)=>n+m.gzip_1_bytes_for_same_records,0);
    report.extra_archive_saving_percent=+(100*(1-report.actual_compressed_bytes/report.gzip_1_bytes_for_same_records)).toFixed(2);
    report.archive_files_verified=true;
    const env=parseEnv(fs.readFileSync('.env.local','utf8')),target=assertProjectCredentials(env,run.project);
    db=new pg.Client({connectionString:target.connectionString,ssl:{rejectUnauthorized:false},connectionTimeoutMillis:8000,query_timeout:3000});db.on('error',()=>{});
    await db.connect();await db.query("SET default_transaction_read_only=on;SET statement_timeout='2500ms';SET lock_timeout='250ms'");
    const owner=(await db.query(`SELECT a.user_id FROM veo_accounts a JOIN users u ON u.id=a.user_id
        WHERE a.tenant_id=$1 AND a.role='owner' AND a.active AND u.is_active LIMIT 1`,[canary.manifest.tenant_id])).rows[0];
    assert(owner,'Active archive owner unavailable');await db.end();db=null;
    const api=createClient(env.NEXT_PUBLIC_SUPABASE_URL,env.SUPABASE_SERVICE_ROLE_KEY,{
        auth:{persistSession:false,autoRefreshToken:false},global:{fetch:(url,options)=>{
            report.supabase_requests++;return fetch(url,{...options,signal:AbortSignal.timeout(10000)});
        }}});
    const readers=[canary];
    const older=backup.archives.find(m=>m.tenant_id===canary.manifest.tenant_id&&Date.parse(m.created_at)<Date.parse(run.at));
    if(older){assert(/^[a-f0-9-]{36}$/.test(older.id));const restored=await restoreArchive(fs.readFileSync(root+'/'+older.id+'.gz'),{...older,sha256:older.raw_sha256});readers.push({manifest:older,line:restored.records[0]});}
    for(const record of readers){
        assert.equal(await readEventArchiveRecord(api,owner.user_id,record.manifest.page_id,JSON.parse(record.line).event_key),record.line,
            'Current archive reader differs from exact backup');report.direct_reader_checks++;
    }
    report.direct_reader_matches_exact_backups=true;
    report.archive_verification_passed=true;
    const {encode}=createRequire(import.meta.url)('next-auth/jwt');
    const token=await encode({secret:env.NEXTAUTH_SECRET,maxAge:180,token:{id:owner.user_id}});
    const expected=JSON.parse(canary.line),query=new URLSearchParams({page_id:canary.manifest.page_id,event_key:expected.event_key});
    report.vercel_requests++;
    const response=await fetch('https://veoworkspace2.vercel.app/api/workspace/event-archives?'+query,
        {headers:{Cookie:'__Secure-next-auth.session-token='+token+'; next-auth.session-token='+token},redirect:'manual',signal:AbortSignal.timeout(20000)});
    report.deployed_reader_status=response.status;report.vercel_error=response.headers.get('x-vercel-error');
    report.hosted_check_blocked=response.status===402&&report.vercel_error==='DEPLOYMENT_DISABLED';
    assert.equal(response.status,200);assert.deepEqual((await response.json()).record,expected);
    report.deployed_reader_matches_exact_backup=true;
    report.passed=true;
}catch(error){report.passed=false;report.error=error.message;report.code=error.code;process.exitCode=1;}
finally{
    await db?.end().catch(()=>{});report.finished_at=new Date().toISOString();
    fs.writeFileSync('.vercel/storage-next-20261202/gzip-3-live-verification.json',JSON.stringify(report,null,2));console.log(JSON.stringify(report));
}
