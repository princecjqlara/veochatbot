// A bounded network probe. Its only upstream is a diagnostic responder, never an app/database.
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { ROOT,loadConfig,writeJson,sha256 } from './config.mjs';
import { createGateway } from './gateway.mjs';

const c=await loadConfig(),nonce=randomUUID(),report={at:new Date().toISOString(),passed:false,diagnostics_only:true,
    production_changed:false,customer_data_exposed:false,requests:0,production_tunnel_selected:false};
const start=server=>new Promise(resolve=>server.listen(0,'127.0.0.1',()=>resolve(server.address().port)));
let gateway,agent,temporary,agentExit,agentExited=false;
const upstream=http.createServer(async(req,res)=>{
    try{
    if(req.url==='/stream'){res.writeHead(200,{'content-type':'text/event-stream'});res.write('event: ready\ndata: '+nonce+'\n\n');setTimeout(()=>res.end('event: refresh\ndata: '+nonce+'\n\n'),200);return;}
    const chunks=[];for await(const chunk of req)chunks.push(chunk);
    res.writeHead(200,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify({nonce,sha256:sha256(Buffer.concat(chunks)),method:req.method}));
    }catch{res.destroy();}
});
try{
    // Read-only inspection avoids interfering with a previously running tunnel.
    for(const port of [4040,4049]){let exists=false;try{exists=(await fetch('http://127.0.0.1:'+port+'/api/tunnels',{signal:AbortSignal.timeout(500)})).ok;}catch{}if(exists)throw Error('An ngrok agent is already running; probe refuses to interfere');}
    const source=await fs.readFile(path.join(process.env.LOCALAPPDATA,'ngrok/ngrok.yml'),'utf8');
    let token=/^\s*authtoken\s*:\s*([^#\r\n]+)/m.exec(source)?.[1].trim();
    if(!token)throw Error('Configured ngrok agent credential is missing');token=token.replace(/^['"]|['"]$/g,'');
    if(!/^[a-zA-Z0-9_]+$/.test(token))throw Error('Unexpected ngrok credential format');
    const appPort=await start(upstream);gateway=createGateway({...c,appOrigin:'http://127.0.0.1:'+appPort});const port=await start(gateway);
    const directory=path.join(ROOT,'tunnel');await fs.mkdir(directory,{recursive:true});temporary=path.join(directory,'probe-'+nonce+'.yml');
    await fs.writeFile(temporary,`version: "3"\nagent:\n  authtoken: ${token}\n  web_addr: 127.0.0.1:4049\n`,{mode:0o600});
    const binary=path.join(process.env.APPDATA,'npm/node_modules/ngrok/bin/ngrok.exe');
    agent=spawn(binary,['http','http://127.0.0.1:'+port,'--config',temporary,'--inspect=false','--log=stdout','--log-format=json'],{windowsHide:true,stdio:['ignore','pipe','pipe']});
    agentExit=new Promise(resolve=>agent.once('exit',()=>{agentExited=true;resolve();}));
    let pending='',origin,agentError;
    agent.on('error',error=>{agentError=error.code;});
    const consume=chunk=>{pending+=chunk.toString();const lines=pending.split('\n');pending=lines.pop();for(const line of lines){try{const row=JSON.parse(line);if(row.url?.startsWith('https://'))origin=new URL(row.url).origin;
        if(row.err&&row.err!=='<nil>'){agentError=/ERR_NGROK_\d+/.exec(row.err)?.[0]||'NGROK_CONNECTION_FAILED';report.connection_error=String(row.err).split(token).join('[redacted]').replace(/(?:authtoken|token)\s*[:=]\s*\S+/gi,'token=[redacted]').slice(0,900);}}catch{}}};
    agent.stdout.on('data',consume);agent.stderr.on('data',consume);
    for(let n=0;n<80&&!origin&&!agentError;n++){if(agent.exitCode!==null)break;await new Promise(resolve=>setTimeout(resolve,250));}
    if(!origin)throw Error('Tunnel probe failed: '+(agentError||'no endpoint after 20 seconds'));
    report.observed_origin=origin;report.agent_connected=true;
    const headers={'ngrok-skip-browser-warning':'true','x-veo-origin-secret':c.originSecrets[0]};
    const request=async(endpoint,init={})=>{report.requests++;const started=performance.now();const response=await fetch(origin+endpoint,{...init,headers:{...headers,...init.headers},signal:AbortSignal.timeout(endpoint==='/upload'?45000:12000),redirect:'error'});report.last_request_ms=Math.round(performance.now()-started);return response;};
    const unauthorized=await request('/',{headers:{'x-veo-origin-secret':'wrong'}});assert.equal(unauthorized.status,403);report.direct_access_denied=true;
    const health=await request('/');assert.equal(health.status,200);assert.equal((await health.json()).nonce,nonce);report.authenticated_origin_reached=true;
    const body=Buffer.alloc(5*1024**2,3),uploadStarted=performance.now(),upload=await request('/upload',{method:'POST',headers:{'content-type':'application/octet-stream'},body});assert.equal(upload.status,200);assert.equal((await upload.json()).sha256,sha256(body));report.binary_upload_bytes=body.length;report.binary_upload_ms=Math.round(performance.now()-uploadStarted);
    const stream=await request('/stream');assert.equal(stream.headers.get('content-type'),'text/event-stream');assert.equal((await stream.text()).split(nonce).length-1,2);report.sse_passed=true;
    report.passed=true;
}catch(error){report.error=error.message;report.error_code=error.cause?.code||error.code;process.exitCode=1;}
finally{
    if(agent&&!agentExited){agent.kill();await Promise.race([agentExit,new Promise(resolve=>setTimeout(resolve,2000))]);}
    if(gateway){gateway.closeAllConnections();await new Promise(resolve=>gateway.close(resolve));}
    upstream.closeAllConnections();await new Promise(resolve=>upstream.close(resolve));
    if(temporary)await fs.unlink(temporary).catch(()=>{});
    report.agent_stopped=!agent||agentExited;await writeJson(path.join(ROOT,'evidence/tunnel-probe.json'),report);console.log(JSON.stringify(report));
}
