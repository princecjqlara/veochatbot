import { expect, it } from 'vitest';
import { GET, POST } from './route';

it('retires pages/[pageId]/contacts/tracked-bulk-message delivery without reading or queuing recipients', async () => {
    for (const handler of [GET, POST]) {
        const result = handler();
        expect(result.status).toBe(410);
        expect(await result.json()).toMatchObject({ code: 'BULK_MESSAGING_RETIRED' });
    }
});
