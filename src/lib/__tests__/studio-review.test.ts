import { describe, expect, it, vi, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { studioTurn, pendingStudioFields, detailPrompt, type StudioReview } from '../studio-review';
import { customerScript, studioClient } from '../studio-client';
import { processStudioRow } from '../studio-worker';
import { assertChatbotDeliveryAllowed } from '../chatbot-delivery';
import { sendMessage } from '../facebook';

vi.mock('../facebook', () => ({ sendMessage: vi.fn() }));
vi.mock('../chatbot-delivery', () => ({ assertChatbotDeliveryAllowed: vi.fn(), ChatbotDeliveryStoppedError: class extends Error {} }));
vi.mock('../outbound-message-events', () => ({ recordOutboundMessageEvent: vi.fn() }));
const review: StudioReview = { id: randomUUID(), epoch: 0, policy: 1, version: 1, request: randomUUID(),
    phase: 'review', script: 'Here is the script.', messageId: 'outbound',
    anchor: '2026-01-01T00:00:00Z', deliveredAt: '2026-01-01T00:01:00Z' };
const at = '2026-01-01T00:02:00Z';
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe('client script approval', () => {
    it('collects missing Studio fields before generation without treating a personal phone as public',()=>{
        const missing=pendingStudioFields({'Business Name':'Store','Product or Service':'Bread','Contact Number':'private'});
        expect(missing).toEqual(['Audience','Offer and terms','Exact CTA','Public contact']);
        expect(detailPrompt(missing)).not.toContain('private');
        const input={...review,phase:'input' as const,missing,script:undefined};
        expect(studioTurn(input,'APPROVE V1','x',at).review.phase).toBe('input');
        const partial=studioTurn(input,'Audience: Parents\nOffer and terms: No promotion\nContact Number: private','x',at);
        expect(partial.review.missing).toEqual(['Exact CTA','Public contact']);
        expect(partial.answers).toEqual({Audience:'Parents','Offer and terms':'No promotion'});
        const complete=studioTurn(partial.review,'Exact CTA: Message now\nPublic contact: Page inbox only','y','2026-01-01T00:03:00Z');
        expect(complete.review.phase).toBe('queued');
        expect(complete.answers?.['Public contact']).toBe('Page inbox only');
    });
    it.each(['yes', 'ok po', 'approved?', 'not approved', 'approved but change the intro', 'APPROVE V2', 'approved! payment sent'])(
        'does not hand off on %s', text => expect(studioTurn(review, text, 'in', at).review.phase).not.toBe('approved'));
    it('binds explicit approval to a delivered draft and rejects stale or mixed input', () => {
        const next = studioTurn(review, 'Approved pero palitan ang intro', 'in', at).review;
        expect(next).toMatchObject({ phase: 'queued', id: review.id, version: 2 });
        expect(studioTurn(next, 'APPROVE V2', 'reply', at).review.phase).toBe('queued');
        const v2 = { ...review, version: 2 };
        for (const text of ['approved', 'approve v1']) expect(studioTurn(v2, text, 'in', at).review.phase).toBe('review');
        expect(studioTurn(v2, 'approve v2', 'in', at, true).review.phase).toBe('review');
        expect(studioTurn(v2, 'approve v2', 'in', review.anchor).review.phase).toBe('review');
        expect(studioTurn(v2, 'approve v2', 'in', at).review).toMatchObject({ phase: 'approved', approvalId: 'in', script: review.script });
    });
    it('keeps reports, incomplete results, multiple drafts and oversized scripts out of Messenger', () => {
        const parse = (answer: string) => customerScript({ status: 'done', result: { answer, script: 'draft.txt' } });
        expect(parse('notes <script>hello</script>')).toBe('hello');
        for (const answer of ['notes', '<script>two</script><script>one</script>', '<script>hello</script>internal',
            '<script>' + 'a'.repeat(1601) + '</script>']) expect(parse(answer)).toBeNull();
        expect(customerScript({ status: 'needs_input', result: { answer: 'private report' } })).toBeNull();
    });
    it('uses the prior job for revisions and keeps project tokens and private intake out of customer copy', async () => {
        const root = await mkdtemp(join(tmpdir(), 'studio-fake-'));
        try {
            const id = randomUUID(), session = randomUUID(), job = randomUUID();
            const mock = vi.fn(async (url: string, init: RequestInit) => {
                if (url.endsWith('/projects')) return Response.json({ id, token: 'test-token' });
                expect((init.headers as Record<string,string>)['X-Project-Token']).toBe('test-token');
                if (url.endsWith('/sessions')) return Response.json({ id: session });
                if (url.endsWith('/jobs')) return Response.json({ id: job });
                return Response.json({ status: 'done', result: { script: 'draft.txt', answer: 'internal report <script>Hi!</script>' } });
            });
            vi.stubGlobal('fetch', mock);
            const client = studioClient(root, 'test-only');
            const copy = await client.generate(review, { 'Business Name': 'Shop', 'Contact Number': 'hidden' });
            expect(copy?.text).toContain('APPROVE V1');
            expect(copy?.text).not.toMatch(/internal|test-token/);
            expect(mock.mock.calls[0][1].body).not.toContain('hidden');
            const next = studioTurn(review, 'Revise the intro', 'in', at).review;
            await client.generate(next, {});
            expect(JSON.parse(String(mock.mock.calls[4][1].body))).toMatchObject({
                action: 'revise_script', scriptId: job, sessionId: session, requestId: next.request
            });
        } finally { await rm(root, { recursive: true, force: true }); }
    });
    it('checks eligibility twice and records the Messenger receipt only after sending', async () => {
        const queued = { ...review, phase: 'queued', anchor: new Date(Date.now() - 20000).toISOString() };
        const writes: string[] = [];
        const db = { from: (table: string) => {
            const chain = { select: () => chain, eq: () => chain,
                update: (payload: {studio_review: StudioReview}) => { writes.push(payload.studio_review.phase); return chain; },
                maybeSingle: async () => ({ data: table === 'pages' ? { fb_page_id: 'fb', access_token: 'mock' } :
                    table === 'contacts' ? { psid: 'customer' } : { updated_at: at } }) };
            return chain;
        } };
        const client = { generate: async () => ({ text: 'Copy with question', script: 'Copy' }), health: vi.fn() };
        vi.mocked(sendMessage).mockImplementation(async () => {
            expect(writes).toEqual(['queued', 'sending']);
            return { message_id: 'receipt' };
        });
        await processStudioRow(db as never, client, { status: 'active', studio_review: queued, updated_at: at,
            page_id: 'page', contact_id: 'customer', collected_details: {}, has_clear_request: true } as never);
        expect(assertChatbotDeliveryAllowed).toHaveBeenCalledTimes(2);
        expect(sendMessage).toHaveBeenCalledExactlyOnceWith('fb', 'mock', 'customer', 'Copy with question', 'RESPONSE');
        expect(writes).toEqual(['queued', 'sending', 'review']);
    });
});
