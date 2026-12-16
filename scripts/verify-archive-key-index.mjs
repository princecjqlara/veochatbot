import assert from 'node:assert/strict';
import {beginMaintenance,maintenanceClient} from './lib/veo-paused-maintenance.mjs';
import {digest,schemaMigrationPlan} from './lib/database-migration-safety.mjs';
import {RESTORED_PROJECT} from './lib/veo-restored-baseline.mjs';

const db=maintenanceClient();
const item=schemaMigrationPlan().find(m=>m.name==='202612150008_veo_archive_key_index.sql');
const report={mode:process.argv[2]?'commit':'rehearsal',passed:false};
const snapshot=async()=> (await db.query(`SELECT pg_database_size(current_database()) bytes,
    pg_relation_filenode('app_private.veo_event_archive_keys') heap,
    pg_indexes_size('app_private.veo_event_archive_keys')::int indexes,
    (SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid='app_private.veo_event_archive_keys'::regclass AND contype='p') identity,
    EXISTS(SELECT FROM pg_constraint WHERE conrelid='app_private.veo_event_archive_keys'::regclass AND contype='x'
        AND convalidated AND conname='veo_archive_exact_event_key') hashed,
    NOT EXISTS(SELECT FROM pg_index WHERE indrelid='app_private.veo_event_archive_keys'::regclass AND NOT(indisvalid AND indisready AND indislive)) valid,
    (SELECT count(*)::int FROM app_private.veo_event_archives WHERE state='staged') staged,
    (SELECT sum(row_count)::int FROM app_private.veo_event_archives WHERE state='committed') committed,
    count(*)::int keys,encode(sha256(string_agg(int4send(k.archive_number)||int2send(k.ordinal)||int4send(octet_length(k.event_key))||k.event_key,
       ''::bytea ORDER BY k.archive_number,k.ordinal)),'hex') checksum
    FROM app_private.veo_event_archive_keys k`)).rows[0];
const check=async()=> (await db.query(`SELECT count(*)::int matched
    FROM app_private.veo_event_archive_keys k
    JOIN LATERAL (SELECT archive_number,ordinal FROM app_private.veo_event_archive_keys f
       WHERE f.event_key=k.event_key LIMIT 1) lookup ON lookup.archive_number=k.archive_number AND lookup.ordinal=k.ordinal`)).rows[0].matched;
let stage='preflight';
try {
    assert(process.argv.length===2 || (process.argv.length===3 && /^--commit=[a-f0-9]{64}$/.test(process.argv[2])));
    await db.connect();
    await beginMaintenance(db,[item.name],report);
    stage='baseline';
    report.before=await snapshot();
    const old=report.before;
    assert(old.valid&&!old.hashed&&old.identity==='PRIMARY KEY (event_key)'&&old.staged===0&&old.keys>0&&old.keys===old.committed);
    report.fingerprint=digest(JSON.stringify([item.sha256,old.checksum,old.heap,old.indexes]));
    if(process.argv[2])assert.equal(process.argv[2],'--commit='+report.fingerprint);
    stage='index';
    await db.query(item.sql);
    stage='compare';
    const changed=await snapshot();
    assert(changed.valid&&changed.hashed&&changed.identity==='PRIMARY KEY (archive_number, ordinal)');
    assert(changed.indexes<old.indexes&&changed.heap===old.heap&&changed.checksum===old.checksum&&changed.keys===old.keys);
    report.trialBytes=changed.indexes;
    report.matched=await check();
    assert.equal(report.matched,old.keys);
    stage='receipt';
    await db.query('INSERT INTO app_private.veobot_project_migrations(filename,sha256,project_ref) VALUES($1,$2,$3)',
        [item.name,item.sha256,RESTORED_PROJECT]);
    stage='finish';
    await db.query(process.argv[2]?'COMMIT':'ROLLBACK');
    report.after=await snapshot();
    for(const field of ['heap','indexes','keys','identity','checksum','valid','hashed'])
        assert.equal(report.after[field],(process.argv[2]?changed:old)[field]);
    report.passed=true;
} catch(e) {
    await db.query('ROLLBACK').catch(()=>{});
    report.failure={stage,code:e.code||'FAILED',position:e.position};
    process.exitCode=1;
} finally {
    await db.end().catch(()=>{});
    console.log(JSON.stringify(report,null,2));
}
