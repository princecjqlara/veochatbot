import { jaucianConnection, postJaucian } from '@/lib/jaucian-connection';
/** Deletion is persisted in the same transaction as the receipt tombstone.
 * Both interactive requests and the workspace worker can retry this outbox;
 * Jaucian deduplicates by submission and verifies the tombstone independently. */
export async function queueReceiptDeletions(db: any, submission?: string) {
    const bridge = jaucianConnection();
    if (!bridge) return { queued: 0, retry: true };
    let queued = 0, retry = false;
    try {
        let query = db.from('veo_receipt_deletion_outbox').select('submission_id').is('queued_at', null).order('created_at').limit(10);
        if (submission) query = query.eq('submission_id', submission);
        const rows = await query;
        if (rows.error) return { queued, retry: true };
        for (const row of rows.data || []) {
            try {
                const result = await postJaucian(bridge, { action: 'delete_receipt', submission_id: row.submission_id }, 10000);
                const body = await result.json();
                if (!result.ok || body.ok !== true || body.deletion_queued !== true) throw Error('Jaucian deletion queue unavailable');
                const saved = await db.from('veo_receipt_deletion_outbox').update({ queued_at: new Date().toISOString(), last_error: null }).eq('submission_id', row.submission_id);
                if (saved.error) throw Error('Deletion acknowledgment unavailable');
                queued++;
            } catch {
                retry = true;
                await db.from('veo_receipt_deletion_outbox').update({ last_error: 'Telegram removal pending; automatic retry scheduled' }).eq('submission_id', row.submission_id);
            }
        }
    } catch { retry = true; }
    return { queued, retry };
}
