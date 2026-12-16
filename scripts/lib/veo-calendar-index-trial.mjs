// Only the nonunique lookup changes. The timed variant still requires
// every reader to filter by Page, including clients present on two Pages.
export const layouts = {
    current: ['(page_id,client_psid,outbound,occurred_at)'],
    timed: ['(client_psid,outbound,occurred_at)'],
    compact: ['(page_id,client_psid,outbound)'],
    split: ['(page_id,client_psid,occurred_at) WHERE NOT outbound','(page_id,client_psid) WHERE outbound']
};

export const responseFlags = `SELECT i.page_id,i.message_id,i.occurred_at,
    EXISTS (SELECT FROM pg_temp.cal_sample r WHERE r.page_id=i.page_id AND r.client_psid=i.client_psid
        AND r.outbound AND r.occurred_at>=i.occurred_at
        AND r.occurred_at<date_trunc('day',i.occurred_at)+interval '1 day') AS same_day,
    EXISTS (SELECT FROM pg_temp.cal_sample r WHERE r.page_id=i.page_id AND r.client_psid=i.client_psid
        AND r.outbound AND r.occurred_at>=i.occurred_at
        AND r.occurred_at<=i.occurred_at+interval '24 hours') AS within_day
    FROM pg_temp.cal_sample i WHERE NOT i.outbound`;

export const compareFlags = `WITH test AS MATERIALIZED (${responseFlags})
    SELECT count(*)::int AS inbound, count(*) FILTER(WHERE same_day)::int AS answered,
        count(*) FILTER(WHERE within_day)::int AS within24,
        NOT EXISTS ((TABLE test EXCEPT ALL TABLE pg_temp.cal_expect)
        UNION ALL (TABLE pg_temp.cal_expect EXCEPT ALL TABLE test)) AS identical FROM test`;

const focus = `(SELECT page_id FROM pg_temp.cal_focus)`;
const day = '(SELECT starts FROM pg_temp.cal_focus)';
const windowQuery=(before,after)=>`SELECT count(*)::int AS n,count(*) FILTER(WHERE same_day)::int AS answered
    FROM (${responseFlags} AND i.page_id=${focus}
        AND i.occurred_at>=${day}-interval '${before} days'
        AND i.occurred_at<${day}+interval '${after} days') f`;
export const queries = {
    day:windowQuery(0,1),
    week:windowQuery(3,4),
    staff:`SELECT count(*)::int n,bit_xor(hashtextextended(encode(m.message_id,'hex'),0)) AS checksum
        FROM pg_temp.cal_customers c JOIN pg_temp.cal_sample m ON m.page_id=c.page_id
        AND m.client_psid=c.client_psid AND NOT m.outbound
        AND m.occurred_at>=c.starts AND m.occurred_at<c.starts+interval '7 days'`,
    replies:`SELECT count(*)::int n,bit_xor(hashtextextended(encode(m.message_id,'hex'),0)) AS checksum
        FROM pg_temp.cal_customers c JOIN pg_temp.cal_sample m ON m.page_id=c.page_id
        AND m.client_psid=c.client_psid AND m.outbound
        AND m.occurred_at>=c.starts AND m.occurred_at<c.starts+interval '2 days'`,
    busiest:`SELECT count(*)::int n,bit_xor(hashtextextended(encode(m.message_id,'hex'),0)) AS checksum
        FROM pg_temp.cal_heavy h JOIN pg_temp.cal_sample m ON m.page_id=h.page_id
        AND m.client_psid=h.client_psid AND m.outbound
        AND m.occurred_at>=h.ends-interval '24 hours' AND m.occurred_at<=h.ends`
};
export const prepareCases = [
    'CREATE INDEX trial_date ON pg_temp.cal_sample(page_id,occurred_at) WHERE NOT outbound',
    'ANALYZE pg_temp.cal_sample',
    `CREATE TEMP TABLE cal_focus ON COMMIT DROP AS
        SELECT page_id,date_trunc('day',occurred_at) starts FROM pg_temp.cal_sample WHERE NOT outbound
        GROUP BY 1,2 ORDER BY count(*) DESC,1,2 LIMIT 1`,
    `CREATE TEMP TABLE cal_customers ON COMMIT DROP AS
        SELECT DISTINCT i.page_id,i.client_psid,f.starts FROM pg_temp.cal_sample i JOIN pg_temp.cal_focus f USING(page_id)
        WHERE NOT outbound AND i.occurred_at>=f.starts AND i.occurred_at<f.starts+interval '1 day'
        ORDER BY i.page_id,i.client_psid LIMIT 200`,
    `CREATE TEMP TABLE cal_heavy ON COMMIT DROP AS
        SELECT page_id,client_psid,max(occurred_at) AS ends FROM pg_temp.cal_sample WHERE outbound
        GROUP BY 1,2 ORDER BY count(*) DESC,1,2 LIMIT 20`,
    'ANALYZE pg_temp.cal_customers','ANALYZE pg_temp.cal_heavy'
];

export async function setTrialIndexes(db,layout) {
    for (const [n,spec] of layouts[layout].entries())
        await db.query('CREATE INDEX trial_lookup_'+n+' ON pg_temp.cal_sample '+spec);
}
export const trialSize = `SELECT sum(pg_relation_size(indexrelid))::int AS bytes,
    bool_and(indisready AND indisvalid AND indislive) AS valid,count(*)::int AS n FROM pg_index
    WHERE indrelid='pg_temp.cal_sample'::regclass AND indexrelid<>'pg_temp.trial_date'::regclass`;
