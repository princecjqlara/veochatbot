import { expect, it } from 'vitest';
import { POST } from './route';

it('retires campaigns/[campaignId]/send delivery without reading or queuing recipients', async () => {
    for (const handler of [POST]) {
        const result = handler();
        expect(result.status).toBe(410);
        expect(await result.json()).toMatchObject({ code: 'BULK_MESSAGING_RETIRED' });
    }
});
