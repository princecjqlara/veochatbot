import {pick,link,idle} from './veo-calendar-handoff.mjs';
import {storageJob} from './veo-paused-maintenance.mjs';

// Keep the paused transfer's identity, reconstruction and replay checks. For
// online batches re-check the installed age rule while holding the source lock.
function replaceOnce(source,pattern,next){
    const pieces=source.split(pattern);
    if(pieces.length!==2)throw Error('Review the changed handoff SQL');
    return pieces.join(next);
}
const age="received_at<now()-interval '7 days' AND occurred_at<now()-interval '7 days'";
// Ineligible recent customer messages must not consume the scan window.
export const recent=`received_at<now()-interval '6 hours' AND occurred_at<now()-interval '6 hours'
    AND (received_at<now()-interval '7 days' OR (attempts=0 AND conversation_key IS NULL
    AND payload#>>'{entry,0,messaging,0,message,is_echo}'='true'
    AND payload#>>'{entry,0,messaging,0,message,app_id}' IS NOT NULL))`;
const approved="(i.occurred_at<statement_timestamp()-interval '7 days' OR i.received_at>=statement_timestamp()-interval '7 days') AND app_private.veo_archive_age_ok(i)";
export const livePick=replaceOnce(replaceOnce(pick,age,recent),
    "i.received_at<now()-interval '7 days'\n AND i.occurred_at<now()-interval '7 days'",approved);
export const liveLink=replaceOnce(link,'AND row_to_json(i)::text=s.line','AND '+approved+' AND row_to_json(i)::text=s.line');
export const liveIdle=replaceOnce(idle,storageJob,`(${storageJob}) OR (jobname='veo-storage-watch-v1'
    AND command='SELECT veo_uptime.tick();' AND schedule='* * * * *' AND username=current_user AND database=current_database())`);
export const resumePick=replaceOnce(livePick,'event_key>$2','event_key=ANY($2::text[])');
export const checkIdle=`SELECT (${liveIdle}) AND NOT EXISTS(SELECT FROM app_private.veo_event_archive_control
    WHERE lease_until>clock_timestamp()) AND NOT EXISTS(SELECT FROM pg_index WHERE NOT indisvalid OR NOT indisready)
    AND EXISTS(SELECT FROM pg_trigger WHERE tgrelid='public.veo_event_inbox'::regclass AND tgname='require_route' AND tgenabled='O') ok`;

export function canRelieve(s){
    return s?.maintenance_healthy===true && s.metrics_fresh===true && s.resource_metrics_fresh===true &&
        s.resource_pressure===false && s.disk_available_bytes>900000000 &&
        s.resources?.memory_available_bytes>=110*1048576 && s.resources?.load_5m<1.25 &&
        Number.isSafeInteger(s.database_bytes) && s.database_bytes>0;
}
export function due(s) {
    return canRelieve(s) && (s.database_bytes>=330000000 ||
        (s.database_bytes>=300000000 && s.growth?.core?.week_at_risk===true));
}
