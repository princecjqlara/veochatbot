import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

// Only dedicated, idle clients to isolated schema fixtures are supported.
// No application calls, route activation or sequence resets.
const contacts = 'public.contacts';
const calendar = 'app_private.veo_calendar_messages_compact';
const required = [contacts, calendar, 'public.veo_orders', 'public.veo_payments'];
const peer = id => [1, 2, 3].includes(id);
function check(ok, message) {
    if (!ok) throw new Error(message);
}

async function isolated(db) {
    const { rows: [r] } = await db.query(`SELECT version() LIKE '%(PGlite %'
        OR (current_database() ~ '^veo_transfer_test_[a-z0-9_]+$'
            AND coalesce(host(inet_server_addr()) IN ('127.0.0.1','::1'),true)) AS isolated`);
    check(r?.isolated === true, 'Isolated database required');
}

async function transaction(db, action) {
    await isolated(db);
    await db.query('BEGIN');
    try {
        await db.query("SET LOCAL search_path = pg_catalog");
        await db.query("SET LOCAL lock_timeout = '500ms'");
        await db.query("SET LOCAL statement_timeout = '10s'");
        await db.query("SET LOCAL row_security = off");
        await db.query("SET LOCAL timezone = 'UTC'");
        await db.query("SET LOCAL datestyle = 'ISO, YMD'");
        await db.query("SET LOCAL bytea_output = 'hex'");
        const result = await action();
        await db.query('COMMIT');
        return result;
    } catch (error) {
        await db.query('ROLLBACK');
        throw error;
    }
}

export async function initTransfer(db, id) {
    check(peer(id), 'Invalid peer');
    return transaction(db, async () => {
        await db.query('CREATE SCHEMA veo_transfer');
        await db.query('REVOKE ALL ON SCHEMA veo_transfer FROM PUBLIC');
        await db.query(`CREATE TABLE veo_transfer.identity(
            peer smallint NOT NULL CHECK(peer BETWEEN 1 AND 3),
            isolated boolean PRIMARY KEY CHECK(isolated))`);
        await db.query('INSERT INTO veo_transfer.identity VALUES ($1,true)', [id]);
        await db.query(`CREATE TABLE veo_transfer.receipts(
            slot integer PRIMARY KEY, origin integer NOT NULL, fingerprint text NOT NULL)`);
    });
}

// Derive membership from the exact same key as veo_routing.slot. The reduced
// schema has no application functions, so encode compact PSIDs inline.
const selected = `WITH chosen AS (
    SELECT c.* FROM public.contacts c JOIN public.pages p ON p.id=c.page_id
    CROSS JOIN LATERAL (SELECT sha256(convert_to('veo/v1/'||p.veo_tenant_id::text
        ||'/'||c.page_id::text||'/'||c.psid,'UTF8')) h) hash
    WHERE get_byte(h,0)*4+(get_byte(h,1)>>6)=$1)`;
const packed = `CASE WHEN c.psid ~ '^[1-9][0-9]{8,19}$' THEN
    CASE WHEN c.psid::numeric <= 18446744073709551615 THEN
        decode('01','hex')||int8send((CASE WHEN c.psid::numeric>=9223372036854775808
            THEN c.psid::numeric-18446744073709551616 ELSE c.psid::numeric END)::bigint)
    ELSE decode('00','hex')||convert_to(c.psid,'UTF8') END
    ELSE decode('00','hex')||convert_to(c.psid,'UTF8') END`;
const identifier = name => {
    check(typeof name === 'string' && /^[a-z_][a-z0-9_]*$/.test(name), 'Unsafe fixture identifier');
    return '"' + name + '"';
};

async function inventory(db, id) {
    const identity = await db.query('SELECT peer, isolated FROM veo_transfer.identity FOR SHARE');
    check(identity.rows.length === 1 && identity.rows[0].peer === id && identity.rows[0].isolated === true,
        'Wrong isolated peer');
    const { rows: edges } = await db.query(`SELECT ns.nspname||'.'||r.relname child,
            pn.nspname||'.'||p.relname parent,
            ARRAY(SELECT attname::text FROM unnest(f.conkey) WITH ORDINALITY x(num,i)
                JOIN pg_attribute ON attrelid=f.conrelid AND attnum=num ORDER BY i) fk,
            ARRAY(SELECT attname::text FROM unnest(f.confkey) WITH ORDINALITY x(num,i)
                JOIN pg_attribute ON attrelid=f.confrelid AND attnum=num ORDER BY i) pk
        FROM pg_constraint f JOIN pg_class r ON r.oid=f.conrelid JOIN pg_class p ON p.oid=f.confrelid
        JOIN pg_namespace ns ON ns.oid=r.relnamespace JOIN pg_namespace pn ON pn.oid=p.relnamespace
        WHERE f.contype='f' AND ns.nspname IN ('public','app_private')
        ORDER BY 1,2,3,4`);
    // Only traverse child edges. Users, teams and other reference rows must
    // already exist at the destination. Contact ownership wins over deeper paths.
    const filters = new Map([
        [contacts, 't.id IN (SELECT id FROM chosen)'],
        [calendar, `EXISTS (SELECT 1 FROM chosen c WHERE c.page_id=t.page_id AND t.client_psid=${packed})`]
    ]);
    const alternate = [];
    for (const [parent, predicate] of filters) {
        for (const edge of edges) {
            if (edge.parent !== parent) continue;
            check(edge.fk.length && edge.fk.length === edge.pk.length
                && /^(public|app_private)\.[a-z_][a-z0-9_]*$/.test(edge.child),
                'Unsupported child relationship');
            check(filters.size < 160 && predicate.length < 4096, 'Dependent graph limit exceeded');
            const tuple = keys => keys.map(key => 't.' + identifier(key)).join(',');
            const path = `(${tuple(edge.fk)}) IN
                (SELECT ${tuple(edge.pk)} FROM ${parent} t WHERE ${predicate})`;
            if (filters.has(edge.child)) {
                const linked = edge.fk.map(k => 't.' + identifier(k) + ' IS NOT NULL').join(' AND ');
                alternate.push(`SELECT 1 FROM ${edge.child} t WHERE ${linked}
                    AND ((${path}) IS TRUE) <> ((${filters.get(edge.child)}) IS TRUE)`);
            } else filters.set(edge.child, path);
        }
    }
    check(required.every(name => filters.has(name)), 'Missing contact dependencies');
    const tables = [...filters.keys(), 'public.pages', 'veo_transfer.receipts'].sort();
    await db.query(`LOCK TABLE ${tables.join(',')} IN SHARE ROW EXCLUSIVE MODE NOWAIT`);
    const { rows: columns } = await db.query(`SELECT c.oid::regclass::text relation,a.attname,
        format_type(a.atttypid,a.atttypmod) typ,a.attnotnull,a.attidentity,
        c.relkind='r' AND NOT c.relhasrules AND NOT c.relhassubclass AND a.attgenerated=''
            AND NOT EXISTS(SELECT FROM pg_trigger g WHERE g.tgrelid=c.oid AND NOT g.tgisinternal) safe
        FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid
        WHERE c.oid IN (SELECT value::regclass FROM json_array_elements_text($1::json))
            AND a.attnum>0 AND NOT a.attisdropped
        ORDER BY 1, a.attnum`, [JSON.stringify(tables)]);
    check(columns.every(c => c.safe) && new Set(columns.map(c => c.relation)).size === tables.length,
        'Unsafe transfer tables');
    return { filters, columns, edges, alternate };
}

async function read(db, { filters, alternate }, slot) {
    // A second route through an order or review must not silently exclude
    // rows from the primary path or pull in another slot's transactions.
    if (alternate.length) {
        const drift = await db.query(`${selected} ${alternate.join(' UNION ALL ')} LIMIT 1`, [slot]);
        check(!drift.rows.length, 'Ambiguous dependent ownership');
    }
    const facts = {};
    let remaining = 10000, bytes = 16 * 1024 * 1024;
    for (const [name, predicate] of filters) {
        // Composite text keeps bigint, numeric, bytea, JSON and microseconds
        // out of the JavaScript driver type parsers.
        const { rows } = await db.query(`${selected} SELECT ROW(t.*)::text AS payload
            FROM ${name} t WHERE ${predicate} LIMIT $2`, [slot, remaining + 1]);
        remaining -= rows.length;
        facts[name] = rows.map(r => r.payload).sort();
        check(name !== 'public.chatbot_configs' || !rows.length, 'Trial contact requires page review');
        for (const row of facts[name]) bytes -= Buffer.byteLength(row);
        check(remaining >= 0 && bytes >= 0, 'Transfer batch limit exceeded');
    }
    return facts;
}

// Only loaded tables require ordering. Empty FK cycles are immaterial.
function order(facts, edges) {
    const pending = new Set(Object.keys(facts).filter(name => facts[name].length));
    const result = [];
    while (pending.size) {
        const next = [...pending].find(name => !edges.some(edge =>
            edge.child === name && edge.parent !== name && pending.has(edge.parent)));
        check(next, 'Cyclic fixture dependencies');
        pending.delete(next);
        result.push(next);
    }
    return result;
}

export async function stageContactSlot({ source, target, from, to, slot, mode }) {
    check(mode === 'isolated' && peer(from) && peer(to) && from !== to && source !== target
        && Number.isInteger(slot) && slot >= 0 && slot < 1024, 'Invalid isolated transfer');
    return transaction(source, async () => {
        const schema = await inventory(source, from);
        const facts = await read(source, schema, slot);
        check(facts[contacts].length > 0, 'No contacts in source slot');
        const fingerprint = createHash('sha256').update(JSON.stringify(facts)).digest('hex');
        return transaction(target, async () => {
            const other = await inventory(target, to);
            check(isDeepStrictEqual(schema, other), 'Peer schema mismatch');
            const { rows: [receipt] } = await target.query(
                'SELECT origin,fingerprint FROM veo_transfer.receipts WHERE slot=$1', [slot]);
            if (receipt) {
                check(receipt.origin === from && receipt.fingerprint === fingerprint, 'Source changed since staging');
            } else {
                for (const name of order(facts, schema.edges)) {
                    await target.query(`INSERT INTO ${name} OVERRIDING SYSTEM VALUE
                        SELECT (value::${name}).* FROM json_array_elements_text($1::json)
                        ON CONFLICT DO NOTHING`, [JSON.stringify(facts[name])]);
                }
            }
            const copy = await read(target, other, slot);
            check(isDeepStrictEqual(facts, copy), 'Transfer conflict or mismatched rows');
            if (!receipt) await target.query('INSERT INTO veo_transfer.receipts VALUES ($1,$2,$3)',
                [slot, from, fingerprint]);
            const counts = Object.fromEntries(Object.entries(facts).map(([k, v]) => [k, v.length]));
            return { slot, from, to, counts, staged: !receipt, verified: true, serving: false };
        });
    });
}

// Exercise physical retirement on freshly created in-memory schemas. This
// capability cannot be used with a maintenance connection or live records.
export async function finishFixtureSlot({source,target,from,to,slot,mode}) {
    const {isSchemaPeer}=await import('./schema.mjs');
    check(mode==='isolated'&&isSchemaPeer(source)&&isSchemaPeer(target)&&from!==to&&source!==target
        &&peer(from)&&peer(to)&&Number.isInteger(slot)&&slot>=0&&slot<1024,'Isolated fixture required');
    return transaction(source,async()=>{
        const schema=await inventory(source,from);
        const before=await read(source,schema,slot);
        return transaction(target,async()=>{
            const other=await inventory(target,to);
            check(isDeepStrictEqual(schema,other),'Peer schema mismatch');
            const {rows:[receipt]}=await target.query(
                'SELECT origin,fingerprint FROM veo_transfer.receipts WHERE slot=$1',[slot]);
            const copy=await read(target,other,slot);
            check(receipt?.origin===from&&copy[contacts].length>0&&receipt.fingerprint===
                createHash('sha256').update(JSON.stringify(copy)).digest('hex'),'Receipt verification failed');
            if(Object.values(before).every(rows=>rows.length===0))return false;
            check(isDeepStrictEqual(before,copy),'Retirement comparison failed');
            for(const name of order(before,schema.edges).reverse()){
                const {rows}=await source.query(`${selected} DELETE FROM ${name} t
                    WHERE ${schema.filters.get(name)} RETURNING 1`,[slot]);
                check(rows.length===before[name].length,'Retirement count changed');
            }
            const after=await read(source,schema,slot);
            check(Object.values(after).every(rows=>rows.length===0),'Residual fixture rows');
            return true;
        });
    });
}
