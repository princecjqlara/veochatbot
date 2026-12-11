import fs from 'node:fs';
import {PGlite} from '@electric-sql/pglite';
import {afterAll,beforeAll,beforeEach,expect,it} from 'vitest';
let db:PGlite;
beforeAll(async()=>{
 db=new PGlite();await db.exec(`CREATE ROLE anon;CREATE ROLE authenticated;CREATE ROLE service_role;
 CREATE TABLE veo_incentive_notices(queued_at timestamptz,next_attempt_at timestamptz);
 CREATE TABLE veo_event_inbox(status text,next_attempt_at timestamptz,lease_until timestamptz);
 CREATE TABLE veo_submissions(id text,status text,expires_at timestamptz,deleted_at timestamptz,delivered_at timestamptz);
 CREATE TABLE veo_photo_objects(object_path text,expires_at timestamptz,deleted_at timestamptz);
 CREATE TABLE veo_deal_reviews(id text,status text,delivery_submission text);
 CREATE TABLE veo_deal_review_photos(object_path text,review_id text);
 GRANT SELECT ON ALL TABLES IN SCHEMA public TO service_role;`);
 await db.exec(fs.readFileSync('supabase/migrations/202612040001_veo_scheduler_work_probe.sql','utf8'));
},30000);
afterAll(async()=>{await db?.close();});
beforeEach(async()=>{await db.exec('TRUNCATE veo_incentive_notices,veo_event_inbox,veo_submissions,veo_photo_objects,veo_deal_reviews,veo_deal_review_photos;');});
const probe=async()=>((await db.query<{work:any}>('SELECT public.veo_scheduler_work() work')).rows[0].work);
it('returns explicit empty hints without requiring a queue extension or storing new rows',async()=>{
 const value=await probe();expect(value.version).toBe(1);expect(Number.isFinite(Date.parse(value.checked_at))).toBe(true);
 expect(Object.values(value.ready)).toEqual([false,false,false]);
});
it('admits due incentives but leaves future retries and acknowledged notices asleep',async()=>{
 await db.exec(`INSERT INTO veo_incentive_notices VALUES(NULL,now()+interval '1 hour'),(now(),now()-interval '1 hour');`);
 expect((await probe()).ready['/api/cron/incentives']).toBe(false);
 await db.exec(`INSERT INTO veo_incentive_notices VALUES(NULL,now()-interval '1 minute');`);
 expect((await probe()).ready['/api/cron/incentives']).toBe(true);
});
it('recovers expired event leases without repeatedly running for completed or future events',async()=>{
 await db.exec(`INSERT INTO veo_event_inbox VALUES('done',now()-interval '1 hour',NULL),('queued',now()+interval '1 hour',NULL),('processing',now(),now()+interval '1 hour');`);
 expect((await probe()).ready['/api/cron/workspace-events']).toBe(false);
 await db.exec(`INSERT INTO veo_event_inbox VALUES('processing',now()-interval '1 hour',now()-interval '1 minute');`);
 expect((await probe()).ready['/api/cron/workspace-events']).toBe(true);
});
it('admits queued events as soon as they are durable',async()=>{
 await db.exec(`INSERT INTO veo_event_inbox VALUES('queued',now()-interval '1 minute',NULL);`);
 expect((await probe()).ready['/api/cron/workspace-events']).toBe(true);
});
it('checks both expired orphans and delivered bundles, including partially cleaned legacy submissions',async()=>{
 await db.exec(`INSERT INTO veo_photo_objects VALUES('one',now()+interval '1 hour',NULL);`);
 expect((await probe()).ready['/api/cron/receipt-photos']).toBe(false);
 await db.exec(`UPDATE veo_photo_objects SET expires_at=now()-interval '1 minute';`);
 expect((await probe()).ready['/api/cron/receipt-photos']).toBe(true);
 await db.exec(`UPDATE veo_photo_objects SET expires_at=now()+interval '1 hour';
 INSERT INTO veo_submissions VALUES('s','delivered',now()+interval '1 hour',now(),now());
 INSERT INTO veo_deal_reviews VALUES('r','approved','s');INSERT INTO veo_deal_review_photos VALUES('one','r');`);
 expect((await probe()).ready['/api/cron/receipt-photos']).toBe(true);
 await db.exec(`UPDATE veo_photo_objects SET deleted_at=now();`);
 expect((await probe()).ready['/api/cron/receipt-photos']).toBe(false);
});
it('does not expose the private queue snapshot to browser roles',async()=>{
 const rows=(await db.query<{role:string,allowed:boolean}>(`SELECT r role,has_function_privilege(r,'public.veo_scheduler_work()','EXECUTE') allowed FROM unnest(ARRAY['anon','authenticated','service_role']) r`)).rows;
 expect(rows).toEqual([{role:'anon',allowed:false},{role:'authenticated',allowed:false},{role:'service_role',allowed:true}]);
 await db.exec('SET ROLE service_role;');expect((await probe()).version).toBe(1);await db.exec('RESET ROLE;');
});
