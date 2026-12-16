import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {runInNewContext} from 'node:vm';
import {build,transform} from 'esbuild';

export const snapshotSql=`SELECT row_to_json(i)::text original,i.page_id,i.event_key,i.occurred_at::text,
    p.fb_page_id fb,split_part(i.conversation_key,':',2) peer,
    CASE WHEN c.id IS NOT NULL THEN jsonb_build_object('id',c.id,'first_interaction_at',c.first_interaction_at,
        'last_inbound_at',c.last_inbound_at) END contact,
    CASE WHEN s.id IS NOT NULL THEN jsonb_build_object('status',s.status,'messenger_history_reset_at',
        s.messenger_history_reset_at,'updated_at',s.updated_at) END state
    FROM public.veo_event_inbox i JOIN public.pages p ON p.id=i.page_id AND p.veo_enabled
    JOIN public.veo_tenants v ON v.id=p.veo_tenant_id AND v.launch_at<=i.occurred_at
    LEFT JOIN public.contacts c ON c.page_id=p.id AND c.psid=split_part(i.conversation_key,':',2)
    LEFT JOIN public.chatbot_contact_states s ON s.page_id=p.id AND s.contact_id=c.id
    WHERE i.status='queued' AND i.lease_until IS NULL AND i.next_attempt_at<=now()
    AND i.received_at<now()-interval '1 day' AND i.occurred_at<now()-interval '1 day'
    AND i.conversation_key=i.page_id::text||':'||split_part(i.conversation_key,':',2)
    AND (i.last_error IS NULL OR i.last_error='Event processing returned 500')
    ORDER BY i.conversation_key COLLATE "C", i.received_at,i.event_key COLLATE "C"`;

// Exercise the real webhook's historical branches in memory. The handler
// only sees one stored envelope at a time and cannot access live credentials,
// provider clients, network requests or an actual database connection.
export async function offlineReplay(){
    const source=readFileSync('src/app/api/facebook/webhook/route.ts','utf8');
    const {code}=await transform(source,{loader:'ts',format:'cjs',target:'node22'});
    const names=['chatbot-control','human-agent-window','messenger-timestamp',
        'ad-attribution','messaging-auto-tag','chatbot-interactions'];
    const helpers=await build({stdin:{contents:names.map((n,i)=>
        "export * as lib"+i+" from './src/lib/"+n+"'").join('\n'),resolveDir:process.cwd()},
        bundle:true,write:false,format:'esm',platform:'node'});
    const lib=await import('data:text/javascript;base64,'+Buffer.from(helpers.outputFiles[0].contents).toString('base64'));
    const version=createHash('sha256').update(code).update(helpers.outputFiles[0].contents).digest('hex');
    return {version,async plan(rows){
        let current,blocked=0,warnings=0;
        const forbid=()=>{blocked++;throw Error('Unexpected historical replay operation')};
        const fakeDb={
            from(table){
                const filters={};
                return {
                    select(){return this},
                    eq(k,v){filters[k]=v;return this},
                    single(){
                        if(table!=='pages'||filters.fb_page_id!==current.fb)return forbid();
                        return {data:{id:current.page_id}};
                    },
                    maybeSingle(){
                        if(filters.page_id!==current.page_id)return forbid();
                        if(table==='contacts'&&filters.psid===current.peer)return {data:current.contact};
                        if(table==='chatbot_contact_states'&&filters.contact_id===current.contact?.id)
                            return {data:current.state};
                        return forbid();
                    },
                    upsert(data){
                        if(table!=='chatbot_contact_states'||current.state||data.status!=='stopped'||
                            !['opt_out','refusal'].includes(data.stop_reason)||data.page_id!==current.page_id||
                            data.contact_id!==current.contact?.id||Date.parse(data.window_expires_at)<Date.parse(data.started_at))
                            return forbid();
                        current.stop=data;
                        return {error:null};
                    }
                };
            },
            rpc(name,args){
                if(current.op||name!==current.expected||args.p_page_id!==current.page_id||
                    (name==='record_contact_ad_event'?args.p_contact_id!==current.contact?.id:args.p_psid!==current.peer))
                    return forbid();
                current.op={name,args};
                return {error:null};
            }
        };
        const dependencies=new Map(names.map((n,i)=>['@/lib/'+n,lib['lib'+i]]));
        dependencies.set('next/server',{NextResponse:Response});
        dependencies.set('@/lib/veo-event-context',{veoEventReplay:{getStore:()=>true}});
        dependencies.set('@/lib/supabase',{getSupabaseAdmin:()=>fakeDb});
        // The transaction separately proves both of these work sets empty.
        dependencies.set('@/lib/workflow-automations',{stopWorkflowAutomationsFromPageMessage:()=>({stopped:0})});
        dependencies.set('@/lib/chatbot-follow-ups',{cancelPendingChatbotFollowUps:()=>{}});
        const handler={exports:{}};
        const warn=()=>{warnings++};
        runInNewContext(code,{module:handler,process:{env:{VEO_WORKSPACE_ENABLED:'true',NODE_ENV:'test'}},
            require:name=>dependencies.get(name)??new Proxy({},{get:()=>forbid}),
            console:{log:warn,warn,error:warn},fetch:forbid});
        const plan=[];
        for(const row of rows){
            const {fb,peer,occurred_at:at,event_key:key}=row;
            const {payload}=JSON.parse(row.original);
            const entry=payload?.entry?.[0],event=entry?.messaging?.[0];
            assert(payload.object==='page' && payload.entry.length===1 && entry.id===fb &&
                entry.messaging.length===1 && !entry.standby && !entry.changes);
            const stamp=lib.lib2.messengerTimestamp(event.timestamp??entry.time);
            assert(stamp===Date.parse(at) && stamp<Date.now()-86400000 && !lib.lib1.canAutomateReply(at));
            assert(peer && peer!==fb && !event.postback);
            let expected;
            if(event.sender.id===fb){
                assert(event.recipient.id===peer && event.message?.is_echo===true && event.message.app_id &&
                    !lib.lib4.classifyMessengerSystemMessage(event.message.text||''));
                expected='mark_conversion_source_dirty';
            }else{
                assert(event.sender.id===peer && event.recipient.id===fb && !event.message?.is_echo);
                if(event.message){
                    assert(row.contact?.id && Date.parse(row.contact.last_inbound_at)>=stamp);
                    expected='record_contact_ad_event';
                }else{
                    assert(event.referral);
                    expected='record_standalone_ad_referral';
                }
            }
            if(event.message)assert(event.message.mid && key===fb+':messaging:'+event.message.mid);
            current={...row,expected};
            const result=await handler.exports.POST(new Request('http://localhost/api/facebook/webhook',{
                method:'POST',body:JSON.stringify(payload)}));
            assert(result.ok && !blocked && !warnings && current.op?.name===expected);
            plan.push({key,...current.op,stop:current.stop});
        }
        return plan;
    }};
}
