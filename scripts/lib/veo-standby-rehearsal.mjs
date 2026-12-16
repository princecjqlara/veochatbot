import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {historyCodec, SHARD_OWNER, THIRD_HISTORY_OWNER} from '../../src/lib/veo-shard-history.mjs';

const digest = text => createHash('sha256').update(text).digest('hex');

// Re-key one complete group for comparison. No database calls or route changes.
export function prepareStandbyGroup(source, env) {
    assert(source.length > 0 && source.length <= 25);
    const before = historyCodec(env, SHARD_OWNER);
    const after = historyCodec(env, THIRD_HISTORY_OWNER);
    const first = source[0].pointer;
    const batch = randomUUID();
    const items = source.map(({pointer, key, sealed}) => {
        assert(pointer.owner === SHARD_OWNER && pointer.batch === first.batch &&
            pointer.tenant === first.tenant && pointer.page === first.page);
        const line = before.open(pointer, key, sealed);
        const target = {...pointer, owner: THIRD_HISTORY_OWNER, batch};
        const id = after.lookup(target, key);
        return {pointer: target, key, id, batch, sealed: after.seal(id, line)};
    });
    assert(new Set(items.map(item => item.id)).size === items.length);
    const proof = lines => digest(JSON.stringify(lines));
    const expected = proof(source.map(row => row.pointer.digest));
    function compare(data) {
        assert(data && Object.keys(data).length === items.length);
        const digests = items.map(({id, pointer, key}) => digest(after.open(pointer, key, data[id])));
        assert(proof(digests) === expected);
    }
    return {items, compare};
}

// Exercise the maximum reader batch with invented rows and undo the entire write.
// The caller already checked the installation fingerprint and opened a transaction.
export async function rehearseStandbyGroup(db, env) {
    const original = historyCodec(env, SHARD_OWNER);
    const scope = {owner: SHARD_OWNER, page: randomUUID(), tenant: randomUUID(), batch: randomUUID()};
    const source = Array.from({length: 25}, (_, seq) => {
        const key = randomUUID();
        const line = JSON.stringify({page_id: scope.page, event_key: key, status: 'done', payload: {seq}});
        const pointer = {...scope, digest: digest(line)};
        return {pointer, key, sealed: original.seal(original.lookup(pointer, key), line)};
    });
    const {items, compare} = prepareStandbyGroup(source, env);
    await db.query('SAVEPOINT standby_group');
    const result = await db.query(`INSERT INTO veo_messages.history(lookup,batch,sealed)
        SELECT decode(id,'hex'),batch,decode(sealed,'hex') FROM jsonb_to_recordset($1)
        AS r(id text,batch uuid,sealed text)`, [JSON.stringify(items.map(({id,batch,sealed}) => ({id,batch,sealed})))]);
    assert(result.rowCount === items.length);
    await db.query('SET LOCAL ROLE service_role');
    const read = await db.query('SELECT public.veo_read_sealed_batch($1,$2) data',
        [THIRD_HISTORY_OWNER, JSON.stringify(items.map(({id,batch}) => ({id,batch})))]);
    compare(read.rows[0].data);
    await db.query('ROLLBACK TO standby_group');
    const check = await db.query('SELECT count(*)::int n FROM veo_messages.history WHERE batch=$1', [items[0].batch]);
    assert(check.rows[0].n === 0);
    return items.length;
}
