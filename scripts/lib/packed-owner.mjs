import {createHash,createDecipheriv,hkdfSync,randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import {verifyShardKeyBackup} from './veo-local-recovery.mjs';
import {RESTORED_PROJECT} from './veo-restored-baseline.mjs';
import {SHARD_OWNER} from '../../src/lib/veo-shard-history.mjs';

export const definition=readFileSync('database/conversation-shards/packed-history.sql','utf8').replaceAll('\r','');
export const sha=data=>createHash('sha256').update(data).digest('hex');
export function recovery(){
    const key=Buffer.from(process.env.VEO_SHARD_02_DATA_KEY,'base64url');
    const dir=join(process.env.LOCALAPPDATA,'VEO-Recovery',RESTORED_PROJECT,'owner-pages-v1');
    const derived=hkdfSync('sha256',key,SHARD_OWNER,'VEO owner pages 2026-12 v1',32);
    verifyShardKeyBackup(key,SHARD_OWNER);
    function open(name){
        assert(/^(directory|manifest|batch-\d+)$/.test(name));
        const data=readFileSync(join(dir,name+'.bin'));
        const dec=createDecipheriv('aes-256-gcm',derived,data.subarray(0,12));
        dec.setAuthTag(data.subarray(12,28));dec.setAAD(Buffer.from(name));
        return JSON.parse(Buffer.concat([dec.update(data.subarray(28)),dec.final()]).toString('utf8'));
    }
    const manifest=open('manifest'), directory=open('directory');
    assert(manifest.length===51 && new Set(manifest.map(g=>g.batch)).size===51);
    assert(manifest.reduce((s,g)=>s+g.n,0)===398394 && directory.calendar_batches.length===48 && directory.offloaded.length===9426);
    const version=sha(definition+JSON.stringify(manifest)+sha(JSON.stringify(directory)));
    function batch(g){
        const copy=open('batch-'+manifest.indexOf(g));
        assert(copy.batch===g.batch && copy.digest===g.digest && copy.n===g.n && copy.rows.length===g.n);
        const digest=createHash('sha256');
        for(const {id,body} of copy.rows)digest.update(createHash('sha256').update(Buffer.from(id,'hex')).update(Buffer.from(body,'base64')).digest());
        assert(digest.digest('hex')===g.digest);
        return copy.rows;
    }
    return {manifest,version,directory,batch,dir};
}
export const one=async(db,sql,params)=>(await db.query(sql,params)).rows[0];
export const vacuumHistory='VACUUM (TRUNCATE ON, INDEX_CLEANUP ON, PARALLEL 0) veo_messages.history';
export function nextGroup(remaining,bytes){
    const group=[];
    let count=0;
    for(const g of remaining){
        if(group.length>=4 || count+g.n>30000)break;
        group.push(g);count+=g.n;
    }
    assert(group.length && bytes+group.length*8000000<350000000);
    return {group,count};
}
export async function prove(db,g,source='all'){
    assert(['all','normal','packed'].includes(source));
    const from=source==='packed'?`(SELECT substring(b FOR 32) lookup,substring(b FROM 33) sealed,batch
        FROM veo_messages.history_blocks CROSS JOIN LATERAL unnest(items) b WHERE batch=$1) records`
        :source==='all'?'veo_messages.history_all':'veo_messages.history';
    const r=await one(db,`SELECT count(*)::int n,encode(sha256(string_agg(sha256(lookup||sealed),''::bytea ORDER BY lookup)),'hex') proof
        FROM ${from} WHERE batch=$1`,[g.batch]);
    assert(r.n===g.n && r.proof===g.digest);
}
export async function pack(db,g){
    await prove(db,g,'normal');
    await db.query(`INSERT INTO veo_messages.history_blocks(batch,bucket,items)
        SELECT batch,get_byte(lookup,0)>>3,array_agg(lookup||sealed ORDER BY lookup)
        FROM veo_messages.history WHERE batch=$1 GROUP BY batch,get_byte(lookup,0)>>3`,[g.batch]);
    await prove(db,g,'packed');
    const count=await db.query('DELETE FROM veo_messages.history WHERE batch=$1',[g.batch]);
    assert(count.rowCount===g.n);
    await prove(db,g);
}
export async function reverse(db,g){
    // Consume the returned ciphertext in a separate statement, after removing
    // this batch's guard entries. The caller holds both locks until commit.
    await prove(db,g,'packed');
    await db.query(`CREATE TEMP TABLE unpack ON COMMIT DROP AS
        SELECT substring(b FOR 32) lookup, batch, substring(b FROM 33) sealed
        FROM veo_messages.history_blocks CROSS JOIN LATERAL unnest(items) b WHERE batch=$1`,[g.batch]);
    await db.query('DELETE FROM veo_messages.history_blocks WHERE batch=$1',[g.batch]);
    const put=await db.query('INSERT INTO veo_messages.history(lookup,batch,sealed) SELECT lookup,batch,sealed FROM pg_temp.unpack');
    assert(put.rowCount===g.n);
    await prove(db,g);
    await db.query('DROP TABLE pg_temp.unpack');
}
export async function readers(db,g,rows,other){
    const sample=rows.slice(0,other?24:25).map(r=>({...r,batch:g.batch}));
    if(other)sample.push(other);
    const items=sample.map(({id,batch})=>({id,batch}));
    await db.query('SET LOCAL ROLE service_role');
    const test=await one(db,`SELECT public.veo_read_sealed_event($1,$2,$3) single,
        public.veo_read_sealed_batch($1,$4) multiple,
        public.veo_read_sealed_event($5,$2,$3) denied,
        public.veo_read_sealed_event($1,$5,$3) missing`,[SHARD_OWNER,g.batch,sample[0].id,JSON.stringify(items),randomUUID()]);
    assert(test.denied===null && test.missing===null && test.single===Buffer.from(sample[0].body,'base64').toString('hex'));
    assert(Object.keys(test.multiple).length===items.length);
    for(const r of sample)assert(test.multiple[r.id]===Buffer.from(r.body,'base64').toString('hex'));
    await db.query('RESET ROLE');
}
