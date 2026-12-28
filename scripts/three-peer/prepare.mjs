// One-time bootstrap of six private, inert lists of routing slots per peer.
// No records, names, connection info or application data are included.
import {readFileSync,writeFileSync,existsSync,mkdirSync} from 'node:fs';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import pg from 'pg';
import {maintenanceClient} from '../lib/veo-paused-maintenance.mjs';
import {secondaryClient} from '../lib/veo-second-database.mjs';
import {candidateOptions} from '../lib/veo-third-database.mjs';
import {SHARD_OWNER,THIRD_HISTORY_OWNER} from '../../src/lib/veo-shard-history.mjs';
import {canRelieve} from '../lib/veo-live-offload.mjs';
import {storageGate} from '../lib/veo-headroom.mjs';
import {RESTORED_PROJECT} from '../lib/veo-restored-baseline.mjs';
import {preparePart,readPart,splitPlan,mergePlan,planId} from './target.mjs';

const dbs=[maintenanceClient(),secondaryClient(),new pg.Client(candidateOptions(process.env))];
const dir=join(process.env.LOCALAPPDATA,'VEO-Recovery',RESTORED_PROJECT);
const saved=join(dir,'three-peer-'+planId+'.json');
const apply=process.argv[2]==='--prepare';
let step='input';
try{
    assert(process.argv.length===(apply?3:2));
    const proposal=JSON.parse(readFileSync(existsSync(saved)?saved:'.vercel/three-peer-proposal.json','utf8'));
    const parts=splitPlan(proposal);
    const maps=mergePlan(parts);
    step='identity';
    await Promise.all(dbs.map(async(db,i)=>{
        await db.connect();
        await db.query("BEGIN; SET LOCAL statement_timeout='8s'; SET LOCAL lock_timeout='300ms'; SET LOCAL idle_in_transaction_session_timeout='40s'");
        const {rows:[state]}=await db.query(`SELECT current_user='postgres' AS privileged,pg_database_size(current_database())::int bytes,
            NOT EXISTS(SELECT FROM pg_index WHERE NOT indisvalid OR NOT indisready) ok`);
        assert(state.ok&&state.privileged&&storageGate(state.bytes+262144).ready);
        if(i===0){
            const {rows:[guard]}=await db.query("SELECT pg_try_advisory_xact_lock(hashtext('veo-online-history')) locked,public.veo_storage_status() s");
            assert(guard.locked&&canRelieve(guard.s)&&!existsSync(join(dir,'online-pending.json')));
        }else{
            const {rows}=await db.query("SELECT id=$1 ok,pg_try_advisory_xact_lock(hashtextextended('veo-owner-optional-storage',0)) locked FROM veo_messages.identity",[[SHARD_OWNER,THIRD_HISTORY_OWNER][i-1]]);
            assert(rows.length===1&&rows[0].ok&&rows[0].locked);
        }
    }));
    step='prepare';
    const staged=await Promise.all(dbs.map((db,i)=>preparePart(db,parts[i])));
    assert.deepEqual(mergePlan(staged),maps);
    if(apply&&!existsSync(saved)){
        mkdirSync(dir,{recursive:true});
        writeFileSync(saved,JSON.stringify(maps),{flag:'wx',mode:0o600});
    }
    step='commit';
    for(const db of dbs)await db.query(apply?'COMMIT':'ROLLBACK');
    if(apply){
        step='verify';
        assert.deepEqual(mergePlan(await Promise.all(dbs.map(db=>readPart(db)))),maps);
    }
    console.log({mode:apply?'prepared':'rolled_back',slots:parts.map(p=>p.reduce((n,r)=>n+r.slots.length,0)),serving:false});
}catch(e){
    await Promise.allSettled(dbs.filter(db=>db.readyForQuery).map(db=>db.query('ROLLBACK')));
    console.error({step,code:e.code||e.name});
    process.exitCode=1;
}finally{await Promise.allSettled(dbs.map(db=>db.end()));}
