// Local proof of a selection strategy, not a production cache implementation.
// Temporary derived data is rolled back. No dispatch tick or delivery runs.
import assert from 'node:assert/strict';
import path from 'node:path';
import { ROOT, runtime, client, assertCluster, assertDatabase, digest, writeJson } from './runtime-common.mjs';
const c = await runtime();
assert.equal(c.phase, 'migration', 'Dispatch benchmark requires an inactive local migration');
const db = client(c), report = { at: new Date().toISOString(), passed: false, instance: c.instance,
    localOnly: true, productionCacheImplemented: false, businessRecordsChanged: 0, customerEventsSent: 0, trials: [] };
const baseline = `SELECT d.id FROM public.veo_intake_dispatch d WHERE d.tenant_id=$1 AND d.status IN('waiting','offered')
    ORDER BY (d.announced_at IS NOT NULL AND d.eligible_at<=$2 AND (public.veo_intake_progress(d.contact_id)->>'eligible')::boolean) DESC,
    d.checked_at NULLS FIRST,d.eligible_at,d.id LIMIT 10`;
const candidate = `SELECT d.id FROM public.veo_intake_dispatch d JOIN pg_temp.veo_audit_intake_progress p USING(contact_id)
    WHERE d.tenant_id=$1 AND d.status IN('waiting','offered')
    ORDER BY (d.announced_at IS NOT NULL AND d.eligible_at<=$2 AND p.eligible) DESC,
    d.checked_at NULLS FIRST,d.eligible_at,d.id LIMIT 10`;
const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
try {
    await db.connect(); await assertCluster(db, c); await assertDatabase(db, c);
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    await db.query("SET LOCAL statement_timeout='3s'; SET LOCAL lock_timeout='200ms'; SET LOCAL jit=off; SET LOCAL work_mem='1MB'; SET LOCAL max_parallel_workers_per_gather=0");
    const policy = (await db.query('SELECT tenant_id FROM public.veo_intake_auto_policy WHERE enabled ORDER BY tenant_id LIMIT 1')).rows[0];
    assert(policy, 'A local active intake policy is needed');
    const now = (await db.query('SELECT clock_timestamp() at')).rows[0].at, args = [policy.tenant_id, now];
    const started = performance.now();
    await db.query(`CREATE TEMP TABLE veo_audit_intake_progress ON COMMIT DROP AS
        SELECT contact_id,(public.veo_intake_progress(contact_id)->>'eligible')::boolean eligible
        FROM public.veo_intake_dispatch WHERE tenant_id=$1 AND status IN('waiting','offered') LIMIT 50000`, [policy.tenant_id]);
    await db.query('CREATE UNIQUE INDEX ON veo_audit_intake_progress(contact_id)');
    await db.query('ANALYZE pg_temp.veo_audit_intake_progress');
    report.cacheBuildMs = Math.round((performance.now() - started) * 100) / 100;
    report.cachedRows = (await db.query('SELECT count(*)::int n FROM pg_temp.veo_audit_intake_progress')).rows[0].n;
    const before = (await db.query(baseline, args)).rows.map(row => row.id);
    const after = (await db.query(candidate, args)).rows.map(row => row.id);
    assert.deepEqual(after, before, 'Candidate changed dispatch order');
    report.selectedRows = before.length; report.selectionHash = digest(JSON.stringify(before)); report.selectionOrderMatched = true;
    for (let trial = 0; trial < 5; trial++) {
        const result = {};
        for (const [name, sql] of trial % 2 ? [['candidate', candidate], ['baseline', baseline]] : [['baseline', baseline], ['candidate', candidate]]) {
            const plan = (await db.query('EXPLAIN(ANALYZE,BUFFERS,FORMAT JSON) ' + sql, args)).rows[0]['QUERY PLAN'][0];
            result[name] = { executionMs: plan['Execution Time'], bufferHits: plan.Plan['Shared Hit Blocks'], localBufferHits: plan.Plan['Local Hit Blocks'] || 0 };
        }
        report.trials.push(result);
    }
    report.baselineMedianMs = median(report.trials.map(trial => trial.baseline.executionMs));
    report.candidateMedianMs = median(report.trials.map(trial => trial.candidate.executionMs));
    report.selectionTimeReductionPercent = Math.round((1 - report.candidateMedianMs / report.baselineMedianMs) * 10000) / 100;
    report.limitations = ['Snapshot selection only; not an overall workload saving',
        'A production cache needs invalidation on every relevant answer change, bounded backfill, and canonical offer/acceptance revalidation'];
    report.passed = true;
} catch (error) { report.error = error.message; report.code = error.code; process.exitCode = 1; }
finally {
    await db.query('ROLLBACK').catch(() => {}); await db.end().catch(() => {});
    await writeJson(path.join(ROOT, 'evidence/dispatch-selection-benchmark.json'), report);
}
console.log(JSON.stringify(report));
