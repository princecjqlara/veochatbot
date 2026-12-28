import {expect,test} from 'vitest';
import {openSchemaPeer} from './schema.mjs';
import {migrationSchema} from './schema-fixture.mjs';
import {installSchemaRules} from './schema-rules.mjs';

test('refuses external clients before attempting SQL',async()=>{
    let called=false;
    await expect(installSchemaRules({transaction(){called=true;}})).rejects.toThrow(/isolated/);
    expect(called).toBe(false);
});

test('checks normalized payment references by Page, order integrity, amounts and linked evidence', {timeout:60000},async()=>{
    const db=await openSchemaPeer(await migrationSchema());
    try {
        await db.exec(`
            ALTER TABLE veo_orders ADD COLUMN deal_mode text, ADD COLUMN settlement_tolerance_minor integer;
            CREATE TABLE contact_verified_payments(page_id uuid,reference text,amount_minor bigint,kind text,
                currency text,voided_at timestamptz)`);
        expect(await installSchemaRules(db)).toMatchObject({mode:true,settlement:true,legacy:true});
        await db.exec(`
            INSERT INTO users(id) VALUES (gen_random_uuid());
            INSERT INTO veo_tenants SELECT gen_random_uuid(),id,'Synthetic',null,now() FROM users;
            INSERT INTO veo_accounts SELECT owner_id,id,'owner',null,true FROM veo_tenants;
            INSERT INTO veo_teams(id,tenant_id,manager_id,name) SELECT gen_random_uuid(),id,owner_id,'T' FROM veo_tenants;
            INSERT INTO pages(id,fb_page_id,name,access_token,messaging_auto_tag_enabled,messaging_auto_tag_checked_at,
                messaging_auto_tag_attempted_at,veo_enabled,veo_tenant_id)
                SELECT gen_random_uuid(),n::text,'fixture','unused',false,now(),now(),true,id
                FROM veo_tenants CROSS JOIN generate_series(1,2) n;
            INSERT INTO contacts(id,page_id,psid,pipeline_stage,pipeline_stage_source,pipeline_stage_updated_at)
                SELECT gen_random_uuid(),id,'sample','new','system',now() FROM pages;
            INSERT INTO veo_orders(id,request_id,tenant_id,team_id,page_id,contact_id,seller_id,description,
                total_minor,currency,created_by,created_at,deal_mode,settlement_tolerance_minor)
                SELECT gen_random_uuid(),gen_random_uuid(),t.tenant_id,t.id,c.page_id,c.id,t.manager_id,
                    n::text,100,'PHP',t.manager_id,now(),'existing',0 FROM contacts c CROSS JOIN veo_teams t
                CROSS JOIN generate_series(1,2) n;
            INSERT INTO veo_payments(id,request_id,order_id,kind,amount_minor,reference,occurred_at,verified_by,created_at,page_id)
                SELECT gen_random_uuid(),gen_random_uuid(),id,'full',100,'  Sale01 ',now(),seller_id,now(),page_id
                FROM veo_orders WHERE description='1';
            INSERT INTO app_private.veo_calendar_messages_compact SELECT id,now(),'a'::bytea,'b'::bytea,false,false FROM pages;`);
        expect((await db.query('SELECT * FROM veo_payments')).rows).toHaveLength(2);
        await expect(db.exec(`INSERT INTO veo_payments(id,request_id,order_id,kind,amount_minor,reference,
            occurred_at,verified_by,created_at,page_id)
            SELECT gen_random_uuid(),gen_random_uuid(),id,'full',100,'sale01',now(),seller_id,now(),page_id
            FROM veo_orders WHERE description='2'`)).rejects.toMatchObject({code:'23505'});
        await expect(db.exec(`UPDATE veo_payments p SET reference=id::text,
            page_id=(SELECT id FROM pages WHERE id<>p.page_id)`)).rejects.toMatchObject({code:'23503'});
        for (const set of ["currency='php'","description=' '","deal_mode='standard'","total_minor=0",
            'total_minor=9000000000001','settlement_tolerance_minor=201'])
            await expect(db.exec('UPDATE veo_orders SET '+set)).rejects.toMatchObject({code:'23514'});
        for (const set of ["reference='  x  '","kind='unknown'",'amount_minor=0'])
            await expect(db.exec('UPDATE veo_payments SET '+set)).rejects.toMatchObject({code:'23514'});
        await expect(db.exec('UPDATE app_private.veo_calendar_messages_compact SET history_evidence=true'))
            .rejects.toMatchObject({code:'23514'});
        const legacy=`INSERT INTO contact_verified_payments SELECT id,'ABC',100,'full','PHP',null FROM pages`;
        await db.exec(legacy);
        await expect(db.exec(legacy)).rejects.toMatchObject({code:'23505'});
        await db.exec('UPDATE contact_verified_payments SET voided_at=now();'+legacy);
    } finally {await db.close();}
});
