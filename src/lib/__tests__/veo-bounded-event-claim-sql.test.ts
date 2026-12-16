import { afterAll, beforeAll, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';

let db: PGlite;
const page = '00000000-0000-4000-8000-000000000001';
const payload = (sender: string, recipient: string, mid: string, echo = false) => ({ object: 'page',
    entry: [{ id: 'fb-page', messaging: [{ sender: { id: sender }, recipient: { id: recipient }, message: { mid, ...(echo ? { is_echo: true } : {}) } }] }] });
const insert = (key: string, lane: string, at: number, body: unknown, next = 0) => db.query(
    `INSERT INTO veo_event_inbox(event_key,page_id,occurred_at,received_at,payload,status,next_attempt_at)
     VALUES($1,$2,'2026-01-01',now()+$3::int*interval '1 second',$4,'queued',now()+$5::int*interval '1 second')`,
    [key, page, at, JSON.stringify(body), next]);

beforeAll(async () => {
    db = await PGlite.create();
    await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role; CREATE SCHEMA app_private;
      CREATE TABLE app_private.schema_migrations(version text PRIMARY KEY,description text);
      CREATE TABLE pages(id uuid PRIMARY KEY,veo_enabled boolean NOT NULL); INSERT INTO pages VALUES('${page}',true);
      CREATE TABLE veo_event_inbox(event_key text PRIMARY KEY,page_id uuid NOT NULL REFERENCES pages(id),occurred_at timestamptz NOT NULL,
       payload jsonb NOT NULL,status text NOT NULL DEFAULT 'queued',attempts integer NOT NULL DEFAULT 0,lease_until timestamptz,
       last_error text,next_attempt_at timestamptz NOT NULL DEFAULT now(),received_at timestamptz NOT NULL DEFAULT now());`);
    for (const file of ['202611050019_veo_conversation_event_leases.sql','202611130007_veo_prioritize_inbound_conversations.sql',
        '202612020001_veo_completed_event_lane_storage.sql','202612080001_veo_bounded_event_claim_priority.sql',
        '202612150009_veo_pending_queue_indexes.sql']) {
        await db.exec(fs.readFileSync('supabase/migrations/' + file, 'utf8').replaceAll('\r\n','\n'));
    }
}, 30000);
afterAll(async () => { await db?.close(); });

it('matches the former claim set in FIFO order across priority, retry and lease states', async () => {
    await db.exec('BEGIN');
    try {
        for (let lane = 0; lane < 48; lane++) {
            const client = 'client-' + lane, hasCustomer = lane % 3 !== 0;
            await insert(`lane-${lane}-echo`, `lane-${lane}`, lane * 2, payload('fb-page', client, `echo-${lane}`, true));
            if (hasCustomer) await insert(`lane-${lane}-customer`, `lane-${lane}`, lane * 2 + 1, payload(client, 'fb-page', `in-${lane}`));
            if (lane % 8 === 0) await db.query("UPDATE veo_event_inbox SET next_attempt_at=now()+interval '1 hour' WHERE event_key=$1", [`lane-${lane}-echo`]);
            if (lane % 11 === 0) await db.query("UPDATE veo_event_inbox SET status='processing',lease_until=now()+interval '10 minutes' WHERE event_key=$1", [`lane-${lane}-echo`]);
        }
        const former = await db.query<any>(`WITH waiting AS MATERIALIZED(SELECT DISTINCT conversation_key FROM veo_event_inbox WHERE status<>'done' AND veo_event_is_customer_message(payload)),
         due AS(SELECT i.event_key FROM veo_event_inbox i JOIN pages p ON p.id=i.page_id AND p.veo_enabled LEFT JOIN waiting w ON w.conversation_key=i.conversation_key
         WHERE(i.status='queued' OR(i.status='processing' AND i.lease_until<now())) AND i.next_attempt_at<=now()
         AND NOT EXISTS(SELECT 1 FROM veo_event_inbox earlier WHERE earlier.conversation_key=i.conversation_key AND earlier.status<>'done'
          AND(earlier.received_at,earlier.event_key)<(i.received_at,i.event_key))
         ORDER BY(w.conversation_key IS NOT NULL) DESC,i.received_at,i.event_key LIMIT 20) SELECT event_key FROM due`);
        const actual = await db.query<any>('SELECT event_key FROM veo_claim_events(20)');
        expect(actual.rows.map(row => row.event_key)).toEqual(former.rows.map(row => row.event_key));
    } finally { await db.exec('ROLLBACK'); }
});

it('serializes a priority lane and advances its earlier handoff before the customer event', async () => {
    await db.exec('BEGIN');
    try {
        await insert('other-echo', 'lane-b', 0, payload('fb-page', 'client-b', 'echo-b', true));
        await insert('handoff', 'lane-a', 1, payload('fb-page', 'client-a', 'echo-a', true));
        await insert('customer', 'lane-a', 2, payload('client-a', 'fb-page', 'in-a'));
        const claim = async () => (await db.query<any>('SELECT event_key FROM veo_claim_events(1)')).rows[0]?.event_key;
        expect(await claim()).toBe('handoff');
        await db.query("UPDATE veo_event_inbox SET status='done' WHERE event_key='handoff'");
        expect(await claim()).toBe('customer');
        await db.query("UPDATE veo_event_inbox SET status='done' WHERE event_key='customer'");
        expect(await claim()).toBe('other-echo');
        expect((await db.query<any>("SELECT has_function_privilege('anon','public.veo_claim_events(integer)','EXECUTE') allowed")).rows[0].allowed).toBe(false);
    } finally { await db.exec('ROLLBACK'); }
});

it('orders exact receipt-time ties by event key and defers later events on a retrying lane', async () => {
    await db.exec('BEGIN');
    try {
        const body = payload('client', 'fb-page', 'hello');
        await insert('z', 'same', -10, body);
        await insert('a', 'same', -10, body, 3600);
        expect((await db.query('SELECT event_key FROM veo_claim_events(20)')).rows).toEqual([]);
        await db.exec("UPDATE veo_event_inbox SET next_attempt_at=now() WHERE event_key='a'");
        expect((await db.query('SELECT event_key FROM veo_claim_events(20)')).rows).toEqual([{event_key:'a'}]);
        await db.exec("UPDATE veo_event_inbox SET status='done' WHERE event_key='a'");
        expect((await db.query('SELECT event_key FROM veo_claim_events(20)')).rows).toEqual([{event_key:'z'}]);
    } finally { await db.exec('ROLLBACK'); }
});
