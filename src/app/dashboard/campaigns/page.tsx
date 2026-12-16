import { redirect } from 'next/navigation';

// Existing bookmarks lead to the individual reply queue.
export default function CampaignsPage() {
    redirect('/dashboard/7-day-contacts');
}
