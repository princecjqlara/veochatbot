// Run from a trusted maintenance host. Only category counts leave the process.
import assert from 'node:assert/strict';
import pg from 'pg';
import { maintenanceClient } from '../lib/veo-paused-maintenance.mjs';
import { secondaryClient } from '../lib/veo-second-database.mjs';
import { candidateOptions } from '../lib/veo-third-database.mjs';
import { SHARD_OWNER, THIRD_HISTORY_OWNER } from '../../src/lib/veo-shard-history.mjs';
import { measureCatalog, compareCatalog } from './catalog.mjs';

const dbs=[maintenanceClient(),secondaryClient(),new pg.Client({...candidateOptions(process.env),query_timeout:25000})];
try {
    assert.equal(process.argv.length,2);
    const snapshots=await Promise.all(dbs.map(async(db,i)=>{
        await db.connect();
        await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SET LOCAL statement_timeout='20s'; SET LOCAL lock_timeout='300ms'; SET LOCAL jit=off");
        if (i===0) {
            const {rows}=await db.query("SELECT to_regclass('public.contacts') IS NOT NULL AND to_regclass('veo_routing.lanes') IS NOT NULL AS ok");
            assert(rows[0].ok);
        } else {
            const {rows}=await db.query('SELECT id=$1 AS ok FROM veo_messages.identity',[[SHARD_OWNER,THIRD_HISTORY_OWNER][i-1]]);
            assert(rows.length===1&&rows[0].ok);
        }
        const snapshot=await measureCatalog(db);
        await db.query('ROLLBACK');
        return snapshot;
    }));
    console.table(compareCatalog(snapshots));
} catch(e) {
    console.error('Catalog check failed',e.code||e.name);
    process.exitCode=1;
} finally {
    await Promise.allSettled(dbs.map(db=>db.end()));
}
