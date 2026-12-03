import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ROOT,repo,runtime,client,assertCluster,assertDatabase,ident,pgTool,pgEnv,command,hashFile,writeJson } from './runtime-common.mjs';
import { objectKey } from './files.mjs';
import { dumpChecksums } from './dump-checksums.mjs';

const c=await runtime();
if(c.phase!=='migration')throw Error('Restore rehearsal requires a migration runtime; it never replaces the active database');
const stamp=new Date().toISOString().replace(/\D/g,''),parent=path.join(ROOT,'backups');
await fs.mkdir(parent,{recursive:true});
if(await fs.realpath(parent)!==parent||(await fs.lstat(parent)).isSymbolicLink())throw Error('Backup directory differs');
const directory=path.join(parent,'restore-rehearsal-'+stamp);await fs.mkdir(directory);
const restoreDatabase='veo_production_restore_'+stamp,db=client(c),admin=client(c,'postgres');let restored;
const report={at:new Date().toISOString(),passed:false,instance:c.instance,sourceDatabase:c.database,restoreDatabase,directory,
    sourceBusinessWrites:0,hostedDatabaseAccess:false,publicRoutingChanged:false,offDevice:false,files:[],stage:'starting'};
const dump=path.join(directory,'database.dump');
async function run(name,args,database=c.database) {
    const logfile=path.join(directory,name+'-'+report.stage+'.log'),log=await fs.open(logfile,'wx',0o600);
    try{await command(pgTool(name),args,pgEnv(c,database),{stdio:['ignore',log.fd,log.fd]});}
    catch(error){throw Error(name+' failed during '+report.stage+'; inspect '+logfile);}
    finally{await log.close();}
}
const stage=name=>{report.stage=name;console.log(JSON.stringify({stage:name,sourceDatabase:c.database,restoreDatabase}));};
try {
    await db.connect();await admin.connect();await assertCluster(db,c);await assertDatabase(db,c);await assertCluster(admin,c);
    const size=Number((await db.query('SELECT pg_database_size(current_database()) bytes')).rows[0].bytes),disk=await fs.statfs(ROOT);
    if(disk.bavail*disk.bsize<size*6+c.diskReserveBytes)throw Error('Insufficient disk headroom for a full restore rehearsal');
    stage('consistent-backup');
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ');await db.query('SET LOCAL lock_timeout=\'5s\'');
    await db.query('LOCK TABLE storage.objects,storage.buckets IN SHARE MODE');
    const snapshot=(await db.query('SELECT pg_export_snapshot() snapshot')).rows[0].snapshot;
    await run('pg_dump',['--format=custom','--no-owner','--no-publications','--no-subscriptions','--snapshot',snapshot,'--file',dump]);
    report.dump={file:dump,bytes:(await fs.stat(dump)).size,sha256:await hashFile(dump)};
    const objects=(await db.query('SELECT id,bucket_id,name,metadata,version FROM storage.objects ORDER BY bucket_id,name')).rows;
    await fs.mkdir(path.join(directory,'files'));
    for(const object of objects) {
        const key=objectKey(object.bucket_id,object.name),file=path.join(ROOT,'files',key),stat=await fs.lstat(file);
        if(!stat.isFile()||stat.isSymbolicLink()||await fs.realpath(file)!==file)throw Error('Invalid original storage entry');
        assert.equal(stat.size,Number(object.metadata?.size),'Original object size differs');
        assert.equal(await hashFile(file),object.metadata?.sha256,'Original object checksum differs');
        const backup=path.join(directory,'files',key);await fs.copyFile(file,backup,fs.constants.COPYFILE_EXCL);
        assert.equal(await hashFile(backup),object.metadata.sha256,'Backup object checksum differs');
        report.files.push({...object,key,bytes:stat.size,sha256:object.metadata.sha256});
    }
    await db.query('COMMIT');
    stage('configuration-backup');await fs.mkdir(path.join(directory,'configuration'));
    for(const name of ['runtime-config.json','server.json','.veo-production.json','postgrest.conf'])await fs.copyFile(path.join(ROOT,name),path.join(directory,'configuration',name),fs.constants.COPYFILE_EXCL);
    const environmentFile=path.join(repo,'.env.local');
    if(!(await fs.lstat(environmentFile)).isFile()||(await fs.lstat(environmentFile)).isSymbolicLink())throw Error('Private application environment must be a real file');
    await fs.copyFile(environmentFile,path.join(directory,'configuration/.env.local.private'),fs.constants.COPYFILE_EXCL);
    report.configuration=[];
    for(const name of await fs.readdir(path.join(directory,'configuration'))) {
        const file=path.join(directory,'configuration',name);report.configuration.push({name,bytes:(await fs.stat(file)).size,sha256:await hashFile(file)});
    }
    await run('pg_dumpall',['--roles-only','--no-role-passwords','--file',path.join(directory,'roles.sql')],'postgres');
    await writeJson(path.join(directory,'backup-manifest.json'),{...report,backupComplete:true,containsPrivateCredentials:true,publicRuntimeRecoveryPending:true});
    stage('restore-new-database');
    if((await admin.query('SELECT 1 FROM pg_database WHERE datname=$1',[restoreDatabase])).rowCount)throw Error('Restore database already exists');
    await admin.query('CREATE DATABASE '+ident(restoreDatabase)+' TEMPLATE template0');
    restored=client(c,restoreDatabase);await restored.connect();await assertCluster(restored,c);
    const toc=await command(pgTool('pg_restore'),['--list',dump],pgEnv(c,restoreDatabase));
    if(/\bSCHEMA - public\b/.test(toc.stdout))await restored.query('DROP SCHEMA public');
    assert.equal(await hashFile(dump),report.dump.sha256,'Backup dump changed');
    await run('pg_restore',['--exit-on-error','--single-transaction','--no-owner','--dbname',restoreDatabase,dump],restoreDatabase);
    await assertDatabase(restored,{...c,database:restoreDatabase});
    stage('compare-all-records');
    const expectedFile=path.join(directory,'backup-data.sql'),actualFile=path.join(directory,'restored-data.sql');
    await run('pg_restore',['--data-only','--no-owner','--no-privileges','--file',expectedFile,dump]);
    await run('pg_dump',['--data-only','--no-owner','--no-privileges','--no-publications','--no-subscriptions','--file',actualFile],restoreDatabase);
    const expected=await dumpChecksums(expectedFile),actual=await dumpChecksums(actualFile);
    assert.deepEqual(actual,expected,'Restored table counts, checksums or sequences differ');
    report.tables=Object.keys(expected.tables).length;report.records=Object.values(expected.tables).reduce((total,table)=>total+table.rows,0);
    report.sequences=expected.sequences.length;report.canonicalMismatches=0;
    await writeJson(path.join(directory,'data-reconciliation.json'),{passed:true,expected,actual});
    stage('restore-all-files');await fs.mkdir(path.join(directory,'restored-files'));
    const restoredObjects=(await restored.query('SELECT id,bucket_id,name,metadata,version FROM storage.objects ORDER BY bucket_id,name')).rows;
    assert.deepEqual(restoredObjects,objects,'Restored file metadata differs');
    for(const file of report.files) {
        const backup=path.join(directory,'files',file.key),target=path.join(directory,'restored-files',file.key);
        assert.equal(await hashFile(backup),file.sha256,'Backup file changed');
        await fs.copyFile(backup,target,fs.constants.COPYFILE_EXCL);assert.equal(await hashFile(target),file.sha256,'Restored file differs');
    }
    stage('restore-compatibility');
    // Physical relation identifiers are database-specific. Rebind only the restored copy,
    // after its original logical records have passed exact reconciliation.
    await restored.query('BEGIN');
    try{
        await restored.query('UPDATE local_backend_control.identity SET database_name=$1 WHERE singleton',[restoreDatabase]);
        await restored.query("UPDATE app_private.veo_calendar_compact_control SET source_oid='public.veo_calendar_messages'::regclass,enabled=false WHERE singleton");
        await restored.query("UPDATE app_private.veo_event_archive_control SET enabled=false,worker_token=NULL,lease_until=NULL,heap_file=pg_relation_filenode('public.veo_event_inbox'),heap_block=0 WHERE singleton");
        const roles=(await restored.query("SELECT has_schema_privilege('anon','public','USAGE') anon,has_schema_privilege('authenticated','public','USAGE') authenticated,has_schema_privilege('service_role','public','USAGE') service")).rows[0];
        assert.deepEqual(roles,{anon:false,authenticated:false,service:true});
        assert.equal(Number((await restored.query("SELECT '[1,0,0]'::extensions.vector OPERATOR(extensions.<=>) '[1,0,0]'::extensions.vector distance")).rows[0].distance),0);
        await restored.query('ROLLBACK');report.restoredCompatibility={roleBoundaries:true,vectorOperation:true,targetRebindingTransactionRolledBack:true};
    }catch(error){await restored.query('ROLLBACK');throw error;}
    await assertDatabase(db,c);
    report.fileCount=report.files.length;report.fileBytes=report.files.reduce((total,file)=>total+file.bytes,0);
    report.passed=true;report.stage='complete';report.elapsedMs=Date.now()-Date.parse(report.at);
    console.log(JSON.stringify({passed:true,restoreDatabase,tables:report.tables,records:report.records,files:report.fileCount,sequences:report.sequences,
        canonicalMismatches:0,offDevice:false,publicRoutingChanged:false}));
}catch(error){await db.query('ROLLBACK').catch(()=>{});report.error=error.message;process.exitCode=1;console.error(JSON.stringify({passed:false,stage:report.stage,error:error.message}));}
finally{await restored?.end().catch(()=>{});await db.end().catch(()=>{});await admin.end().catch(()=>{});
    await writeJson(path.join(directory,'restore-report.json'),report);await writeJson(path.join(ROOT,'evidence/backup-restore.json'),report);}
