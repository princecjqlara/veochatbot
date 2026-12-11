// Exercise the same native fixture with four existing steps in one SQL
// statement, including a lock conflict in its second step.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {digest} from './lib/database-migration-safety.mjs';
const source='scripts/test-calendar-compaction-pg17.mjs',directory='.vercel/calendar-compaction';
let code=fs.readFileSync(source,'utf8');
const step="await db.query('SELECT app_private.veo_calendar_compact_step()');";
assert.equal(code.split(step).length,2,'Grouped fixture integration changed');
code=code.replace(step,"await db.query('SELECT app_private.veo_calendar_compact_step() FROM generate_series(1,4)');")
 .replace('ORDER BY page_id,message_id LIMIT 1','ORDER BY page_id,message_id OFFSET 300 LIMIT 1')
 .replace("await assert.rejects(db.query('SELECT app_private.veo_calendar_compact_step()'),",
  "await assert.rejects(db.query('SELECT app_private.veo_calendar_compact_step() FROM generate_series(1,4)'),")
 .replaceAll("from './lib/","from '../../scripts/lib/")
 .replace("directory+'/native-local.json'","directory+'/native-grouped-local.json'");
fs.mkdirSync(directory,{recursive:true});const generated=directory+'/test-native-grouped.mjs';fs.writeFileSync(generated,code);
const child=spawn(process.execPath,[generated],{windowsHide:true,stdio:'inherit'});
const exitCode=await new Promise((resolve,reject)=>{child.on('exit',resolve);child.on('error',reject);});
assert.equal(exitCode,0,'Native grouped fixture failed');
const file=directory+'/native-grouped-local.json',report=JSON.parse(fs.readFileSync(file,'utf8'));
assert(report.passed&&report.local_server_stopped&&report.production_connections===0);
report.source_test_sha256=digest(fs.readFileSync(source));
report.checks.push('a conflict in step two rolls back the earlier step in the same four-step statement');
fs.writeFileSync(file,JSON.stringify(report,null,2));
