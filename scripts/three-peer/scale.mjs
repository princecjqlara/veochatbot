// Recreate only cardinalities. Relationships within a slot are synthetic.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const peers = [1, 2, 3];
const fields = ['contacts', 'messages', 'linked', 'orders', 'payments'];
const emptyCounts = () => Object.fromEntries(fields.map(key => [key, 0]));
const total = (rows, key) => rows.reduce((sum, row) => sum + row[key], 0);

function validate(rows, owners) {
    assert(Array.isArray(rows) && rows.length === 1024 && Array.isArray(owners) && owners.length === 1024);
    assert(peers.every(peer => owners.includes(peer)), 'Each peer must own slots');
    const sorted = [...rows].sort((a, b) => a.slot - b.slot);
    for (const [slot, row] of sorted.entries()) {
        assert(row.slot === slot && peers.includes(owners[slot]), 'Missing or repeated slot or invalid owner');
        for (const key of fields) assert(Number.isSafeInteger(row[key]) && row[key] >= 0, 'Invalid count');
        assert(row.linked <= row.messages && (row.contacts || !(row.messages || row.orders))
            && (row.orders || !row.payments), 'Invalid fixture relationships');
    }
    assert(fields.reduce((n, key) => n + total(sorted, key), 0) <= 2_000_000, 'Fixture limit exceeded');
    return sorted;
}

function populate(db, rows) {
    db.exec(`
        PRAGMA foreign_keys = ON;
        BEGIN;
        CREATE TABLE slots(slot INTEGER PRIMARY KEY);
        CREATE TABLE contacts(slot INTEGER REFERENCES slots, id INTEGER CHECK(id>0),
            PRIMARY KEY(slot,id)) WITHOUT ROWID;
        CREATE TABLE messages(slot INTEGER, id INTEGER CHECK(id>0), contact INTEGER NOT NULL,
            PRIMARY KEY(slot,id), FOREIGN KEY(slot,contact) REFERENCES contacts) WITHOUT ROWID;
        CREATE TABLE linked(slot INTEGER, id INTEGER CHECK(id>0),
            PRIMARY KEY(slot,id), FOREIGN KEY(slot,id) REFERENCES messages) WITHOUT ROWID;
        CREATE TABLE orders(slot INTEGER, id INTEGER CHECK(id>0), contact INTEGER NOT NULL,
            PRIMARY KEY(slot,id), FOREIGN KEY(slot,contact) REFERENCES contacts) WITHOUT ROWID;
        CREATE TABLE payments(slot INTEGER, id INTEGER CHECK(id>0), order_id INTEGER NOT NULL,
            PRIMARY KEY(slot,id), FOREIGN KEY(slot,order_id) REFERENCES orders) WITHOUT ROWID;
    `);
    const claim = db.prepare('INSERT INTO slots VALUES (?)');
    const parents = { messages: 'contacts', orders: 'contacts', payments: 'orders' };
    const inserts = fields.map(key => {
        const parent = parents[key];
        const statement = db.prepare(`
            WITH RECURSIVE serial(i) AS (VALUES (1) UNION ALL SELECT i+1 FROM serial WHERE i < ?)
            INSERT INTO ${key} SELECT ?, i${parent ? ', 1 + (i-1) % ?' : ''} FROM serial`);
        return row => {
            if (row[key]) statement.run(row[key], row.slot, ...(parent ? [row[parent]] : []));
        };
    });
    for (const row of rows) {
        claim.run(row.slot);
        for (const insert of inserts) insert(row);
    }
    db.exec('COMMIT');
}

export function runScale(rows, owners) {
    const expected = validate(rows, owners);
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
    const databases = new Map();
    const seen = new Set();
    const loads = [];
    try {
        for (const peer of peers) {
            const db = new DatabaseSync(':memory:');
            databases.set(peer, db);
            populate(db, expected.filter(row => owners[row.slot] === peer));
        }
        for (const [peer, db] of databases) {
            assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
            assert.equal(db.prepare('PRAGMA foreign_key_check').get(), undefined);
            const slots = db.prepare('SELECT slot FROM slots').all();
            const counts = new Map();
            for (const { slot } of slots) {
                assert(!seen.has(slot) && owners[slot] === peer, 'Duplicate or misrouted slot');
                seen.add(slot);
                counts.set(slot, emptyCounts());
            }
            const load = { peer, slots: slots.length, ...emptyCounts() };
            for (const key of fields) {
                // Positive integer ordinals plus unique (slot,id) and max=count prove
                // every expected ID occurs exactly once within this exclusive slot.
                for (const { slot, n, last } of db.prepare(
                    `SELECT slot, count(*) n, max(id) last FROM ${key} GROUP BY slot`).all()) {
                    assert.equal(last, n);
                    counts.get(slot)[key] = n;
                    load[key] += n;
                }
                for (const [slot, actual] of counts) assert.equal(actual[key], expected[slot][key]);
            }
            loads.push(load);
        }
        assert.equal(seen.size, 1024);
        const totals = emptyCounts();
        for (const key of fields) {
            totals[key] = total(loads, key);
            assert.equal(totals[key], total(expected, key));
        }
        return { engine: 'sqlite-memory', synthetic: true, slots: seen.size, peers: loads, totals,
            singleCopy: true, integrity: true };
    } finally {
        for (const db of databases.values()) db.close();
    }
}
