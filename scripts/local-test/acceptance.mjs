import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { encode } from 'next-auth/jwt';
import { createClient } from '@supabase/supabase-js';
import { ROOT,repo,config,json,save,client,assertDatabase,command,pgTool,pgEnv,digest,sign } from './common.mjs';
import { Session,rest,jwt } from './test-client.mjs';
import { readEventArchiveRecord } from '../../src/lib/veo-event-archive-worker.mjs';
import { openFiles,objectKey } from './files.mjs';
import { openLaptopArchiveStore } from '../lib/laptop-event-archive-store.mjs';
import pg from 'pg';

const c=await config(),fixture=await json(path.join(ROOT,'fixture.json')),accounts=await json(path.join(ROOT,'accounts.json'));
const db=client(c);await db.connect();await assertDatabase(db,c);
const pool=new pg.Pool({host:'127.0.0.1',port:c.pgPort,user:'postgres',password:c.pgPassword,database:c.database,max:1});
const checks=[],report={at:new Date().toISOString(),checks,passed:false,browser_verification:'not run: no connected browser is available',source_writes:0};
async function check(name,run){const start=performance.now();try{await run();checks.push({name,passed:true,ms:Math.round(performance.now()-start)});console.log('PASS '+name);}catch(e){checks.push({name,passed:false,error:e.message});throw e;}}
const owner=await new Session().login(accounts[0]),member=await new Session().login(accounts[1]),other=await new Session().login(accounts[2]);
const origin=owner.origin;
const post=(session,payload)=>session.request('/api/local-test/demo',{method:'POST',headers:{'content-type':'application/json',origin},body:JSON.stringify(payload)});
async function stream(session,page){const abort=new AbortController();const response=await session.request('/api/local-test/events?page_id='+page,{signal:abort.signal});assert.equal(response.status,200);
    const reader=response.body.getReader();let buffer='';return {abort,reader,async next(){const timeout=setTimeout(()=>abort.abort(),15000);try{for(;;){const end=buffer.indexOf('\n\n');if(end>=0){const event=buffer.slice(0,end);buffer=buffer.slice(end+2);return event;}const chunk=await reader.read();if(chunk.done)return null;buffer+=new TextDecoder().decode(chunk.value);}}finally{clearTimeout(timeout);}},async close(){abort.abort();await reader.cancel().catch(()=>{});}};}
try{
    await check('email/password login and live workspace scope',async()=>{const result=await (await owner.request('/api/auth/session')).json();assert.equal(result.user.id,fixture.ownerA);assert.equal(result.user.role,'owner');
        await assert.rejects(()=>new Session().login({...accounts[0],password:'incorrect-pilot-password'}));});
    await check('tenant and Page isolation on existing contact API',async()=>{
        for(const [session,page] of [[owner,fixture.pageB],[other,fixture.pageA]]){const result=await session.request('/api/workspace/contacts?page_id='+page);assert.equal(result.status,403);assert(!JSON.stringify(await result.json()).includes('Pilot Contact'));}
        const result=await owner.request('/api/workspace/contacts?page_id='+fixture.pageA);assert.equal(result.status,200);assert((await result.json()).items.length>0);
        const denied=await post(other,{page_id:fixture.pageA,contact_id:fixture.contactA,name:'forbidden'});assert.equal(denied.status,403);
    });
    await check('private PostgREST rejects missing identity, missing JWT and browser role',async()=>{
        assert.equal((await fetch('http://127.0.0.1:'+c.restPort+'/contacts')).status,401);
        const noMarker=await rest(c,'/contacts',{headers:{'x-veo-local-instance':'wrong'}});assert.equal(noMarker.status,403);
        const browserRole=await rest(c,'/contacts',{headers:{authorization:'Bearer '+jwt(c,'anon')}});assert([401,403].includes(browserRole.status));
        const exposed=await owner.request('/api/local-test/rest/v1/contacts');assert.equal(exposed.status,404);
    });
    await check('two independent sessions receive coalesced authorized SSE updates',async()=>{
        const first=await stream(owner,fixture.pageA),second=await stream(member,fixture.pageA);
        try{assert((await first.next()).includes('refresh'));assert((await second.next()).includes('refresh'));
            const denied=await other.request('/api/local-test/events?page_id='+fixture.pageA);assert.equal(denied.status,403);assert(!JSON.stringify(await denied.json()).includes(fixture.contactA));
            const saved=await post(owner,{page_id:fixture.pageA,contact_id:fixture.contactA,name:'Pilot saved '+Date.now()});assert.equal(saved.status,200,await saved.clone().text());
            const event=await second.next();assert(event.includes('data: {"refresh":true}'));assert(!event.includes('Pilot saved'));assert(!event.includes(fixture.contactA));
            const rows=await (await member.request('/api/workspace/contacts?page_id='+fixture.pageA)).json();assert(rows.items.some(item=>item.id===fixture.contactA&&item.name.startsWith('Pilot saved')));
        }finally{await first.close();await second.close();}
    });
    await check('active streams close and reconnect is denied after permission revocation',async()=>{
        const events=await stream(member,fixture.pageA);await events.next();
        await db.query('DELETE FROM public.user_pages WHERE user_id=$1 AND page_id=$2',[fixture.memberA,fixture.pageA]);
        try{assert.equal(await events.next(),null);assert.equal((await member.request('/api/local-test/events?page_id='+fixture.pageA)).status,403);}
        finally{await events.close();await db.query('INSERT INTO public.user_pages(user_id,page_id) VALUES($1,$2)',[fixture.memberA,fixture.pageA]);}
    });
    await check('account suspension blocks existing sessions and password login',async()=>{
        const suspension=randomUUID();await db.query("INSERT INTO public.veo_member_suspensions(id,request_id,tenant_id,user_id,imposed_by,source,reason) VALUES($1,$2,$3,$4,$5,'manual','Local pilot test')",[suspension,randomUUID(),fixture.tenantA,fixture.memberA,fixture.ownerA]);
        try{assert.equal((await member.request('/api/workspace/contacts?page_id='+fixture.pageA)).status,403);await assert.rejects(()=>new Session().login(accounts[1]));}
        finally{await db.query('DELETE FROM public.veo_member_suspensions WHERE id=$1',[suspension]);}
    });
    await check('expired session is denied',async()=>{
        const expired=new Session();const token=await encode({secret:c.authSecret,token:{id:fixture.ownerA},maxAge:-60});expired.cookies.set('next-auth.session-token','next-auth.session-token='+token);
        assert.equal((await expired.request('/api/local-test/events?page_id='+fixture.pageA)).status,401);
    });
    await check('SQL RPC transaction rolls back every write on error',async()=>{
        const page=(await db.query('SELECT fb_page_id FROM public.pages WHERE id=$1',[fixture.pageA])).rows[0],key='pilot-rollback-'+randomUUID();
        const event={p_fb_page:page.fb_page_id,p_key:key,p_at:new Date().toISOString(),p_payload:{object:'page',entry:[{id:page.fb_page_id,messaging:[{sender:{id:key},message:{mid:key,text:'rollback'}}]}]}};
        const response=await rest(c,'/rpc/veo_ingest_events',{method:'POST',body:JSON.stringify({p_events:[event,{...event,p_key:key+'-invalid',p_at:'not-a-timestamp'}]})});
        assert.equal(response.status,400,await response.clone().text());assert.equal((await response.json()).code,'22007');assert.equal((await db.query('SELECT count(*)::int n FROM public.veo_event_inbox WHERE event_key=$1',[key])).rows[0].n,0);
        assert.equal((await db.query('SELECT count(*)::int n FROM public.contacts WHERE psid=$1',[key])).rows[0].n,0);
    });
    await check('event idempotency, queue leases, delayed retry and lease recovery',async()=>{
        const page=(await db.query('SELECT fb_page_id FROM public.pages WHERE id=$1',[fixture.pageA])).rows[0];const key='pilot-event-'+randomUUID();
        const event={p_fb_page:page.fb_page_id,p_key:key,p_at:new Date().toISOString(),p_payload:{object:'page',entry:[{id:page.fb_page_id,messaging:[{sender:{id:'pilot-a'},recipient:{id:page.fb_page_id},message:{mid:key,text:'Local test'}}]}]}};
        const result=await rest(c,'/rpc/veo_ingest_events',{method:'POST',body:JSON.stringify({p_events:[event,event]})});assert.equal(result.status,200,await result.clone().text());assert.equal((await db.query('SELECT count(*)::int n FROM public.veo_event_inbox WHERE event_key=$1',[key])).rows[0].n,1);
        let claimed=(await db.query('SELECT * FROM public.veo_claim_events(20)')).rows;assert(claimed.some(row=>row.event_key===key));
        assert(!(await db.query('SELECT * FROM public.veo_claim_events(20)')).rows.some(row=>row.event_key===key));
        await db.query("UPDATE public.veo_event_inbox SET status='queued',next_attempt_at=now()+interval '1 hour',lease_until=NULL,last_error='pilot retry' WHERE event_key=$1",[key]);
        assert(!(await db.query('SELECT * FROM public.veo_claim_events(20)')).rows.some(row=>row.event_key===key));
        await db.query("UPDATE public.veo_event_inbox SET status='processing',next_attempt_at=now()-interval '1 second',lease_until=now()-interval '1 second' WHERE event_key=$1",[key]);
        claimed=(await db.query('SELECT * FROM public.veo_claim_events(20)')).rows;assert(claimed.some(row=>row.event_key===key&&row.attempts===2));
        await db.query("UPDATE public.veo_event_inbox SET status='done',lease_until=NULL WHERE event_key=$1",[key]);
    });
    await check('existing report RPC preserves its JSON response',async()=>{
        const response=await rest(c,'/rpc/veo_dashboard',{method:'POST',body:JSON.stringify({p_actor:fixture.ownerA,p_day:new Date().toISOString().slice(0,10)})});assert.equal(response.status,200,await response.clone().text());assert.equal(typeof await response.json(),'object');
    });
    await check('pgvector 1536-dimensional search uses the restored application RPC',async()=>{
        const document=randomUUID(),chunk=randomUUID(),vector=JSON.stringify([1,...Array(1535).fill(0)]);
        await db.query("INSERT INTO public.chatbot_knowledge_documents(id,page_id,title,content,content_hash,status,char_count,chunk_count) VALUES($1,$2,'Pilot vector','Pilot vector',repeat('a',64),'ready',12,1)",[document,fixture.pageA]);
        try{await db.query("INSERT INTO public.chatbot_knowledge_chunks(id,document_id,page_id,chunk_index,content,char_count,embedding) VALUES($1,$2,$3,0,'Pilot vector',12,$4::extensions.vector)",[chunk,document,fixture.pageA,vector]);
            const result=await rest(c,'/rpc/match_chatbot_knowledge',{method:'POST',body:JSON.stringify({p_page_id:fixture.pageA,p_query_embedding:vector,p_match_threshold:.99,p_match_count:5})});assert.equal(result.status,200,await result.clone().text());assert((await result.json()).some(row=>row.chunk_id===chunk&&row.similarity===1));}
        finally{await db.query('DELETE FROM public.chatbot_knowledge_chunks WHERE id=$1',[chunk]);await db.query('DELETE FROM public.chatbot_knowledge_documents WHERE id=$1',[document]);}
    });
    await check('signed media upload/download, expiry, checksum and disk exhaustion',async()=>{
        const adapter=createClient(origin+'/api/local-test','local-test-server',{auth:{persistSession:false,autoRefreshToken:false},global:{fetch:async(input,init)=>{
            const url=new URL(input instanceof Request?input.url:String(input));url.host='127.0.0.1:'+c.servicePort;url.pathname=url.pathname.replace('/api/local-test','');const headers=new Headers(init?.headers);headers.set('x-pilot-control',c.controlSecret);return fetch(url,{...init,headers});
        }}});
        const name=fixture.tenantA+'/'+fixture.pageA+'/pilot-'+randomUUID()+'.png',bytes=Buffer.from('pilot media bytes'),bucket='veo-conversation-submissions';
        const signedUpload=await adapter.storage.from(bucket).createSignedUploadUrl(name);assert(!signedUpload.error,signedUpload.error?.message);
        const signedUrl=new URL(signedUpload.data.signedUrl);assert.equal(signedUrl.origin,origin);
        const uploaded=await fetch(signedUrl,{method:'PUT',headers:{'content-type':'image/png'},body:bytes});assert.equal(uploaded.status,200,await uploaded.clone().text());
        const signed=await adapter.storage.from(bucket).createSignedUrl(name,60);assert(!signed.error,signed.error?.message);
        assert(!(await adapter.storage.from(bucket).createSignedUrl(name,24*60*60)).error);
        assert(!(await adapter.storage.from(bucket).createSignedUrl(name,365*24*60*60)).error);
        const downloaded=await fetch(signed.data.signedUrl);assert.equal(downloaded.status,200);assert.equal(digest(Buffer.from(await downloaded.arrayBuffer())),digest(bytes));
        const overwrite=await adapter.storage.from(bucket).upload(name,Buffer.from('pilot overwritten'),{contentType:'image/png',upsert:true});assert(!overwrite.error,overwrite.error?.message);
        const overwritten=await fetch(signed.data.signedUrl);assert.equal(await overwritten.text(),'pilot overwritten');
        const expired=new URL(signed.data.signedUrl);expired.searchParams.set('token',sign(c,{op:'read',bucket,name},-1));assert.equal((await fetch(expired)).status,403);
        assert.throws(()=>objectKey(bucket,'../outside'));assert.throws(()=>objectKey(bucket,'C:\\outside'));assert.throws(()=>objectKey(bucket,'%2e%2e/outside'));
        const file=path.join(ROOT,'files',objectKey(bucket,name)),original=await fs.readFile(file);await fs.writeFile(file,'corrupt');
        try{assert.equal((await fetch(signed.data.signedUrl)).status,503);}finally{await fs.writeFile(file,original);}
        const full=await openFiles({...c,fileQuota:0},pool);await assert.rejects(()=>full.upload(bucket,'pilot-full-'+randomUUID(),Buffer.from('full'),'image/png'),error=>error.status===507);
        const removed=await adapter.storage.from(bucket).remove([name]);assert(!removed.error,removed.error?.message);
        const largeName=fixture.tenantA+'/'+fixture.pageA+'/pilot-large-'+randomUUID()+'.bin',large=Buffer.alloc(33*1024**2,7);
        const largeCapability=await adapter.storage.from(bucket).createSignedUploadUrl(largeName);assert(!largeCapability.error);
        const largeUpload=await fetch(largeCapability.data.signedUrl,{method:'PUT',headers:{'content-type':'application/octet-stream'},body:large});assert.equal(largeUpload.status,200,await largeUpload.clone().text());
        const largeDownload=await adapter.storage.from(bucket).download(largeName);assert(!largeDownload.error);assert.equal(digest(Buffer.from(await largeDownload.data.arrayBuffer())),digest(large));
        assert(!(await adapter.storage.from(bucket).remove([largeName])).error);
    });
    await check('real archived-event retrieval reuses codec and checks Page permissions',async()=>{
        const response=await owner.request('/api/workspace/event-archives?page_id='+fixture.pageA+'&event_key='+encodeURIComponent(fixture.archiveKey));assert.equal(response.status,200,await response.clone().text());assert.equal((await response.json()).record.event_key,fixture.archiveKey);
        assert.equal((await other.request('/api/workspace/event-archives?page_id='+fixture.pageA+'&event_key='+encodeURIComponent(fixture.archiveKey))).status,403);
        const store=await openLaptopArchiveStore(path.join(ROOT,'archives'));assert((await store.verify()).rows>=148);
    });
    await check('all schedules/external webhooks disabled; integration substitutes are explicit',async()=>{
        assert.equal((await owner.request('/api/cron/chatbot')).status,409);assert.equal((await owner.request('/api/facebook/webhook',{method:'POST',body:'{}'})).status,409);
        for(const integration of ['facebook','telegram','email','model']){const r=await post(owner,{page_id:fixture.pageA,action:'substitute',integration});assert.equal(r.status,200);const body=await r.json();assert.equal(body.pilot,true);assert.equal(body.integration,integration);}
        const scheduler=await json(path.join(ROOT,'scheduler.json'));assert.equal(scheduler.enabled,false);assert(scheduler.source_jobs.every(job=>!job.active));assert(scheduler.application_jobs.every(job=>!job.active));
        const code="const a=require('node:assert/strict');const net=require('node:net');a.throws(()=>net.connect(443,'graph.facebook.com'),{code:'LOCAL_TEST_EGRESS_BLOCKED'});Promise.all(['https://graph.facebook.com','https://api.telegram.org','https://api.openai.com','https://mail.example.test'].map(url=>a.rejects(fetch(url),{code:'LOCAL_TEST_EGRESS_BLOCKED'}))).then(()=>console.log('blocked'));";
        assert((await command(process.execPath,['--require',path.join(repo,'scripts/local-test/egress-guard.cjs'),'-e',code])).stdout.includes('blocked'));
    });
    await check('reset refuses outside paths and missing identity confirmation',async()=>{
        await assert.rejects(()=>command(process.execPath,[path.join(repo,'scripts/local-test/pilot.mjs'),'reset','--root=C:/Windows']),/Unsupported pilot option/);
        await assert.rejects(()=>command(process.execPath,[path.join(repo,'scripts/local-test/pilot.mjs'),'reset']),/Reset requires/);
        await db.query('UPDATE pilot_control.identity SET instance=$1',[randomUUID()]);
        try{await assert.rejects(()=>command(process.execPath,[path.join(repo,'scripts/local-test/pilot.mjs'),'reset','--confirm-instance='+c.instance]),/Test database identity marker required/);}
        finally{await db.query('UPDATE pilot_control.identity SET instance=$1',[c.instance]);}
        await assertDatabase(db,c);
    });
    await check('local database outage fails saves without success acknowledgements, then recovers',async()=>{
        await db.end();await pool.end();
        await command(pgTool('pg_ctl'),['stop','-D',path.join(ROOT,'database'),'-m','fast','-w','-t','25'],pgEnv(c));
        try{const response=await post(owner,{page_id:fixture.pageA,contact_id:fixture.contactA,name:'must not save during outage'});assert.equal(response.status,503);assert(!(await response.json()).contact);}
        finally{await command(pgTool('pg_ctl'),['start','-D',path.join(ROOT,'database'),'-l',path.join(ROOT,'postgres.log'),'-w','-t','25'],pgEnv(c));}
        let recovered=false;for(let n=0;n<30;n++){await new Promise(r=>setTimeout(r,500));const response=await owner.request('/api/workspace/contacts?page_id='+fixture.pageA);if(response.status===200){recovered=true;break;}}assert(recovered);
        const persisted=client(c);await persisted.connect();try{await assertDatabase(persisted,c);assert((await persisted.query('SELECT name FROM public.contacts WHERE id=$1',[fixture.contactA])).rows[0].name.startsWith('Pilot saved'));}finally{await persisted.end();}
    });
    report.passed=true;
}catch(error){report.error=error.message;console.error(error.stack);process.exitCode=1;}
finally{await db.end().catch(()=>{});await pool.end().catch(()=>{});await save(path.join(ROOT,'evidence/acceptance.json'),report);console.log(JSON.stringify({passed:report.passed,checks:checks.length,error:report.error}));}
