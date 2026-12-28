import {PGlite} from '@electric-sql/pglite';
import {expect,test} from 'vitest';
import {migrationSchema} from './schema-fixture.mjs';
import {extractSchema,openSchemaPeer} from './schema.mjs';

async function extract(db) {
    await db.exec('BEGIN READ ONLY');
    try { return await extractSchema(db); }
    finally { await db.exec('ROLLBACK'); }
}

test('installs three isolated peers from reviewed contact, calendar and finance DDL', {timeout:90000}, async()=>{
    const snapshot=await migrationSchema();
    expect(snapshot.tables).toHaveLength(36);
    expect(snapshot.warnings).toMatchObject({unsupportedTables:0,unsupportedTypes:0,foreignKeys:0});
    const table=name=>snapshot.tables.find(t=>t.name===name);
    expect(table('chatbot_knowledge_chunks').columns).toContainEqual(expect.objectContaining({
        name:'embedding',type:'extensions.vector(1536)',notNull:true
    }));
    expect(table('veo_calendar_messages_compact').columns).toHaveLength(10);
    expect(table('veo_calendar_messages_compact').keys).toContainEqual(expect.objectContaining({
        columns:['history_number','page_id'],targetSchema:'veo_routing',targetTable:'calendar_batches',
        targetColumns:['number','page_id']
    }));
    expect(table('veo_orders').keys.some(k=>k.targetTable==='contacts')).toBe(true);
    expect(table('veo_payments').keys.some(k=>k.targetTable==='veo_orders')).toBe(true);
    for (let i=0;i<3;i++) {
        const db=await openSchemaPeer(snapshot);
        try {
            const actual=await extract(db);
            expect(actual.tables).toEqual(snapshot.tables);
            const {rows:[guard]}=await db.query(`SELECT
                (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
                 WHERE n.nspname IN ('public','app_private','veo_routing') AND c.relkind='r' AND c.relrowsecurity) tables,
                (SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
                 WHERE n.nspname IN ('public','app_private','veo_routing')) routines,
                to_regnamespace('cron') IS NULL safe,
                (SELECT count(*)::int FROM contacts) contacts`);
            expect(guard).toEqual({tables:36,routines:0,safe:true,contacts:0});
            await db.exec(`
                INSERT INTO pages(id,fb_page_id,name,access_token,messaging_auto_tag_enabled,messaging_auto_tag_checked_at,
                    messaging_auto_tag_attempted_at,veo_enabled) VALUES ('00000000-0000-4000-8000-000000000001','1','fixture','fixture',false,now(),now(),false);
                INSERT INTO contacts(id,page_id,psid,pipeline_stage,pipeline_stage_source,pipeline_stage_updated_at)
                    SELECT gen_random_uuid(),id,'sample','new','system',now() FROM pages;
                INSERT INTO app_private.veo_calendar_messages_compact
                    SELECT id,now(),'a'::bytea,'b'::bytea,false,false FROM pages`);
            await expect(db.exec(`INSERT INTO contacts(id,page_id,psid,pipeline_stage,pipeline_stage_source,pipeline_stage_updated_at)
                SELECT gen_random_uuid(),id,'sample','new','system',now() FROM pages`)).rejects.toMatchObject({code:'23505'});
            await expect(db.exec('UPDATE app_private.veo_calendar_messages_compact SET history_number=42'))
                .rejects.toMatchObject({code:'23503'});
        } finally {await db.close();}
    }
});

test('does not copy data, executable expressions, policies or unapproved custom types', {timeout:60000},async()=>{
    const db=new PGlite();
    try {
        await expect(extractSchema(db)).rejects.toThrow(/READ ONLY/);
        await db.exec(`
          CREATE SCHEMA extensions;
          CREATE DOMAIN extensions.vector AS text;
          CREATE TABLE unsupported(v extensions.vector);
          CREATE SCHEMA outside;
          CREATE TABLE outside.x(id integer PRIMARY KEY);
          INSERT INTO outside.x VALUES(1);
          CREATE TABLE fixture(id integer REFERENCES outside.x(id), token text DEFAULT 'secret-default',
            generated text GENERATED ALWAYS AS (upper(token)) STORED, list integer[], price numeric(12,2));
          CREATE UNIQUE INDEX unique_id ON fixture(id) NULLS NOT DISTINCT;
          INSERT INTO fixture VALUES (1,'secret-row');
          CREATE POLICY p ON fixture USING (token='secret-policy');
          CREATE FUNCTION hidden() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'secret-body'; END $$;
          CREATE TRIGGER hidden BEFORE INSERT ON fixture FOR EACH ROW EXECUTE FUNCTION hidden();
          CREATE TABLE child(id integer REFERENCES fixture(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED);
        `);
        const s=await extract(db);
        expect(JSON.stringify(s)).not.toContain('secret');
        expect(s.warnings).toMatchObject({unsupportedTypes:1,defaults:1,generated:1,foreignKeys:1,policies:1,triggers:1});
        expect(s.tables).toHaveLength(2);
        const peer=await openSchemaPeer(s);
        try {
            expect((await peer.query('SELECT * FROM fixture')).rows).toEqual([]);
            await peer.exec('INSERT INTO fixture(id) VALUES (1); INSERT INTO child VALUES (1); DELETE FROM fixture');
            expect((await peer.query('SELECT * FROM child')).rows).toEqual([]);
            expect((await extract(peer)).tables).toEqual(s.tables);
        } finally {await peer.close();}
        s.tables[0].columns[0].type='text); SELECT 1; --';
        await expect(openSchemaPeer(s)).rejects.toThrow(/Unsupported column/);
    } finally {await db.close();}
});
