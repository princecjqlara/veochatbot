import { peerMapDigest, type PeerClients } from './veo-peer-clients';

export type PeerReportScope = { actor: string; tenant: string; pages: readonly string[]; day: string };
type ContactMessages = {
    page: string; psid: string; first_at: string; last_at: string;
    inbound: number; outbound: number; messages: number;
};
const peers = [1, 2, 3] as const;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const totals = () => ({ contacts: 0, messages: 0, inbound: 0, outbound: 0 });

function check(value: unknown, status = 503): asserts value {
    if (!value) throw Object.assign(new Error(status === 400 ? 'Invalid peer report scope' :
        status === 403 ? 'Report access denied' : 'Incomplete peer report'), { status });
}

export function manilaPeriod(day: string) {
    check(typeof day === 'string' && /^\d{4}-\d\d-\d\d$/.test(day), 400);
    const date = new Date(day + 'T00:00:00Z');
    check(Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === day, 400);
    const start = date.getTime() - 8 * 3600000;
    return { from: new Date(start).toISOString(), to: new Date(start + 86400000).toISOString() };
}

// Timestamptz JSON preserves microseconds. Truncating to JS milliseconds can
// change the order of first messages and hide a wrong boundary on the reply.
function utc(value: unknown) {
    check(typeof value === 'string');
    const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,6}))?(?:Z|\+00:00)$/.exec(value);
    check(match);
    const time = new Date(match[1] + 'Z');
    check(Number.isFinite(time.getTime()) && time.toISOString().slice(0, 19) === match[1]);
    return match[1] + '.' + (match[2] ?? '').padEnd(6, '0') + 'Z';
}

function id(value: string) {
    check(typeof value === 'string' && uuid.test(value), 400);
    return value.toLowerCase();
}

// Supply the authenticated actor and explicitly selected Pages. Each remote
// RPC authorizes that same scope independently, including on empty peers.
export async function peerDayReport(clients: Pick<PeerClients, 'route' | 'clientForOwner'>,
    input: PeerReportScope, signal?: AbortSignal) {
    signal?.throwIfAborted();
    check(Array.isArray(input?.pages) && input.pages.length, 400);
    const pages = Array.from(input.pages, id).sort();
    check(new Set(pages).size === pages.length, 400);
    const actor = id(input.actor), tenant = id(input.tenant), day = input.day;
    const { from, to } = manilaPeriod(day);
    const start = utc(from), end = utc(to);
    const pin = process.env.VEO_THREE_PEER_MAP_SHA256;
    check(pin && /^[a-f0-9]{64}$/.test(pin));
    const results = await Promise.allSettled(peers.map(async peer => {
        const db = clients.clientForOwner(peer, 'reports', signal);
        return await db.rpc('veo_peer_report', {
            p_peer: peer, p_actor: actor, p_tenant: tenant, p_pages: [...pages], p_from: from, p_to: to
        });
    }));
    signal?.throwIfAborted();
    const owners = Array<number>(1024).fill(0), epochs = Array<number>(1024).fill(0);
    const byPage = new Map(pages.map(page => [page, { page, ...totals() }]));
    const seen = new Set<string>(), rows: ContactMessages[] = [];
    const all = totals();
    let launch: string | undefined;
    for (const [index, result] of results.entries()) {
        const peer = peers[index];
        check(result.status === 'fulfilled' && result.value);
        const { data, error } = result.value;
        check(!error, error?.code === '42501' ? 403 : 503);
        const launched = utc(data?.launch_at);
        launch ??= launched;
        check(launched === launch);
        check(data?.complete === true && data.peer === peer && data.actor === actor && data.tenant === tenant
            && utc(data.from) === start && utc(data.to) === end && Array.isArray(data.pages)
            && data.pages.length === pages.length && new Set(data.pages).size === pages.length
            && pages.every(page => data.pages.includes(page)) && Array.isArray(data.rows) && Array.isArray(data.slots));
        // A peer with no messages must still prove it served its full slot set.
        let previous = -1;
        for (const item of data.slots) {
            check(Number.isInteger(item?.slot) && item.slot > previous && item.slot < 1024 && !owners[item.slot]
                && Number.isSafeInteger(item.generation) && item.generation > 0);
            previous = item.slot;
            owners[item.slot] = peer;
            epochs[item.slot] = item.generation;
        }
        for (const row of data.rows) {
            const page = byPage.get(row?.page);
            check(page && typeof row.psid === 'string' && row.psid.trim());
            const key = page.page + '/' + row.psid;
            check(!seen.has(key));
            seen.add(key);
            const route = clients.route({ tenant, page: page.page, psid: row.psid });
            check(route.owner === peer && route.slot === row.slot && route.generation === row.generation
                && owners[route.slot] === peer && epochs[route.slot] === route.generation);
            const first_at = utc(row.first_at), last_at = utc(row.last_at);
            const { inbound, outbound } = row;
            check(Number.isSafeInteger(inbound) && inbound >= 0 && Number.isSafeInteger(outbound) && outbound >= 0);
            const messages = inbound + outbound;
            check(messages > 0 && Number.isSafeInteger(all.messages + messages)
                && launched <= first_at && start <= first_at && first_at <= last_at && last_at < end
                && (messages > 1 || first_at === last_at));
            rows.push({ page: page.page, psid: row.psid, first_at, last_at, inbound, outbound, messages });
            for (const counts of [page, all]) {
                counts.contacts++;
                counts.messages += messages;
                counts.inbound += inbound;
                counts.outbound += outbound;
            }
        }
    }
    check(launch && !owners.includes(0) && pin === process.env.VEO_THREE_PEER_MAP_SHA256 && pin === peerMapDigest({ owners, epochs }));
    rows.sort((a, b) => compare(a.first_at, b.first_at) || compare(a.page, b.page) || compare(a.psid, b.psid));
    return { complete: true as const, scope: { actor, tenant, pages, day, from, to, launch_at: launch },
        totals: all, pages: [...byPage.values()], rows };
}
