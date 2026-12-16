import {it,expect} from 'vitest';
import {readFileSync} from 'node:fs';
import {PGlite} from '@electric-sql/pglite';

it('retains date coverage and rejects missing attribution indexes',async()=>{
    const db=await PGlite.create();
    try{
        const sql=readFileSync('supabase/migrations/202612150016_veo_source_lookup.sql','utf8');
        await db.exec(`CREATE SCHEMA app_private;
        CREATE TABLE app_private.schema_migrations(version text PRIMARY KEY,description text);
        CREATE TABLE public.ad_contact_sources(contact_id uuid PRIMARY KEY,page_id uuid NOT NULL,
          first_inquiry_at timestamptz,origin_ad_id text,attribution_status text,inquiry_basis text);
        CREATE INDEX idx_ad_contact_sources_page_first ON ad_contact_sources(page_id,first_inquiry_at,origin_ad_id);
        CREATE INDEX idx_sources_conversion_report ON ad_contact_sources(page_id,contact_id)
            INCLUDE(first_inquiry_at,origin_ad_id,inquiry_basis);
        CREATE INDEX idx_sources_calendar_inquiry ON ad_contact_sources(page_id,first_inquiry_at,contact_id)
            INCLUDE(origin_ad_id,inquiry_basis,attribution_status);
        INSERT INTO ad_contact_sources SELECT gen_random_uuid(),gen_random_uuid(),now(),n::text,'verified_inline','message'
            FROM generate_series(1,200) n;`);
        await expect(db.exec(sql)).rejects.toThrow();
        await db.exec('ROLLBACK');
        await db.exec(`CREATE INDEX veo_creative_first_inquiry ON ad_contact_sources(page_id,origin_ad_id,first_inquiry_at,contact_id)
            WHERE attribution_status='verified_inline';
            ALTER INDEX idx_sources_calendar_inquiry RENAME TO unrelated;`);
        await expect(db.exec(sql)).rejects.toThrow('Unexpected attribution index layout');
        await db.exec('ROLLBACK');
        await db.exec('ALTER INDEX unrelated RENAME TO idx_sources_calendar_inquiry');
        const data=async()=> (await db.query('SELECT * FROM ad_contact_sources ORDER BY contact_id')).rows;
        const baseline=await data();
        await db.exec(sql);
        expect(await data()).toEqual(baseline);
        expect((await db.query("SELECT indexname FROM pg_indexes WHERE tablename='ad_contact_sources' ORDER BY 1")).rows
            .map(r=>r.indexname)).toEqual(['ad_contact_sources_pkey','idx_sources_calendar_inquiry','idx_sources_conversion_report','veo_creative_first_inquiry']);
    }finally{await db.close();}
},60000);

it('updates the disabled filter automatically when a contact changes bot state',async()=>{
    const db=await PGlite.create();
    try{
        const sql=readFileSync('supabase/migrations/202612150017_veo_contact_bot_filter.sql','utf8');
        await db.exec(`CREATE SCHEMA app_private;
        CREATE TABLE app_private.schema_migrations(version text PRIMARY KEY,description text);
        CREATE TABLE public.contacts(id int PRIMARY KEY,page_id int NOT NULL,
          last_interaction_at timestamptz,chatbot_enabled boolean NOT NULL);
        CREATE INDEX idx_contacts_page_bot_recent ON contacts(page_id,chatbot_enabled,last_interaction_at DESC NULLS LAST);
        INSERT INTO contacts VALUES (1,1,now(),true),(2,1,NULL,false),(3,2,NULL,false);`);
        await expect(db.exec(sql)).rejects.toThrow('Unexpected contact filter layout');
        await db.exec('ROLLBACK');
        await db.exec('CREATE INDEX idx_contacts_page_last_interaction ON contacts(page_id,last_interaction_at DESC NULLS LAST)');
        await db.exec(sql);
        await db.exec('SET enable_seqscan=off');
        const off=async()=> (await db.query(`SELECT id FROM contacts WHERE page_id=1 AND chatbot_enabled=false
            ORDER BY last_interaction_at DESC NULLS LAST`)).rows.map(r=>r.id);
        expect(await off()).toEqual([2]);
        await db.exec('UPDATE contacts SET chatbot_enabled=false WHERE id=1');
        expect(await off()).toEqual([1,2]);
        await db.exec('UPDATE contacts SET chatbot_enabled=true WHERE id=2');
        expect(await off()).toEqual([1]);
        expect((await db.query('SELECT id FROM contacts WHERE page_id=1 AND chatbot_enabled')).rows).toEqual([{id:2}]);
        expect((await db.query('SELECT count(*)::int n FROM contacts')).rows[0].n).toBe(3);
    }finally{await db.close();}
},60000);
