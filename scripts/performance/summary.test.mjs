import { describe, it, expect } from 'vitest';
import { summarize } from './summary.mjs';
const samples = hours => Array.from({ length: hours * 4 + 1 }, (_, i) => ({ at: new Date(1700000000000 + i * 900000).toISOString(),
    database: { stats_reset: 'epoch-a', xact_commit: 100 + i * 10 }, statements: { stats_reset: 'epoch-a', dealloc: 0, calls: 20 + i * 3, execution_ms: i * 5 } }));
describe('baseline evidence gates', () => {
    it('does not treat a short traffic sample as a baseline or unavailable billing as zero', () => {
        const result = summarize(samples(1));
        expect(result.databaseCoverage24hReady).toBe(false); expect(result.monthly.invocations).toBeNull();
        expect(result.monthly.database.statementCalls).toBe(8640);
    });
    it('requires uninterrupted daily and weekly evidence separately', () => {
        expect(summarize(samples(24)).databaseCoverage24hReady).toBe(true);
        expect(summarize(samples(24)).databaseCoverage7dReady).toBe(false);
        expect(summarize(samples(168)).databaseCoverage7dReady).toBe(true);
        expect(summarize(samples(168)).releaseReady).toBe(false);
    });
    it('rejects counter resets, statement evictions, missing samples and gaps', () => {
        for (const mutate of [s => s[5].database.stats_reset = 'epoch-b', s => s[5].statements.dealloc++,
            s => delete s[5].database, s => s.splice(5, 4), s => s[5].statements.calls = 0]) {
            const input = samples(24); mutate(input); const result = summarize(input);
            expect(result.databaseCoverage24hReady).toBe(false); expect(result.gaps.length).toBeGreaterThan(0);
        }
    });
    it('handles no observations without inventing projections', () => {
        expect(summarize([]).monthly.database).toBeNull();
    });
    it('accepts PostgreSQL never-reset null markers, but rejects an absent reset field', () => {
        const input = samples(24); input.forEach(s => s.database.stats_reset = null);
        expect(summarize(input).databaseCoverage24hReady).toBe(true);
        delete input[5].database.stats_reset;
        expect(summarize(input).databaseCoverage24hReady).toBe(false);
    });
});
