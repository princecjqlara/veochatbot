import { it, expect } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
const id=(i:number)=>'00000000-0000-4000-8000-'+String(i).padStart(12,'0');
const [tenant,owner,staff,page,customer,project,order,other]=[1,2,3,4,5,6,7,8].map(id);

it('hands a script to available staff once, fences order creation, and preserves the project across sales stops',async()=>{
    const db=await PGlite.create();
    try {
        await db.exec(`
        CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
        CREATE TABLE veo_tenants(id uuid primary key);
        CREATE TABLE veo_accounts(user_id uuid primary key,tenant_id uuid,role text,active boolean default true);
        CREATE TABLE pages(id uuid primary key,veo_tenant_id uuid,veo_enabled boolean);
        CREATE TABLE contacts(id uuid primary key,page_id uuid,pipeline_stage text,chatbot_enabled boolean);
        CREATE TABLE chatbot_configs(page_id uuid,enabled boolean,commercial_video_intake_enabled boolean,trial_mode_enabled boolean,trial_contact_id uuid);
        CREATE TABLE chatbot_contact_states(page_id uuid,contact_id uuid,status text,automation_epoch int,stop_reason text,collected_details jsonb,updated_at timestamptz);
        CREATE TABLE veo_orders(id uuid primary key,tenant_id uuid,page_id uuid,contact_id uuid,seller_id uuid);
        CREATE TABLE veo_intake_readiness(user_id uuid,tenant_id uuid,status text,expires_at timestamptz,updated_at timestamptz);
        CREATE TABLE veo_client_offers(contact_id uuid,offered_to uuid,status text,expires_at timestamptz,ended_at timestamptz);
        CREATE TABLE veo_client_claims(contact_id uuid primary key,tenant_id uuid,page_id uuid,user_id uuid,claimed_at timestamptz,released_at timestamptz,release_reason text);
        CREATE TABLE veo_intake_dispatch(contact_id uuid,status text,last_error text);
        CREATE TABLE veo_audit(tenant_id uuid,actor_id uuid,action text,entity_id uuid,after_value jsonb,reason text);
        CREATE FUNCTION veo_intake_progress(p_contact uuid) RETURNS jsonb LANGUAGE sql AS $$SELECT '{"eligible":true}'::jsonb$$;
        CREATE FUNCTION veo_member_suspension(uuid) RETURNS jsonb LANGUAGE sql AS $$SELECT null::jsonb$$;
        CREATE FUNCTION veo_can_page(uuid,uuid) RETURNS boolean LANGUAGE sql AS $$SELECT true$$;
        CREATE FUNCTION veo_client_assignment_context(uuid,uuid) RETURNS jsonb LANGUAGE sql AS $$SELECT '{"targets":[{"id":"${staff}"}]}'::jsonb$$;
        CREATE FUNCTION veo_issue_service_order(uuid,jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
        BEGIN
          INSERT INTO veo_orders VALUES('${order}','${tenant}','${page}',($2->>'contact_id')::uuid,($2->>'seller_id')::uuid);
          UPDATE chatbot_contact_states SET automation_epoch=automation_epoch+1,stop_reason='order_created';
          RETURN jsonb_build_object('id','${order}');
        END $$;
        INSERT INTO veo_tenants VALUES('${tenant}');
        INSERT INTO pages VALUES('${page}','${tenant}',true);
        INSERT INTO veo_accounts VALUES('${staff}','${tenant}','member'),('${owner}','${tenant}','owner'),('${other}','${tenant}','member');
        INSERT INTO contacts VALUES('${customer}','${page}','qualified',true);
        INSERT INTO chatbot_configs VALUES('${page}',true,true,false,null);
        INSERT INTO chatbot_contact_states VALUES('${page}','${customer}','active',1,null,'{}',now());
        ALTER TABLE chatbot_contact_states ADD COLUMN has_clear_request boolean DEFAULT false;
        `);
        // Exercise VEO's actual ownership trigger. A handoff to staff advances
        // the conversation epoch before the video approval trigger sees NEW.
        await db.exec(`ALTER TABLE chatbot_contact_states ADD COLUMN pause_kind text,
            ADD COLUMN last_human_activity_at timestamptz, ADD COLUMN automation_resumed_at timestamptz,
            ADD COLUMN stopped_at timestamptz`);
        const ownership=readFileSync('supabase/migrations/202610170001_commercial_video_nightly_handoff.sql','utf8');
        await db.exec(ownership.slice(ownership.indexOf('CREATE OR REPLACE FUNCTION public.enforce_chatbot_ownership()'),
            ownership.indexOf('CREATE OR REPLACE FUNCTION public.cancel_chatbot_jobs_on_pause()')));
        for(const file of ['202612270002_studio_review','202612270003_veo_video_production']) await db.exec(readFileSync('supabase/migrations/'+file+'.sql','utf8'));
        const first=async (sql='SELECT * FROM veo_video_projects')=>(await db.query<any>(sql)).rows[0];
        await db.exec(`INSERT INTO veo_video_settings VALUES('${page}','${tenant}','${owner}',true,'pay','tip')`);
        expect((await first(`SELECT veo_intake_progress('${customer}') AS p`)).p.eligible).toBe(true);
        await db.exec('UPDATE chatbot_contact_states SET has_clear_request=true');
        expect((await first(`SELECT veo_intake_progress('${customer}') AS p`)).p.eligible).toBe(false);
        await db.exec(`UPDATE chatbot_contact_states SET studio_review='{"epoch":1,"phase":"review","id":"${project}",
            "script":"Hello","version":2,"request":"request","messageId":"sent"}'`);
        const approve=`UPDATE chatbot_contact_states SET status='stopped',stop_reason='details_collected',pause_kind='ready_for_team',
            studio_review=studio_review||'{"phase":"approved","approvalId":"in"}'::jsonb`;
        await db.exec('BEGIN;'+approve.replace('studio_review||',`studio_review||'{"script":"swapped"}'::jsonb||`));
        expect(await first()).toBeUndefined();
        await db.exec('ROLLBACK;'+approve+';'+approve);
        expect((await first('SELECT automation_epoch FROM chatbot_contact_states')).automation_epoch).toBe(2);
        expect((await db.query('SELECT * FROM veo_video_projects')).rows).toHaveLength(1);
        await db.exec(`SELECT veo_video_assign('${project}')`);
        expect((await first()).issue).toMatch(/available staff/);
        await db.exec(`INSERT INTO veo_intake_readiness VALUES('${other}','${tenant}','ready',now()+interval '1 hour',now()-interval '3 hours'),
            ('${staff}','${tenant}','ready',now()+interval '1 hour',now());
            SELECT veo_video_assign('${project}'); SELECT veo_video_assign('${project}')`);
        const assigned=await first();
        expect(assigned).toMatchObject({staff_id:staff,phase:'staff',script_version:2});
        expect((await first('SELECT * FROM veo_client_claims')).user_id).toBe(staff);
        const create=(who:string,data={})=>db.query('SELECT veo_video_order($1,$2,$3,$4)',[who,project,assigned.revision,JSON.stringify(data)]);
        await expect(create(other)).rejects.toThrow(/assignment/);
        await expect(create(staff,{order_id:id(22)})).rejects.toThrow(/Wrong order/);
        expect((await first('SELECT * FROM veo_video_assigned_projects')).id).toBe(project);
        await db.exec("UPDATE veo_client_claims SET released_at=now()");
        expect(await first('SELECT * FROM veo_video_assigned_projects')).toBeUndefined();
        await expect(create(staff)).rejects.toThrow(/assignment/);
        await db.exec("UPDATE veo_client_claims SET released_at=NULL,user_id='"+other+"'");
        expect(await first('SELECT * FROM veo_video_assigned_projects')).toBeUndefined();
        await db.exec("UPDATE veo_client_claims SET user_id='"+staff+"'");
        await create(staff);
        expect(await first()).toMatchObject({phase:'prepare',order_id:order,script:'Hello'});
        await expect(create(staff)).rejects.toThrow(/assignment/);
        expect((await first('SELECT * FROM chatbot_contact_states')).automation_epoch).toBe(3);
        expect((await first("SELECT has_table_privilege('anon','veo_video_projects','SELECT') AS leak")).leak).toBe(false);
        await db.exec(`
        ALTER TABLE veo_client_offers ADD id uuid, ADD created_at timestamptz;
        ALTER TABLE veo_accounts ADD parent_id uuid;
        CREATE TABLE veo_teams(id uuid,manager_id uuid,tenant_id uuid);
        CREATE TABLE veo_worker_mappings(user_id uuid,telegram_user_id bigint);
        CREATE TABLE veo_telegram_groups(tenant_id uuid,chat_id bigint,active boolean,intake_enabled boolean);
        CREATE TABLE veo_deal_reviews(id uuid,request_id uuid,tenant_id uuid,page_id uuid,contact_id uuid,seller_id uuid,
            receipt_kind text,deleted_at timestamptz,status text,order_id uuid,closed_deal_id uuid);
        CREATE TABLE veo_closed_deals(id uuid,order_id uuid,voided_at timestamptz);
        CREATE TABLE veo_order_facts(id uuid,tenant_id uuid,page_id uuid,contact_id uuid,seller_id uuid,total_minor bigint,paid_minor bigint,
            settlement_tolerance_minor bigint,done_at timestamptz,currency text);
        CREATE FUNCTION veo_telegram_destination(uuid,uuid,uuid) RETURNS jsonb LANGUAGE sql AS $$ SELECT '{"chat_id":-45}'::jsonb $$;
        CREATE FUNCTION veo_intake_can_offer(uuid,uuid,uuid) RETURNS boolean LANGUAGE sql AS $$SELECT true$$;
        CREATE FUNCTION veo_intake_action(uuid,text,jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$BEGIN
          INSERT INTO veo_client_offers(id,contact_id,status,expires_at,offered_to) VALUES(($3->>'request_id')::uuid,($3->>'contact_id')::uuid,'pending',now()+interval '15 minutes',($3->>'user_id')::uuid);
          RETURN '{}'::jsonb; END$$;
        CREATE FUNCTION veo_deal_review_access(uuid,uuid) RETURNS jsonb LANGUAGE sql AS $$SELECT '{}'::jsonb$$;
        CREATE FUNCTION veo_submit_deal_review(uuid,jsonb,uuid[]) RETURNS jsonb LANGUAGE plpgsql AS $$BEGIN
          INSERT INTO veo_deal_reviews VALUES('${id(16)}',($2->>'request_id')::uuid,'${tenant}','${page}','${customer}',$1,'closed',null,'pending',null,null);
          RETURN '{"id":"${id(16)}","status":"pending"}'::jsonb; END$$;`);
        await db.exec(readFileSync('supabase/migrations/202612280001_veo_hosted_studio.sql','utf8'));
        await db.exec(`
          UPDATE veo_video_projects SET phase='closed';
          DELETE FROM veo_client_claims;
          UPDATE veo_accounts SET parent_id='${owner}' WHERE user_id='${staff}';
          INSERT INTO veo_teams VALUES('${id(11)}','${owner}','${tenant}');
          INSERT INTO veo_worker_mappings VALUES('${staff}',123);
          INSERT INTO veo_telegram_groups VALUES('${tenant}',-45,true,true);
          UPDATE veo_intake_readiness SET status='ready' WHERE user_id='${staff}';
          INSERT INTO veo_video_projects(id,tenant_id,page_id,contact_id,script,script_version,details,state)
          VALUES('${id(10)}','${tenant}','${page}','${customer}','Copy',1,'{}','{"hosted":true,"approvalId":"in"}');
          SELECT veo_hosted_offer('${id(10)}');
        `);
        const current=()=>first("SELECT * FROM veo_video_projects WHERE phase<>'closed'");
        expect((await current()).phase).toBe('assign');
        expect((await first("SELECT * FROM veo_client_offers WHERE status='pending'")).offered_to).toBe(staff);
        expect(await first('SELECT * FROM veo_client_claims')).toBeUndefined();
        await db.exec(`INSERT INTO veo_client_claims VALUES('${customer}','${tenant}','${page}','${staff}',now(),null,null);
                       SELECT veo_hosted_offer('${id(10)}')`);
        expect((await current()).staff_id).toBe(staff);
        const notice=await first(`SELECT veo_video_notices('${tenant}',ARRAY['${page}'::uuid]) n`);
        expect(notice.n[0]).toMatchObject({telegram_user_id:123,chat_id:-45,phase:'staff'});
        const submit=(revision:number)=>first(`SELECT veo_submit_deal_review('${staff}',
            '{"contact_id":"${customer}","seller_id":"${staff}","receipt_kind":"closed","video_project_id":"${id(10)}",
            "video_revision":${revision},"request_id":"${id(15)}"}',array[]::uuid[]) r`);
        await expect(submit((await current()).revision)).rejects.toThrow(/Recheck/);
        expect(await first('SELECT * FROM veo_deal_reviews')).toBeUndefined();
        await db.exec(`UPDATE veo_video_projects SET phase='uploads',state=state||jsonb_build_object('snapshot','ok','checkedAt',now()) WHERE phase='staff'`);
        const rev=(await current()).revision;
        await expect(submit(rev-1)).rejects.toThrow(/Recheck/);
        expect((await submit(rev)).r.status).toBe('pending');
        expect((await submit(rev)).r.duplicate).toBe(true);
        expect((await current()).phase).toBe('submit');
        const auth=async()=>(await first(`SELECT veo_video_authority('${id(10)}',${(await current()).revision}) a`)).a;
        expect((await auth()).pending).toBe(true);
        await db.exec(`UPDATE veo_deal_reviews SET order_id='${order}',closed_deal_id='${id(12)}',status='approved';
            INSERT INTO veo_closed_deals VALUES('${id(12)}','${order}',null);
            INSERT INTO veo_order_facts VALUES('${order}','${tenant}','${page}','${customer}','${staff}',50000,10000,0,null,'PHP');`);
        expect(await auth()).toMatchObject({paid:false,order});
        await db.exec(`UPDATE veo_order_facts SET paid_minor=50000,done_at=now();`);
        expect((await auth()).paid).toBe(false);
        await db.exec(`INSERT INTO veo_deal_reviews VALUES('${id(17)}','${id(18)}','${tenant}','${page}','${customer}','${staff}','done',null,'approved','${order}',null)`);
        expect((await auth()).paid).toBe(true);
        await db.exec("UPDATE veo_deal_reviews SET deleted_at=now() WHERE receipt_kind='closed'");
        expect((await auth()).cancel).toBe(true);
        await db.exec(`UPDATE veo_video_projects SET state=state||'{"grantId":"writer"}' WHERE state->>'hosted'='true'`);
        expect(await first('SELECT id FROM veo_video_stale_inputs')).toBeUndefined();
        await db.exec("UPDATE veo_client_claims SET claimed_at=claimed_at+interval '1 second'");
        expect((await first('SELECT id FROM veo_video_stale_inputs')).id).toBe(id(10));
        expect(await first("SELECT id FROM veo_video_assigned_projects WHERE state->>'hosted'='true'")).toBeUndefined();
        await db.exec("UPDATE veo_client_claims SET released_at=now()");
        expect(await auth()).toBeNull();
    } finally {await db.close();}
},60000);
