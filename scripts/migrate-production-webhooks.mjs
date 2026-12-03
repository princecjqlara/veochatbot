import fs from 'node:fs/promises';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { createHmac, randomUUID } from 'node:crypto';
import { repo, PUBLIC_ORIGIN, LEGACY_ORIGIN, readJson, writeJson } from './local-cron/shared.mjs';
import { verifyDomain } from './local-cron/vercel.mjs';

const args = process.argv.slice(2);
if (args.some(arg => arg !== '--apply')) throw Error('Use --apply to move the verified webhook callbacks');
const apply = args.includes('--apply');
const env = parseEnv((await fs.readFile(path.join(repo, '.env.local'), 'utf8')).replace(/^\uFEFF/, ''));
const project = await readJson(path.join(repo, '.vercel/project.json'));
if (!await verifyDomain(project, PUBLIC_ORIGIN)) throw Error('The linked project does not own the production domain');
const apps = [
    { id: env.FACEBOOK_CLIENT_ID, secret: env.FACEBOOK_CLIENT_SECRET, route: '/api/facebook/webhook' },
    { id: '1350694239880908', secret: env.FACEBOOK_PARTNER_APP_SECRET, route: '/api/facebook/partner-webhook' }
];
if (!env.FACEBOOK_WEBHOOK_VERIFY_TOKEN || !env.FACEBOOK_APP_SECRET || apps.some(app => !app.id || !app.secret)) {
    throw Error('Existing Facebook application and verification credentials are required');
}
async function graph(app, body) {
    const response = await fetch(`https://graph.facebook.com/v24.0/${app.id}/subscriptions`, {
        method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${app.id}|${app.secret}` },
        body, redirect: 'error', signal: AbortSignal.timeout(20000)
    });
    const result = await response.json();
    if (!response.ok || result.error) throw Error(`Meta subscription request failed: HTTP ${response.status}, code ${result.error?.code || 'unknown'}`);
    return result;
}
function fields(subscription) {
    return (subscription.fields || []).map(field => typeof field === 'string' ? field : `${field.name}:${field.version}`).sort();
}
async function probe(app) {
    const challenge = 'veo-domain-' + randomUUID(), url = new URL(app.route, PUBLIC_ORIGIN);
    url.search = new URLSearchParams({ 'hub.mode': 'subscribe', 'hub.verify_token': env.FACEBOOK_WEBHOOK_VERIFY_TOKEN, 'hub.challenge': challenge });
    const handshake = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(20000) });
    if (!handshake.ok || await handshake.text() !== challenge) throw Error(`Webhook handshake failed for ${app.route}: HTTP ${handshake.status}`);
    // Empty arrays exercise authentication and routing without creating an event.
    const pageId = (env.FACEBOOK_PARTNER_CHATBOT_PAGE_IDS || '').split(',').map(id => id.trim()).find(Boolean);
    if (app.route.includes('partner') && !pageId) throw Error('Existing partner Page allowlist is required');
    const payload = JSON.stringify({ object: 'page', entry: app.route.includes('partner') ? [{ id: pageId, messaging: [] }] : [] });
    const response = await fetch(new URL(app.route, PUBLIC_ORIGIN), {
        method: 'POST', body: payload, headers: {
            'content-type': 'application/json',
            'x-hub-signature-256': 'sha256=' + createHmac('sha256', app.secret).update(payload).digest('hex')
        }, redirect: 'error', signal: AbortSignal.timeout(20000)
    });
    const result = await response.json();
    if (!response.ok || (app.route.includes('partner') ? result.chatbot_entries !== 1 || result.legacy_entries !== 0 : result.received !== true)) {
        throw Error(`Signed empty webhook check failed for ${app.route}: HTTP ${response.status}`);
    }
    const invalid = await fetch(new URL(app.route, PUBLIC_ORIGIN), {
        method: 'POST', body: payload, headers: { 'content-type': 'application/json', 'x-hub-signature-256': 'sha256=' + '0'.repeat(64) },
        redirect: 'error', signal: AbortSignal.timeout(20000)
    });
    await invalid.body?.cancel();
    if (invalid.status !== 401) throw Error(`Webhook signature rejection failed for ${app.route}`);
    return { path: app.route, handshake: 200, signedEmptyDelivery: response.status, invalidSignature: invalid.status };
}
const before = [];
for (const app of apps) before.push({ appId: app.id, subscriptions: (await graph(app)).data || [] });
const plan = before.flatMap((saved, index) => saved.subscriptions.flatMap(subscription => {
    const url = new URL(subscription.callback_url);
    if (url.origin !== LEGACY_ORIGIN && url.origin !== PUBLIC_ORIGIN) return [];
    if (url.pathname !== apps[index].route || url.search || url.hash) throw Error('Unexpected existing VEO callback path');
    return [{ appId: saved.appId, object: subscription.object, from: subscription.callback_url, to: PUBLIC_ORIGIN + url.pathname, fields: fields(subscription) }];
}));
for (const app of apps) if (!plan.some(row => row.appId === app.id && row.object === 'page')) throw Error('An existing Page subscription is required for both apps');
const report = { at: new Date().toISOString(), applied: apply, origin: PUBLIC_ORIGIN, plan, probes: [], customerEventsSent: 0, customerMessagesSent: 0 };
if (apply) {
    for (const app of apps) report.probes.push(await probe(app));
    const backup = path.join(repo, '.vercel/production-domain-webhooks-before.json');
    try { await fs.writeFile(backup, JSON.stringify(before, null, 2), { flag: 'wx' }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    for (const change of plan.filter(change => change.from !== change.to)) {
        const app = apps.find(app => app.id === change.appId);
        // Updating only these values preserves subscribed fields and their versions.
        const result = await graph(app, new URLSearchParams({ object: change.object, callback_url: change.to, verify_token: env.FACEBOOK_WEBHOOK_VERIFY_TOKEN }));
        if (result.success !== true) throw Error('Meta did not confirm the callback update');
    }
    for (const app of apps) {
        const current = (await graph(app)).data || [];
        const original = before.find(saved => saved.appId === app.id).subscriptions;
        if (current.length !== original.length) throw Error('The subscription object count changed');
        for (const previous of original) {
            const saved = current.find(saved => saved.object === previous.object);
            const change = plan.find(row => row.appId === app.id && row.object === previous.object);
            if (!saved || saved.callback_url !== (change?.to || previous.callback_url) || saved.active !== previous.active
                || JSON.stringify(fields(saved)) !== JSON.stringify(fields(previous))) throw Error(`Subscription read-back differed for ${app.id}/${previous.object}`);
        }
    }
    report.readBackVerified = true;
}
await writeJson(path.join(repo, '.vercel/production-domain-webhooks-report.json'), report);
console.log(JSON.stringify({ ...report, plan: plan.map(({ fields, ...row }) => ({ ...row, fieldCount: fields.length })) }, null, 2));
