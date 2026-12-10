import { NextRequest, NextResponse } from 'next/server';
import { authOptions } from '@/lib/auth';
import { getSessionFromRequest } from '@/lib/get-session';
import { facebookAppConfiguration } from '@/lib/facebook-app-config';

export const dynamic = 'force-dynamic';

// GET /api/check-oauth-config - Check OAuth configuration
export async function GET(request: NextRequest) {
    try {
        const session = await getSessionFromRequest(request);
        if (!session?.user?.id) {
            return NextResponse.json(
                { error: 'Unauthorized', message: 'Please sign in' },
                { status: 401 }
            );
        }

        const provider = authOptions.providers.find(p => p.id === 'facebook');
        
        if (!provider || provider.type !== 'oauth') {
            return NextResponse.json({ 
                error: 'Facebook provider not found',
                config: {
                    hasProvider: false
                }
            }, { status: 500 });
        }

        const nextAuthUrl = process.env.NEXTAUTH_URL || 'NOT SET';
        const callbackUrl = `${nextAuthUrl}/api/auth/callback/facebook`;
        const appConfig = facebookAppConfiguration();

        return NextResponse.json({
            success: true,
            config: {
                ...appConfig,
                client_secret_set: !!process.env.FACEBOOK_CLIENT_SECRET,
                nextauth_url_set: !!process.env.NEXTAUTH_URL,
                nextauth_url: nextAuthUrl,
                callback_url: callbackUrl,
                required_redirect_uri: callbackUrl,
                instructions: {
                    step1: 'Open the VEO Meta app settings, not the separate partner app.',
                    step2: 'Add this EXACT URL to Valid OAuth Redirect URIs:',
                    redirect_uri: callbackUrl,
                    step3: 'Confirm FACEBOOK_CLIENT_ID is the VEO primary app ID shown above.',
                    step4: 'Try signing in again'
                }
            }
        });
    } catch (error) {
        return NextResponse.json({ 
            error: 'Failed to check OAuth config',
            details: (error as Error).message 
        }, { status: 500 });
    }
}


