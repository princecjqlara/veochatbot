import { PGlite } from '@electric-sql/pglite';
import { expect, test } from 'vitest';
import { compareCatalog, measureCatalog } from './catalog.mjs';

async function snapshot(db) {
    await db.exec('BEGIN READ ONLY');
    try {
        const before = await db.query('SHOW search_path');
        const result = await measureCatalog(db);
        expect((await db.query('SHOW search_path')).rows).toEqual(before.rows);
        return result;
    } finally {
        await db.exec('ROLLBACK');
    }
}

test('fingerprints each schema inside SQL and separates changed from missing objects', {timeout:60000}, async () => {
    const db = new PGlite();
    try {
        await expect(measureCatalog(db)).rejects.toThrow(/READ ONLY/);
        await db.exec(`
            CREATE SCHEMA app_private;
            CREATE SCHEMA veo_routing;
            CREATE TYPE public.status AS ENUM ('start','stop');
            CREATE TABLE app_private.fixture (id int PRIMARY KEY, body text DEFAULT 'secret marker', status public.status);
            CREATE TABLE public.other(id bigint);
            CREATE POLICY readable ON app_private.fixture FOR SELECT USING (id > 0);
            CREATE FUNCTION veo_routing.save() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
            CREATE TRIGGER on_save BEFORE INSERT ON app_private.fixture FOR EACH ROW EXECUTE FUNCTION veo_routing.save();
            CREATE FUNCTION public.search(integer) RETURNS text LANGUAGE sql AS $$ SELECT 'secret marker' $$;
            CREATE FUNCTION public.search(text) RETURNS text LANGUAGE sql AS $$ SELECT $1 $$;
            CREATE VIEW public.report AS SELECT id FROM app_private.fixture;
        `);
        const a = await snapshot(db);
        expect(JSON.stringify(a)).not.toMatch(/fixture|secret marker|search|on_save|readable/);
        await db.exec(`
            INSERT INTO app_private.fixture(id) VALUES (1);
            CREATE SCHEMA outside;
            CREATE TABLE outside.extra (id int PRIMARY KEY);
            SET search_path = outside;
        `);
        const b = await snapshot(db);
        expect(a).toEqual(b);
        await db.exec('REVOKE ALL ON FUNCTION public.search(integer) FROM PUBLIC, CURRENT_USER');
        const revoked = await snapshot(db);
        expect(compareCatalog([a,b,revoked]).rpcs.different).toBe(1);
        await db.exec(`
            ALTER TABLE app_private.fixture ENABLE ROW LEVEL SECURITY;
            ALTER POLICY readable ON app_private.fixture USING (id > 5);
            ALTER TABLE app_private.fixture ALTER COLUMN body SET DEFAULT 'other';
            ALTER TABLE app_private.fixture DISABLE TRIGGER on_save;
            ALTER TYPE public.status ADD VALUE 'pause';
            ALTER TABLE public.other ALTER COLUMN id TYPE int;
            ALTER TABLE public.other ADD CONSTRAINT positive CHECK (id > 0);
            CREATE UNIQUE INDEX by_id ON public.other(id);
            DROP FUNCTION public.search(text);
            CREATE OR REPLACE FUNCTION public.search(integer) RETURNS text LANGUAGE sql AS $$ SELECT 'other' $$;
            DROP VIEW public.report;
            CREATE TABLE veo_routing.extra(slot integer);
        `);
        const c = await snapshot(db);
        const diff = compareCatalog([a,b,c]);
        expect(diff.tables).toEqual({total:3,matched:1,different:1,missing:[1,1,0]});
        expect(diff.columns).toEqual({total:6,matched:2,different:2,missing:[1,1,1]});
        expect(diff.rpcs).toEqual({total:3,matched:1,different:1,missing:[0,0,1]});
        for (const key of ['policies','types','triggers']) expect(diff[key].different).toBe(1);
        for (const key of ['constraints','indexes']) expect(diff[key].missing).toEqual([1,1,0]);
        expect(diff.views.missing).toEqual([0,0,1]);
        expect(() => compareCatalog([a,b])).toThrow();
        expect(() => compareCatalog([a,b,{}])).toThrow();
        expect(() => compareCatalog([a,b,{...c,rpcs:{bad:'source'}}])).toThrow();
    } finally {
        await db.close();
    }
});
