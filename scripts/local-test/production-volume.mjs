// Loopback-only exercise. Run after local:build with the pilot stopped.
// Clone the fixture, seed synthetic contacts and discard only this run's clone.
import './egress-guard.cjs';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { ROOT, repo, config, json, client, command, pgEnv, pgTool, assertDatabase, ident, save } from './common.mjs';
import { environment } from './environment.mjs';
import { Session, rest } from './test-client.mjs';

const c=await config(), env=await environment(c);
const fixture=await json(path.join(ROOT,'fixture.json')),accounts=await json(path.join(ROOT,'accounts.json'));
const stamp=randomBytes(8).toString('hex'), name='veo_local_restore_volume_'+stamp;
const report={at:new Date().toISOString(),scope:'isolated pilot clone',stages:[],phase:'preflight'};
const admin=client(c,'postgres'),db=client(c,name);
const children=[];
let started=false,created=false;
const ctl=async action=>command(pgTool('pg_ctl'),[action,'-D',path.join(ROOT,'database'),'-w','-t','45',
    ...(action==='start'?['-l',path.join(ROOT,'postgres.log')]:['-m','fast'])],pgEnv(c));
function launch(binary,args,extra={}){
    const child=spawn(binary,args,{cwd:repo,windowsHide:true,stdio:'ignore',env:{...process.env,...env,...extra}});
    children.push(child);child.on('error',()=>{report.launchError=true;});
}
async function until(ready){
    for(let n=0;n<100;n++){
        if(report.launchError||children.some(child=>child.exitCode!==null))throw Error('Pilot service failed');
        if(await ready().catch(()=>false))return;
        await wait(400);
    }
    throw Error('Readiness timeout');
}
function percent(values,p){
    const sorted=[...values].sort((a,b)=>a-b);
    return Math.round(sorted[Math.max(0,Math.ceil(p*sorted.length)-1)]||0);
}
async function traffic(sessions,rate,seconds,cap){
    const start=performance.now(),pending=new Set(),latency=[],codes={};
    let missed=0,peak=0,invalid=0;
    async function request(i){
        const session=sessions[i%sessions.length],t=performance.now();
        const category=i%10;
        const endpoint=category===0?'/api/auth/session':category===1?'/api/workspace/context':
            '/api/workspace/contacts?page_id='+fixture.pageA+
            (category===2?'&search=Volume%20'+stamp.slice(0,5):'&offset='+((i*25)%2000));
        try{
            const response=await session.request(endpoint,{signal:AbortSignal.timeout(12000)});
            codes[response.status]=(codes[response.status]||0)+1;
            const body=await response.json();
            if(!response.ok||!(category===0?body.user?.id:category===1?body.scope?.launch_at:body.items?.length))invalid++;
        }catch{invalid++;}
        latency.push(performance.now()-t);
    }
    for(let i=0;i<rate*seconds;i++){
        const due=start+1000*i/rate;
        if(due>performance.now())await wait(due-performance.now());
        if(pending.size>=cap || performance.now()-due>500){missed++;continue;}
        const p=request(i).finally(()=>pending.delete(p));pending.add(p);peak=Math.max(peak,pending.size);
    }
    await Promise.allSettled(pending);
    const stage={rate,seconds,cap,peak,offered:rate*seconds,completed:latency.length,missed,invalid,codes,
        p50:percent(latency,.5),p95:percent(latency,.95),p99:percent(latency,.99),
        achieved:+(latency.length*1000/(performance.now()-start)).toFixed(2)};
    report.stages.push(stage);console.log(JSON.stringify(stage));
}
try{
    assert((await json(path.join(ROOT,'scheduler.json'))).enabled===false);
    assert((await json(path.join(ROOT,'evidence/build.json'))).passed===true);
    for(const port of [c.pgPort,c.appPort,c.restPort,c.servicePort]){
        const server=net.createServer();server.listen(port,'127.0.0.1');await once(server,'listening');server.close();
    }
    const disk=await fs.statfs(ROOT);assert(disk.bavail*disk.bsize>2_000_000_000);
    await ctl('start');started=true;
    const pilot=client(c);
    try{await pilot.connect();await assertDatabase(pilot,c);}finally{await pilot.end();}
    report.phase='clone';
    await admin.connect();await admin.query("SET statement_timeout='120s'");
    await admin.query('CREATE DATABASE '+ident(name)+' TEMPLATE '+ident(c.database));created=true;
    await db.connect();await assertDatabase(db,c,name);
    report.phase='seed';
    await db.query("SET statement_timeout='90s'; BEGIN; SET LOCAL session_replication_role=replica");
    // Fixture generation only. All subsequent requests use normal triggers.
    await db.query(`INSERT INTO public.contacts(id,page_id,psid,name,last_interaction_at)
        SELECT gen_random_uuid(),$1,'load-'||$2||'-'||n,'Volume '||$2||' '||n,now()-n*interval '1 second'
        FROM generate_series(1,66972) n`,[fixture.pageA,stamp]);
    await db.query('COMMIT; ANALYZE public.contacts');
    report.contacts=(await db.query('SELECT count(*)::int n FROM public.contacts')).rows[0].n;
    const procedures=await db.query("SELECT proname FROM pg_proc WHERE pronamespace='public'::regnamespace");
    const {applicationRpcs}=await import('../lib/application-rpcs.mjs');
    const calls=[...applicationRpcs().calls],known=new Set(procedures.rows.map(x=>x.proname));
    report.rpcNames={expected:calls.length,present:calls.filter(x=>known.has(x)).length};
    report.phase='rest';
    launch(path.join(ROOT,'tools/postgrest/postgrest.exe'),[path.join(ROOT,'postgrest.conf')],
        {PGRST_DB_URI:'postgresql://authenticator:'+encodeURIComponent(c.restPassword)+'@127.0.0.1:'+c.pgPort+'/'+name});
    await until(async()=>{
        const r=await rest(c,'/contacts?select=id&limit=1&psid=eq.load-'+stamp+'-1',{signal:AbortSignal.timeout(1500)});
        return r.ok&&(await r.json()).length===1;
    });
    report.phase='app';
    launch(process.execPath,[path.join(repo,'node_modules/next/dist/bin/next'),'start','-H','127.0.0.1','-p',String(c.appPort)]);
    await until(async()=>(await fetch('http://127.0.0.1:3210/api/auth/providers',{signal:AbortSignal.timeout(2500)})).ok);
    report.phase='login';
    const sessions=[];
    for(let i=0;i<4;i++)sessions.push(await new Session().login(accounts[i%2]));
    const first=await sessions[0].request('/api/workspace/contacts?page_id='+fixture.pageA+'&offset=25');
    assert(first.ok&&(await first.json()).items.some(r=>r.name?.startsWith('Volume '+stamp)));
    report.phase='traffic';
    for(const [rate,seconds,cap] of [[5,10,8],[30,60,16],[60,20,24],[100,5,32]]){
        await traffic(sessions,rate,seconds,cap);
        const stage=report.stages.at(-1);
        if(stage.invalid>stage.completed*.05 || stage.missed>stage.offered*.3)break;
    }
    report.phase='events';
    const page=(await db.query('SELECT fb_page_id FROM public.pages WHERE id=$1',[fixture.pageA])).rows[0].fb_page_id;
    const prefix='load-'+stamp+'-';
    let next=0,failures=0;
    const times=[],begin=performance.now();
    await Promise.all(Array.from({length:4},async()=>{
        while(next<100){
            const batch=next++;
            const events=Array.from({length:10},(_,i)=>{
                const mid=prefix+(batch*10+i),peer=prefix+(batch*10+i+1);
                return {p_fb_page:page,p_key:mid,p_at:new Date().toISOString(),p_payload:{object:'page',entry:[{id:page,
                    messaging:[{sender:{id:peer},recipient:{id:page},message:{mid,text:'Synthetic load'}}]}]}};
            });
            const t=performance.now();
            try{
                const r=await rest(c,'/rpc/veo_ingest_events',{method:'POST',body:JSON.stringify({p_events:[...events,...events]}),signal:AbortSignal.timeout(15000)});
                await r.arrayBuffer();if(!r.ok)failures++;
            }catch{failures++;}
            times.push(performance.now()-t);
        }
    }));
    const rows=(await db.query("SELECT count(*)::int n,count(distinct event_key)::int unique_events FROM public.veo_event_inbox WHERE event_key LIKE $1",[prefix+'%'])).rows[0];
    report.events={attempted:2000,expectedUnique:1000,...rows,failedCalls:failures,elapsedMs:Math.round(performance.now()-begin),p95:percent(times,.95)};
    assert(rows.n===1000&&rows.unique_events===1000&&!failures);
    report.phase='complete';
    report.passed=report.stages.length===4&&report.stages.every(x=>!x.invalid&&!x.missed);
    if(!report.passed)process.exitCode=2;
}catch(e){report.error=e.code||e.name;report.line=e.stack?.match(/production-volume\.mjs:(\d+)/)?.[1];process.exitCode=1;}
finally{
    for(const child of children.reverse())if(child.exitCode===null&&child.pid){
        const stopped=once(child,'exit');child.kill();await stopped.catch(()=>{});
    }
    await db.end().catch(()=>{});
    try{
        if(created){
            assert(/^veo_local_restore_volume_[0-9a-f]{16}$/.test(name));
            await admin.query('DROP DATABASE '+ident(name));report.cloneRemoved=true;
        }
    }catch{report.cloneRemoved=false;process.exitCode=1;}
    await admin.end().catch(()=>{});
    if(started)await ctl('stop').catch(()=>{report.stopFailed=true;process.exitCode=1;});
    await save(path.join(ROOT,'evidence/volume-'+stamp+'.json'),report);
    console.log(JSON.stringify(report));
}
