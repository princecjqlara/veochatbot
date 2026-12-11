const MONTH_MS = 30 * 86400000;
export function summarize(samples) {
    const ordered = [...samples].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    let coveredMs = 0, transactions = 0, executionMs = 0, statementCalls = 0, validIntervals = 0;
    const gaps = [];
    for (let i = 1; i < ordered.length; i++) {
        const a = ordered[i - 1], b = ordered[i], elapsed = Date.parse(b.at) - Date.parse(a.at);
        if (!(elapsed > 0)) continue;
        // PostgreSQL reports null when database counters have never been reset.
        const sameReset = a.database && b.database && Object.hasOwn(a.database, 'stats_reset') &&
            Object.hasOwn(b.database, 'stats_reset') && a.database.stats_reset === b.database.stats_reset;
        const sameStatements = a.statements?.stats_reset && a.statements.stats_reset === b.statements?.stats_reset && a.statements.dealloc === b.statements.dealloc;
        const tx = Number(b.database?.xact_commit) - Number(a.database?.xact_commit);
        const calls = Number(b.statements?.calls) - Number(a.statements?.calls);
        const duration = Number(b.statements?.execution_ms) - Number(a.statements?.execution_ms);
        if (!sameReset || !sameStatements || elapsed > 30 * 60000 || ![tx, calls, duration].every(n => Number.isFinite(n) && n >= 0)) {
            gaps.push({ from: a.at, to: b.at, reason: 'missing, reset, eviction, negative counter or observation gap' });
            continue;
        }
        coveredMs += elapsed; transactions += tx; statementCalls += calls; executionMs += duration; validIntervals++;
    }
    const spanMs = ordered.length > 1 ? Date.parse(ordered.at(-1).at) - Date.parse(ordered[0].at) : 0;
    const uninterrupted = gaps.length === 0 && coveredMs === spanMs;
    return {
        samples: ordered.length, validIntervals, spanHours: spanMs / 3600000, coveredHours: coveredMs / 3600000,
        databaseCoverage24hReady: uninterrupted && coveredMs >= 24 * 3600000,
        databaseCoverage7dReady: uninterrupted && coveredMs >= 7 * 86400000,
        releaseReady: false,
        gaps,
        monthly: {
            scheduledTickRequests: { value: 43200, kind: 'proposed schedule only; excludes retries and all other traffic' },
            database: coveredMs ? { transactions: transactions * MONTH_MS / coveredMs, statementCalls: statementCalls * MONTH_MS / coveredMs,
                executionMs: executionMs * MONTH_MS / coveredMs, kind: 'provisional linear counter projection, includes collector overhead; not billing or CPU' } : null,
            invocations: null, compute: null, storageGrowth: null, egress: null, aiConsumption: null
        },
        unavailable: ['Vercel invocation, compute, memory and response-byte exports', 'AI usage and embedding counters',
            'cache hit/miss counters', 'logical payload and archive growth accounting', 'billing rates and invoices'],
        caveat: 'Elapsed coverage is a minimum gate, not proof of representative traffic or correctness. Review deployment changes and daily/weekly workload before release.'
    };
}
