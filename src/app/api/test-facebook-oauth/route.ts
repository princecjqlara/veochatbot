import { NextRequest, NextResponse } from 'next/server';
import { authOptions } from '@/lib/auth';
import { getSessionFromRequest } from '@/lib/get-session';
import { facebookAppConfiguration } from '@/lib/facebook-app-config';

export const dynamic = 'force-dynamic';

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
            return NextResponse.json({ error: 'Facebook provider not found' }, { status: 500 });
        }

        const callbackUrl = `${process.env.NEXTAUTH_URL || 'NOT SET'}/api/auth/callback/facebook`;
        const redirectUrl = `${process.env.NEXTAUTH_URL || 'NOT SET'}/dashboard`;
        const appConfig = facebookAppConfiguration();

        return NextResponse.json({
            callback_url: callbackUrl,
            redirect_url: redirectUrl,
            app_configuration: appConfig,
            nextauth_url: process.env.NEXTAUTH_URL || 'NOT SET',
            config_check: {
                client_secret_set: !!process.env.FACEBOOK_CLIENT_SECRET,
                nextauth_url_set: !!process.env.NEXTAUTH_URL
            }
        });
    } catch (error) {
        return NextResponse.json({ 
            error: 'Failed to generate OAuth URL',
            details: (error as Error).message 
        }, { status: 500 });
    }
}


