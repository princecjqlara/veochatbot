import { it, expect } from 'vitest';
import { openHistoryRehearsal } from './lib/veo-history-rehearsal.mjs';
import { encodeEventKey, sha256 } from '../src/lib/veo-event-archive-codec.mjs';

function sample(number, cleared = false) {
    const page_id = '11111111-1111-4111-8111-111111111111';
    const event_key = '123:messaging:mid.' + number;
    const time = '2026-12-01T00:00:00.000001Z';
    const payload = cleared ? {} : { entry: [{ messaging: [{
        sender: { id: '456' }, recipient: { id: '123' },
        message: { mid: 'mid.' + number, text: 'Kumusta 👋' }
    }] }] };
    const line = JSON.stringify({ page_id, event_key, occurred_at: time, received_at: time, status: 'done', payload });
    const raw = Buffer.from(line + '\n');
    return [{ archive_number: number, page_id, tenant_id: '22222222-2222-4222-8222-222222222222',
        row_count: 1, raw_bytes: raw.length, raw_sha256: sha256(raw),
        keys: [encodeEventKey(event_key).toString('hex')] }, [line]];
}

it('checks each verified manifest independently, including cleared payloads, and rejects divergent input', async () => {
    const local = await openHistoryRehearsal();
    try {
        for (const number of [1, 2, 3]) {
            const result = await local.verify(...sample(number, number === 2));
            expect(result.differences).toBe(0);
            expect(result.messages).toBe(number === 2 ? 0 : 1);
        }
        const [manifest, lines] = sample(4);
        await expect(local.verify(manifest, [lines[0] + ' '])).rejects.toThrow('verification failed');
    } finally {
        await local.close();
    }
}, 30000);
