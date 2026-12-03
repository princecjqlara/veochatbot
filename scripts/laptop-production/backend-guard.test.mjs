import { it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
const guard=path.resolve(import.meta.dirname,'backend-guard.cjs');
function check(stage,code){return spawnSync(process.execPath,['--require',guard,'--input-type=module','-e',code],{encoding:'utf8',windowsHide:true,
    env:{...process.env,NODE_OPTIONS:'',VEO_LOCAL_BACKEND:'true',VEO_LOCAL_KIND:'veo-local-production-v1',VEO_BACKEND_STAGE:stage?'true':'false'}});}
it('blocks external integration calls in migration before any request is sent',()=>{
    const result=check(true,"const a=await import('node:assert/strict');await a.rejects(fetch('https://graph.facebook.com'),{code:'LOCAL_BACKEND_DESTINATION_BLOCKED'});await a.rejects(fetch('https://source.supabase.co'),{code:'LOCAL_BACKEND_DESTINATION_BLOCKED'});");
    expect(result.status,result.stderr).toBe(0);
});
it('permits loopback and production integrations while denying hosted-database fallback',()=>{
    const result=check(false,`const {createRequire}=await import('node:module');const {allowed}=createRequire(import.meta.url)(${JSON.stringify(guard)});const a=await import('node:assert/strict');a.equal(allowed('127.0.0.1'),true);a.equal(allowed('graph.facebook.com'),true);a.equal(allowed('source.supabase.co'),false);a.equal(allowed('aws-0-region.pooler.supabase.com'),false);`);
    expect(result.status,result.stderr).toBe(0);
});
