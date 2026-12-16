import assert from 'node:assert/strict';
import { packCompletedEvents, restoreArchive, sha256 } from './veo-event-archive-codec.mjs';
import { readLaptopArchive } from './veo-laptop-archive-client.mjs';

export const EVENT_ARCHIVE_BUCKET = 'veo-event-archives';
export const EVENT_ARCHIVE_BACKUP_BUCKET = 'veo-event-archive-backups';
const buckets = [EVENT_ARCHIVE_BUCKET, EVENT_ARCHIVE_BACKUP_BUCKET];
const missing = error => ['404', '400'].includes(String(error?.statusCode ?? error?.status))
    && /not found|does not exist/i.test(error?.message || '');
const failure = (name, error) => Object.assign(new Error('Event archive operation failed: ' + name), { code: error?.code || 'ARCHIVE_STORAGE', status: error?.statusCode || error?.status });
async function rpc(db, name, args) {
    const result = await db.rpc(name, args);
    if (result.error) throw failure(name, { ...result.error, status: result.status ?? result.error.status });
    return result.data;
}
const defer = error => ['55P03', '57014', 'SUPABASE_RATE_LIMITED', 'SUPABASE_CIRCUIT_OPEN',
    'SUPABASE_CAPACITY_BUSY', 'SUPABASE_REQUEST_TIMEOUT', 'PGRST000', 'PGRST001', 'PGRST002', 'PGRST003'].includes(error?.code)
    || [429, 502, 503, 504, 520, 521, 522, 523, 524].includes(Number(error?.status));
async function readBytes(db, bucket, manifest) {
    const result = await db.storage.from(bucket).download(manifest.object_path);
    if (result.error) { if (missing(result.error)) return null; throw failure('download', result.error); }
    const bytes = Buffer.from(await result.data.arrayBuffer());
    assert(bytes.length === manifest.compressed_bytes && sha256(bytes) === manifest.compressed_sha256, 'Archive file checksum differs');
    return bytes;
}
async function immutableUpload(db, bucket, manifest, bytes) {
    const result = await db.storage.from(bucket).upload(manifest.object_path, bytes,
        { contentType: 'application/gzip', cacheControl: '0', upsert: false });
    if (result.error && String(result.error.statusCode || result.error.status) !== '409'
        && !/already exists|duplicate/i.test(result.error.message || '')) throw failure('upload', result.error);
}

/** Called with a deadline-bound Supabase client. Concurrency is always one.
 * @returns {Promise<{archived_rows:number,batches:number,scans?:number,deferred?:boolean,skipped?:string}>}
 */
/** Remove only grace-period-expired aborted manifests after both private objects
 * are confirmed absent. Storage errors are never treated as absence. */
export async function cleanupAbortedEventArchives(db, { graceHours = 72, maxManifests = 16 } = {}) {
    assert(Number.isInteger(graceHours) && graceHours >= 24 && graceHours <= 24 * 30, 'Invalid archive cleanup grace');
    assert(Number.isInteger(maxManifests) && maxManifests >= 1 && maxManifests <= 128, 'Invalid archive cleanup limit');
    const candidates = await rpc(db, 'veo_event_archive_cleanup_candidates', {
        p_grace: `${graceHours} hours`, p_limit: maxManifests
    });
    let removed = 0;
    for (const manifest of candidates || []) {
        let safe = true;
        for (const bucket of buckets) {
            const result = await db.storage.from(bucket).remove([manifest.object_path]);
            if (result.error && !missing(result.error)) throw failure('cleanup', result.error);
            const check = await db.storage.from(bucket).download(manifest.object_path);
            if (check.error && !missing(check.error)) throw failure('cleanup-verify', check.error);
            if (!check.error) { safe = false; break; }
        }
        if (safe) removed += await rpc(db, 'veo_event_archive_cleanup_finalize', {
            p_ids: [manifest.id], p_grace: `${graceHours} hours`
        });
    }
    return { candidates: (candidates || []).length, removed };
}

/** @returns {Promise<{archived_rows:number,batches:number,scans:number,deferred:boolean,skipped?:string}>} */
export async function runEventArchive(db, options = {}) {
    const { enabled = false, manual = false, gzipLevel = 1 } = options;
    if (!enabled) return { skipped: 'disabled', archived_rows: 0, batches: 0 };
    assert(gzipLevel === 1 || gzipLevel === 3, 'Supported archive gzip levels are 1 and 3');
    const maxBatches = Math.min(4, Math.max(1, Math.trunc(options.maxBatches || 4)));
    const deadline = Date.now() + Math.min(25000, Math.max(1000, options.maxMs || 20000));
    const result = { archived_rows: 0, batches: 0, scans: 0, deferred: false };
    let token, releaseLease = true;
    try {
        token = await rpc(db, 'veo_event_archive_begin', { p_manual: manual });
        if (!token) return { ...result, skipped: 'busy_or_not_due' };
        // Creation belongs to the release tool. Never silently weaken a bucket.
        for (const bucket of buckets) {
            const read = await db.storage.getBucket(bucket);
            if (read.error) throw failure('bucket', read.error);
            assert(read.data?.public === false, 'Private archive bucket required');
        }
        for (let attempts = 0; attempts < 8 && result.batches < maxBatches && Date.now() < deadline; attempts++) {
            const next = await rpc(db, 'veo_event_archive_next', { p_token: token });
            if (next.kind === 'idle') { options.onIdle?.(); break; }
            if (next.kind === 'scan') { result.scans++; continue; }
            let manifest, bytes;
            if (next.kind === 'rows') {
                const rows = options.tenantId ? next.rows.filter(row => row.tenant_id === options.tenantId) : next.rows;
                const tenants = new Map(rows.map(row => [JSON.parse(row.record_text).page_id, row.tenant_id]));
                const packed = await packCompletedEvents(rows.map(row => row.record_text), tenants, { gzipLevel });
                // One pair of objects per batch. Pick the fullest Page-scoped
                // chunk in this bounded scan. Unselected rows stay in the inbox.
                const chunk = packed.chunks.reduce((best, candidate) =>
                    !best || candidate.records.length > best.records.length ? candidate : best, null);
                if (!chunk) break;
                manifest = await rpc(db, 'veo_event_archive_prepare', { p_token: token, p_id: chunk.manifest.id,
                    p_page: chunk.manifest.page_id, p_lines: chunk.records.map(row => row.text),
                    p_compressed_bytes: chunk.compressed.length, p_compressed_sha256: sha256(chunk.compressed) });
                assert(manifest.raw_sha256 === chunk.manifest.sha256, 'Database/archive serialization differs');
                bytes = chunk.compressed;
                for (const bucket of buckets) await immutableUpload(db, bucket, manifest, bytes);
            } else {
                assert(next.kind === 'staged', 'Unexpected archive state');
                manifest = next.manifest;
                if (options.tenantId && manifest.tenant_id !== options.tenantId) break;
                // Recover either surviving verified copy after an interrupted run.
                bytes = await readBytes(db, EVENT_ARCHIVE_BUCKET, manifest)
                    || await readBytes(db, EVENT_ARCHIVE_BACKUP_BUCKET, manifest);
                if (!bytes) {
                    await rpc(db, 'veo_event_archive_abort', { p_token: token, p_id: manifest.id });
                    continue; // No uploaded object: all source records still exist.
                }
                for (const bucket of buckets) await immutableUpload(db, bucket, manifest, bytes);
            }
            if (Date.now() >= deadline) break; // Staged object resumes next invocation.
            const before = await rpc(db, 'veo_event_archive_versions', { p_token: token, p_id: manifest.id });
            assert(buckets.every(bucket => typeof before?.[bucket] === 'string'), 'Archive copies unavailable');
            let lines;
            for (const bucket of buckets) {
                const downloaded = await readBytes(db, bucket, manifest);
                assert(downloaded, 'Archive copy disappeared');
                const restored = await restoreArchive(downloaded, { ...manifest, sha256: manifest.raw_sha256 });
                assert(restored.records.length === manifest.row_count, 'Archive count differs');
                lines = restored.records;
            }
            const after = await rpc(db, 'veo_event_archive_versions', { p_token: token, p_id: manifest.id });
            assert(buckets.every(bucket => before[bucket] === after?.[bucket]), 'Archive version changed during verification');
            if (Date.now() >= deadline) break;
            if (options.beforeCommit && !await options.beforeCommit(manifest, bytes)) break;
            try {
                const moved = await rpc(db, 'veo_event_archive_commit', { p_token: token, p_id: manifest.id, p_lines: lines,
                    p_object_version: after[EVENT_ARCHIVE_BUCKET], p_backup_version: after[EVENT_ARCHIVE_BACKUP_BUCKET] });
                result.archived_rows += moved; result.batches++;
            } catch (error) {
                if (error.code !== 'PVA01') throw error;
                // A requeue or field change retains the source. Keep the staged
                // copies recorded as aborted; cleanup is a separate supervised task.
                await rpc(db, 'veo_event_archive_abort', { p_token: token, p_id: manifest.id });
                result.deferred = true; break;
            }
        }
        return result;
    } catch (error) {
        if (defer(error)) {
            // Stop on the first overload response. The durable lease expires;
            // next_run_at already prevents another scheduled run for an hour.
            // Even a lease-release request would run ahead of this cooldown.
            releaseLease = false;
            result.deferred = true;
            return result;
        }
        throw error;
    } finally {
        // A lost response is safe: the token expires, and committed batches are
        // recognized durably. Never delete an archive on an ambiguous result.
        if (token && releaseLease) {
            try { await rpc(db, 'veo_event_archive_finish', { p_token: token }); }
            catch {
                // Completed batches stay committed. Failed cleanup must not
                // replace their result or the original error; expiry recovers.
                result.deferred = true;
            }
        }
    }
}

/** Owner-only history, checked again after the download in case access changes.
 * @param {any} db
 * @param {string} actor
 * @param {string} page
 * @param {string} key
 * @param {{ signal?: AbortSignal, laptopRead?: typeof readLaptopArchive }} [options]
 */
export async function readEventArchiveRecord(db, actor, page, key, { signal, laptopRead = readLaptopArchive } = {}) {
    const allowed = await rpc(db, 'veo_event_archive_record', { p_actor: actor, p_page: page, p_key: key });
    if (!allowed) return null;
    const m = allowed.manifest;
    let bytes;
    // Local history is opt-in. Authorization above and below stays in SQL;
    // the laptop never decides which signed-in user can read a Page's data.
    try {
        const local = await laptopRead(m, { signal });
        if (local) {
            assert(local.length === m.compressed_bytes && sha256(local) === m.compressed_sha256, 'Laptop file differs');
            await restoreArchive(local, { ...m, sha256: m.raw_sha256 });
            bytes = local;
        }
    } catch { /* An offline or damaged laptop copy can fall back to verified cloud copies. */ }
    signal?.throwIfAborted();
    for (const bucket of bytes ? [] : buckets) {
        try { bytes = await readBytes(db, bucket, m); if (bytes) break; }
        catch { /* A verified second copy can recover an unavailable first copy. */ }
    }
    assert(bytes, 'Verified event archive unavailable');
    const restored = await restoreArchive(bytes, { ...m, sha256: m.raw_sha256 });
    const line = restored.records[allowed.ordinal];
    assert(line && JSON.parse(line).event_key === key, 'Archived identity differs');
    const fresh = await rpc(db, 'veo_event_archive_record', { p_actor: actor, p_page: page, p_key: key });
    assert(fresh?.manifest?.id === m.id && fresh.ordinal === allowed.ordinal, 'Archive access changed');
    signal?.throwIfAborted();
    return line;
}
