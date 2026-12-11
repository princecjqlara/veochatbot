import { afterAll,beforeAll,expect,it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
let db:PGlite;
const file='supabase/migrations/202612030003_veo_salary_daily_seed.sql';
const migration=()=>readFileSync(file,'utf8').replace(/^[ \t]*(?:BEGIN|COMMIT);[ \t]*$/gm,'');
const count=async(table:string)=>(await db.query<any>('SELECT count(*)::int n FROM '+table)).rows[0].n;
async function isolated(work:()=>Promise<void>){await db.exec('BEGIN');try{await work();}finally{await db.exec('ROLLBACK');}}
beforeAll(async()=>{
 db=await PGlite.create();await db.exec(`CREATE ROLE anon;CREATE ROLE authenticated;CREATE ROLE service_role;CREATE SCHEMA app_private;
 CREATE TABLE app_private.schema_migrations(version text PRIMARY KEY,description text);
 CREATE TABLE veo_accounts(user_id uuid PRIMARY KEY);CREATE TABLE veo_salary_reconciliation(user_id uuid,work_date date,PRIMARY KEY(user_id,work_date));
 CREATE TABLE calculated(user_id uuid,work_date date);CREATE TABLE fixture_day(day date);INSERT INTO fixture_day VALUES('2026-12-03');
 INSERT INTO veo_accounts SELECT ('00000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid FROM generate_series(1,36) n;
 CREATE FUNCTION veo_today() RETURNS date LANGUAGE sql AS $$SELECT day FROM fixture_day$$;
 CREATE FUNCTION veo_maintenance() RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
 DECLARE a record;job record;BEGIN
 FOR a IN SELECT * FROM veo_accounts LOOP
 INSERT INTO veo_salary_reconciliation(user_id,work_date) VALUES(a.user_id,veo_today()-1) ON CONFLICT DO NOTHING;
 END LOOP;
 FOR job IN SELECT * FROM veo_salary_reconciliation ORDER BY user_id,work_date LIMIT 10 FOR UPDATE SKIP LOCKED LOOP
 INSERT INTO calculated VALUES(job.user_id,job.work_date);
 DELETE FROM veo_salary_reconciliation WHERE user_id=job.user_id AND work_date=job.work_date;
 END LOOP;END$$;
 REVOKE ALL ON FUNCTION veo_maintenance() FROM PUBLIC,anon,authenticated;GRANT EXECUTE ON FUNCTION veo_maintenance() TO service_role;`);
},30000);
afterAll(async()=>{await db?.close();});
it('drains all 36 workers once and does no additional salary work on unchanged repeated ticks',()=>isolated(async()=>{
 await db.exec(migration());for(let n=0;n<10;n++)await db.exec('SELECT veo_maintenance()');
 expect(await count('calculated')).toBe(36);expect(await count('veo_salary_reconciliation')).toBe(0);expect(await count('app_private.veo_salary_seed_state')).toBe(36);
}));
it('continues recalculating explicitly queued corrections after a day has been seeded',()=>isolated(async()=>{
 await db.exec(migration());for(let n=0;n<4;n++)await db.exec('SELECT veo_maintenance()');
 await db.exec("INSERT INTO veo_salary_reconciliation SELECT user_id,'2026-12-02' FROM veo_accounts LIMIT 1;SELECT veo_maintenance()");
 expect(await count('calculated')).toBe(37);expect(await count('veo_salary_reconciliation')).toBe(0);
}));
it('seeds each worker again for the next work day without losing unfinished earlier work',()=>isolated(async()=>{
 await db.exec(migration());await db.exec("SELECT veo_maintenance();UPDATE fixture_day SET day=day+1");
 for(let n=0;n<8;n++)await db.exec('SELECT veo_maintenance()');expect(await count('calculated')).toBe(72);expect(await count('veo_salary_reconciliation')).toBe(0);
}));
it('rolls the checkpoint back with a failed transaction so work can be retried',()=>isolated(async()=>{
 await db.exec(migration());await db.exec('SAVEPOINT attempt;SELECT veo_maintenance();ROLLBACK TO SAVEPOINT attempt');
 expect(await count('app_private.veo_salary_seed_state')).toBe(0);await db.exec('SELECT veo_maintenance()');expect(await count('calculated')).toBe(10);expect(await count('veo_salary_reconciliation')).toBe(26);
}));
it('preserves the function identity and permissions and applies idempotently',()=>isolated(async()=>{
 const properties=()=>db.query("SELECT oid,proacl,prosecdef,proconfig FROM pg_proc WHERE oid='veo_maintenance()'::regprocedure");
 const before=await properties();await db.exec(migration());await db.exec(migration());expect(await properties()).toEqual(before);
 expect((await db.query<any>("SELECT has_table_privilege('anon','app_private.veo_salary_seed_state','SELECT') allowed")).rows[0].allowed).toBe(false);
}));
it('keeps checkpoints from blocking an authorized account removal, including earlier prepared schemas',()=>isolated(async()=>{
 await db.exec(`CREATE TABLE app_private.veo_salary_seed_state(user_id uuid PRIMARY KEY REFERENCES veo_accounts(user_id),work_date date NOT NULL)`);
 await db.exec(migration());await db.exec('SELECT veo_maintenance()');
 const worker=(await db.query<any>('SELECT user_id FROM veo_accounts ORDER BY user_id LIMIT 1')).rows[0].user_id;
 await db.query('DELETE FROM veo_accounts WHERE user_id=$1',[worker]);
 expect(await count('app_private.veo_salary_seed_state')).toBe(35);
}));
