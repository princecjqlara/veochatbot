// New owner only. No Core writes, customer records or traffic changes.
import pg from 'pg';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {candidateOptions,candidateReport} from './lib/veo-third-database.mjs';
import {rehearseStandbyGroup} from './lib/veo-standby-rehearsal.mjs';
import {historyCodec,thirdHistoryProject,THIRD_HISTORY_OWNER as owner} from '../src/lib/veo-shard-history.mjs';

const mode=process.argv[2]||'trial';
const out={mode,phase:'configuration',trafficEnabled:false};
const hash=v=>createHash('sha256').update(v).digest('hex');
let db;
try {
    assert(['trial','install','verify'].includes(mode) && process.argv.length<=3);
    const env=process.env,project=thirdHistoryProject(env),config=candidateOptions(env);
    const base='https://'+project+'.supabase.co';
    assert.equal(env.VEO_SHARD_03_SUPABASE_URL,base);
    assert.equal(env.VEO_SHARD_03_READS,'false');
    assert(env.VEO_SHARD_02_DATA_KEY && env.VEO_SHARD_03_DATA_KEY!==env.VEO_SHARD_02_DATA_KEY);
    const codec=historyCodec(env,owner);
    const files=['owner','history','history-batch','customer','inbox','storage'].map(name=>
        fs.readFileSync('database/conversation-shards/'+name+'.sql','utf8').replace(/\r\n/g,'\n').replace(/^(BEGIN|COMMIT);$/gm,''));
    const fingerprint=hash(JSON.stringify([project,owner,files,hash(env.VEO_SHARD_03_DATA_KEY)]));
    const rpc=async(key,operation,body)=>{
        const r=await fetch(base+'/rest/v1/rpc/'+operation,{method:'POST',redirect:'error',
            signal:AbortSignal.timeout(12000),headers:{apikey:key,'Content-Type':'application/json'},body:JSON.stringify(body)});
        return {status:r.status,data:await r.json().catch(()=>null)};
    };
    const secret=env.VEO_SHARD_03_SECRET_KEY,pub=env.VEO_SHARD_03_PUBLISHABLE_KEY;
    assert(secret?.startsWith('sb_secret_')&&pub?.startsWith('sb_publishable_'));
    out.phase='connection';
    db=new pg.Client({...config,application_name:'veo_history_setup'});
    await db.connect();
    const one=async(q,p)=>(await db.query(q,p)).rows[0];
    await db.query("BEGIN READ ONLY; SET LOCAL statement_timeout='8s'");
    const state=await one(`SELECT pg_database_size(current_database()) bytes,
        current_setting('transaction_read_only')='on' read_only,
        (SELECT count(*)::int FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind IN ('r','p','v','m','f','S')) public_tables,
        EXISTS(SELECT FROM pg_namespace WHERE nspname IN ('app_private','veo_messages','veo_routing')) existing_workspace,
        (SELECT count(*)::int FROM pg_namespace WHERE nspname LIKE 'veo%') other_schemas,
        (SELECT count(*)::int FROM pg_index WHERE NOT indisvalid OR NOT indisready) invalid_indexes`);
    await db.query('ROLLBACK');
    out.phase='identity';
    assert(!state.invalid_indexes);
    if(!state.existing_workspace)assert(mode!=='verify'&&candidateReport(state).canReviewPlacement);
    await db.query((mode==='verify'?'BEGIN READ ONLY':'BEGIN')+";SET LOCAL lock_timeout='1s';SET LOCAL statement_timeout='10s';SET LOCAL idle_in_transaction_session_timeout='30s'");
    if(mode!=='verify')assert((await one("SELECT pg_try_advisory_xact_lock(hashtext('veo_history_install')) ok")).ok);
    if(!state.existing_workspace){
        out.phase='schema';
        assert((await one("SELECT NOT EXISTS(SELECT FROM pg_tables WHERE schemaname='public') AND to_regnamespace('veo_messages') IS NULL ok")).ok);
        await db.query(files[0]);
        await db.query('INSERT INTO veo_messages.identity(id) VALUES ($1)',[owner]);
        for(const sql of files.slice(1))await db.query(sql);
        await db.query('CREATE TABLE veo_messages.installation(fingerprint text PRIMARY KEY);REVOKE ALL ON ALL TABLES IN SCHEMA veo_messages FROM PUBLIC,anon,authenticated,service_role');
        await db.query('INSERT INTO veo_messages.installation VALUES ($1)',[fingerprint]);
    }
    out.phase='access';
    assert((await one(`SELECT (SELECT id FROM veo_messages.identity)=$1 AND
        (SELECT fingerprint FROM veo_messages.installation)=$2 AND
        NOT EXISTS(SELECT FROM unnest(ARRAY['anon','authenticated','service_role']) r WHERE has_schema_privilege(r,'veo_messages','USAGE'))
        AND (SELECT count(*)=5 AND bool_and(prosecdef AND has_function_privilege('service_role',oid,'EXECUTE')
            AND NOT has_function_privilege('anon',oid,'EXECUTE') AND NOT has_function_privilege('authenticated',oid,'EXECUTE'))
            FROM pg_proc WHERE pronamespace='public'::regnamespace AND proname IN
            ('veo_read_sealed_event','veo_read_sealed_batch','veo_customer_projection','veo_sealed_inbox','veo_history_capacity'))
        AND (SELECT count(*)=4 FROM pg_trigger WHERE tgfoid='veo_messages.check_growth()'::regprocedure AND tgenabled='O') ok`,[owner,fingerprint])).ok);
    out.bytes=Number((await one('SELECT pg_database_size(current_database()) n')).n);
    out.rows=await one(`SELECT (SELECT count(*)::int FROM veo_messages.history) history,
        (SELECT count(*)::int FROM veo_messages.customer_profiles) profiles,
        (SELECT count(*)::int FROM veo_messages.inbox) inbox,(SELECT count(*)::int FROM veo_messages.events) events`);
    if(mode!=='verify'){
        out.phase='encryption';
        await db.query('SAVEPOINT synthetic');
        const key=randomUUID(),page=randomUUID(),line=JSON.stringify({page_id:page,event_key:key,status:'done'});
        const ptr={page,tenant:randomUUID(),batch:randomUUID(),owner,digest:hash(line)};
        const id=codec.lookup(ptr,key),sealed=codec.seal(id,line);
        await db.query("INSERT INTO veo_messages.history(lookup,batch,sealed) VALUES(decode($1,'hex'),$2,decode($3,'hex'))",[id,ptr.batch,sealed]);
        await db.query('SET LOCAL ROLE service_role');
        const batch=await one('SELECT public.veo_read_sealed_batch($1,$2) data',[owner,JSON.stringify([{id,batch:ptr.batch}])]);
        assert.equal(codec.open(ptr,key,batch.data[id]),line);
        assert.equal((await one('SELECT public.veo_read_sealed_event($1,$2,$3) v',[randomUUID(),ptr.batch,id])).v,null);
        await db.query('ROLLBACK TO synthetic');
        assert(!(await one("SELECT EXISTS(SELECT FROM veo_messages.history WHERE lookup=decode($1,'hex')) present",[id])).present);
        out.syntheticRollback=true;
        if(mode==='trial' && state.existing_workspace){
            out.phase='standby-rehearsal';
            out.verifiedAndRolledBack=await rehearseStandbyGroup(db,env);
        }
    }
    await db.query(mode==='install'?'COMMIT':'ROLLBACK');
    out.committed=mode==='install';
    if(mode==='verify'){
        out.phase='api';
        const results=await Promise.all([secret,pub].map(key=>rpc(key,'veo_history_capacity',{p_owner:owner})));
        out.api=results.map(r=>r.status);
        assert(results[0].status===200 && results[0].data?.database_bytes>0 && [401,403,404].includes(results[1].status));
        out.verified=true;
    }
    out.phase='complete';
} catch(e){out.error=e.code||e.name;process.exitCode=1;}
finally{await db?.end().catch(()=>{});console.log(JSON.stringify(out));}
