import { describe, expect, it } from 'vitest';
import { VEO_FACEBOOK_APP_ID, VEO_PARTNER_FACEBOOK_APP_ID, facebookAppConfiguration, facebookClientIdStatus } from './facebook-app-config';

const withClientId = (value: string | undefined, run: () => void) => {
    const previous = process.env.FACEBOOK_CLIENT_ID;
    if (value === undefined) delete process.env.FACEBOOK_CLIENT_ID;
    else process.env.FACEBOOK_CLIENT_ID = value;
    try { run(); } finally {
        if (previous === undefined) delete process.env.FACEBOOK_CLIENT_ID;
        else process.env.FACEBOOK_CLIENT_ID = previous;
    }
};

describe('facebookClientIdStatus', () => {
    it('reports missing when no app ID is configured', () => {
        withClientId(undefined, () => {
            expect(facebookClientIdStatus()).toEqual({ status: 'missing', clientId: null });
        });
        expect(facebookClientIdStatus('')).toEqual({ status: 'missing', clientId: null });
        expect(facebookClientIdStatus('   ')).toEqual({ status: 'missing', clientId: null });
    });

    it('reports malformed for placeholder or non-numeric values', () => {
        for (const value of ['your-facebook-app-id', 'app', 'app-id', 'primary', 'NOT SET', 'undefined', `${VEO_FACEBOOK_APP_ID}|secret`]) {
            expect(facebookClientIdStatus(value).status).toBe('malformed');
        }
    });

    it('accepts the VEO primary app ID with surrounding whitespace trimmed', () => {
        expect(facebookClientIdStatus(` ${VEO_FACEBOOK_APP_ID} `)).toEqual({ status: 'valid_primary_app', clientId: VEO_FACEBOOK_APP_ID });
    });

    it('rejects the partner app ID as the primary VEO app', () => {
        const result = facebookClientIdStatus(VEO_PARTNER_FACEBOOK_APP_ID);
        expect(result.status).toBe('unexpected_primary_app');
        expect(result.clientId).toBe(VEO_PARTNER_FACEBOOK_APP_ID);
    });
});

describe('facebookAppConfiguration', () => {
    it('never exposes secrets or raw configured values for the valid VEO app', () => {
        withClientId(VEO_FACEBOOK_APP_ID, () => {
            const config = facebookAppConfiguration();
            expect(Object.values(config)).not.toContain(expect.stringMatching(/secret/i));
            expect(config).toMatchObject({
                status: 'valid_primary_app',
                client_id_set: true,
                client_id_numeric: true,
                client_id_matches_veo_primary: true,
                expected_primary_app_id: VEO_FACEBOOK_APP_ID,
                partner_app_is_separate: true,
            });
        });
    });

    it('marks a numeric but foreign app ID as unexpected without exposing it', () => {
        withClientId(VEO_PARTNER_FACEBOOK_APP_ID, () => {
            const config = facebookAppConfiguration();
            expect(config.status).toBe('unexpected_primary_app');
            expect(config.client_id_numeric).toBe(true);
            expect(config.client_id_matches_veo_primary).toBe(false);
        });
    });

    it('reports missing and malformed states safely', () => {
        withClientId(undefined, () => {
            expect(facebookAppConfiguration().status).toBe('missing');
            expect(facebookAppConfiguration().client_id_set).toBe(false);
        });
        withClientId('app-id', () => {
            expect(facebookAppConfiguration().status).toBe('malformed');
            expect(facebookAppConfiguration().client_id_numeric).toBe(false);
        });
    });
});
