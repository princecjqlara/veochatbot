// Build-time opt-ins for the owner dashboard. The server independently checks
// the same controls, session, ownership, tenant and Page before any transfer.
export function browserArchiveEnabled(calendar: boolean): boolean {
    return calendar
        ? process.env.NEXT_PUBLIC_VEO_CALENDAR_ARCHIVE_ENABLED === 'true'
        : process.env.NEXT_PUBLIC_VEO_BROWSER_EVENT_ARCHIVE_ENABLED === 'true';
}
