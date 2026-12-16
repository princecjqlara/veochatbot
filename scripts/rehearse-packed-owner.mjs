// Recover the encrypted backup on the isolated loopback PostgreSQL pilot only.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {config,client,assertDatabase} from './local-test/common.mjs';
import {recovery,definition,prove,pack,reverse,readers,one} from './lib/packed-owner.mjs';
import {SHARD_OWNER} from '../src/lib/veo-shard-history.mjs';
const report={phase:'backup',verified:0,reversed:0,passed:false};
const c=await config(),db=client(c);
try{
    const {manifest,directory,batch,version,dir}=recovery();
    await db.connect();await assertDatabase(db,c);
    await db.query("BEGIN; SET LOCAL jit=off; SET LOCAL work_mem='4MB'; SET LOCAL statement_timeout='15s'");
    report.phase='schema';
    for(const role of ['anon','authenticated','service_role']){
        if(!(await one(db,'SELECT to_regrole($1) IS NOT NULL ok',[role])).ok)await db.query('CREATE ROLE '+role);
    }
    assert((await one(db,"SELECT to_regnamespace('veo_messages') IS NULL ok")).ok);
    await db.query('CREATE SCHEMA veo_messages; CREATE TABLE veo_messages.identity(id uuid PRIMARY KEY)');
    await db.query('INSERT INTO veo_messages.identity VALUES ($1)',[SHARD_OWNER]);
    for(const name of ['history','history-batch']){
        const sql=readFileSync('database/conversation-shards/'+name+'.sql','utf8');
        await db.query(sql.replace(/^(BEGIN|COMMIT);\s*$/gm,''));
    }
    await db.query(definition);
    report.phase='directory';
    await db.query('CREATE TEMP TABLE routing_backup(name text, entries jsonb) ON COMMIT DROP');
    for(const [name,entries] of Object.entries(directory)){
        await db.query('INSERT INTO routing_backup VALUES($1,$2)',[name,JSON.stringify(entries)]);
        const saved=await one(db,'SELECT entries FROM routing_backup WHERE name=$1',[name]);
        assert(JSON.stringify(saved.entries)===JSON.stringify(entries));
    }
    report.phase='restore';
    const groups=[...manifest].sort((a,b)=>a.n-b.n);
    for(const g of groups){
        const rows=batch(g);
        for(let i=0;i<rows.length;i+=1000){
            await db.query(`INSERT INTO veo_messages.history(lookup,batch,sealed)
                SELECT decode(id,'hex'),$1,decode(body,'base64') FROM jsonb_to_recordset($2) r(id text,body text)`,
                [g.batch,JSON.stringify(rows.slice(i,i+1000))]);
        }
        await prove(db,g,'normal');
    }
    report.phase='reader-denial';
    const first=groups[0], test=batch(first)[0];
    for(const role of ['anon','authenticated']){
        await db.query('SAVEPOINT deny; SET LOCAL ROLE '+role);
        await assert.rejects(db.query('SELECT public.veo_read_sealed_event($1,$2,$3)',[SHARD_OWNER,first.batch,test.id]),{code:'42501'});
        await db.query('ROLLBACK TO deny');
    }
    report.phase='pack';
    for(const [index,g] of groups.entries()){
        const rows=batch(g);
        await pack(db,g);
        const other=groups[index+1];
        await readers(db,g,rows,other?{...batch(other)[0],batch:other.batch}:null);
        if(index===0 || index===1){
            await reverse(db,g);
            await prove(db,g,'normal');
            await pack(db,g);
            report.reversed+=g.n;
            const retry=await db.query("INSERT INTO veo_messages.history VALUES(decode($1,'hex'),$2,decode($3,'base64'))",[rows[0].id,g.batch,rows[0].body]);
            assert.equal(retry.rowCount,0);
            await db.query('SAVEPOINT conflict');
            await assert.rejects(db.query("INSERT INTO veo_messages.history VALUES(decode($1,'hex'),$2,decode($3,'base64'))",[rows[0].id,other.batch,rows[0].body]),{code:'23505'});
            await db.query('ROLLBACK TO conflict');
        }
        report.verified+=g.n;
        if(index%10===0)console.log(report.phase,index,report.verified);
    }
    assert(report.verified===398394);
    report.bytes=(await one(db,"SELECT pg_total_relation_size('veo_messages.history_blocks')::int bytes")).bytes;
    await db.query('ROLLBACK');
    assert((await one(db,"SELECT to_regnamespace('veo_messages') IS NULL ok")).ok);
    report.phase='complete';report.passed=true;
    writeFileSync(join(dir,'restore-proof.json'),JSON.stringify({version,...report}));
}catch(e){report.error=e.code||e.name;report.line=e.stack?.match(/rehearse-packed-owner.mjs:(\d+)/)?.[1];process.exitCode=1}
finally{await db.end().catch(()=>{});console.log(JSON.stringify(report))}
