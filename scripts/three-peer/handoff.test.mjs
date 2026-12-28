// Separate PostgreSQL instances, no app clients. Each step is a committed boundary.
// Restart the runner between steps, preserving only the two databases.
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, expect, test } from 'vitest';

const fence = readFileSync(new URL('./fence.sql',import.meta.url),'utf8');
const peers = [];
const facts = async (db, slot) => (await db.query(
    'SELECT slot, id, body, cents FROM facts WHERE slot=$1 ORDER BY id',[slot])).rows;
const lease = async (db, slot) => (await db.query(
    'SELECT peer, generation::int, active FROM veo_fence.slots WHERE slot=$1',[slot])).rows[0];
const journal = async (db, slot) => (await db.query(
    'SELECT destination, phase FROM transfers WHERE slot=$1',[slot])).rows[0];

beforeAll(async () => {
    for (const id of [1,2,3]) {
        const db = new PGlite();
        peers.push(db);
        await db.exec('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role');
        await db.exec(fence);
        await db.exec(`INSERT INTO veo_fence.identity(peer) VALUES (${id});
            CREATE TABLE facts(slot int, id int, body text NOT NULL, cents int NOT NULL, PRIMARY KEY(slot,id));
            CREATE TABLE transfers(slot int PRIMARY KEY, destination int NOT NULL, phase text NOT NULL);`);
    }
},60000);
afterAll(async () => {for (const db of peers) await db.close();});

async function seed(db, slot, owner) {
    await db.query('SELECT veo_fence.activate($1,$2,1)',[slot,owner]);
    await db.query("INSERT INTO facts VALUES ($1,1,'first',345),($1,2,'second',210)",[slot]);
}

async function advance(slot, from, to) {
    const source=peers[from-1], target=peers[to-1];
    const transfer=await journal(source,slot);
    if(!transfer){
        await source.transaction(async tx=>{
            await tx.query('SELECT veo_fence.freeze($1,$2,1)',[slot,from]);
            await tx.query("INSERT INTO transfers VALUES ($1,$2,'frozen')",[slot,to]);
        });
        return 'frozen';
    }
    expect(transfer.destination).toBe(to);
    if(transfer.phase==='retired')return 'retired';
    expect(await lease(source,slot)).toEqual({peer:from,generation:1,active:false});
    const original=await facts(source,slot);
    expect(original.length).toBeGreaterThan(0);
    const staged=await journal(target,slot);
    if(!staged){
        await target.transaction(async tx=>{
            for(const row of original)await tx.query(
                'INSERT INTO facts VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING',
                [slot,row.id,row.body,row.cents]);
            expect(await facts(tx,slot)).toEqual(original);
            await tx.query("INSERT INTO transfers VALUES ($1,$2,'staged')",[slot,to]);
        });
        return 'staged';
    }
    expect(staged.destination).toBe(to);
    if(staged.phase==='staged'){
        await target.transaction(async tx=>{
            await tx.exec('LOCK TABLE facts IN SHARE ROW EXCLUSIVE MODE');
            expect(await facts(tx,slot)).toEqual(original);
            await tx.query('SELECT veo_fence.activate($1,$2,2)',[slot,to]);
            await tx.query("UPDATE transfers SET phase='active' WHERE slot=$1",[slot]);
        });
        return 'active';
    }
    // Synthetic fixture only. A live retirement also requires a confirmed backup,
    // reader drain, an immutable manifest and protection against another transfer.
    expect(staged.phase).toBe('active');
    await target.transaction(async tx=>{
        await tx.query('SELECT veo_fence.lock_write($1,$2,2)',[slot,to]);
        const received=await facts(tx,slot);
        expect(received.filter(r=>original.some(o=>o.id===r.id))).toEqual(original);
        await source.transaction(async old=>{
            await old.query('DELETE FROM facts WHERE slot=$1',[slot]);
            await old.query("UPDATE transfers SET phase='retired' WHERE slot=$1",[slot]);
        });
    });
    return 'retired';
}

test.each([[1,2],[2,3],[3,1]])('resumes a transfer from %i to %i after each commit',async(from,to)=>{
    const slot=from;
    const source=peers[from-1],target=peers[to-1];
    await seed(source,slot,from);
    const original=await facts(source,slot);
    for(const expected of ['frozen','staged','active','retired','retired']){
        expect(await advance(slot,from,to)).toBe(expected);
        const leases=await Promise.all(peers.map(db=>lease(db,slot)));
        expect(leases.filter(l=>l?.active).map(l=>l.peer)).toEqual(
            ['active','retired'].includes(expected)?[to]:[]);
        await expect(source.query('SELECT veo_fence.lock_write($1,$2,1)',[slot,from])).rejects.toThrow(/Stale/);
        if(expected==='active'){
            await target.transaction(async tx=>{
                await tx.query('SELECT veo_fence.lock_write($1,$2,2)',[slot,to]);
                await tx.query("INSERT INTO facts VALUES ($1,3,'new',345)",[slot]);
            });
        }
    }
    expect(await facts(source,slot)).toEqual([]);
    expect(await facts(target,slot)).toEqual([...original,{slot,id:3,body:'new',cents:345}]);
});

test('a conflicting destination or changed row blocks activation and keeps the frozen source',async()=>{
    const slot=5;
    await seed(peers[0],slot,1);
    const original=await facts(peers[0],slot);
    await advance(slot,1,2);
    await expect(advance(slot,1,3)).rejects.toThrow();
    await advance(slot,1,2);
    await peers[1].exec("UPDATE facts SET cents=0 WHERE slot=5");
    await expect(advance(slot,1,2)).rejects.toThrow();
    expect(await facts(peers[0],slot)).toEqual(original);
    expect(await lease(peers[1],slot)).toBeUndefined();
});
