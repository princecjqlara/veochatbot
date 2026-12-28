import assert from 'node:assert/strict';

// Explicit allowlist. Do not infer ownership of a whole table from a column name.
// The inquiry queue is counted here, orders and payments in the main projection.
const children = `
    ad_contact_sources ad_lead_stage_events app_private.contact_interaction_hourly_stats
    veo_video_projects ad_referral_events campaign_delivery_failures campaign_recipients
    chatbot_contact_states chatbot_continuation_reviews chatbot_follow_up_jobs
    chatbot_interruption_events chatbot_pricing_assignments chatbot_reply_events
    contact_bot_permission_events contact_conversation_metrics contact_conversion_cache
    contact_conversion_prediction_issues contact_profile_jobs contact_profile_messages
    contact_profile_snapshots contact_purchases contact_tags contact_verified_payments
    messenger_lead_stage_events outbound_message_events veo_business_orders veo_client_claims
    veo_client_offers veo_closed_deals veo_contact_demographics veo_contact_details
    veo_deal_review_photos veo_deal_reviews veo_facebook_checks veo_inquiry_history_jobs
    veo_intake_contacts veo_intake_dispatch veo_jev_reviews veo_order_drafts veo_receipts
    veo_source_jobs veo_source_reviews workflow_automation_states
`.trim().split(/\s+/);

// Each namespace has its own placement map and its own indivisible key.
const groups = {
    contact: children.map(name=>[name,name==='veo_intake_contacts'?'id':'contact_id']),
    document: [['chatbot_knowledge_chunks','document_id'],['chatbot_knowledge_documents','id']],
    page: ['ad_daily_spend',
        'chatbot_drive_files','veo_page_daily_capacity','veo_ad_spend_coverage',
        'ad_source_catalog'].map(name=>[name,'page_id']),
    staff: [['veo_daily_targets','user_id'],['veo_operating_quotas','user_id']],
    audit: [['veo_audit','id']],
    event: [['app_private.veo_event_archive_keys','event_key']]
};
export const scopes=Object.keys(groups);

function tableName(name) { return name.includes('.') ? name : 'public.'+name; }

// Only slot-level counts leave the read-only transaction, never identifiers.
export async function measureSupport(db){
    const result={};
    for (const [scope,tables] of Object.entries(groups)) {
        const terms=tables.map(([name,key],i)=>{
            const source=tableName(name);
            const keyed=scope==='contact' ? 'c.slot' :
                `get_byte(h,0)*4+(get_byte(h,1)>>6)`;
            const from=scope==='contact' ?
                `${source} t LEFT JOIN contact_slots c ON c.id=t.${key}` :
                `(SELECT sha256(convert_to('veo/keys/v1/${scope}/'||${key}::text,'UTF8')) h FROM ${source}) t`;
            return `SELECT ${i} AS idx,${keyed} slot,count(*)::int n FROM ${from} GROUP BY 2`;
        });
        const prefix=scope==='contact' ? `WITH contact_slots AS MATERIALIZED (
            SELECT c.id,veo_routing.slot(p.veo_tenant_id,c.page_id,c.psid) slot
            FROM public.contacts c LEFT JOIN public.pages p ON p.id=c.page_id)` : '';
        const {rows}=await db.query(prefix+' '+terms.join(' UNION ALL '));
        const sizes=await db.query(`SELECT pg_total_relation_size(t::regclass)::int bytes
            FROM unnest($1::text[]) WITH ORDINALITY AS names(t,i) ORDER BY i`,
            [tables.map(([n])=>tableName(n))]);
        result[scope]=allocate(sizes.rows,rows);
    }
    return result;
}

// Unknown links and empty relations retain their proportional allocation at the source.
export function allocate(sizes,rows){
    const byTable=sizes.map(()=>[]);
    for (const row of rows) {
        assert(Number.isSafeInteger(row.idx)&&byTable[row.idx]);
        byTable[row.idx].push(row);
    }
    const slots=Array.from({length:1024},(_,slot)=>({slot,n:0,bytes:0}));
    let unkeyed=0,retained=0;
    for (const [idx,items] of byTable.entries()){
        const {bytes}=sizes[idx];
        assert(Number.isSafeInteger(bytes)&&bytes>=0);
        const n=items.reduce((n,r)=>n+r.n,0);
        assert(Number.isSafeInteger(n*bytes));
        let seen=0,assigned=0,last=-1;
        for(const row of items.sort((a,b)=>a.slot-b.slot)){
            assert(Number.isSafeInteger(row.n)&&row.n>0);
            if(row.slot===null){unkeyed+=row.n;continue;}
            assert(Number.isInteger(row.slot)&&row.slot>last&&row.slot<slots.length);
            last=row.slot;
            seen+=row.n;
            const end=Math.floor(bytes*seen/n);
            slots[last].bytes+=end-assigned;
            slots[last].n+=row.n;
            assigned=end;
        }
        retained+=bytes-assigned;
    }
    return {tables:sizes.length,slots,unkeyed,retained};
}
