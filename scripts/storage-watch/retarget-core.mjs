// Run with the trusted CA and --env-file=.env.local. Default is a read-only audit.
// Applies only to the restored Core database, after deploying the new origin.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {maintenanceClient,storageJob} from '../lib/veo-paused-maintenance.mjs';
import {verifyDomain} from '../local-cron/vercel.mjs';

const oldOrigin='https://veoworkspace.vercel.app/',newOrigin='https://veoworkspace2.vercel.app/';
const tick='veo_uptime.tick()';
const signatures=new Map([
    [tick,'f88172c622cc99f67767e9399fc3949ec46b524a4ef558e9acf6ab1923ffa6fd'],
    ['public.veo_intake_notice_before_three_details(uuid,uuid,bigint)','3902b9a4b03f0ad4423c7ec0b229dea4b06970187bc033a2cdf9a4eca794129e'],
    ['public.veo_telegram_intake(uuid,bigint,bigint,text,jsonb)','6ee4d7e2173f4c8e2615f9e3368fe3ebd7ea73df9562bf54e1ecef4dbc6b1d1e'],
    ['public.veo_telegram_intake_before_command_controls(uuid,bigint,bigint,text,jsonb)','30167c22a5648b08cc8401c9c57430b383d96c198679ffcb9df37f8d3e9e3304']
]);
const anchor='    SELECT extensions.pgp_sym_decrypt';
const gate=`    -- Suppress only the intervening minute when both samples remain fresh.
    -- Preserve the archive window and all original capacity thresholds.
    IF EXISTS (
        SELECT FROM veo_uptime.checks h
        WHERE h.task='database-health' AND (
            (h.http_status=402 AND h.attempted_at>statement_timestamp()-interval '9 minutes 30 seconds')
            OR (h.http_status=200 AND h.state IN ('healthy','capacity_warning','paused')
                AND h.succeeded_at>statement_timestamp()-interval '90 seconds'
                AND EXISTS (SELECT FROM app_private.veo_storage_state s
                    WHERE s.singleton AND s.metrics_checked_at=s.metrics_ok_at
                    AND s.resource_metrics_at>statement_timestamp()-interval '90 seconds')
                AND EXISTS (SELECT FROM app_private.veo_owner_capacity o
                    WHERE o.singleton AND o.available AND o.measured_at>statement_timestamp()-interval '90 seconds')
                AND (h.state='paused' OR EXISTS (SELECT FROM veo_uptime.checks a
                    WHERE a.task='event-archives' AND a.next_check>statement_timestamp())))
        )
    ) THEN RETURN; END IF;
`;
const normalize=value=>value.replaceAll('\r','');
function transform(signature,value,mode){
    const original=normalize(value);
    const base=original.replaceAll(newOrigin,oldOrigin).replace(gate,'');
    assert.equal(base.split(oldOrigin).length,2);
    const target=mode==='--rollback'?base:base.replace(oldOrigin,newOrigin);
    if(signature!==tick||mode!=='--apply')return target;
    assert.equal(base.split(anchor).length,2);
    return target.replace(anchor,gate+anchor);
}
async function main(){
    const mode=process.argv[2]||'--audit';
    assert(['--apply','--rollback','--audit','--origin-only'].includes(mode)&&process.argv.length<=3);
    const destination=mode==='--rollback'?oldOrigin:newOrigin;
    if(mode!=='--audit'){
        const link=JSON.parse(readFileSync('.vercel/project.json','utf8'));
        assert.equal(link.projectName,new URL(destination).hostname.split('.')[0]);
        assert(await verifyDomain(link,destination));
        assert(process.env.CRON_SECRET?.length>=20);
        const res=await fetch(destination+'api/cron/database-health',{
            headers:{authorization:'Bearer '+process.env.CRON_SECRET},redirect:'error',signal:AbortSignal.timeout(24000)});
        assert(res.ok);
        const health=await res.json();
        assert(health.ok&&health.metrics_fresh&&health.resource_metrics_fresh&&health.growth?.owner_fresh&&health.maintenance_healthy);
    }
    const db=maintenanceClient();
    try{
        await db.connect();
        await db.query(mode==='--audit'?'BEGIN READ ONLY':'BEGIN');
        await db.query("SET LOCAL lock_timeout='1s'; SET LOCAL statement_timeout='6s'; SET LOCAL jit=off; SET LOCAL search_path=pg_catalog,public,pg_temp");
        if(mode!=='--audit'){
            const lock=await db.query("SELECT pg_try_advisory_xact_lock(hashtext('veo-storage-watch-v1')) AS held");
            assert(lock.rows[0].held);
        }
        const schedule=await db.query(`SELECT current_user='postgres' AS owner,
            EXISTS (SELECT FROM cron.job WHERE active AND (${storageJob})) AS upkeep,
            EXISTS (SELECT FROM cron.job WHERE jobname='veo-storage-watch-v1' AND active
                AND command='SELECT veo_uptime.tick();' AND schedule='* * * * *'
                AND username=current_user AND database=current_database()) AS watch`);
        assert.deepEqual(schedule.rows,[{owner:true,upkeep:true,watch:true}]);
        const read=async signature=>(await db.query(`SELECT pg_get_functiondef(p.oid) AS def, prosrc, proacl::text AS acl
             FROM pg_proc p WHERE p.oid=$1::regprocedure AND pg_get_userbyid(proowner)=current_user`,[signature])).rows[0];
        let modified=0;
        for(const [signature,fingerprint] of signatures){
            const before=await read(signature);
            const canonical=transform(signature,before.prosrc,'--rollback');
            assert.equal(createHash('sha256').update(canonical).digest('hex'),fingerprint);
            const current=normalize(before.prosrc);
            const desired=transform(signature,current,mode==='--audit'?'--apply':mode);
            assert(['--apply','--rollback','--origin-only'].some(m=>transform(signature,current,m)===current));
            if(current===desired)continue;
            modified++;
            if(mode==='--audit')continue;
            await db.query(transform(signature,before.def,mode));
            const after=await read(signature);
            assert(normalize(after.prosrc)===desired&&after.acl===before.acl);
        }
        await db.query(mode==='--audit'?'ROLLBACK':'COMMIT');
        console.log(JSON.stringify({mode,functionsChecked:signatures.size,changes:modified,schedulesChanged:false}));
    }catch(e){await db.query('ROLLBACK').catch(()=>{});throw e;}
    finally{await db.end().catch(()=>{});}
}
main().catch(e=>{console.error({error:e.code||e.name,line:e.stack?.match(/retarget-core\.mjs:(\d+)/)?.[1]});process.exitCode=1;});
