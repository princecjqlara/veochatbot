import assert from 'node:assert/strict';
import {beginMaintenance,maintenanceClient} from './lib/veo-paused-maintenance.mjs';
import {digest} from './lib/database-migration-safety.mjs';
import {readFileSync} from 'node:fs';
const db=maintenanceClient();
const raw=readFileSync('scripts/sql/veo-inbox-equality.sql','utf8').replaceAll('\r\n','\n');
assert(raw.trimEnd().endsWith('ROLLBACK;'));
const patch=raw.replace(/^(?:BEGIN|ROLLBACK);$/gm,'');
assert(!/^\s*(?:COMMIT|ROLLBACK|END TRANSACTION)\s*;/im.test(patch));
const report={passed:false,sha256:digest(raw)};
const one=async(sql,params)=>(await db.query(sql,params)).rows[0];
async function snapshot(){
    return one(`SELECT pg_database_size(current_database()) bytes,pg_relation_filenode('public.veo_event_inbox') heap,
        (SELECT pg_relation_size(conindid)::int FROM pg_constraint WHERE conrelid='public.veo_event_inbox'::regclass AND contype IN ('p','x')) key_bytes,
        (SELECT contype FROM pg_constraint WHERE conrelid='public.veo_event_inbox'::regclass AND contype IN ('p','x')) constraint_type,
        (SELECT attnotnull FROM pg_attribute WHERE attrelid='public.veo_event_inbox'::regclass AND attname='event_key') non_null,
        NOT EXISTS(SELECT FROM pg_index WHERE indrelid='public.veo_event_inbox'::regclass AND NOT(indisvalid AND indisready AND indislive)) valid,
        (SELECT count(*)::int FROM public.veo_event_inbox WHERE status<>'done') queued,
        (SELECT count(*)::int FROM public.veo_event_inbox WHERE status<>'done' AND last_error IS NOT NULL) failed`);
}
const check=async()=>{
    const start=performance.now();
    const results=await one(`WITH sample AS MATERIALIZED (SELECT event_key,ctid FROM public.veo_event_inbox TABLESAMPLE SYSTEM(0.25) REPEATABLE(1))
        SELECT count(*)::int n,count(*) FILTER(WHERE i.ctid=s.ctid)::int matched FROM sample s
        LEFT JOIN LATERAL (SELECT ctid FROM public.veo_event_inbox f WHERE f.event_key=s.event_key LIMIT 1) i ON true`);
    return {...results,ms:Math.round(performance.now()-start)};
};
let stage='verify-pause',transaction=false;
try {
    assert(process.argv.length===2);
    await db.connect();transaction=true;
    await beginMaintenance(db,[],report);
    stage='baseline';
    report.before=await snapshot();
    assert(report.before.valid&&report.before.non_null&&report.before.constraint_type==='p');
    report.lookupBefore=await check();
    assert(report.lookupBefore.n>250 && report.lookupBefore.n===report.lookupBefore.matched);
    stage='index';
    const start=performance.now();
    await db.query(patch);
    report.buildMs=Math.round(performance.now()-start);
    stage='compare';
    report.trial=await snapshot();
    assert(report.trial.valid&&report.trial.non_null&&report.trial.constraint_type==='x');
    for(const field of ['heap','queued','failed'])assert.equal(report.before[field],report.trial[field]);
    report.lookupTrial=await check();
    assert.equal(report.lookupTrial.n,report.lookupBefore.n);
    assert.equal(report.lookupTrial.matched,report.lookupBefore.n);
    report.reduction=report.before.key_bytes-report.trial.key_bytes;
    stage='rollback';
    await db.query('ROLLBACK');
    transaction=false;
    report.after=await snapshot();
    for(const field of ['key_bytes','heap','constraint_type','non_null','valid','queued','failed'])assert.equal(report.before[field],report.after[field]);
    report.passed=true;
} catch(e) {
    if(transaction)await db.query('ROLLBACK').catch(()=>{});
    report.failure={stage,code:e.code||'FAILED',position:e.position};
    process.exitCode=1;
} finally {
    await db.end().catch(()=>{});
    console.log(JSON.stringify(report,null,2));
}
