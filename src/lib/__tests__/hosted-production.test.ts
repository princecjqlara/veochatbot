import {afterEach,it,expect,vi} from 'vitest';
import {randomUUID} from 'node:crypto';
import {advanceHosted} from '../hosted-production';
import {staffChange} from '../video-staff';
import {videoReply,type VideoDb,type Project} from '../video-project';
import {fileUrl,folderUrl} from '../video-drive';

const run=vi.hoisted(()=>vi.fn());
const bridge=vi.hoisted(()=>vi.fn());
vi.mock('../hosted-studio',async original=>({...await original<typeof import('../hosted-studio')>(),jobs:()=>run}));
vi.mock('../video-drive',async original=>({...await original<typeof import('../video-drive')>(),videoDrive:bridge}));
afterEach(()=>{vi.unstubAllEnvs();vi.clearAllMocks();});

it('moves from submitted draft through private review, individual preview and staff release',async()=>{
    vi.stubEnv('VEO_VIDEO_STAGES','scripts,assignment,uploads,render,preview,release');
    const actor=randomUUID(),order=randomUUID(),video=randomUUID(),reference=randomUUID();
    let current={id:randomUUID(),revision:1,phase:'submit',order_id:null,staff_id:actor,script:'Approved',script_version:1,
        state:{hosted:true,approvedAt:'2026-01-01',approvalId:'ok',binding:{project:randomUUID(),session:randomUUID(),scriptId:randomUUID()},
            readyBy:actor,reviewId:reference,grantId:'writer123',inputId:'input987',snapshot:'snapshot',version:1}} as Project;
    let allowed=false,paid=false;
    const db={rpc:async()=>({data:{access:true,order:allowed?order:undefined,paid}}),
        from:()=>({update:(patch:Partial<Project>)=>{
            const chain={eq:()=>chain,select:()=>chain,maybeSingle:()=>{current={...current,...patch,revision:current.revision+1};return {data:current};}};
            return chain;
        }})} as unknown as VideoDb;
    const drive={revokeInput:vi.fn(),freeze:vi.fn(async()=>({url:folderUrl('input987'),sizes:[1024]})),transfer:async()=>folderUrl('stage123'),
        outputs:async()=>[{id:'master'}],playback:vi.fn(async()=>'playback123'),preview:vi.fn(async()=>({previewId:'video123',output:fileUrl('video123')})),
        verify:vi.fn(),release:vi.fn(async()=>({outputId:'folder987',finalUrl:folderUrl('folder987')}))};
    bridge.mockResolvedValue(drive);
    run.mockImplementation(async(_key:string,action:string)=>{
        switch(action){
            case 'import_assets':return {imported:true};
            case 'get_assets':return {assets:[{size:1024}],total:1,nextOffset:null};
            case 'add_reference':return {hash:'verified'};
            case 'create_video':return {videoId:video,sha256:'verified',master:'Master.mp4',needsPlayback:true};
            case 'upload_deliverables':return {folder:folderUrl('stage123')};
            default:throw Error(action);
        }
    });
    const step=()=>advanceHosted(db,current);
    await step();await step();expect(drive.revokeInput).toHaveBeenCalledOnce();
    await step();expect(current.phase).toBe('rendering');
    await step();expect(current.phase).toBe('publish');
    await step();expect(drive.preview).not.toHaveBeenCalled();expect(drive.playback).not.toHaveBeenCalled();
    allowed=true;await step();expect(current.order_id).toBe(order);
    await step();expect(current.phase).toBe('playback');expect(drive.preview).not.toHaveBeenCalled();
    current={...current,...staffChange(current,actor,{action:'playback',confirmed:true})};
    await step();expect(current.phase).toBe('deliver');
    expect(await step()).toBe('send');
    expect(current.state.output).toBe(fileUrl('video123'));
    current={...current,phase:'review',state:{...current.state,receipt:'msg',deliveredAt:'2026-01-02'}};
    current={...current,...videoReply(current,'APPROVE VIDEO V1','ok2','2026-01-03')};
    expect(current.phase).toBe('final');
    current={...current,...staffChange(current,actor,{action:'authorize',mode:'paid'})};
    await step();expect(current.phase).toBe('settlement');expect(drive.release).not.toHaveBeenCalled();
    paid=true;await step();expect(current.phase).toBe('unlock');
    await step();expect(current.phase).toBe('deliver_all');
    expect(current.state.finalUrl).toBe(folderUrl('folder987'));
    expect(await step()).toBe('send');
    expect(drive.release).toHaveBeenCalledOnce();
    expect(drive.freeze).toHaveBeenCalledOnce();
});
