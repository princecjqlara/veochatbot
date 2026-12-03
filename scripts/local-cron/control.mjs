import path from 'node:path';
import { ROOT,loadConfig,readJson,writeJson,CONFIG } from './config.mjs';
const action=process.argv[2]||'status',c=await loadConfig();
if(!['status','stop'].includes(action))throw Error('Use status or stop');
if(action==='stop'){c.enabled=false;await writeJson(CONFIG,c);}
try{
    const response=await fetch('http://127.0.0.1:'+c.lockPort+'/'+(action==='stop'?'stop':'status'),{method:action==='stop'?'POST':'GET',headers:action==='stop'?{'x-local-cron-control':c.controlSecret}:{},signal:AbortSignal.timeout(3000)});
    if(!response.ok)throw Error('Unexpected local cron process');const value=await response.json();if(action==='status'&&value.instance!==c.instance)throw Error('Local cron identity differs');console.log(JSON.stringify(value,null,2));
}catch(error){
    if(error.cause?.code!=='ECONNREFUSED')throw error;
    const last=await readJson(path.join(ROOT,'status.json')).catch(()=>null);console.log(JSON.stringify({running:false,enabled:c.enabled,last_status:last},null,2));
}
