// Use allocated bytes (including indexes) for the live tables. A row no
// longer present in these tables cannot contribute to the historical sample.
export function storageGate(value) {
    const used = Number(value);
    if (!Number.isSafeInteger(used) || used <= 0) return {ready:false,reason:'unknown_size'};
    return {ready:used < 400_000_000, appBudgetBytes:500_000_000, optionalWorkLimitBytes:400_000_000,
        budgetRemainingBytes:500_000_000-used, optionalWorkRemainingBytes:400_000_000-used};
}

// Comparing only the total can hide an incomplete batch offset by an
// unpublished copy. A batch must belong to exactly one directory entry.
export function matchingHistoryBatches(directory, stored) {
    const valid = rows => rows.every(({batch,n}) => typeof batch === 'string' && batch.length > 0 &&
        Number.isSafeInteger(n) && n > 0) && new Set(rows.map(r=>r.batch)).size === rows.length;
    if (directory.length !== stored.length || !valid(directory) || !valid(stored)) return false;
    const counts = new Map(stored.map(({batch,n})=>[batch,n]));
    return directory.every(({batch,n})=>counts.get(batch) === n);
}

export function projectHeadroom(value, daily) {
    const gate=storageGate(value);
    const days=daily.map(d=>Number(d.estimated_bytes));
    if (!gate.appBudgetBytes || days.some(d=>!Number.isSafeInteger(d)||d<0))
        return {...gate,ready:false,reason:'invalid_sample'};
    const active=days.filter(d=>d>0).sort((a,b)=>a-b);
    if (!active.length) return {...gate,sampleDays:0,forecastAvailable:false};
    const p90=active[Math.ceil(active.length*0.9)-1];
    const scenarios=[7,30].map(days=>{
        const additionalBytes=p90*days, projectedBytes=Number(value)+additionalBytes;
        return {days,additionalBytes,projectedBytes,
            reductionToBudgetBytes:Math.max(0,projectedBytes-gate.appBudgetBytes),
            reductionBelowOptionalLimitBytes:Math.max(0,projectedBytes-gate.optionalWorkLimitBytes+1)};
    });
    return {...gate,sampleDays:active.length,forecastAvailable:true,activeDayP90Bytes:p90,
        peakActiveDayBytes:active.at(-1),scenarios};
}

// Use the same physical-range approach as the archive estimator on small
// database tiers. Keep one read-only snapshot and never return row data.
export async function retainedGrowth(db) {
    const days=new Map();
    for(const [table,column] of [['public.veo_event_inbox','received_at'],
        ['app_private.veo_calendar_messages_compact','occurred_at'],['public.contacts','created_at']]) {
        const {blocks,bytes}=(await db.query(`SELECT ceil(pg_relation_size($1::regclass)::numeric/
            current_setting('block_size')::int) AS blocks,pg_total_relation_size($1::regclass) AS bytes`,[table])).rows[0];
        const counts=new Map();
        let total=0;
        for(let start=0;start<Number(blocks);start+=2048) {
            const rows=(await db.query(`SELECT CASE WHEN ${column} >= (current_date-45)::timestamptz
                AND ${column} < current_date::timestamptz THEN to_char(${column},'YYYY-MM-DD') END AS day,
                count(*)::int AS n FROM ${table} WHERE ctid >= $1::tid AND ctid < $2::tid GROUP BY 1`,
                ['('+start+',0)','('+(start+2048)+',0)'])).rows;
            for(const {day,n} of rows){
                total+=n;
                if(day)counts.set(day,(counts.get(day)||0)+n);
            }
        }
        for(const [day,n] of counts)days.set(day,(days.get(day)||0)+n*Number(bytes)/total);
    }
    return [...days].sort(([a],[b])=>a.localeCompare(b)).map(([day,n])=>({day,estimated_bytes:Math.ceil(n)}));
}
