import { afterAll, beforeAll, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';

const sql = readFileSync('supabase/migrations/202612150004_veo_retired_campaign_indexes.sql', 'utf8');
let db: PGlite;
beforeAll(async () => {
    db = await PGlite.create();
    await db.exec(`
        CREATE SCHEMA app_private;
        CREATE TABLE app_private.schema_migrations(version text PRIMARY KEY, description text);
        CREATE TABLE campaigns(id int PRIMARY KEY, status text, scheduled_at timestamptz, next_attempt_at timestamptz,
            updated_at timestamptz, background_delivery_enabled boolean, is_loop boolean, loop_status text);
        CREATE TABLE campaign_recipients(contact_id int PRIMARY KEY, status text, scheduled_at timestamptz, next_scheduled_at timestamptz);
        CREATE INDEX idx_campaigns_scheduled_at ON campaigns(scheduled_at);
        CREATE INDEX idx_campaigns_loop_active ON campaigns(is_loop,loop_status) WHERE is_loop=true;
        CREATE INDEX idx_campaign_recipients_scheduled ON campaign_recipients(scheduled_at,status) WHERE scheduled_at IS NOT NULL;
        CREATE INDEX idx_campaign_recipients_contact_id ON campaign_recipients(contact_id);
        INSERT INTO campaigns(id,status) VALUES (1,'draft');
        INSERT INTO campaign_recipients(contact_id,status) VALUES (1,'pending'),(2,'processing');
    `);
}, 30000);
afterAll(async () => { await db?.close(); });

it('refuses a scheduled campaign or a scheduled recipient', async () => {
    for (const change of ["UPDATE campaigns SET status='sending'", 'UPDATE campaign_recipients SET next_scheduled_at=now()']) {
        await db.exec('BEGIN; ' + change);
        try { await expect(db.exec(sql)).rejects.toThrow('still scheduled'); }
        finally { await db.exec('ROLLBACK'); }
    }
});
it('rolls back earlier drops if another index has been repurposed', async () => {
    await db.exec('BEGIN; DROP INDEX idx_campaigns_loop_active; CREATE INDEX idx_campaigns_loop_active ON campaigns(status)');
    try { await expect(db.exec(sql)).rejects.toThrow('Unexpected campaign index'); }
    finally { await db.exec('ROLLBACK'); }
    expect((await db.query("SELECT to_regclass('idx_campaigns_scheduled_at') IS NOT NULL AS ok")).rows).toEqual([{ ok: true }]);
});
it('preserves pending and processing rows and contact lookups', async () => {
    await db.exec(sql);
    expect((await db.query('SELECT status FROM campaign_recipients ORDER BY contact_id')).rows)
        .toEqual([{ status: 'pending' }, { status: 'processing' }]);
    expect((await db.query("SELECT indexname FROM pg_indexes WHERE indexname LIKE 'idx_campaign%'")).rows)
        .toEqual([{ indexname: 'idx_campaign_recipients_contact_id' }]);
});
