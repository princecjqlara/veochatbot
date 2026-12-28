import { afterEach, it, expect, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { studioClient } from '../studio-client';
import type { Project } from '../video-project';

afterEach(()=>{vi.unstubAllEnvs();vi.unstubAllGlobals();});

it('imports the staff folder with Studio, uploads only the selected cut and revises from that cut',async()=>{
    const root=await mkdtemp(join(tmpdir(),'veo-video-'));
    try {
        const project=randomUUID(),session=randomUUID(),script=randomUUID(),render=randomUUID(),final=randomUUID();
        const rawUrl='https://drive.google.com/drive/folders/raw0000000000';
        const output='https://drive.google.com/file/d/movie000000000/view?usp=drive_link';
        const jobs:Record<string,string>={create_script:script,import_resources:randomUUID(),create_video:render,
            publish_output:randomUUID(),revise_video:final};
        const requests:any[]=[];
        let running=true;
        const fetcher=vi.fn(async (url:string,init:RequestInit)=>{
            const headers=init.headers as Record<string,string>;
            expect(headers.Authorization).toBe('Bearer local');
            if (url.endsWith('/projects')) {
                const body=JSON.parse(String(init.body));
                expect(body.details).toEqual({'Product or service':'Custom cakes','Channel, aspect ratio and target duration':'Portrait, 24 seconds'});
                expect(String(init.body)).not.toContain('hidden');
            }
            if (url.endsWith('/projects')) return Response.json({id:project,token:'token'});
            expect(headers['X-Project-Token']).toBe('token');
            if (url.endsWith('/sessions')) return Response.json({id:session});
            if (url.endsWith('/jobs')) {
                const body=JSON.parse(String(init.body));
                requests.push(body);
                expect(headers['X-Drive-Token']).toBeUndefined();
                expect(headers['X-OpenAI-Key']).toBe(body.action.endsWith('_video')?'render-key':undefined);
                return Response.json({id:jobs[body.action]},{status:202});
            }
            const id=url.split('/').at(-1)!;
            if (running && id===render) {running=false;return Response.json({status:'running'});}
            const result=id===script?{script:'saved',answer:'<script>Approved</script>'}:
                id===jobs.import_resources?{hasMedia:true}:
                id===jobs.publish_output?{outputUrl:output}:
                {video:['05_OUTPUTS/'+id+'/Master.mp4','05_OUTPUTS/'+id+'/teaser.mp4']};
            return Response.json({status:'done',result});
        });
        vi.stubGlobal('fetch',fetcher);vi.stubEnv('VEO_STUDIO_OPENAI_KEY','render-key');
        const client=studioClient(root,'local');
        const id=randomUUID(),request=randomUUID();
        await client.generate({id,version:1,request,phase:'queued',epoch:1,policy:1,anchor:'now'},{
            'Business Name':'Example','Product or Service':'Custom\ncakes','Contact Number':'hidden',
            'Portrait or Landscape?':'Portrait','Preferred Video Length':'24 seconds'
        });
        const p={id,order_id:randomUUID(),script:'Approved',script_version:1,request_id:randomUUID(),
            state:{readyBy:'worker',resourceUrl:rawUrl,version:1,notes:'Use the logo'}} as Project;
        for(let i=0;i<4;i++) Object.assign(p,await client.advanceVideo(p));
        expect(p.phase).toBe('deliver');expect(p.state.output).toBe(output);
        expect(requests[1]).toMatchObject({action:'import_resources',projectId:id,orderId:p.order_id});
        expect(requests[2]).toMatchObject({action:'create_video',sessionId:session,scriptId:script,approvedText:'Approved'});
        expect(requests[3]).toEqual(requests[2]);
        expect(requests[4]).toMatchObject({action:'publish_output',projectId:id,videoId:render,version:1});
        p.state={...p.state,version:2,priorVideoId:render,videoId:undefined,feedback:'Revise intro'};
        p.request_id=randomUUID();
        await client.advanceVideo(p);
        expect(requests[5]).toMatchObject({action:'revise_video',videoId:render,scriptId:script});
        expect(requests[5].prompt).toContain('Revise intro');
        expect(JSON.stringify(requests)).not.toMatch(/drive-token|drive.google.com|render-key/);
    } finally {await rm(root,{recursive:true,force:true});}
});
