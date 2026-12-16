import { expect, it } from 'vitest';
import { GET } from './route';

it('retires cron/campaign-scheduled delivery without reading or queuing recipients', async () => {
    for (const handler of [GET]) {
        const result = handler();
        expect(result.status).toBe(410);
        expect(await result.json()).toMatchObject({ code: 'BULK_MESSAGING_RETIRED' });
    }
});
