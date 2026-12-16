// Isolated Windows pilot only. No remote connections, directory changes or
// persistent copies. The source is the verified pre-compaction recovery set.
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {join} from 'node:path';
import {config,client,assertDatabase} from './local-test/common.mjs';
import {recovery,one,definition,pack,prove} from './lib/packed-owner.mjs';
import {readHandoffBackup} from './lib/veo-handoff-backup.mjs';
import {SHARD_OWNER,THIRD_HISTORY_OWNER as standby,historyCodec} from '../src/lib/veo-shard-history.mjs';

const out={phase:'checks',batches:0,records:0,reads:0,sourceBytes:0,reversed:0};
let db;
try{
    assert(process.argv.length===2 && process.env.VEO_SHARD_03_READS==='false');
    const {manifest,directory,batch}=recovery();
    out.phase='key-backup';
    // The third owner uses its own DPAPI file. Never create a missing copy
    // from the current environment or put a key in the command line.
    const check=`$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Security
$path=Join-Path $env:LOCALAPPDATA 'VEO-Recovery/history-database-03/data-key-v1.dpapi'
$cipher=[IO.File]::ReadAllBytes($path)
$raw=[Security.Cryptography.ProtectedData]::Unprotect($cipher,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)
$encoded=[Convert]::ToBase64String($raw).TrimEnd('=').Replace('+','-').Replace('/','_')
if($encoded -cne $env:VEO_SHARD_03_DATA_KEY -and [Text.Encoding]::UTF8.GetString($raw) -cne $env:VEO_SHARD_03_DATA_KEY){exit 2}`;
    execFileSync(join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),
        ['-NonInteractive','-NoProfile','-Command',check],{windowsHide:true,timeout:30000,stdio:'ignore'});
    out.phase='manifest';
    const source=historyCodec(),target=historyCodec(process.env,standby);
    const candidates=directory.calendar_batches.map(({row})=>{
        const match=/^\((\d+),([a-f\d-]{36}),([a-f\d-]{36}),([a-f\d-]{36}),([a-f\d-]{36}),\d+,([a-f\d]{64}),(\d+),/.exec(row);
        assert(match);
        const [,number,id,owner,page,tenant,hash,n]=match;
        const group=manifest.find(g=>g.batch===id);
        assert(owner===SHARD_OWNER && group?.n===Number(n));
        return {number,id,owner,page,tenant,hash,group};
    }).sort((a,b)=>b.group.n-a.group.n);
    assert(new Set(candidates.map(c=>c.id)).size===48);
    const c=await config();
    db=client(c);
    await db.connect();
    await assertDatabase(db,c);
    out.phase='schema';
    await db.query("BEGIN; SET LOCAL jit=off; SET LOCAL work_mem='2MB'; SET LOCAL lock_timeout='500ms'");
    assert((await one(db,"SELECT to_regnamespace('veo_messages') IS NULL ok")).ok);
    for(const role of ['anon','authenticated','service_role']){
        if(!(await one(db,'SELECT to_regrole($1) IS NOT NULL ok',[role])).ok)await db.query('CREATE ROLE '+role);
    }
    await db.query('CREATE SCHEMA veo_messages; CREATE TABLE veo_messages.identity(id uuid PRIMARY KEY)');
    await db.query('INSERT INTO veo_messages.identity VALUES ($1)',[standby]);
    for(const name of ['history','history-batch']){
        const sql=readFileSync('database/conversation-shards/'+name+'.sql','utf8');
        await db.query(sql.replace(/^(BEGIN|COMMIT);\s*$/gm,''));
    }
    await db.query('CREATE TEMP TABLE mock_directory(number int PRIMARY KEY,owner_id uuid,batch uuid UNIQUE) ON COMMIT DROP');
    const copies=[];
    for(const {number,id,owner,page,tenant,hash,group} of candidates){
        out.phase='recover';
        const old=batch(group);
        const byKey=new Map(old.map(r=>[r.id,Buffer.from(r.body,'base64')]));
        const backup=readHandoffBackup(hash);
        assert(byKey.size===group.n && backup.length===group.n);
        const newBatch=randomUUID();
        const items=backup.map(({pointer:p,line})=>{
            assert(p.owner===owner && p.batch===id && p.page===page && p.tenant===tenant);
            const key=JSON.parse(line).event_key;
            const lookup=source.lookup(p,key),bytes=byKey.get(lookup);
            assert(bytes && source.open(p,key,bytes.toString('hex'))===line);
            byKey.delete(lookup);
            out.sourceBytes+=32+bytes.length;
            const ptr={...p,owner:standby,batch:newBatch};
            const next=target.lookup(ptr,key);
            assert(next!==lookup);
            return {id:next,sealed:target.seal(next,line),ptr,key,line};
        });
        assert(!byKey.size);
        const digest=createHash('sha256');
        for(const item of [...items].sort((a,b)=>a.id<b.id?-1:1)){
            digest.update(createHash('sha256').update(Buffer.from(item.id,'hex'))
                .update(Buffer.from(item.sealed,'hex')).digest());
        }
        copies.push({batch:newBatch,n:items.length,digest:digest.digest('hex'),sample:items.slice(0,25)});
        out.phase='restore';
        for(let i=0;i<items.length;i+=500){
            const chunk=items.slice(i,i+500).map(({id,sealed})=>({id,sealed}));
            const put=await db.query(`INSERT INTO veo_messages.history(lookup,batch,sealed)
                SELECT decode(id,'hex'),$1,decode(sealed,'hex') FROM jsonb_to_recordset($2) r(id text,sealed text)`,
                [newBatch,JSON.stringify(chunk)]);
            assert(put.rowCount===chunk.length);
        }
        await db.query('INSERT INTO pg_temp.mock_directory VALUES ($1,$2,$3)',[number,owner,id]);
        await db.query('SAVEPOINT assignment');
        const changed=await db.query(`UPDATE pg_temp.mock_directory SET owner_id=$1,batch=$2
            WHERE number=$3 AND owner_id=$4 AND batch=$5 RETURNING owner_id,batch`,[standby,newBatch,number,owner,id]);
        assert(changed.rowCount===1);
        const route=changed.rows[0];
        out.phase='service';
        await db.query('SET LOCAL ROLE service_role');
        for(let i=0;i<items.length;i+=25){
            const part=items.slice(i,i+25);
            const {data}=await one(db,'SELECT public.veo_read_sealed_batch($1,$2) data',
                [route.owner_id,JSON.stringify(part.map(({id})=>({id,batch:route.batch})))]);
            assert(Object.keys(data).length===part.length);
            for(const r of part)assert(target.open(r.ptr,r.key,data[r.id])===r.line);
            out.reads++;
        }
        const probe=items[0];
        const denial=await one(db,`SELECT public.veo_read_sealed_event($1,$2,$3) wrong_owner,
            public.veo_read_sealed_event($4,$5,$3) wrong_batch`,[owner,newBatch,probe.id,standby,id]);
        assert(denial.wrong_owner===null && denial.wrong_batch===null);
        out.phase='reverse';
        await db.query('ROLLBACK TO assignment; RELEASE SAVEPOINT assignment');
        const restored=await one(db,'SELECT * FROM pg_temp.mock_directory WHERE number=$1',[number]);
        assert(restored.owner_id===owner && restored.batch===id);
        const prior=backup[0];
        const priorId=source.lookup(prior.pointer,probe.key);
        assert(source.open(prior.pointer,probe.key,Buffer.from(old.find(r=>r.id===priorId).body,'base64').toString('hex'))===prior.line);
        out.reversed++;
        out.records+=items.length;
        out.batches++;
        // Sample enough complete batches to exceed 40 MB of source material.
        // This is not an estimate of space vacuum will release on the live host.
        if(out.sourceBytes>=40000000)break;
    }
    assert(out.sourceBytes>=40000000 && out.reversed===out.batches);
    const result=await one(db,`SELECT count(*)::int n,pg_total_relation_size('veo_messages.history')::int bytes
        FROM veo_messages.history`);
    assert(result.n===out.records);
    out.destinationBytes=result.bytes;
    out.phase='packed-comparison';
    await db.query(definition);
    for(const copy of copies){
        await pack(db,copy);
        await prove(db,copy,'packed');
        await db.query('SET LOCAL ROLE service_role');
        const {data}=await one(db,'SELECT public.veo_read_sealed_batch($1,$2) data',
            [standby,JSON.stringify(copy.sample.map(({id})=>({id,batch:copy.batch})))]);
        for(const r of copy.sample)assert(target.open(r.ptr,r.key,data[r.id])===r.line);
        await db.query('RESET ROLE');
    }
    const packed=await one(db,`SELECT pg_total_relation_size('veo_messages.history_blocks')::int bytes,
        NOT EXISTS(SELECT FROM veo_messages.history) empty`);
    assert(packed.empty && packed.bytes>0);
    out.packedRelationBytes=packed.bytes;
    out.packedSamples=copies.reduce((sum,g)=>sum+g.sample.length,0);
    await db.query('ROLLBACK');
    assert((await one(db,"SELECT to_regnamespace('veo_messages') IS NULL ok")).ok);
    out.phase='verified';
}catch(e){
    out.error=e.code||e.name;
    out.line=e.stack?.match(/rehearse-standby-recovery\.mjs:(\d+)/)?.[1];
    process.exitCode=1;
}finally{
    if(db)await db.end().catch(()=>{});
    console.log(JSON.stringify(out));
}
