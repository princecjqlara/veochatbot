import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { peerSlot } from '../../src/lib/veo-peer-map.mjs';
import { initTransfer, stageContactSlot } from './transfer.mjs';

const tenant = '00000000-0000-4000-8000-000000000001';
const page = '00000000-0000-4000-8000-000000000002';
const sources = ['18446744073709551615','00123456789','demo','nine'];
const peers = [];
const transfer = (i, extra = {}) => stageContactSlot({
    source: peers[0], target: peers[1], from: 1, to: 2, mode: 'isolated',
    slot: peerSlot(tenant, page, sources[i]), ...extra
});
const count = async (db, table) => (await db.query('SELECT count(*)::int n FROM ' + table)).rows[0].n;

beforeAll(async () => {
    for (const id of [1, 2]) {
        const db = new PGlite();
        peers.push(db);
        await db.exec(`
            CREATE SCHEMA app_private;
            CREATE TABLE pages(id uuid PRIMARY KEY,veo_tenant_id uuid NOT NULL);
            INSERT INTO pages VALUES ('${page}','${tenant}');
            CREATE TABLE contacts(id int PRIMARY KEY,page_id uuid REFERENCES pages,psid text NOT NULL,
                name text, UNIQUE(page_id,psid));
            CREATE TABLE app_private.veo_calendar_messages_compact(page_id uuid REFERENCES pages,
                client_psid bytea,message_id bytea,occurred_at timestamptz,PRIMARY KEY(page_id,message_id));
            CREATE TABLE veo_orders(id int PRIMARY KEY,contact_id int REFERENCES contacts,total numeric);
            CREATE TABLE veo_payments(id int PRIMARY KEY,order_id int REFERENCES veo_orders,amount_minor bigint);
            CREATE TABLE reviews(id int PRIMARY KEY,contact_id int REFERENCES contacts,order_id int REFERENCES veo_orders);
            CREATE TABLE contact_tags(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
                contact_id int REFERENCES contacts,metadata jsonb);
            ALTER TABLE contacts ENABLE ROW LEVEL SECURITY;`);
        await initTransfer(db, id);
    }
    const db = peers[0];
    for (const [i, psid] of sources.entries()) {
        await db.query('INSERT INTO contacts VALUES ($1,$2,$3,$4)', [i, page, psid, 'A, "line"\n☀']);
        await db.query(`INSERT INTO app_private.veo_calendar_messages_compact VALUES
            ($1,CASE WHEN $2::int=0 THEN decode('01ffffffffffffffff','hex') ELSE
            decode('00','hex')||convert_to($3,'UTF8') END,int4send($2),'2026-12-28 00:00:00.123456Z')`, [page,i,psid]);
        await db.query('INSERT INTO veo_orders VALUES ($1,$1,230.345678912345678912345)', [i]);
        await db.query('INSERT INTO veo_payments VALUES ($1,$1,9223372036854775807)', [i]);
        await db.query(`INSERT INTO contact_tags(contact_id,metadata) VALUES ($1,'{"n":1234567890123456789}')`, [i]);
    }
}, 60000);
afterAll(async () => { for (const db of peers) await db.close(); });

it('stages exact native values for one slot and verifies committed retries', async () => {
    const result = await transfer(0);
    expect(result).toMatchObject({ staged:true, verified:true, serving:false, counts:{
        'public.contacts':1,'app_private.veo_calendar_messages_compact':1,
        'public.veo_orders':1,'public.veo_payments':1,'public.contact_tags':1
    } });
    expect(await transfer(0)).toEqual({ ...result, staged:false });
    expect(await count(peers[1], 'contacts')).toBe(1);
    expect(await count(peers[0], 'contacts')).toBe(4);
    expect((await peers[1].query('SELECT amount_minor::text n FROM veo_payments')).rows[0].n)
        .toBe('9223372036854775807');
    expect((await transfer(1)).counts['app_private.veo_calendar_messages_compact']).toBe(1);
});

it('rolls back the entire batch when a dependent row conflicts', async () => {
    const target = peers[1];
    await target.query('INSERT INTO veo_payments VALUES (2,0,1)');
    const before = await count(target, 'contacts');
    await expect(transfer(2)).rejects.toThrow(/conflict/);
    expect(await count(target, 'contacts')).toBe(before);
    expect(await count(target, 'veo_orders')).toBe(before);
    expect(await count(target, 'veo_transfer.receipts')).toBe(before);
    expect(await count(peers[0], 'veo_payments')).toBe(4);
});

it('rejects a review that would split contact and order ownership', async () => {
    await peers[0].exec('INSERT INTO reviews VALUES (1,0,2)');
    try {
        await expect(transfer(2)).rejects.toThrow(/Ambiguous dependent ownership/);
    } finally {
        await peers[0].exec('DELETE FROM reviews WHERE id=1');
    }
});

it('refuses divergent retries, wrong peer identity and live invocation', async () => {
    await transfer(3);
    await peers[1].exec('UPDATE veo_payments SET amount_minor=1 WHERE id=3');
    await expect(transfer(3)).rejects.toThrow(/conflict/);
    await peers[0].exec('UPDATE contacts SET name=NULL WHERE id=3');
    await expect(transfer(3)).rejects.toThrow(/Source changed/);
    await expect(transfer(3, { to:3 })).rejects.toThrow(/Wrong isolated peer/);
    await expect(transfer(3, { mode:'live' })).rejects.toThrow(/Invalid isolated transfer/);
});

it('refuses unsafe triggers before touching data', async () => {
    await peers[1].exec(`CREATE FUNCTION reject_insert() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'unexpected effect'; END $$;
        CREATE TRIGGER stop BEFORE INSERT ON contacts FOR EACH ROW EXECUTE FUNCTION reject_insert();`);
    await expect(transfer(0)).rejects.toThrow(/Unsafe transfer tables/);
});
