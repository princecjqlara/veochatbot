import { isCollectedChatbotDetailValue } from './chatbot-control';
import { randomUUID } from 'node:crypto';
import type { ChatbotContactState } from './chatbot-control';
import { getChatbotDetailProgress } from './chatbot-form-progress';

export type StudioReview = {
    id: string;
    hosted?:boolean;
    binding?:import('./hosted-studio').Binding;
    epoch: number;
    policy: number;
    missing?: string[];
    phase: 'input' | 'queued' | 'sending' | 'review' | 'approved' | 'failed';
    version: number;
    request: string;
    anchor: string;
    feedback?: string;
    previousScript?: string;
    script?: string;
    deliveredAt?: string;
    messageId?: string;
    approvalId?: string;
    approvedAt?: string;
};

export type StudioTurn = { review: StudioReview; reply: string; answers?: Record<string,string> };

const studioFields = ['Business Name','Product or Service','Audience','Offer and terms','Exact CTA','Public contact'];
export function pendingStudioFields(details: Record<string,string>) {
    return studioFields.filter(key=>!isCollectedChatbotDetailValue(details[key] ||
        (key==='Product or Service' ? details['Product or service'] : undefined)));
}

export function detailPrompt(missing:string[]) {
    return ['Para sa script, pakisagutan ang kulang. Kopyahin ang labels at ilagay ang sagot sa bawat linya.',
        ...missing.map(key=>key+':'),
        missing.includes('Offer and terms') ? 'Kung walang promo, ilagay ang “No promotion”.' : '',
        missing.includes('Exact CTA') ? 'Sa Exact CTA, ilagay ang gusto mong gawin ng manonood, gaya ng “Message now”.' : '',
        missing.includes('Public contact') ? 'Sa Public contact, ilagay lang ang puwedeng ipakita sa ad o “Page inbox only”.' : ''
    ].filter(Boolean).join('\n');
}
export function studioPages() {
    return [process.env.VEO_STUDIO_PAGE_IDS,process.env.VEO_PRODUCTION_PAGE_IDS].join(',').split(',').map(s => s.trim()).filter(Boolean);
}
export function currentReview(state?: ChatbotContactState | null) {
    const review = state?.studio_review;
    return review && review.epoch === (state?.automation_epoch || 0) ? review : undefined;
}

export function beginStudioReview(pageId: string, config: {
    commercial_video_intake_enabled?: boolean; sales_assistant_settings?: unknown; policy_revision?: number;
}, details: Record<string, string>, requested: boolean, epoch: number, anchor: string): StudioTurn | undefined {
    if (!config.commercial_video_intake_enabled || !studioPages().includes(pageId) || !requested ||
        !details['Business Name']?.trim() || !getChatbotDetailProgress(config, details).complete) return;
    return {
        review: { id: randomUUID(), ...(process.env.VEO_VIDEO_PROVIDER==='hosted_studio' && process.env.VEO_PRODUCTION_PAGE_IDS?.split(',').map(x=>x.trim()).includes(pageId)?{hosted:true}:{}), epoch, policy: config.policy_revision || 1, phase: 'queued',
            version: 1, request: randomUUID(), anchor },
        reply: 'Salamat po! Ginagawa na namin ang draft ng script. Ipapadala namin dito para ma-check mo at maipabago kung kailangan.'
    };
}

export function reviewPrompt(version: number) {
    return 'Pakicheck po ang script. May gusto ka bang baguhin? I-reply ang “REVISE” kasama ang changes, o “APPROVE V' +
        version + '” kung okay na. Script lang ang inaaprubahan mo. Wala pang order o bayad.';
}

export function studioTurn(review: StudioReview, text: string, inboundId: string, at: string, hasAttachment = false): StudioTurn {
    const input = text.trim().replace(/\s+/g, ' ');
    const time = Date.parse(at);
    const validTime = Number.isFinite(time) && time > Date.parse(review.anchor);
    const waiting = { review, reply: '' };
    if (!validTime || review.phase === 'approved' || review.phase === 'sending') return waiting;
    if (review.phase === 'input') {
        if (!review.deliveredAt || !review.messageId || !(time > Date.parse(review.deliveredAt))) return waiting;
        const missing = studioFields.filter(key=>review.missing?.includes(key));
        const answers:Record<string,string> = {};
        if (!hasAttachment) for (const line of text.split(/\r?\n/)) {
            const match = /^\s*(?:\d+[.)]\s*)?([^:=]+?)\s*[:=]\s*(.+?)\s*$/.exec(line);
            const key = missing.find(k=>k.toLowerCase()===match?.[1].toLowerCase());
            if (key && match && match[2].length<=500 && isCollectedChatbotDetailValue(match[2])) answers[key]=match[2];
        }
        const remaining=missing.filter(key=>!answers[key]);
        if (remaining.length) return {review:{...review,anchor:at,missing:remaining},answers,reply:detailPrompt(remaining)};
        return {review:{...review,phase:'queued',anchor:at,request:randomUUID(),missing:undefined},answers,
            reply:'Salamat! Kumpleto na ang brief. Ginagawa na namin ang script mo.'};
    }
    if (review.phase === 'failed') {
        return /^(retry|try again|ulit)( po)?[.!]?$/i.test(input)
            ? { review: { ...review, phase: 'queued', anchor: at, request: randomUUID() }, reply: 'Susubukan naming muli ang script mo.' }
            : { review, reply: 'Hindi natuloy ang paggawa ng script. I-reply ang RETRY para subukan ulit.' };
    }
    const edits = /^(?:revise|revision|edit|change|please change|palitan|paki(?:palit|bago|dagdag)|dagdagan|gawing|gawin|tanggalin|paikliin|make it|remove|add)\b/i;
    const revision = edits.test(input) || /\b(?:but|pero|kaso)\b.+/i.test(input);
    if (review.phase === 'queued') {
        // A new inbound message renews the delivery window, never approval.
        const feedback = revision ? [review.feedback, input].filter(Boolean).join('\n').slice(-2000) : review.feedback;
        return { review: { ...review, anchor: at, ...(revision ? { feedback, request: randomUUID() } : {}) },
            reply: 'Ginagawa pa ang script mo. Ipapadala namin dito para ma-review mo.' };
    }
    if (!review.script || !review.messageId || !(time > Date.parse(review.deliveredAt || ''))) return waiting;
    const approval = /^(?:i approve(?: the script)?|approve(?:d)?(?: na)?(?: po)?(?: ang script)?|aprubado(?: na)?(?: po)?)(?: v(\d+))?[.!]*$/i.exec(input);
    if (!hasAttachment && approval && (!review.hosted || !!approval[1]) && (approval[1] ? approval[1] === String(review.version) : review.version === 1)) {
        return { review: { ...review, phase: 'approved', approvalId: inboundId, approvedAt: at },
            reply: 'Salamat po sa pag-approve ng script! Ang team na namin ang kakausap sa iyo tungkol sa package at order. Wala pang order na ginawa.' };
    }
    if (revision && input.split(' ').length > 1 && !/^revise( po)?[.!]?$/i.test(input)) {
        return { review: { id: review.id, ...(review.hosted?{hosted:true,binding:review.binding}:{}), epoch: review.epoch, policy: review.policy, phase: 'queued',
            version: review.version + 1, request: randomUUID(), anchor: at, feedback: input.slice(0, 2000), previousScript: review.script },
            reply: 'Salamat sa feedback! Ipapadala namin dito ang revised script para ma-check mo ulit.' };
    }
    return { review, reply: reviewPrompt(review.version) };
}
