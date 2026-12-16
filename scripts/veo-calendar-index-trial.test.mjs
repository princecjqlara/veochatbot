import {it,expect} from 'vitest';
import {PGlite} from '@electric-sql/pglite';
import {layouts,responseFlags,compareFlags,prepareCases,queries,setTrialIndexes,trialSize} from './lib/veo-calendar-index-trial.mjs';

it('keeps exact Manila midnight and 24-hour boundaries, page and client scope across calendar indexes',async()=>{
    const db=await PGlite.create();
    const one=async(sql)=>(await db.query(sql)).rows[0];
    try {
        await db.exec(`BEGIN; SET LOCAL timezone='Asia/Manila';
            CREATE TEMP TABLE cal_sample(page_id int,client_psid bytea,message_id bytea,outbound bool,occurred_at timestamptz);
            INSERT INTO cal_sample VALUES
             (1,'a','in1',false,'2026-11-30 23:59:59.999999'),(1,'a','out1',true,'2026-12-01 00:00'),
             (1,'b','in2',false,'2026-11-30 11:00'),(1,'b','out2',true,'2026-12-01 11:00'),
             (1,'c','in3',false,'2026-11-30 11:00'),(1,'c','out3',true,'2026-12-01 11:00:00.000001'),
             (2,'c','out3',true,'2026-11-30 12:00'),
             (1,'d','in4',false,'2026-11-30 09:00'),(1,'d','out4',true,'2026-11-30 09:00'),
             (1,'e','in5',false,'2026-11-30 09:00'),(1,'e','out5',true,'2026-11-30 08:59')`);
        for(const sql of prepareCases)await db.query(sql);
        await db.query('CREATE TEMP TABLE cal_expect AS '+responseFlags);
        for(const layout of Object.keys(layouts)){
            await db.exec('SAVEPOINT trial');
            await setTrialIndexes(db,layout);
            expect(await one(trialSize)).toMatchObject({valid:true,n:layouts[layout].length});
            expect(await one(compareFlags)).toEqual({identical:true,inbound:5,answered:1,within24:3});
            for (const q of Object.values(queries))expect((await one(q)).n).toBeGreaterThan(0);
            await db.exec('ROLLBACK TO trial');
        }
        await db.exec("UPDATE cal_expect SET same_day=NOT same_day WHERE message_id IN ('in4','in5')");
        expect((await one(compareFlags)).identical).toBe(false);
        await db.exec('ROLLBACK');
        expect((await one("SELECT to_regclass('pg_temp.cal_sample') AS t")).t).toBeNull();
    } finally {await db.close();}
},40000);
