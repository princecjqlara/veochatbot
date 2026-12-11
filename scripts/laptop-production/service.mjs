import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import pg from 'pg';
import { ROOT, repo, runtime, client, assertDatabase, writeJson, command, pgTool, pgEnv } from './runtime-common.mjs';
import { matchesSecret, loadConfig } from './config.mjs';
import { environment } from './environment.mjs';
import { openFiles } from './files.mjs';
import { createGateway } from './gateway.mjs';

const c=await runtime(),serverConfig=await loadConfig();
if(!['migration','production'].includes(c.phase))throw Error('Expected migration or production runtime');
if(c.enabled===false)process.exit(0);
try{const existing=await fetch('http://127.0.0.1:'+c.servicePort+'/health',{signal:AbortSignal.timeout(1500)});const owner=await existing.json();
    if(owner.kind!==c.kind||owner.instance!==c.instance)throw Error('Backend port belongs to another instance');
    console.log('The VEO backend is already running.');process.exit(0);
}catch(error){if(error.cause?.code!=='ECONNREFUSED')throw error;}
try{await command(pgTool('pg_ctl'),['status','-D',path.join(ROOT,'database')],pgEnv(c,'postgres'));}
catch{await command(pgTool('pg_ctl'),['start','-D',path.join(ROOT,'database'),'-l',path.join(ROOT,'postgres.log'),'-w','-t','30'],pgEnv(c,'postgres'));}
const pool=new pg.Pool({host:'127.0.0.1',port:c.pgPort,user:'postgres',password:c.pgPassword,database:c.database,
    max:4,connectionTimeoutMillis:4000,statement_timeout:10000,idleTimeoutMillis:10000});pool.on('error',()=>{});
await assertDatabase(pool,c);
const build=JSON.parse(await fs.readFile(path.join(ROOT,'evidence/build.json'),'utf8'));
if(!build.passed||build.instance!==c.instance)throw Error('Matching successful local production build required');
const files=await openFiles(c,pool),children=[],connections=new Set();let stopping=false,lastMaintenance=0,listener,retry,heartbeat,gateway;
const env=await environment(c),log=await fs.open(path.join(ROOT,'service.log'),'a',0o600);
const status={kind:c.kind,instance:c.instance,pid:process.pid,phase:c.phase,startedAt:new Date().toISOString(),schedulerEnabled:false};
const body=async req=>{const chunks=[];let size=0;for await(const chunk of req){size+=chunk.length;if(size>64*1024**2)throw Object.assign(Error('Request too large'),{status:413});chunks.push(chunk);}return Buffer.concat(chunks);};
const counters=()=>os.cpus().map(cpu=>({idle:cpu.times.idle,total:Object.values(cpu.times).reduce((a,b)=>a+b,0)}));
let previous=counters(),cpuBusy=0;
const cpuTimer=setInterval(()=>{const current=counters();let idle=0,total=0;for(let i=0;i<current.length;i++){idle+=current[i].idle-(previous[i]?.idle||current[i].idle);total+=current[i].total-(previous[i]?.total||current[i].total);}previous=current;if(total>0)cpuBusy=Math.max(0,Math.min(1,1-idle/total));},1000);
async function metrics(){const disk=await fs.statfs(path.join(ROOT,'database'));return {available:true,source:'veo-local-host',resource_metrics_available:true,
    disk_size_bytes:disk.blocks*disk.bsize,disk_available_bytes:disk.bavail*disk.bsize,memory_total_bytes:os.totalmem(),memory_available_bytes:os.freemem(),
    cpu_count:os.cpus().length,cpu_busy_fraction:cpuBusy,cpu_measurement:'CPU time delta over last second',resource_sample_epoch:Date.now()/1000};}
async function authorized(actor,page){const scope=(await pool.query('SELECT public.veo_access_context($1) value',[actor])).rows[0].value;return Boolean(scope?.launch_at&&!scope.suspension&&scope.page_ids?.includes(page));}
async function refresh(connection,changed=true){if(connection.checking||connection.closed)return;connection.checking=true;try{
    if(connection.expires<=Date.now()/1000||!await authorized(connection.actor,connection.page)){connection.close();return;}
    connection.res.write(changed?'event: refresh\ndata: {"refresh":true}\n\n':': keepalive\n\n');}catch{connection.close();}finally{connection.checking=false;}}
async function listen(){if(stopping)return;listener=client(c,c.database,true);let failed=false;const reconnect=()=>{if(failed||stopping)return;failed=true;listener.end().catch(()=>{});for(const connection of connections)connection.close();retry=setTimeout(listen,5000);};
    listener.on('error',reconnect);listener.on('end',reconnect);listener.on('notification',message=>{for(const connection of connections)if(connection.page===message.payload&&!connection.timer)connection.timer=setTimeout(()=>{connection.timer=null;void refresh(connection);},150);});
    try{await listener.connect();await assertDatabase(listener,c);await listener.query('LISTEN veo_local_contacts');}catch{reconnect();}}
const server=http.createServer(async(req,res)=>{const url=new URL(req.url,'http://127.0.0.1:'+c.servicePort),admin=matchesSecret(req.headers['x-pilot-control'],c.controlSecret);
    const reply=(code,data)=>{res.writeHead(code,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(data));};
    try{
        if(url.pathname==='/health'){await assertDatabase(pool,c);return reply(200,{...status,children:children.map(p=>({pid:p.pid,running:p.exitCode===null})),streams:connections.size});}
        if(url.pathname==='/metrics'){if(!admin)return reply(401,{error:'Unauthorized'});return reply(200,await metrics());}
        if(url.pathname==='/control/stop'&&req.method==='POST'&&admin){reply(200,{stopping:true});setTimeout(()=>void shutdown(),20);return;}
        if(url.pathname==='/events'){
            if(!admin)return reply(401,{error:'Unauthorized'});const actor=url.searchParams.get('actor'),page=url.searchParams.get('page'),expires=Number(url.searchParams.get('expires'));
            if(!Number.isFinite(expires)||expires<=Date.now()/1000)return reply(401,{error:'Expired session'});
            if(connections.size>=100)return reply(503,{error:'Live update capacity reached'});if(!await authorized(actor,page))return reply(403,{error:'Forbidden'});
            res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-store','connection':'keep-alive','x-accel-buffering':'no'});
            const connection={actor,page,expires,res,closed:false,timer:null,checking:false,close(){if(this.closed)return;this.closed=true;clearTimeout(this.timer);clearInterval(this.interval);connections.delete(this);res.end();}};
            connections.add(connection);res.on('close',()=>connection.close());connection.interval=setInterval(()=>void refresh(connection,false),10000);await refresh(connection);return;
        }
        if(url.pathname.startsWith('/storage/v1/')){await assertDatabase(pool,c);return await files.handle(req,res,url,await body(req),admin);}
        reply(404,{error:'Unavailable'});
    }catch(error){if(res.headersSent){res.end();return;}reply(error.status||503,{error:error.status?error.message:'Local backend unavailable'});}});
server.requestTimeout=30000;await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(c.servicePort,'127.0.0.1',resolve);});
function launch(exe,args){const child=spawn(exe,args,{cwd:repo,windowsHide:true,env:{...process.env,...env},stdio:['ignore',log.fd,log.fd]});children.push(child);
    child.once('error',()=>{process.exitCode=1;void shutdown();});child.once('exit',()=>{if(!stopping){process.exitCode=1;void shutdown();}});return child;}
launch(path.join(ROOT,'tools/postgrest/postgrest.exe'),[path.join(ROOT,'postgrest.conf')]);
launch(process.execPath,[path.join(repo,'node_modules/next/dist/bin/next'),'start','-H','127.0.0.1','-p',String(c.appPort)]);
void listen();gateway=createGateway(serverConfig);gateway.on('error',()=>{process.exitCode=1;void shutdown();});gateway.listen(serverConfig.gatewayPort,'127.0.0.1');
let sampling=false;
async function sample(){if(sampling||stopping)return;sampling=true;try{await assertDatabase(pool,c);await pool.query('SELECT public.veo_record_storage_metrics($1::jsonb)',[await metrics()]);
    if(Date.now()-lastMaintenance>300000){await pool.query('SELECT public.veo_storage_maintenance()');lastMaintenance=Date.now();}
    status.heartbeatAt=new Date().toISOString();status.children=children.map(p=>p.pid);await writeJson(path.join(ROOT,'runtime-status.json'),status);
}catch(error){status.lastHealthError=error.code||'HEALTH_UNAVAILABLE';}finally{sampling=false;}}
await sample();heartbeat=setInterval(()=>void sample(),30000);
await writeJson(path.join(ROOT,'runtime-status.json'),status);console.log(JSON.stringify({started:true,instance:c.instance,phase:c.phase,appPort:c.appPort,privateRestPort:c.restPort}));
async function shutdown(){if(stopping)return;stopping=true;clearInterval(cpuTimer);clearInterval(heartbeat);clearTimeout(retry);for(const connection of connections)connection.close();
    for(const child of children)if(child.exitCode===null)await command('taskkill.exe',['/PID',String(child.pid),'/T','/F']).catch(()=>child.kill());
    await listener?.end().catch(()=>{});await pool.end();server.closeAllConnections();gateway?.closeAllConnections();server.close();gateway?.close();await log.close();
    await writeJson(path.join(ROOT,'runtime-status.json'),{...status,stoppedAt:new Date().toISOString()});process.exit(process.exitCode||0);}
for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>void shutdown());
