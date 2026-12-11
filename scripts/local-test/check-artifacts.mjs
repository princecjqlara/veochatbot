import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ROOT,repo,config,save,digest } from './common.mjs';
const c=await config(),report={at:new Date().toISOString(),passed:false,static_files_checked:0};
const secrets=['pgPassword','restPassword','listenerPassword','jwtSecret','storageSecret','controlSecret','authSecret','accountPassword'].map(key=>Buffer.from(c[key]));
async function visit(directory){for(const entry of await fs.readdir(directory,{withFileTypes:true})){const file=path.join(directory,entry.name);assert(!entry.isSymbolicLink());if(entry.isDirectory())await visit(file);else{const bytes=await fs.readFile(file);assert(secrets.every(secret=>!bytes.includes(secret)),'Private pilot credential found in browser artifact');report.static_files_checked++;}}}
try{await visit(path.join(repo,'.next-local-test/static'));report.source_env_sha256=digest(await fs.readFile(path.join(repo,'.env.local')));report.passed=true;}
catch(e){report.error=e.message;process.exitCode=1;}
await save(path.join(ROOT,'evidence/artifact-security.json'),report);console.log(JSON.stringify(report));
