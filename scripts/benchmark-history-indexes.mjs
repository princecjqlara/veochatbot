import {PGlite} from '@electric-sql/pglite';
import assert from 'node:assert/strict';

// Synthetic, disposable, in memory only. No credentials or network calls.
const db=await PGlite.create();
const one=async sql=>(await db.query(sql)).rows[0];
const checks={
    day:"page_id=md5('3')::uuid AND NOT outbound AND occurred_at>='2026-11-12' AND occurred_at<'2026-11-13'",
    week:"page_id IN (md5('1')::uuid,md5('2')::uuid) AND occurred_at>='2026-11-10' AND occurred_at<'2026-11-17'",
    staff:"page_id=md5('3')::uuid AND client_psid IN (SELECT decode('01','hex')||int8send(n::bigint) FROM generate_series(3,5999,6)n) AND outbound AND occurred_at>='2026-11-12' AND occurred_at<'2026-11-16'"
};
const stats=[];
try {
    await db.exec(`SET timezone='UTC'; SET jit=off; SET work_mem='8MB';
    CREATE TABLE calendar(page_id uuid,occurred_at timestamptz,message_id bytea,client_psid bytea,
        outbound boolean,manual_source boolean,PRIMARY KEY(page_id,message_id));
    INSERT INTO calendar SELECT md5((n%6)::text)::uuid,
        '2026-11-01'::timestamptz+n*interval '8 seconds'-(n%13)*interval '7 minutes',
        decode('01','hex')||sha512(int8send(n::bigint)),decode('01','hex')||int8send((n%66000)::bigint),
        (n/6)%3=0,false FROM generate_series(1,441744) n;
    ANALYZE calendar`);
    for(const [variant,date,conversation] of [
        ['current','(page_id,occurred_at)','(page_id,client_psid,outbound,occurred_at)'],
        ['shorter_conversation','(page_id,occurred_at)','(page_id,client_psid,outbound)'],
        ['brin_date','USING brin(occurred_at) WITH(pages_per_range=32)','(page_id,client_psid,outbound,occurred_at)']
    ]) {
        const start=performance.now();
        await db.exec('CREATE INDEX by_date ON calendar '+date+'; CREATE INDEX by_person ON calendar '+conversation);
        const row={variant,build_ms:Math.round(performance.now()-start),...await one(`SELECT
            pg_relation_size('by_date')::int date_bytes,pg_relation_size('by_person')::int conversation_bytes,
            pg_total_relation_size('calendar')::int total_bytes`),reads:{}};
        for(const [name,where] of Object.entries(checks)) {
            const result=await one('SELECT count(*)::int n,bit_xor(hashtextextended(encode(message_id,\'hex\'),0))::text fingerprint FROM calendar WHERE '+where);
            assert(result.n>0);
            if(stats.length) assert.deepEqual(result,stats[0].reads[name].result);
            const times=[];
            for(let i=0;i<6;i++){
                const begin=performance.now();
                const answer=await one('SELECT count(*)::int n,max(occurred_at) FROM calendar WHERE '+where);
                assert.equal(answer.n,result.n);
                if(i) times.push(performance.now()-begin);
            }
            row.reads[name]={result,median_ms:Number(times.sort((a,b)=>a-b)[2].toFixed(2))};
        }
        stats.push(row);
        await db.exec('DROP INDEX by_date,by_person');
    }
    console.log(JSON.stringify({engine:'PGlite',records:441744,pages:6,variants:stats,peak_process_kib:process.resourceUsage().maxRSS},null,2));
} finally { await db.close(); }
