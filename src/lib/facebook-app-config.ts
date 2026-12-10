import { PageSetupError } from './veo-page-connections';

/** The primary Meta app used by the VEO workspace. Never use the partner app here. */
export const VEO_FACEBOOK_APP_ID = '1303511521581652';
export const VEO_PARTNER_FACEBOOK_APP_ID = '1350694239880908';

type FacebookAppStatus = 'missing' | 'malformed' | 'unexpected_primary_app' | 'valid_primary_app';

export function facebookClientIdStatus(value = process.env.FACEBOOK_CLIENT_ID): { status: FacebookAppStatus; clientId: string | null } {
    const clientId = value?.trim() || '';
    if (!clientId) return { status: 'missing', clientId: null };
    if (!/^\d+$/.test(clientId)) return { status: 'malformed', clientId: null };
    if (clientId !== VEO_FACEBOOK_APP_ID) return { status: 'unexpected_primary_app', clientId };
    return { status: 'valid_primary_app', clientId };
}

export function getVeoFacebookClientId(): string {
    const result = facebookClientIdStatus();
    if (result.status !== 'valid_primary_app') {
        throw new PageSetupError(
            `VEO Facebook OAuth is not configured with the primary app ID ${VEO_FACEBOOK_APP_ID}. Check FACEBOOK_CLIENT_ID; the separate partner app must not be used for VEO login.`,
            503,
            'FACEBOOK_APP_CONFIGURATION_INVALID'
        );
    }
    return result.clientId!;
}

export function facebookAppConfiguration() {
    const result = facebookClientIdStatus();
    return {
        status: result.status,
        client_id_set: result.status !== 'missing',
        client_id_numeric: result.status === 'valid_primary_app' || result.status === 'unexpected_primary_app',
        client_id_matches_veo_primary: result.status === 'valid_primary_app',
        expected_primary_app_id: VEO_FACEBOOK_APP_ID,
        partner_app_is_separate: true,
    };
}
