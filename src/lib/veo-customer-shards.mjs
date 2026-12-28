import { createHmac, hkdfSync, randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { SHARD_OWNER, SHARD_PROJECT, THIRD_HISTORY_OWNER, thirdHistoryProject } from './veo-shard-history.mjs';

function check(condition, status = 503) {
    if (!condition) throw Object.assign(new Error('Customer profile unavailable'), {status});
}

function knownOwner(owner) {
    return owner === SHARD_OWNER || owner === THIRD_HISTORY_OWNER;
}

// Destination and credential must agree with the Core-assigned owner.
// Database 3 stays inactive until the same explicit switch as history reads.
export function customerDestination(owner, env = process.env) {
    const third = owner === THIRD_HISTORY_OWNER;
    check(third ? env.VEO_SHARD_03_READS === 'true' : owner === SHARD_OWNER);
    const project = third ? thirdHistoryProject(env) : SHARD_PROJECT;
    const url = 'https://' + project + '.supabase.co';
    const get = name => env[(third ? 'VEO_SHARD_03_' : 'VEO_SHARD_02_') + name];
    const secret = get('SECRET_KEY');
    check(get('PROJECT_REF') === project && get('SUPABASE_URL') === url && secret);
    if (third) check(secret !== env.VEO_SHARD_02_SECRET_KEY);
    if (!secret) throw new Error('Missing destination credential');
    return {url,secret};
}

// Never expose raw customer identifiers or the Core revision to the destination.
// Bind the ciphertext to one customer, virtual bucket, generation and revision.
export function customerCodec(route, env = process.env) {
    check(knownOwner(route.owner) && Number.isInteger(route.slot) && route.slot >= 0 && route.slot < 1024);
    return sealedRecord(route,env,'veo-customer-v1/');
}

export function inboxCodec(route,env = process.env) {
    check(knownOwner(route.owner) && route.key && route.tenant && route.page && route.peer && route.seq && route.digest);
    return sealedRecord({...route,customer:route.key,slot:route.peer,generation:route.seq,version:route.digest},env,'veo-inbox-v1/');
}

function sealedRecord(route,env,domain) {
    const third = route.owner === THIRD_HISTORY_OWNER;
    const encoded = third ? env.VEO_SHARD_03_DATA_KEY : env.VEO_SHARD_02_DATA_KEY;
    if (third) check(encoded !== env.VEO_SHARD_02_DATA_KEY);
    const key = Buffer.from(encoded || '', 'base64url');
    check(key.length === 32 && key.toString('base64url') === encoded);
    const derive = purpose => hkdfSync('sha256',key,route.owner,domain+purpose,32);
    const mac = fields => createHmac('sha256',derive('lookup')).update(JSON.stringify(fields)).digest('hex');
    const handle = mac([route.owner,route.tenant,route.page,route.customer]);
    const stamp = mac([handle,route.slot,route.generation,route.version]);
    const aad = Buffer.from(stamp,'hex');
    function seal(text) {
        check(typeof text === 'string' && Buffer.byteLength(text) <= 1048576);
        const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm',derive('body'),iv);
        cipher.setAAD(aad);
        const encrypted = Buffer.concat([cipher.update(gzipSync(text)),cipher.final()]);
        check(encrypted.length + 28 <= 262144);
        return Buffer.concat([iv,cipher.getAuthTag(),encrypted]).toString('hex');
    }
    function open(hex) {
        check(typeof hex === 'string' && hex.length >= 58 && hex.length <= 524288 && hex.length%2 === 0 && /^[a-f0-9]+$/.test(hex));
        const buffer = Buffer.from(hex,'hex');
        const cipher = createDecipheriv('aes-256-gcm',derive('body'),buffer.subarray(0,12));
        cipher.setAAD(aad);
        cipher.setAuthTag(buffer.subarray(12,28));
        return gunzipSync(Buffer.concat([cipher.update(buffer.subarray(28)),cipher.final()]),
            {maxOutputLength:1048576}).toString('utf8');
    }
    return {handle,stamp,seal,open};
}

export async function customerStore(args, signal, env = process.env) {
    const {url,secret} = customerDestination(args.p_owner,env);
    const res = await fetch(url + '/rest/v1/rpc/veo_customer_projection',{
        method:'POST', cache:'no-store', redirect:'error',
        signal:AbortSignal.any([signal,AbortSignal.timeout(5000)]),
        headers:{apikey:secret,'Content-Type':'application/json'},
        body:JSON.stringify(args)
    });
    check(res.ok);
    return res.json();
}

/** @returns {{orders: Array<{id: string, seller_id: string, currency: string, paid_minor: number | string}>, payments: Array<{order_id: string, amount_minor: number | string}>, closedDeals: object[]}} */
function filterFinancialRows(route, text, workers) {
    const data = JSON.parse(text);
    check(Array.isArray(data.orders) && Array.isArray(data.payments) && Array.isArray(data.closed_deals));
    const visible = new Set(workers);
    const all = new Set();
    const orders = data.orders.filter(o => {
        check(o.contact_id === route.customer && o.page_id === route.page && o.tenant_id === route.tenant && !all.has(o.id));
        all.add(o.id);
        return visible.has(o.seller_id);
    });
    const ids = new Set(orders.map(o => o.id));
    const payments = data.payments.filter(p => {
        check(p.page_id === route.page && all.has(p.order_id));
        return ids.has(p.order_id);
    });
    const closedDeals = data.closed_deals.filter(d => visible.has(d.seller_id));
    return {orders,payments,closedDeals};
}

// A missing or unavailable projection can always be rebuilt from the authorized
// transaction source. Authorization failures and changed branch scope fail closed.
export async function customerFinancials(db, scope, contact, workers, signal, store = customerStore) {
    const authorize = async build => {
        signal.throwIfAborted();
        const {data,error} = await db.rpc('veo_customer_route',{
            p_actor:scope.user_id,p_contact:contact.id,p_build:build
        });
        signal.throwIfAborted();
        check(!error && data, error?.code === '42501' ? 403 : 503);
        check(data.customer === contact.id && data.page === contact.page_id && data.tenant === scope.tenant_id,403);
        check(data.owner === null || knownOwner(data.owner));
        check(Array.isArray(data.workers) && workers.length === data.workers.length
            && workers.every(id => data.workers.includes(id)),403);
        return data;
    };
    const first = await authorize(false);
    if (first.owner === null || first.empty === true) return filterFinancialRows(first,first.body,workers);
    // A missing local projection key must still allow an authorized Core read.
    let codec;
    try { codec = customerCodec(first); }
    catch {
        const source = await authorize(true);
        return filterFinancialRows(source,source.body,workers);
    }
    const args = {p_owner:first.owner,p_handle:codec.handle,p_stamp:codec.stamp};
    const unchanged = current => ['owner','generation','slot','version'].every(key => current[key] === first[key]);
    let saved, text;
    try {
        saved = await store(args,signal);
        if (saved?.stamp === codec.stamp) text = codec.open(saved.body);
    } catch { signal.throwIfAborted(); }
    if (text) {
        const fresh = await authorize(false);
        if (unchanged(fresh)) return filterFinancialRows(fresh,text,workers);
    }
    const source = await authorize(true);
    const result = filterFinancialRows(source,source.body,workers);
    if (saved && unchanged(source) && saved.stamp !== codec.stamp &&
        (result.orders.length || result.closedDeals.length || saved.stamp)) {
        try {
            await store({...args,p_expected:saved.stamp,p_body:codec.seal(source.body)},signal);
        } catch { signal.throwIfAborted(); }
    }
    return result;
}
