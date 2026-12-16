// Read-only comparison of the application readers against an independent encrypted backup.
import {build} from 'esbuild';
import assert from 'node:assert/strict';
import {maintenanceClient} from './lib/veo-paused-maintenance.mjs';
import {readHandoffBackup} from './lib/veo-handoff-backup.mjs';
import {digest} from './lib/database-migration-safety.mjs';

const db=maintenanceClient(),out={phase:'recovery'};
try{
    const saved=readHandoffBackup(process.argv[2]);
    const result=await build({entryPoints:['src/lib/veo-routed-reporting.ts'],platform:'node',bundle:true,write:false,format:'esm',logLevel:'silent'});
    const {resolveExportHistory,resolveDemographicHistory}=await import('data:text/javascript;base64,'+Buffer.from(result.outputFiles[0].contents).toString('base64'));
    const before=new Map(saved.map(({line})=>[JSON.parse(line).event_key,line]));
    assert.equal(before.size,saved.length);
    out.phase='directory';
    await db.connect();
    await db.query("BEGIN READ ONLY; SET LOCAL statement_timeout='12s'; SET LOCAL jit=off");
    const lane=(await db.query("SELECT to_regclass('veo_routing.lane_records') IS NOT NULL ok")).rows[0].ok;
    const {rows}=await db.query(`SELECT c.route,c.occurred_at,c.fb_page_id fb,c.evidence,c.mid,c.outbound
       FROM ${lane?'veo_routing.lane_records':'veo_routing.cold_records'} c WHERE c.event_key=ANY($1::text[]) AND NOT EXISTS(SELECT FROM public.veo_event_inbox i WHERE i.event_key=c.event_key)
       ORDER BY c.page_id,c.evidence DESC,c.occurred_at`,[[...before.keys()]]);
    await db.query('ROLLBACK');
    const groups=new Map();
    for(const r of rows){
        const line=before.get(r.route.key);
        if(!line)continue;
        assert.equal(digest(line),r.route.digest);
        const {payload,occurred_at}=JSON.parse(line);
        assert.equal(r.occurred_at.getTime(),Date.parse(occurred_at));
        const entry=payload.entry[0],event=(entry.messaging||entry.standby)[0];
        if(event.message){
            assert.equal(r.mid,event.message.mid);
            assert.equal(r.outbound,event.sender.id===r.fb);
            assert.equal(r.evidence,!r.outbound && !!event.message.text);
            const group=groups.get(r.route.page)||[];
            if(group.length<25)group.push({...r,event});
            groups.set(r.route.page,group);
        }else assert.equal(r.outbound,null);
        before.delete(r.route.key);
    }
    assert.equal(before.size,0);
    out.verified=saved.length;
    out.phase='reports';
    out.exports=out.demographic=0;
    for(const [page,group] of groups){
        const data={events:group.map(({route,event,occurred_at})=>({event_key:route.key,occurred_at,
            messages:[{s:event.sender.id,r:event.recipient.id,route}]}))};
        const resolved=await resolveExportHistory(data,page,group[0].fb,async()=>({data,error:null}));
        for(const [i,r] of resolved.entries()){
            const original=group[i].event.message, m=r.messages[0];
            assert(m.m===original.mid && m.t===original.text && !m.route && m.a===!!original.attachments?.length);
            out.exports++;
        }
        const inbound=group.filter(r=>r.evidence).slice(0,24);
        const source={messages:inbound.map(({route,mid,occurred_at})=>({id:mid,at:occurred_at,sender:'customer',text:null,route}))};
        const evidence=await resolveDemographicHistory(source,async()=>({data:source,error:null}));
        for(const [i,m] of evidence.entries()){
            assert(!m.route && m.text===Array.from(inbound[i].event.message.text).slice(0,2500).join(''));
            out.demographic++;
        }
    }
    out.phase='verified';
}catch(e){
    out.error=e.code||e.name;
    out.line=e.stack?.match(/verify-history-handoff\.mjs:(\d+)/)?.[1];
    process.exitCode=1;
}finally{
    await db.end().catch(()=>{});
    console.log(JSON.stringify(out));
}
