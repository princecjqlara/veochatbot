import './egress-guard.cjs';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { environment } from './environment.mjs';
import pg from 'pg';
import { ROOT,repo,config,client,assertDatabase,save,command,json } from './common.mjs';
import { openFiles } from './files.mjs';

const c=await config(),dev=process.argv.includes('--dev');
const scheduler=await json(path.join(ROOT,'scheduler.json'));
if(scheduler.enabled||scheduler.source_jobs.some(job=>job.active)||scheduler.application_jobs.some(job=>job.active))throw Error('All pilot schedules must remain disabled');
const pool=new pg.Pool({host:'127.0.0.1',port:c.pgPort,user:'postgres',password:c.pgPassword,database:c.database,
    max:3,connectionTimeoutMillis:3000,statement_timeout:10000,idleTimeoutMillis:10000});
pool.on('error',()=>{});
await assertDatabase(pool,c);
const files=await openFiles(c,pool),connections=new Set(),children=[];
const childEnv=await environment(c,dev);
export const pilotEnvironment=childEnv;
function launch(exe,args){const child=spawn(exe,args,{cwd:repo,windowsHide:true,env:{...process.env,...childEnv},stdio:['ignore','inherit','inherit']});children.push(child);child.on('error',error=>console.error(error.code));child.on('exit',code=>{if(!shuttingDown)console.error(path.basename(exe)+' exited: '+code);});return child;}
launch(path.join(ROOT,'tools/postgrest/postgrest.exe'),[path.join(ROOT,'postgrest.conf')]);
launch(process.execPath,[path.join(repo,'node_modules/next/dist/bin/next'),dev?'dev':'start','-H','127.0.0.1','-p',String(c.appPort)]);

async function authorized(actor,page){
    const scope=(await pool.query('SELECT public.veo_access_context($1) value',[actor])).rows[0].value;
    return Boolean(scope?.launch_at&&!scope.suspension&&scope.page_ids?.includes(page));
}
async function refresh(connection){
    if(connection.checking||connection.closed)return;connection.checking=true;
    try{
        if(connection.expires<=Date.now()/1000||!await authorized(connection.actor,connection.page)){connection.close();return;}
        connection.res.write('event: refresh\ndata: {"refresh":true}\n\n');
    }catch{connection.close();}finally{connection.checking=false;}
}
let listener,listenerRetry,listenFailures=0,shuttingDown=false;
async function listen(){
    if(shuttingDown)return;
    listener=client(c,c.database,false);
    let retried=false;
    const retry=()=>{if(retried||shuttingDown)return;retried=true;listener.end().catch(()=>{});for(const connection of connections)connection.close();
        listenerRetry=setTimeout(listen,Math.min(30000,500*2**Math.min(listenFailures++,6)));};
    listener.on('error',retry);listener.on('end',retry);
    listener.on('notification',message=>{for(const connection of connections)if(connection.page===message.payload&&!connection.timer)
        connection.timer=setTimeout(()=>{connection.timer=null;void refresh(connection);},150);});
    try{await listener.connect();await assertDatabase(listener,c);await listener.query('LISTEN veo_local_contacts');listenFailures=0;for(const connection of connections)void refresh(connection);}
    catch{retry();}
}
void listen();
async function body(req){const chunks=[];let size=0;for await(const chunk of req){size+=chunk.length;if(size>64*1024**2)throw Object.assign(Error('Request too large'),{status:413});chunks.push(chunk);}return Buffer.concat(chunks);}
const server=http.createServer(async(req,res)=>{
    const url=new URL(req.url,'http://127.0.0.1:'+c.servicePort),admin=req.headers['x-pilot-control']===c.controlSecret;
    const reply=(status,value)=>{res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(value));};
    try{
        if(url.pathname==='/health') {await assertDatabase(pool,c);const ready=children.every(child=>child.exitCode===null);return reply(ready?200:503,{ok:ready,kind:c.kind,egress_guard:process.env.VEO_LOCAL_EGRESS_GUARD,scheduler_enabled:false});}
        if(url.pathname==='/control/stop'&&admin&&req.method==='POST'){reply(200,{stopping:true});setTimeout(()=>void shutdown(),20);return;}
        if(url.pathname==='/events'){
            if(!admin)throw Object.assign(Error('Unauthorized'),{status:401});
            const actor=url.searchParams.get('actor'),page=url.searchParams.get('page'),expires=Number(url.searchParams.get('expires'));
            if(!Number.isFinite(expires)||expires<=Date.now()/1000)throw Object.assign(Error('Expired session'),{status:401});
            if(connections.size>=50)throw Object.assign(Error('Local stream limit reached'),{status:503});
            if(!await authorized(actor,page))throw Object.assign(Error('Forbidden'),{status:403});
            res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-store','connection':'keep-alive','x-accel-buffering':'no'});
            const connection={actor,page,expires,res,closed:false,timer:null,checking:false,close(){if(this.closed)return;this.closed=true;clearInterval(this.interval);clearTimeout(this.timer);connections.delete(this);res.end();}};
            connections.add(connection);res.on('close',()=>connection.close());
            connection.interval=setInterval(()=>void refresh(connection),10000);await refresh(connection);return;
        }
        if(url.pathname.startsWith('/storage/v1/')){await assertDatabase(pool,c);return await files.handle(req,res,url,await body(req),admin);}
        if(url.pathname.startsWith('/substitutes/')&&admin){const input=JSON.parse((await body(req)).toString()||'{}');
            const integration=url.pathname.split('/').at(-1);if(!['facebook','telegram','email','model'].includes(integration))throw Object.assign(Error('Unknown substitute'),{status:404});
            return reply(200,{pilot:true,integration,accepted:true,id:'pilot-'+integration,echo_keys:Object.keys(input).filter(k=>!k.toLowerCase().includes('token'))});}
        reply(404,{error:'Unavailable'});
    }catch(e){if(res.headersSent){res.end();return;}reply(e.status||503,{error:e.status?e.message:'Local backend unavailable',code:['ENOSPC','EDQUOT'].includes(e.code)?'LOCAL_STORAGE_FULL':e.code});}
});
server.requestTimeout=30000;server.listen(c.servicePort,'127.0.0.1');
await save(path.join(ROOT,'runtime.json'),{supervisor:process.pid,children:children.map(child=>child.pid),at:new Date().toISOString(),dev});
async function shutdown(){if(shuttingDown)return;shuttingDown=true;clearTimeout(listenerRetry);for(const connection of connections)connection.close();
    for(const child of children)if(child.exitCode===null)await command('taskkill.exe',['/PID',String(child.pid),'/T','/F']).catch(()=>child.kill());
    await listener?.end().catch(()=>{});await pool.end();server.close();setTimeout(()=>process.exit(0),500).unref();}
process.on('SIGINT',()=>void shutdown());process.on('SIGTERM',()=>void shutdown());
