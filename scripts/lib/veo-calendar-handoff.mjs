import assert from 'node:assert/strict';
import {digest} from './database-migration-safety.mjs';
import {SHARD_OWNER} from '../../src/lib/veo-shard-history.mjs';
import {storageJob} from './veo-paused-maintenance.mjs';

// An empty legacy payload has no reportable messages. Never infer a body
// from the calendar. Retain the entire surviving inbox record verbatim.
export const pick=`CREATE TEMP TABLE picked ON COMMIT DROP AS
 WITH window_rows AS MATERIALIZED (
   SELECT * FROM public.veo_event_inbox
   WHERE event_key>$2 AND status='done' AND last_error IS NULL AND lease_until IS NULL
     AND received_at<now()-interval '7 days' AND occurred_at<now()-interval '7 days'
   ORDER BY event_key LIMIT 12000
 )
 SELECT i.event_key, i.page_id, p.veo_tenant_id tenant, p.fb_page_id fb,c.message_id,
        i.payload='{}' cleared,
        CASE WHEN i.payload<>'{}' THEN NOT c.outbound AND
           coalesce(i.payload#>>'{entry,0,messaging,0,message,text}','')<>'' END evidence,
        row_to_json(i)::text line
 FROM window_rows i JOIN public.pages p ON p.id=i.page_id
 CROSS JOIN LATERAL (
   SELECT * FROM app_private.veo_calendar_messages_compact c WHERE c.page_id=i.page_id
    AND c.message_id=app_private.veo_calendar_pack_mid(split_part(i.event_key,':',3))
    AND c.history_number IS NULL AND NOT c.manual_source AND get_byte(c.message_id,0)=1
    AND c.occurred_at=i.occurred_at OFFSET 0
 ) c
 WHERE p.veo_enabled AND p.veo_tenant_id IS NOT NULL AND i.status='done'
 AND i.last_error IS NULL AND i.lease_until IS NULL AND i.received_at<now()-interval '7 days'
 AND i.occurred_at<now()-interval '7 days' AND pg_column_size(i.payload)<120000
 AND i.event_key=p.fb_page_id||':messaging:'||app_private.veo_calendar_unpack_mid(c.message_id)
 AND (i.payload='{}' OR (i.payload#>>'{entry,0,id}'=p.fb_page_id
    AND veo_routing.history_peer(i.payload)=app_private.veo_calendar_unpack_psid(c.client_psid)
    AND (i.payload#>>'{entry,0,messaging,0,sender,id}'=p.fb_page_id)=c.outbound
    AND jsonb_typeof(i.payload#>'{entry,0,messaging,0,message}')='object'
    AND i.payload#>>'{entry,0,messaging,0,message,mid}'=split_part(i.event_key,':',3)
    AND coalesce(jsonb_typeof(i.payload#>'{entry,0,messaging,0,message,text}'),'string')='string'))
 ORDER BY i.event_key LIMIT $1`;

export const controls=`SELECT count(*)::int pending,count(*) FILTER(WHERE last_error IS NOT NULL)::int errors,
 md5(string_agg(md5(row_to_json(i)::text),'' ORDER BY i.event_key COLLATE "C")) pending_signature,
 (SELECT count(*) FROM public.contacts) contacts,(SELECT count(*) FROM app_private.veo_calendar_messages_compact) calendar,
 (SELECT count(*) FROM public.veo_orders) orders,(SELECT count(*) FROM public.veo_payments) payments
 FROM public.veo_event_inbox i WHERE status<>'done'`;
export const idle=`SELECT NOT EXISTS(SELECT FROM veo_routing.pages WHERE route_writes)
 AND NOT EXISTS(SELECT FROM veo_routing.tickets)
 AND NOT EXISTS(SELECT FROM app_private.veo_event_archives WHERE state='staged')
 AND NOT EXISTS(SELECT FROM public.conversation_export_jobs WHERE status<>'completed')
 AND NOT EXISTS(SELECT FROM veo_routing.history h WHERE h.rows_verified<>(
    SELECT count(*) FROM veo_routing.offloaded o WHERE o.lane_id=h.lane_id))
 AND EXISTS(SELECT FROM veo_routing.destinations WHERE id=$1 AND NOT accepting)
 AND NOT EXISTS(SELECT FROM cron.job WHERE active AND (${storageJob}) IS NOT TRUE) ok`;

export function groupHistory(rows,codec){
    const groups=new Map();
    for(const r of rows){
        const list=groups.get(r.page_id)||[];
        list.push(r);
        groups.set(r.page_id,list);
    }
    for(const [page,list] of groups){
        const tenant=list[0].tenant,fb=list[0].fb;
        const hash=digest(JSON.stringify([SHARD_OWNER,tenant,page,fb,list.map(r=>digest(r.line))]));
        const batch=[hash.slice(0,8),hash.slice(8,12),'4'+hash.slice(13,16),'8'+hash.slice(17,20),hash.slice(20,32)].join('-');
        for(const r of list){
            assert(r.tenant===tenant && r.fb===fb && Buffer.byteLength(r.line)<250000);
            r.pointer={page,tenant,batch,owner:SHARD_OWNER,digest:digest(r.line)};
            r.id=codec.lookup(r.pointer,r.event_key);
        }
    }
    return [...groups.values()];
}

// Only publish after matching the restored row, calendar, Page, and all other
// replay registries under the same writer fence. No active lane changes.
export const fence=`LOCK TABLE public.veo_event_inbox,public.conversation_export_jobs,public.pages,
 app_private.veo_calendar_messages_compact,app_private.veo_event_archives,app_private.veo_event_archive_keys,
 veo_routing.pages,veo_routing.offloaded,veo_routing.tickets,veo_routing.messages,
 veo_routing.completed,veo_routing.calendar_batches IN SHARE ROW EXCLUSIVE MODE`;
export const link=`UPDATE app_private.veo_calendar_messages_compact c SET history_number=b.number,
 history_received=i.received_at,history_digest=sha256(convert_to(s.line,'UTF8')),history_evidence=s.evidence
 FROM pg_temp.picked s JOIN public.veo_event_inbox i USING(event_key,page_id)
 JOIN public.pages p ON p.id=s.page_id AND p.veo_enabled AND p.veo_tenant_id=s.tenant AND p.fb_page_id=s.fb
 JOIN veo_routing.calendar_batches b ON b.page_id=s.page_id AND b.batch=ANY($1::uuid[])
 WHERE c.page_id=s.page_id AND c.message_id=s.message_id AND c.occurred_at=i.occurred_at
 AND c.history_number IS NULL AND NOT c.manual_source
 AND (s.cleared OR (veo_routing.history_peer(i.payload)=app_private.veo_calendar_unpack_psid(c.client_psid)
     AND (i.payload#>>'{entry,0,messaging,0,sender,id}'=p.fb_page_id)=c.outbound))
 AND row_to_json(i)::text=s.line AND i.status='done' AND i.lease_until IS NULL AND i.last_error IS NULL
 AND NOT EXISTS(SELECT FROM veo_routing.offloaded WHERE event_key=s.event_key)
 AND NOT EXISTS(SELECT FROM veo_routing.messages WHERE event_key=s.event_key)
 AND NOT EXISTS(SELECT FROM veo_routing.completed WHERE event_key=app_private.veo_archive_key(s.event_key))
 AND NOT EXISTS(SELECT FROM app_private.veo_event_archive_keys WHERE event_key=app_private.veo_archive_key(s.event_key))`;
export const remove=`DELETE FROM public.veo_event_inbox i USING pg_temp.picked s,
 app_private.veo_calendar_messages_compact c
 WHERE c.page_id=s.page_id AND c.message_id=s.message_id AND c.history_number=ANY($1::integer[])
 AND i.event_key=s.event_key AND i.page_id=s.page_id AND i.status='done'
 AND i.last_error IS NULL AND i.lease_until IS NULL AND row_to_json(i)::text=s.line
 AND sha256(convert_to(s.line,'UTF8'))=c.history_digest`;
export const parity=`SELECT count(*)::int n FROM pg_temp.picked s JOIN veo_routing.calendar_records r
 ON r.page_id=s.page_id AND r.message_id=s.message_id AND r.event_key=s.event_key
 WHERE r.number=ANY($1::integer[]) AND r.route->>'digest'=encode(sha256(convert_to(s.line,'UTF8')),'hex')
 AND r.occurred_at=(s.line::json->>'occurred_at')::timestamptz AND r.received_at=(s.line::json->>'received_at')::timestamptz
 AND r.evidence IS NOT DISTINCT FROM s.evidence AND NOT EXISTS(SELECT FROM public.veo_event_inbox WHERE event_key=s.event_key)
 AND (s.cleared OR (r.mid=s.line::json#>>'{payload,entry,0,messaging,0,message,mid}'
 AND (CASE WHEN r.outbound THEN r.fb_page_id ELSE r.psid END)=s.line::json#>>'{payload,entry,0,messaging,0,sender,id}'
 AND (CASE WHEN r.outbound THEN r.psid ELSE r.fb_page_id END)=s.line::json#>>'{payload,entry,0,messaging,0,recipient,id}'))`;
