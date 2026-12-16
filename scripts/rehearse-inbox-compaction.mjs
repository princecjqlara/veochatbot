// Supervised and rollback-only. No live DDL, lease claims, uploads or commits.
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {beginMaintenance,maintenanceClient} from './lib/veo-paused-maintenance.mjs';
import {sampleArchiveHost} from './lib/veo-archive-maintenance.mjs';
import {measureShadows,verifySources,makeShadows,partitionBand,compareQueue,estimates} from './lib/veo-inbox-compaction.mjs';

import {setupReportShadow,packRange,compareRange} from './lib/veo-report-shadow.mjs';
const compact=process.argv[2]==='--compact-reports';
const db=maintenanceClient();
const one=async(sql,args)=>(await db.query(sql,args)).rows[0];
const report={passed:false,started:new Date().toISOString(),mode:'temporary-tables-only'};
let stage='preflight';
db.on('error',()=>{process.exitCode=1;});
async function state(){
    return one(`SELECT pg_database_size(current_database())::int AS database,
        pg_total_relation_size('public.veo_event_inbox')::int AS inbox,
        pg_table_size('public.veo_event_inbox')::int AS heap,
        pg_relation_size('public.veo_event_inbox_pkey')::int AS primary,
        pg_relation_filenode('public.veo_event_inbox') AS file,
        pg_relation_filenode('public.veo_event_inbox_pkey') AS keyfile,
        (pg_relation_size('public.veo_event_inbox')/8192)::int AS blocks,
        (SELECT count(*)::int FROM app_private.veo_event_archive_keys) AS archived,
        (SELECT count(*)::int FROM app_private.veo_event_archives WHERE state='staged') AS staged,
        (SELECT count(*)::int FROM app_private.veo_history_reports) AS reports,
        (SELECT count(*)=5 AND bool_and(indisvalid AND indisready AND indislive)
            AND bool_or(indisprimary AND indexrelid='public.veo_event_inbox_pkey'::regclass
            AND pg_get_indexdef(indexrelid)='CREATE UNIQUE INDEX veo_event_inbox_pkey ON public.veo_event_inbox USING btree (event_key)')
            FROM pg_index WHERE indrelid='public.veo_event_inbox'::regclass) AS valid,
        count(*)::int AS rows,count(*) FILTER(WHERE status<>'done')::int AS pending,
        count(*) FILTER(WHERE status<>'done' AND last_error IS NOT NULL)::int AS failures,
        sum(attempts) FILTER(WHERE status<>'done')::int AS attempts
        FROM public.veo_event_inbox`);
}
async function health(){
    const h=await sampleArchiveHost();
    report.minFree=Math.min(report.minFree??report.availableDisk,h.disk_available_bytes);
    report.minMemory=Math.min(report.minMemory??report.availableMemory,h.memory_available_bytes);
    report.maxLoad=Math.max(report.maxLoad??0,h.load_1m,h.load_5m);
    assert(h.disk_available_bytes>750*1048576 && h.memory_available_bytes>80*1048576 &&
        h.load_1m<1 && h.load_5m<1);
}
const limits="SET LOCAL statement_timeout='45s'; SET LOCAL maintenance_work_mem='4MB'; SET LOCAL max_parallel_maintenance_workers=0";
try {
    assert.equal(process.argv.length,compact?3:2);
    await db.connect();
    await beginMaintenance(db,[],report,{repeatableRead:true});
    stage='snapshot';
    await db.query(`SET LOCAL timezone='UTC'; SET LOCAL datestyle='ISO,YMD'; SET LOCAL temp_buffers='2MB'; ${limits}`);
    await verifySources(db);
    const before=report.before=await state();
    assert(before.valid && before.blocks>0 && before.blocks<=35000 && before.rows<500000 &&
        before.primary<80000000 && !before.staged && report.availableDisk>950*1048576);
    const meta=await one(`SELECT current_setting('block_size')::int AS block_size,
        current_setting('server_version') AS version, current_setting('transaction_isolation') AS isolation,
        EXISTS(SELECT FROM pg_constraint WHERE conrelid='app_private.veo_event_archive_keys'::regclass AND contype='x') AS exact`);
    assert(meta.block_size===8192 && meta.isolation==='repeatable read' && meta.exact);
    report.version=meta.version;
    const bands=[];
    for(let start=0;start<before.blocks;start+=2048)bands.push(['('+start+',0)','('+(start+2048)+',0)']);
    if(!compact){
        stage='key-copy';
        await db.query('SAVEPOINT keys');
        const copied=await db.query('CREATE TEMP TABLE key_copy ON COMMIT DROP AS SELECT event_key FROM public.veo_event_inbox');
        assert.equal(copied.rowCount,before.rows);
        await health();
        stage='primary-key';
        await db.query('ALTER TABLE pg_temp.key_copy ADD PRIMARY KEY(event_key)');
        report.rebuiltPrimary=(await one("SELECT pg_indexes_size('pg_temp.key_copy')::int bytes")).bytes;
        stage='alternative-key';
        await db.query('ALTER TABLE pg_temp.key_copy DROP CONSTRAINT key_copy_pkey');
        await db.query('ALTER TABLE pg_temp.key_copy ADD EXCLUDE USING hash(event_key WITH =)');
        report.alternateKey=(await one("SELECT pg_indexes_size('pg_temp.key_copy')::int bytes")).bytes;
        await db.query('ROLLBACK TO keys');
        await health();
        stage='pack-heap';
        report.packedHeap=0;
        let rows=0;
        for(const [i,range] of bands.entries()){
            await db.query('SAVEPOINT chunk; CREATE TEMP TABLE packed (LIKE public.veo_event_inbox INCLUDING STORAGE INCLUDING COMPRESSION) ON COMMIT DROP');
            rows+=(await db.query(`INSERT INTO pg_temp.packed SELECT * FROM public.veo_event_inbox
                WHERE ctid>=$1::tid AND ctid<$2::tid`,range)).rowCount;
            report.packedHeap+=(await one("SELECT pg_table_size('pg_temp.packed')::int bytes")).bytes;
            await db.query('ROLLBACK TO chunk; RELEASE chunk');
            if(i%4===3)await delay(1500);
        }
        assert.equal(rows,before.rows);
        await health();
    }
    stage='archive-model';
    for(const sql of makeShadows)await db.query(sql);
    if(compact){
        for(const sql of setupReportShadow)await db.query(sql);
        report.reused=0;
    }
    const counts=report.simulation={scanned:0,kept:0,moved:0,groups:0,reportable:0,raw:0};
    for(const [i,range] of bands.entries()){
        stage='partition-'+i;
        const start=performance.now();
        const band=await one(partitionBand,[...range,counts.groups]);
        assert(band.kept+band.moved===band.scanned && band.maxrows<=250 && band.maxbytes<=262144);
        if(compact && band.groups){
            stage='pack-'+i;
            const bounds=[counts.groups+1,counts.groups+band.groups];
            assert.equal((await db.query(packRange,bounds)).rowCount,band.groups);
            const check=await one(compareRange,bounds);
            assert(check.groups===band.groups && !check.mismatches && check.reused<=band.reportable);
            report.reused+=check.reused;
        }
        for(const k of Object.keys(counts))counts[k]+=band[k];
        await delay(Math.min(8000,Math.max(1500,(performance.now()-start)*0.8)));
        if(i%3===2)await health();
    }
    assert.equal(counts.scanned,before.rows);
    assert(counts.kept>=before.pending);
    await health();
    stage='retained-indexes';
    await db.query('REINDEX TABLE pg_temp.kept');
    await db.query('ANALYZE pg_temp.kept');
    const sizes=report.modelBytes=await one(measureShadows);
    assert.equal(sizes.replayCount,counts.moved);
    assert.equal(sizes.reportCount,counts.groups);
    stage='queue-comparison';
    await health();
    report.queue=await one(compareQueue);
    assert(report.queue.same_selection && report.queue.same_pending && report.queue.selected===20);
    await delay(3000);
    await health();
    if(compact){
        const info=await one(`SELECT pg_total_relation_size('pg_temp.reduced')::int packed,
           (pg_total_relation_size('app_private.veo_event_archives')+pg_total_relation_size('storage.objects'))::int metadata,
           (SELECT count(*)::int FROM app_private.veo_event_archives WHERE state='committed') manifests`);
        assert(info.packed<sizes.reports && info.manifests>0);
        const metadata=Math.ceil(info.metadata*counts.groups/info.manifests);
        report.estimate={...info,metadataEstimate:metadata,
            database:before.database-before.inbox+sizes.retained+sizes.keys+info.packed+metadata};
    }else{
        stage='retained-alternative';
        await db.query('ALTER TABLE pg_temp.kept DROP CONSTRAINT kept_pkey');
        await db.query('ALTER TABLE pg_temp.kept ADD EXCLUDE USING hash(event_key WITH =)');
        report.retainedAlternate=(await one("SELECT pg_total_relation_size('pg_temp.kept')::int bytes")).bytes;
        assert.deepEqual(await one(compareQueue),report.queue);
        report.subtotals=estimates(before,report.packedHeap,report.rebuiltPrimary,sizes.retained,sizes.keys,sizes.reports);
    }
    stage='rollback';
    await db.query('ROLLBACK');
    stage='postcheck';
    await db.query("BEGIN READ ONLY; SET LOCAL statement_timeout='45s'; SET LOCAL max_parallel_workers_per_gather=0; SET LOCAL jit=off");
    assert((await one(`SELECT NOT EXISTS(SELECT FROM pg_class WHERE relnamespace=pg_my_temp_schema()
        AND relname IN ('key_copy','packed','kept','replay','reports','reduced')) AS clear`)).clear);
    report.after=await state();
    await db.query('ROLLBACK');
    for(const k in before)if(k!=='database')assert.equal(report.after[k],before[k]);
    report.passed=true;
} catch(e) {
    await db.query('ROLLBACK').catch(()=>{});
    report.failure={stage,code:e.code||'FAILED',position:e.position};
    process.exitCode=1;
} finally {
    await db.end().catch(()=>{});
    report.finished=new Date().toISOString();
    console.log(JSON.stringify(report,null,2));
}
