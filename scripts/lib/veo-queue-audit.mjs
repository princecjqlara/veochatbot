export async function queueAudit(db) {
    const blocks=Number((await db.query(`SELECT ceil(pg_relation_size('public.veo_event_inbox')::numeric/
        current_setting('block_size')::int) AS n`)).rows[0].n);
    if(!Number.isSafeInteger(blocks)||blocks<0||blocks>1000000) throw Error('Unexpected queue size');
    const totals=new Map();
    await db.query("SET LOCAL jit=off");
    for(let start=0;start<blocks;start+=2048){
        const groups=await db.query(`WITH q AS MATERIALIZED (
            SELECT status,occurred_at,attempts,last_error IS NOT NULL AS failed,
                CASE WHEN payload#>'{entry,0,changes}' IS NOT NULL THEN 'changes'
                WHEN public.veo_event_is_customer_message(payload) THEN 'customer'
                WHEN coalesce(payload#>'{entry,0,messaging,0,message}',payload#>'{entry,0,standby,0,message}') IS NOT NULL THEN 'other_message'
                ELSE 'other' END AS kind
            FROM public.veo_event_inbox WHERE ctid >= $1::tid AND ctid < $2::tid AND status<>'done'
        ) SELECT kind,status,count(*) AS rows,count(*) FILTER(WHERE failed) AS errors,
            count(*) FILTER(WHERE occurred_at<now()-interval '7 days') AS older_than_seven_days,
            count(*) FILTER(WHERE occurred_at>=now()-interval '7 days' AND occurred_at<now()-interval '24 hours') AS days_two_to_seven,
            count(*) FILTER(WHERE occurred_at>=now()-interval '24 hours' AND occurred_at<=now()) AS within_day,
            count(*) FILTER(WHERE occurred_at>now() OR occurred_at IS NULL) AS invalid_time,
            max(attempts) AS max_attempts FROM q GROUP BY 1,2`,['('+start+',0)','('+(start+2048)+',0)']);
        for(const {kind,status,max_attempts,...counts} of groups.rows){
            const key=kind+':'+status;
            const rec=totals.get(key)||{kind,status,max_attempts:0};
            rec.max_attempts=Math.max(rec.max_attempts,Number(max_attempts));
            for(const [k,v] of Object.entries(counts))rec[k]=(rec[k]||0)+Number(v);
            totals.set(key,rec);
        }
    }
    const result=[...totals.values()];
    if(result.some(r=>r.rows!==r.older_than_seven_days+r.days_two_to_seven+r.within_day+r.invalid_time))
        throw Error('Queue age counts differ');
    return result;
}
