import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, expect, test } from 'vitest';

const sql = readFileSync(new URL('./fence.sql', import.meta.url), 'utf8');
const db = new PGlite();
beforeAll(async () => {
    await db.exec('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;');
    await db.exec(sql);
    await db.exec(`
        INSERT INTO veo_fence.identity(peer) VALUES (2);
        CREATE TABLE sample(slot integer, peer integer, generation bigint);
        CREATE FUNCTION sample_guard() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
            PERFORM veo_fence.lock_write(NEW.slot, NEW.peer, NEW.generation);
            RETURN NEW;
        END $$;
        CREATE TRIGGER sample_guard BEFORE INSERT ON sample FOR EACH ROW EXECUTE FUNCTION sample_guard();
    `);
}, 60000);
afterAll(() => db.close());

test('ordinary clients have no schema, table or function privileges', async () => {
    const { rows } = await db.query(`
        SELECT r FROM unnest(ARRAY['anon','authenticated','service_role']) r
        WHERE has_schema_privilege(r, 'veo_fence', 'USAGE,CREATE')
        OR EXISTS (SELECT FROM pg_class WHERE relnamespace = 'veo_fence'::regnamespace AND relkind = 'r'
            AND has_table_privilege(r, oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'))
        OR EXISTS (SELECT FROM pg_proc WHERE pronamespace = 'veo_fence'::regnamespace
            AND has_function_privilege(r, oid, 'EXECUTE'))`);
    expect(rows).toEqual([]);
});

test('identity, slot bounds and generations fail closed', async () => {
    await expect(db.exec('INSERT INTO veo_fence.identity(peer) VALUES (1)')).rejects.toThrow();
    for (const args of ['0,1,1', '0,3,1', '-1,2,1', '1024,2,1', '0,2,0', '0,2,NULL'])
        await expect(db.exec(`SELECT veo_fence.activate(${args})`)).rejects.toThrow();
    await db.exec('SELECT veo_fence.activate(0,2,10)');
    for (const args of ['0,1,10', '0,3,10', '0,NULL,10', '0,2,9', '0,2,11', '0,2,NULL', '10,2,10'])
        await expect(db.exec(`INSERT INTO sample VALUES (${args})`)).rejects.toThrow(/Stale/);
    await expect(db.exec('SELECT veo_fence.activate(0,2,11)')).rejects.toThrow(/activation/);
});

test('guard acquires a locking read through commit and bad routes roll back the transaction', async () => {
    await db.exec('SELECT veo_fence.activate(1023,2,1)');
    const locks = `SELECT mode FROM pg_locks WHERE pid = pg_backend_pid()
        AND relation = 'veo_fence.slots'::regclass AND mode = 'RowShareLock' AND granted`;
    await db.transaction(async tx => {
        await tx.exec('INSERT INTO sample VALUES (1023,2,1)');
        expect((await tx.query(locks)).rows).toHaveLength(1);
    });
    expect((await db.query(locks)).rows).toHaveLength(0);
    await expect(db.transaction(async tx => {
        await tx.exec('INSERT INTO sample VALUES (1023,2,1)');
        await tx.exec('INSERT INTO sample VALUES (1023,2,2)');
    })).rejects.toThrow(/Stale/);
    expect((await db.query('SELECT * FROM sample WHERE slot = 1023')).rows).toHaveLength(1);
});

test('freeze rejects stale operators and retired generations cannot be revived', async () => {
    await db.exec('SELECT veo_fence.activate(42,2,6)');
    for (const args of ['42,1,6', '42,2,7', '42,2,5'])
        await expect(db.exec(`SELECT veo_fence.freeze(${args})`)).rejects.toThrow(/freeze/);
    await db.exec('INSERT INTO sample VALUES (42,2,6); SELECT veo_fence.freeze(42,2,6)');
    await expect(db.exec('INSERT INTO sample VALUES (42,2,6)')).rejects.toThrow(/Stale/);
    for (const args of ['42,2,5', '42,2,6', '42,3,7'])
        await expect(db.exec(`SELECT veo_fence.activate(${args})`)).rejects.toThrow(/activation/);
    await db.exec('SELECT veo_fence.activate(42,2,9)');
    await expect(db.exec('SELECT veo_fence.freeze(42,2,6)')).rejects.toThrow(/freeze/);
    await expect(db.exec('INSERT INTO sample VALUES (42,2,6)')).rejects.toThrow(/Stale/);
    await db.exec('INSERT INTO sample VALUES (42,2,9)');
});
