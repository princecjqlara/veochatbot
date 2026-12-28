// Run from the VEO application with its verified local environment and CA.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {maintenanceClient,storageJob} from '../lib/veo-paused-maintenance.mjs';

const db=maintenanceClient();
const mode=process.argv[2]||'--trial';
const query=async(sql,args)=>(await db.query(sql,args)).rows;
const job='veo-storage-watch-v1';
const command='SELECT veo_uptime.tick();';
const check=async()=>query(`SELECT task,state,http_status,attempted_at,succeeded_at,archived_rows,batches,
    CASE WHEN task='event-archives' THEN next_check END AS earliest_check FROM veo_uptime.checks ORDER BY task`);
let stage='connect';
try {
    assert(['--trial','--install','--status','--pause','--resume','--rotate'].includes(mode));
    await db.connect();
    await db.query("BEGIN; SET LOCAL lock_timeout='1s'; SET LOCAL statement_timeout='28s'; SET LOCAL jit=off");
    const [identity]=await query(`SELECT current_user='postgres' AS admin,
        EXISTS(SELECT FROM cron.job WHERE active AND (${storageJob})) AS upkeep,
        to_regnamespace('veo_uptime') IS NOT NULL AS installed,
        EXISTS(SELECT FROM cron.job WHERE active AND (${storageJob}) IS NOT TRUE AND jobname IS DISTINCT FROM $1) AS others`,[job]);
    assert(identity.admin);
    const trial=mode==='--trial',install=mode==='--install'||trial;
    const rotating=mode==='--rotate';
    if (install||rotating||mode==='--resume') {
        stage='storage schedule preflight';
        assert(identity.upkeep&&!identity.others);
        const token=process.env.CRON_SECRET;
        assert(token?.length>=20&&!/[\r\n]/.test(token));
        const response=await fetch('https://veoworkspace2.vercel.app/api/cron/database-health',{
            headers:{authorization:'Bearer '+token},redirect:'error',signal:AbortSignal.timeout(20000)});
        assert(response.ok);
        const health=await response.json();
        assert(health.ok&&health.growth?.owner_fresh&&health.maintenance_healthy);
        const [local]=await query("SELECT public.veo_storage_status() AS health");
        assert.equal(local.health.growth.owner_checked_at,health.growth.owner_checked_at);
        assert(local.health.growth.owner_fresh);
    }
    if(install){
        stage='private schema';
        assert(!identity.installed);
        assert.equal((await query("SELECT FROM pg_extension WHERE extname='http'")).length,0);
        assert.equal((await query('SELECT FROM cron.job WHERE jobname=$1',[job])).length,0);
        await db.query(readFileSync(new URL('install.sql',import.meta.url),'utf8'));
    } else {
        stage='verify schedule';
        assert(identity.installed);
        const jobs=await query('SELECT jobid,schedule,active,command FROM cron.job WHERE jobname=$1 AND username=current_user AND database=current_database()',[job]);
        assert(jobs.length===1&&jobs[0].command===command&&jobs[0].schedule==='* * * * *');
        if(mode==='--pause'||mode==='--resume')await query('SELECT cron.alter_job($1,active:=$2)',[jobs[0].jobid,mode==='--resume']);
    }
    stage='permissions';
    const roles=await query(`SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role','authenticator')
        AND NOT has_schema_privilege(oid,'veo_uptime','USAGE')
        AND NOT has_table_privilege(oid,'veo_uptime.credential','SELECT')
        AND NOT has_function_privilege(oid,'veo_uptime.tick()','EXECUTE')`);
    assert.equal(roles.length,4);
    if(install||rotating){
        stage='protected credential';
        if(install)await query(`WITH k AS MATERIALIZED (SELECT encode(extensions.gen_random_bytes(32),'hex') AS secret)
            INSERT INTO veo_uptime.credential(key_id,ciphertext)
            SELECT vault.create_secret(secret,'veo-storage-watch-key-v1'),
            extensions.pgp_sym_encrypt($1,secret,'cipher-algo=aes256') FROM k`,[process.env.CRON_SECRET]);
        else await query(`UPDATE veo_uptime.credential c SET ciphertext=extensions.pgp_sym_encrypt($1,v.decrypted_secret,'cipher-algo=aes256')
            FROM vault.decrypted_secrets v WHERE c.key_id=v.id`,[process.env.CRON_SECRET]);
        stage='monitor proof';
        // Keep the test request strictly limited to recording health.
        const [archive]=await query("SELECT next_check::text due FROM veo_uptime.checks WHERE task='event-archives'");
        await query("UPDATE veo_uptime.checks SET next_check='infinity' WHERE task='event-archives'");
        await query(command);
        const proof=(await check())[0];
        console.log({monitor:proof.state,code:proof.http_status,measured:proof.succeeded_at});
        assert(proof.succeeded_at&&proof.http_status===200&&proof.state!=='stale');
        await query("UPDATE veo_uptime.checks SET next_check=$1 WHERE task='event-archives'",[archive.due]);
        if(install)await query("SELECT cron.schedule($1,'* * * * *',$2)",[job,command]);
    }
    const result=await check();
    const [schedule]=await query('SELECT active,schedule FROM cron.job WHERE jobname=$1',[job]);
    let alerts;
    if(mode==='--status'){
        const [health,archive]=result;
        const [current]=await query(`SELECT clock_timestamp() AS now,public.veo_storage_status() AS health`);
        const stale=(stamp,minutes)=>!stamp||current.now-stamp>minutes*60000;
        const faults=[],warnings=[];
        if(!schedule.active)faults.push('schedule_paused');
        if(!identity.upkeep||!current.health.maintenance_healthy)faults.push('upkeep');
        if(stale(health.succeeded_at,3)||!current.health.metrics_fresh||
            !current.health.resource_metrics_fresh||!current.health.growth?.owner_fresh)faults.push('stale_measurement');
        if(!['healthy','capacity_warning','paused'].includes(health.state))faults.push('monitor_'+health.state);
        if(['disabled','invalid_response','request_failed'].includes(archive.state))faults.push('archive_'+archive.state);
        if(stale(archive.succeeded_at,75))warnings.push('archive_overdue');
        if(archive.state==='deferred')warnings.push('archive_deferred');
        if(current.health.optional_work_paused)warnings.push('optional_work_paused');
        const g=current.health.growth;
        if(g?.pause_imports)warnings.push('imports_paused');
        if(g?.core?.week_at_risk)warnings.push('core_seven_day_capacity');
        if(g?.owner?.week_at_risk)warnings.push('history_seven_day_capacity');
        alerts={faults,warnings};
        process.exitCode=faults.length?1:warnings.length?2:0;
    }
    await db.query(trial?'ROLLBACK':'COMMIT');
    console.log(JSON.stringify({mode,trial,schedule,result,alerts},null,2));
} catch(e){
    await db.query('ROLLBACK').catch(()=>{});
    console.error({stage,code:e.code||e.name,line:e.stack?.match(/install\.mjs:(\d+)/)?.[1]});
    process.exitCode=1;
} finally {await db.end().catch(()=>{});}
