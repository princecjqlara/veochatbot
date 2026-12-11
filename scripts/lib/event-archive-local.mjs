import assert from 'node:assert/strict';

// Keep the deployed worker's transaction, capacity and replay checks. Only the
// transport changes: local maintenance calls the existing RPCs over PostgreSQL.
const calls = {
    veo_event_archive_begin: [['p_manual', 'boolean']],
    veo_event_archive_next: [['p_token', 'uuid']],
    veo_event_archive_prepare: [['p_token', 'uuid'], ['p_id', 'uuid'], ['p_page', 'uuid'],
        ['p_lines', 'text[]'], ['p_compressed_bytes', 'integer'], ['p_compressed_sha256', 'text']],
    veo_event_archive_versions: [['p_token', 'uuid'], ['p_id', 'uuid']],
    veo_event_archive_commit: [['p_token', 'uuid'], ['p_id', 'uuid'], ['p_lines', 'text[]'],
        ['p_object_version', 'text'], ['p_backup_version', 'text']],
    veo_event_archive_abort: [['p_token', 'uuid'], ['p_id', 'uuid']],
    veo_event_archive_finish: [['p_token', 'uuid']],
};
const bucketIds = new Set(['veo-event-archives', 'veo-event-archive-backups']);

export function createLocalArchiveClient(database, storageClient, statistics = {}) {
    statistics.database_calls = 0;
    statistics.storage_requests = 0;
    statistics.database_ms = 0;
    async function query(sql, values, operation) {
        const start = performance.now();
        statistics.database_calls++;
        try { return await database.query(sql, values); }
        catch (error) {
            // Do not put SQL parameters, row contents or provider messages in logs.
            const reasons = [
                ['Archive deferred for database capacity', 'host_capacity'],
                ['Archive maintenance capacity busy', 'maintenance_lock'],
                ['Archive worker lease expired or disabled', 'worker_lease'],
                ['Archive deferred while an export is unfinished', 'unfinished_export'],
                ['Event identity is busy', 'identity_lock'],
                ['could not obtain lock on row', 'row_lock'],
                ['canceling statement due to statement timeout', 'statement_timeout'],
                ['canceling statement due to lock timeout', 'lock_timeout'],
            ];
            statistics.last_failure = { transport: 'postgres', operation, code: error.code || 'DATABASE_ERROR',
                reason: reasons.find(([text]) => error.message?.includes(text))?.[1] || 'database_rejection' };
            throw error;
        } finally { statistics.database_ms += performance.now() - start; }
    }
    function errorResult(error) {
        return { data: null, error: { code: error.code || 'DATABASE_ERROR', message: 'Local archive database call failed' } };
    }
    return {
        async rpc(name, args = {}) {
            assert(Object.hasOwn(calls, name), 'Unsupported local archive RPC');
            const parameters = calls[name];
            assert.deepEqual(Object.keys(args).sort(), parameters.map(([key]) => key).sort(), 'Archive RPC arguments differ');
            const sql = 'SELECT public.' + name + '(' + parameters.map(([key, type], i) =>
                key + ' => $' + (i + 1) + '::' + type).join(',') + ') AS value';
            try {
                const data = (await query(sql, parameters.map(([key]) => args[key]), name)).rows[0].value;
                if (name === 'veo_event_archive_next' && data?.kind === 'rows') {
                    // The worker packs the first Page represented in a bounded
                    // mixed-Page selection. Prefer its largest group to amortize
                    // object metadata and file requests. Unselected source rows
                    // stay in place, and no serialized record is changed.
                    const groups = new Map();
                    for (const row of data.rows) {
                        const key = row.tenant_id + '/' + JSON.parse(row.record_text).page_id;
                        if (!groups.has(key)) groups.set(key, []);
                        groups.get(key).push(row);
                    }
                    data.rows = [...groups.values()].sort((a, b) => b.length - a.length).flat();
                }
                return { data, error: null };
            }
            catch (error) { return errorResult(error); }
        },
        storage: {
            async getBucket(id) {
                assert(bucketIds.has(id), 'Unexpected archive bucket');
                try {
                    const result = await query('SELECT id,public FROM storage.buckets WHERE id=$1', [id], 'archive_bucket');
                    return result.rows[0] ? { data: result.rows[0], error: null }
                        : { data: null, error: { code: 'ARCHIVE_BUCKET_MISSING', message: 'Archive bucket unavailable' } };
                } catch (error) { return errorResult(error); }
            },
            from(id) {
                assert(bucketIds.has(id), 'Unexpected archive bucket');
                const bucket = storageClient.storage.from(id);
                function operation(method, args) {
                    statistics.storage_requests++;
                    return bucket[method](...args).then(result => {
                        if (result.error) statistics.last_failure = { transport: 'storage',
                            code: String(result.error.statusCode || result.error.status || 'STORAGE_ERROR') };
                        return result;
                    });
                }
                return {
                    upload: (...args) => operation('upload', args),
                    download: (...args) => operation('download', args),
                };
            },
        },
    };
}

export function archiveCapacityAvailable(health) {
    const r = health?.resources;
    return health?.metrics_fresh === true && health.resource_metrics_fresh === true
        && health.resource_pressure === false && r?.memory_available_bytes >= 96 * 1048576
        && r.cpu_count > 0 && r.load_5m <= r.cpu_count * 1.25 && r.load_1m <= r.cpu_count
        && health.disk_available_bytes > 544 * 1048576;
}

export async function backfillArchiveGroups(client, run, capacity, { groups = 1, maxMs = 90000, gzipLevel = 1 } = {}) {
    assert(Number.isInteger(groups) && groups >= 1 && groups <= 8, 'Choose one to eight serial groups');
    assert(Number.isFinite(maxMs) && maxMs >= 1000 && maxMs <= 180000, 'Invalid backfill time budget');
    assert(gzipLevel === 1 || gzipLevel === 3, 'Supported archive gzip levels are 1 and 3');
    const report = { groups: [], archived_rows: 0, batches: 0, stopped: 'group_limit' };
    const deadline = Date.now() + maxMs;
    for (let index = 0; index < groups; index++) {
        if (Date.now() + 1000 >= deadline) { report.stopped = 'time_budget'; break; }
        const health = await capacity();
        if (!archiveCapacityAvailable(health)) { report.stopped = 'capacity'; break; }
        const result = await run(client, { enabled: true, manual: true, maxBatches: 4, gzipLevel,
            maxMs: Math.min(20000, deadline - Date.now()) });
        report.groups.push(result);
        report.archived_rows += result.archived_rows;
        report.batches += result.batches;
        if (result.deferred) { report.stopped = 'deferred'; break; }
        if (result.skipped) { report.stopped = result.skipped; break; }
        if (!result.archived_rows && !result.scans) { report.stopped = 'no_progress'; break; }
    }
    return report;
}
