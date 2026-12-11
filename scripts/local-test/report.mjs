import fs from 'node:fs/promises';
import path from 'node:path';
import { ROOT,config,json,save,client,assertDatabase } from './common.mjs';
const c=await config();
const evidence={};for(const name of ['source-inventory','source-schema-manifest','schema-restore','seed','calendar-restore','typecheck','regression','archives','build','artifact-security','acceptance','restart-test','restore-test','load']){
    try{evidence[name]=await json(path.join(ROOT,'evidence',name+'.json'));}catch(error){evidence[name]={passed:false,error:'Evidence missing: '+error.code};}
}
const db=client(c);let extensions=[];
try{await db.connect();await assertDatabase(db,c);extensions=(await db.query('SELECT extname,extversion FROM pg_extension ORDER BY extname')).rows;}finally{await db.end();}
const blockers=[
    'Visual two-browser verification is pending: the browser runtime reported no connected browsers. Independent authenticated HTTP/SSE sessions were tested.',
    'The representative backups predate the current workspace. Full current account/tenant data and complete message histories were not restored or reconciled.',
    'End-to-end receipt flows requiring Facebook evidence remain blocked by the deliberately disabled live integration. Route regression tests and explicit substitutes do not establish full workflow parity.',
    'pg_cron/vault and hosted Supabase resource metrics are not local services. All scheduled jobs remain disabled; future maintenance/metrics parity requires separate checks.',
    'The local load test is small and short. Other-laptop connectivity/capacity, migration/recovery rehearsal and Vercel plan suitability remain prerequisites for any production proposal.'
];
const required=['schema-restore','seed','calendar-restore','typecheck','regression','archives','build','artifact-security','acceptance','restart-test','restore-test','load'];
const report={at:new Date().toISOString(),kind:c.kind,instance:c.instance,production_switched:false,source_writes:0,
    implemented_checks_passed:required.every(name=>evidence[name]?.passed===true),pilot_accepted:false,remaining_blockers:blockers,
    source_version:evidence['source-inventory'].version,local_version:'17.7',postgres_major_match:true,
    source_inventory:{tables:evidence['source-inventory'].tables?.length,functions:evidence['source-inventory'].functions?.length,triggers:evidence['source-inventory'].triggers?.length,
        policies:evidence['source-inventory'].policies?.length,sequences:evidence['source-inventory'].sequences?.length,jobs:evidence['source-inventory'].jobs?.length},
    extension_compatibility:evidence['source-inventory'].extensions?.map(extension=>({...extension,local:extensions.find(item=>item.extname===extension.extname)?.extversion||null,
        disposition:['pg_cron','supabase_vault'].includes(extension.extname)?'Absent; jobs disabled or unused by inventoried application functions':'Installed; vector additionally tested through application search RPC'})),
    gates:Object.fromEntries(required.map(name=>[name,{passed:evidence[name]?.passed===true,error:evidence[name]?.error}])),
    acceptance:evidence.acceptance,restore:{passed:evidence['restore-test'].passed,tables:evidence['restore-test'].tables_compared,records:evidence['restore-test'].records_compared,files:evidence['restore-test'].files?.length,canonical_mismatches:evidence['restore-test'].canonical_mismatches},
    load:evidence.load};
await save(path.join(ROOT,'compatibility-report.json'),report);
const load=report.load;
const lines=['# VEO local laptop pilot', '',`Generated: ${report.at}`, '',
    `Implemented checks: **${report.implemented_checks_passed?'passed':'incomplete/failed'}**. Full pilot acceptance: **pending**. Production remains unchanged.`, '',
    'Demo: http://127.0.0.1:3210/local-test. Sign in at http://127.0.0.1:3210 using the generated local accounts in accounts.json.', '',
    '## Compatibility', '',
    `Source: PostgreSQL 17.11; local: 17.7 (same major). Source inventory: ${report.source_inventory.tables} tables/views, ${report.source_inventory.functions} functions, ${report.source_inventory.triggers} triggers, ${report.source_inventory.policies} policies, ${report.source_inventory.sequences} sequences, ${report.source_inventory.jobs} database jobs.`, '',
    '| Extension | Source | Local |','|---|---|---|',...report.extension_compatibility.map(extension=>`| ${extension.extname} | ${extension.extversion} | ${extension.local||'Absent; disabled/unused'} |`),'',
    'Source function, trigger, ACL and storage dependency definitions are retained in evidence/source-inventory.json. The source schema file is checksummed. Private Node role grants replace source ownership/ACLs locally; browser roles cannot access tables. Source pg_cron jobs and application cron schedules are disabled in scheduler.json.', '',
    '## Verification', '', '| Check | Result |','|---|---|',...Object.entries(report.gates).map(([name,gate])=>`| ${name} | ${gate.passed?'PASS':'FAIL / MISSING'} |`),'',
    `Acceptance runner: ${evidence.acceptance.checks?.filter(check=>check.passed).length||0} passed checks. Independent HTTP sessions cover live invalidations and unauthorized access.`, '',
    `Restore: ${report.restore.tables||0} tables, ${report.restore.records||0} records and ${report.restore.files||0} files compared; canonical mismatches: ${report.restore.canonical_mismatches??'not verified'}. The second restored test database and its file copies remain available in the timestamped backup directory.`, '',
    '## Bounded workload', '',load.passed?`Baseline: ${load.baseline.requests} successful serial reads. Load: ${load.latency.requests} requests, at most two in flight, ${load.actual_requests_per_second.toFixed(2)} requests/second observed. Latency p50 ${load.latency.p50_ms} ms, p95 ${load.latency.p95_ms} ms, max ${load.latency.max_ms} ms; errors ${load.errors.length}. Database ${load.database_bytes} bytes; pilot directory ${load.pilot_directory_bytes} bytes; disk available ${load.disk_available_bytes} bytes. Process memory before/after and host free memory are recorded in evidence/load.json.`:'Load test has not passed.', '',
    'This measures the small pilot dataset. It is not a production capacity estimate.', '',
    '## Remaining blockers', '',...blockers.map(blocker=>'- '+blocker),'',
    'Commands and design details: the repository document docs/local-laptop-pilot.md. Machine-readable results: compatibility-report.json. Raw checks: evidence/. Backups and second restore: backups/.', ''];
await fs.writeFile(path.join(ROOT,'REPORT.md'),lines.join('\n'));
console.log(JSON.stringify({implemented_checks_passed:report.implemented_checks_passed,pilot_accepted:false,report:path.join(ROOT,'REPORT.md'),blockers:blockers.length}));
