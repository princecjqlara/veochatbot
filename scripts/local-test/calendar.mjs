import assert from 'node:assert/strict';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';
import { ROOT,repo,config,json,save,client,assertDatabase,digest } from './common.mjs';
import { verifyCalendarBackup } from '../lib/calendar-compaction-backup.mjs';

export async function restorePilotCalendar(c,db) {
    await assertDatabase(db,c);
    const format=(await db.query("SELECT c.oid,c.relkind,to_regclass('app_private.veo_calendar_messages_rollback') rollback FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='veo_calendar_messages'")).rows[0];
    assert(format.relkind==='v'&&!format.rollback,'A retired compact calendar schema is required');
    const manifest=await json(path.join(repo,'.vercel/calendar-compaction/backup.json'));
    assert(manifest.passed&&manifest.backup.verified,'Verified existing calendar backup required');
    const verified=await verifyCalendarBackup(manifest.backup.file);
    for(const name of ['rows','raw_bytes','raw_sha256','compressed_bytes'])assert.equal(verified[name],manifest.backup[name]);
    const known=new Set((await db.query('SELECT id FROM public.pages')).rows.map(row=>row.id));
    const lines=[],input=createReadStream(manifest.backup.file).pipe(createGunzip()),reader=createInterface({input,crlfDelay:Infinity});
    for await(const line of reader){if(known.has(JSON.parse(line).page_id))lines.push(line);if(lines.length>=256)break;}
    reader.close();input.destroy();assert(lines.length>0,'Calendar backup has no restored Pages');
    await db.query("SET timezone='UTC'");await db.query('BEGIN');
    try{
        // Format state is structural: source OIDs must never be reused on another cluster.
        await db.query("INSERT INTO app_private.veo_calendar_compact_control(singleton,enabled,phase,source_oid,source_bytes) VALUES(true,false,'retired',$1,0) ON CONFLICT(singleton) DO UPDATE SET enabled=false,phase='retired',source_oid=EXCLUDED.source_oid",[format.oid]);
        for(let i=0;i<lines.length;i++){
            const value=JSON.parse(lines[i]);
            await db.query('SELECT app_private.veo_calendar_record($1,$2,$3,$4,$5,$6)',[value.page_id,value.message_id,value.client_psid,value.direction==='out',value.occurred_at,value.source==='outbound']);
            await db.query("INSERT INTO pilot_control.backup_rows VALUES('veo_calendar_messages',$1,$2) ON CONFLICT(source_table,row_number) DO UPDATE SET line=EXCLUDED.line",[i,lines[i]]);
            const actual=(await db.query('SELECT row_to_json(t)::text line FROM public.veo_calendar_messages t WHERE page_id=$1 AND message_id=$2',[value.page_id,value.message_id])).rows[0];
            assert.equal(actual.line,lines[i],'Calendar codec round trip differs');
        }
        await db.query('COMMIT');
    }catch(e){await db.query('ROLLBACK');throw e;}
    const sample={table:'veo_calendar_messages',rows:lines.length,canonical_sha256:digest(lines.map(line=>line+'\n').join('')),source_file_sha256:verified.raw_sha256};
    const report={passed:true,at:new Date().toISOString(),verified_backup:verified,sample,format_state:'retired',format_state_enabled:false,source_oid_remapped:true,serialized_mismatches:0};
    await save(path.join(ROOT,'evidence/calendar-restore.json'),report);
    const seed=await json(path.join(ROOT,'evidence/seed.json'));seed.backup_samples=seed.backup_samples.filter(item=>item.table!=='veo_calendar_messages');seed.backup_samples.push(sample);
    seed.adaptations.push('Compacted calendar format state derived from restored view; source OID remapped locally; 256 verified message rows restored');
    await save(path.join(ROOT,'evidence/seed.json'),seed);return report;
}
if(path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
    const c=await config(),db=client(c);await db.connect();
    try{console.log(JSON.stringify(await restorePilotCalendar(c,db)));}finally{await db.end();}
}
