import {expect,it} from 'vitest';
import {PGlite} from '@electric-sql/pglite';
import {queueAudit} from './lib/veo-queue-audit.mjs';

it('separates queue age bands, omits done events and keeps payloads out of the report',async()=>{
    const db=await PGlite.create();
    try {
        await db.exec(`CREATE TABLE veo_event_inbox(status text,occurred_at timestamptz,attempts int,last_error text,payload jsonb);
            CREATE FUNCTION veo_event_is_customer_message(body jsonb) RETURNS boolean LANGUAGE sql AS $$
                SELECT body->>'kind'='customer'
            $$;
            BEGIN;
            INSERT INTO veo_event_inbox VALUES
                ('queued',now()-interval '8 days',390,'private','{"kind":"customer"}'),
                ('queued',now()-interval '7 days',1,null,'{"kind":"customer"}'),
                ('queued',now()-interval '24 hours',0,null,'{"kind":"customer"}'),
                ('queued',null,0,null,'{"kind":"customer"}'),
                ('queued',now()+interval '1 hour',0,null,'{"kind":"customer"}'),
                ('done',now(),1,null,'{"kind":"customer"}'),
                ('processing',now(),1,null,'{"entry":[{"standby":[{"message":{"text":"private"}}]}]}');`);
        const rows=await queueAudit(db);
        expect(rows).toHaveLength(2);
        expect(rows).toContainEqual({kind:'customer',status:'queued',rows:5,errors:1,max_attempts:390,
            older_than_seven_days:1,days_two_to_seven:1,within_day:1,invalid_time:2});
        expect(rows).toContainEqual(expect.objectContaining({kind:'other_message',status:'processing',rows:1}));
        expect(JSON.stringify(rows)).not.toContain('private');
        await db.exec('ROLLBACK');
    } finally {await db.close();}
},30000);

it('merges disjoint block ranges and rejects inconsistent counts',async()=>{
    const ranges=[];
    const group={status:'queued',kind:'customer',rows:'1',errors:'1',within_day:'1',
        older_than_seven_days:'0',days_two_to_seven:'0',invalid_time:'0'};
    const db={query:async(sql,args)=>{
        if(!args) return {rows:[{n:'2049'}]};
        ranges.push(args);
        return {rows:[{...group,max_attempts:ranges.length===1?390:1}]};
    }};
    expect(await queueAudit(db)).toEqual([expect.objectContaining({rows:2,errors:2,within_day:2,max_attempts:390})]);
    expect(ranges).toEqual([['(0,0)','(2048,0)'],['(2048,0)','(4096,0)']]);
    group.rows='2';
    await expect(queueAudit(db)).rejects.toThrow('Queue age counts differ');
});
