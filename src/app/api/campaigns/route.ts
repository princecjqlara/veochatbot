import { NextRequest, NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { getSupabaseAdmin } from '@/lib/supabase';
import { PaginatedResponse, Campaign } from '@/types';
import { workspaceEnabled, workspaceScope } from '@/lib/veo-workspace';

// GET /api/campaigns - Get campaigns with pagination
export async function GET(request: NextRequest) {
    try {
        const session = await getServerSession(authOptions);

        if (!session?.user?.id) {
            return NextResponse.json(
                { error: 'Unauthorized', message: 'Please sign in' },
                { status: 401 }
            );
        }

        const searchParams = request.nextUrl.searchParams;
        const page = parseInt(searchParams.get('page') || '1');
        const pageSize = parseInt(searchParams.get('pageSize') || '25');
        const pageId = searchParams.get('pageId') || '';
        const dateFrom = searchParams.get('dateFrom') || '';
        const dateTo = searchParams.get('dateTo') || '';

        const supabase = getSupabaseAdmin();

        // Get user's accessible pages
        const { data: userPages } = await supabase
            .from('user_pages')
            .select('page_id')
            .eq('user_id', session.user.id);

        const scope = workspaceEnabled() ? await workspaceScope(session.user.id, request) : null;
        const accessiblePageIds = workspaceEnabled() ? scope?.page_ids || [] : userPages?.map(up => up.page_id) || [];

        if (accessiblePageIds.length === 0) {
            return NextResponse.json({
                items: [],
                page,
                pageSize,
                total: 0
            } as PaginatedResponse<Campaign>);
        }

        let query = supabase
            .from('campaigns')
            .select('*, pages(name)', { count: 'exact' })
            .in('page_id', accessiblePageIds)
            .order('created_at', { ascending: false });

        if (scope?.launch_at) query = query.gte('created_at', scope.launch_at);

        if (pageId && accessiblePageIds.includes(pageId)) {
            query = query.eq('page_id', pageId);
        }

        // Date range filter
        if (dateFrom) {
            query = query.gte('created_at', new Date(dateFrom).toISOString());
        }
        if (dateTo) {
            // Add one day to include the entire end date
            const endDate = new Date(dateTo);
            endDate.setDate(endDate.getDate() + 1);
            query = query.lt('created_at', endDate.toISOString());
        }

        // Apply pagination
        const from = (page - 1) * pageSize;
        const to = from + pageSize - 1;
        query = query.range(from, to);

        const { data: campaigns, error, count } = await query;

        if (error) throw error;

        return NextResponse.json({
            items: campaigns || [],
            page,
            pageSize,
            total: count || 0
        } as PaginatedResponse<Campaign>);
    } catch (error) {
        console.error('Error fetching campaigns:', error);
        return NextResponse.json(
            { error: 'Failed to fetch campaigns', message: (error as Error).message },
            { status: 500 }
        );
    }
}
export { retiredMessaging as POST, retiredMessaging as PUT, retiredMessaging as DELETE } from '@/lib/retired-messaging';
