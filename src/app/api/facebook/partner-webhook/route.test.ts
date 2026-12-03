import { createHmac } from 'crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({ processWebhook: vi.fn(), verifyWebhook: vi.fn() }));
vi.mock('../webhook/route', () => ({ POST: mocks.processWebhook, GET: mocks.verifyWebhook }));
import { GET, POST } from './route';

function request(payload: unknown, secret = 'partner-secret') {
    const body = JSON.stringify(payload);
    return new NextRequest('https://bot.example/api/facebook/partner-webhook', {
        method: 'POST', body,
        headers: { 'X-Hub-Signature-256': 'sha256=' + createHmac('sha256', secret).update(body).digest('hex') }
    });
}

describe('Partner Page webhook routing', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.stubEnv('VEO_WORKSPACE_ENABLED', 'false');
        vi.stubEnv('FACEBOOK_PARTNER_APP_SECRET', 'partner-secret');
        vi.stubEnv('FACEBOOK_APP_SECRET', 'primary-secret');
        vi.stubEnv('FACEBOOK_PARTNER_LEGACY_WEBHOOK_URL', 'https://legacy.example/api/facebook/webhook');
        vi.stubEnv('FACEBOOK_PARTNER_CHATBOT_PAGE_IDS', 'bot-page, another-bot-page');
        mocks.processWebhook.mockResolvedValue(new Response(JSON.stringify({ success: true })));
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ success: true }))));
    });
    afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

    it('delegates the Meta verification handshake to the configured verifier', async () => {
        const input = new NextRequest('https://bot.example/api/facebook/partner-webhook?hub.challenge=test');
        mocks.verifyWebhook.mockResolvedValue(new Response('test'));
        expect(await (await GET(input)).text()).toBe('test');
        expect(mocks.verifyWebhook).toHaveBeenCalledWith(input);
    });
    it('rejects a signature from another app without processing or forwarding', async () => {
        expect((await POST(request({ object: 'page', entry: [{ id: 'bot-page' }] }, 'wrong-secret'))).status).toBe(401);
        expect(mocks.processWebhook).not.toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
    });
    it('splits mixed batches and preserves every entry and event for the correct handler', async () => {
        const bot = { id: 'bot-page', messaging: [{ message: { mid: 'customer-1', text: 'price?' } }], standby: [{ message: { is_echo: true } }] };
        const legacy = { id: 'other-page', messaging: [{ message: { mid: 'customer-2', text: 'hi' } }], changes: [{ field: 'feed' }] };
        const response = await POST(request({ object: 'page', entry: [bot, legacy] }));
        expect(response.status).toBe(200);
        const localRequest = mocks.processWebhook.mock.calls[0][0] as NextRequest;
        const localBody = await localRequest.text();
        expect(JSON.parse(localBody)).toEqual({ object: 'page', entry: [bot] });
        expect(localRequest.headers.get('x-hub-signature-256')).toBe('sha256=' + createHmac('sha256', 'primary-secret').update(localBody).digest('hex'));
        const [url, options] = vi.mocked(fetch).mock.calls[0];
        expect(String(url)).toBe('https://legacy.example/api/facebook/webhook');
        expect(JSON.parse(options!.body as string)).toEqual({ object: 'page', entry: [legacy] });
        expect((options!.headers as Record<string, string>)['X-Hub-Signature-256']).toBe('sha256=' + createHmac('sha256', 'partner-secret').update(options!.body as string).digest('hex'));
    });
    it('processes bot Pages once and does not also forward them to the old bot', async () => {
        expect((await POST(request({ object: 'page', entry: [{ id: 'bot-page' }] }))).status).toBe(200);
        expect(mocks.processWebhook).toHaveBeenCalledTimes(1);
        expect(fetch).not.toHaveBeenCalled();
    });
    it('normalizes seconds for both handlers and standby events while preserving routing and valid signatures', async () => {
        const ms = Date.parse('2026-11-02T03:44:48Z');
        const response = await POST(request({ object: 'page', entry: [
            { id: 'bot-page', messaging: [{ timestamp: ms / 1000, message: { mid: 'bot-message', text: 'hello' } }] },
            { id: 'other-page', standby: [{ timestamp: String(ms / 1000), referral: { source: 'ADS', ad_id: '123' } }] }
        ] }));
        expect(response.status).toBe(200);
        const local = mocks.processWebhook.mock.calls[0][0] as NextRequest, body = await local.text();
        expect(JSON.parse(body).entry[0].messaging[0].timestamp).toBe(ms);
        expect(local.headers.get('x-hub-signature-256')).toBe('sha256=' + createHmac('sha256', 'primary-secret').update(body).digest('hex'));
        const options = vi.mocked(fetch).mock.calls[0][1]!;
        expect(JSON.parse(options.body as string).entry[0].standby[0].timestamp).toBe(ms);
        expect((options.headers as Record<string, string>)['X-Hub-Signature-256']).toBe('sha256=' + createHmac('sha256', 'partner-secret').update(options.body as string).digest('hex'));
        expect(fetch).toHaveBeenCalledTimes(1); expect(mocks.processWebhook).toHaveBeenCalledTimes(1);
    });
    it('preserves the legacy handler for unselected Pages', async () => {
        expect((await POST(request({ object: 'page', entry: [{ id: 'other-page' }] }))).status).toBe(200);
        expect(mocks.processWebhook).not.toHaveBeenCalled();
        expect(fetch).toHaveBeenCalledTimes(1);
    });
    it.each(['chatbot', 'legacy', 'network'])('asks Meta to retry on %s failure', async destination => {
        if (destination === 'chatbot') mocks.processWebhook.mockResolvedValue(new Response('{}', { status: 500 }));
        if (destination === 'legacy') vi.mocked(fetch).mockResolvedValue(new Response('{}', { status: 500 }));
        if (destination === 'network') vi.mocked(fetch).mockRejectedValue(new Error('Connection failed'));
        expect((await POST(request({ object: 'page', entry: [{ id: 'bot-page' }, { id: 'other-page' }] }))).status).toBe(503);
    });
    it('fails closed if configuration is missing', async () => {
        vi.stubEnv('FACEBOOK_PARTNER_APP_SECRET', '');
        expect((await POST(request({ object: 'page', entry: [{ id: 'other-page' }] }))).status).toBe(503);
        expect(mocks.processWebhook).not.toHaveBeenCalled();
    });
    it('rejects malformed payloads and callback loops', async () => {
        expect((await POST(request({ object: 'page', entry: [null] }))).status).toBe(400);
        vi.stubEnv('FACEBOOK_PARTNER_LEGACY_WEBHOOK_URL', 'https://bot.example/api/facebook/partner-webhook');
        expect((await POST(request({ object: 'page', entry: [{ id: 'other-page' }] }))).status).toBe(503);
    });
    it('accepts an empty signed health check without touching customer records', async () => {
        expect((await POST(request({ object: 'page', entry: [] }))).status).toBe(200);
        expect(mocks.processWebhook).not.toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
    });
    it('preserves selected-Page ingestion and unselected legacy routing in workspace mode', async () => {
        vi.stubEnv('VEO_WORKSPACE_ENABLED', 'true');
        const response = await POST(request({ object: 'page', entry: [{ id: 'bot-page' }, { id: 'other-page' }] }));
        expect(response.status).toBe(200);
        expect(mocks.processWebhook).toHaveBeenCalledOnce();
        expect(fetch).toHaveBeenCalledOnce();
        expect(JSON.parse(await mocks.processWebhook.mock.calls[0][0].text()).entry).toEqual([{ id: 'bot-page' }]);
        expect(JSON.parse(vi.mocked(fetch).mock.calls[0][1]!.body as string).entry).toEqual([{ id: 'other-page' }]);
    });
    it('does not acknowledge failed workspace persistence or accept an unsigned old-app delivery', async () => {
        vi.stubEnv('VEO_WORKSPACE_ENABLED', 'true');
        expect((await POST(request({ object: 'page', entry: [] }, 'wrong-secret'))).status).toBe(401);
        mocks.processWebhook.mockResolvedValue(new Response('{}', { status: 503 }));
        expect((await POST(request({ object: 'page', entry: [{ id: 'bot-page' }] }))).status).toBe(503);
    });
    it('accepts a selected Page without requiring an unrelated legacy backend', async () => {
        vi.stubEnv('VEO_WORKSPACE_ENABLED', 'true');
        vi.stubEnv('FACEBOOK_PARTNER_LEGACY_WEBHOOK_URL', '');
        expect((await POST(request({ object: 'page', entry: [{ id: 'bot-page' }] }))).status).toBe(200);
        expect(mocks.processWebhook).toHaveBeenCalledOnce();
        expect(fetch).not.toHaveBeenCalled();
        expect((await POST(request({ object: 'page', entry: [{ id: 'other-page' }] }))).status).toBe(503);
    });
    it('rejects a legacy destination that points back into the same primary application', async () => {
        vi.stubEnv('FACEBOOK_PARTNER_LEGACY_WEBHOOK_URL', 'https://bot.example/api/facebook/webhook');
        expect((await POST(request({ object: 'page', entry: [{ id: 'other-page' }] }))).status).toBe(503);
        expect(fetch).not.toHaveBeenCalled();
    });
});
