import { NextResponse } from 'next/server';

export function rejectUnauthorizedCron(request: Request) {
    const secret = process.env.CRON_SECRET;
    if (!secret?.trim() || request.headers.get('authorization') !== 'Bearer ' + secret) {
        return NextResponse.json({ error: 'Unauthorized' }, {
            status: 401, headers: { 'Cache-Control': 'no-store' }
        });
    }
    return null;
}
