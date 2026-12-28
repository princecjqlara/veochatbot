import { createHmac, timingSafeEqual } from 'node:crypto';
import { creativeDetails, type Project } from './video-project';
import { reviewPrompt, type StudioReview } from './studio-review';

function secureUrl(value: string) {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) throw Error('Expected HTTPS');
    return url;
}
export type ResourceNames = {pageName:string;contactName:string;staffName:string};
export function resourceRequest(p:Project,names:ResourceNames) {
    if (!p.order_id || !p.staff_id) throw Error('Missing order or staff assignment');
    return {projectId:p.id,orderId:p.order_id,pageId:p.page_id,contactId:p.contact_id,staffId:p.staff_id,
        ...names,script:p.script,scriptVersion:p.script_version,details:creativeDetails(p.details)};
}

async function post(path: string, requestId: string, data: object) {
    const key = process.env.VEO_VIDEO_API_KEY;
    const base = secureUrl(process.env.VEO_VIDEO_API_URL || '');
    if (!key || base.search || base.hash) throw Error('Configure production API');
    const response = await fetch(base.href.replace(/\/$/,'') + path, {
        method:'POST', headers:{Authorization:'Bearer ' + key,'Idempotency-Key':requestId,'Content-Type':'application/json'},
        signal:AbortSignal.timeout(30000),redirect:'error',cache:'no-store',body:JSON.stringify({requestId,...data})
    });
    if (!response.ok) throw Error('Production API HTTP ' + response.status);
    return response;
}

export const remoteStudio = {
    async generate(review: StudioReview, details: Record<string,string>) {
        const response = await post('/scripts',review.request,{projectId:review.id,version:review.version,
            details:creativeDetails(details),feedback:review.feedback,previousScript:review.previousScript});
        if (response.status === 202) return null;
        const result = await response.json();
        const script = typeof result.script === 'string' ? result.script.trim() : '';
        if (!script || script.length > 1600 || /<\/?script>/i.test(script)) {
            return {text:'Hindi natuloy ang paggawa ng script. I-reply ang RETRY para subukan ulit.',script:null};
        }
        return {script,text:'Script V' + review.version + '\n\n' + script + '\n\n' + reviewPrompt(review.version)};
    }
};

export async function requestResources(p:Project,names:ResourceNames) {
    const response=await post('/resources',(p.request_id || p.id)+':resources',resourceRequest(p,names));
    return response.status===202 ? null : await response.json() as {resourceUrl?:string};
}

export async function submitVideo(p: Project) {
    const callback = secureUrl(process.env.VEO_VIDEO_CALLBACK_URL || '');
    if (!p.order_id || !p.request_id || !p.state.resourceUrl || !p.state.readyBy || !p.state.version) throw Error('Missing production inputs');
    await post('/videos',p.request_id,{projectId:p.id,orderId:p.order_id,version:p.state.version,
        details:creativeDetails(p.details),script:p.script,
        notes:p.state.notes,feedback:p.state.feedback,previousRequestId:p.state.previousRequest,
        callbackUrl:callback.href});

}

export function validCallback(headers: Headers, raw: string) {
    const secret = process.env.VEO_VIDEO_CALLBACK_SECRET;
    const timestamp = headers.get('x-veo-timestamp') || '';
    const signature = headers.get('x-veo-signature') || '';
    if (!secret || secret.length < 32 || !/^\d{10}$/.test(timestamp) ||
        Math.abs(Date.now()/1000 - Number(timestamp)) > 300 || !/^[\da-f]{64}$/i.test(signature)) return false;
    const expected = createHmac('sha256',secret).update(timestamp + '.' + raw).digest();
    return timingSafeEqual(expected,Buffer.from(signature,'hex'));
}
