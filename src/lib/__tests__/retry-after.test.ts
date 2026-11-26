import { expect, it } from 'vitest';
import { responseError, retryAfterMilliseconds } from '../retry-after';

it('reads provider seconds and dates, rejecting invalid or expired cooldowns', () => {
    const now = Date.parse('2026-11-24T00:00:00Z');
    expect(retryAfterMilliseconds('90', now)).toBe(90000);
    expect(retryAfterMilliseconds('Tue, 24 Nov 2026 00:02:00 GMT', now)).toBe(120000);
    for (const value of [null, '', 'invalid', '-1', 'Mon, 23 Nov 2026 00:00:00 GMT']) expect(retryAfterMilliseconds(value, now)).toBe(0);
    expect(responseError(new Response('', { status: 429, headers: { 'Retry-After': '90' } }), 'Busy')).toMatchObject({ status: 429, retryAfterMs: 90000 });
});
