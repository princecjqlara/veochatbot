import {archiveSnapshot,verifyArchivePair} from './lib/veo-verified-pair.mjs';
import {sha256} from '../src/lib/veo-event-archive-codec.mjs';
import {createClient} from '@supabase/supabase-js';
import assert from 'node:assert/strict';
import pg from 'pg';
import {assertProjectCredentials} from './lib/database-migration-safety.mjs';

// On demand only. Reads both private objects for every selected manifest.
const env=process.env, ref=env.VEO_DATABASE_PROJECT_REF;
const uri=new URL(assertProjectCredentials(env,ref).connectionString);
const db=new pg.Client({
    host:uri.hostname, port:Number(uri.port||5432), user:decodeURIComponent(uri.username),
    password:decodeURIComponent(uri.password), database:decodeURIComponent(uri.pathname.slice(1)||'postgres'),
    ssl:{rejectUnauthorized:true,servername:uri.hostname}, application_name:'veo_verify_archives',
    connectionTimeoutMillis:8000, statement_timeout:12000, query_timeout:16000
});
const api=createClient('https://'+ref+'.supabase.co',env.SUPABASE_SERVICE_ROLE_KEY,{
    auth:{persistSession:false,autoRefreshToken:false},
    global:{fetch:(url,opts)=>fetch(url,{...opts,redirect:'error',signal:AbortSignal.timeout(12000)})}
});
const snapshot=()=>archiveSnapshot(db,after);
const after=Number(process.argv[2]||0);
assert(Number.isSafeInteger(after)&&after>=0);
const rehearse=process.argv.includes('--rehearse-history');
const report={verified:false,after,manifests:0,records:0,downloads:0,bytes:0,replacedVersionPairs:0};
const all=process.argv.includes('--rehearse-all-history');
assert(!all||(!rehearse&&after===0),'Full rehearsal requires the complete snapshot');
let stage='snapshot',local;
try {
    await db.connect();
    const list=await snapshot();
    assert(list.length>0);
    if(rehearse) assert(list.length===1,'Choose exactly one manifest for a rehearsal');
    if(all||rehearse) {
        const {openHistoryRehearsal}=await import('./lib/veo-history-rehearsal.mjs');
        local=await openHistoryRehearsal();
        report.local={differences:0,events:0,messages:0,stored_fields_bytes:0,empty_manifests:0};
    }
    for (const m of list) {
        stage='verify-pair';
        const records=await verifyArchivePair(api,m,report);
        if(local) {
            stage='local-rehearsal';
            const result=await local.verify(m,records);
            for(const key of ['differences','events','messages','stored_fields_bytes']) report.local[key]+=result[key];
            if(!result.events) report.local.empty_manifests++;
            report.local.allocated_bytes=result.allocated_bytes;
        }
        report.manifests++;
        report.records+=m.row_count;
        if(report.manifests%40===0) console.error('Verified manifest pairs',report.manifests);
    }
    stage='recheck';
    const fingerprint=rows=>sha256(Buffer.from(JSON.stringify(rows)));
    report.snapshot=fingerprint(list);
    assert(report.snapshot===fingerprint(await snapshot()));
    report.lastArchive=list.at(-1).archive_number;
    report.verified=true;
} catch(error) {
    report.failure={stage,code:error.code||error.statusCode||'FAILED'};
    process.exitCode=1;
} finally {
    await local?.close();
    await db.end();
    console.log(JSON.stringify(report,null,2));
}
