import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { parseEnv } from 'node:util';
import { createHmac, randomUUID } from 'node:crypto';
import { encode } from 'next-auth/jwt';
import { ROOT, repo, runtime, client, assertDatabase, assertCluster, digest, writeJson } from './runtime-common.mjs';
const c=await runtime();if(c.phase!=='migration')throw Error('Acceptance fixture writes are restricted to the inactive migration database');
const db=client(c),env=parseEnv((await fs.readFile(path.join(repo,'.env.local'),'utf8')).replace(/^\uFEFF/,''));
const origin='http://127.0.0.1:'+c.appPort,service='http://127.0.0.1:'+c.servicePort,canonical='https://veoworkspace2.vercel.app';
const report={at:new Date().toISOString(),passed:false,instance:c.instance,checks:{},sourceWrites:0,customerEventsSent:0,productionSwitched:false};
const streams=[];
async function request(endpoint,options={}){return fetch(origin+endpoint,{...options,headers:{host:'veoworkspace2.vercel.app','x-forwarded-host':'veoworkspace2.vercel.app','x-forwarded-proto':'https',...options.headers},redirect:'manual',signal:options.signal||AbortSignal.timeout(30000)});}
try{
    await db.connect();await assertCluster(db,c);await assertDatabase(db,c);
    for(let i=0;i<60;i++){try{const r=await request('/api/auth/providers');if(r.ok)break;}catch{}if(i===59)throw Error('Application did not become ready');await new Promise(resolve=>setTimeout(resolve,500));}
    const providers=await request('/api/auth/providers');assert.equal(providers.status,200);assert.deepEqual(Object.keys(await providers.json()),['credentials']);report.checks.authProviders=true;
    const anonymous=await request('/api/workspace');assert.equal(anonymous.status,401);report.checks.anonymousRejected=true;
    const owner=(await db.query("SELECT a.user_id,u.email,u.password_hash FROM public.veo_accounts a JOIN public.users u ON u.id=a.user_id WHERE a.role='owner' AND a.active AND u.is_active ORDER BY u.created_at LIMIT 1")).rows[0];
    assert(owner?.password_hash,'Original active owner and password hash must exist');
    const token=await encode({secret:env.NEXTAUTH_SECRET,maxAge:300,token:{id:owner.user_id,email:owner.email,loginStartedAt:Date.now()}});
    const cookie=`__Secure-next-auth.session-token=${token}; next-auth.session-token=${token}`;
    const scope=(await db.query('SELECT public.veo_access_context($1) value',[owner.user_id])).rows[0].value;assert.equal(scope.role,'owner');assert(scope.page_ids.length>0);
    for(const endpoint of ['/api/workspace','/api/workspace/deal-reviews','/api/workspace/storage-health']){
        const r=await request(endpoint,{headers:{cookie}});const payload=await r.json();assert.equal(r.status,200,'Authenticated route failed: '+endpoint);if(payload.error)throw Error('Authenticated route reported failure: '+endpoint);
        report.checks[endpoint]=r.status;
    }
    report.checks.originalOwnerRetained=true;report.checks.pages=scope.page_ids.length;
    const bad=await encode({secret:env.NEXTAUTH_SECRET,maxAge:300,token:{id:randomUUID()}});
    assert.equal((await request('/api/workspace',{headers:{cookie:'__Secure-next-auth.session-token='+bad}})).status,401);report.checks.unknownAccountRejected=true;
    const original=(await db.query('SELECT id,name FROM public.contacts ORDER BY id LIMIT 1')).rows[0];assert(original);
    await db.query('BEGIN');try{await db.query('UPDATE public.contacts SET name=$2 WHERE id=$1',[original.id,'Local rollback verification']);}finally{await db.query('ROLLBACK');}
    assert.equal((await db.query('SELECT name FROM public.contacts WHERE id=$1',[original.id])).rows[0].name,original.name);report.checks.transactionRollback=true;
    const challenge='local-'+randomUUID(),handshake=await request('/api/facebook/webhook?'+new URLSearchParams({'hub.mode':'subscribe','hub.verify_token':env.FACEBOOK_WEBHOOK_VERIFY_TOKEN,'hub.challenge':challenge}));assert.equal(handshake.status,200);assert.equal(await handshake.text(),challenge);
    const payload=JSON.stringify({object:'page',entry:[]}),signed=await request('/api/facebook/webhook',{method:'POST',headers:{'content-type':'application/json','x-hub-signature-256':'sha256='+createHmac('sha256',env.FACEBOOK_APP_SECRET).update(payload).digest('hex')},body:payload});assert.equal(signed.status,200);assert.equal((await signed.json()).received,true);report.checks.signedEmptyWebhook=true;
    const file=(await db.query("SELECT bucket_id,name,metadata FROM storage.objects WHERE bucket_id='veo-conversation-submissions' ORDER BY id LIMIT 1")).rows[0];assert(file);
    const signing=await fetch(service+'/storage/v1/object/sign/'+file.bucket_id+'/'+file.name,{method:'POST',headers:{'x-pilot-control':c.controlSecret,'content-type':'application/json'},body:JSON.stringify({expiresIn:60}),signal:AbortSignal.timeout(5000)});assert.equal(signing.status,200);const link=(await signing.json()).signedURL;
    const downloaded=await request('/api/local-backend/storage/v1'+link);assert.equal(downloaded.status,200);assert.equal(digest(Buffer.from(await downloaded.arrayBuffer())),file.metadata.sha256);report.checks.signedOriginalPhoto=true;
    const tampered=await request('/api/local-backend/storage/v1'+link+'invalid');assert.equal(tampered.status,403);report.checks.tamperedFileCapabilityRejected=true;
    assert.equal((await request('/api/local-backend/storage/v1/object/authenticated/'+file.bucket_id+'/'+file.name)).status,403);report.checks.privateFileDenied=true;
    for(let n=0;n<2;n++){const controller=new AbortController();const response=await request('/api/local-backend/events?page_id='+scope.page_ids[0],{headers:{cookie},signal:controller.signal});assert.equal(response.status,200);const reader=response.body.getReader();streams.push({controller,reader});assert(new TextDecoder().decode((await reader.read()).value).includes('event: refresh'));}
    for(const stream of streams){const data=await Promise.race([stream.reader.read(),new Promise((_,reject)=>{const timer=setTimeout(()=>reject(Error('Live keepalive timed out')),12000);timer.unref();})]);
      const frame=new TextDecoder().decode(data.value);assert(frame.includes(': keepalive'));assert(!frame.includes('event: refresh'));}
    report.checks.keepaliveDoesNotRefreshScreens=true;
    await db.query("SELECT pg_notify('veo_local_contacts',$1)",[scope.page_ids[0]]);
    for(const stream of streams){const data=await Promise.race([stream.reader.read(),new Promise((_,reject)=>setTimeout(()=>reject(Error('Contact notification timed out')),5000))]);assert(new TextDecoder().decode(data.value).includes('event: refresh'));}report.checks.twoAuthenticatedLiveStreams=true;
    const localHealth=(await db.query('SELECT public.veo_storage_status() value')).rows[0].value;assert.equal(localHealth.backend,'local');assert.equal(localHealth.status,'healthy');assert.equal(localHealth.maintenance_healthy,true);report.checks.localStorageHealthy=true;report.localHealth=localHealth;
    assert.equal((await request('/api/local-test/demo')).status,404);report.checks.pilotRoutesDisabled=true;
    report.passed=true;
}catch(error){await db.query('ROLLBACK').catch(()=>{});report.error=error.message;process.exitCode=1;}
finally{for(const stream of streams){stream.controller.abort();await stream.reader.cancel().catch(()=>{});}await db.end().catch(()=>{});report.finishedAt=new Date().toISOString();await writeJson(path.join(ROOT,'evidence/acceptance.json'),report);}
console.log(JSON.stringify({passed:report.passed,checks:report.checks,error:report.error,sourceWrites:0,productionSwitched:false}));
