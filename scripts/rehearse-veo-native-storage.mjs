// Compare actual PostgreSQL allocations using temporary copies. Never rewrite
// a live table or return a payload from the server.
import assert from 'node:assert/strict';
import {beginMaintenance,maintenanceClient} from './lib/veo-paused-maintenance.mjs';
import {sampleArchiveHost} from './lib/veo-archive-maintenance.mjs';
const db=maintenanceClient(),report={passed:false,mode:'rollback-only',tables:{}};
let stage='preflight';
const one=async sql=>(await db.query(sql)).rows[0];
const state=()=>one(`SELECT pg_relation_filenode('public.veo_event_inbox') inbox,
    pg_relation_filenode('public.veo_audit') audit,
    pg_total_relation_size('public.veo_event_inbox')::int inbox_bytes,
    pg_total_relation_size('public.veo_audit')::int audit_bytes,
    (SELECT count(*)::int FROM public.veo_event_inbox WHERE status<>'done') pending,
    (SELECT count(*)::int FROM app_private.veo_event_archives WHERE state='staged') staged`);
try{
    assert.equal(process.argv.length,2);
    await db.connect();
    await beginMaintenance(db,[],report,{repeatableRead:true});
    await db.query("SET LOCAL timezone='UTC'; SET LOCAL statement_timeout='30s'; SET LOCAL temp_buffers='3MB'");
    const before=report.before=await state();
    assert(before.inbox===23493 && before.inbox_bytes<330000000 && before.audit_bytes<20000000 && !before.staged);
    for(const [name,fields] of [['veo_event_inbox',['payload']],['veo_audit',['before_value','after_value']]]){
        stage=name;
        await db.query('SAVEPOINT samples');
        const sample=name==='veo_event_inbox'?' TABLESAMPLE SYSTEM(4) REPEATABLE(151226)':'';
        await db.query(`CREATE TEMP TABLE original ON COMMIT DROP AS
          SELECT * FROM public.${name}${sample}`);
        const sizes=report.tables[name]={};
        const read=t=>one(`SELECT count(*)::int AS rows,pg_table_size('pg_temp.${t}')::int allocated,
            sum(pg_column_size(r))::int tuples FROM pg_temp.${t} r`);
        const base=sizes.baseline=await read('original');
        assert(base.rows>1000 && base.rows<50000);
        for(const codec of ['pglz','lz4']){
            stage=name+'-'+codec;
            const h=await sampleArchiveHost();
            assert(h.memory_available_bytes>=96*1048576 && h.disk_available_bytes>850*1048576 && h.load_1m<1 && h.load_5m<1);
            await db.query('SAVEPOINT variant');
            try{
                await db.query('CREATE TEMP TABLE candidate (LIKE pg_temp.original) WITH(toast_tuple_target=256) ON COMMIT DROP');
                for(const field of fields)await db.query(`ALTER TABLE pg_temp.candidate
                  ALTER COLUMN ${field} SET STORAGE MAIN, ALTER COLUMN ${field} SET COMPRESSION ${codec}`);
                await db.query('INSERT INTO pg_temp.candidate TABLE pg_temp.original');
                const result=sizes[codec]=await read('candidate');
                assert.equal(result.rows,base.rows);
                const key=name==='veo_event_inbox'?'event_key':'id';
                const equal=await one(`SELECT count(*)::int n,bool_and(ROW(o.*) IS NOT DISTINCT FROM ROW(c.*)) same
                    FROM pg_temp.original o JOIN pg_temp.candidate c USING(${key})`);
                assert(equal.same && equal.n===base.rows);
                result.savings=base.allocated-result.allocated;
            }catch(e){
                if(codec!=='lz4' || e.code!=='0A000')throw e;
                sizes.lz4={unsupported:true};
            }
            await db.query('ROLLBACK TO variant; RELEASE variant');
        }
        await db.query('ROLLBACK TO samples; RELEASE samples');
    }
    stage='verify';
    await db.query('ROLLBACK');
    assert.deepEqual(await state(),before);
    report.passed=true;
}catch(e){
    await db.query('ROLLBACK').catch(()=>{});
    report.failure={stage,code:e.code||'FAILED',position:e.position};
    process.exitCode=1;
}finally{
    await db.end().catch(()=>{});
    console.log(JSON.stringify(report,null,2));
}
