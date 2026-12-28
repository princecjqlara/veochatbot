// No persistent writes. Keep sensitive values in PostgreSQL, including query plans.
// The bounded fixture includes complete Page/peer groups and the busiest contacts.
import assert from 'node:assert/strict';
import {maintenanceClient} from '../lib/veo-paused-maintenance.mjs';
import {canRelieve} from '../lib/veo-live-offload.mjs';
import {responseFlags,compareFlags,prepareCases,queries} from '../lib/veo-calendar-index-trial.mjs';

const db=maintenanceClient();
const one=async(sql,args)=>(await db.query(sql,args)).rows[0];
const report={phase:'preflight',mode:'rollback',tests:{}};
const table='app_private.veo_calendar_messages_compact';
const indexes=['veo_calendar_messages_compact_pkey','veo_calendar_compact_conversation','veo_calendar_compact_date','veo_calendar_history_time'];
const catalog=async()=> (await db.query(`SELECT indexrelid,pg_get_indexdef(indexrelid) def,
    pg_relation_filenode(indrelid) heap,pg_relation_filenode(indexrelid) file
    FROM pg_index WHERE indrelid='${table}'::regclass AND indisready AND indisvalid AND indislive ORDER BY indexrelid`)).rows;
async function health(){
    const {s,n}=await one('SELECT public.veo_storage_status() s,pg_database_size(current_database())::int n');
    assert(canRelieve(s)&&s.disk_available_bytes>1100000000&&s.resources.memory_available_bytes>=120000000);
    assert(s.resources.load_1m<1&&s.resources.load_5m<1&&!s.optional_work_paused);
    assert(n<400000000);
    return n;
}
const cases={...queries,
    history:`SELECT count(*)::int n,bit_xor(hashtextextended(encode(message_id,'hex'),0)) AS checksum FROM
        (SELECT message_id FROM pg_temp.cal_sample c JOIN pg_temp.cal_focus f USING(page_id)
         WHERE c.history_evidence IS NOT NULL AND c.history_received<=now()
         AND c.occurred_at BETWEEN f.starts-interval '30 days' AND f.starts+interval '30 days'
         ORDER BY c.occurred_at FETCH FIRST 251 ROWS WITH TIES) z`,
    crm:`SELECT count(*)::int n,bit_xor(hashtextextended(encode(message_id,'hex'),0)) AS checksum
        FROM pg_temp.cal_heavy h CROSS JOIN LATERAL
            (SELECT m.message_id FROM pg_temp.cal_sample m
             WHERE h.page_id=m.page_id AND m.client_psid=h.client_psid AND m.outbound
             AND m.occurred_at<=h.ends ORDER BY m.occurred_at DESC,m.message_id LIMIT 5) x`};
async function measure(sql){
    const times=[],used=new Set(); let filtered=0;
    for(let i=0;i<3;i++){
        const plan=(await one('EXPLAIN (ANALYZE,FORMAT JSON,TIMING OFF) '+sql))['QUERY PLAN'][0];
        times.push(plan['Execution Time']);
        let removed=0;
        function visit(node){
            if(node['Index Name'])used.add(node['Index Name']);
            removed+=(node['Rows Removed by Filter']||0)*(node['Actual Loops']||0);
            for(const child of node.Plans||[])visit(child);
        }
        visit(plan.Plan);
        filtered=Math.max(filtered,removed);
    }
    return {ms:times.sort((a,b)=>a-b)[1],indexes:[...used],filtered};
}
try{
    assert(process.argv.length===2);
    await db.connect();
    await db.query(`BEGIN; SET LOCAL work_mem='2MB';SET LOCAL maintenance_work_mem='6MB';
        SET LOCAL jit=off;SET LOCAL lock_timeout='200ms';SET LOCAL statement_timeout='8s';
        SET LOCAL idle_in_transaction_session_timeout='8s';SET LOCAL transaction_timeout='50s';
        SET LOCAL max_parallel_workers_per_gather=0;SET LOCAL max_parallel_maintenance_workers=0;
        SET LOCAL TIME ZONE 'Asia/Manila'`);
    const locks=await one(`SELECT pg_try_advisory_xact_lock(hashtext('veo-online-history'))
        AND pg_try_advisory_xact_lock(hashtextextended('veo-heavy-background-capacity',0)) ok`);
    assert(locks.ok);
    report.before=await health();
    assert(report.before<396500000);
    const original=await catalog();
    assert(original.length===4 && indexes.every(i=>original.some(r=>r.def.includes(i))));
    assert(original.some(r=>r.def.endsWith('USING btree (client_psid, outbound, occurred_at)')));
    report.phase='sample';
    await db.query("SET LOCAL enable_hashagg=off");
    await db.query(`CREATE TEMP TABLE cal_people ON COMMIT DROP AS
        WITH keys AS (
            SELECT client_psid FROM ${table}
            GROUP BY client_psid ORDER BY count(*) DESC,client_psid LIMIT 4
        ), busiest AS (
            SELECT DISTINCT m.page_id,k.client_psid FROM keys k CROSS JOIN LATERAL
            (SELECT page_id FROM ${table} m WHERE m.client_psid=k.client_psid OFFSET 0) m
        ), focus AS (
            SELECT page_id,date_trunc('day',occurred_at) starts FROM ${table} WHERE NOT outbound
            GROUP BY 1,2 ORDER BY count(*) DESC,1,2 LIMIT 1
        ), active AS (
            SELECT DISTINCT m.page_id,m.client_psid FROM ${table} m JOIN focus f USING(page_id)
            WHERE NOT m.outbound AND m.occurred_at>=f.starts AND m.occurred_at<f.starts+interval '1 day'
            ORDER BY m.page_id,m.client_psid LIMIT 100
        ) SELECT * FROM busiest UNION SELECT * FROM active`);
    await db.query('SET LOCAL enable_hashagg=on;ANALYZE pg_temp.cal_people');
    const copy=await db.query(`CREATE TEMP TABLE cal_sample ON COMMIT DROP AS
        SELECT m.* FROM pg_temp.cal_people p CROSS JOIN LATERAL
          (SELECT * FROM ${table} x WHERE x.page_id=p.page_id AND x.client_psid=p.client_psid OFFSET 0) m
        LIMIT 7401`);
    report.sample=copy.rowCount;
    assert(report.sample>500&&report.sample<=7400);
    await db.query('CREATE UNIQUE INDEX trial_identity ON pg_temp.cal_sample(page_id,message_id)');
    await db.query('CREATE INDEX trial_history ON pg_temp.cal_sample(page_id,occurred_at) WHERE history_evidence IS NOT NULL');
    for(const sql of prepareCases)await db.query(sql);
    const baseline={};
    for(const [name,spec] of [['timed','client_psid,outbound,occurred_at'],['grouped','client_psid,outbound']]){
        report.phase=name;
        await health();
        await db.query('CREATE INDEX trial_lookup ON pg_temp.cal_sample ('+spec+')');
        const test=report.tests[name]={};
        test.bytes=(await one("SELECT pg_relation_size('pg_temp.trial_lookup')::int n")).n;
        if(name==='timed')await db.query('CREATE TEMP TABLE cal_expect ON COMMIT DROP AS '+responseFlags);
        test.flags=await one(compareFlags);
        assert(test.flags.identical&&test.flags.inbound>0);
        for(const [k,sql] of Object.entries(cases)){
            report.phase=name+'-'+k;
            const r=await one(sql);
            assert(r.n>0);
            if(name==='timed')baseline[k]=r;
            else assert.deepEqual(r,baseline[k]);
            test[k]=await measure(sql);
        }
        await db.query('DROP INDEX pg_temp.trial_lookup');
    }
    report.peakSample=await health();
    await db.query('ROLLBACK');
    await db.query("BEGIN READ ONLY; SET LOCAL lock_timeout='200ms'; SET LOCAL statement_timeout='2s'");
    assert.deepEqual(await catalog(),original);
    assert((await one("SELECT to_regclass('pg_temp.cal_sample') IS NULL clean")).clean);
    await db.query('ROLLBACK');
    const {timed,grouped}=report.tests;
    report.slowCases=Object.keys(cases).filter(k=>grouped[k].ms>Math.max(timed[k].ms*2,timed[k].ms+2));
    report.phase='rolled back';
}catch(e){
    report.error=e.code||e.name;
    report.line=e.stack?.match(/core-calendar-probe.mjs:(\d+)/)?.[1];
    await db.query('ROLLBACK').catch(()=>{});
    process.exitCode=1;
}finally{await db.end();console.log(JSON.stringify(report));}
