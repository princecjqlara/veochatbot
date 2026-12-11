import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { ROOT,config,json,save,command,client,assertDatabase } from './common.mjs';
import { Session } from './test-client.mjs';
const c=await config(),fixture=await json(path.join(ROOT,'fixture.json')),accounts=await json(path.join(ROOT,'accounts.json'));
const session=await new Session().login(accounts[0]);
const report={at:new Date().toISOString(),scope:'Local pilot, 82 restored/synthetic contacts; not a production capacity estimate',max_concurrency:2,passed:false};
const percentile=(values,fraction)=>[...values].sort((a,b)=>a-b)[Math.min(values.length-1,Math.floor(values.length*fraction))];
const summarize=values=>({requests:values.length,p50_ms:Math.round(percentile(values,.5)),p95_ms:Math.round(percentile(values,.95)),max_ms:Math.round(Math.max(...values))});
async function request(){const start=performance.now(),r=await session.request('/api/workspace/contacts?page_id='+fixture.pageA);await r.arrayBuffer();return {status:r.status,ms:performance.now()-start};}
async function usage(){
    const runtime=await json(path.join(ROOT,'runtime.json')),pids=[runtime.supervisor,...runtime.children].join(',');
    const {stdout}=await command('powershell.exe',['-NoProfile','-Command',
        "$ids=@("+pids+"); @(Get-Process | Where-Object {$ids -contains $_.Id -or ($_.Path -and $_.Path.StartsWith('D:\\VEO-Local-Test\\'))} | Select-Object Id,ProcessName,WorkingSet64,PrivateMemorySize64) | ConvertTo-Json -Compress"]);
    const processes=JSON.parse(stdout);return {host_free_memory_bytes:os.freemem(),host_total_memory_bytes:os.totalmem(),processes};
}
async function diskUsage(directory){let bytes=0;for(const entry of await fs.readdir(directory,{withFileTypes:true})){const file=path.join(directory,entry.name);if(entry.isSymbolicLink())continue;bytes+=entry.isDirectory()?await diskUsage(file):(await fs.stat(file)).size;}return bytes;}
try{
    report.memory_before=await usage();const baseline=[];
    for(let n=0;n<12;n++){const result=await request();assert.equal(result.status,200);baseline.push(result.ms);}
    report.baseline=summarize(baseline);
    // Use half the measured successful serial rate, with a small absolute ceiling.
    const mean=baseline.reduce((a,b)=>a+b,0)/baseline.length,rate=Math.min(4,500/Math.max(1,mean));
    const total=Math.max(2,Math.min(32,Math.floor(rate*10)));report.target_requests_per_second=rate;
    const results=[],start=performance.now();let next=0;
    await Promise.all(Array.from({length:2},async()=>{for(;;){const index=next++;if(index>=total)return;await new Promise(resolve=>setTimeout(resolve,Math.max(0,start+index*1000/rate-performance.now())));results.push(await request());}}));
    report.duration_ms=Math.round(performance.now()-start);report.latency=summarize(results.map(r=>r.ms));report.errors=results.filter(r=>r.status!==200).map(r=>r.status);
    report.actual_requests_per_second=results.length/(report.duration_ms/1000);report.memory_after=await usage();
    const db=client(c);await db.connect();try{await assertDatabase(db,c);report.database_bytes=Number((await db.query('SELECT pg_database_size(current_database()) n')).rows[0].n);}finally{await db.end();}
    report.pilot_directory_bytes=await diskUsage(ROOT);const disk=await fs.statfs(ROOT);report.disk_available_bytes=disk.bavail*disk.bsize;
    report.passed=report.errors.length===0;
}catch(e){report.error=e.message;process.exitCode=1;}
if(!report.passed)process.exitCode=1;
await save(path.join(ROOT,'evidence/load.json'),report);console.log(JSON.stringify(report));
