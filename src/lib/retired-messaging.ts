import { NextResponse } from 'next/server';

/** Retired send paths must never create a job, call Meta or access Supabase. */
export function retiredMessaging() {
    return NextResponse.json({
        code: 'BULK_MESSAGING_RETIRED',
        message: 'Bulk messaging has been removed. Open 7-day follow-ups to answer an individual inquiry.'
    }, { status: 410, headers: { 'Cache-Control': 'no-store' } });
}
