// Frozen December 15 receipts. Prefixes save network bandwidth only. Require
// a proof over every full digest on each side before using any partition.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {SHARD_OWNER as second,THIRD_HISTORY_OWNER as third} from '../../src/lib/veo-shard-history.mjs';
import {readHandoffBackup} from '../lib/veo-handoff-backup.mjs';
import {digest} from '../lib/database-migration-safety.mjs';
export const calendar=`WITH per_peer AS MATERIALIZED (
 SELECT DISTINCT b.tenant_id,b.page_id,c.client_psid
 FROM app_private.veo_calendar_messages_compact c JOIN veo_routing.calendar_batches b ON c.history_number=b.number AND c.page_id=b.page_id
 WHERE b.number<=55
), placed AS MATERIALIZED (
 SELECT page_id,client_psid,veo_routing.history_contact_owner(tenant_id,page_id,app_private.veo_calendar_unpack_psid(client_psid)) owner_id FROM per_peer
)
SELECT c.history_number AS number,p.owner_id,count(*)::int n,
 encode(sha256(string_agg(c.history_digest,''::bytea ORDER BY c.history_digest)),'hex') proof, string_agg(substr(c.history_digest,1,8),''::bytea ORDER BY c.history_digest) FILTER (WHERE p.owner_id='344244fa-fc9d-4d63-8811-bee86d593d57') AS prefixes
 FROM app_private.veo_calendar_messages_compact c JOIN placed p USING(page_id,client_psid)
 WHERE c.history_number<=55 GROUP BY 1,2`;

export async function placement(core){
    await core.query("BEGIN READ ONLY; SET LOCAL statement_timeout='49s'; SET LOCAL work_mem='8MB'; SET LOCAL jit=off; SET LOCAL enable_mergejoin=off; SET LOCAL enable_nestloop=off");
    const {rows}=await core.query(calendar);
    await core.query('ROLLBACK');
    assert(rows.reduce((n,r)=>n+r.n,0)===388968&&rows.every(r=>[second,third].includes(r.owner_id)));
    return rows;
}
export function splitBackup(b,layout){
    const links=layout.filter(r=>r.number===b.number);
    assert.equal(links.reduce((n,r)=>n+r.n,0),b.n);
    const prefixes=new Set();
    const selected=links.find(r=>r.owner_id===third);
    if(selected){
        assert(selected.prefixes.length===selected.n*8);
        for(let i=0;i<selected.prefixes.length;i+=8)prefixes.add(selected.prefixes.toString('hex',i,i+8));
        assert(prefixes.size===selected.n);
    }
    const rows=readHandoffBackup(b.backup_hash);
    assert.equal(rows.length,b.n);
    const left=[],right=[],seen=new Set();
    for(const r of rows){
        const p=r.pointer,j=JSON.parse(r.line);
        assert(p.batch===b.batch&&p.page===b.page_id&&p.tenant===b.tenant_id&&p.owner===second);
        assert(j.page_id===p.page&&j.status==='done'&&j.event_key&&!seen.has(j.event_key));
        seen.add(j.event_key);
        assert(p.digest===digest(r.line));
        (prefixes.has(p.digest.slice(0,16))?right:left).push({...r,key:j.event_key});
    }
    for(const [owner,list] of [[second,left],[third,right]]){
        const group=links.find(r=>r.owner_id===owner);
        assert(list.length===(group?.n||0));
        if(list.length)assert.equal(digest(Buffer.from(list.map(r=>r.pointer.digest).sort().join(''),'hex')),group.proof);
    }
    return [left,right];
}
export function proof(items){
    const h=createHash('sha256');
    for(const {id,body} of [...items].sort((a,b)=>a.id===b.id?0:a.id<b.id?-1:1))
        h.update(createHash('sha256').update(Buffer.from(id,'hex')).update(body).digest());
    return h.digest('hex');
}
export async function stored(c,batch,packed){
    const source=packed?'veo_messages.history_all':'veo_messages.history';
    return (await c.query(`SELECT count(*)::int n,encode(sha256(string_agg(sha256(lookup||sealed),''::bytea ORDER BY lookup)),'hex') proof
        FROM ${source} WHERE batch=$1`,[batch])).rows[0];
}
