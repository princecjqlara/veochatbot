import { describe, it, expect, vi } from 'vitest';
import { createCredentialReader } from './credentials.mjs';

describe('scheduler CLI credentials', () => {
    const now = () => 1_800_000_000_000;
    it('keeps valid and legacy credentials without starting a login command', async () => {
        for (const value of [{ token: 'legacy' }, { token: 'current', expiresAt: now() / 1000 + 3600 }]) {
            const renew = vi.fn(), read = vi.fn(async () => value);
            expect(await createCredentialReader({ read, renew, now })()).toBe(value.token);
            expect(renew).not.toHaveBeenCalled();
        }
    });
    it('renews expired credentials and ones approaching expiry before verification', async () => {
        for (const offset of [-3600, 30]) {
            let value = { token: 'expired', refreshToken: 'private-refresh', expiresAt: now() / 1000 + offset };
            const renew = vi.fn(async () => { value = { ...value, token: 'renewed', expiresAt: now() / 1000 + 3600 }; });
            expect(await createCredentialReader({ read: async () => value, renew, now })()).toBe('renewed');
            expect(renew).toHaveBeenCalledOnce();
        }
    });
    it('shares a pending renewal across simultaneous verification requests', async () => {
        let value = { token: 'expired', refreshToken: 'private-refresh', expiresAt: 1 };
        let complete;
        const renew = vi.fn(() => new Promise(resolve => { complete = () => { value = { ...value, token: 'new', expiresAt: now() / 1000 + 3600 }; resolve(); }; }));
        const credential = createCredentialReader({ read: async () => value, renew, now });
        const a = credential(), b = credential(); await vi.waitFor(() => expect(renew).toHaveBeenCalledOnce()); complete();
        expect(await Promise.all([a, b])).toEqual(['new', 'new']); expect(renew).toHaveBeenCalledOnce();
    });
    it('requires sign-in when an expired credential has no renewal token', async () => {
        const renew = vi.fn(), credential = createCredentialReader({ read: async () => ({ token: 'expired', expiresAt: 1 }), renew, now });
        await expect(credential()).rejects.toThrow('sign in again'); expect(renew).not.toHaveBeenCalled();
    });
    it('does not accept a failed or ineffective renewal and permits a later retry', async () => {
        const value = { token: 'expired', refreshToken: 'private-refresh', expiresAt: 1 };
        const renew = vi.fn().mockRejectedValueOnce(Error('Unavailable')).mockResolvedValue(undefined);
        const credential = createCredentialReader({ read: async () => value, renew, now });
        await expect(credential()).rejects.toThrow('Unavailable');
        await expect(credential()).rejects.toThrow('current credential'); expect(renew).toHaveBeenCalledTimes(2);
    });
    it('rejects malformed expiry information without silently trusting the token', async () => {
        await expect(createCredentialReader({ read: async () => ({ token: 'private', expiresAt: 'invalid' }), renew: vi.fn(), now })()).rejects.toThrow('expiry is invalid');
    });
});
