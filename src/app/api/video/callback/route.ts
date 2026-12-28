import { outputLink } from '@/lib/video-links';
import { validCallback } from '@/lib/video-api';
import { getSupabaseAdmin } from '@/lib/supabase';
import { uuid } from '@/lib/veo-workspace';
import { productionPages, updateProject, type Project } from '@/lib/video-project';

export async function POST(request: Request) {
    const respond = (status: number) => Response.json({ok:status===200},{status});
    if (Number(request.headers.get('content-length'))>8192) return respond(413);
    const raw = await request.text();
    if (raw.length>8192 || !validCallback(request.headers,raw)) return respond(401);
    let body;
    try { body=JSON.parse(raw); } catch { return respond(400); }
    if (!uuid(body?.requestId) || !uuid(body.projectId) || !Number.isSafeInteger(body.version) ||
        !['failed','needs_resources','done'].includes(body.status)) return respond(400);
    const db = getSupabaseAdmin();
    for (let i=0;i<3;i++) {
        const row = await db.from('veo_video_projects').select('*').eq('id',body.projectId).eq('request_id',body.requestId).maybeSingle();
        if (row.error) return respond(503);
        const p = row.data as Project | null;
        if (!p || p.state.hosted || p.state.studio || !p.state.readyBy || !productionPages().includes(p.page_id) || p.state.version!==body.version) return respond(409);
        const output = outputLink(body.outputUrl,p.state.resourceUrl);
        if (body.status==='done' && !output) return respond(400);
        if (body.status==='needs_resources' && p.state.version!==1) return respond(409);
        if (!['submit','rendering'].includes(p.phase)) return respond(200);
        // Fast callbacks may beat the POST response. Only the current attempt can win.
        if (await updateProject(db,p,body.status==='needs_resources'
            ? {phase:'uploads',issue:'Studio needs the staff uploads. Check the resource folder and confirm again.'}
            : body.status==='failed'
            ? {phase:'failed',issue:'The video provider reported a failed render.'}
            : {phase:'deliver',state:{...p.state,output:output!}})) return respond(200);
    }
    return respond(503);
}
