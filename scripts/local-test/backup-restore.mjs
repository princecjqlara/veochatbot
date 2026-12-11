import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ROOT,config,client,assertDatabase,json,save,digest,ident,command,pgTool,pgEnv } from './common.mjs';
import { objectKey } from './files.mjs';
import { openLaptopArchiveStore } from '../lib/laptop-event-archive-store.mjs';

const c=await config(),stamp=new Date().toISOString().replace(/[^0-9]/g,''),directory=path.join(ROOT,'backups',stamp);
await fs.mkdir(directory,{recursive:true});
const report={at:new Date().toISOString(),passed:false,source_writes:0,directory,restore_database:'veo_local_restore_'+stamp};
const db=client(c),admin=client(c,'postgres');let restored;
async function fingerprint(connection){
    await connection.query("SET timezone='UTC';SET datestyle='ISO,YMD';SET extra_float_digits=3");
    const tables=(await connection.query("SELECT n.nspname schema,c.relname name FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN('public','app_private','storage','auth','pilot_control') AND c.relkind='r' ORDER BY 1,2")).rows;
    const records=[];
    for(const table of tables){const lines=(await connection.query('SELECT row_to_json(t)::text line FROM '+ident(table.schema)+'.'+ident(table.name)+' t ORDER BY row_to_json(t)::text')).rows.map(row=>row.line);
        records.push({...table,rows:lines.length,canonical_sha256:digest(lines.map(line=>line+'\n').join(''))});}
    return records;
}
try{
    await db.connect();await assertDatabase(db,c);await admin.connect();
    // Block storage metadata writes/deletes until files and the exported SQL snapshot are copied.
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ');await db.query('LOCK TABLE storage.objects,storage.buckets IN SHARE MODE');
    const snapshot=(await db.query('SELECT pg_export_snapshot() snapshot')).rows[0].snapshot;
    const tables=await fingerprint(db);report.original_tables=tables;
    const sequences=(await db.query("SELECT schemaname,sequencename,last_value,start_value,increment_by,cycle FROM pg_sequences WHERE schemaname IN('public','app_private') ORDER BY 1,2")).rows;
    report.original_sequences=sequences;
    const dump=path.join(directory,'database.dump');
    await command(pgTool('pg_dump'),['--format=custom','--no-owner','--file',dump,'--snapshot',snapshot],pgEnv(c));
    report.dump_sha256=digest(await fs.readFile(dump));
    const objects=(await db.query('SELECT bucket_id,name,metadata FROM storage.objects ORDER BY bucket_id,name')).rows;
    await fs.mkdir(path.join(directory,'files'));report.files=[];
    for(const object of objects){const key=objectKey(object.bucket_id,object.name),source=path.join(ROOT,'files',key);
        const stat=await fs.lstat(source);assert(stat.isFile()&&!stat.isSymbolicLink());assert.equal(await fs.realpath(source),source);
        const bytes=await fs.readFile(source);assert.equal(digest(bytes),object.metadata.sha256);assert.equal(bytes.length,Number(object.metadata.size));
        await fs.writeFile(path.join(directory,'files',key),bytes,{flag:'wx'});report.files.push({key,sha256:digest(bytes),bytes:bytes.length});}
    await db.query('COMMIT');
    const archiveStore=await openLaptopArchiveStore(path.join(ROOT,'archives'));report.archive_verification=await archiveStore.verify();
    await fs.cp(path.join(ROOT,'archives'),path.join(directory,'archives'),{recursive:true,filter:async(source)=>!(await fs.lstat(source)).isSymbolicLink()});
    await save(path.join(directory,'backup-manifest.json'),{...report,backup_complete:true,tables,objects});
    assert.equal(digest(await fs.readFile(dump)),report.dump_sha256);
    await admin.query('CREATE DATABASE '+ident(report.restore_database));restored=client(c,report.restore_database);
    await command(pgTool('pg_restore'),['--exit-on-error','--single-transaction','--no-owner','--dbname',report.restore_database,dump],pgEnv(c,report.restore_database));
    await restored.connect();await assertDatabase(restored,c,report.restore_database);
    report.restored_tables=await fingerprint(restored);assert.deepEqual(report.restored_tables,tables);
    report.restored_sequences=(await restored.query("SELECT schemaname,sequencename,last_value,start_value,increment_by,cycle FROM pg_sequences WHERE schemaname IN('public','app_private') ORDER BY 1,2")).rows;
    assert.deepEqual(report.restored_sequences,sequences);
    await fs.mkdir(path.join(directory,'restored-files'));
    for(const file of report.files){const source=path.join(directory,'files',file.key);assert.equal(digest(await fs.readFile(source)),file.sha256);
        const target=path.join(directory,'restored-files',file.key);await fs.copyFile(source,target);assert.equal(digest(await fs.readFile(target)),file.sha256);}
    const restoredArchive=await openLaptopArchiveStore(path.join(directory,'archives'));assert.deepEqual(await restoredArchive.verify(),report.archive_verification);
    // Verify canonical source sample records against the manifest again after the round trip.
    const seed=await json(path.join(ROOT,'evidence/seed.json'));
    for(const table of seed.backup_samples){const rows=(await restored.query('SELECT line FROM pilot_control.backup_rows WHERE source_table=$1 ORDER BY row_number',[table.table])).rows;
        assert.equal(rows.length,table.rows);assert.equal(digest(rows.map(row=>row.line+'\n').join('')),table.canonical_sha256);}
    report.tables_compared=tables.length;report.records_compared=tables.reduce((sum,table)=>sum+table.rows,0);report.canonical_mismatches=0;report.passed=true;
    console.log(JSON.stringify({passed:true,database:report.restore_database,tables:report.tables_compared,records:report.records_compared,files:report.files.length,canonical_mismatches:0}));
}catch(error){await db.query('ROLLBACK').catch(()=>{});report.error=error.message;console.error(error.message);process.exitCode=1;}
finally{await restored?.end().catch(()=>{});await db.end().catch(()=>{});await admin.end().catch(()=>{});await save(path.join(ROOT,'evidence/restore-test.json'),report);await save(path.join(directory,'restore-test.json'),report);}
