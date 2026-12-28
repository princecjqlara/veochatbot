import {NextRequest,NextResponse} from 'next/server';
import {getSessionFromRequest} from '@/lib/get-session';
import {getSupabaseAdmin} from '@/lib/supabase';
import {workspaceScope} from '@/lib/veo-workspace';
import {productionPages} from '@/lib/video-project';
import {checkStudio,openStudio,readStudio,sealStudio,studioDefault,StudioConfigError,studioKey,studioUrl} from '@/lib/studio-settings';

export const dynamic='force-dynamic';
const reply=(data:unknown,status=200)=>NextResponse.json(data,{status,headers:{'Cache-Control':'no-store'}});
async function handle(req:NextRequest,write:boolean){
    try{
        if(write&&req.headers.get('origin')!==req.nextUrl.origin)return reply({error:'Same-origin request required.'},403);
        const session=await getSessionFromRequest(req),actor=session?.user?.id;
        const scope=actor&&await workspaceScope(actor,req);
        if(!actor||!scope||scope.role!=='owner'||!scope.launch_at||scope.user_id!==actor)return reply({error:'Owner access required.'},403);
        const db=getSupabaseAdmin(),tenant=scope.tenant_id,row=await readStudio(db,tenant);
        const pages=productionPages().filter(id=>scope.page_ids.includes(id)).length;
        const stages=process.env.VEO_VIDEO_STAGES?.split(',').map(x=>x.trim()).filter(Boolean)||[];
        const summary={url:row?.url||studioDefault,configured:!!row,revision:row?.revision||0,updatedAt:row?.updated_at||null,
            workerConfigured:process.env.VEO_VIDEO_PROVIDER==='hosted_studio'&&pages>0&&stages.includes('scripts'),pages,stages};
        if(!write)return reply(summary);
        if(req.headers.get('content-type')?.split(';')[0]!=='application/json'||Number(req.headers.get('content-length'))>5000)
            return reply({error:'Use a JSON connection request.'},400);
        const raw=await req.text();
        if(raw.length>5000)return reply({error:'Connection request too large.'},413);
        const body=JSON.parse(raw);
        if(!body||!['test','save'].includes(body.action))return reply({error:'Select test or save.'},400);
        if(body.revision!==summary.revision)return reply({error:'Settings changed. Reload and try again.'},409);
        const url=studioUrl(body.url);
        const settings=body.action==='test'&&!body.key&&row&&url===row.url?openStudio(row):{url,key:studioKey(body.key)};
        const health=await checkStudio(settings);
        if(body.action==='test')return reply({...summary,health});
        if(!health.online||!health.scriptReady)return reply({error:'Studio is offline or script generation is unavailable. Existing settings kept.'},409);
        if(url!==summary.url){
            const active=await db.from('veo_video_projects').select('id').eq('tenant_id',tenant)
                .not('phase','in','(closed,stopped)').limit(1);
            if(active.error||!active.data)throw Error('Cannot verify current projects');
            if(active.data.length)return reply({error:'Finish or stop active production projects before changing the Studio URL.'},409);
        }
        const saved=await db.rpc('veo_store_studio_connection',{p_actor:actor,p_tenant:tenant,p_revision:summary.revision,
            p_url:url,p_sealed:sealStudio(tenant,summary.revision+1,settings)});
        if(saved.error?.code==='40001')return reply({error:'Settings changed. Reload first.'},409);
        if(saved.error?.code==='42501')return reply({error:'Owner access required.'},403);
        if(saved.error||saved.data!==summary.revision+1)throw Error('Unable to save');
        return reply({...summary,url,configured:true,updatedAt:new Date().toISOString(),revision:saved.data,health});
    }catch(e){
        if(e instanceof StudioConfigError)return reply({error:e.message},400);
        if(e instanceof SyntaxError)return reply({error:'Invalid JSON response or request.'},400);
        return reply({error:'Studio settings unavailable. Retry the connection check.'},503);
    }
}
export function GET(req:NextRequest){return handle(req,false);}
export function POST(req:NextRequest){return handle(req,true);}
