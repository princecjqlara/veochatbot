import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, expect, test } from 'vitest';

const db = new PGlite();
const sql = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const page = '00000000-0000-4000-8000-000000000001';
const otherPage = '00000000-0000-4000-8000-000000000002';
const operation = '00000000-0000-4000-8000-000000000003';
const otherOp = '00000000-0000-4000-8000-000000000004';
const fingerprint = Buffer.alloc(32, 1);
const claim = key => ({ kind: 'calendar_mid', page, key, operation, fingerprint, peer: 2, generation: 7 });
const args = row => [row.kind, row.page, row.key, row.operation, row.fingerprint, row.peer, row.generation];
async function scalar(query, values, client = db) {
    const { rows } = await client.query('SELECT ' + query + ' AS result', values);
    return rows[0].result;
}
const reserve = (row, client) => scalar('veo_reservation.reserve($1,$2,$3,$4,$5,$6,$7)', args(row), client);
const confirm = (row, client) => scalar('veo_reservation.confirm($1,$2,$3,$4,$5,$6,$7)', args(row), client);
const mid = value => scalar('app_private.veo_calendar_pack_mid($1)', [value]);
const payment = async reference => ({
    ...claim(await scalar("convert_to(lower(btrim($1)), 'UTF8')", [reference])), kind: 'payment_ref'
});

beforeAll(async () => {
    await db.exec('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role; CREATE SCHEMA app_private;');
    const migration = sql('../../supabase/migrations/202612020006_veo_calendar_compact_prepare.sql');
    await db.exec(migration.match(/CREATE FUNCTION app_private\.veo_calendar_pack_mid\([\s\S]*?\$\$;/)[0]);
    await db.exec(sql('./fence.sql'));
    await db.exec(sql('./reservation.sql'));
    await db.exec('INSERT INTO veo_fence.identity(peer) VALUES (2);' +
        'INSERT INTO veo_fence.slots SELECT s,2,7,true FROM generate_series(0,1023) AS s;');
}, 60000);
afterAll(() => db.close());

test('API roles cannot use the private schema, tables or functions', async () => {
    const { rows } = await db.query(
        "SELECT r FROM unnest(ARRAY['anon','authenticated','service_role']) r " +
        "WHERE has_schema_privilege(r, 'veo_reservation', 'USAGE,CREATE') " +
        "OR has_table_privilege(r, 'veo_reservation.claims', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') " +
        "OR EXISTS (SELECT FROM pg_proc WHERE pronamespace = 'veo_reservation'::regnamespace " +
        "AND has_function_privilege(r, oid, 'EXECUTE'))");
    expect(rows).toEqual([]);
});

test('preserves exact packed MIDs, Page scope and distinct constraint names', async () => {
    const row = claim(await mid('m_AAA'));
    expect([...row.key]).toEqual([1, 0, 0]);
    expect(await reserve(row)).toBe('reserved');
    expect(await reserve({ ...row, page: otherPage })).toBe('reserved');
    expect(await reserve({ ...row, kind: 'payment_ref' })).toBe('reserved');
    expect(await reserve(claim(await mid('m_AAQ')))).toBe('reserved');
    expect(await reserve(claim(await mid('Echo')))).toBe('reserved');
    expect(await reserve(claim(await mid('echo')))).toBe('reserved');
});

test('preserves SQL payment normalization and refuses changed operations or fingerprints in either state', async () => {
    const row = await payment(' Tx-001 ');
    const same = await payment('tx-001');
    await expect(confirm(row)).rejects.toThrow(/Missing/);
    expect(await reserve(row)).toBe('reserved');
    expect(await reserve(same)).toBe('pending');
    for (const state of ['pending', 'confirmed']) {
        for (const change of [{ operation: otherOp }, { fingerprint: Buffer.alloc(32, 2) }]) {
            await expect(reserve({ ...same, ...change })).rejects.toMatchObject({ code: '23505' });
            await expect(confirm({ ...same, ...change })).rejects.toThrow(/conflicting/);
        }
        expect(await reserve(same)).toBe(state);
        expect(await confirm(same)).toBe('confirmed');
    }
    expect(await reserve({ ...same, page: otherPage })).toBe('reserved');
});

test('different canonical keys that share a slot still reserve independently', async () => {
    const { rows } = await db.query(
        "SELECT min(k) AS a, max(k) AS b FROM generate_series(1,1025) k " +
        "GROUP BY veo_reservation.slot('payment_ref', $1, convert_to(k::text, 'UTF8')) HAVING count(*)>1 LIMIT 1",
        [page]);
    const { a, b } = rows[0];
    expect(a).not.toBe(b);
    expect(await reserve(await payment(String(a)))).toBe('reserved');
    expect(await reserve({ ...await payment(String(b)), operation: otherOp })).toBe('reserved');
});

test('transaction rollback discards a new claim or confirmation and old pending keys cannot be stolen', async () => {
    const row = await payment('uncertain');
    await expect(db.transaction(async tx => {
        await reserve(row, tx);
        await reserve({ ...row, operation: otherOp }, tx);
    })).rejects.toThrow(/conflict/);
    expect(await reserve(row)).toBe('reserved');
    await expect(db.transaction(async tx => {
        await confirm(row, tx);
        throw new Error('rollback');
    })).rejects.toThrow(/rollback/);
    await db.query("UPDATE veo_reservation.claims SET reserved_at = '2000-01-01' WHERE key_bytes = $1", [row.key]);
    expect(await reserve(row)).toBe('pending');
    await expect(reserve({ ...row, operation: otherOp })).rejects.toThrow(/conflict/);
    expect(await confirm(row)).toBe('confirmed');
    expect(await reserve(row)).toBe('confirmed');
});

test('rejects empty keys, unsupported constraints, incomplete bindings and stale owners', async () => {
    const row = await payment('input-check');
    for (const bad of [{ kind: 'unsupported' }, { key: Buffer.alloc(0) }, { page: null }, { operation: null },
        { fingerprint: null }, { fingerprint: Buffer.alloc(31) }, { peer: 3 }, { generation: 6 }]) {
        await expect(reserve({ ...row, ...bad })).rejects.toThrow();
    }
    expect(await reserve(row)).toBe('reserved');
});

test('a frozen owner cannot reserve or confirm and a new epoch must honor the original binding', async () => {
    const row = await payment('handoff');
    expect(await reserve(row)).toBe('reserved');
    const slot = await scalar('veo_reservation.slot($1,$2,$3)', [row.kind, row.page, row.key]);
    await db.query('SELECT veo_fence.freeze($1,2,7)', [slot]);
    await expect(reserve(row)).rejects.toThrow(/Stale/);
    await expect(confirm(row)).rejects.toThrow(/Stale/);
    await db.query('SELECT veo_fence.activate($1,2,8)', [slot]);
    await expect(confirm(row)).rejects.toThrow(/Stale/);
    const next = { ...row, generation: 8 };
    expect(await reserve(next)).toBe('pending');
    await expect(reserve({ ...next, operation: otherOp })).rejects.toThrow(/conflict/);
    expect(await confirm(next)).toBe('confirmed');
});
