// Measure allocation through commits and vacuum on local, session-only tables.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {config,client,assertDatabase} from './local-test/common.mjs';
import {recovery,definition,pack,prove,one,nextGroup,vacuumHistory} from './lib/packed-owner.mjs';

const c=await config(),local=client(c);
const db={query:(sql,args)=>local.query(sql.replaceAll('veo_messages.history','pg_temp.history'),args)};
const size=async()=>Number((await one(db,`SELECT pg_total_relation_size('pg_temp.history')
    +pg_total_relation_size('pg_temp.history_blocks') bytes`)).bytes);
const out={phase:'setup',groups:0,verified:0};
try{
    const {dir,version,manifest,batch}=recovery();
    await local.connect();await assertDatabase(local,c);
    await local.query("SET search_path=pg_temp,pg_catalog; SET jit=off; SET work_mem='2MB'; SET maintenance_work_mem='6MB'; SET max_parallel_workers_per_gather=0");
    const schema=readFileSync('database/conversation-shards/history.sql','utf8');
    const table=sql=>sql.slice(sql.indexOf('CREATE TABLE'),sql.indexOf('REVOKE ALL'))
        .replace('CREATE TABLE','CREATE TEMP TABLE');
    const view=definition.slice(definition.indexOf('CREATE VIEW'),definition.indexOf('REVOKE ALL ON veo_messages.history_all'));
    await db.query(table(schema)+table(definition)+view.replace('CREATE VIEW','CREATE TEMP VIEW'));
    out.phase='load';
    // Vary the insertion order to cover a small, fragmented tail.
    for(const g of [...manifest].sort((a,b)=>b.n-a.n)){
        const rows=batch(g);
        for(let i=0;i<rows.length;i+=1000)await db.query(`INSERT INTO veo_messages.history
            SELECT decode(id,'hex'),$1,decode(body,'base64')
            FROM jsonb_to_recordset($2) r(id text,body text)`,[g.batch,JSON.stringify(rows.slice(i,i+1000))]);
    }
    out.phase='pilot';
    out.start=out.peak=await size();
    const pilot=manifest.find(g=>g.n===7);
    await db.query('BEGIN');
    await pack(db,pilot);
    await db.query('COMMIT');
    while(true){
        const rows=(await db.query(`SELECT batch FROM veo_messages.history GROUP BY batch
            ORDER BY max((ctid::text::point)[0]) DESC`)).rows;
        if(!rows.length)break;
        const {group}=nextGroup(rows.map(r=>manifest.find(g=>g.batch===r.batch)),await size()+13000000);
        out.phase='pack';
        await db.query('BEGIN');
        for(const g of group)await pack(db,g);
        out.peak=Math.max(out.peak,await size());
        await db.query('COMMIT');
        out.phase='vacuum';
        await db.query(vacuumHistory);
        out.groups++;
        console.log('Group',out.groups,'allocation',await size());
    }
    out.phase='audit';
    for(const g of manifest){await prove(db,g,'packed');out.verified+=g.n;}
    assert(out.verified===398394);
    await db.query('REINDEX TABLE veo_messages.history');
    out.end=await size();
    out.reclaimed=out.start-out.end;
    assert(out.peak+13000000<350000000 && out.reclaimed>38763454);
    out.phase='complete';
    writeFileSync(join(dir,'space-proof.json'),JSON.stringify({version,...out}));
}catch(e){
    out.error=e.code||e.name;out.line=e.stack?.match(/rehearse-owner-space\.mjs:(\d+)/)?.[1];process.exitCode=1;
}finally{await local.end().catch(()=>{});console.log(JSON.stringify(out))}
