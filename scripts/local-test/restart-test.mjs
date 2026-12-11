import assert from 'node:assert/strict';
import path from 'node:path';
import { ROOT,repo,config,json,save,command } from './common.mjs';
import { Session } from './test-client.mjs';
const c=await config(),accounts=await json(path.join(ROOT,'accounts.json')),fixture=await json(path.join(ROOT,'fixture.json'));
const report={at:new Date().toISOString(),passed:false};
try{
    const session=await new Session().login(accounts[0]);
    const endpoint='/api/workspace/contacts?page_id='+fixture.pageA;
    const before=await (await session.request(endpoint)).json();const contact=before.items.find(item=>item.id===fixture.contactA);assert(contact);
    await command(process.execPath,[path.join(repo,'scripts/local-test/pilot.mjs'),'stop']);
    await command(process.execPath,[path.join(repo,'scripts/local-test/pilot.mjs'),'start']);
    const response=await session.request(endpoint);assert.equal(response.status,200);const after=await response.json();assert.deepEqual(after.items.find(item=>item.id===fixture.contactA),contact);
    const abort=new AbortController(),events=await session.request('/api/local-test/events?page_id='+fixture.pageA,{signal:abort.signal});assert.equal(events.status,200);
    try{const reader=events.body.getReader();const first=await reader.read();assert(new TextDecoder().decode(first.value).includes('refresh'));await reader.cancel();}finally{abort.abort();}
    report.passed=true;report.database_and_backend_restarted=true;report.saved_contact_persisted=true;report.existing_session_reauthenticated=true;report.reconnected_stream_forces_refresh=true;
}catch(e){report.error=e.message;console.error(e.message);process.exitCode=1;}
await save(path.join(ROOT,'evidence/restart-test.json'),report);console.log(JSON.stringify(report));
