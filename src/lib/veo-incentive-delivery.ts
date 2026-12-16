import { jaucianConnection, postJaucian } from '@/lib/jaucian-connection';
export async function queueIncentiveNotices(db: any) {
    const bridge = jaucianConnection();
    if (!bridge) return { queued: 0, skipped: true, reason: 'jaucian_not_configured' };
    const rows = await db.from('veo_incentive_notices').select('id').is('queued_at', null).lte('next_attempt_at', new Date().toISOString()).order('created_at').limit(10);
    if (rows.error) throw Error('Incentive queue unavailable');
    let queued = 0;
    for (const row of rows.data || []) {
        await db.from('veo_incentive_notices').update({ next_attempt_at: new Date(Date.now() + 300000).toISOString() }).eq('id', row.id);
        try {
            const r = await postJaucian(bridge, { action: 'incentive', notice_id: row.id }, 10000);
            const body = await r.json();
            if (r.ok && body.ok === true) {
                const saved = await db.from('veo_incentive_notices').update({ queued_at: new Date().toISOString() }).eq('id', row.id);
                if (!saved.error) queued++;
            }
        } catch { /* Persisted notice is retried on the next scheduled run. */ }
    }
    return { queued };
}
