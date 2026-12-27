import { beforeAll, afterAll, beforeEach, afterEach, it, expect } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { uuid_ossp } from '@electric-sql/pglite/contrib/uuid_ossp';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { vector } from '@electric-sql/pglite-pgvector';
import { schemaMigrationPlan } from '../../../scripts/lib/database-migration-safety.mjs';
import { hashSync } from 'bcryptjs';
const stored='veo-sha256:'+hashSync('fixture',4);
const id=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const owner=id(1),page=id(2),leader=id(3),manager=id(4),member=id(5),other=id(6),client=id(7),clientB=id(8);
let db:PGlite,tenant:string,seq=100;
const rpc=async(name:string,args:any[])=>{await db.exec('SAVEPOINT operation');try{const r=(await db.query<any>(`SELECT ${name}(${args.map((_,i)=>'$'+(i+1)).join(',')}) r`,args)).rows[0].r;await db.exec('RELEASE SAVEPOINT operation');return r;}catch(e){await db.exec('ROLLBACK TO SAVEPOINT operation;RELEASE SAVEPOINT operation');throw e;}};
beforeAll(async()=>{
 db=await PGlite.create({extensions:{'uuid-ossp':uuid_ossp,pg_trgm,vector}});
 await db.exec(`CREATE ROLE anon;CREATE ROLE authenticated;CREATE ROLE service_role;CREATE SCHEMA extensions;CREATE SCHEMA cron;CREATE TABLE cron.job(jobid bigint GENERATED ALWAYS AS IDENTITY,jobname text,schedule text,command text);CREATE FUNCTION cron.schedule(text,text,text) RETURNS bigint LANGUAGE sql AS 'INSERT INTO cron.job(jobname,schedule,command) VALUES($1,$2,$3) RETURNING jobid';CREATE FUNCTION cron.unschedule(bigint) RETURNS boolean LANGUAGE sql AS 'DELETE FROM cron.job WHERE jobid=$1 RETURNING true';`);
 for(const m of schemaMigrationPlan())await db.exec(m.sql.replace(/CREATE EXTENSION IF NOT EXISTS pg_cron WITH SCHEMA pg_catalog;/g,'-- stub'));
 await db.query("INSERT INTO users(id,email,name,password_hash) VALUES($1,'owner@example.com','Owner','test')",[owner]);
 await db.query("INSERT INTO pages(id,fb_page_id,name,access_token) VALUES($1,'111','Test Page','test')",[page]);await db.query('INSERT INTO user_pages(user_id,page_id) VALUES($1,$2)',[owner,page]);
 await db.exec('BEGIN');tenant=await rpc('veo_launch',[owner,[page]]);
 for(const [actor,user,parent,role] of [[owner,leader,owner,'team_leader'],[leader,manager,leader,'manager'],[manager,member,manager,'member'],[owner,other,owner,'manager']])await rpc('veo_action',[actor,'create_account',JSON.stringify({user_id:user,parent_id:parent,role,name:role,email:user+'@example.com',password_hash:stored,page_ids:[page]})]);
 await db.query('INSERT INTO veo_deal_review_settings(tenant_id,enabled) VALUES($1,true)',[tenant]);
 await db.query("INSERT INTO contacts(id,page_id,psid,name) VALUES($1,$3,'a','Client A'),($2,$3,'b','Client B')",[client,clientB,page]);await db.exec('COMMIT');
},60000);
afterAll(async()=>{await db?.close();});beforeEach(async()=>{await db.exec('BEGIN');});afterEach(async()=>{await db.exec('ROLLBACK');});
it('coordinates saved Page advertising discovery hourly and keeps source credentials service-only',async()=>{
 expect((await db.query<any>('SELECT veo_page_ads_discovery_candidates() owner')).rows.map(r=>r.owner)).toEqual([owner]);
 await expect(rpc('veo_claim_page_ads_discovery',[manager])).rejects.toThrow('Owner access');expect(await rpc('veo_claim_page_ads_discovery',[owner])).toBe(true);expect(await rpc('veo_claim_page_ads_discovery',[owner])).toBe(false);
 expect((await db.query('SELECT veo_page_ads_discovery_candidates()')).rows).toHaveLength(0);
 await db.query("UPDATE veo_ad_source_discovery SET next_attempt_at=now()-interval '1 second' WHERE user_id=$1",[owner]);expect(await rpc('veo_claim_page_ads_discovery',[owner])).toBe(true);
 for(const signature of ['veo_claim_page_ads_discovery(uuid)','veo_page_ads_discovery_candidates()'])expect((await db.query<any>("SELECT has_function_privilege('authenticated',$1,'EXECUTE') exposed",[signature])).rows[0].exposed).toBe(false);
});
async function evidence(kind='closed',extra:any={},actor=member){
 const data={request_id:id(seq++),contact_id:client,seller_id:member,receipt_kind:kind,currency:'PHP',total_price_minor:100000,closed_amount_minor:kind==='closed'?30000:0,received_now_minor:kind==='done'?70000:0,tip_minor:0,occurred_at:new Date().toISOString(),description:'Test deal',notes:'',...extra};const photos:string[]=[];
 for(const slot of ['stage','payment','order']){const p=id(seq++),path='test/'+p;await db.query('INSERT INTO veo_photo_objects(object_path) VALUES($1)',[path]);await db.query('INSERT INTO veo_deal_review_photos(id,request_id,tenant_id,page_id,contact_id,seller_id,uploaded_by,receipt_kind,slot,object_path,photo_sha256) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',[p,data.request_id,tenant,page,data.contact_id,data.seller_id,actor,kind,slot,path,seq.toString(16).padStart(64,'0')]);photos.push(p);}return {data,photos};
}
const submit=(e:any)=>rpc('veo_submit_deal_review',[member,JSON.stringify(e.data),e.photos]);
const approve=(r:any,actor=owner)=>rpc('veo_review_deal',[actor,r.id,'approve',true,true,true,'Checked all evidence']);
const service=(values:any={},actor=member)=>rpc('veo_issue_service_order',[actor,JSON.stringify({
 request_id:id(seq++),contact_id:client,seller_id:member,service_name:'Editing',unit_minor:100000,
 starts_on:'2028-01-31',months:3,billing:'monthly',currency:'PHP',...values
})]);
it('issues service first with no payment, stage change or commission milestone, then verifies a deposit and settlement once',async()=>{
 const before=(await db.query('SELECT pipeline_stage FROM contacts WHERE id=$1',[client])).rows;
 const request_id=id(seq++),o=await service({request_id,billing:'once',months:1});
 expect((await service({request_id,billing:'once',months:1})).id).toBe(o.id);
 await expect(service({request_id,billing:'once',months:1,unit_minor:60000})).rejects.toThrow('already used');
 expect((await db.query('SELECT pipeline_stage FROM contacts WHERE id=$1',[client])).rows).toEqual(before);
 expect((await db.query('SELECT paid_minor,closed_at,done_at FROM veo_order_facts')).rows).toEqual([{paid_minor:0,closed_at:null,done_at:null}]);
 expect((await db.query('SELECT * FROM veo_closed_deals')).rows).toHaveLength(0);
 expect((await db.query('SELECT * FROM veo_payments')).rows).toHaveLength(0);
 await approve(await submit(await evidence('closed',{order_id:o.id})));
 await approve(await submit(await evidence('done',{order_id:o.id})));
 expect((await db.query('SELECT paid_minor FROM veo_order_facts WHERE done_at IS NOT NULL')).rows).toEqual([{paid_minor:100000}]);
});
it('issues only requested months, keeps the original date anchor and prevents duplicate or skipped invoices',async()=>{
 const o=await service(),root_id=o.id;
 expect(o.description).toContain('Month 1/3');
 await expect(service({root_id,period_no:3})).rejects.toThrow('next month');
 const next=await service({root_id,period_no:2,unit_minor:99});
 expect(next.description).toContain('2028-02-29');expect(next.total_minor).toBe(100000);
 await expect(service({root_id,period_no:2})).rejects.toThrow('already billed');
 expect((await service({root_id,period_no:3})).description).toContain('2028-03-31');
 await expect(service({root_id,period_no:4})).rejects.toThrow('next month');
 await expect(service({root_id,period_no:2,contact_id:clientB})).rejects.toThrow('subscription');
 expect((await db.query('SELECT * FROM veo_orders')).rows).toHaveLength(3);
});
it('supports verified full term payment and rejects invalid and unauthorized requests',async()=>{
 await expect(service({months:0})).rejects.toThrow('duration');
 await expect(service({billing:'term',unit_minor:1000000000000})).rejects.toThrow('limit');
 await expect(service({},other)).rejects.toThrow();
 const o=await service({billing:'term'});
 expect(o.total_minor).toBe(300000);
 await approve(await submit(await evidence('done',{order_id:o.id,total_price_minor:300000,received_now_minor:300000})));
 expect((await db.query('SELECT kind,amount_minor FROM veo_payments')).rows).toEqual([{kind:'full',amount_minor:300000}]);
 expect((await db.query<any>("SELECT has_function_privilege('authenticated','veo_issue_service_order(uuid,jsonb)','EXECUTE') allowed")).rows[0].allowed).toBe(false);
});
const discipline=(actor:string,action:string,data:any)=>rpc('veo_discipline_action',[actor,action,JSON.stringify(data)]);
const resourceSample=(extra:any={})=>({available:true,disk_size_bytes:2000000000,disk_available_bytes:1500000000,resource_metrics_available:true,memory_total_bytes:400000000,memory_available_bytes:150000000,swap_total_bytes:1000000000,swap_free_bytes:800000000,cpu_count:2,load_5m:0.5,load_1m:0.5,resource_sample_epoch:Date.now()/1000,...extra});
const settingsDay=async(offset=0)=>(await db.query<any>('SELECT (veo_today()+$1::integer)::text d',[offset])).rows[0].d;
const dailySettings=async(actor=manager,worker=member,day?:string,quota:number|null=4,percent:number|null=45,version=0,request=id(seq++))=>rpc('veo_save_daily_settings',[actor,worker,day||await settingsDay(),quota,percent,'Adjust selected work date',version,request]);
it('limits daily settings to active supervisors, their branch and employment dates',async()=>{
 await expect(dailySettings(member)).rejects.toThrow('supervised branch');
 await expect(dailySettings(manager,other)).rejects.toThrow('supervised branch');
 await expect(dailySettings(manager,manager)).rejects.toThrow('supervised branch');
 await expect(dailySettings(leader,member,await settingsDay(-1))).rejects.toThrow('employment date');
 await expect(dailySettings(leader,member,await settingsDay(32))).rejects.toThrow('employment date');
 await db.query('UPDATE users SET is_active=false WHERE id=$1',[manager]);
 await expect(dailySettings()).rejects.toThrow('supervised branch');
 expect((await db.query('SELECT * FROM veo_daily_settings')).rows).toHaveLength(0);
});
it('validates daily values in SQL and protects the new tables and RPCs from direct clients',async()=>{
 for(const [quota,percent] of [[-1,40],[10001,40],[2,-1],[2,101]])await expect(dailySettings(manager,member,undefined,quota,percent)).rejects.toThrow('Enter a quota');
 for(const signature of ['veo_daily_settings_context(uuid,uuid,date)','veo_save_daily_settings(uuid,uuid,date,integer,integer,text,integer,uuid)','veo_daily_rate(uuid,date,integer)','veo_daily_target(uuid,date,integer)'])expect((await db.query<any>("SELECT has_function_privilege('authenticated',$1,'EXECUTE') exposed",[signature])).rows[0].exposed).toBe(false);
 expect((await db.query<any>("SELECT has_table_privilege('authenticated','veo_daily_settings','SELECT') exposed")).rows[0].exposed).toBe(false);
});
it('makes daily saves idempotent and rejects stale forms, reused IDs and stale resets',async()=>{
 const day=await settingsDay(),request=id(seq++),first=await dailySettings(manager,member,day,4,45,0,request);
 expect(first).toMatchObject({version:1,target:4,rate:45});
 expect(await dailySettings(manager,member,day,4,45,0,request)).toEqual(first);
 await expect(dailySettings(manager,member,day,4,46,0,request)).rejects.toThrow('Request already used');
 await expect(dailySettings(manager,member,day,5,50)).rejects.toThrow('changed');
 const reset=await dailySettings(manager,member,day,null,null,1);expect(reset.version).toBe(2);expect(reset.settings).toMatchObject({quota:null,percent:null});
 await expect(dailySettings(manager,member,day,5,50)).rejects.toThrow('changed');
 expect((await db.query("SELECT * FROM veo_audit WHERE action='daily_quota_settings'")).rows).toHaveLength(2);
 expect(reset.history).toHaveLength(2);
});
it('keeps day overrides through automatic refresh and restores the recorded quota when cleared',async()=>{
 const day=await settingsDay(),base=await rpc('veo_target',[member,day]);
 await dailySettings(manager,member,day,8,null);
 expect(await rpc('veo_target',[member,day])).toBe(8);expect(await rpc('veo_operating_quota',[member,day])).toBe(8);
 await rpc('veo_target_before_daily_settings',[member,day]);expect(await rpc('veo_target',[member,day])).toBe(8);
 expect((await rpc('veo_salary_report',[owner,day,day,null,member])).days[0].target).toBe(8);
 await dailySettings(manager,member,day,null,null,1);expect(await rpc('veo_target',[member,day])).toBe(base);
 expect(await rpc('veo_daily_rate',[member,await settingsDay(1),35])).toBe(35);
});
it('supports future overrides and zero quota without giving automatic qualification for zero work',async()=>{
 const day=await settingsDay(1);await dailySettings(manager,member,day,0,null);
 expect(await rpc('veo_target',[member,day])).toBe(1);expect(await rpc('veo_operating_quota',[member,day])).toBe(0);
 expect(await rpc('veo_salary',[member,day])).toMatchObject({rate:35,target:1,operating_quota:0});
 const result=await dailySettings(leader,manager,day,3,0);expect(result.rate).toBe(0);
 expect(await rpc('veo_salary',[manager,day])).toMatchObject({rate:0,manager_immunity:true});
});
it('uses daily percentages consistently in salary, receipts, reports and calendar while preserving incentives',async()=>{
 await db.query("UPDATE contacts SET pipeline_stage='qualified' WHERE id=$1",[client]);
 const day=await settingsDay(),order=await insightOrder(member,'PHP',203);
 await insightPayment(order,203,'full');await dailySettings(manager,member,day,1,45);
 await db.query("INSERT INTO veo_deal_incentives(order_id,percent,reason,actor_id) VALUES($1,5,'Extra service',$2)",[order,manager]);
 expect(await rpc('veo_salary',[member,day])).toMatchObject({target:1,rate:45,totals:[{commission_minor:101,base_commission_minor:91,incentive_minor:10}]});
 for(const name of ['veo_finance_days','veo_salary_report'])expect((await rpc(name,[owner,day,day,page,member])).days[0]).toMatchObject({target:1,rate:45,totals:[{commission_minor:101}]});
 expect(Number((await rpc('veo_receipt_commission',[owner,member,day])).totals[0].commission_minor)).toBe(101);
 expect(Number((await db.query<any>('SELECT commission_minor FROM veo_calendar_order_values WHERE id=$1',[order])).rows[0].commission_minor)).toBe(101);
 await dailySettings(manager,member,day,null,0,1);
 expect(Number((await rpc('veo_salary',[member,day])).totals[0].commission_minor)).toBe(10);
 expect(Number((await db.query<any>('SELECT commission_minor FROM veo_calendar_order_values WHERE id=$1',[order])).rows[0].commission_minor)).toBe(10);
});
it('conserves custom whole-day commission across Page filters and calendar orders',async()=>{
 const day=await settingsDay(),pageB=id(seq++),contactB=id(seq++);
 await db.query("UPDATE contacts SET pipeline_stage='qualified' WHERE id=$1",[client]);
 await db.query("INSERT INTO pages(id,fb_page_id,name,access_token,veo_tenant_id,veo_enabled) VALUES($1,'second-settings-page','Second Page','fixture',$2,true)",[pageB,tenant]);
 for(const user of [owner,leader,manager,member])await db.query('INSERT INTO user_pages(user_id,page_id) VALUES($1,$2)',[user,pageB]);
 await db.query("INSERT INTO contacts(id,page_id,psid,name,pipeline_stage) VALUES($1,$2,'second','Second client','qualified')",[contactB,pageB]);
 const a=await insightOrder(member,'PHP',203),b=await insightOrder(member,'PHP',202,contactB);
 await db.query('UPDATE veo_orders SET page_id=$1 WHERE id=$2',[pageB,b]);
 await insightPayment(a,203,'full');await insightPayment(b,202,'full');await dailySettings(manager,member,day,3,45);
 const total=Number((await rpc('veo_salary',[member,day])).totals[0].commission_minor);expect(total).toBe(182);
 const one=(await rpc('veo_salary_report',[owner,day,day,page,member])).days[0],two=(await rpc('veo_salary_report',[owner,day,day,pageB,member])).days[0];
 expect(one.rate).toBe(45);expect(two.rate).toBe(45);expect(Number(one.totals[0].commission_minor)+Number(two.totals[0].commission_minor)).toBe(total);
 expect(Number((await db.query<any>('SELECT sum(commission_minor) n FROM veo_calendar_order_values WHERE id IN($1,$2)',[a,b])).rows[0].n)).toBe(total);
});
it('queues historical salary corrections without rewriting frozen planning or payroll records',async()=>{
 await db.query("UPDATE contacts SET pipeline_stage='qualified' WHERE id=$1",[client]);
 await db.query("UPDATE veo_tenants SET launch_at=now()-interval '30 days'");await db.query("UPDATE veo_accounts SET enrolled_at=now()-interval '30 days'");
 const day=await settingsDay(-1),order=await insightOrder(member,'PHP',10000);
 await db.query("UPDATE veo_orders SET created_at=now()-interval '2 days' WHERE id=$1",[order]);await insightPayment(order,10000,'full',24*3600);
 await rpc('veo_target',[member,day]);await rpc('veo_maintenance',[]);
 const snapshots=(await db.query('SELECT to_jsonb(t) value FROM veo_daily_targets t ORDER BY user_id,work_date')).rows;
 const payroll=(await db.query('SELECT to_jsonb(t) value FROM veo_salary_days t ORDER BY user_id,work_date,currency')).rows;
 await dailySettings(manager,member,day,5,50);
 expect((await db.query('SELECT to_jsonb(t) value FROM veo_daily_targets t ORDER BY user_id,work_date')).rows).toEqual(snapshots);
 expect((await db.query('SELECT to_jsonb(t) value FROM veo_salary_days t ORDER BY user_id,work_date,currency')).rows).toEqual(payroll);
 expect((await rpc('veo_salary_report',[owner,day,day,page,member])).days[0]).toMatchObject({target:5,rate:50,totals:[{commission_minor:5000}]});
 expect((await db.query('SELECT * FROM veo_salary_reconciliation WHERE user_id=$1 AND work_date=$2',[member,day])).rows).toHaveLength(1);
 await rpc('veo_maintenance',[]);
 expect(Number((await db.query<any>('SELECT d.commission_minor+coalesce((SELECT sum(amount_minor) FROM veo_salary_adjustments WHERE user_id=d.user_id AND work_date=d.work_date AND currency=d.currency),0) total FROM veo_salary_days d WHERE user_id=$1 AND work_date=$2',[member,day])).rows[0].total)).toBe(5000);
 expect((await db.query('SELECT to_jsonb(t) value FROM veo_salary_days t ORDER BY user_id,work_date,currency')).rows).toEqual(payroll);
});
async function insightOrder(seller=member,currency='PHP',price=50000,contact=client){
 const order=id(seq++);
 await db.query("INSERT INTO veo_orders(id,request_id,tenant_id,team_id,page_id,contact_id,seller_id,description,total_minor,currency,created_by) SELECT $1,$1,$2,t.id,$3,$4,$5,'Insights fixture',$6,$7,$8 FROM veo_teams t WHERE t.manager_id=(SELECT CASE WHEN role='manager' THEN user_id ELSE parent_id END FROM veo_accounts WHERE user_id=$5) LIMIT 1",[order,tenant,page,contact,seller,price,currency,owner]);
 return order;
}
async function insightPayment(order:string,amount:number,kind='deposit',seconds=3){
 await db.query('INSERT INTO veo_payments(request_id,order_id,kind,amount_minor,reference,occurred_at,verified_by) VALUES($1,$2,$3,$4,$5,$6,$7)',[id(seq++),order,kind,amount,'insights-'+seq,new Date(Date.now()-seconds*1000).toISOString(),owner]);
}
async function insights(actor=owner,selectedPage:string|null=null){const day=(await db.query<any>('SELECT veo_today() d')).rows[0].d;return rpc('veo_business_insights',[actor,day,day,selectedPage]);}
it('aggregates insights payments once across multiple orders and distinguishes clients, orders and refunds',async()=>{
 const first=await insightOrder(),second=await insightOrder(member,'PHP',70000);
 await insightPayment(first,10000);await insightPayment(first,5000,'balance',2);await insightPayment(first,2000,'refund',1);await insightPayment(second,7000);
 const before=(await db.query('SELECT to_jsonb(p) row FROM veo_payments p ORDER BY id')).rows;
 const report=await insights();expect(report.period).toMatchObject({created_orders:2,paying_clients:1,paid_orders:2,refunded_orders:1});
 expect(report.money).toEqual([expect.objectContaining({currency:'PHP',received_minor:22000,refunds_minor:2000,net_cash_minor:20000,outstanding_minor:100000,outstanding_orders:2})]);
 expect((await db.query('SELECT to_jsonb(p) row FROM veo_payments p ORDER BY id')).rows).toEqual(before);
});
it('keeps currencies separate and limits money and work to the authorized seller branch',async()=>{
 await insightPayment(await insightOrder(),1000);await insightPayment(await insightOrder(member,'USD',10000),500);await insightPayment(await insightOrder(other),9000);
 const report=await insights(leader);expect(report.money.map((m:any)=>[m.currency,m.received_minor])).toEqual([['PHP',1000],['USD',500]]);expect(report.period.paid_orders).toBe(2);
 expect((await insights()).money.find((m:any)=>m.currency==='PHP').received_minor).toBe(10000);
});
it('reports missing inquiry dates separately and does not fabricate ad coverage for empty cohorts',async()=>{
 let report=await insights();expect(report.readiness).toMatchObject({page_contacts:2,contacts_without_inquiry_date:2,inquiries:0,verified_ad_inquiries:0,unknown_ad_inquiries:0});
 await db.query('UPDATE contacts SET first_interaction_at=now() WHERE id=$1',[client]);
 report=await insights();expect(report.readiness).toMatchObject({contacts_without_inquiry_date:1,inquiries:1,verified_ad_inquiries:0,unknown_ad_inquiries:1});
 expect(report.money).toEqual([]);expect(report.backlog.oldest_hours).toBeNull();
});
it('shows current balances and backlog independently of the selected payment period',async()=>{
 await db.query("UPDATE veo_tenants SET launch_at=now()-interval '10 days'");const order=await insightOrder();
 await db.query("UPDATE veo_orders SET created_at=now()-interval '3 days' WHERE id=$1",[order]);await insightPayment(order,10000,'deposit',48*3600);
 const report=await insights();expect(report.period.paid_orders).toBe(0);expect(report.money[0]).toMatchObject({received_minor:0,net_cash_minor:0,outstanding_minor:40000});
 expect(report.backlog).toMatchObject({working_orders:1,overdue_orders:1});expect(report.backlog.oldest_orders).toHaveLength(1);
 expect(Number(report.backlog.oldest_hours)).toBeGreaterThanOrEqual(48);
});
it('shows a negative period cash result when a valid refund reverses an earlier-period payment',async()=>{
 await db.query("UPDATE veo_tenants SET launch_at=now()-interval '5 days'");
 const order=await insightOrder();await db.query("UPDATE veo_orders SET created_at=now()-interval '3 days' WHERE id=$1",[order]);
 await insightPayment(order,1000,'deposit',48*3600);await insightPayment(order,1000,'refund');const report=await insights();
 expect(report.money[0]).toMatchObject({currency:'PHP',received_minor:0,refunds_minor:1000,outstanding_minor:50000,balance_review_orders:0,net_cash_minor:-1000});
});
it('protects insights roles, dates, Pages and direct database permissions',async()=>{
 await expect(insights(member)).rejects.toThrow('Owner or Team Leader');await expect(insights(manager)).rejects.toThrow('Owner or Team Leader');
 await expect(insights(owner,id(999))).rejects.toThrow('assigned Pages');
 await expect(rpc('veo_business_insights',[owner,'2020-01-01','2020-01-02',null])).rejects.toThrow('93 Philippine dates');
 await db.query('UPDATE users SET is_active=false WHERE id=$1',[owner]);await expect(insights()).rejects.toThrow('Owner or Team Leader');
 expect((await db.query<any>("SELECT has_function_privilege('anon','veo_business_insights(uuid,date,date,uuid)','EXECUTE') OR has_function_privilege('authenticated','veo_business_insights(uuid,date,date,uuid)','EXECUTE') exposed")).rows[0].exposed).toBe(false);
});
it('defers optional insights before aggregation while database resource pressure is reported',async()=>{
 await db.exec(`CREATE OR REPLACE FUNCTION veo_storage_status() RETURNS jsonb LANGUAGE sql AS $$SELECT '{"resource_pressure":true}'::jsonb$$`);
 await expect(insights()).rejects.toThrow('temporarily paused');
 expect((await db.query('SELECT * FROM veo_payments')).rows).toHaveLength(0);
});
const manualAssignment=(actor:string,target:string,expected:string|null,reason='Correct client assignment')=>rpc('veo_manual_client_assignment',[actor,client,target,expected,reason]);
it('lets Managers manually assign a client to their active Page workers without a Ready offer',async()=>{
 const context=await rpc('veo_client_assignment_context',[manager,client]);
 expect(context.owner).toBeNull();expect(context.targets.map((t:any)=>t.id)).toContain(member);
 expect(await manualAssignment(manager,member,null)).toMatchObject({saved:true,unchanged:false,owner:{id:member}});
 expect((await db.query<any>('SELECT previous_user_id,user_id FROM veo_client_claims WHERE contact_id=$1',[client])).rows[0]).toEqual({previous_user_id:null,user_id:member});
 expect((await db.query<any>("SELECT after_value->>'method' method,reason FROM veo_audit WHERE action='client_assignment' AND entity_id=$1 ORDER BY created_at DESC LIMIT 1",[client])).rows[0]).toEqual({method:'supervisor_manual',reason:'Correct client assignment'});
 expect((await db.query<any>('SELECT chatbot_enabled FROM contacts WHERE id=$1',[client])).rows[0].chatbot_enabled).toBe(false);
});
it('requires supervisor access and denies changing another branch even on a shared Page',async()=>{
 await expect(rpc('veo_client_assignment_context',[member,client])).rejects.toThrow('Manager or Team Leader');
 await expect(manualAssignment(member,member,null)).rejects.toThrow('Manager or Team Leader');
 await db.query('INSERT INTO veo_client_claims(contact_id,tenant_id,page_id,user_id,claimed_at) VALUES($1,$2,$3,$4,now())',[client,tenant,page,other]);
 await expect(rpc('veo_client_assignment_context',[manager,client])).rejects.toThrow('another branch');
 await expect(manualAssignment(manager,member,other)).rejects.toThrow('another branch');
 expect((await db.query<any>('SELECT user_id FROM veo_client_claims WHERE contact_id=$1',[client])).rows[0].user_id).toBe(other);
});
it('lets a Team Leader transfer between their Manager branches and the Owner transfer across branches',async()=>{
 const second=id(seq++);
 await rpc('veo_action',[leader,'create_account',JSON.stringify({user_id:second,parent_id:leader,role:'manager',name:'Other branch manager',email:second+'@example.com',password_hash:stored,page_ids:[page]})]);
 await manualAssignment(manager,member,null);
 expect(await manualAssignment(leader,second,member)).toMatchObject({saved:true,owner:{id:second}});
 expect(await manualAssignment(owner,other,second)).toMatchObject({saved:true,owner:{id:other}});
});
it('checks expected ownership and makes a repeated successful assignment a no-op',async()=>{
 await manualAssignment(owner,other,null);
 await expect(manualAssignment(owner,member,null)).rejects.toThrow('assignment changed');
 const before=(await db.query("SELECT count(*)::int n FROM veo_audit WHERE action='client_assignment'")).rows;
 expect(await manualAssignment(owner,other,null)).toMatchObject({saved:true,unchanged:true});
 expect((await db.query("SELECT count(*)::int n FROM veo_audit WHERE action='client_assignment'")).rows).toEqual(before);
});
it('requires a reason and an active permitted seller, keeping assignment RPCs service-only',async()=>{
 await expect(manualAssignment(manager,member,null,'x')).rejects.toThrow('3 to 500');
 await expect(manualAssignment(manager,other,null)).rejects.toThrow('active selling worker');
 await db.query('UPDATE users SET is_active=false WHERE id=$1',[member]);
 await expect(manualAssignment(manager,member,null)).rejects.toThrow('active selling worker');
 for(const signature of ['veo_client_assignment_context(uuid,uuid)','veo_manual_client_assignment(uuid,uuid,uuid,uuid,text)'])expect((await db.query<any>("SELECT has_function_privilege('anon',$1,'EXECUTE') OR has_function_privilege('authenticated',$1,'EXECUTE') exposed",[signature])).rows[0].exposed).toBe(false);
});
it('rejects suspended recipients and clients on a Page outside supervisor access',async()=>{
 await discipline(manager,'suspend',{user_id:member,request_id:id(seq++),duration_minutes:null,reason:'Manual assignment suspension test'});
 await expect(manualAssignment(manager,member,null)).rejects.toThrow('active selling worker');
 const foreignPage=id(seq++);
 await db.query("INSERT INTO pages(id,fb_page_id,name,access_token,veo_enabled,veo_tenant_id) VALUES($1,'222','Foreign Page','test',true,$2)",[foreignPage,tenant]);
 await db.query('UPDATE contacts SET page_id=$1 WHERE id=$2',[foreignPage,client]);
 await expect(rpc('veo_client_assignment_context',[manager,client])).rejects.toThrow('outside your assigned Pages');
});
it('ends pending offers and marks the chosen worker Busy without requiring acceptance',async()=>{
 const offer=id(seq++);
 await db.query("INSERT INTO veo_intake_readiness(user_id,tenant_id,status,expires_at,request_id) VALUES($1,$2,'ready',now()+interval '1 hour',$3)",[member,tenant,id(seq++)]);
 await db.query("INSERT INTO veo_client_offers(id,tenant_id,page_id,contact_id,offered_to,offered_by,status,expires_at) VALUES($1,$2,$3,$4,$5,$6,'pending',now()+interval '1 hour')",[offer,tenant,page,client,member,manager]);
 await manualAssignment(manager,member,null);
 expect((await db.query<any>('SELECT status FROM veo_client_offers WHERE id=$1',[offer])).rows[0].status).toBe('cancelled');
 expect((await db.query<any>('SELECT status FROM veo_intake_readiness WHERE user_id=$1',[member])).rows[0].status).toBe('busy');
});
it('preserves existing seller orders, payments and receipts when correcting client service assignment',async()=>{
 const close=await approve(await submit(await evidence()));
 const tables=['veo_orders','veo_payments','veo_closed_deals','veo_deal_reviews'];
 const before=[];for(const table of tables)before.push((await db.query('SELECT to_jsonb(t) row FROM '+table+' t ORDER BY id')).rows);
 await manualAssignment(owner,other,null);
 for(let n=0;n<tables.length;n++)expect((await db.query('SELECT to_jsonb(t) row FROM '+tables[n]+' t ORDER BY id')).rows).toEqual(before[n]);
 expect(await rpc('veo_deal_review_context',[member,client,member])).toMatchObject({seller_id:member});
 expect(close.seller_id).toBe(member);
});
async function healthyDisk(){await db.exec(`CREATE OR REPLACE FUNCTION veo_storage_status_before_resources() RETURNS jsonb LANGUAGE sql AS $$SELECT '{"status":"healthy","metrics_fresh":true,"maintenance_healthy":true,"optional_work_paused":false,"database_bytes":100000000}'::jsonb$$`);}
it('pauses optional work on a new one-minute load spike and keeps a cooldown after the spike clears',async()=>{
 await healthyDisk();
 let state=await rpc('veo_record_storage_metrics',[JSON.stringify(resourceSample({load_1m:5.16}))]);
 expect(state).toMatchObject({resource_pressure:true,resource_metrics_fresh:true,optional_work_paused:true});expect(state.resource_pressure_reasons).toContain('load_spike');
 expect(state.resources.load_5m).toBe(0.5);
 state=await rpc('veo_record_storage_metrics',[JSON.stringify(resourceSample())]);
 expect(state.optional_work_paused).toBe(true);expect(state.resource_pressure_reasons).toContain('recovery_cooldown');
 await db.exec("UPDATE app_private.veo_storage_state SET resource_paused_until=now()-interval '1 second'");
 state=await rpc('veo_record_storage_metrics',[JSON.stringify(resourceSample())]);
 expect(state).toMatchObject({resource_pressure:false,resource_metrics_fresh:true,optional_work_paused:false});
});
it('uses the exporter sample age instead of calling a freshly fetched stale sample healthy',async()=>{
 await healthyDisk();
 const state=await rpc('veo_record_storage_metrics',[JSON.stringify(resourceSample({resource_sample_epoch:Date.now()/1000-600}))]);
 expect(state).toMatchObject({resource_metrics_fresh:false,optional_work_paused:true});
 expect(Date.parse(state.resource_metrics_at)).toBeLessThan(Date.now()-500000);
});
it('rejects malformed spike and future-time samples atomically and accepts older monitor payloads during deployment',async()=>{
 await healthyDisk();
 const old:any=resourceSample();delete old.load_1m;delete old.resource_sample_epoch;
 expect(await rpc('veo_record_storage_metrics',[JSON.stringify(old)])).toMatchObject({resource_metrics_fresh:true,optional_work_paused:false});
 const before=(await db.query('SELECT * FROM app_private.veo_storage_state')).rows;
 for(const extra of [{load_1m:null},{load_1m:'5'},{load_1m:-1},{resource_sample_epoch:Date.now()/1000+3600}]){
  await expect(rpc('veo_record_storage_metrics',[JSON.stringify(resourceSample(extra))])).rejects.toThrow(/Invalid|future/);
  expect((await db.query('SELECT * FROM app_private.veo_storage_state')).rows).toEqual(before);
 }
});
it('defers saved tag repairs before writes and coordinates the auto-tag and event-drain run leases',async()=>{
 const before=(await db.query('SELECT id,pipeline_stage FROM contacts ORDER BY id')).rows;
 await db.exec(`CREATE OR REPLACE FUNCTION veo_storage_status() RETURNS jsonb LANGUAGE sql AS $$SELECT '{"optional_work_paused":true}'::jsonb$$`);
 await expect(rpc('veo_repair_autotag_history',[page,250])).rejects.toMatchObject({code:'55P03'});
 await db.exec(`CREATE OR REPLACE FUNCTION veo_storage_status() RETURNS jsonb LANGUAGE sql AS $$SELECT '{"optional_work_paused":false}'::jsonb$$;CREATE OR REPLACE FUNCTION veo_require_background_capacity() RETURNS void LANGUAGE plpgsql AS $$BEGIN RAISE EXCEPTION 'busy' USING ERRCODE='55P03';END$$;`);
 await expect(rpc('veo_repair_autotag_history',[page,250])).rejects.toMatchObject({code:'55P03'});
 expect((await db.query('SELECT id,pipeline_stage FROM contacts ORDER BY id')).rows).toEqual(before);
 for(const job of ['messaging-auto-tag','event-drain']){
  const first=id(seq++),second=id(seq++);
  expect(await rpc('veo_claim_background_job',[job,first])).toBe(true);expect(await rpc('veo_claim_background_job',[job,second])).toBe(false);
  expect(await rpc('veo_release_background_job',[job,second])).toBe(false);expect(await rpc('veo_release_background_job',[job,first])).toBe(true);
 }
});
it('rejects stale suspension and warning changes with a nonretryable conflict and no partial writes',async()=>{
 const suspension=await discipline(manager,'suspend',{user_id:member,request_id:id(seq++),duration_minutes:null,reason:'Review conduct'});
 const snapshot=async()=>({
  suspensions:(await db.query('SELECT * FROM veo_member_suspensions ORDER BY id')).rows,
  warnings:(await db.query('SELECT * FROM veo_staff_warning_records ORDER BY id')).rows,
  audit:(await db.query('SELECT * FROM veo_audit ORDER BY id')).rows
 });
 const before=await snapshot();
 for(const [action,data] of [
  ['suspend',{request_id:id(seq++),duration_minutes:null,reason:'Already under review'}],
  ['issue',{request_id:id(seq++),reason:'Another warning during suspension'}],
  ['lift',{suspension_id:id(seq++),reason:'Stale suspension selection'}]
 ] as const){
  await expect(discipline(manager,action,{user_id:member,...data})).rejects.toMatchObject({code:'PT409'});
  expect(await snapshot()).toEqual(before);
 }
 await discipline(manager,'lift',{user_id:member,suspension_id:suspension.suspension.id,reason:'Review completed'});
 const lifted=await snapshot();
 await expect(discipline(manager,'remove',{user_id:member,source_key:'manual:missing',reason:'Stale warning selection'})).rejects.toMatchObject({code:'PT409'});
 expect(await snapshot()).toEqual(lifted);
});
it('rejects a stale Telegram relink without consuming proof or replacing the current identity',async()=>{
 await db.query("INSERT INTO veo_telegram_groups(tenant_id,chat_id,name) VALUES($1,-123,'Test group')",[tenant]);
 await db.query('INSERT INTO veo_worker_mappings(user_id,telegram_user_id) VALUES($1,42)',[member]);
 await rpc('veo_issue_telegram_pairing',[tenant,'a'.repeat(64),84,-123,'new_name']);
 await expect(rpc('veo_relink_telegram_pairing',[member,'a'.repeat(64),41])).rejects.toMatchObject({code:'PT409'});
 expect((await db.query<any>('SELECT telegram_user_id FROM veo_worker_mappings WHERE user_id=$1',[member])).rows[0].telegram_user_id).toBe(42);
 expect((await db.query<any>('SELECT consumed_at FROM veo_telegram_pairing_codes WHERE code_hash=$1',['a'.repeat(64)])).rows[0].consumed_at).toBeNull();
 expect((await db.query("SELECT id FROM veo_audit WHERE action='telegram_self_relink'")).rows).toHaveLength(0);
});
it('keeps service-only business conflicts out of PostgREST serialization retry handling',async()=>{
 const risky=await db.query("SELECT proname FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.prokind='f' AND p.prosrc ~ '40001|40P01'");
 expect(risky.rows).toEqual([]);
 for(const fn of ['veo_suspend_member(uuid,uuid,text,integer,text,uuid)','veo_discipline_action(uuid,text,jsonb)','veo_relink_telegram_pairing(uuid,text,bigint)']){
  expect((await db.query<any>("SELECT has_function_privilege('anon',$1,'EXECUTE') anon,has_function_privilege('authenticated',$1,'EXECUTE') authenticated,has_function_privilege('service_role',$1,'EXECUTE') service",[fn])).rows[0]).toEqual({anon:false,authenticated:false,service:true});
 }
});
it('coordinates scheduled chatbots and refuses a review scan before work when resources are unavailable',async()=>{
 const first=id(seq++),second=id(seq++);
 expect(await rpc('veo_claim_background_job',['chatbot',first])).toBe(true);expect(await rpc('veo_claim_background_job',['chatbot',second])).toBe(false);
 expect(await rpc('veo_release_background_job',['chatbot',second])).toBe(false);expect(await rpc('veo_release_background_job',['chatbot',first])).toBe(true);
 const before=(await db.query('SELECT * FROM chatbot_continuation_reviews')).rows;
 await expect(rpc('claim_chatbot_continuation_reviews',[2,new Date().toISOString()])).rejects.toThrow('deferred');
 expect((await db.query('SELECT * FROM chatbot_continuation_reviews')).rows).toEqual(before);
 await db.exec("CREATE OR REPLACE FUNCTION veo_storage_status() RETURNS jsonb LANGUAGE sql AS $$SELECT '{\"optional_work_paused\":false}'::jsonb$$");
 expect((await db.query<any>('SELECT count(*)::int n FROM claim_chatbot_continuation_reviews()')).rows[0].n).toBe(0);
 expect((await db.query<any>("SELECT has_function_privilege('authenticated','claim_chatbot_continuation_reviews(integer,timestamptz)','EXECUTE') exposed")).rows[0].exposed).toBe(false);
});
it('lets every active workspace role seed only assigned Page identities without historical activity or jobs',async()=>{
 const jobs=(await db.query('SELECT contact_id FROM veo_source_jobs ORDER BY contact_id')).rows;
 const stages=(await db.query('SELECT contact_id FROM ad_lead_stage_events ORDER BY contact_id')).rows;
 for(const actor of [member,manager,leader,owner]){
  const psid=String(seq++),batch=JSON.stringify([{psid,name:'Synced name'}]);
  expect(await rpc('veo_seed_contact_identities',[actor,page,batch])).toMatchObject({received:1,inserted:1});
  expect(await rpc('veo_seed_contact_identities',[actor,page,batch])).toMatchObject({inserted:0});
  expect((await db.query<any>('SELECT name,first_interaction_at,last_inbound_at FROM contacts WHERE page_id=$1 AND psid=$2',[page,psid])).rows[0]).toEqual({name:'Synced name',first_interaction_at:null,last_inbound_at:null});
 }
 expect((await db.query('SELECT contact_id FROM veo_source_jobs ORDER BY contact_id')).rows).toEqual(jobs);
 expect((await db.query('SELECT contact_id FROM ad_lead_stage_events ORDER BY contact_id')).rows).toEqual(stages);
 for(const signature of ['veo_seed_contact_identities(uuid,uuid,jsonb)','veo_seed_contact_identities_before_names(uuid,uuid,jsonb)'])expect((await db.query<any>("SELECT has_function_privilege('anon',$1,'EXECUTE') OR has_function_privilege('authenticated',$1,'EXECUTE') exposed",[signature])).rows[0].exposed).toBe(false);
});
it('blocks sync after Page revocation, deactivation, cross-tenant selection or suspension, including the base function',async()=>{
 const batch=JSON.stringify([{psid:'987654321',name:'Not permitted'}]);
 await db.query('DELETE FROM user_pages WHERE user_id=$1 AND page_id=$2',[member,page]);
 await expect(rpc('veo_seed_contact_identities',[member,page,batch])).rejects.toThrow('Page access');
 await db.query('INSERT INTO user_pages(user_id,page_id) VALUES($1,$2)',[member,page]);
 await db.query('UPDATE users SET is_active=false WHERE id=$1',[member]);
 await expect(rpc('veo_seed_contact_identities',[member,page,batch])).rejects.toThrow('Page access');
 await db.query('UPDATE users SET is_active=true WHERE id=$1',[member]);
 const foreign=id(seq++);await db.query("INSERT INTO pages(id,fb_page_id,name,access_token) VALUES($1,'333','Other tenant','private')",[foreign]);
 await db.query('INSERT INTO user_pages(user_id,page_id) VALUES($1,$2)',[member,foreign]);
 await expect(rpc('veo_seed_contact_identities',[member,foreign,batch])).rejects.toThrow('Page access');
 const suspended=await discipline(manager,'suspend',{user_id:member,request_id:id(seq++),duration_minutes:null,reason:'Sync suspension test'});
 for(const fn of ['veo_seed_contact_identities','veo_seed_contact_identities_before_names'])await expect(rpc(fn,[member,page,batch])).rejects.toThrow('Page access');
 expect((await db.query("SELECT id FROM contacts WHERE psid='987654321'")).rows).toHaveLength(0);
 await discipline(leader,'lift',{user_id:member,suspension_id:suspended.suspension.id,reason:'Restore after sync test'});
 expect(await rpc('veo_seed_contact_identities',[member,page,batch])).toMatchObject({inserted:1});
});
it('allows scoped warning removal and retains its audit without warnings on supervisors',async()=>{
 const request_id=id(seq++),warning=await discipline(manager,'issue',{user_id:member,request_id,reason:'Repeated missed handover'});
 expect((await rpc('veo_workflow_warnings',[manager,member])).workers[0].warning_count).toBe(1);
 expect((await discipline(manager,'issue',{user_id:member,request_id,reason:'Repeated missed handover'})).duplicate).toBe(true);
 await discipline(leader,'remove',{user_id:member,source_key:'manual:'+request_id,reason:'Evidence corrected by the member'});
 const read=await rpc('veo_workflow_warnings',[owner,null]);
 expect(read.workers.find((p:any)=>p.id===member).warning_count).toBe(0);
 for(const supervisor of [manager,leader,owner]) expect(read.workers.find((p:any)=>p.id===supervisor).warnings).toEqual([]);
 expect((await db.query<any>('SELECT removed_by FROM veo_staff_warning_records WHERE id=$1',[warning.warning_id])).rows[0].removed_by).toBe(leader);
 expect((await db.query("SELECT * FROM veo_audit WHERE action='member_warning_removed'")).rows).toHaveLength(1);
 await expect(discipline(other,'issue',{user_id:member,request_id:id(seq++),reason:'Other branch warning'})).rejects.toThrow('branch');
 await expect(discipline(manager,'issue',{user_id:manager,request_id:id(seq++),reason:'Warn myself'})).rejects.toThrow('exempt');
});
it('automatically suspends at the chosen warning limit and blocks current access without changing salary or Page grants',async()=>{
 const day=(await db.query<any>('SELECT veo_today()::text d')).rows[0].d;
 const salary=await rpc('veo_salary',[member,day]);const grants=(await db.query('SELECT * FROM user_pages WHERE user_id=$1',[member])).rows;
 await discipline(manager,'policy',{warning_limit:2,auto_suspend:true,suspension_minutes:null});
 await discipline(manager,'issue',{user_id:member,request_id:id(seq++),reason:'First missed obligation'});
 expect(await rpc('veo_member_suspension',[member])).toBeNull();
 const result=await discipline(manager,'issue',{user_id:member,request_id:id(seq++),reason:'Second missed obligation'});
 expect(result.suspension.source).toBe('warnings');expect(result.suspension.ends_at).toBeNull();
 expect(await rpc('veo_scope',[member])).toBeNull();expect((await rpc('veo_access_context',[member])).suspension.id).toBe(result.suspension.id);
 expect(await rpc('veo_authorize_resources',[member,'[]'])).toBe(false);
 await expect(rpc('veo_action',[member,'contact',JSON.stringify({contact_id:client})])).rejects.toThrow('suspended');
 await expect(rpc('veo_deal_review_context',[member,client,member])).rejects.toThrow('suspended');
 await expect(rpc('veo_intake_action',[member,'ready',JSON.stringify({request_id:id(seq++)})])).rejects.toThrow('suspended');
 expect((await db.query('SELECT * FROM user_pages WHERE user_id=$1',[member])).rows).toEqual(grants);
 expect((await db.query<any>('SELECT active FROM veo_accounts WHERE user_id=$1',[member])).rows[0].active).toBe(true);
 const after=await rpc('veo_salary',[member,day]);for(const key of ['rate','totals','closed','done'])expect(after[key]).toEqual(salary[key]);
 await discipline(leader,'lift',{user_id:member,suspension_id:result.suspension.id,reason:'Member completed supervisor review'});
 expect((await rpc('veo_scope',[member])).user_id).toBe(member);
 await rpc('veo_refresh_discipline',[manager,member]);expect(await rpc('veo_member_suspension',[member])).toBeNull();
 expect((await rpc('veo_workflow_warnings',[manager,member])).workers[0].warning_count).toBe(0);
 await discipline(manager,'issue',{user_id:member,request_id:id(seq++),reason:'New warning after return'});
 expect(await rpc('veo_member_suspension',[member])).toBeNull();
});
it('supports timed and manual suspension with scoped early lifting, expiry and idempotent retries',async()=>{
 const request_id=id(seq++),payload={user_id:member,request_id,duration_minutes:60,reason:'Temporary conduct review'};
 const result=await discipline(manager,'suspend',payload);
 expect(result.suspension.duration_minutes).toBe(60);expect(Date.parse(result.suspension.ends_at)-Date.now()).toBeGreaterThan(3500000);
 expect((await discipline(manager,'suspend',payload)).suspension.duplicate).toBe(true);
 await expect(discipline(manager,'suspend',{...payload,duration_minutes:120})).rejects.toThrow('already used');
 await expect(discipline(other,'lift',{user_id:member,suspension_id:result.suspension.id,reason:'Outside branch'})).rejects.toThrow('branch');
 await discipline(leader,'lift',{user_id:member,suspension_id:result.suspension.id,reason:'Review completed early'});
 expect(await rpc('veo_member_suspension',[member])).toBeNull();
 const next=await discipline(leader,'suspend',{...payload,request_id:id(seq++),duration_minutes:5});
 await db.query("UPDATE veo_member_suspensions SET starts_at=now()-interval '2 hours',ends_at=now()-interval '1 hour' WHERE id=$1",[next.suspension.id]);
 expect(await rpc('veo_member_suspension',[member])).toBeNull();expect((await rpc('veo_scope',[member])).user_id).toBe(member);
 expect((await discipline(manager,'suspend',{...payload,request_id:id(seq++),duration_minutes:null})).suspension.ends_at).toBeNull();
 for(const target of [manager,leader,owner])await expect(discipline(owner,'suspend',{...payload,user_id:target,request_id:id(seq++)})).rejects.toThrow('exempt');
});
it('lets a Manager set an explicit rule for their branch and denies members forged policy or lifting powers',async()=>{
 await discipline(leader,'policy',{warning_limit:1,auto_suspend:true,suspension_minutes:30});
 await discipline(manager,'policy',{warning_limit:3,auto_suspend:false,suspension_minutes:null});
 expect(await rpc('veo_member_discipline_policy',[member])).toMatchObject({supervisor_id:manager,warning_limit:3,auto_suspend:false});
 await discipline(manager,'issue',{user_id:member,request_id:id(seq++),reason:'Needs manager follow-up'});
 expect(await rpc('veo_member_suspension',[member])).toBeNull();
 await expect(discipline(member,'policy',{warning_limit:1,auto_suspend:true,suspension_minutes:1})).rejects.toThrow('access required');
 await expect(discipline(manager,'policy',{warning_limit:0,auto_suspend:true,suspension_minutes:null})).rejects.toThrow('warning limit');
 for(const fn of ['veo_discipline_action(uuid,text,jsonb)','veo_member_suspension(uuid)','veo_access_context(uuid)','veo_refresh_all_discipline()'])
 expect((await db.query<any>("SELECT has_function_privilege('anon',$1,'EXECUTE') OR has_function_privilege('authenticated',$1,'EXECUTE') exposed",[fn])).rows[0].exposed).toBe(false);
});
it('removes a computed warning durably and does not recreate it on scheduled refresh',async()=>{
 await db.query("UPDATE veo_tenants SET launch_at=now()-interval '10 days' WHERE id=$1",[tenant]);
 const at=(await db.query<any>("SELECT (now()-interval '3 days')::text at")).rows[0].at;
 const closed=await approve(await submit(await evidence('closed',{occurred_at:at})));
 const key='overdue:'+closed.order_id;
 expect((await rpc('veo_workflow_warnings',[manager,member])).workers[0].warnings.some((w:any)=>w.key===key)).toBe(true);
 await discipline(manager,'remove',{user_id:member,source_key:key,reason:'Excused after reviewing the situation'});
 await rpc('veo_refresh_discipline',[manager,member]);
 expect((await rpc('veo_workflow_warnings',[manager,member])).workers[0].warnings.some((w:any)=>w.key===key)).toBe(false);
 expect((await db.query<any>('SELECT removed_at FROM veo_staff_warning_records WHERE source_key=$1',[key])).rows[0].removed_at).toBeTruthy();
});
it('suspends members from newly observed workflow warnings on the scheduled refresh without duplicate strikes',async()=>{
 await db.query("UPDATE veo_tenants SET launch_at=now()-interval '10 days' WHERE id=$1",[tenant]);
 await discipline(manager,'policy',{warning_limit:1,auto_suspend:true,suspension_minutes:60});
 const at=(await db.query<any>("SELECT (now()-interval '3 days')::text at")).rows[0].at;
 await approve(await submit(await evidence('closed',{occurred_at:at})));
 expect(await rpc('veo_member_suspension',[member])).toBeNull();
 const refreshed=await rpc('veo_refresh_all_discipline',[]);expect(refreshed.tenants[0].suspended).toBe(1);
 expect((await rpc('veo_member_suspension',[member])).source).toBe('warnings');
 const count=(await db.query<any>('SELECT count(*)::int n FROM veo_staff_warning_records WHERE user_id=$1',[member])).rows[0].n;
 await rpc('veo_refresh_all_discipline',[]);
 expect((await db.query<any>('SELECT count(*)::int n FROM veo_staff_warning_records WHERE user_id=$1',[member])).rows[0].n).toBe(count);
 await expect(discipline(manager,'issue',{user_id:member,request_id:id(seq++),reason:'Another warning during suspension'})).rejects.toThrow('Lift the current suspension');
});
it('pays every manager 40 percent below quota consistently across salary, receipts, finance and calendar',async()=>{
 await db.query("UPDATE veo_tenants SET launch_at=now()-interval '30 days' WHERE id=$1",[tenant]);
 await db.query("UPDATE veo_accounts SET enrolled_at=now()-interval '30 days'");
 await db.query("UPDATE contacts SET pipeline_stage='qualified' WHERE id IN($1,$2)",[client,clientB]);
 const today=(await db.query<any>('SELECT veo_today()::text d')).rows[0].d;
 for(const [seller,contact] of [[manager,client],[member,clientB]]){
  const order=id(seq++);
  await db.query(`INSERT INTO veo_orders(id,request_id,tenant_id,team_id,page_id,contact_id,seller_id,description,total_minor,currency,created_by)
   SELECT $1,$2,$3,id,$4,$5,$6,'Carried deposit',203,'PHP',$6 FROM veo_teams WHERE manager_id=$7`,[order,id(seq++),tenant,page,contact,seller,manager]);
  await db.query(`INSERT INTO veo_payments(request_id,order_id,kind,amount_minor,reference,occurred_at,verified_by)
   VALUES($1::uuid,$2,'deposit',100,'DEPOSIT-'||$1::uuid::text,now()-interval '1 day',$4),($3::uuid,$2,'balance',103,'BALANCE-'||$3::uuid::text,now()-interval '1 minute',$4)`,[id(seq++),order,id(seq++),seller]);
  const salary=await rpc('veo_salary',[seller,today]);
  expect(salary).toMatchObject({closed:0,done:1,rate:seller===manager?40:35,manager_immunity:seller===manager});
  const expected=seller===manager?81:71;
  expect(Number(salary.totals[0].commission_minor)).toBe(expected);
  for(const name of ['veo_finance_days','veo_salary_report']){
   const day=(await rpc(name,[owner,today,today,page,seller])).days[0];
   expect(day).toMatchObject({rate:seller===manager?40:35,manager_immunity:seller===manager});
   expect(Number(day.totals[0].commission_minor)).toBe(expected);
  }
  expect(Number((await rpc('veo_receipt_commission',[owner,seller,today])).totals[0].commission_minor)).toBe(expected);
  expect(Number((await db.query<any>('SELECT commission_minor FROM veo_calendar_order_values WHERE id=$1',[order])).rows[0].commission_minor)).toBe(expected);
  if(seller===manager){
   await db.query("INSERT INTO veo_deal_incentives(order_id,percent,reason,actor_id) VALUES($1,5,'Extra service',$2)",[order,manager]);
   expect(Number((await rpc('veo_salary',[seller,today])).totals[0].commission_minor)).toBe(91);
   expect(Number((await rpc('veo_salary_report',[owner,today,today,page,seller])).days[0].totals[0].commission_minor)).toBe(91);
   expect(Number((await db.query<any>('SELECT commission_minor FROM veo_calendar_order_values WHERE id=$1',[order])).rows[0].commission_minor)).toBe(91);
   await db.query(`INSERT INTO veo_payments(request_id,order_id,kind,amount_minor,reference,occurred_at,verified_by) VALUES($1::uuid,$2,'refund',10,'REFUND-'||$1::uuid::text,now()-interval '1 second',$3)`,[id(seq++),order,seller]);
   expect(Number((await rpc('veo_salary',[seller,today])).totals[0].commission_minor)).toBe(86);
   expect(Number((await rpc('veo_salary_report',[owner,today,today,page,seller])).days[0].totals[0].commission_minor)).toBe(86);
   expect(Number((await db.query<any>('SELECT commission_minor FROM veo_calendar_order_values WHERE id=$1',[order])).rows[0].commission_minor)).toBe(86);
  }
 }
 for(const seller of [manager,other]) expect(await rpc('veo_salary',[seller,today])).toMatchObject({rate:40,manager_immunity:true});
 expect((await rpc('veo_salary',[other,today])).totals).toEqual([]);
});

it('keeps managers active after verified departure through both Telegram membership paths and permits explicit removal',async()=>{
 await rpc('veo_sync_telegram_groups',[owner,JSON.stringify([{chat_id:-123,name:'Sales',pages:[{id:page,matched:true}],topics:{},identities:[]}])]);
 const team=(await db.query<any>('SELECT id FROM veo_teams WHERE manager_id=$1',[manager])).rows[0].id;
 await rpc('veo_telegram_group_action',[manager,'group',JSON.stringify({team_id:team,chat_id:-123,page_ids:[page]})]);
 for(const [seller,tg] of [[manager,55],[member,56]]) await rpc('veo_telegram_group_action',[manager,'membership',JSON.stringify({user_id:seller,chat_id:-123,telegram_user_id:tg})]);
 const observed=(await db.query<any>("SELECT (now()+interval '1 second')::text t")).rows[0].t;
 const result=await rpc('veo_apply_telegram_observations',[tenant,JSON.stringify({tenant_id:tenant,workers:[{user_id:manager,telegram_user_id:55},{user_id:member,telegram_user_id:56}].map(p=>({...p,chat_id:-123,observed_at:observed,membership:'left',membership_confirmed:true,is_bot:false}))})]);
 expect(result.departures).toBe(1);
 expect((await db.query<any>('SELECT active FROM veo_accounts WHERE user_id=$1',[manager])).rows[0].active).toBe(true);
 expect((await db.query<any>('SELECT active FROM veo_accounts WHERE user_id=$1',[member])).rows[0].active).toBe(false);
 expect((await db.query<any>('SELECT payload FROM veo_telegram_group_states WHERE user_id=$1',[manager])).rows[0].payload.membership).toBe('left');
 await db.query('DELETE FROM veo_telegram_group_states WHERE user_id=$1',[manager]);
 await db.query('DELETE FROM veo_telegram_memberships WHERE user_id=$1',[manager]);
 await db.query('UPDATE veo_teams SET telegram_groups_managed=false,telegram_chat_id=-123 WHERE id=$1',[team]);
 await db.query('DELETE FROM veo_telegram_staff_state WHERE user_id=$1',[manager]);
 await db.query('INSERT INTO veo_staff_telegram_groups(user_id,telegram_chat_id,verified_at) VALUES($1,-123,now()) ON CONFLICT(user_id) DO UPDATE SET telegram_chat_id=-123,verified_at=now()',[manager]);
 const legacy=await rpc('veo_apply_telegram_observations',[tenant,JSON.stringify({tenant_id:tenant,workers:[{user_id:manager,telegram_user_id:55,chat_id:-123,observed_at:observed,membership:'left',membership_confirmed:true,is_bot:false}]})]);
 expect(legacy.departures).toBe(0);
 expect((await db.query<any>('SELECT active FROM veo_accounts WHERE user_id=$1',[manager])).rows[0].active).toBe(true);
 expect((await rpc('veo_offboard',[owner,manager,'Owner requested removal','supervisor'])).active).toBe(false);
});

it('exempts managers from attendance warnings and quota carryover without exempting members',async()=>{
 await db.query('UPDATE veo_teams SET telegram_chat_id=-123 WHERE manager_id=$1',[manager]);
 await db.query("UPDATE veo_tenants SET launch_at=now()-interval '30 days' WHERE id=$1",[tenant]);
 await db.query("UPDATE veo_accounts SET enrolled_at=now()-interval '30 days'");
 for(const [seller,tg] of [[manager,55],[member,56]]){
  await db.query('INSERT INTO veo_worker_mappings(user_id,telegram_user_id) VALUES($1,$2)',[seller,tg]);
  await db.query(`INSERT INTO veo_telegram_staff_state(user_id,tenant_id,telegram_chat_id,telegram_user_id,membership,observed_at,availability)
   VALUES($1,$2,-123,$3,'member',now(),jsonb_build_object('work_date',(veo_today()+1)::text,'poll_id','tomorrow','created_at',now()-interval '3 hours','has_vote',false))`,[seller,tenant,tg]);
  await db.query(`INSERT INTO veo_quota_policies(user_id,effective_from) VALUES($1,veo_today()-10) ON CONFLICT(user_id) DO UPDATE SET effective_from=veo_today()-10`,[seller]);
  await db.query("INSERT INTO veo_operating_quotas(user_id,work_date,capacity,quota,basis) VALUES($1,veo_today()-1,3,3,'{}')",[seller]);
  const supply=await rpc('veo_supply_target',[seller,(await db.query<any>('SELECT veo_today()::text d')).rows[0].d,3]);
  expect(supply.carry_remaining).toBe(seller===manager?0:3);
 }
 const workers=(await rpc('veo_workflow_warnings',[owner,null])).workers;
 expect(workers.find((w:any)=>w.id===manager).warnings.some((w:any)=>w.kind==='availability_unanswered')).toBe(false);
 expect(workers.find((w:any)=>w.id===member).warnings.some((w:any)=>w.kind==='availability_unanswered')).toBe(true);
});
it('runs performance and calendar finance reports without quota writes in a read-only transaction',async()=>{
 await db.exec('SET TRANSACTION READ ONLY');
 const day=(await db.query<any>('SELECT veo_today()::text d')).rows[0].d;
 expect((await rpc('veo_operations',[owner,day,day,null,null,'all','',0])).finance.days.length).toBeGreaterThan(0);
 expect((await rpc('veo_calendar_finance',[owner,day,day,null])).days.length).toBeGreaterThan(0);
});
it('fences duplicate quota runs and refreshes workers independently with fair, expiring leases',async()=>{
 expect(await rpc('veo_claim_background_job',['quotas',id(901)])).toBe(true);
 expect((await db.query<any>("SELECT leased_until>clock_timestamp()+interval '120 seconds' covers_http_limit FROM veo_background_job_leases WHERE job='quotas'")).rows[0].covers_http_limit).toBe(true);
 expect(await rpc('veo_claim_background_job',['quotas',id(902)])).toBe(false);
 await rpc('veo_release_background_job',['quotas',id(901)]);
 await expect(rpc('veo_claim_quota_refresh',[5])).rejects.toThrow('Invalid');
 const first=await rpc('veo_claim_quota_refresh',[2]),second=await rpc('veo_claim_quota_refresh',[2]);
 expect(first).toHaveLength(2);expect(second).toHaveLength(1);expect(new Set([...first,...second].map((j:any)=>j.user_id)).size).toBe(3);
 await expect(rpc('veo_refresh_worker_quota',[first[0].user_id,id(903)])).rejects.toThrow('lease lost');
 const result=await rpc('veo_refresh_worker_quota',[first[0].user_id,first[0].lease_token]);expect(result.ok).toBe(true);
 await expect(rpc('veo_refresh_worker_quota',[first[0].user_id,first[0].lease_token])).rejects.toThrow('lease lost');
 await db.query("UPDATE veo_quota_refresh_state SET lease_until=clock_timestamp()-interval '1 second' WHERE user_id=$1",[first[1].user_id]);
 const retry=(await rpc('veo_claim_quota_refresh',[1]))[0];expect(retry.user_id).toBe(first[1].user_id);expect(retry.lease_token).not.toBe(first[1].lease_token);
 await db.query('UPDATE users SET is_active=false WHERE id=$1',[retry.user_id]);expect(await rpc('veo_refresh_worker_quota',[retry.user_id,retry.lease_token])).toMatchObject({ok:true,skipped:true});
 await db.query("UPDATE veo_quota_refresh_state SET last_work_date=veo_today()-1,next_attempt_at=clock_timestamp()+interval '1 hour' WHERE user_id=$1",[first[0].user_id]);
 expect((await rpc('veo_claim_quota_refresh',[1]))[0].user_id).toBe(first[0].user_id);
 for(const signature of ['veo_claim_quota_refresh(integer)','veo_refresh_worker_quota(uuid,uuid)','veo_connection_safety()'])expect((await db.query<any>("SELECT has_function_privilege('authenticated',$1,'EXECUTE') exposed",[signature])).rows[0].exposed).toBe(false);
});
it('processes a bounded reconciliation batch without recalculating current-day quotas',async()=>{
 await db.query("UPDATE veo_tenants SET launch_at=now()-interval '30 days' WHERE id=$1",[tenant]);
 await db.query("UPDATE veo_accounts SET enrolled_at=now()-interval '30 days'");
 await db.query('INSERT INTO veo_salary_reconciliation(user_id,work_date) SELECT $1,veo_today()-n FROM generate_series(1,12) n ON CONFLICT DO NOTHING',[member]);
 await db.query("INSERT INTO veo_salary_reconciliation(user_id,work_date) SELECT user_id,veo_today()-1 FROM veo_accounts WHERE active AND role IN('member','manager') ON CONFLICT DO NOTHING");
 const count=async()=>Number((await db.query<any>('SELECT count(*) n FROM veo_salary_reconciliation')).rows[0].n);
 const before=await count();expect(before).toBeGreaterThan(10);await rpc('veo_maintenance',[]);expect(await count()).toBe(before-10);
 await rpc('veo_maintenance',[]);expect(await count()).toBe(0);
});
it('rolls back a slow worker update and backs it off so other quota updates can still commit',async()=>{
 const jobs=await rpc('veo_claim_quota_refresh',[4]),job=jobs.find((j:any)=>j.user_id===member),otherJob=jobs.find((j:any)=>j.user_id!==member);
 const before=(await db.query<any>('SELECT target FROM veo_daily_targets WHERE user_id=$1 AND work_date=veo_today()',[member])).rows[0].target;
 await db.exec(`ALTER FUNCTION veo_target(uuid,date) RENAME TO veo_target_timeout_fixture;
 CREATE FUNCTION veo_target(p_user uuid,p_day date) RETURNS integer LANGUAGE plpgsql AS $$BEGIN
 IF p_user='${member}'::uuid THEN UPDATE veo_daily_targets SET target=target+99 WHERE user_id=p_user AND work_date=p_day;RAISE EXCEPTION 'Simulated deadline' USING ERRCODE='57014';END IF;
 RETURN veo_target_timeout_fixture(p_user,p_day);END $$;`);
 expect(await rpc('veo_refresh_worker_quota',[job.user_id,job.lease_token])).toMatchObject({ok:false,overloaded:true});
 expect((await db.query<any>('SELECT target FROM veo_daily_targets WHERE user_id=$1 AND work_date=veo_today()',[member])).rows[0].target).toBe(before);
 expect((await db.query<any>("SELECT last_error_code,next_attempt_at>clock_timestamp()+interval '9 minutes' backed_off FROM veo_quota_refresh_state WHERE user_id=$1",[member])).rows[0]).toEqual({last_error_code:'57014',backed_off:true});
 expect((await rpc('veo_refresh_worker_quota',[otherJob.user_id,otherJob.lease_token])).ok).toBe(true);
});
it('serves salary from recorded quotas in a read-only transaction without running planning writes',async()=>{
 await db.exec('SET TRANSACTION READ ONLY');
 const day=(await db.query<any>('SELECT veo_today()::text AS work_date')).rows[0].work_date;
 const report=await rpc('veo_salary_report',[owner,day,day,null,null]);expect(report.days.length).toBeGreaterThan(0);
 expect(report.days.every((d:any)=>d.work_date===day)).toBe(true);
});
it('preserves salary math, employee and Page scope using the same verified ledger and rejects missing current quota snapshots',async()=>{
 const closed=await approve(await submit(await evidence()));await approve(await submit(await evidence('done',{order_id:closed.order_id,closed_deal_id:closed.closed_deal_id})));
 const day=(await db.query<any>('SELECT veo_today()::text AS work_date')).rows[0].work_date;
 const expected=await rpc('veo_finance_days',[owner,day,day,page,member]);
 const snapshot=async()=> (await db.query<any>("SELECT md5(jsonb_agg(to_jsonb(t) ORDER BY user_id,work_date)::text) hash FROM veo_daily_targets t")).rows[0].hash;
 const before=await snapshot();expect(await rpc('veo_salary_report',[owner,day,day,page,member])).toEqual(expected);expect(await snapshot()).toBe(before);
 await expect(rpc('veo_salary_report',[other,day,day,page,member])).rejects.toThrow('Forbidden');
 await db.query('DELETE FROM veo_daily_targets WHERE user_id=$1 AND work_date=$2',[member,day]);await expect(rpc('veo_salary_report',[owner,day,day,page,member])).rejects.toThrow('snapshots are still being prepared');
 expect((await db.query<any>("SELECT has_function_privilege('authenticated','veo_salary_report(uuid,date,date,uuid,uuid)','EXECUTE') exposed")).rows[0].exposed).toBe(false);
});
it('clears old overdue projects only after approved Done Deal evidence and preserves pending reviews and financial history',async()=>{
 await db.query("UPDATE veo_tenants SET launch_at=now()-interval '10 days' WHERE id=$1",[tenant]);
 const at=(await db.query<any>("SELECT (now()-interval '3 days')::text at")).rows[0].at;
 const closed=await approve(await submit(await evidence('closed',{occurred_at:at})));
 const fact=async()=> (await db.query<any>('SELECT overdue,overdue_hours,verified_done_deal FROM veo_work_facts WHERE id=$1',[closed.order_id])).rows[0];
 expect(await fact()).toMatchObject({overdue:true,verified_done_deal:false});
 const pending=await submit(await evidence('done',{order_id:closed.order_id,closed_deal_id:closed.closed_deal_id}));
 expect(await fact()).toMatchObject({overdue:true,verified_done_deal:false});
 const done=await approve(pending);expect(done.delivery_status).toBe('waiting_for_telegram_setup');
 expect(await fact()).toMatchObject({overdue:false,verified_done_deal:true});expect(Number((await fact()).overdue_hours)).toBe(0);
 const warnings=await rpc('veo_workflow_warnings',[owner,member]);
 expect(warnings.workers.flatMap((w:any)=>w.warnings).some((w:any)=>w.kind==='overdue_without_reason'&&w.order_id===closed.order_id)).toBe(false);
 expect((await db.query('SELECT * FROM veo_payments WHERE order_id=$1',[closed.order_id])).rows).toHaveLength(2);
 // Payment alone is not proof of completed production, even with a Close receipt.
 await db.query("UPDATE veo_deal_reviews SET status='rejected' WHERE id=$1",[done.id]);
 expect(await fact()).toMatchObject({overdue:true,verified_done_deal:false});
 const submission=id(seq++);await db.query("INSERT INTO veo_submissions(id,order_id,submitted_by,object_path,expires_at,receipt_kind,status) VALUES($1,$2,$3,'legacy',now()+interval '1 day','closed','delivered')",[submission,closed.order_id,member]);
 expect(await fact()).toMatchObject({overdue:true,verified_done_deal:false});
 await db.query("UPDATE veo_submissions SET receipt_kind='done' WHERE id=$1",[submission]);
 expect(await fact()).toMatchObject({overdue:false,verified_done_deal:true});
});
it('keeps login credentials service-only, normalizes stored emails, rate limits and rejects inactive or ambiguous identities',async()=>{
 const email=member+'@example.com';
 await db.query('UPDATE users SET email=$2 WHERE id=$1',[member,' '+email.toUpperCase()+' ']);
 const context=await rpc('veo_login_context',[email]);expect(context).toMatchObject({id:member,password_hash:stored});
 expect(Object.keys(context).sort()).toEqual(['email','id','image','name','password_hash']);
 const key="encode(sha256(convert_to($1,'UTF8')),'hex')";
 await db.query(`UPDATE veo_login_limits SET attempts=10 WHERE key=${key}`,[email]);expect(await rpc('veo_login_context',[email])).toEqual({limited:true});
 expect((await db.query<any>(`SELECT attempts FROM veo_login_limits WHERE key=${key}`,[email])).rows[0].attempts).toBe(11);
 await db.query('DELETE FROM veo_login_limits');
 await db.query('UPDATE users SET is_active=false WHERE id=$1',[member]);expect(await rpc('veo_login_context',[email])).toBeNull();
 await db.query('UPDATE users SET is_active=true WHERE id=$1',[member]);await db.query('UPDATE veo_accounts SET active=false WHERE user_id=$1',[member]);expect(await rpc('veo_login_context',[email])).toBeNull();
 await db.query('UPDATE veo_accounts SET active=true WHERE user_id=$1',[member]);await db.query('UPDATE users SET email=$2 WHERE id=$1',[other,email]);
 await expect(rpc('veo_login_context',[email])).rejects.toThrow('Ambiguous account');
 expect((await db.query<any>("SELECT has_function_privilege('anon','veo_login_context(text)','EXECUTE') anon,has_function_privilege('authenticated','veo_login_context(text)','EXECUTE') authenticated,has_function_privilege('service_role','veo_login_context(text)','EXECUTE') service")).rows[0]).toEqual({anon:false,authenticated:false,service:true});
});
it('rotates stage audits through known contacts using fenced Page leases and keeps a failed read retryable',async()=>{
 await db.query('UPDATE pages SET messaging_auto_tag_enabled=true WHERE id=$1',[page]);
 const claim=async()=>{await db.query("UPDATE veo_autotag_page_state SET next_attempt_at=now()-interval '1 minute' WHERE page_id=$1",[page]);return (await rpc('veo_claim_autotag_pages',[1]))[0];};
 const first=await claim();const audit=await rpc('veo_autotag_audit_contact',[page,first.lease_token]);expect(audit.id).toBe(client);
 await expect(rpc('veo_autotag_audit_contact',[page,id(999)])).rejects.toThrow('lease lost');
 expect(await rpc('veo_finish_autotag_page',[page,first.lease_token,JSON.stringify({error:'META_READ_UNAVAILABLE',audit_contact:audit.id})])).toBe(true);
 const retry=await claim();expect((await rpc('veo_autotag_audit_contact',[page,retry.lease_token])).id).toBe(client);
 expect(await rpc('veo_finish_autotag_page',[page,first.lease_token,JSON.stringify({audit_contact:audit.id})])).toBe(false);
 expect(await rpc('veo_finish_autotag_page',[page,retry.lease_token,JSON.stringify({audit_contact:audit.id})])).toBe(true);
 const next=await claim();expect((await rpc('veo_autotag_audit_contact',[page,next.lease_token])).id).toBe(clientB);
 await rpc('veo_finish_autotag_page',[page,next.lease_token,JSON.stringify({audit_contact:clientB})]);
 const wrap=await claim();expect((await rpc('veo_autotag_audit_contact',[page,wrap.lease_token])).id).toBe(client);
 expect((await db.query<any>("SELECT has_function_privilege('authenticated','veo_autotag_audit_contact(uuid,uuid)','EXECUTE') exposed")).rows[0].exposed).toBe(false);
});
it('returns the same dashboard financial figures without unused list hydration and preserves the full report',async()=>{
 const closed=await approve(await submit(await evidence()));
 await approve(await submit(await evidence('done',{order_id:closed.order_id,closed_deal_id:closed.closed_deal_id})));
 const day=(await db.query<any>('SELECT veo_today()::text AS work_date')).rows[0].work_date;
 const full=await rpc('veo_dashboard',[owner,day]);expect(full.orders.length).toBeGreaterThan(0);expect(full.sync.length).toBeGreaterThan(0);
 const summary=await rpc('veo_dashboard_summary',[owner,day]);
 expect(summary).toEqual({...full,orders:[],sync:[]});
 expect((await rpc('veo_dashboard',[owner,day])).orders).toEqual(full.orders);
 const personal=await rpc('veo_dashboard_summary',[member,day]);
 expect(personal.accounts.every((a:any)=>a.id===member)).toBe(true);expect(personal.salary.every((s:any)=>s.user_id===member)).toBe(true);
 await expect(rpc('veo_dashboard_summary',[id(999),day])).rejects.toThrow('Forbidden');
 expect((await db.query<any>("SELECT has_function_privilege('anon','veo_dashboard_summary(uuid,date)','EXECUTE') anon,has_function_privilege('authenticated','veo_dashboard_summary(uuid,date)','EXECUTE') authenticated,has_function_privilege('service_role','veo_dashboard_summary(uuid,date)','EXECUTE') service")).rows[0]).toEqual({anon:false,authenticated:false,service:true});
});
it('keeps pending evidence out of the ledger and returns idempotent retries',async()=>{
 const e=await evidence(),r=await submit(e);expect(r.status).toBe('pending');expect(r.photos).toHaveLength(3);expect((await submit(e)).duplicate).toBe(true);
 for(const table of ['veo_orders','veo_closed_deals','veo_payments','veo_submissions'])expect((await db.query(`SELECT * FROM ${table}`)).rows).toHaveLength(0);
 expect((await db.query<any>('SELECT pipeline_stage FROM contacts WHERE id=$1',[client])).rows[0].pipeline_stage).toBe('new');
 await expect(submit({...e,data:{...e.data,closed_amount_minor:40000}})).rejects.toThrow('different evidence');
});
it('binds three distinct live photo slots to the selected contact and submitting staff',async()=>{
 const e=await evidence();await expect(submit({...e,data:{...e.data,contact_id:clientB}})).rejects.toThrow('selected contact');
 await expect(submit({...e,photos:[e.photos[0],e.photos[0],e.photos[2]]})).rejects.toThrow('different evidence');
 await db.query("UPDATE veo_photo_objects SET expires_at=now()-interval '1 second' WHERE object_path=(SELECT object_path FROM veo_deal_review_photos WHERE id=$1)",[e.photos[0]]);await expect(submit(e)).rejects.toThrow('selected contact');
});
it('requires independent in-branch supervision and all three confirmations',async()=>{
 const r=await submit(await evidence());await expect(approve(r,member)).rejects.toThrow('different authorized');await expect(approve(r,other)).rejects.toThrow('outside your branch');
 await expect(rpc('veo_review_deal',[owner,r.id,'approve',true,false,true,''])).rejects.toThrow('Confirm the stage');
 await expect(rpc('veo_review_deal',[owner,r.id,'reject',false,false,false,''])).rejects.toThrow('rejection reason');
 const no=await rpc('veo_review_deal',[manager,r.id,'reject',false,false,false,'Unreadable receipt']);expect(no.status).toBe('rejected');expect((await db.query('SELECT * FROM veo_orders')).rows).toHaveLength(0);
});
it('separates Close Deal from Done Deal, counts the deposit once and keeps tips out of principal',async()=>{
 const cd=await approve(await submit(await evidence()));expect(cd.status).toBe('approved');expect(cd.delivery_status).toBe('waiting_for_telegram_setup');
 expect((await db.query('SELECT * FROM veo_payments')).rows).toHaveLength(0);expect((await db.query<any>('SELECT done_at FROM veo_order_facts')).rows[0].done_at).toBeNull();
 const e=await evidence('done',{order_id:cd.order_id,closed_deal_id:cd.closed_deal_id,tip_minor:10000}),pending=await submit(e),dd=await approve(pending,leader);
 expect(dd.status).toBe('approved');expect((await approve(pending,leader)).id).toBe(dd.id);
 expect((await db.query('SELECT * FROM veo_orders')).rows).toHaveLength(1);expect((await db.query('SELECT * FROM veo_closed_deals')).rows).toHaveLength(1);
 const payments=(await db.query<any>('SELECT amount_minor,kind FROM veo_payments ORDER BY amount_minor')).rows;expect(payments.map(p=>Number(p.amount_minor))).toEqual([30000,70000]);expect(payments.map(p=>p.kind)).toEqual(['deposit','balance']);
 expect(Number((await db.query<any>('SELECT amount_minor FROM veo_deal_tips')).rows[0].amount_minor)).toBe(10000);expect((await db.query<any>('SELECT done_at FROM veo_order_facts')).rows[0].done_at).not.toBeNull();
 const facts=await rpc('veo_deal_reviews_page',[owner,'all',client,0,30]);expect(facts.total).toBe(2);expect(facts.items.every((r:any)=>r.tip_commission_included===false)).toBe(true);
});
it('rejects wrong totals atomically and refuses linking another contact order',async()=>{
 const cd=await approve(await submit(await evidence()));const e=await evidence('done',{order_id:cd.order_id,closed_deal_id:cd.closed_deal_id,received_now_minor:100000});const r=await submit(e);
 await expect(approve(r)).rejects.toThrow('settle the price');expect((await db.query('SELECT * FROM veo_payments')).rows).toHaveLength(0);expect((await rpc('veo_deal_review_access',[owner,r.id])).status).toBe('pending');
 await expect(submit(await evidence('done',{contact_id:clientB,order_id:cd.order_id,closed_deal_id:cd.closed_deal_id}))).rejects.toThrow('existing Close Deal');
});
it('completes the selected order when one client has multiple Closed Deals for the same seller and day',async()=>{
 const first=await approve(await submit(await evidence()));
 const second=await approve(await submit(await evidence()));
 expect(first.order_id).not.toBe(second.order_id);
 const pending=await submit(await evidence('done',{order_id:first.order_id,closed_deal_id:first.closed_deal_id}));
 const done=await approve(pending);
 expect(done.status).toBe('approved');expect(done.order_id).toBe(first.order_id);
 const orders=(await db.query<any>('SELECT id,done_at FROM veo_order_facts WHERE id=ANY($1::uuid[])',[ [first.order_id,second.order_id] ])).rows;
 expect(orders.find(o=>o.id===first.order_id).done_at).toBeTruthy();expect(orders.find(o=>o.id===second.order_id).done_at).toBeNull();
 expect(Number((await db.query<any>('SELECT sum(amount_minor) amount FROM veo_payments WHERE order_id=$1',[first.order_id])).rows[0].amount)).toBe(100000);
 expect((await db.query('SELECT user_id,work_date FROM veo_salary_reconciliation WHERE user_id=$1 AND work_date=veo_today()',[member])).rows).toHaveLength(1);
});
it('queues both milestones only after approval and current Telegram mapping, with all evidence',async()=>{
 const cd=await approve(await submit(await evidence()));const dd=await approve(await submit(await evidence('done',{order_id:cd.order_id,closed_deal_id:cd.closed_deal_id,tip_minor:5000})));
 await rpc('veo_sync_telegram_groups',[owner,JSON.stringify([{chat_id:-123,name:'Sales',pages:[{id:page,matched:true}],topics:{},identities:[]}])]);
 const team=(await db.query<any>('SELECT id FROM veo_teams WHERE manager_id=$1',[manager])).rows[0].id;
 await rpc('veo_telegram_group_action',[manager,'group',JSON.stringify({team_id:team,chat_id:-123,page_ids:[page]})]);await rpc('veo_telegram_group_action',[manager,'membership',JSON.stringify({user_id:member,chat_id:-123,telegram_user_id:55})]);
 expect(await rpc('veo_enqueue_approved_deal_reviews',[20])).toBe(2);expect(await rpc('veo_enqueue_approved_deal_reviews',[20])).toBe(0);
 const submissions=(await db.query<any>('SELECT * FROM veo_submissions ORDER BY receipt_kind')).rows;expect(submissions).toHaveLength(2);
 for(const s of submissions){const h=await rpc('veo_handoff',[s.id]);expect(h.review_status).toBe('approved');expect(h.evidence_photos).toHaveLength(3);expect(h.contact_id).toBe(client);expect(h.reviewed_by).toBe(owner);if(s.receipt_kind==='done'){expect(Number(h.total_received_minor)).toBe(105000);expect(Number(h.done_amount_minor)).toBe(70000);}else expect(Number(h.total_received_minor)).toBe(30000);}
});
it('preserves approved receipt and salary history when delivered evidence photos are removed',async()=>{
 const cd=await approve(await submit(await evidence()));
 const dd=await approve(await submit(await evidence('done',{order_id:cd.order_id,closed_deal_id:cd.closed_deal_id,tip_minor:5000})));
 const day=(await db.query<any>('SELECT veo_today()::text d')).rows[0].d;
 const salary=await rpc('veo_salary',[member,day]);
 const ledger=async()=>({orders:(await db.query('SELECT * FROM veo_orders ORDER BY id')).rows,payments:(await db.query('SELECT * FROM veo_payments ORDER BY id')).rows,tips:(await db.query('SELECT * FROM veo_deal_tips ORDER BY review_id')).rows,audit:(await db.query('SELECT * FROM veo_audit ORDER BY id')).rows});
 const before=await ledger();
 await db.query('UPDATE veo_photo_objects SET deleted_at=clock_timestamp() WHERE object_path IN(SELECT object_path FROM veo_deal_review_photos WHERE review_id=ANY($1::uuid[]))',[[cd.id,dd.id]]);
 for(const receipt of [cd,dd]){
  const review=await rpc('veo_deal_review_access',[member,receipt.id]);expect(review.status).toBe('approved');expect(review.deleted_at).toBeNull();
  expect(review.photos).toHaveLength(3);expect(review.photos.every((p:any)=>p.available===false)).toBe(true);
 }
 expect(await ledger()).toEqual(before);expect(await rpc('veo_salary',[member,day])).toEqual(salary);
 for(const constraint of ['veo_deal_review_photos_review_id_fkey','veo_deal_reviews_delivery_submission_fkey'])expect((await db.query('SELECT 1 FROM pg_constraint WHERE conname=$1',[constraint])).rows).toHaveLength(1);
});
it('keeps evidence and review functions private and respects the rollout switch',async()=>{
 for(const fn of ['veo_review_deal(uuid,uuid,text,boolean,boolean,boolean,text)','veo_deal_review_access(uuid,uuid)','veo_submit_deal_review(uuid,jsonb,uuid[])'])expect((await db.query<any>("SELECT has_function_privilege('authenticated',$1,'EXECUTE') exposed",[fn])).rows[0].exposed).toBe(false);
 await db.query('UPDATE veo_deal_review_settings SET enabled=false WHERE tenant_id=$1',[tenant]);expect((await rpc('veo_scope',[owner])).reviewed_deals_enabled).toBe(false);await expect(submit(await evidence())).rejects.toThrow('permitted contact');
});
it('excludes old inquiries from the pool and rejects old acceptance buttons while retaining the contact',async()=>{
 await db.query('UPDATE veo_intake_auto_policy SET enabled=true,enabled_at=now() WHERE tenant_id=$1',[tenant]);
 await db.query("UPDATE contacts SET first_interaction_at=now()-interval '1 day',last_interaction_at=now(),last_inbound_at=now() WHERE id=$1",[client]);
 const pool=await rpc('veo_intake_page',[member,'pool',page,'',0]);expect(pool.items.some((c:any)=>c.id===client)).toBe(false);
 await expect(rpc('veo_intake_action',[member,'accept',JSON.stringify({contact_id:client,request_id:id(seq++)})])).rejects.toThrow('predates the new-client cutoff');
 expect((await db.query('SELECT * FROM contacts WHERE id=$1',[client])).rows).toHaveLength(1);expect((await submit(await evidence())).status).toBe('pending');
});
it('rejects reused photo bundles under a new request while allowing a corrected rejected submission',async()=>{
 const first=await evidence(),r=await submit(first),second=await evidence();
 await db.query('UPDATE veo_deal_review_photos incoming SET photo_sha256=prior.photo_sha256 FROM veo_deal_review_photos prior WHERE prior.review_id=$1 AND incoming.id=ANY($2) AND incoming.slot=prior.slot',[r.id,second.photos]);
 await expect(submit(second)).rejects.toThrow('already submitted');await rpc('veo_review_deal',[owner,r.id,'reject',false,false,false,'Please correct the details']);
 expect((await submit(second)).status).toBe('pending');
});
it('preserves accepted client ownership on new sales and rechecks reassignment before approval',async()=>{
 await db.query('INSERT INTO veo_client_claims(contact_id,tenant_id,page_id,user_id,claimed_at) VALUES($1,$2,$3,$4,now())',[client,tenant,page,other]);
 await expect(submit(await evidence())).rejects.toThrow('assigned seller');await db.query('UPDATE veo_client_claims SET user_id=$1 WHERE contact_id=$2',[member,client]);
 const pending=await submit(await evidence());await db.query('UPDATE veo_client_claims SET user_id=$1 WHERE contact_id=$2',[other,client]);
 await expect(approve(pending)).rejects.toThrow('This client is assigned to manager.');expect((await db.query('SELECT * FROM veo_orders')).rows).toHaveLength(0);
});
it('explains an assigned-seller conflict in the receipt context before evidence can be uploaded',async()=>{
 await db.query("UPDATE users SET name='Shielo' WHERE id=$1",[other]);
 await db.query('INSERT INTO veo_client_claims(contact_id,tenant_id,page_id,user_id,claimed_at) VALUES($1,$2,$3,$4,now())',[client,tenant,page,other]);
 const before=(await db.query('SELECT count(*)::int n FROM veo_deal_review_photos')).rows;
 await expect(rpc('veo_deal_review_context',[member,client,member])).rejects.toThrow('This client is assigned to Shielo.');
 expect((await db.query('SELECT count(*)::int n FROM veo_deal_review_photos')).rows).toEqual(before);
 expect((await db.query<any>('SELECT user_id FROM veo_client_claims WHERE contact_id=$1',[client])).rows[0].user_id).toBe(other);
 expect(await rpc('veo_deal_review_context',[owner,client,other])).toMatchObject({contact_id:client,seller_id:other});
});
it('keeps a released client blocked before upload until a supervisor assigns the client',async()=>{
 await db.query('INSERT INTO veo_client_claims(contact_id,tenant_id,page_id,user_id,released_at) VALUES($1,$2,$3,NULL,now())',[client,tenant,page]);
 await expect(rpc('veo_deal_review_context',[member,client,member])).rejects.toThrow('This client has been released.');
});
it('allows the original seller to finish an existing Close Deal after client service is reassigned',async()=>{
 const cd=await approve(await submit(await evidence()));await db.query('INSERT INTO veo_client_claims(contact_id,tenant_id,page_id,user_id,claimed_at) VALUES($1,$2,$3,$4,now())',[client,tenant,page,other]);
 const dd=await approve(await submit(await evidence('done',{order_id:cd.order_id,closed_deal_id:cd.closed_deal_id})));expect(dd.status).toBe('approved');expect(dd.seller_id).toBe(member);
 expect((await db.query<any>('SELECT user_id FROM veo_client_claims WHERE contact_id=$1',[client])).rows[0].user_id).toBe(other);
});
const directMode=()=>db.query('UPDATE veo_deal_review_settings SET supervisor_submissions_enabled=true WHERE tenant_id=$1',[tenant]);
const submitAs=(actor:string,e:any)=>rpc('veo_submit_deal_review',[actor,JSON.stringify(e.data),e.photos]);
it('corrects a Close Deal total and remaining balance without changing the down payment or replay identity',async()=>{
 const e=await evidence(),r=await approve(await submit(e));
 const changed=await rpc('veo_close_deal_price',[manager,r.id,120000,100000,'Customer changed package']);
 expect(Number(changed.total_price_minor)).toBe(120000);expect(Number(changed.closed_amount_minor)).toBe(30000);
 expect(Number((await db.query<any>('SELECT total_minor FROM veo_orders WHERE id=$1',[r.order_id])).rows[0].total_minor)).toBe(120000);
 expect((await submit(e)).duplicate).toBe(true);expect((await db.query('SELECT * FROM veo_payments')).rows).toHaveLength(0);
 await expect(rpc('veo_close_deal_price',[manager,r.id,130000,100000,'Stale correction'])).rejects.toThrow('price changed');
 const done=await approve(await submit(await evidence('done',{order_id:r.order_id,closed_deal_id:r.closed_deal_id,total_price_minor:120000,received_now_minor:90000})));
 expect(done.status).toBe('approved');await expect(rpc('veo_close_deal_price',[manager,r.id,130000,120000,'Already completed'])).rejects.toThrow('Done Deal');
});
it('restricts price correction to the supervisor branch and rejects totals below the deposit',async()=>{
 const r=await submit(await evidence());
 for(const actor of [member,owner,other])await expect(rpc('veo_close_deal_price',[actor,r.id,120000,100000,'Wrong price'])).rejects.toThrow();
 await expect(rpc('veo_close_deal_price',[manager,r.id,20000,100000,'Too low'])).rejects.toThrow('down payment');
 const changed=await rpc('veo_close_deal_price',[leader,r.id,110000,100000,'Correct package']);expect(Number(changed.total_price_minor)).toBe(110000);
});
it.each([manager,leader])('commits staff milestones before their scheduled automatic approval',async actor=>{
 await rpc('veo_team_auto_approval_setting',[actor,true]);
 const saved=await submit(await evidence());expect(saved.status).toBe('pending');expect(saved.auto_approval_pending).toBe(true);
 expect((await db.query('SELECT * FROM veo_orders')).rows).toHaveLength(0);
 expect((await rpc('veo_auto_approve_pending_team_reviews',[20,actor])).approved).toBe(1);
 const cd=await rpc('veo_deal_review_access',[member,saved.id]);expect(cd.status).toBe('approved');expect(cd.auto_approved).toBe(true);expect(cd.reviewed_by).toBe(actor);
 const next=await submit(await evidence('done',{order_id:cd.order_id,closed_deal_id:cd.closed_deal_id}));expect(next.status).toBe('pending');
 expect((await rpc('veo_auto_approve_pending_team_reviews',[20,actor])).approved).toBe(1);
 const dd=await rpc('veo_deal_review_access',[member,next.id]);expect(dd.status).toBe('approved');expect(dd.auto_approved).toBe(true);
 expect((await db.query('SELECT * FROM veo_payments')).rows).toHaveLength(2);
});
it('keeps a staff receipt pending when team auto-approval cannot settle its linked order',async()=>{
 const cd=await approve(await submit(await evidence()));
 await rpc('veo_team_auto_approval_setting',[manager,true]);
 const e=await evidence('done',{order_id:cd.order_id,closed_deal_id:cd.closed_deal_id,received_now_minor:100000});
 const saved=await submit(e);
 expect(saved.status).toBe('pending');expect(saved.auto_approval_pending).toBe(true);
 expect((await rpc('veo_auto_approve_pending_team_reviews',[20,manager])).needs_review).toBe(1);
 expect((await rpc('veo_deal_review_access',[member,saved.id])).auto_approval_error).toContain('Review this submission');
 expect(saved.auto_approved).toBe(false);expect(saved.delivery_submission).toBeNull();
 expect((await db.query('SELECT * FROM veo_payments')).rows).toHaveLength(0);
 expect((await db.query('SELECT * FROM veo_deal_reviews')).rows).toHaveLength(2);
 expect((await rpc('veo_deal_review_access',[manager,saved.id])).photos).toHaveLength(3);
 expect(await submit(e)).toMatchObject({id:saved.id,status:'pending',duplicate:true});
 await expect(approve(saved)).rejects.toThrow('settle the price');
});
it('approves pending team evidence, enforces disabling, and rejects forged supervisor settings',async()=>{
 const e=await evidence(),pending=await submit(e);expect(pending.status).toBe('pending');
 for(const actor of [member,owner])await expect(rpc('veo_team_auto_approval_setting',[actor,true])).rejects.toThrow('Manager or Team Leader');
 await rpc('veo_team_auto_approval_setting',[other,true]);expect((await rpc('veo_auto_approve_pending_team_reviews',[20,other])).approved).toBe(0);
 await rpc('veo_team_auto_approval_setting',[manager,true]);expect((await rpc('veo_auto_approve_pending_team_reviews',[20,manager])).approved).toBe(1);
 expect((await submit(e)).duplicate).toBe(true);
 await rpc('veo_team_auto_approval_setting',[manager,false]);const next=await submit(await evidence('closed',{contact_id:clientB}));expect(next.status).toBe('pending');
});
it('keeps expired or deleted pending evidence out of automatic approval',async()=>{
 const e=await evidence(),r=await submit(e);await db.query("UPDATE veo_photo_objects SET expires_at=now()-interval '1 minute'");
 await rpc('veo_team_auto_approval_setting',[manager,true]);expect((await rpc('veo_auto_approve_pending_team_reviews',[20,manager])).needs_review).toBe(1);
 expect((await rpc('veo_deal_review_access',[manager,r.id])).status).toBe('pending');expect((await db.query('SELECT * FROM veo_orders')).rows).toHaveLength(0);
 await rpc('veo_deal_review_delete',[manager,r.id,'Invalid evidence']);expect((await rpc('veo_auto_approve_pending_team_reviews',[20,manager])).approved).toBe(0);
});
it('allows only scoped Managers and Team Leaders to delete receipts and blocks approval afterwards',async()=>{
 const r=await submit(await evidence());
 for(const actor of [member,owner,other])await expect(rpc('veo_deal_review_delete',[actor,r.id,'Wrong photo'])).rejects.toThrow();
 const deleted=await rpc('veo_deal_review_delete',[manager,r.id,'Wrong photo']);expect(deleted.deleted_by).toBe(manager);expect(deleted.can_review).toBe(false);expect(deleted.can_delete).toBe(false);
 await expect(approve(r)).rejects.toThrow('Deleted receipts');
 expect((await rpc('veo_deal_review_delete',[manager,r.id,'Retry'])).deleted_at).toBe(deleted.deleted_at);
});
it.each([manager,leader])('withdraws approved evidence and durably requests Telegram removal without deleting verified payments',async actor=>{
 await rpc('veo_sync_telegram_groups',[owner,JSON.stringify([{chat_id:-123,name:'Sales',pages:[{id:page,matched:true}],topics:{},identities:[]}])]);
 const team=(await db.query<any>('SELECT id FROM veo_teams WHERE manager_id=$1',[manager])).rows[0].id;
 await rpc('veo_telegram_group_action',[manager,'group',JSON.stringify({team_id:team,chat_id:-123,page_ids:[page]})]);await rpc('veo_telegram_group_action',[manager,'membership',JSON.stringify({user_id:manager,chat_id:-123,telegram_user_id:55})]);
 await directMode();const r=await submitAs(manager,await evidence('done',{seller_id:manager,received_now_minor:100000},manager));
 const payments=(await db.query('SELECT * FROM veo_payments')).rows;expect(payments).toHaveLength(1);
 await rpc('veo_deal_review_delete',[actor,r.id,'Mistaken receipt']);
 expect(await rpc('veo_handoff',[r.delivery_submission])).toBeNull();expect(await rpc('veo_submission_receipt_deleted',[r.delivery_submission])).toBe(true);
 expect((await db.query('SELECT * FROM veo_receipt_deletion_outbox')).rows).toHaveLength(1);expect((await db.query('SELECT * FROM veo_payments')).rows).toEqual(payments);
 expect((await rpc('veo_deal_review_access',[actor,r.id])).deleted_at).toBeTruthy();
});
it.each([manager,leader])('allows a supervisor to switch off auto-approval without a retry promoting the receipt',async actor=>{
 await directMode();const e=await evidence('closed',{auto_approve:false},actor);
 const pending=await submitAs(actor,e);expect(pending.status).toBe('pending');
 expect((await db.query('SELECT * FROM veo_submissions')).rows).toHaveLength(0);
 await expect(submitAs(actor,{...e,data:{...e.data,auto_approve:true}})).rejects.toThrow('different evidence');
 const retry=await submitAs(actor,e);
 expect(retry.status).toBe('pending');expect(retry.duplicate).toBe(true);
 expect((await approve(pending)).status).toBe('approved');
});
it('records a manager own Close and Done Deal automatically, preserves separate tips and produces an attested handoff',async()=>{
 await directMode();const e=await evidence('closed',{seller_id:manager},manager),cd=await submitAs(manager,e);
 expect(cd.status).toBe('approved');expect(cd.approval_mode).toBe('supervisor_submission');expect(cd.reviewed_by).toBe(manager);expect(cd.submitted_by_role).toBe('manager');expect(cd.can_review).toBe(false);expect((await submitAs(manager,e)).duplicate).toBe(true);
 expect((await db.query('SELECT * FROM veo_payments')).rows).toHaveLength(0);
 const dd=await submitAs(manager,await evidence('done',{seller_id:manager,order_id:cd.order_id,closed_deal_id:cd.closed_deal_id,tip_minor:5000},manager));expect(dd.status).toBe('approved');
 expect((await db.query('SELECT * FROM veo_orders')).rows).toHaveLength(1);expect((await db.query('SELECT * FROM veo_payments')).rows).toHaveLength(2);expect((await db.query('SELECT * FROM veo_deal_tips')).rows).toHaveLength(1);
 await rpc('veo_sync_telegram_groups',[owner,JSON.stringify([{chat_id:-123,name:'Sales',pages:[{id:page,matched:true}],topics:{},identities:[]}])]);
 const team=(await db.query<any>('SELECT id FROM veo_teams WHERE manager_id=$1',[manager])).rows[0].id;
 await rpc('veo_telegram_group_action',[manager,'group',JSON.stringify({team_id:team,chat_id:-123,page_ids:[page]})]);await rpc('veo_telegram_group_action',[manager,'membership',JSON.stringify({user_id:manager,chat_id:-123,telegram_user_id:55})]);
 expect(await rpc('veo_enqueue_approved_deal_reviews',[20])).toBe(2);
 for(const s of (await db.query<any>('SELECT id FROM veo_submissions')).rows){const h=await rpc('veo_handoff',[s.id]);expect(h.direct_submission_authorized).toBe(true);expect(h.submitted_by).toBe(manager);expect(h.submitted_by_role).toBe('manager');expect(h.approval_mode).toBe('supervisor_submission');expect(h.evidence_photos).toHaveLength(3);}
});
it('uses the sending account role: a manager may submit for staff, while staff cannot spoof the bypass',async()=>{
 await directMode();const staff=await submit(await evidence('closed',{approval_mode:'supervisor_submission',submitted_by_role:'manager',direct_submission_authorized:true}));
 expect(staff.status).toBe('pending');expect(staff.approval_mode).toBe('supervisor_review');expect(staff.submitted_by_role).toBe('member');await expect(approve(staff,member)).rejects.toThrow('different authorized');
 const direct=await submitAs(manager,await evidence('closed',{contact_id:clientB},manager));expect(direct.status).toBe('approved');expect(direct.seller_id).toBe(member);expect(direct.submitted_by).toBe(manager);
 const checked=await approve(staff,manager);expect(checked.status).toBe('approved');expect(checked.approval_mode).toBe('supervisor_review');
});
it('keeps amount, photo and branch validation atomic for automatic manager submissions',async()=>{
 await directMode();const e=await evidence('closed',{seller_id:manager},manager);
 await expect(submitAs(manager,{...e,photos:e.photos.slice(0,2)})).rejects.toThrow('Three different');expect((await db.query('SELECT * FROM veo_deal_reviews')).rows).toHaveLength(0);
 const cd=await submitAs(manager,e),bad=await evidence('done',{seller_id:manager,order_id:cd.order_id,closed_deal_id:cd.closed_deal_id,received_now_minor:100000},manager);
 await expect(submitAs(manager,bad)).rejects.toThrow('settle the price');expect((await db.query('SELECT * FROM veo_deal_reviews')).rows).toHaveLength(1);expect((await db.query('SELECT * FROM veo_payments')).rows).toHaveLength(0);
 expect((await submitAs(manager,{...bad,data:{...bad.data,received_now_minor:70000}})).status).toBe('approved');
 await expect(submitAs(other,await evidence('closed',{},other))).rejects.toThrow('permitted contact');
});
it.each([owner,leader])('allows an authorized supervisor %s to submit for staff without separate review',async actor=>{
 await directMode();expect((await submitAs(actor,await evidence('closed',{},actor))).status).toBe('approved');
});
it('retains the old manager review requirement until the new submission policy is enabled',async()=>{
 const pending=await submitAs(manager,await evidence('closed',{seller_id:manager},manager));expect(pending.status).toBe('pending');expect((await rpc('veo_scope',[manager])).supervisor_submissions_enabled).toBe(false);
 await expect(approve(pending,manager)).rejects.toThrow('different authorized');
});
it.each([manager,member])('creates and settles a direct Done Deal for seller %s without creating a Close Deal',async seller=>{
 await directMode();
 const e=await evidence('done',{seller_id:seller,received_now_minor:100000,tip_minor:12550},seller);
 await db.query('UPDATE veo_deal_review_photos SET photo_sha256=$1 WHERE id=ANY($2)',['a'.repeat(64),e.photos]);
 const saved=await submitAs(seller,e);const done=seller===manager?saved:await approve(saved,manager);
 expect(done.status).toBe('approved');expect(done.closed_deal_id).toBeNull();
 expect((await db.query('SELECT * FROM veo_orders')).rows).toHaveLength(1);expect((await db.query('SELECT * FROM veo_closed_deals')).rows).toHaveLength(0);
 const payments=(await db.query<any>('SELECT kind,amount_minor FROM veo_payments')).rows;expect(payments).toHaveLength(1);expect(payments[0].kind).toBe('full');expect(Number(payments[0].amount_minor)).toBe(100000);
 const order=(await db.query<any>('SELECT paid_minor,done_at FROM veo_order_facts')).rows[0];expect(Number(order.paid_minor)).toBe(100000);expect(order.done_at).not.toBeNull();expect(Number((await db.query<any>('SELECT amount_minor FROM veo_deal_tips')).rows[0].amount_minor)).toBe(12550);
 expect((await submitAs(seller,e)).duplicate).toBe(true);expect((await db.query('SELECT * FROM veo_payments')).rows).toHaveLength(1);
});
it.each(['closed','done'])('accepts a shared stage/order screenshot for %s while requiring three separate evidence slots',async kind=>{
 await directMode();
 await rpc('veo_sync_telegram_groups',[owner,JSON.stringify([{chat_id:-123,name:'Sales',pages:[{id:page,matched:true}],topics:{},identities:[]}])]);
 const team=(await db.query<any>('SELECT id FROM veo_teams WHERE manager_id=$1',[manager])).rows[0].id;
 await rpc('veo_telegram_group_action',[manager,'group',JSON.stringify({team_id:team,chat_id:-123,page_ids:[page]})]);await rpc('veo_telegram_group_action',[manager,'membership',JSON.stringify({user_id:manager,chat_id:-123,telegram_user_id:55})]);
 const e=await evidence(kind,{seller_id:manager,...(kind==='done'?{received_now_minor:100000}:{})},manager);
 await db.query("UPDATE veo_deal_review_photos target SET photo_sha256=source.photo_sha256 FROM veo_deal_review_photos source WHERE target.id=$1 AND source.id=$2",[e.photos[2],e.photos[0]]);
 const saved=await submitAs(manager,e);expect(saved.status).toBe('approved');expect(saved.delivery_submission).toBeTruthy();
 const h=await rpc('veo_handoff',[saved.delivery_submission]);expect(h.evidence_photos).toHaveLength(3);expect(h.receipt_kind).toBe(kind);expect(h.direct_submission_authorized).toBe(true);
 expect((await submitAs(manager,e)).duplicate).toBe(true);expect((await db.query('SELECT * FROM veo_orders')).rows).toHaveLength(1);
 const again=await evidence(kind,{seller_id:manager,...(kind==='done'?{received_now_minor:100000}:{})},manager);
 await db.query('UPDATE veo_deal_review_photos incoming SET photo_sha256=prior.photo_sha256 FROM veo_deal_review_photos prior WHERE prior.review_id=$1 AND incoming.id=ANY($2) AND incoming.slot=prior.slot',[saved.id,again.photos]);
 await expect(submitAs(manager,again)).rejects.toThrow('already submitted');
});

it('awards one optional incentive per order with branch guards, saved reasons, reconciliation and idempotent notices',async()=>{
 const cd=await approve(await submit(await evidence()));
 await expect(rpc('veo_incentive_save',[member,'review',cd.id,5,'Great service',0,id(seq++),true])).rejects.toThrow('Manager or Team Leader');
 await expect(rpc('veo_incentive_save',[other,'review',cd.id,5,'Great service',0,id(seq++),true])).rejects.toThrow('outside your branch');
 const request=id(seq++),args=[manager,'review',cd.id,5,'Great service',0,request,true];
 const saved=await rpc('veo_incentive_save',args);expect(Number(saved.incentive.percent)).toBe(5);expect(saved.payable).toBe(false);expect(saved.saved_reasons).toEqual(['Great service']);
 await rpc('veo_incentive_save',args);expect((await db.query('SELECT * FROM veo_incentive_notices')).rows).toHaveLength(1);
 await expect(rpc('veo_incentive_save',[manager,'review',cd.id,10,'New award',0,id(seq++),false])).rejects.toThrow('Refresh');
 const dd=await approve(await submit(await evidence('done',{order_id:cd.order_id,closed_deal_id:cd.closed_deal_id,tip_minor:10000})),leader);
 const ctx=await rpc('veo_incentive_context',[manager,'review',dd.id]);expect(Number(ctx.estimated_minor)).toBe(5000);expect(ctx.payable).toBe(true);
 const today=(await db.query<any>('SELECT veo_today() today')).rows[0].today;
 const salary=await rpc('veo_salary',[member,today]);expect(Number(salary.totals[0].incentive_minor)).toBe(5000);expect(Number(salary.totals[0].commission_minor)).toBe(Number(salary.totals[0].base_commission_minor)+5000);
 const finance=await rpc('veo_finance_days',[manager,today,today,null,member]);expect(Number(finance.days[0].totals[0].commission_minor)).toBe(Number(salary.totals[0].commission_minor));
 const calendar=(await db.query<any>('SELECT commission_minor FROM veo_calendar_order_values WHERE id=$1',[cd.order_id])).rows[0];expect(Number(calendar.commission_minor)).toBe(Number(salary.totals[0].commission_minor));
 await rpc('veo_incentive_save',[leader,'review',dd.id,0,'Award correction',1,id(seq++),false]);
 expect(Number((await rpc('veo_salary',[member,today])).totals[0].incentive_minor)).toBe(0);
 expect((await db.query('SELECT * FROM veo_salary_reconciliation WHERE user_id=$1',[member])).rows.length).toBeGreaterThan(0);
});

it('uses actual spend, defers unfunded carryover and caps funded carryover without changing completed targets',async()=>{
 await expect(rpc('veo_quota_policy',[member,member,JSON.stringify({carry_enabled:true,max_carry:10,capacity_multiplier:2,fallback_cpa_minor:10000})])).rejects.toThrow('Supervisor');
 await expect(rpc('veo_quota_policy',[other,member,null])).rejects.toThrow('outside your branch');
 await rpc('veo_quota_policy',[manager,member,JSON.stringify({carry_enabled:true,max_carry:10,capacity_multiplier:2,fallback_cpa_minor:10000})]);
 await db.query('UPDATE veo_quota_policies SET effective_from=veo_today()-1 WHERE user_id=$1',[member]);
 await db.query("INSERT INTO veo_operating_quotas(user_id,work_date,capacity,quota,basis) VALUES($1,veo_today()-1,2,2,'{}')",[member]);
 const workers=Number((await db.query<any>("SELECT count(*) n FROM veo_accounts WHERE active AND role IN('member','manager') AND veo_can_page(user_id,$1)",[page])).rows[0].n);
 await db.query("INSERT INTO veo_ad_spend_coverage VALUES($1,veo_today(),'PHP',0,0,1,now(),false,true)",[page]);
 let q=await rpc('veo_supply_target',[member,(await db.query<any>('SELECT veo_today() d')).rows[0].d,2]);expect(q).toMatchObject({quota:0,carry_remaining:2,carry_applied:0,carry_deferred:2,ad_mode:'no_spend'});
 await db.query("UPDATE veo_ad_spend_coverage SET amount_minor=$2,ad_count=1 WHERE page_id=$1",[page,40000*workers]);
 const day=(await db.query<any>('SELECT veo_today() d')).rows[0].d;
 await db.query("INSERT INTO ad_daily_spend(page_id,ad_id,account_id,spend_date,currency,account_timezone,pht_aligned,amount,checked_at) VALUES($1,'998' ,'999',veo_today(),'PHP','Asia/Manila',true,$2,now())",[page,400*workers]);
 q=await rpc('veo_supply_target',[member,day,2]);expect(q).toMatchObject({quota:4,base_quota:2,carry_applied:2,carry_deferred:0});
 await rpc('veo_target',[member,day]);await db.query('UPDATE veo_ad_spend_coverage SET amount_minor=0 WHERE page_id=$1',[page]);await db.query("UPDATE ad_daily_spend SET amount=0 WHERE ad_id='998' ");await rpc('veo_target',[member,day]);
 expect(Number((await db.query<any>('SELECT quota FROM veo_operating_quotas WHERE user_id=$1 AND work_date=veo_today()',[member])).rows[0].quota)).toBe(0);
 await db.query("UPDATE veo_ad_spend_coverage SET checked_at=now()-interval '4 hours' WHERE page_id=$1",[page]);
 q=await rpc('veo_supply_target',[member,day,2]);expect(q).toMatchObject({quota:2,supply_known:false,carry_applied:0});
 await expect(db.query('UPDATE veo_operating_quotas SET quota=0 WHERE user_id=$1 AND work_date=veo_today()-1',[member])).rejects.toThrow('read-only');
});
it('marks a successfully checked zero-spend current day provisional without declaring missing or stale data complete',async()=>{
 await db.query("INSERT INTO veo_ad_spend_coverage VALUES($1,veo_today(),'PHP',0,0,1,now(),false,true)",[page]);
 const day=(await db.query<any>('SELECT veo_today() d')).rows[0].d;
 const rows=await rpc('veo_calendar_spend',[[page],day,day]);expect(rows[0]).toMatchObject({amount_minor:0,complete:false,provisional:true});
});

it('refreshes current worker and team capacity without freezing tomorrow',async()=>{
 const refreshed=await rpc('veo_refresh_spend_quotas',[]);expect(refreshed.workers).toBeGreaterThan(0);expect(refreshed.team_workspaces).toBe(1);
 expect((await db.query('SELECT * FROM veo_team_daily_capacity WHERE work_date=veo_today()')).rows.length).toBeGreaterThan(0);
 expect((await db.query('SELECT * FROM veo_operating_quotas WHERE work_date=veo_today()+1')).rows).toHaveLength(0);
});

it('reuses prepared quotas only inside calendar planning and restores normal recalculation afterward',async()=>{
 await expect(rpc('veo_calendar_prepare',[member])).rejects.toThrow('Calendar access denied');
 expect(await rpc('veo_calendar_prepare',[owner])).toBe(true);
 expect((await db.query<any>("SELECT current_setting('veo.prepared_calendar',true) mode")).rows[0].mode).not.toBe('on');
 await db.query("INSERT INTO veo_ad_spend_coverage VALUES($1,veo_today(),'PHP',0,0,1,now(),false,true)",[page]);
 await rpc('veo_target',[member,(await db.query<any>('SELECT veo_today() d')).rows[0].d]);
 expect(Number((await db.query<any>('SELECT quota FROM veo_operating_quotas WHERE user_id=$1 AND work_date=veo_today()',[member])).rows[0].quota)).toBe(0);
});

it('corrects inquiry dates only after complete history, rejects stale leases and audits the earlier message',async()=>{
 const lease=id(seq++),older='2026-08-01T22:27:29Z',later='2026-11-13T00:05:30Z';
 await db.query("INSERT INTO ad_contact_sources(contact_id,page_id,first_inquiry_at,first_message_id,inquiry_basis,origin_ad_id,origin_evidence_key,attribution_status) VALUES($1,$2,$3,'recent','live_message','123','old-ad','verified_inline')",[client,page,later]);
 await db.query("UPDATE veo_inquiry_history_jobs SET lease_token=$2,lease_until=now()+interval '2 minutes' WHERE contact_id=$1",[client,lease]);
 expect((await rpc('veo_finish_inquiry_history',[client,id(seq++),null,older,'original',true,null])).saved).toBe(false);
 const partial=await rpc('veo_finish_inquiry_history',[client,lease,'https://graph.facebook.com/v24.0/thread/messages?after=older',older,'original',false,null]);expect(partial.complete).toBe(false);
 expect((await db.query<any>('SELECT inquiry_basis FROM ad_contact_sources WHERE contact_id=$1',[client])).rows[0].inquiry_basis).toBe('live_message');
 await db.query("UPDATE veo_inquiry_history_jobs SET lease_token=$2,lease_until=now()+interval '2 minutes' WHERE contact_id=$1",[client,lease]);
 const done=await rpc('veo_finish_inquiry_history',[client,lease,null,older,'original',true,null]);expect(done).toMatchObject({complete:true,changed:true});
 const source=(await db.query<any>('SELECT * FROM ad_contact_sources WHERE contact_id=$1',[client])).rows[0];expect(source.inquiry_basis).toBe('verified_history');expect(source.first_message_id).toBe('original');expect(source.origin_ad_id).toBeNull();
 expect((await db.query<any>("SELECT count(*) n FROM veo_audit WHERE action='inquiry_history_verified'")).rows[0].n).toBe(1);
 expect((await db.query('SELECT * FROM veo_payments')).rows).toHaveLength(0);
 expect((await rpc('veo_finish_inquiry_history',[client,null,null,older,'original',true,null])).saved).toBe(false);
});
it('retains an earlier saved inquiry when the accessible history starts later',async()=>{
 const lease=id(seq++);await db.query("INSERT INTO ad_contact_sources(contact_id,page_id,first_inquiry_at,first_message_id,inquiry_basis) VALUES($1,$2,'2025-01-01','original','verified_history')",[client,page]);
 await db.query("UPDATE veo_inquiry_history_jobs SET lease_token=$2,lease_until=now()+interval '2 minutes' WHERE contact_id=$1",[client,lease]);
 const result=await rpc('veo_finish_inquiry_history',[client,lease,null,'2026-01-01','later',true,null]);expect(result.complete).toBe(false);expect(result.error).toContain('original date retained');
 expect((await db.query<any>('SELECT first_message_id FROM ad_contact_sources WHERE contact_id=$1',[client])).rows[0].first_message_id).toBe('original');
});

it('limits new drafts to 48 hours and restores the original evidence deadline on submission',async()=>{
 const e=await evidence();
 const deadlines=async()=> (await db.query(`SELECT expires_at=now()+interval '48 hours' AS draft,
    expires_at=now()+interval '7 days' AS original FROM veo_photo_objects JOIN veo_deal_review_photos USING(object_path)
    WHERE id=ANY($1::uuid[])`,[e.photos])).rows;
 expect(await deadlines()).toEqual(Array(3).fill({draft:true,original:false}));
 await submit(e);
 expect(await deadlines()).toEqual(Array(3).fill({draft:false,original:true}));
});
it('rolls back the whole submission if one draft deadline was manually shortened',async()=>{
 const e=await evidence();
 await db.query("UPDATE veo_photo_objects SET expires_at=now()+interval '1 hour' WHERE object_path=(SELECT object_path FROM veo_deal_review_photos WHERE id=$1)",[e.photos[2]]);
 await expect(submit(e)).rejects.toThrow('Evidence changed');
 expect((await db.query(`SELECT id FROM veo_deal_review_photos JOIN veo_photo_objects USING(object_path)
   WHERE id=ANY($1::uuid[]) AND review_id IS NULL AND expires_at<=now()+interval '48 hours'`,[e.photos])).rows).toHaveLength(3);
});
