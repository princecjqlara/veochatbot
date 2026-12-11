import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { PGlite } from '@electric-sql/pglite';
import { encodeEventKey, decodeEventKey, packCompletedEvents, restoreArchive,
  readAuthorizedArchiveRecord, MAX_CHUNK_BYTES, pilotTableSql } from './lib/event-archive-pilot.mjs';

const page = '00000000-0000-4000-8000-000000000001', tenant = '00000000-0000-4000-8000-000000000002';
const record = (key, extra = '') => `{"event_key":${JSON.stringify(key)},"page_id":"${page}","status":"done","occurred_at":"2026-12-01T01:02:03.123456+00:00","payload":{"numeric":9007199254740993123,"text":${JSON.stringify(extra)}}}`;
const make = async () => (await packCompletedEvents([record('123:messaging:m_YWJj', 'hello\n世界')], new Map([[page, tenant]]))).chunks[0];

test('exact codec round-trips canonical IDs, channels and arbitrary fallback identities', () => {
  const keys = ['123:messaging:m_YWJj','123:standby:m_YWJj','123:changes:'+'a'.repeat(64),
    '00123:messaging:m_YWJj','18446744073709551616:messaging:m_YWJj',
    '123:messaging:m_AB','123:messaging:m_YQ==','unknown:format:😺', '0:changes:m_AA','123:messaging:m_YWJj\n'];
  for (const key of keys) assert.equal(decodeEventKey(encodeEventKey(key)), key);
  assert.equal(new Set(keys.map(key => encodeEventKey(key).toString('hex'))).size, keys.length);
  for (let i = 1; i <= 128; i++) {
    const key = '18446744073709551615:standby:m_' + randomBytes(i).toString('base64url');
    assert.equal(decodeEventKey(encodeEventKey(key)), key);
  }
  assert.throws(() => encodeEventKey('\ud800'));
  assert.throws(() => decodeEventKey(Buffer.from([9, 0])));
  assert.throws(() => decodeEventKey(Buffer.concat([Buffer.from([0]), Buffer.from('123:messaging:m_YWJj')])));
});

test('archive preserves original JSON bytes, large numeric values and microsecond timestamps', async () => {
  const chunk = await make(), restored = await restoreArchive(chunk.compressed, chunk.manifest);
  assert(restored.raw.equals(chunk.raw));
  assert.match(restored.records[0], /9007199254740993123/);
  assert.match(restored.records[0], /123456/);
});

test('level 3 gzip preserves complete source bytes and remains readable as codec 1', async () => {
  const lines = [record('123:messaging:m_YWJj', 'hello\n世界'), record('future:key', 'kept verbatim')];
  const mapping = new Map([[page, tenant]]);
  for (const gzipLevel of [1, 3]) {
    const chunk = (await packCompletedEvents(lines, mapping, { gzipLevel })).chunks[0];
    assert.equal(chunk.manifest.codec, 1);
    const restored = await restoreArchive(chunk.compressed, chunk.manifest);
    assert.deepEqual(restored.records, lines);
    assert.match(restored.records[0], /9007199254740993123/);
    assert.match(restored.records[0], /123456/);
  }
  for (const gzipLevel of [0, 6, 9, '3', null]) {
    await assert.rejects(packCompletedEvents(lines, mapping, { gzipLevel }), /Supported archive gzip levels/);
  }
});

test('packing respects byte/row limits, isolates Pages and skips oversized rows', async () => {
  const second = '00000000-0000-4000-8000-000000000003';
  const rows = Array.from({ length: 503 }, (_, i) => record(String(i), 'x'.repeat(700)));
  rows.push(record('oversize', 'x'.repeat(MAX_CHUNK_BYTES)));
  rows.push(record('other').replace(page, second));
  const result = await packCompletedEvents(rows, new Map([[page, tenant], [second, tenant]]));
  assert.equal(result.oversize, 1);
  assert.equal(result.chunks.reduce((n, c) => n + c.manifest.row_count, 0), 504);
  for (const chunk of result.chunks) {
    assert(chunk.raw.length <= MAX_CHUNK_BYTES && chunk.records.length <= 500);
    await restoreArchive(chunk.compressed, chunk.manifest);
  }
});

test('pending events, unknown tenancy and duplicate exact identities are refused', async () => {
  const mapping = new Map([[page, tenant]]);
  await assert.rejects(packCompletedEvents([record('a').replace('"done"', '"queued"')], mapping));
  await assert.rejects(packCompletedEvents([record('a')], new Map()));
  await assert.rejects(packCompletedEvents([record('a'), record('a')], mapping));
});

test('corrupt bytes, forged manifests, wrong Pages and output expansion are refused', async () => {
  const chunk = await make(), corrupt = Buffer.from(chunk.compressed); corrupt[12] ^= 0xff;
  await assert.rejects(restoreArchive(corrupt, chunk.manifest));
  for (const change of [{ sha256: '0'.repeat(64) }, { row_count: 2 }, { page_id: 'wrong' }, { codec: 2 }, { raw_bytes: MAX_CHUNK_BYTES + 1 }]) {
    await assert.rejects(restoreArchive(chunk.compressed, { ...chunk.manifest, ...change }));
  }
  const bomb = gzipSync(Buffer.alloc(MAX_CHUNK_BYTES + 1));
  await assert.rejects(restoreArchive(bomb, { ...chunk.manifest, compressed_bytes: bomb.length }));
});

test('record reads require tenant, Page, identity and current record authorization', async () => {
  const chunk = await make(), pointer = { archive_id: chunk.manifest.id, ordinal: 0, event_key: chunk.records[0].data.event_key };
  const scope = { tenantId: tenant, pageIds: new Set([page]), authorizeRecord: () => true };
  assert.equal(await readAuthorizedArchiveRecord(chunk.compressed, chunk.manifest, pointer, scope), chunk.records[0].text);
  for (const change of [{ tenantId: 'wrong' }, { pageIds: new Set() }, { authorizeRecord: undefined }, { authorizeRecord: () => false }]) {
    await assert.rejects(readAuthorizedArchiveRecord(chunk.compressed, chunk.manifest, pointer, { ...scope, ...change }));
  }
  for (const change of [{ ordinal: -1 }, { event_key: 'wrong' }, { archive_id: 'wrong' }]) {
    await assert.rejects(readAuthorizedArchiveRecord(chunk.compressed, chunk.manifest, { ...pointer, ...change }, scope));
  }
});

test('actual pilot SQL preserves source triggers, exact channel identities and immutable pointers', async () => {
  const lab = await PGlite.create();
  try {
    await lab.exec(`CREATE SCHEMA storage;
      CREATE TABLE storage.buckets(id text PRIMARY KEY,public boolean NOT NULL DEFAULT false);
      CREATE TABLE storage.objects(id uuid PRIMARY KEY,bucket_id text NOT NULL,name text NOT NULL,
        path_tokens text[] GENERATED ALWAYS AS(string_to_array(name,'/')) STORED,UNIQUE(bucket_id,name));
      CREATE TABLE public.veo_event_inbox(event_key text PRIMARY KEY,page_id uuid,occurred_at timestamptz,
        payload jsonb,status text,attempts integer,lease_until timestamptz,last_error text,
        next_attempt_at timestamptz,received_at timestamptz,conversation_key text);
      CREATE INDEX event_working ON public.veo_event_inbox(conversation_key) WHERE status<>'done';
      CREATE TABLE live_trigger_calls(n integer);INSERT INTO live_trigger_calls VALUES(0);
      CREATE FUNCTION public.count_live_insert() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN UPDATE live_trigger_calls SET n=n+1;RETURN NEW;END $$;
      CREATE TRIGGER live_insert AFTER INSERT ON public.veo_event_inbox FOR EACH ROW EXECUTE FUNCTION public.count_live_insert()`);
    const keys=['123:messaging:m_YWJj','123:standby:m_YWJj','unrecognized:fallback:key'];
    await lab.query('INSERT INTO public.veo_event_inbox SELECT * FROM json_populate_recordset(NULL::public.veo_event_inbox,$1::json)',
      ['['+keys.map(key=>record(key)).join(',')+']']);
    await lab.exec('UPDATE live_trigger_calls SET n=0');
    await lab.exec(pilotTableSql);
    const source=(await lab.query('SELECT row_to_json(i)::text record_text FROM public.veo_event_inbox i')).rows.map(row=>row.record_text);
    await lab.query('INSERT INTO pg_temp.pilot_event_base SELECT * FROM json_populate_recordset(NULL::pg_temp.pilot_event_base,$1::json)',
      ['['+source.join(',')+']']);
    assert.equal((await lab.query('SELECT n FROM live_trigger_calls')).rows[0].n,0,'A source trigger fired on a shadow insert');
    const chunk=(await packCompletedEvents(source,new Map([[page,tenant]]))).chunks[0],m=chunk.manifest;
    await lab.query(`INSERT INTO pg_temp.pilot_manifest
      (id,tenant_id,page_id,bucket,object_path,codec,row_count,raw_bytes,compressed_bytes,raw_sha256,first_at,last_at)
      VALUES($1,$2,$3,'private','one.gz',1,$4,$5,$6,$7,$8,$9)`,
      [m.id,tenant,page,m.row_count,m.raw_bytes,m.compressed_bytes,Buffer.from(m.sha256,'hex'),m.first_at,m.last_at]);
    const ledger=keys.map((event_key,ordinal)=>({event_key:'\\x'+encodeEventKey(event_key).toString('hex'),archive_id:m.id,ordinal}));
    await lab.query('INSERT INTO pg_temp.pilot_replay_binary SELECT * FROM json_populate_recordset(NULL::pg_temp.pilot_replay_binary,$1::json)',[JSON.stringify(ledger)]);
    const retry=await lab.query('INSERT INTO pg_temp.pilot_replay_binary SELECT * FROM json_populate_recordset(NULL::pg_temp.pilot_replay_binary,$1::json) ON CONFLICT(event_key) DO NOTHING RETURNING event_key',[JSON.stringify(ledger)]);
    assert.equal(retry.rows.length,0);
    const restored=(await lab.query('SELECT event_key,archive_id,ordinal FROM pg_temp.pilot_replay_binary')).rows;
    assert.equal(restored.length,3);
    for(const p of restored) {
      const text=await readAuthorizedArchiveRecord(chunk.compressed,m,{...p,event_key:decodeEventKey(p.event_key)},
        {tenantId:tenant,pageIds:new Set([page]),authorizeRecord:()=>true});
      assert.equal(text,source[p.ordinal]);
    }
    await assert.rejects(lab.query('INSERT INTO pg_temp.pilot_replay_binary VALUES($1,$2,0)',
      [encodeEventKey('another-key'),m.id]),error=>error.code==='23505');
    const archiveNumber=(await lab.query('SELECT archive_number FROM pg_temp.pilot_manifest WHERE id=$1',[m.id])).rows[0].archive_number;
    const compact=keys.map((key,ordinal)=>({event_key:'\\x'+encodeEventKey(key).toString('hex'),archive_number:archiveNumber,ordinal}));
    await lab.query('INSERT INTO pg_temp.pilot_replay_compact SELECT * FROM json_populate_recordset(NULL::pg_temp.pilot_replay_compact,$1::json)',[JSON.stringify(compact)]);
    const compactRetry=await lab.query('INSERT INTO pg_temp.pilot_replay_compact SELECT * FROM json_populate_recordset(NULL::pg_temp.pilot_replay_compact,$1::json) ON CONFLICT(event_key) DO NOTHING RETURNING event_key',[JSON.stringify(compact)]);
    assert.equal(compactRetry.rows.length,0);
    await assert.rejects(lab.query('INSERT INTO pg_temp.pilot_replay_compact VALUES($1,$2,0)',
      [encodeEventKey('another-key'),archiveNumber]),error=>error.code==='23505');
    await assert.rejects(lab.query('INSERT INTO pg_temp.pilot_replay_compact VALUES($1,$2,500)',
      [encodeEventKey('outside-chunk'),archiveNumber]),error=>error.code==='23514');
    assert.equal((await lab.query('SELECT count(*)::int n FROM public.veo_event_inbox')).rows[0].n,3);
    assert.equal((await lab.query('SELECT n FROM live_trigger_calls')).rows[0].n,0);
    await lab.exec('DROP TABLE pg_temp.pilot_replay_text,pg_temp.pilot_replay_binary,pg_temp.pilot_replay_compact,pg_temp.pilot_object_metadata,pg_temp.pilot_bucket_metadata,pg_temp.pilot_event_base,pg_temp.pilot_manifest');
  }finally{await lab.close();}
});
