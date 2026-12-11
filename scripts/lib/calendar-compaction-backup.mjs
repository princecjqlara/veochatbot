import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createGzip, createGunzip } from 'node:zlib';
import { StringDecoder } from 'node:string_decoder';
import { once } from 'node:events';
import { pipeline } from 'node:stream/promises';

export async function verifyCalendarBackup(filename) {
    const hash = createHash('sha256'), keys = new Set(); let count = 0, bytes = 0, pending = '';
    const decoder = new StringDecoder('utf8');
    for await (const chunk of fs.createReadStream(filename).pipe(createGunzip())) {
        hash.update(chunk); bytes += chunk.length; pending += decoder.write(chunk);
        let at;
        while ((at = pending.indexOf('\n')) >= 0) {
            const line = pending.slice(0, at); pending = pending.slice(at + 1);
            const row = JSON.parse(line), key = JSON.stringify([row.page_id, row.message_id]);
            assert.deepEqual(Object.keys(row), ['page_id', 'message_id', 'client_psid', 'direction', 'occurred_at', 'source']);
            assert(typeof row.message_id === 'string' && typeof row.client_psid === 'string' && typeof row.occurred_at === 'string');
            assert(['in', 'out'].includes(row.direction) && ['facebook', 'outbound'].includes(row.source));
            assert(!keys.has(key), 'Duplicate backup identity'); keys.add(key); count++;
        }
    }
    pending += decoder.end(); assert.equal(pending, '', 'Incomplete backup record');
    return { rows: count, raw_bytes: bytes, raw_sha256: hash.digest('hex'), compressed_bytes: fs.statSync(filename).size };
}

export async function backupCalendar(db, table, filename, capacity) {
    assert(['public.veo_calendar_messages', 'app_private.veo_calendar_messages_rollback'].includes(table), 'Invalid backup source');
    assert(!fs.existsSync(filename), 'Preserve existing calendar backup');
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    const gzip = createGzip({ level: 1 }), destination = fs.createWriteStream(filename, { flags: 'wx' });
    // Observe rejection immediately, including failures while reading the DB.
    let pipeError; const finished = pipeline(gzip, destination).catch(error => { pipeError = error; });
    const hash = createHash('sha256'); let page = null, mid = null, count = 0, rawBytes = 0, batches = 0;
    try {
        while (true) {
            if (batches % 10 === 0) await capacity();
            const rows = (await db.query('SELECT row_to_json(t)::text line FROM ' + table + ' t WHERE $1::uuid IS NULL OR (page_id,message_id)>($1::uuid,$2::text) ORDER BY page_id,message_id LIMIT 1000', [page, mid])).rows;
            if (!rows.length) break;
            const raw = Buffer.from(rows.map(row => row.line).join('\n') + '\n');
            hash.update(raw); rawBytes += raw.length; count += rows.length; batches++;
            if (pipeError) throw pipeError;
            if (!gzip.write(raw)) await once(gzip, 'drain');
            const last = JSON.parse(rows.at(-1).line); page = last.page_id; mid = last.message_id;
        }
        gzip.end(); await finished; if (pipeError) throw pipeError;
        const result = { rows: count, raw_bytes: rawBytes, raw_sha256: hash.digest('hex'), compressed_bytes: fs.statSync(filename).size, batches };
        assert.deepEqual(await verifyCalendarBackup(filename), { rows: result.rows, raw_bytes: result.raw_bytes,
            raw_sha256: result.raw_sha256, compressed_bytes: result.compressed_bytes }, 'Compressed backup differs');
        return result;
    } catch (error) { gzip.destroy(); await finished; throw error; }
}
