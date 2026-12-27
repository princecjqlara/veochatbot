import {setupReportShadow,packRange,compareRange} from './lib/veo-report-shadow.mjs';
import {beforeAll,afterAll,expect,it} from 'vitest';
import {PGlite} from '@electric-sql/pglite';
import {readFileSync} from 'node:fs';
import {measureShadows,estimates,compareQueue,partitionBand,makeShadows,archiveBand} from './lib/veo-inbox-compaction.mjs';
import {createLayouts,packKeys,packReports,indexTags,verifyGroups,layoutSizes,probes,probe,checkProbe} from './lib/veo-archive-layout.mjs';

let db;
const read=name=>readFileSync('supabase/migrations/'+name+'.sql','utf8').replaceAll('\r\n','\n');
const one=async(sql,params)=>(await db.query(sql,params)).rows[0];

beforeAll(async()=>{
    db=await PGlite.create();
    await db.exec(`CREATE SCHEMA app_private;
        CREATE TABLE pages(id int PRIMARY KEY,veo_tenant_id int,veo_enabled boolean);
        CREATE TABLE conversation_export_jobs(page_id int,status text);
        CREATE TABLE veo_event_inbox(event_key text PRIMARY KEY,page_id int,occurred_at timestamptz DEFAULT now(),
            received_at timestamptz DEFAULT now()-interval '8 days',next_attempt_at timestamptz DEFAULT now(),
            conversation_key text DEFAULT 'a',payload jsonb DEFAULT '{}',status text DEFAULT 'done',last_error text,lease_until timestamptz,attempts int DEFAULT 1);
        CREATE TABLE app_private.veo_event_archive_keys(event_key bytea NOT NULL,archive_number int,ordinal smallint,
            PRIMARY KEY(archive_number,ordinal),EXCLUDE USING hash(event_key WITH =));
        CREATE TABLE app_private.veo_history_reports(archive_number int PRIMARY KEY,senders int[],events jsonb,report_hash bytea);
        CREATE FUNCTION public.veo_event_is_customer_message(jsonb) RETURNS boolean LANGUAGE sql AS $$ SELECT false $$;
        INSERT INTO pages VALUES(1,1,true),(2,1,true),(3,NULL,true);
        INSERT INTO conversation_export_jobs VALUES(2,'failed'),(1,'completed');
        INSERT INTO veo_event_inbox(event_key,page_id,status) VALUES('pending',1,'queued'),('waiting',1,'processing'),
            ('scoped',1,'done'),('unknown',3,'done'),('missing',4,'done'),('export',2,'done');
        INSERT INTO veo_event_inbox(event_key,page_id,last_error,lease_until,received_at) VALUES
            ('error',1,'failed',NULL,now()-interval '10 days'),('lease',1,NULL,now()-interval '9 days',now()-interval '9 days'),
            ('null',1,NULL,NULL,NULL),('recent',1,NULL,NULL,now());
        INSERT INTO veo_event_inbox(event_key,page_id,payload) VALUES('large',1,jsonb_build_object('x',repeat('a',8400))),
            ('message',1,'{"entry":[{"messaging":[{"sender":{"id":"1"},"message":{"mid":"message","text":"hello"}}]}]}');
        INSERT INTO veo_event_inbox(event_key,page_id) VALUES(repeat('b',1801),1);
        INSERT INTO veo_event_inbox(event_key,page_id,payload) SELECT 'item'||g,1,jsonb_build_object('f',repeat('z',2000))
            FROM generate_series(1,600) g;`);
    await db.exec(read('202612020002_veo_completed_event_archives').match(/CREATE FUNCTION app_private\.veo_archive_key\(p_key text\)[\s\S]*?END \$\$;/)[0]);
    await db.exec(read('202612190001_veo_archive_completed_echoes').match(/CREATE FUNCTION app_private\.veo_archive_age_ok[\s\S]*?END \$\$;/)[0]);
    await db.exec(read('202612150005_veo_history_reporting').match(/CREATE FUNCTION app_private\.veo_sender_hint[\s\S]*?(?=-- Run only)/)[0]);
},30000);
afterAll(async()=>{await db?.close();});

it('round trips every key, ordinal and report, including Unicode, empty reports and multi-message events',async()=>{
    await db.exec('BEGIN');
    try{
        for(const sql of [...makeShadows.slice(1),...createLayouts])await db.exec(sql);
        await db.exec(`INSERT INTO veo_event_inbox(event_key,page_id,payload) VALUES
          ('18446744073709551615:standby:m_YWJj',1,'{"entry":[{"standby":[{"sender":{"id":"3"},"message":{"mid":"m_YWJj","text":"猫 🌱"}},{"message":{"mid":"keep"}}]}]}'),
          ('1:messaging:m_AB',1,'{"entry":[{"messaging":[{"message":{"mid":"m_AB"}}]}]}'),
          ('2:messaging:m_YWJj',1,'{"entry":[{"messaging":[{"message":{"mid":"different"}}]}]}')`);
        const band=await one(archiveBand,['(0,0)','(4096,0)',0]);
        const args=[1,band.groups];
        const migration=read('202612150014_veo_compact_history_reports');
        await db.exec(migration.slice(migration.indexOf('CREATE FUNCTION app_private.veo_history_mid'),migration.indexOf('-- Slot numbers')));
        for(const sql of setupReportShadow)await db.exec(sql);
        await db.query(packRange,args);
        expect(await one(compareRange,args)).toEqual({groups:band.groups,reused:1,mismatches:0});
        await db.exec("UPDATE pg_temp.reduced SET report_hash=sha256('broken'::bytea) WHERE report_hash IS NOT NULL");
        await db.exec('SAVEPOINT bad_hash');
        await expect(one(compareRange,args)).rejects.toThrow('integrity failure');
        await db.exec('ROLLBACK TO bad_hash');
        for(const sql of [packKeys,packReports])await db.query(sql,args);
        await db.exec(indexTags);
        expect(await one(verifyGroups,args)).toEqual({groups:band.groups,reused:1,keys:605,events:4,reports_match:true,mismatches:0});
        expect((await one(layoutSizes)).tag_index).toBeGreaterThan(0);
        await db.exec(probes);
        for(const grouped of [false,true])expect(await one(checkProbe(grouped))).toEqual({n:2*band.groups,errors:0});
        await db.exec("UPDATE pg_temp.small_reports SET events='[]' WHERE events<>'[]'");
        expect((await one(verifyGroups,args)).reports_match).toBe(false);
        await db.exec('UPDATE pg_temp.grouped_keys SET ids[1]=ids[2] WHERE cardinality(ids)>1');
        expect((await one(verifyGroups,args)).mismatches).toBeGreaterThan(0);
    } finally {await db.exec('ROLLBACK');}
});
it('checks full equality after a deliberate lookup collision',async()=>{
    await db.exec('BEGIN');
    try{
        for(const sql of [...createLayouts,indexTags])await db.exec(sql);
        const {a,b}=await one(`SELECT min(n) a,max(n) b FROM generate_series(1,5000) n
            GROUP BY pg_temp.short_tag(int4send(n)) HAVING count(*)>1 LIMIT 1`);
        const bytes=n=>{const k=Buffer.alloc(4);k.writeInt32BE(n);return k;};
        await db.query('INSERT INTO pg_temp.grouped_keys VALUES(1,ARRAY[int4send($1)])',[a]);
        await db.exec('SET LOCAL enable_seqscan=off');
        expect(await one(probe,[bytes(b)])).toBeUndefined();
        await db.query('INSERT INTO pg_temp.grouped_keys VALUES(2,ARRAY[int4send($1)])',[b]);
        expect(await one(probe,[bytes(a)])).toEqual({archive_number:1,ordinal:0});
        expect(await one(probe,[bytes(b)])).toEqual({archive_number:2,ordinal:0});
    } finally {await db.exec('ROLLBACK');}
});

it('models only eligible rows, preserves pending data, and leaves no persistent copies',async()=>{
    await db.exec('BEGIN ISOLATION LEVEL REPEATABLE READ');
    try {
        for(const sql of makeShadows)await db.exec(sql);
        const band=await one(partitionBand,['(0,0)','(4096,0)',0]);
        expect(band).toMatchObject({scanned:613,kept:11,moved:602,reportable:1});
        expect(band.maxbytes).toBeLessThanOrEqual(262144);
        expect(band.maxrows).toBeLessThanOrEqual(250);
        expect(await one(measureShadows)).toMatchObject({replayCount:602,reportCount:band.groups,retainedPrimary:expect.any(Number)});
        expect(await one("SELECT events#>>'{0,msgs,0,t}' AS txt FROM pg_temp.reports WHERE events<>'[]'")).toEqual({txt:'hello'});
        expect(await one(compareQueue)).toEqual({selected:1,same_selection:true,same_pending:true});
        await db.exec("REINDEX TABLE pg_temp.kept; ALTER TABLE pg_temp.kept DROP CONSTRAINT kept_pkey; ALTER TABLE pg_temp.kept ADD EXCLUDE USING hash(event_key WITH =)");
        expect(await one(compareQueue)).toEqual({selected:1,same_selection:true,same_pending:true});
        await db.exec("UPDATE pg_temp.kept SET last_error='test' WHERE status='queued'");
        expect((await one(compareQueue)).same_pending).toBe(false);
        await db.exec("DELETE FROM pg_temp.kept WHERE status='queued'");
        expect((await one(compareQueue)).same_selection).toBe(false);
    } finally {await db.exec('ROLLBACK');}
    expect(await one("SELECT to_regclass('pg_temp.kept') AS copied,count(*)::int n FROM public.veo_event_inbox")).toEqual({copied:null,n:613});
});
it('retains the exact cutoff, blocks out-of-order work and splits small rows at 250',async()=>{
    await db.exec('BEGIN');
    try {
        // The age rule uses the statement clock, which advances during this transaction.
        expect((await one(`SELECT app_private.veo_archive_age_ok(jsonb_populate_record(NULL::veo_event_inbox,
            jsonb_build_object('received_at',statement_timestamp()-interval '7 days'))) ok`)).ok).toBe(false);
        await db.exec(`INSERT INTO veo_event_inbox(event_key,page_id,status,received_at)
            VALUES('boundary',1,'done',now()-interval '7 days'+interval '1 minute'),('first',1,'processing',now()-interval '12 days');
            INSERT INTO veo_event_inbox(event_key,page_id) SELECT 'short'||g,1 FROM generate_series(1,600) g`);
        for(const sql of makeShadows)await db.exec(sql);
        const band=await one(partitionBand,['(0,0)','(4096,0)',50]);
        expect(band).toMatchObject({scanned:1215,kept:13,moved:1202,maxrows:250});
        expect(await one('SELECT min(archive_number) AS first FROM pg_temp.replay')).toEqual({first:51});
        expect(await one(compareQueue)).toEqual({selected:0,same_selection:true,same_pending:true});
    } finally {await db.exec('ROLLBACK');}
});
it('substitutes inbox storage only once and respects the strict automatic cutoff',()=>{
    const current={database:500000000,inbox:200000000,heap:150000000,primary:40000000};
    expect(estimates(current,130000000,30000000,50000000,30000000,20000000)).toEqual({
        compactOnly:470000000,archiveSubtotal:400000000,remainingTo500MB:100000000,remainingBelow400MB:-1});
    expect(()=>estimates(current,NaN,0,0,0,0)).toThrow();
});
