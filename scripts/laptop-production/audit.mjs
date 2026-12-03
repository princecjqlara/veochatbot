import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { parseEnv } from 'node:util';
import { spawn } from 'node:child_process';
import pg from 'pg';
import { ROOT,repo,PROJECT,PUBLIC_ORIGIN,loadConfig,readJson,writeJson } from './config.mjs';
import { assertProjectCredentials } from '../lib/database-migration-safety.mjs';

const c=await loadConfig(),report={at:new Date().toISOString(),read_only:true,source_database_writes:0,vercel_mutations:0,
    public_origin:PUBLIC_ORIGIN,destination_confirmed:Boolean(c.destinationLaptop),production_switched:false};
const failures=[];
async function api(endpoint){
    const auth=await readJson(path.join(process.env.APPDATA,'com.vercel.cli/Data/auth.json'));
    if(!auth.token)throw Error('Vercel CLI login is missing');
    const response=await fetch('https://api.vercel.com'+endpoint,{headers:{authorization:'Bearer '+auth.token},signal:AbortSignal.timeout(12000)});
    const value=await response.json();if(!response.ok)throw Error('Vercel API '+response.status+': '+(value.error?.code||'read failed'));return value;
}
try{
    const team=await api('/v2/teams/'+PROJECT.orgId),project=await api('/v9/projects/'+PROJECT.projectId+'?teamId='+PROJECT.orgId);
    report.vercel={team:team.slug,plan:team.billing?.plan,billing_status:team.billing?.status,project:project.name,node_version:project.nodeVersion,
        current_production:project.targets?.production?{id:project.targets.production.id,url:project.targets.production.url,readyState:project.targets.production.readyState}:null};
    if(team.billing?.status!=='active')failures.push('Vercel billing status is '+team.billing?.status+'; resolve billing before depending on a production cutover.');
    try{const alias=await api('/v4/aliases/'+new URL(PUBLIC_ORIGIN).hostname+'?teamId='+PROJECT.orgId);report.vercel.public_alias={alias:alias.alias,deployment:alias.deployment?.id||alias.deploymentId};}catch(error){report.vercel.alias_verification_error=error.message;}
}catch(error){report.vercel_error=error.message;failures.push('Vercel account/deployment state could not be verified.');}
const env=parseEnv(await fs.readFile(path.join(repo,'.env.local'),'utf8'));let source;
try{
    const {connectionString}=assertProjectCredentials(env,env.VEO_DATABASE_PROJECT_REF);
    source=new pg.Client({connectionString,ssl:{rejectUnauthorized:false},application_name:'veo-production-preparation-read-only',
        connectionTimeoutMillis:6000,statement_timeout:4000,query_timeout:6000,options:'-c default_transaction_read_only=on'});source.on('error',()=>{});
    await source.connect();await source.query('BEGIN READ ONLY');
    report.source={project:env.VEO_DATABASE_PROJECT_REF,...(await source.query("SELECT current_setting('server_version') version,current_setting('transaction_read_only') read_only,pg_database_size(current_database())::text database_bytes")).rows[0]};
    report.source.health=(await source.query('SELECT public.veo_storage_status() value')).rows[0].value;
    report.source.estimates=(await source.query("SELECT n.nspname schema,c.relname name,c.reltuples::bigint estimated_rows FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN('public','app_private') AND c.relkind IN('r','p') ORDER BY 1,2")).rows;
    await source.query('ROLLBACK');
    const health=report.source.health;
    if(health?.optional_work_paused||health?.resource_pressure||health?.status==='critical')failures.push('Source database reports storage/resource pressure; a full fresh snapshot needs source-capacity admission first.');
}catch(error){report.source_error=error.code||'Source read unavailable';failures.push('Fresh source inventory could not be completed.');}
finally{await source?.end().catch(()=>{});}
report.current_machine={hostname:os.hostname(),total_memory_bytes:os.totalmem(),free_memory_bytes:os.freemem(),cpu_threads:os.cpus().length};
try{report.current_machine.sleep_settings=await new Promise((resolve,reject)=>{const child=spawn('powercfg.exe',['/query','SCHEME_CURRENT','SUB_SLEEP'],{windowsHide:true,stdio:['ignore','pipe','pipe']});let output='';child.stdout.on('data',chunk=>output+=chunk);child.on('error',reject);child.on('exit',code=>code===0?resolve(output):reject(Error('Power settings read failed')));});}catch(error){report.current_machine.power_error=error.message;}
try{report.pilot=await readJson('D:/VEO-Local-Test/compatibility-report.json');}catch{failures.push('Pilot evidence missing');}
try{report.tunnel_probe=await readJson(path.join(ROOT,'evidence/tunnel-probe.json'));}catch{}
try{report.tests=await readJson(path.join(ROOT,'evidence/tests.json'));}catch{}
report.blockers=[...failures,
    ...(!c.destinationLaptop?['The destination production laptop has not been confirmed.']:[]),
    ...(!c.tunnelOrigin?['A stable production tunnel and its request/data limits have not been selected and verified.']:[]),
    'The current pilot contains a small sample and generated test accounts. A full fresh database/file migration and reconciliation remain required.',
    'Production runtime, local health/resource metrics, database maintenance, receipt/message parity, startup supervision and off-device backups still need acceptance on the destination laptop.',
    'The Vercel external proxy path has not been tested with real sign-in, uploads, webhook verification and reconnecting event streams.'];
report.production_ready=false;await writeJson(path.join(ROOT,'readiness.json'),report);
await fs.writeFile(path.join(ROOT,'STATUS.md'),[
    '# VEO laptop production preparation','',`Checked: ${report.at}`,'',
    `Public address remains ${PUBLIC_ORIGIN}. Production has not been switched.`, '',
    'Prepared: protected loopback gateway; same-project Vercel external routing template; local Node scheduler manifest (disabled); automated gateway/scheduler tests.', '',
    `Focused tests: ${report.tests?.tests_passed||0} passed; overall ${report.tests?.passed?'pass':'not yet verified'}.`,
    `Vercel: ${report.vercel?.plan||'unverified'}; billing ${report.vercel?.billing_status||'unverified'}.`,
    `Source: PostgreSQL ${report.source?.version||'unverified'}; ${report.source?.database_bytes||'unknown'} database bytes; source writes: 0.`,
    `Tunnel diagnostic: ${report.tunnel_probe?.passed?'passed':'not passed'}; used only a synthetic diagnostic responder. No customer data was exposed.`, '',
    '## Required before a live switch','',...report.blockers.map(blocker=>'- '+blocker),'',
    'Prepared files: server.json (private), scheduler.json (disabled), vercel-edge/ (same existing project), readiness.json and evidence/.',
    'Repository instructions: docs/laptop-production.md.',''].join('\n'));
console.log(JSON.stringify({production_ready:false,source_read_only:report.source?.read_only,vercel_plan:report.vercel?.plan,billing_status:report.vercel?.billing_status,
    tunnel_probe:report.tunnel_probe?.passed||false,blockers:report.blockers,report:path.join(ROOT,'STATUS.md')}));
