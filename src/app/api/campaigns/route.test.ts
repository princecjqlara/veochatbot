import { expect, it } from 'vitest';
import { POST, PUT, DELETE } from './route';

it('retires campaigns delivery without reading or queuing recipients', async () => {
    for (const handler of [POST, PUT, DELETE]) {
        const result = handler();
        expect(result.status).toBe(410);
        expect(await result.json()).toMatchObject({ code: 'BULK_MESSAGING_RETIRED' });
    }
});
