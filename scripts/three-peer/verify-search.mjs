// Compare the actual HTTPS reads with the original authorized source result.
// Only print aggregate counts. No session, search string, ticket or row leaves the process.
import assert from 'node:assert/strict';
import {createClient} from '@supabase/supabase-js';
import {maintenanceClient} from '../lib/veo-paused-maintenance.mjs';
import {RESTORED_PROJECT} from '../lib/veo-restored-baseline.mjs';
import {readContactList} from '../../src/lib/veo-contact-read.mjs';

const db=maintenanceClient(),report={step:'start',checks:0,remote:0};
try{
    const origin='https://'+RESTORED_PROJECT+'.supabase.co';
    assert.equal(process.env.NEXT_PUBLIC_SUPABASE_URL,origin);
    const client=createClient(origin,process.env.SUPABASE_SERVICE_ROLE_KEY,{auth:{autoRefreshToken:false,persistSession:false}});
    const scoped={rpc(name,args){
        assert.equal(name,'veo_contact_read_start','Unexpected fallback');
        return client.rpc(name,args);
    }};
    await db.connect();
    await db.query("BEGIN READ ONLY; SET LOCAL statement_timeout='6s'; SET LOCAL jit=off");
    const {rows}=await db.query(`WITH actors AS (
        SELECT DISTINCT ON (a.role) a.user_id FROM public.veo_accounts a JOIN public.users u ON u.id=a.user_id
        WHERE a.active AND a.departed_at IS NULL AND u.is_active AND a.role IN ('owner','member','manager','team_leader')
        ORDER BY a.role,a.user_id
    ) SELECT public.veo_access_context(user_id) s FROM actors`);
    const scopes=rows.map(r=>r.s).filter(s=>s&&!s.suspension&&s.page_ids?.length&&s.launch_at);
    const pages=(await db.query('SELECT id,name FROM public.pages WHERE veo_enabled')).rows;
    await db.query('ROLLBACK');
    assert(scopes.some(s=>s.role==='owner')&&scopes.length>=2);
    report.scopes=scopes.length;
    for(const scope of scopes){
        const authorized=pages.filter(p=>scope.page_ids.includes(p.id));
        for(const [page,term,offset] of [[null,'',0],[scope.page_ids[0],'',0],[null,'a',25],[null,'',100]]){
            report.step='source';
            const {data,error}=await client.rpc('veo_contacts_page',{p_actor:scope.user_id,p_page:page,p_search:term,p_offset:offset,p_limit:25});
            assert(!error&&Array.isArray(data.items));
            report.step='split';
            const result=await readContactList(scoped,scope,authorized,page,term,offset,AbortSignal.timeout(9000));
            assert(!result.error);
            report.step='compare';
            assert.deepEqual(result.data,data);
            report.checks++;
            report.remote+=2;
        }
    }
    report.step='denial';
    const invalid='00000000-0000-4000-8000-000000000000';
    for(const [actor,page] of [[invalid,null],[scopes[0].user_id,invalid]]){
        const r=await client.rpc('veo_contact_read_start',{p_actor:actor,p_page:page,p_search:'',p_take:25});
        assert(r.error?.code==='42501'&&!r.data);
    }
    report.denials=2;
    report.step='verified';
}catch(e){report.error=e.code||e.name;report.line=e.stack?.match(/[a-z-]+\.mjs:\d+/)?.[0];process.exitCode=1;}
finally{await db.end();console.log(report);}
