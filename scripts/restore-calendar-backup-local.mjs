// Prove a complete production backup can restore into a separate local PG17
// database. No production credentials or connections are opened by this tool.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createGunzip} from 'node:zlib';
import {pipeline} from 'node:stream/promises';
import {from as copyFrom} from 'pg-copy-streams';
import pg from 'pg';
import {verifyCalendarBackup} from './lib/calendar-compaction-backup.mjs';
const directory='.vercel/calendar-compaction',backup=JSON.parse(fs.readFileSync(directory+'/backup.json','utf8')).backup;
assert(backup.verified&&backup.consistent_snapshot,'Verified backup required');
const root=path.resolve('.vercel/physical-reclaim-20261202'),binary=path.join(root,'tools/pgsql/bin'),data=path.join(root,'tools/local-data');
const database='veo_calendar_restore_'+Date.now(),config={host:'127.0.0.1',port:55439,user:'postgres',database,connectionTimeoutMillis:4000,query_timeout:120000};
const admin=new pg.Client({...config,database:'postgres'}),db=new pg.Client(config);
const report={at:new Date().toISOString(),production_connections:0,backup_file:backup.file};let started=false,created=false;
const command=args=>new Promise((resolve,reject)=>{const child=spawn(path.join(binary,'pg_ctl.exe'),args,{windowsHide:true,env:{...process.env,PATH:binary+';'+process.env.PATH},stdio:['ignore','pipe','pipe']});let output='';child.stdout.on('data',b=>output+=b);child.stderr.on('data',b=>output+=b);child.on('error',reject);child.on('exit',code=>resolve({code,output}));});
try{
 const verified=await verifyCalendarBackup(backup.file);assert.equal(verified.raw_sha256,backup.raw_sha256);assert.equal(verified.rows,backup.rows);
 assert.equal((await command(['status','-D',data])).code,3,'Local PG17 cluster already in use');
 const launch=await command(['start','-D',data,'-l',path.join(root,'local-server.log'),'-o','-h 127.0.0.1 -p 55439 -c shared_buffers=16MB -c max_connections=15 -c max_wal_senders=0 -c wal_level=minimal','-w','-t','20']);
 assert.equal(launch.code,0,launch.output);started=true;await admin.connect();await admin.query('CREATE DATABASE '+database);created=true;await db.connect();
 assert((await db.query('SHOW server_version')).rows[0].server_version.startsWith('17.'));
 await db.query("SET timezone='UTC';SET datestyle='ISO,YMD';SET work_mem='4MB';SET maintenance_work_mem='4MB';SET jit=off;SET max_parallel_workers_per_gather=0");
 await db.query('CREATE TABLE raw_records(line text);CREATE TABLE restored(page_id uuid NOT NULL,message_id text NOT NULL,client_psid text NOT NULL,direction text NOT NULL,occurred_at timestamptz NOT NULL,source text NOT NULL,PRIMARY KEY(page_id,message_id))');
 console.log(JSON.stringify({stage:'restore-complete-backup',rows:backup.rows}));
 await pipeline(fs.createReadStream(backup.file),createGunzip(),db.query(copyFrom("COPY raw_records(line) FROM STDIN WITH(FORMAT csv,DELIMITER E'\\t',QUOTE E'\\x01')")));
 await db.query('INSERT INTO restored SELECT (json_populate_record(NULL::restored,line::json)).* FROM raw_records');
 const result=(await db.query('SELECT count(*)::int rows,count(*) FILTER(WHERE row_to_json(r)::text IS DISTINCT FROM b.line)::int mismatches FROM raw_records b LEFT JOIN restored r ON r.page_id=(b.line::jsonb->>\'page_id\')::uuid AND r.message_id=b.line::jsonb->>\'message_id\'')).rows[0];
 assert.equal(result.rows,backup.rows);assert.equal(result.mismatches,0,'Native restored record differs');
 Object.assign(report,verified,{mismatches:0,all_serialized_columns_identical:true,exact_primary_key_restored:true,passed:true});
}catch(error){report.passed=false;report.error=error.message;report.code=error.code;process.exitCode=1;}
finally{
 await db.end().catch(()=>{});if(created){await admin.query('DROP DATABASE '+database);report.local_database_removed=true;}await admin.end().catch(()=>{});
 if(started){report.local_server_stopped=(await command(['stop','-D',data,'-m','fast','-w','-t','20'])).code===0;if(!report.local_server_stopped){report.passed=false;process.exitCode=1;}}
 report.finished_at=new Date().toISOString();fs.writeFileSync(directory+'/restore-backup'+(report.passed?'':'-attempt')+'.json',JSON.stringify(report,null,2));console.log(JSON.stringify(report));
}
