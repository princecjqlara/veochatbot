export const HINT_PATHS=['/api/cron/incentives','/api/cron/receipt-photos','/api/cron/workspace-events','/api/cron/chatbot','/api/cron/contact-profiles','/api/cron/messaging-auto-tag'];
/** Only a fresh, bounded, explicitly typed snapshot may suppress work.
 * Missing/failed probes restore ordinary scheduling, never invent empty work. */
export function workHints(payload,now=Date.now()) {
    const hint=payload?.scheduler_work,at=Date.parse(hint?.checked_at);
    if(hint?.version!==1||!Number.isFinite(at)||at>now+5000||now-at>=75000)return null;
    const ready={};for(const p of HINT_PATHS)if(typeof hint.ready?.[p]==='boolean')ready[p]=hint.ready[p];
    return {checkedAt:at,expiresAt:Math.min(at+75000,now+75000),ready};
}
export function workIsDue(state,path,now){
    const hint=state.workHints;
    return !HINT_PATHS.includes(path)||!hint||!Number.isFinite(hint.expiresAt)||hint.expiresAt<=now||
        !Number.isFinite(hint.checkedAt)||hint.checkedAt>now+5000||hint.expiresAt-hint.checkedAt>75000||hint.ready?.[path]!==false;
}
