import {afterEach,expect,it,vi} from 'vitest';
import {randomUUID} from 'node:crypto';
import {digest,jobs,Pending} from '../hosted-studio';
import {mediaMatch,releaseAuthorized,stageFor} from '../hosted-production';
import {inventory,restricted,type Item} from '../video-drive';
import {staffChange} from '../video-staff';
import {videoReply,type Project,type VideoDb} from '../video-project';

const actor=randomUUID(),id=randomUUID(),job=randomUUID(),studio=randomUUID();
const p={id,staff_id:actor,order_id:randomUUID(),phase:'review',script:'Hello',script_version:1,
    state:{hosted:true,approvalId:'copy',approvedAt:'2026-01-01',version:1,output:'video',videoId:randomUUID(),
        previewId:'preview',reviewId:randomUUID(),receipt:'sent',deliveredAt:'2026-01-02'}} as Project;
const reply=(text:string)=>videoReply(p,text,'incoming','2026-01-03');
afterEach(()=>{vi.unstubAllGlobals();vi.unstubAllEnvs();});

it('checks signed-in staff, exact customer acceptance and payment independently',()=>{
    expect(reply('okay na')?.phase).toBe('clarify');
    expect(reply('APPROVE VIDEO V2')?.phase).toBe('clarify');
    const approved={...p,...reply('APPROVE VIDEO V1')};
    expect(approved.phase).toBe('final');
    expect(staffChange(p,actor,{action:'authorize',mode:'only'})).toBeNull();
    expect(staffChange(approved,randomUUID(),{action:'authorize',mode:'only'})).toBeNull();
    const only={...approved,...staffChange(approved,actor,{action:'authorize',mode:'only'})};
    const paid={...approved,...staffChange(approved,actor,{action:'authorize',mode:'paid'})};
    expect(only.phase).toBe('unlock');
    expect(paid.phase).toBe('settlement');
    expect(releaseAuthorized(only,false)).toBe(true);
    expect(releaseAuthorized(paid,false)).toBe(false);
    expect(releaseAuthorized(paid,true)).toBe(true);
    expect(releaseAuthorized({...only,state:{...only.state,videoId:randomUUID()}},true)).toBe(false);
    expect(reply('REVISE the spoken script')?.phase).toBe('copy_revise');
    expect(reply('REVISE the logo')?.state?.version).toBe(2);
    expect(stageFor('deliver_all')).toBe('release');
});
it('requires script reapproval and invalidates a prior media check',()=>{
    const draft={...p,phase:'uploads',state:{...p.state,reviewId:undefined,snapshot:'old'}} as Project;
    const change=staffChange(draft,actor,{action:'edit_script',script:'New script'});
    expect(change).toMatchObject({script_version:2,state:{approvalId:''},phase:'copy_send'});
    expect(change?.state?.snapshot).toBeUndefined();
    expect(staffChange(draft,actor,{action:'ready'})).toBeNull();
    expect(staffChange(draft,actor,{action:'inspect'})?.phase).toBe('inspect');
});
it('validates the input and rejects broad or unverifiable Drive permissions',()=>{
    const file={id:'file1',name:'A.mp4',size:'123',version:'1',sha256Checksum:digest('a'),mimeType:'video/mp4',ownedByMe:true,
        permissions:[{type:'user',role:'owner',id:'123'}]} as Item;
    expect(restricted(file)).toBe(file);
    expect(()=>restricted({...file,permissions:[...file.permissions!,{type:'anyone',role:'writer',id:'all'}]})).toThrow();
    expect(()=>inventory([])).toThrow();
    expect(()=>inventory([file],true)).toThrow();
    expect(()=>inventory([{...file,size:'0'}])).toThrow();
    expect(inventory([file]).snapshot).not.toBe(inventory([{...file,version:'2'}]).snapshot);
    expect(mediaMatch([123],[123])).toBe(true);
    expect(mediaMatch([123,124],[123])).toBe(false);
});
it('persists a stable receipt and rejects the former empty result bug',async()=>{
    const store:Record<string,any>={};
    const db={from:()=>{
        let key='',changes:Record<string,unknown>={};
        const chain={select:()=>chain,eq:(k:string,v:string)=>{if(k==='request_id')key=v;return chain;},
            is:()=>chain,maybeSingle:async()=>({data:store[key]}),upsert:async(row:any)=>{store[row.request_id]={...row,created_at:new Date().toISOString()};return {};},
            update:(v:Record<string,unknown>)=>{changes=v;return chain;},then:(done:(x:object)=>void)=>{Object.assign(store[key],changes);done({});}};
        return chain;
    }} as unknown as VideoDb;
    vi.stubEnv('VEO_VIDEO_API_URL','https://studio.example/functions/v1/studio');vi.stubEnv('VEO_VIDEO_API_KEY','test');
    let result:object={};
    const mock=vi.fn(async(url:string,opts:RequestInit)=>{
        expect(opts.redirect).toBe('error');
        if(opts.method==='POST')return Response.json({jobId:job,projectId:studio},{status:202});
        expect(url).toContain('/jobs/'+job);
        return Response.json({jobId:job,projectId:studio,status:'done',requestId:id+'.brief',action:'add_reference',result});
    });
    vi.stubGlobal('fetch',mock);
    const run=(markdown='business')=>jobs(db,id)('brief','add_reference',{projectId:studio,name:'brief.md',markdown});
    await expect(run()).rejects.toBeInstanceOf(Pending);
    await expect(run()).rejects.toThrow(/Check add_reference/);
    await expect(run('different')).rejects.toThrow(/changed/);
    result={reference:{name:'brief.md',bytes:8,sha256:digest('business')}};
    expect((await run()).hash).toBe(digest('business'));
    await run();
    expect(mock).toHaveBeenCalledTimes(3);
});

it('allows explicit recovery of changed uploads only before the submitted files are frozen',()=>{
    const submitted={...p,phase:'failed',state:{...p.state,retryPhase:'submit',snapshot:'old'}} as Project;
    const command={action:'reinspect',confirmed:true};
    expect(staffChange(submitted,actor,{action:'reinspect'})).toBeNull();
    const change=staffChange(submitted,actor,command);
    expect(change?.phase).toBe('inspect');
    expect(change?.state?.snapshot).toBeUndefined();
    expect(change?.state?.reviewId).toBe(p.state.reviewId);
    expect(staffChange({...submitted,state:{...submitted.state,frozen:{url:'input',sizes:[1]}}},actor,command)).toBeNull();
});
