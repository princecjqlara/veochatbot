'use client';

import DirectImage from 'next/image';
import { useSession } from 'next-auth/react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState, useCallback, useRef } from 'react';
import {
    Search,
    Filter,
    RefreshCw,
    Trash2,
    Tag,
    Check,
    X,
    User,
    CheckSquare,
    Calendar,
    Download,
} from 'lucide-react';
import Pagination from '@/components/Pagination';
import LeadQualityBadge from '@/components/LeadQualityBadge';
import Modal from '@/components/Modal';
import { Contact, Tag as TagType, Page, PaginatedResponse } from '@/types';
import { createRequestGate } from '@/lib/request-gate';
import { createSearchSchedule } from '@/lib/search-schedule';
import { startAdaptivePolling } from '@/lib/adaptive-polling';
import { responseError } from '@/lib/retry-after';
import { loadTagOptions } from '@/lib/load-tag-options';
import { getSupabaseClient } from '@/lib/supabase';
import { subscribeLocalContactUpdates } from '@/lib/local-contact-events';
import { runContactSyncToCompletion } from '@/lib/contact-sync-client';
type DatePreset = 'today' | 'yesterday' | 'last7' | 'last30';
type DateFilterMode = 'include' | 'exclude';
const DATE_PRESETS: Array<{ value: DatePreset; label: string }> = [
    { value: 'today', label: 'Today' },
    { value: 'yesterday', label: 'Yesterday' },
    { value: 'last7', label: 'Last 7 days' },
    { value: 'last30', label: 'Last 30 days' }
];

function formatDateInputValue(date: Date): string {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
}

function getDatePresetRange(preset: DatePreset): { from: string; to: string } {
    const today = new Date();
    const from = new Date(today);
    const to = new Date(today);

    if (preset === 'yesterday') {
        from.setDate(today.getDate() - 1);
        to.setDate(today.getDate() - 1);
    } else if (preset === 'last7') {
        from.setDate(today.getDate() - 6);
    } else if (preset === 'last30') {
        from.setDate(today.getDate() - 29);
    }

    return {
        from: formatDateInputValue(from),
        to: formatDateInputValue(to)
    };
}

async function readApiResponse(response: Response) {
    const contentType = response.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
        return response.json();
    }

    const text = await response.text();
    return {
        message: text || `Request failed with status ${response.status}`
    };
}

export default function ContactsPage() {
    const router = useRouter();
    const { data: session } = useSession();
    const [pages, setPages] = useState<Page[]>([]);
    const [selectedPageId, setSelectedPageId] = useState<string | null>(null);
    const [contacts, setContacts] = useState<Contact[]>([]);
    const [showExtraColumns, setShowExtraColumns] = useState(false);
    const [tags, setTags] = useState<TagType[]>([]);
    const [tagsError, setTagsError] = useState(''), [contactsError, setContactsError] = useState(''), [tagVersion, setTagVersion] = useState(0);
    const [loading, setLoading] = useState(true);
    const [syncing, setSyncing] = useState(false);
    const [exportingConversations, setExportingConversations] = useState(false);

    // Pagination
    const [page, setPage] = useState(1);
    const [pageSize, setPageSize] = useState(25);
    const [total, setTotal] = useState(0);

    // Filters
    const [search, setSearch] = useState('');
    const [selectedTagFilters, setSelectedTagFilters] = useState<Set<string>>(new Set());
    const [excludedTagFilters, setExcludedTagFilters] = useState<Set<string>>(new Set());
    const [dateFrom, setDateFrom] = useState('');
    const [dateTo, setDateTo] = useState('');
    const [dateFilterMode, setDateFilterMode] = useState<DateFilterMode>('include');
    const [botFilter, setBotFilter] = useState('all');

    // Selection
    const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
    const [selectAllMode, setSelectAllMode] = useState(false);
    const [excludedIds, setExcludedIds] = useState<Set<string>>(new Set());

    // Modals
    const [showAddTagsModal, setShowAddTagsModal] = useState(false);
    const [showRemoveTagsModal, setShowRemoveTagsModal] = useState(false);
    const [showDeleteModal, setShowDeleteModal] = useState(false);

    // Action states
    const [selectedTagIds, setSelectedTagIds] = useState<Set<string>>(new Set());
    const [actionLoading, setActionLoading] = useState(false);
    const realtimeRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const realtimeFallbackStopRef = useRef<(() => void) | null>(null);
    const realtimeSubscribeTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const webhookRefreshAttemptedRef = useRef<Set<string>>(new Set());
    const contactsRequestGateRef = useRef(createRequestGate());
    const contactsAbortRef = useRef<AbortController | null>(null);
    const latestContactsFetch = useRef<(propagateError?: boolean) => Promise<void>>(async () => {});
    const searchSchedule = useRef(createSearchSchedule(''));
    const syncingRef = useRef(false);
    const activeDatePreset =
        DATE_PRESETS.find((preset) => {
            const range = getDatePresetRange(preset.value);
            return range.from === dateFrom && range.to === dateTo;
        })?.value || null;

    const applyDatePreset = (preset: DatePreset) => {
        const range = getDatePresetRange(preset);
        setDateFrom(range.from);
        setDateTo(range.to);
        setPage(1);
        clearSelection();
    };

    const clearDateFilter = () => {
        setDateFrom('');
        setDateTo('');
        setDateFilterMode('include');
        setPage(1);
        clearSelection();
    };

    useEffect(() => {
        fetchPages();
    }, []);

    useEffect(() => {
        if (!selectedPageId) return;
        const controller = new AbortController();setTags([]);setTagsError('');
        void loadTagOptions(selectedPageId, controller.signal).then(tags => { if (!controller.signal.aborted) setTags(tags); }).catch(error => { if (!controller.signal.aborted) setTagsError(error.message); });
        return () => controller.abort();
    }, [selectedPageId, tagVersion]);

    useEffect(() => {
        if (!selectedPageId) return;
        if (webhookRefreshAttemptedRef.current.has(selectedPageId)) return;

        webhookRefreshAttemptedRef.current.add(selectedPageId);

        const refreshWebhookSubscription = async () => {
            try {
                const response = await fetch(`/api/pages/${selectedPageId}/webhook`, {
                    method: 'POST'
                });

                if (!response.ok) {
                    const data = await response.json().catch(() => ({} as { message?: string }));
                    console.warn('[CONTACTS_WEBHOOK] Failed to refresh page webhook subscription', {
                        pageId: selectedPageId,
                        status: response.status,
                        message: data.message || null
                    });
                    return;
                }

                console.log('[CONTACTS_WEBHOOK] Page webhook subscription refreshed', {
                    pageId: selectedPageId
                });
            } catch (error) {
                console.warn('[CONTACTS_WEBHOOK] Error refreshing page webhook subscription', {
                    pageId: selectedPageId,
                    error: (error as Error).message
                });
            }
        };

        void refreshWebhookSubscription();
    }, [selectedPageId]);

    const fetchPages = async () => {
        try {
            const res = await fetch('/api/pages');
            const data = await res.json();
            setPages(data.pages || []);
            if (data.pages?.length > 0) {
                const requestedPage = new URLSearchParams(window.location.search).get('pageId');
                setSelectedPageId(data.pages.some((item: Page) => item.id === requestedPage) ? requestedPage! : data.pages[0].id);
            }
        } catch (error) {
            console.error('Error fetching pages:', error);
        }
    };

    const fetchContacts = useCallback(async ({ silent = false, propagateError = false }: { silent?: boolean; propagateError?: boolean } = {}) => {
        if (!selectedPageId) return;
        if (silent && syncingRef.current) return;
        if (silent && (document.hidden || contactsAbortRef.current)) return;
        contactsAbortRef.current?.abort();
        const controller = new AbortController();contactsAbortRef.current = controller;

        const requestToken = contactsRequestGateRef.current.next();

        if (!silent) {
            setLoading(true);
        }
        setContactsError('');
        try {
            const params = new URLSearchParams({
                page: page.toString(),
                pageSize: pageSize.toString(),
                includeCount: silent ? 'false' : 'true',
                includeControls: 'true',
                bot: botFilter,
                ...(search && { search }),
                ...(selectedTagFilters.size > 0 && { tagIds: [...selectedTagFilters].join(',') }),
                ...(excludedTagFilters.size > 0 && { excludeTagIds: [...excludedTagFilters].join(',') }),
                ...(dateFrom && { dateFrom }),
                ...(dateTo && { dateTo }),
                ...((dateFrom || dateTo) && { dateFilterMode })
            });

            const res = await fetch(`/api/pages/${selectedPageId}/contacts?${params}`, { signal: controller.signal, cache: 'no-store' });
            const data = await res.json() as Omit<PaginatedResponse<Contact>, 'total'> & { total?: number | null };

            if (!res.ok) {
                throw responseError(res, (data as { message?: string; error?: string }).message || (data as { error?: string }).error || `Failed to fetch contacts (${res.status})`);
            }

            if (controller.signal.aborted || !contactsRequestGateRef.current.isLatest(requestToken)) {
                return;
            }

            setContacts(data.items || []);
            if (typeof data.total === 'number') {
                setTotal(data.total);
            }
        } catch (error) {
            if (controller.signal.aborted || !contactsRequestGateRef.current.isLatest(requestToken)) {
                return;
            }
            console.error('Error fetching contacts:', error);
            setContactsError(error instanceof Error ? error.message : 'Contacts are unavailable. Refresh to retry.');
            if (propagateError) throw error;
        } finally {
            if (contactsAbortRef.current === controller) {
                contactsAbortRef.current = null;
                if (!silent && !controller.signal.aborted) setLoading(false);
            }
        }
    }, [selectedPageId, page, pageSize, search, selectedTagFilters, excludedTagFilters, dateFrom, dateTo, dateFilterMode, botFilter]);
    latestContactsFetch.current = (propagateError = false) => fetchContacts({ silent: true, propagateError });
    useEffect(() => {
        if (!selectedPageId) return;
        const gate = contactsRequestGateRef.current;
        gate.next();contactsAbortRef.current?.abort();contactsAbortRef.current = null;
        setLoading(true);
        const timer = setTimeout(() => void fetchContacts(), searchSchedule.current(search));
        return () => { clearTimeout(timer);gate.next();contactsAbortRef.current?.abort();contactsAbortRef.current = null; };
    }, [fetchContacts, search, selectedPageId]);

    useEffect(() => {
        if (!selectedPageId) return;

        if (process.env.NEXT_PUBLIC_VEO_LOCAL_TEST === 'true' || process.env.NEXT_PUBLIC_VEO_LOCAL_BACKEND === 'true') {
            return subscribeLocalContactUpdates(selectedPageId, () => void latestContactsFetch.current());
        }
        const supabase = getSupabaseClient();
        const stopFallbackPolling = () => {
            realtimeFallbackStopRef.current?.();
            realtimeFallbackStopRef.current = null;
        };

        const startFallbackPolling = () => {
            if (realtimeFallbackStopRef.current) {
                return;
            }

            realtimeFallbackStopRef.current = startAdaptivePolling(() => latestContactsFetch.current(true), {
                intervalMs: 30000, immediate: true
            });
        };

        realtimeSubscribeTimeoutRef.current = setTimeout(() => {
            console.warn('Realtime subscription not ready; enabling contacts refresh fallback.');
            startFallbackPolling();
        }, 30000);

        const channel = supabase
            .channel(`contacts-page-${selectedPageId}`)
            .on(
                'postgres_changes',
                {
                    event: '*',
                    schema: 'public',
                    table: 'contacts',
                    filter: `page_id=eq.${selectedPageId}`
                },
                (payload) => {
                    console.log('[CONTACTS_REALTIME] postgres_changes event received', {
                        pageId: selectedPageId,
                        eventType: payload.eventType,
                        table: payload.table,
                        schema: payload.schema
                    });

                    if (realtimeRefreshTimerRef.current) {
                        clearTimeout(realtimeRefreshTimerRef.current);
                    }

                    realtimeRefreshTimerRef.current = setTimeout(() => {
                        void latestContactsFetch.current();
                        realtimeRefreshTimerRef.current = null;
                    }, 250);
                }
            )
            .subscribe((status) => {
                console.log('[CONTACTS_REALTIME] subscription status', {
                    pageId: selectedPageId,
                    status
                });

                if (status === 'SUBSCRIBED') {
                    if (realtimeSubscribeTimeoutRef.current) {
                        clearTimeout(realtimeSubscribeTimeoutRef.current);
                        realtimeSubscribeTimeoutRef.current = null;
                    }
                    stopFallbackPolling();
                    return;
                }

                if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
                    startFallbackPolling();
                }
            });

        const onVisible = () => { if (!document.hidden && !realtimeFallbackStopRef.current) void latestContactsFetch.current(); };
        document.addEventListener('visibilitychange', onVisible);
        return () => {
            document.removeEventListener('visibilitychange', onVisible);
            if (realtimeRefreshTimerRef.current) {
                clearTimeout(realtimeRefreshTimerRef.current);
                realtimeRefreshTimerRef.current = null;
            }

            if (realtimeSubscribeTimeoutRef.current) {
                clearTimeout(realtimeSubscribeTimeoutRef.current);
                realtimeSubscribeTimeoutRef.current = null;
            }

            stopFallbackPolling();

            void supabase.removeChannel(channel);
        };
    }, [selectedPageId]);

    const fetchAllContactIds = async (): Promise<string[]> => {
        if (!selectedPageId) return [];

        try {
            let allIds: string[] = [];
            let currentPage = 1;
            const pageSize = 1000;
            let hasMore = true;



            while (hasMore) {
                const params = new URLSearchParams({
                    page: currentPage.toString(),
                    pageSize: pageSize.toString(),
                    sendable: 'true', // Only fetch contacts with valid PSIDs for messaging
                    bot: botFilter,
                    ...(search && { search }),
                    ...(selectedTagFilters.size > 0 && { tagIds: [...selectedTagFilters].join(',') }),
                    ...(excludedTagFilters.size > 0 && { excludeTagIds: [...excludedTagFilters].join(',') }),
                    ...(dateFrom && { dateFrom }),
                    ...(dateTo && { dateTo }),
                    ...((dateFrom || dateTo) && { dateFilterMode })
                });

                const res = await fetch(`/api/pages/${selectedPageId}/contacts?${params}`);
                const data: PaginatedResponse<Contact> = await res.json();



                if (data.items && data.items.length > 0) {
                    const pageIds = data.items.map(c => c.id);
                    allIds = [...allIds, ...pageIds];

                    if ((currentPage * pageSize) >= (data.total || 0) || data.items.length < pageSize) {
                        hasMore = false;
                    } else {
                        currentPage++;
                    }
                } else {
                    hasMore = false;
                }
            }

            const beforeExcludeCount = allIds.length;
            if (excludedIds.size > 0) {
                allIds = allIds.filter(id => !excludedIds.has(id));
            }



            return allIds;
        } catch (error) {
            console.error('Error fetching all contact IDs:', error);

            return [];
        }
    };

    const handleSync = async () => {
        if (!selectedPageId || syncing) return;

        setSyncing(true);
        syncingRef.current = true;
        try {
            const result = await runContactSyncToCompletion(selectedPageId, {
                workspace: !!session?.user.role,
                onProgress: ({ attempt, totalSynced, totalFailed, remainingPsids, cursor }) => {
                    if (remainingPsids.length > 0) {
                        console.warn(`Sync slice ${attempt} finished. Continuing ${remainingPsids.length} remaining contacts automatically.`);
                        return;
                    }

                    if (cursor) {
                        console.log(`Sync slice ${attempt} finished. Continuing with the next Facebook page: ${totalSynced} synced, ${totalFailed} failed.`);
                        return;
                    }

                    console.log(`Sync completed after ${attempt} slice(s): ${totalSynced} synced, ${totalFailed} failed.`);
                }
            });

            const data = {
                ...result.data,
                synced: result.totalSynced,
                failed: result.totalFailed
            };
            if (!result.completed) {
                throw new Error('Sync stopped before Facebook returned the final contacts page.');
            }
            if (data.success) {
                if (data.incremental) {
                    console.log(`✅ Incremental sync: ${data.synced} new/updated contacts synced${(data.restored || 0) > 0 ? `, ${data.restored} deleted contacts restored` : ''}`);
                } else {
                    console.log(`✅ Full sync: ${data.synced} contacts synced${(data.restored || 0) > 0 ? `, ${data.restored} deleted contacts restored` : ''}`);
                }
            }
            await fetchContacts();
        } catch (error) {
            console.error('Error syncing:', error);
            alert((error as Error).message || 'Contact sync failed.');
        } finally {
            syncingRef.current = false;
            setSyncing(false);
        }
    };

    const getSelectionCount = () => {
        if (selectAllMode) {
            return total - excludedIds.size;
        }
        return selectedIds.size;
    };

    const isSelected = (id: string) => {
        if (selectAllMode) {
            return !excludedIds.has(id);
        }
        return selectedIds.has(id);
    };

    const handleSelectAllOnPage = () => {
        if (selectAllMode) {
            setSelectAllMode(false);
            setExcludedIds(new Set());
            setSelectedIds(new Set());
        } else {
            const allOnPageSelected = contacts.every(c => selectedIds.has(c.id));
            if (allOnPageSelected) {
                const newSelected = new Set(selectedIds);
                contacts.forEach(c => newSelected.delete(c.id));
                setSelectedIds(newSelected);
            } else {
                const newSelected = new Set(selectedIds);
                contacts.forEach(c => newSelected.add(c.id));
                setSelectedIds(newSelected);
            }
        }
    };

    const handleSelectAllAcrossPages = () => {
        setSelectAllMode(true);
        setExcludedIds(new Set());
        setSelectedIds(new Set());
    };

    const handleSelect = (id: string) => {
        if (selectAllMode) {
            const newExcluded = new Set(excludedIds);
            if (newExcluded.has(id)) {
                newExcluded.delete(id);
            } else {
                newExcluded.add(id);
            }
            setExcludedIds(newExcluded);

            if (newExcluded.size >= total) {
                setSelectAllMode(false);
                setExcludedIds(new Set());
            }
        } else {
            const newSelected = new Set(selectedIds);
            if (newSelected.has(id)) {
                newSelected.delete(id);
            } else {
                newSelected.add(id);
            }
            setSelectedIds(newSelected);
        }
    };

    const clearSelection = () => {
        setSelectAllMode(false);
        setSelectedIds(new Set());
        setExcludedIds(new Set());
    };

    const getSelectedContactIds = async (): Promise<string[]> => {
        if (selectAllMode) {
            const allIds = await fetchAllContactIds();
            console.log(`📤 Select All Mode: Fetched ${allIds.length} contact IDs`);
            return allIds;
        }
        const selected = Array.from(selectedIds);
        console.log(`📤 Individual Selection: ${selected.length} contact IDs selected`);
        return selected;
    };

    const handleExportConversations = async () => {
        if (!selectedPageId || exportingConversations) return;

        setExportingConversations(true);
        try {
            const selectionCount = getSelectionCount();
            const selectedContactIdsForExport = selectionCount > 0
                ? await getSelectedContactIds()
                : [];
            if (selectionCount > 0 && selectedContactIdsForExport.length === 0) {
                throw new Error('Could not resolve the selected contacts. No conversations were exported; please retry.');
            }
            const response = await fetch(`/api/pages/${selectedPageId}/exports`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    scope: selectedContactIdsForExport.length > 0 ? 'selected' : 'all',
                    contactIds: selectedContactIdsForExport
                })
            });
            const data = await readApiResponse(response);
            if (!response.ok) throw new Error(data.message || 'Failed to queue the export');
            clearSelection();
            router.push('/dashboard/exports');
        } catch (error) {
            console.error('Error exporting conversations:', error);
            alert((error as Error).message || 'Failed to export conversations');
        } finally {
            setExportingConversations(false);
        }
    };

    const handleBulkAddTags = async () => {
        if (getSelectionCount() === 0 || selectedTagIds.size === 0) return;

        setActionLoading(true);
        try {
            const contactIds = await getSelectedContactIds();

            const response = await fetch(`/api/pages/${selectedPageId}/contacts/bulk-add-tags`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    contactIds,
                    tagIds: Array.from(selectedTagIds)
                })
            });
            const result = await response.json();
            if (!response.ok) throw new Error(result.message || result.error || 'Contact tag update failed');

            setShowAddTagsModal(false);
            setSelectedTagIds(new Set());
            clearSelection();
            await fetchContacts();
        } catch (error) {
            console.error('Error adding tags:', error);
            alert((error as Error).message || 'Contact tag update failed');
        } finally {
            setActionLoading(false);
        }
    };

    const handleBulkRemoveTags = async () => {
        if (getSelectionCount() === 0 || selectedTagIds.size === 0) return;

        setActionLoading(true);
        try {
            const contactIds = await getSelectedContactIds();

            const response = await fetch(`/api/pages/${selectedPageId}/contacts/bulk-remove-tags`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    contactIds,
                    tagIds: Array.from(selectedTagIds)
                })
            });
            const result = await response.json();
            if (!response.ok) throw new Error(result.message || result.error || 'Contact tag update failed');

            setShowRemoveTagsModal(false);
            setSelectedTagIds(new Set());
            clearSelection();
            await fetchContacts();
        } catch (error) {
            console.error('Error removing tags:', error);
            alert((error as Error).message || 'Contact tag update failed');
        } finally {
            setActionLoading(false);
        }
    };

    const handleBulkDelete = async () => {
        if (getSelectionCount() === 0) return;

        setActionLoading(true);
        try {
            const contactIds = await getSelectedContactIds();

            await fetch(`/api/pages/${selectedPageId}/contacts/bulk`, {
                method: 'DELETE',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ contactIds })
            });

            setShowDeleteModal(false);
            clearSelection();
            await fetchContacts();
        } catch (error) {
            console.error('Error deleting contacts:', error);
        } finally {
            setActionLoading(false);
        }
    };

    const toggleTagSelection = (tagId: string) => {
        const newSelected = new Set(selectedTagIds);
        if (newSelected.has(tagId)) {
            newSelected.delete(tagId);
        } else {
            newSelected.add(tagId);
        }
        setSelectedTagIds(newSelected);
    };

    const allOnPageSelected = contacts.length > 0 && contacts.every(c => isSelected(c.id));

    return (
        <div className="dashboard-page fade-in">
            {/* Header */}
            <div className="flex flex-col items-start justify-between gap-4 md:flex-row md:items-end">
                <div>
                    <h1 className="text-3xl font-bold tracking-tight mb-2">Contacts</h1>
                    <p className="max-w-2xl text-sm leading-6 text-slate-500">
                        Open a contact for their conversation, answers, payments and timeline
                    </p>
                </div>

                <div className="flex items-center gap-3 w-full md:w-auto">
                    <div className="relative flex-1 md:w-64">
                        <select
                            value={selectedPageId || ''}
                            onChange={(e) => {
                                setSelectedPageId(e.target.value);
                                setPage(1);
                                clearSelection();
                            }}
                            className="input-wireframe h-10 w-full"
                        >
                            {pages.map((p) => (
                                <option key={p.id} value={p.id}>
                                    {p.name}
                                </option>
                            ))}
                        </select>
                    </div>

                    <button
                        onClick={handleSync}
                        disabled={syncing}
                        className="btn-wireframe"
                    >
                        <RefreshCw className={`w-4 h-4 mr-2 ${syncing ? 'animate-spin' : ''}`} />
                        Sync
                    </button>

                    <button
                        onClick={handleExportConversations}
                        disabled={!selectedPageId || exportingConversations}
                        className="btn-wireframe"
                    >
                        <Download className={`w-4 h-4 mr-2 ${exportingConversations ? 'animate-pulse' : ''}`} />
                        {exportingConversations
                            ? 'Queuing…'
                            : getSelectionCount() > 0
                                ? `Export Selected (${getSelectionCount()})`
                                : 'Export CSV'}
                    </button>
                </div>
            </div>

            {/* Filters & Actions Bar */}
            {contactsError && <p role="alert" className="mb-3 border border-red-200 bg-red-50 p-3 text-sm">{contactsError}</p>}
            {tagsError && <p role="alert" className="mb-3 border border-amber-200 bg-amber-50 p-3 text-sm">{tagsError} <button type="button" className="underline" onClick={() => setTagVersion(v => v + 1)}>Refresh tags</button></p>}
            <div className="wireframe-card mb-6 p-4">
                <div className="flex flex-wrap items-center gap-4">
                    {/* Search */}
                    <div className="relative flex-1 min-w-[200px]">
                        <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
                        <input
                            type="text"
                            placeholder="SEARCH NAMES..."
                            value={search}
                            onChange={(e) => {
                                setSearch(e.target.value);
                                setPage(1);
                                clearSelection();
                            }}
                            className="input-wireframe pl-10"
                        />
                    </div>

                    <details className="w-full rounded-lg border border-gray-200 bg-gray-50 p-3">
                    <summary className="cursor-pointer text-sm font-semibold">More filters {(selectedTagFilters.size + excludedTagFilters.size > 0 || dateFrom || dateTo) && <span className="ml-2 rounded-full bg-black px-2 py-0.5 text-xs text-white">Active filters</span>}</summary>
                    <div className="mt-4 flex flex-wrap items-center gap-4">
                    {/* Include Tags Filter */}
                    <div className="flex items-center gap-2 flex-wrap">
                        <Filter className="w-4 h-4 flex-shrink-0" />
                        <span className="text-[10px] font-bold uppercase text-gray-500 flex-shrink-0">Include:</span>
                        {tags.map((tag) => {
                            const isActive = selectedTagFilters.has(tag.id);
                            return (
                                <button
                                    key={tag.id}
                                    onClick={() => {
                                        const next = new Set(selectedTagFilters);
                                        if (isActive) next.delete(tag.id); else next.add(tag.id);
                                        // Remove from exclude if being added to include
                                        if (!isActive) {
                                            const nextExcl = new Set(excludedTagFilters);
                                            nextExcl.delete(tag.id);
                                            setExcludedTagFilters(nextExcl);
                                        }
                                        setSelectedTagFilters(next);
                                        setPage(1);
                                        clearSelection();
                                    }}
                                    className={`text-[10px] font-bold uppercase px-2 py-0.5 border transition-colors ${isActive
                                        ? 'bg-black text-white border-black'
                                        : 'bg-white text-gray-600 border-gray-300 hover:border-black'
                                        }`}
                                    style={isActive ? { backgroundColor: tag.color, borderColor: tag.color } : {}}
                                >
                                    {tag.name}
                                </button>
                            );
                        })}
                        {selectedTagFilters.size > 0 && (
                            <button
                                onClick={() => { setSelectedTagFilters(new Set()); setPage(1); clearSelection(); }}
                                className="text-[10px] font-bold uppercase text-gray-400 hover:text-black underline px-1"
                            >
                                Clear
                            </button>
                        )}
                    </div>

                    {/* Exclude Tags Filter */}
                    <div className="flex items-center gap-2 flex-wrap">
                        <X className="w-4 h-4 flex-shrink-0 text-red-500" />
                        <span className="text-[10px] font-bold uppercase text-gray-500 flex-shrink-0">Exclude:</span>
                        {tags.map((tag) => {
                            const isActive = excludedTagFilters.has(tag.id);
                            return (
                                <button
                                    key={tag.id}
                                    onClick={() => {
                                        const next = new Set(excludedTagFilters);
                                        if (isActive) next.delete(tag.id); else next.add(tag.id);
                                        // Remove from include if being added to exclude
                                        if (!isActive) {
                                            const nextIncl = new Set(selectedTagFilters);
                                            nextIncl.delete(tag.id);
                                            setSelectedTagFilters(nextIncl);
                                        }
                                        setExcludedTagFilters(next);
                                        setPage(1);
                                        clearSelection();
                                    }}
                                    className={`text-[10px] font-bold uppercase px-2 py-0.5 border transition-colors ${isActive
                                        ? 'bg-red-600 text-white border-red-600 line-through'
                                        : 'bg-white text-gray-600 border-gray-300 hover:border-red-400'
                                        }`}
                                >
                                    {tag.name}
                                </button>
                            );
                        })}
                        {excludedTagFilters.size > 0 && (
                            <button
                                onClick={() => { setExcludedTagFilters(new Set()); setPage(1); clearSelection(); }}
                                className="text-[10px] font-bold uppercase text-gray-400 hover:text-black underline px-1"
                            >
                                Clear
                            </button>
                        )}
                    </div>

                    {/* Date Range Filter */}
                    <div className="flex items-center gap-2 flex-wrap">
                        <Calendar className="w-4 h-4 flex-shrink-0 text-gray-500" />
                        <span className="text-[10px] font-bold uppercase text-gray-500 flex-shrink-0">Date:</span>
                        <div className="flex items-center border border-gray-300">
                            <button
                                type="button"
                                onClick={() => { setDateFilterMode('include'); setPage(1); clearSelection(); }}
                                className={`text-[10px] font-bold uppercase px-2 py-0.5 transition-colors ${dateFilterMode === 'include'
                                    ? 'bg-black text-white'
                                    : 'bg-white text-gray-600 hover:bg-gray-50'
                                    }`}
                            >
                                Include
                            </button>
                            <button
                                type="button"
                                onClick={() => { setDateFilterMode('exclude'); setPage(1); clearSelection(); }}
                                className={`text-[10px] font-bold uppercase px-2 py-0.5 border-l border-gray-300 transition-colors ${dateFilterMode === 'exclude'
                                    ? 'bg-red-600 text-white'
                                    : 'bg-white text-gray-600 hover:bg-red-50'
                                    }`}
                            >
                                Exclude
                            </button>
                        </div>
                        <div className="flex items-center gap-1 flex-wrap">
                            {DATE_PRESETS.map((preset) => {
                                const isActive = activeDatePreset === preset.value;
                                return (
                                    <button
                                        key={preset.value}
                                        type="button"
                                        onClick={() => applyDatePreset(preset.value)}
                                        className={`text-[10px] font-bold uppercase px-2 py-0.5 border transition-colors ${isActive
                                            ? 'bg-black text-white border-black'
                                            : 'bg-white text-gray-600 border-gray-300 hover:border-black'
                                            }`}
                                    >
                                        {preset.label}
                                    </button>
                                );
                            })}
                        </div>
                        <input
                            type="date"
                            value={dateFrom}
                            onChange={(e) => { setDateFrom(e.target.value); setPage(1); clearSelection(); }}
                            className="input-wireframe text-[10px] h-7 px-1.5 w-[120px]"
                            placeholder="From"
                        />
                        <span className="text-[10px] text-gray-400">to</span>
                        <input
                            type="date"
                            value={dateTo}
                            onChange={(e) => { setDateTo(e.target.value); setPage(1); clearSelection(); }}
                            className="input-wireframe text-[10px] h-7 px-1.5 w-[120px]"
                            placeholder="To"
                        />
                        {(dateFrom || dateTo) && (
                            <button
                                onClick={clearDateFilter}
                                className="text-[10px] font-bold uppercase text-gray-400 hover:text-black underline px-1"
                            >
                                Clear
                            </button>
                        )}
                    </div>

                    </div>
                    </details>
                    {/* Bulk Actions */}
                    {getSelectionCount() > 0 && (
                        <div className="flex items-center gap-2 pl-4 border-l-2 border-black ml-2">
                            <span className="text-xs font-bold uppercase mr-2">
                                {selectAllMode ? (
                                    <span className="text-black">
                                        All {getSelectionCount()}
                                    </span>
                                ) : (
                                    `${getSelectionCount()} Selected`
                                )}
                            </span>
                            <button
                                onClick={clearSelection}
                                className="btn-ghost-wireframe text-xs uppercase font-bold px-2"
                            >
                                Clear
                            </button>
                            <div className="flex gap-2">
                                <button
                                    onClick={() => setShowAddTagsModal(true)}
                                    className="btn-wireframe py-1 px-3 text-xs h-8"
                                    title="Add Tags"
                                >
                                    <Tag className="w-3.5 h-3.5" />
                                </button>
                                <button
                                    onClick={() => setShowRemoveTagsModal(true)}
                                    className="btn-wireframe py-1 px-3 text-xs h-8"
                                    title="Remove Tags"
                                >
                                    <X className="w-3.5 h-3.5" />
                                </button>
                                <button
                                    onClick={() => setShowDeleteModal(true)}
                                    className="btn-wireframe py-1 px-3 text-xs h-8 border-red-600 hover:bg-red-50 text-red-600"
                                    title="Delete"
                                >
                                    <Trash2 className="w-3.5 h-3.5" />
                                </button>
                            </div>
                        </div>
                    )}
                </div>
            </div>

            {/* Select All Banner */}
            {selectedIds.size > 0 && !selectAllMode && total > contacts.length && (
                <div className="mb-6 p-3 border border-black bg-gray-50 flex items-center justify-between">
                    <span className="text-xs font-mono uppercase">
                        {selectedIds.size} contacts on this page selected.
                    </span>
                    <button
                        onClick={handleSelectAllAcrossPages}
                        className="btn-ghost-wireframe text-xs font-bold uppercase underline"
                    >
                        Select all {total} contacts
                    </button>
                </div>
            )}

            {selectAllMode && excludedIds.size > 0 && (
                <div className="mb-6 p-3 border border-yellow-500 bg-yellow-50">
                    <span className="text-xs font-mono uppercase text-yellow-900">
                        All contacts selected except {excludedIds.size} excluded.
                    </span>
                </div>
            )}

            <div className="border border-black p-3 mb-4 flex flex-wrap gap-3 items-center">
                <label className="text-sm">Contact bot switch <select aria-label="Contact bot filter" value={botFilter} onChange={e => { setBotFilter(e.target.value); setPage(1); clearSelection(); }} className="border border-black p-2 ml-2"><option value="all">All contacts</option><option value="on">Bot permission ON</option><option value="off">Bot permission OFF</option></select></label>
                <label className="ml-auto flex items-center gap-2 text-xs text-gray-600"><input type="checkbox" checked={showExtraColumns} onChange={event => setShowExtraColumns(event.target.checked)} />Show contact timing columns</label>
            </div>
            {/* Table */}
            <div className="overflow-x-auto border border-black mb-4">
                <table className="table-wireframe">
                    <thead>
                        <tr>
                            <th className="w-12">
                                <input
                                    type="checkbox"
                                    checked={allOnPageSelected}
                                    onChange={handleSelectAllOnPage}
                                    className="w-4 h-4 border border-black rounded-none focus:ring-0 text-black"
                                />
                            </th>
                            <th>Contact Name</th>
                            <th>Tags</th>
                            {showExtraColumns && <th>Best Time</th>}
                            <th>Last Active</th>
                            {showExtraColumns && <th>First Message</th>}
                            <th>Contact profile</th>
                        </tr>
                    </thead>
                    <tbody className="bg-white">
                        {loading ? (
                            <tr>
                                <td colSpan={showExtraColumns ? 7 : 5} className="text-center py-12">
                                    <div className="animate-spin w-8 h-8 border-2 border-black border-t-transparent rounded-full mx-auto" />
                                </td>
                            </tr>
                        ) : contacts.length === 0 ? (
                            <tr>
                                <td colSpan={showExtraColumns ? 7 : 5} className="text-center py-20">
                                    <User className="w-12 h-12 text-gray-300 mx-auto mb-4" />
                                    <p className="text-lg font-bold uppercase">No contacts found</p>
                                    <p className="font-mono text-xs text-gray-500 mt-2">
                                        Try syncing your page or adjusting filters.
                                    </p>
                                </td>
                            </tr>
                        ) : (
                            contacts.map((contact) => (
                                <tr key={contact.id} className={`hover:bg-gray-50 transition-colors ${isSelected(contact.id) ? 'bg-gray-50' : ''}`}>
                                    <td>
                                        <input
                                            type="checkbox"
                                            checked={isSelected(contact.id)}
                                            onChange={() => handleSelect(contact.id)}
                                            className="w-4 h-4 border border-black rounded-none focus:ring-0 text-black"
                                        />
                                    </td>
                                    <td>
                                        <div className="flex items-center gap-4">
                                            {contact.profile_pic ? (
                                                <DirectImage unoptimized
                                                    src={contact.profile_pic}
                                                    alt={contact.name || 'Contact'}
                                                    loading="lazy"
                                                    decoding="async"
                                                    width={40}
                                                    height={40}
                                                    className="h-10 w-10 rounded-full border border-slate-200 object-cover"
                                                />
                                            ) : (
                                                <div className="w-10 h-10 border border-black bg-gray-100 flex items-center justify-center">
                                                    <User className="w-5 h-5 text-gray-400" />
                                                </div>
                                            )}
                                            <div>
                                                <Link prefetch={false} href={`/dashboard/contacts/${contact.id}?pageId=${selectedPageId || contact.page_id}`} className="font-semibold text-sm text-blue-800 hover:underline">
                                                    {contact.name || 'Unnamed Contact'}
                                                </Link>
                                                <p className="font-mono text-xs text-gray-500">
                                                    ID: {contact.psid.slice(0, 8)}...
                                                </p>
                                                <div className="mt-2"><LeadQualityBadge stage={contact.pipeline_stage}/></div>
                                                <p className="mt-1 text-xs text-gray-500">{contact.pipeline_stage?.replaceAll('_', ' ')}</p>
                                            </div>
                                        </div>
                                    </td>
                                    <td>
                                        <div className="flex flex-wrap gap-2">
                                            {contact.tags?.slice(0, 3).map((tag) => (
                                                <div
                                                    key={tag.id}
                                                    className="flex items-center gap-2 border border-black bg-white px-2 py-1"
                                                >
                                                    <span
                                                        className="badge-wireframe"
                                                        style={{
                                                            backgroundColor: tag.color,
                                                            color: '#fff',
                                                            borderColor: 'black'
                                                        }}
                                                    >
                                                        {tag.name}
                                                    </span>
                                                    <span className="font-mono text-[10px] text-gray-500 whitespace-nowrap">
                                                        by {tag.tagged_by_name || 'unknown'}
                                                    </span>
                                                </div>
                                            ))}
                                            {(contact.tags?.length || 0) > 3 && (
                                                <span className="badge-wireframe bg-gray-100 text-black">
                                                    +{(contact.tags?.length || 0) - 3}
                                                </span>
                                            )}
                                        </div>
                                    </td>
                                    {showExtraColumns && <td>
                                        {contact.best_contact_hour !== null && contact.best_contact_hour !== undefined ? (
                                            <div className="flex flex-col gap-1">
                                                <div className="flex items-center gap-2 flex-wrap">
                                                    {(() => {
                                                        const hours = contact.best_contact_hours || [];
                                                        const displayHours = hours.slice(0, 3);

                                                        if (displayHours.length === 0) {
                                                            // Fallback to single hour display
                                                            const hour = contact.best_contact_hour;
                                                            const displayHour = hour === 0 ? 12 : hour > 12 ? hour - 12 : hour;
                                                            const ampm = hour < 12 ? 'AM' : 'PM';
                                                            return <span className="font-mono text-xs">{displayHour}:00 {ampm}</span>;
                                                        }

                                                        return displayHours.map((h, idx) => {
                                                            const displayHour = h.hour === 0 ? 12 : h.hour > 12 ? h.hour - 12 : h.hour;
                                                            const ampm = h.hour < 12 ? 'AM' : 'PM';
                                                            return (
                                                                <span
                                                                    key={h.hour}
                                                                    className={`font-mono text-xs px-1.5 py-0.5 border ${idx === 0 ? 'bg-black text-white border-black font-bold' : 'bg-gray-100 border-gray-300'}`}
                                                                    title={`${h.count} messages at this time`}
                                                                >
                                                                    {displayHour}{ampm.toLowerCase()} ({h.count})
                                                                </span>
                                                            );
                                                        });
                                                    })()}
                                                </div>
                                                <div className="flex items-center gap-2">
                                                    <span className={`text-[10px] px-1.5 py-0.5 border font-bold uppercase ${contact.best_contact_confidence === 'high' ? 'bg-green-100 border-green-500 text-green-700' :
                                                        contact.best_contact_confidence === 'medium' ? 'bg-yellow-100 border-yellow-500 text-yellow-700' :
                                                            contact.best_contact_confidence === 'inferred' ? 'bg-blue-100 border-blue-500 text-blue-700' :
                                                                contact.best_contact_confidence === 'low' ? 'bg-gray-100 border-gray-400 text-gray-600' :
                                                                    'bg-gray-50 border-gray-300 text-gray-400'
                                                        }`}>
                                                        {contact.best_contact_confidence || 'none'}
                                                    </span>
                                                    {(contact.interaction_count ?? 0) > 0 && (
                                                        <span className="text-[10px] text-gray-400 font-mono">
                                                            {contact.interaction_count} msgs
                                                        </span>
                                                    )}
                                                </div>
                                            </div>
                                        ) : (
                                            <span className="font-mono text-xs text-gray-400">—</span>
                                        )}
                                    </td>}
                                    <td className="font-mono text-xs text-gray-500">
                                        {contact.last_interaction_at
                                            ? new Date(contact.last_interaction_at).toLocaleDateString()
                                            : 'NEVER'}
                                    </td>
                                    {showExtraColumns && <td className="font-mono text-xs text-gray-500">
                                        <div className="flex items-center gap-1">
                                            <Calendar className="w-3 h-3 text-gray-400" />
                                            {contact.first_interaction_at
                                                ? new Date(contact.first_interaction_at).toLocaleDateString()
                                                : contact.created_at
                                                    ? new Date(contact.created_at).toLocaleDateString()
                                                    : '—'}
                                        </div>
                                    </td>}
                                    <td><Link prefetch={false} href={`/dashboard/contacts/${contact.id}?pageId=${selectedPageId || contact.page_id}`} className="inline-block rounded-lg border border-gray-300 px-3 py-2 text-xs font-semibold hover:bg-gray-50">View profile</Link><p className="mt-2 text-[11px] text-gray-500">Bot permission {contact.chatbot_enabled === false ? 'off' : 'on'}</p></td>
                                </tr>
                            ))
                        )}
                    </tbody>
                </table>
            </div>

            {/* Pagination */}
            <div className="border border-black bg-white p-4">
                <Pagination
                    page={page}
                    pageSize={pageSize}
                    total={total}
                    onPageChange={setPage}
                    onPageSizeChange={(size) => {
                        setPageSize(size);
                        setPage(1);
                    }}
                />
            </div>

            {/* Use same Modal structure as Tags page but updated content */}

            {/* Add Tags Modal */}
            <Modal
                isOpen={showAddTagsModal}
                onClose={() => {
                    setShowAddTagsModal(false);
                    setSelectedTagIds(new Set());
                }}
                title="Add Tags"
            >
                <div className="space-y-4">
                    <p className="font-mono text-sm text-gray-500 mb-4">
                        Select tags to add to <span className="font-bold text-black">{getSelectionCount()}</span> contacts.
                    </p>
                    <div className="max-h-64 overflow-y-auto border border-black p-2 space-y-1">
                        {tags.filter(tag => !session?.user.role || !tag.is_default && !tag.system_key).map((tag) => (
                            <button
                                key={tag.id}
                                onClick={() => toggleTagSelection(tag.id)}
                                className={`w-full flex items-center justify-between p-3 border border-transparent hover:bg-gray-50 transition-colors ${selectedTagIds.has(tag.id)
                                    ? 'bg-gray-100 border-black'
                                    : ''
                                    }`}
                            >
                                <span className="flex items-center gap-3">
                                    <span
                                        className="w-3 h-3 border border-black"
                                        style={{ backgroundColor: tag.color }}
                                    ></span>
                                    <span className="font-bold uppercase text-sm">{tag.name}</span>
                                </span>
                                {selectedTagIds.has(tag.id) && (
                                    <Check className="w-4 h-4 text-black" />
                                )}
                            </button>
                        ))}
                    </div>
                    <div className="flex justify-end gap-3 pt-4 border-t border-black">
                        <button
                            onClick={() => setShowAddTagsModal(false)}
                            className="btn-wireframe bg-white"
                        >
                            Cancel
                        </button>
                        <button
                            onClick={handleBulkAddTags}
                            disabled={selectedTagIds.size === 0 || actionLoading}
                            className="btn-wireframe bg-black text-white hover:bg-gray-800"
                        >
                            {actionLoading ? 'Adding...' : 'Apply Tags'}
                        </button>
                    </div>
                </div>
            </Modal>

            {/* Remove Tags Modal */}
            <Modal
                isOpen={showRemoveTagsModal}
                onClose={() => {
                    setShowRemoveTagsModal(false);
                    setSelectedTagIds(new Set());
                }}
                title="Remove Tags"
            >
                <div className="space-y-4">
                    <p className="font-mono text-sm text-gray-500 mb-4">
                        Select tags to remove from <span className="font-bold text-black">{getSelectionCount()}</span> contacts.
                    </p>
                    <div className="max-h-64 overflow-y-auto border border-black p-2 space-y-1">
                        {tags.filter(tag => !session?.user.role || !tag.is_default && !tag.system_key).map((tag) => (
                            <button
                                key={tag.id}
                                onClick={() => toggleTagSelection(tag.id)}
                                className={`w-full flex items-center justify-between p-3 border border-transparent hover:bg-gray-50 transition-colors ${selectedTagIds.has(tag.id)
                                    ? 'bg-red-50 border-red-200'
                                    : ''
                                    }`}
                            >
                                <span className="flex items-center gap-3">
                                    <span
                                        className="w-3 h-3 border border-black"
                                        style={{ backgroundColor: tag.color }}
                                    ></span>
                                    <span className="font-bold uppercase text-sm">{tag.name}</span>
                                </span>
                                {selectedTagIds.has(tag.id) && (
                                    <X className="w-4 h-4 text-red-500" />
                                )}
                            </button>
                        ))}
                    </div>
                    <div className="flex justify-end gap-3 pt-4 border-t border-black">
                        <button
                            onClick={() => setShowRemoveTagsModal(false)}
                            className="btn-wireframe bg-white"
                        >
                            Cancel
                        </button>
                        <button
                            onClick={handleBulkRemoveTags}
                            disabled={selectedTagIds.size === 0 || actionLoading}
                            className="btn-wireframe bg-red-600 text-white border-red-600 hover:bg-red-700"
                        >
                            {actionLoading ? 'Removing...' : 'Remove Tags'}
                        </button>
                    </div>
                </div>
            </Modal>

            {/* Delete Modal */}
            <Modal
                isOpen={showDeleteModal}
                onClose={() => setShowDeleteModal(false)}
                title="Delete Contacts"
            >
                <p className="text-gray-600 mb-6 font-mono text-sm">
                    Are you sure you want to delete <span className="font-bold text-black">{getSelectionCount()} contacts</span>?
                    This action cannot be undone.
                </p>
                <div className="flex justify-end gap-3 pt-4 border-t border-black">
                    <button
                        onClick={() => setShowDeleteModal(false)}
                        className="btn-wireframe bg-white"
                    >
                        Cancel
                    </button>
                    <button
                        onClick={handleBulkDelete}
                        disabled={actionLoading}
                        className="btn-wireframe bg-red-600 text-white border-red-600 hover:bg-red-700"
                    >
                        {actionLoading ? 'Deleting...' : 'Delete Contacts'}
                    </button>
                </div>
            </Modal>
        </div>
    );
}
