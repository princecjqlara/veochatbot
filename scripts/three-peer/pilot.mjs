// Local rehearsal only. No application client, credentials, files or network.
import assert from 'node:assert/strict';
import { peerSlot } from '../../src/lib/veo-peer-map.mjs';
import { createRequire } from 'node:module';

const ids = [1, 2, 3];
const tenant = '00000000-0000-4000-8000-000000000001';
const page = '00000000-0000-4000-8000-000000000002';

// Match veo_routing.slot in 202612150020_veo_virtual_customers.sql.
function slotOf(contact) {
    return peerSlot(tenant, page, contact);
}

function sampleContacts(owners) {
    const samples = new Map();
    for (let i = 0; i < 65536 && samples.size < ids.length; i++) {
        const contact = `synthetic-${i}`;
        samples.set(owners[slotOf(contact)], contact);
    }
    assert.equal(samples.size, 3, 'Each peer needs a synthetic sample');
    return samples;
}

function transaction(db, fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
        const value = fn();
        db.exec('COMMIT');
        return value;
    } catch (error) {
        db.exec('ROLLBACK');
        throw error;
    }
}

function initialize(db, id, owners) {
    db.exec(`
        PRAGMA foreign_keys=ON;
        CREATE TABLE leases(slot INTEGER PRIMARY KEY, generation INTEGER NOT NULL);
        CREATE TABLE contacts(contact TEXT PRIMARY KEY, slot INTEGER NOT NULL);
        CREATE TABLE calendar(event TEXT PRIMARY KEY, contact TEXT NOT NULL REFERENCES contacts ON DELETE CASCADE);
        CREATE TABLE bodies(event TEXT PRIMARY KEY REFERENCES calendar ON DELETE CASCADE, body TEXT NOT NULL);
        CREATE TABLE ledger(receipt TEXT PRIMARY KEY, event TEXT UNIQUE NOT NULL REFERENCES calendar ON DELETE CASCADE,
                            cents INTEGER NOT NULL);
        CREATE VIEW bundles AS SELECT slot, contact, event, body, receipt, cents
            FROM contacts JOIN calendar USING(contact) JOIN bodies USING(event) JOIN ledger USING(event);
    `);
    const claim = db.prepare('INSERT INTO leases VALUES (?,1)');
    owners.forEach((owner, slot) => { if (owner === id) claim.run(slot); });
}

function localCounts(db) {
    const counts = db.prepare(`SELECT
        (SELECT count(*) FROM contacts) contacts, (SELECT count(*) FROM calendar) calendar,
        (SELECT count(*) FROM bodies) bodies, (SELECT count(*) FROM ledger) ledger,
        count(*) bundles, coalesce(sum(cents),0) cents FROM bundles`).get();
    assert.equal(counts.calendar, counts.bundles);
    assert.equal(counts.bodies, counts.bundles);
    assert.equal(counts.ledger, counts.bundles);
    return { ...counts };
}

// One synthetic receipt per event exercises atomic dependent writes and retries.
function insert(db, { slot, contact, event, body, receipt, cents }) {
    db.prepare('INSERT INTO contacts VALUES (?,?) ON CONFLICT(contact) DO NOTHING').run(contact, slot);
    const added = db.prepare('INSERT INTO calendar VALUES (?,?) ON CONFLICT(event) DO NOTHING').run(event, contact);
    if (added.changes === 0) {
        assert(db.prepare(`SELECT 1 FROM bundles WHERE slot=? AND contact=? AND event=? AND body=?
                          AND receipt=? AND cents=?`).get(slot, contact, event, body, receipt, cents),
            'Conflicting webhook retry');
        return false;
    }
    db.prepare('INSERT INTO bodies VALUES (?,?)').run(event, body);
    db.prepare('INSERT INTO ledger VALUES (?,?,?)').run(receipt, event, cents);
    return true;
}

export function runPilot(owners) {
    assert(Array.isArray(owners) && owners.length === 1024 && Array.from(owners).every(id => ids.includes(id))
        && ids.every(id => owners.includes(id)), 'Expected 1024 slots distributed across peers 1, 2, 3');
    const contacts = sampleContacts(owners);
    const routes = owners.map(owner => ({ owner, generation: 1 }));
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
    const databases = new Map();
    const offline = new Set();
    function access(id) {
        if (offline.has(id)) throw new Error('Peer unavailable');
        return databases.get(id);
    }
    function routed(contact, action, route = routes[slotOf(contact)]) {
        const db = access(route.owner);
        const slot = slotOf(contact);
        return transaction(db, () => {
            if (!db.prepare('SELECT 1 FROM leases WHERE slot=? AND generation=?').get(slot, route.generation)) {
                throw new Error('Stale route');
            }
            return action(db, slot);
        });
    }
    function write(contact, seq, route) {
        const event = `${contact}-event-${seq}`;
        return routed(contact, (db, slot) => insert(db, {
            slot, contact, event, body: `fixture-${event}`, receipt: `receipt-${event}`, cents: 100
        }), route);
    }
    const read = (contact, route) => routed(contact, db =>
        db.prepare('SELECT * FROM bundles WHERE contact=? ORDER BY event').all(contact), route);
    function report() {
        const missing = ids.filter(id => offline.has(id));
        const rows = ids.filter(id => !offline.has(id)).map(id => localCounts(access(id)));
        const sum = key => rows.reduce((total, row) => total + row[key], 0);
        return {
            complete: missing.length === 0, missing,
            totals: missing.length ? null : { contacts: sum('contacts'), events: sum('bundles'), cents: sum('cents') }
        };
    }
    try {
        for (const id of ids) {
            databases.set(id, new DatabaseSync(':memory:'));
            initialize(access(id), id, owners);
        }
        for (const contact of contacts.values()) {
            assert.equal(write(contact, 0), true);
            assert.equal(write(contact, 0), false);
        }
        const outages = ids.map(down => {
            offline.add(down);
            for (const [id, contact] of contacts) {
                if (id === down) {
                    assert.throws(() => write(contact, down), /Peer unavailable/);
                    assert.throws(() => read(contact), /Peer unavailable/);
                } else {
                    assert.equal(write(contact, down), true);
                    assert(read(contact).some(row => row.event === `${contact}-event-${down}`));
                }
            }
            const partial = report();
            assert.deepEqual(partial, { complete: false, missing: [down], totals: null });
            offline.delete(down);
            return partial;
        });
        const peers = ids.map(id => {
            const counts = localCounts(access(id));
            assert.equal(counts.contacts, 1);
            assert.equal(counts.bundles, 3);
            assert.equal(read(contacts.get(id)).length, 3);
            return { id, ...counts };
        });
        const before = report();
        assert.deepEqual(before.totals, { contacts: 3, events: 9, cents: 900 });

        // Single-process handoff rehearsal. A crash-safe distributed cutover
        // needs durable coordination and recovery outside this simulation.
        const contact = contacts.get(1);
        const slot = slotOf(contact);
        const stale = routes[slot];
        const next = { owner: 2, generation: stale.generation + 1 };
        const source = access(stale.owner);
        const target = access(next.owner);
        const rows = transaction(source, () => {
            assert.equal(source.prepare('DELETE FROM leases WHERE slot=? AND generation=?')
                .run(slot, stale.generation).changes, 1);
            return source.prepare('SELECT * FROM bundles WHERE slot=? ORDER BY event').all(slot);
        });
        assert.throws(() => write(contact, 4, stale), /Stale route/);
        assert.throws(() => write(contact, 4, next), /Stale route/);
        transaction(target, () => {
            for (const row of rows) assert(insert(target, row));
            assert.deepEqual(target.prepare('SELECT * FROM bundles WHERE slot=? ORDER BY event').all(slot), rows);
        });
        source.prepare('DELETE FROM contacts WHERE slot=?').run(slot);
        target.prepare('INSERT INTO leases VALUES (?,?)').run(slot, next.generation);
        routes[slot] = next;
        assert.throws(() => read(contact, stale), /Stale route/);
        assert.throws(() => write(contact, 4, { ...next, generation: 1 }), /Stale route/);
        assert.equal(write(contact, 0), false);
        assert.deepEqual(read(contact), rows);
        assert.deepEqual(report(), before);
        return {
            engine: 'sqlite-memory', peers, duplicateWebhooks: 4, outages,
            reroute: { from: stale.owner, to: next.owner, generation: next.generation, events: rows.length },
            report: report()
        };
    } finally {
        for (const db of databases.values()) db.close();
    }
}
