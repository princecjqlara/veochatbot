import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';
import { createHash, randomUUID } from 'node:crypto';
import { hash } from 'bcryptjs';
import { ROOT,repo,config,json,save,client,assertDatabase,ident,digest } from './common.mjs';
import { verifyMigrationBackup } from '../lib/migration-data.mjs';
import { restoreArchive,encodeEventKey } from '../../src/lib/veo-event-archive-codec.mjs';
import { openLaptopArchiveStore,encodeArchiveEnvelope } from '../lib/laptop-event-archive-store.mjs';
import { openFiles } from './files.mjs';
import pg from 'pg';

const c=await config(),db=client(c);await db.connect();await assertDatabase(db,c);
const pool=new pg.Pool({host:'127.0.0.1',port:c.pgPort,user:'postgres',password:c.pgPassword,database:c.database,max:1});
const report={at:new Date().toISOString(),source_writes:0,backup_samples:[],passed:false};
try{
    if((await db.query('SELECT count(*)::int n FROM public.veo_accounts')).rows[0].n)throw Error('Seed requires an empty pilot');
    const latest=await json(path.join(repo,'.vercel/database-migration/latest-account-backup.json'));
    const manifestFile=path.resolve(repo,latest.manifest),manifest=await json(manifestFile);
    console.log('Verifying existing account backup, including original row checksums...');
    const verified=await verifyMigrationBackup(manifestFile);await save(path.join(ROOT,'evidence/account-backup-verification.json'),verified);
    const selected=new Map();
    for(const name of ['pages','users','contacts','contact_profile_messages','chatbot_knowledge_chunks']){
        const item=manifest.tables.find(t=>t.name===name),lines=[];const input=createReadStream(path.join(path.dirname(manifestFile),item.file)).pipe(createGunzip());
        const reader=createInterface({input,crlfDelay:Infinity});
        for await(const line of reader){if(line)lines.push(line);if(lines.length>=(['pages','users'].includes(name)?100:80))break;}
        reader.close();input.destroy();selected.set(name,lines);
        const h=createHash('sha256');for(const line of lines)h.update(line+'\n');
        report.backup_samples.push({table:name,rows:lines.length,canonical_sha256:h.digest('hex'),source_file_sha256:item.sha256});
    }
    await db.query('BEGIN');
    await db.query('CREATE TABLE pilot_control.backup_rows(source_table text,row_number integer,line text NOT NULL,PRIMARY KEY(source_table,row_number))');
    for(const [name,lines] of selected)for(let i=0;i<lines.length;i++)await db.query('INSERT INTO pilot_control.backup_rows VALUES($1,$2,$3)',[name,i,lines[i]]);
    const archives=await json(path.join(repo,'.vercel/event-archive-backups/manifest.json')),archive=archives.archives[0];
    const pages=selected.get('pages').map(JSON.parse);
    if(!pages.some(page=>page.id===archive.page_id))throw Error('Verified archive Page missing from backup');
    const tenantA=archive.tenant_id,tenantB=randomUUID(),ownerA=randomUUID(),memberA=randomUUID(),ownerB=randomUUID(),pageA=archive.page_id,pageB=pages.find(page=>page.id!==pageA).id;
    const credentials=[];
    const password='veo-sha256:'+await hash(createHash('sha256').update(c.accountPassword).digest('base64'),12);
    for(const [id,email,name] of [[ownerA,'pilot-owner@veo.test','Pilot Owner'],[memberA,'pilot-member@veo.test','Pilot Member'],[ownerB,'pilot-other@veo.test','Other Tenant Owner']]){
        await db.query('INSERT INTO public.users(id,email,name,password_hash) VALUES($1,$2,$3,$4)',[id,email,name,password]);credentials.push({id,email,password:c.accountPassword});
    }
    await db.query("INSERT INTO public.veo_tenants(id,owner_id,name,launch_at) VALUES($1,$2,'Local Test A',now()),($3,$4,'Local Test B',now())",[tenantA,ownerA,tenantB,ownerB]);
    await db.query("INSERT INTO public.veo_accounts(user_id,tenant_id,role,parent_id,telegram_username,telegram_profile_completed_at) VALUES($1,$2,'owner',NULL,'pilotowner',now()+interval '1 year'),($3,$2,'member',$1,'pilotmember',now()+interval '1 year'),($4,$5,'owner',NULL,'pilotother',now()+interval '1 year')",[ownerA,tenantA,memberA,ownerB,tenantB]);
    for(const source of pages){
        const tenant=source.id===pageB?tenantB:tenantA;
        await db.query('INSERT INTO public.pages(id,fb_page_id,name,access_token,veo_tenant_id,veo_enabled,messaging_auto_tag_enabled) VALUES($1,$2,$3,$4,$5,true,false)',[source.id,source.fb_page_id,source.name,'local-test-disabled',tenant]);
        await db.query('INSERT INTO public.user_pages(user_id,page_id) VALUES($1,$2)',[tenant===tenantB?ownerB:ownerA,source.id]);
    }
    await db.query('INSERT INTO public.user_pages(user_id,page_id) VALUES($1,$2)',[memberA,pageA]);
    // Original serialized rows remain above. Only current, compatible contact columns go into the application.
    const columns=(await db.query("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='contacts' ORDER BY ordinal_position")).rows.map(r=>r.column_name);
    for(const line of selected.get('contacts')){
        const record=JSON.parse(line);if(!pages.some(p=>p.id===record.page_id))throw Error('Contact sample dependency missing');
        const names=columns.filter(name=>Object.hasOwn(record,name));
        await db.query('INSERT INTO public.contacts('+names.map(ident).join(',')+') SELECT '+names.map(ident).join(',')+' FROM json_populate_record(NULL::public.contacts,$1::json)',[line]);
    }
    const contactA=randomUUID(),contactB=randomUUID();
    await db.query("INSERT INTO public.contacts(id,page_id,psid,name) VALUES($1,$2,'pilot-a','Pilot Contact A'),($3,$4,'pilot-b','Pilot Contact B')",[contactA,pageA,contactB,pageB]);
    await db.query('COMMIT');
    // Restore a real archive through the preexisting verified envelope and codec.
    const compressed=await fs.readFile(path.join(repo,'.vercel/event-archive-backups',archive.id+'.gz'));
    if(digest(compressed)!==archive.compressed_sha256)throw Error('Existing archive compressed checksum differs');
    const restored=await restoreArchive(compressed,{...archive,sha256:archive.raw_sha256});
    const store=await openLaptopArchiveStore(path.join(ROOT,'archives'));await store.put(await encodeArchiveEnvelope(archive,compressed));
    const files=await openFiles(c,pool);
    for(const bucket of ['veo-event-archives','veo-event-archive-backups','veo-conversation-submissions','chatbot-media'])
        await db.query('INSERT INTO storage.buckets(id,name,public) VALUES($1,$1,false) ON CONFLICT(id) DO NOTHING',[bucket]);
    for(const bucket of ['veo-event-archives','veo-event-archive-backups'])await files.upload(bucket,archive.object_path,compressed,'application/gzip');
    const {archive_number:ignored,...fields}=archive;
    const names=Object.keys(fields).filter(name=>!['archive_number'].includes(name));
    await db.query('BEGIN');
    const inserted=(await db.query('INSERT INTO app_private.veo_event_archives('+names.map(ident).join(',')+') SELECT '+names.map(ident).join(',')+' FROM json_populate_record(NULL::app_private.veo_event_archives,$1::json) RETURNING archive_number',[JSON.stringify(fields)])).rows[0];
    for(let ordinal=0;ordinal<restored.records.length;ordinal++)await db.query('INSERT INTO app_private.veo_event_archive_keys VALUES($1,$2,$3)',[encodeEventKey(JSON.parse(restored.records[ordinal]).event_key),inserted.archive_number,ordinal]);
    await db.query('SELECT app_private.veo_project_history($1,$2)',[inserted.archive_number,restored.records]);
    await db.query('COMMIT');
    await save(path.join(ROOT,'accounts.json'),credentials);
    await save(path.join(ROOT,'fixture.json'),{tenantA,tenantB,ownerA,memberA,ownerB,pageA,pageB,contactA,contactB,archiveKey:JSON.parse(restored.records[0]).event_key,archiveId:archive.id});
    report.archive={id:archive.id,rows:restored.records.length,compressed_sha256:archive.compressed_sha256,raw_sha256:archive.raw_sha256};
    report.application_contacts=(await db.query('SELECT count(*)::int n FROM public.contacts')).rows[0].n;
    report.adaptations=['Separate random pilot accounts, tenants and Page memberships','Restored Page access tokens replaced with disabled placeholders','Original sampled rows retained verbatim in private backup_rows','Message/vector samples retained privately; their dependent application rows are not fully restored'];
    report.passed=true;console.log(JSON.stringify({passed:true,contacts:report.application_contacts,archive_rows:restored.records.length,accounts:'D:\\VEO-Local-Test\\accounts.json'}));
}catch(e){await db.query('ROLLBACK').catch(()=>{});report.error=e.message;process.exitCode=1;console.error(e.message);}
finally{await save(path.join(ROOT,'evidence/seed.json'),report);await db.end();await pool.end();}
