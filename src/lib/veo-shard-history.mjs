import { createHash, createHmac, createCipheriv, createDecipheriv, randomBytes, hkdfSync } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';

export const SHARD_PROJECT = 'wwxxvfgylzlhmjrffblx';
export const SHARD_OWNER = 'b84e87ab-c189-4137-b315-27a3a8261e71';
export const THIRD_HISTORY_OWNER = '344244fa-fc9d-4d63-8811-bee86d593d57';
const digest = data => createHash('sha256').update(data).digest('hex');
function check(ok) { if (!ok) throw new Error('Conversation record unavailable'); }

// Pin the remote host independently of both the supplied pointer and the URL.
export function thirdHistoryProject(env) {
    const ref = env.VEO_SHARD_03_PROJECT_REF;
    check(typeof ref === 'string' && digest(ref) === 'b70b5d111731411d85d2253e0e79ac6515858a6b70eff6357a28ba63dc73f830');
    return ref;
}

// Keep both customer identifiers and message contents opaque in the owner project.
export function historyCodec(env = process.env, owner = SHARD_OWNER) {
    check(owner === SHARD_OWNER || owner === THIRD_HISTORY_OWNER);
    const encoded = owner === SHARD_OWNER ? env.VEO_SHARD_02_DATA_KEY : env.VEO_SHARD_03_DATA_KEY;
    if (owner === THIRD_HISTORY_OWNER) check(encoded !== env.VEO_SHARD_02_DATA_KEY);
    const key = Buffer.from(encoded || '', 'base64url');
    check(key.length === 32 && key.toString('base64url') === encoded);
    const derive = name => hkdfSync('sha256', key, owner, 'veo-history-v1/' + name, 32);
    const lookupKey = derive('lookup'), dataKey = derive('content');
    function lookup(pointer, eventKey) {
        check(pointer.owner === owner && pointer.page && pointer.tenant && pointer.batch && eventKey);
        return createHmac('sha256', lookupKey).update(JSON.stringify([
            pointer.owner, pointer.tenant, pointer.page, pointer.batch, eventKey
        ])).digest('hex');
    }
    function seal(id, line) {
        const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', dataKey, iv);
        cipher.setAAD(Buffer.from(id, 'hex'));
        const body = Buffer.concat([cipher.update(gzipSync(line)), cipher.final()]);
        return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('hex');
    }
    function open(pointer, eventKey, hex) {
        check(typeof hex === 'string' && hex.length >= 58 && hex.length <= 524288 && hex.length % 2 === 0 && /^[a-f0-9]+$/.test(hex));
        const bytes = Buffer.from(hex, 'hex');
        const cipher = createDecipheriv('aes-256-gcm', dataKey, bytes.subarray(0,12));
        cipher.setAAD(Buffer.from(lookup(pointer,eventKey), 'hex'));
        cipher.setAuthTag(bytes.subarray(12,28));
        const raw = gunzipSync(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]), {maxOutputLength:262144});
        check(digest(raw) === pointer.digest);
        const line = raw.toString('utf8'), row = JSON.parse(line);
        check(row.event_key === eventKey && row.page_id === pointer.page && row.status === 'done');
        return line;
    }
    return {lookup, seal, open};
}

async function requestHistory(pointer, operation, body, signal, env) {
    const third = pointer.owner === THIRD_HISTORY_OWNER;
    check(third ? env.VEO_SHARD_03_READS === 'true' : pointer.owner === SHARD_OWNER);
    const project = third ? thirdHistoryProject(env) : SHARD_PROJECT;
    const url = 'https://' + project + '.supabase.co';
    const get = name => env[(third ? 'VEO_SHARD_03_' : 'VEO_SHARD_02_') + name];
    check(get('PROJECT_REF') === project && get('SUPABASE_URL') === url && get('SECRET_KEY'));
    const response = await fetch(url + '/rest/v1/rpc/' + operation, {
        method:'POST', redirect:'error', cache:'no-store',
        signal:AbortSignal.any([signal,AbortSignal.timeout(6000)]),
        headers:{apikey:get('SECRET_KEY'),'Content-Type':'application/json'},
        body:JSON.stringify({p_owner:pointer.owner,...body})
    });
    check(response.ok);
    return response.json();
}

export async function readShardedEvent(db, actor, page, key, signal) {
    const authorize = async () => {
        const result = await db.rpc('veo_shard_record', {p_actor:actor,p_page:page,p_key:key});
        if (result.error) throw Object.assign(new Error('History unavailable'),{code:result.error.code});
        return result.data;
    };
    const pointer = await authorize();
    if (!pointer) return null;
    check(pointer.page === page);
    const codec = historyCodec(process.env,pointer.owner);
    const sealed = await fetchSealed(pointer, codec.lookup(pointer,key), signal);
    const line = codec.open(pointer,key,sealed);
    const fresh = await authorize();
    check(fresh && ['owner','tenant','page','batch','digest'].every(k => pointer[k] === fresh[k]));
    signal.throwIfAborted();
    return line;
}

export function fetchSealed(pointer,lookup,signal,env=process.env) {
    return requestHistory(pointer,'veo_read_sealed_event',{p_batch:pointer.batch,p_lookup:lookup},signal,env);
}

export async function readHistoryBatch(routes,signal,env=process.env) {
    check(routes.length>0 && routes.length<=25);
    const codec=historyCodec(env,routes[0].owner);
    const items=routes.map(r=>({id:codec.lookup(r,r.key),batch:r.batch}));
    check(new Set(items.map(i=>i.id)).size===items.length);
    const data=await requestHistory(routes[0],'veo_read_sealed_batch',{p_items:items},signal,env);
    check(data && Object.keys(data).length===items.length);
    return routes.map((r,i)=>{
        const line=codec.open(r,r.key,data[items[i].id]);
        const row=JSON.parse(line);
        check(row.payload?.entry?.[0]?.id && Number.isFinite(Date.parse(row.occurred_at)));
        return {seq:r.seq,event:{p_fb_page:row.payload.entry[0].id,p_key:r.key,p_at:row.occurred_at,p_payload:row.payload}};
    });
}
