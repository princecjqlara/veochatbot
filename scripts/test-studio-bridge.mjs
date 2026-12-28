// Isolated compatibility check for a local Studio installation. No real keys or cloud calls.
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { once } from 'node:events';
import { join,resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';

const dir=process.argv[2];
if (!dir) throw Error('Pass the Studio folder containing server.mjs');
const {service}=await import(pathToFileURL(resolve(dir,'server.mjs')));
const output='node_modules/.cache/veo-studio/contract.cjs';
await build({entryPoints:['src/lib/studio-client.ts'],bundle:true,packages:'external',platform:'node',format:'cjs',outfile:output});
const {studioClient}=createRequire(import.meta.url)(resolve(output));
const root=await mkdtemp(join(tmpdir(),'veo-studio-test-'));
const server=service({root:join(root,'jobs'),apiKey:'fixture-api',models:['fixture-model'],run:async ctx=>{
    if(ctx.script) return {answer:'<script>Approved text</script>'};
    assert.equal(ctx.key,'fixture-render');
    assert.match(ctx.prompt,/footage.mp4/);
    const output=join(ctx.work,'05_OUTPUTS',ctx.id);
    await mkdir(output,{recursive:true});
    await writeFile(join(output,'Master.mp4'),'fixture');
    return {answer:'Fixture complete'};
}});
const nativeFetch=globalThis.fetch;
const folder='application/vnd.google-apps.folder';
let uploads=0,hasMedia=false;
const staff=randomUUID(),contact=randomUUID(),page=randomUUID(),items=[],grants=[];
delete process.env.STUDIO_DRIVE_TOKEN_FILE;
await writeFile(join(root,'jobs','drive-token.txt'),'fixture-drive');
await writeFile(join(root,'jobs','drive-settings.json'),JSON.stringify({parents:{[page]:'fixture-main'},
    staff:{[staff]:'staff@example.invalid'},viewers:{[contact]:'viewer@example.invalid'}}));
try {
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    globalThis.fetch=async (url,init)=>{
        const u=new URL(url);
        if(u.origin==='http://127.0.0.1:4780') {
            assert.equal(init.headers['X-Drive-Token'],undefined);
            assert.doesNotMatch(String(init.body),/drive.google.com|fixture-drive|example.invalid/);
            u.port=String(server.address().port);
            return nativeFetch(u,init);
        }
        assert.equal(u.origin,'https://www.googleapis.com');
        assert.equal(init.headers.Authorization,'Bearer fixture-drive');
        if (u.searchParams.get('alt')==='media') return new Response('xyz');
        if (u.pathname.endsWith('/permissions')) {
            if (init.method==='POST') grants.push({id:u.pathname.split('/').at(-2),...JSON.parse(init.body)});
            return Response.json({permissions:[]});
        }
        if (u.searchParams.has('q')) {
            const query=u.searchParams.get('q');
            if(query.includes('appProperties')) return Response.json({files:items.filter(x=>query.includes("'"+x.parents[0]+"'") &&
                query.includes("'"+x.appProperties.studio+"'"))});
            return Response.json({files:hasMedia?[{id:'fixture-file',name:'footage.mp4',mimeType:'video/mp4',size:'3'}]:[]});
        }
        if (u.pathname.includes('/fixture-cut-')) return Response.json({name:'Master.mp4',size:'7',mimeType:'video/mp4'});
        if (init.method==='POST' && u.searchParams.get('uploadType')!=='resumable') {
            const meta=JSON.parse(init.body.startsWith('{')?init.body:init.body.split('\r\n')[3]);
            if(!meta.appProperties) return Response.json({id:'fake-folder'});
            const item={...meta,id:'fixture-item-'+items.length};
            items.push(item);
            return Response.json(item);
        }
        if (u.searchParams.get('uploadType')) return new Response('',{headers:{location:'https://www.googleapis.com/fixture'}});
        if (init.method==='PUT') {
            uploads++;
            return Response.json({webViewLink:'https://drive.google.com/file/d/fixture-cut-'+uploads+'/view'});
        }
        const item=items.find(x=>u.pathname.endsWith('/'+x.id));
        assert.ok(item && item.mimeType===folder);
        return Response.json(item);
    };
    process.env.VEO_STUDIO_OPENAI_KEY='fixture-render';
    const client=studioClient(root,'fixture-api');
    const review={id:randomUUID(),request:randomUUID(),version:1};
    let result;
    for(let i=0;i<100 && !result;i++) {
        result=await client.generate(review,{'Business Name':'Example','Product or Service':'Baking',
            'Audience':'Customers','Offer and terms':'No promotion','Exact CTA':'Message now','Public contact':'Page inbox only',
            'Page / Social Media Link':'https://example.com','Portrait or Landscape?':'Portrait','Preferred Video Length':'24 seconds'});
        await sleep(100);
    }
    assert.equal(result?.script,'Approved text');
    const p={id:review.id,script:result.script,script_version:1,contact_id:contact,page_id:page,staff_id:staff,
        order_id:randomUUID(),details:{'Business Name':'Example','Contact Number':'private'},state:{readyBy:'staff'}};
    const names={pageName:'Page',contactName:'Customer',staffName:'Staff'};
    let resource;
    for(let i=0;i<100 && !resource;i++) {resource=await client.resources(p,names);await sleep(80);}
    const raw=items.find(x=>x.name==='Raw footage');
    assert.ok(raw);
    assert.deepEqual(resource,{resourceUrl:'https://drive.google.com/drive/folders/'+raw.id});
    assert.deepEqual(await client.resources(p,names),resource);
    assert.equal(items.filter(i=>i.name==='Raw footage').length,1);
    assert.equal(grants.length,1);
    p.state.resourceUrl=resource.resourceUrl;
    p.state.version=1;
    p.request_id=randomUUID();
    for(let i=0;i<100 && p.phase!=='uploads';i++) {
        Object.assign(p,await client.advanceVideo(p));assert.notEqual(p.phase,'failed',p.issue);await sleep(80);
    }
    assert.equal(p.phase,'uploads');
    hasMedia=true;
    for(const version of [1,2]) {
        p.phase='submit';
        p.request_id=randomUUID();
        p.state={...p.state,version,
            feedback:version===2?'Revise the intro':undefined,priorVideoId:p.state.videoId,videoId:undefined};
        for(let i=0;i<100 && p.phase!=='deliver';i++) {
            Object.assign(p,await client.advanceVideo(p));
            assert.notEqual(p.phase,'failed',p.issue);
            await sleep(100);
        }
        assert.equal(p.phase,'deliver');
        assert.equal(p.state.output,'https://drive.google.com/file/d/fixture-cut-'+version+'/view');
    }
    assert.equal(uploads,2);
    assert.deepEqual(grants.map(g=>g.role),['writer','reader','reader']);
    assert.deepEqual(grants.slice(1).map(g=>g.id),['fixture-cut-1','fixture-cut-2']);
    console.log('Studio HTTP passed: staff resource link, empty folder, approved script, render, MP4 and revision. Drive and rendering simulated.');
} finally {
    globalThis.fetch=nativeFetch;
    server.close();
    await rm(root,{recursive:true,force:true});
}
