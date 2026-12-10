import { expect, it } from 'vitest';
import { GET, POST } from './route';

it('declines partner webhook verification and delivery', () => {
    expect(GET().status).toBe(410);
    expect(POST().status).toBe(410);
});
