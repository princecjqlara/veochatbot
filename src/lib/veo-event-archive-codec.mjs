import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { gzip, gunzip } from 'node:zlib';

const zip = promisify(gzip), unzip = promisify(gunzip);
export const MAX_CHUNK_BYTES = 256 * 1024;
export const MAX_CHUNK_ROWS = 500;
const channels = ['messaging', 'standby', 'changes'];
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

// Injective, reversible encoding. Never shorten identities by hashing them.
// Noncanonical or unknown formats retain their complete original UTF-8 text.
export function encodeEventKey(key) {
  assert(typeof key === 'string' && key.length > 0 && !key.includes('\0'), 'Invalid event key');
  const original = Buffer.from(key, 'utf8');
  assert.equal(original.toString('utf8'), key, 'Invalid Unicode event key');
  const match = /^(0|[1-9][0-9]{0,19}):(messaging|standby|changes):(.+)$/.exec(key);
  if (match && match[0] === key && BigInt(match[1]) <= 0xffffffffffffffffn) {
    const header = Buffer.alloc(10);
    header.writeBigUInt64BE(BigInt(match[1]), 1);
    header[9] = channels.indexOf(match[2]);
    const tail = match[3];
    if (/^m_[A-Za-z0-9_-]+$/.test(tail)) {
      const bytes = Buffer.from(tail.slice(2), 'base64url');
      if (bytes.toString('base64url') === tail.slice(2)) {
        header[0] = 1; return Buffer.concat([header, bytes]);
      }
    } else if (/^[a-f0-9]{64}$/.test(tail)) {
      header[0] = 2; return Buffer.concat([header, Buffer.from(tail, 'hex')]);
    }
  }
  return Buffer.concat([Buffer.from([0]), original]);
}

export function decodeEventKey(value) {
  const bytes = Buffer.from(value);
  assert(bytes.length > 1, 'Invalid encoded event key');
  if (bytes[0] === 0) {
    const key = bytes.subarray(1).toString('utf8');
    assert(Buffer.from(key, 'utf8').equals(bytes.subarray(1)) && !key.includes('\0'), 'Invalid UTF-8 fallback');
    assert(encodeEventKey(key).equals(bytes), 'Noncanonical fallback encoding');
    return key;
  }
  assert([1, 2].includes(bytes[0]) && bytes.length > 10 && bytes[9] < channels.length, 'Invalid key codec');
  if (bytes[0] === 2) assert.equal(bytes.length, 42, 'Invalid fallback-event identity');
  const tail = bytes[0] === 1 ? 'm_' + bytes.subarray(10).toString('base64url') : bytes.subarray(10).toString('hex');
  const key = bytes.readBigUInt64BE(1).toString() + ':' + channels[bytes[9]] + ':' + tail;
  assert(encodeEventKey(key).equals(bytes), 'Noncanonical encoded event key');
  return key;
}

export async function packCompletedEvents(records, tenantByPage, { gzipLevel = 1 } = {}) {
  // The supervised local runner may spend a little more local CPU on level 3.
  // Both choices retain codec 1 and the same bounded gzip reader/manifest.
  assert(gzipLevel === 1 || gzipLevel === 3, 'Supported archive gzip levels are 1 and 3');
  const groups = new Map(), seen = new Set();
  let oversize = 0;
  for (const text of records) {
    const data = JSON.parse(text), tenant = tenantByPage.get(data.page_id);
    assert(data.status === 'done' && tenant, 'Only completed events with known tenancy may be archived');
    assert(!seen.has(data.event_key), 'Duplicate exact event key'); seen.add(data.event_key);
    const bytes = Buffer.byteLength(text) + 1;
    if (bytes > MAX_CHUNK_BYTES) { oversize++; continue; }
    const group = tenant + '/' + data.page_id;
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push({ text, data, bytes, tenant });
  }
  const chunks = [];
  async function finish(rows) {
    if (!rows.length) return;
    const raw = Buffer.from(rows.map(row => row.text).join('\n') + '\n');
    const compressed = await zip(raw, { level: gzipLevel });
    const times = rows.map(row => row.data.occurred_at).sort();
    const manifest = { id: randomUUID(), tenant_id: rows[0].tenant, page_id: rows[0].data.page_id,
      codec: 1, row_count: rows.length, raw_bytes: raw.length, compressed_bytes: compressed.length,
      sha256: sha256(raw), first_at: times[0], last_at: times.at(-1) };
    chunks.push({ manifest, raw, compressed, records: rows });
  }
  for (const rows of groups.values()) {
    let current = [], bytes = 0;
    for (const row of rows) {
      if (current.length && (current.length >= MAX_CHUNK_ROWS || bytes + row.bytes > MAX_CHUNK_BYTES)) {
        await finish(current); current = []; bytes = 0;
      }
      current.push(row); bytes += row.bytes;
    }
    await finish(current);
  }
  return { chunks, oversize };
}

export async function restoreArchive(compressed, manifest) {
  assert(manifest.codec === 1 && manifest.raw_bytes > 0 && manifest.raw_bytes <= MAX_CHUNK_BYTES,
    'Unsupported or oversized archive');
  assert(manifest.row_count > 0 && manifest.row_count <= MAX_CHUNK_ROWS, 'Invalid archive row count');
  assert.equal(compressed.length, manifest.compressed_bytes, 'Compressed size differs');
  const raw = await unzip(compressed, { maxOutputLength: MAX_CHUNK_BYTES });
  assert.equal(raw.length, manifest.raw_bytes, 'Restored size differs');
  assert.equal(sha256(raw), manifest.sha256, 'Archive checksum differs');
  const text = raw.toString('utf8');
  assert(Buffer.from(text, 'utf8').equals(raw) && text.endsWith('\n'), 'Invalid archive text');
  const records = text.slice(0, -1).split('\n'), keys = new Set();
  assert.equal(records.length, manifest.row_count, 'Archive row count differs');
  for (const line of records) {
    const row = JSON.parse(line);
    assert(row.page_id === manifest.page_id && row.status === 'done', 'Archive Page/status differs');
    assert(!keys.has(row.event_key), 'Duplicate archive identity'); keys.add(row.event_key);
  }
  return { raw, records };
}

// An archive pointer is never permission to return its entire Page's history.
export async function readAuthorizedArchiveRecord(compressed, manifest, pointer, scope) {
  assert(scope?.tenantId === manifest.tenant_id && scope?.pageIds?.has(manifest.page_id), 'Archive access denied');
  assert(typeof scope.authorizeRecord === 'function', 'Record authorization is required');
  assert(pointer.archive_id === manifest.id && Number.isInteger(pointer.ordinal)
    && pointer.ordinal >= 0 && pointer.ordinal < manifest.row_count, 'Invalid archive pointer');
  const restored = await restoreArchive(compressed, manifest);
  const record = restored.records[pointer.ordinal], data = JSON.parse(record);
  assert(data.event_key === pointer.event_key, 'Archive identity differs');
  assert(await scope.authorizeRecord(data), 'Archive access denied');
  return record;
}
