import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import pg from 'pg';
const { parse } = createRequire(new URL('../../package.json', import.meta.url))('dotenv');
const local = parse(await readFile(new URL('../.env.local', import.meta.url), 'utf8'));
const { projectId: project, orgId: team } = JSON.parse(await readFile(new URL('../.vercel/project.json', import.meta.url), 'utf8'));
const auth = JSON.parse(await readFile(path.join(process.env.APPDATA, 'com.vercel.cli/Data/auth.json'), 'utf8'));
const envResponse = await fetch(`https://api.vercel.com/v10/projects/${project}/env?decrypt=true&teamId=${team}`, { headers: { Authorization: `Bearer ${auth.token}` } });
const envBody = await envResponse.json();
if (!envResponse.ok) throw new Error(envBody.error?.message || 'Production environment unavailable');
if (process.argv.includes('--inspect-env-keys')) {
    console.log(JSON.stringify({ variables: (envBody.envs || []).map(({ key, target, type }) => ({ key, target, type })), pagination: envBody.pagination }));
    process.exit(0);
}
const variables = (envBody.envs || []).filter(item => item.target?.includes('production'));
const env = {};
for (const item of variables.filter(item => item.key === 'FACEBOOK_CLIENT_ID')) {
    const response = await fetch(`https://api.vercel.com/v1/projects/${project}/env/${item.id}?teamId=${team}`, { headers: { Authorization: `Bearer ${auth.token}` } });
    const body = await response.json();
    if (!response.ok) throw new Error(body.error?.message || 'Selected routing variable unavailable');
    env[item.key] = body.value;
}
const primary = env.FACEBOOK_CLIENT_ID;
if (primary !== '1303511521581652') throw new Error('Only the VEO Facebook app is permitted; Tokko is outside this audit');
const callbacks = [];
for (const [id,secret,expectedPath] of [[primary,process.env.FACEBOOK_CLIENT_SECRET || local.FACEBOOK_CLIENT_SECRET,'/api/facebook/webhook']]) {
    const response = await fetch(`https://graph.facebook.com/v24.0/${id}/subscriptions`,{headers:{Authorization:`Bearer ${id}|${secret}`},signal:AbortSignal.timeout(10000)});
    const body = await response.json();
    if(!response.ok || body.error) throw new Error(body.error?.message || 'App callback read failed');
    const subscription = body.data?.find(item=>item.object==='page');
    if(!subscription?.active || subscription.callback_url!==`https://veoworkspace2.vercel.app${expectedPath}`) throw new Error(`App ${id} has an unexpected Page callback`);
    callbacks.push({app:id,active:subscription.active,url:subscription.callback_url});
}
const db = new pg.Client({ connectionString: process.env.DATABASE_POOLER_URL_5432 || process.env.DATABASE_URL || local.DATABASE_POOLER_URL_5432 || local.DATABASE_URL, ssl: { rejectUnauthorized: false }, connectionTimeoutMillis: 10000, statement_timeout: 8000, query_timeout: 10000, options: '-c default_transaction_read_only=on' });
await db.connect();
try {
    const pages = (await db.query('SELECT p.id,p.name,p.fb_page_id,p.access_token,c.enabled FROM pages p JOIN chatbot_configs c ON c.page_id=p.id ORDER BY p.name')).rows;
    const rows = [];
    for (let offset = 0; offset < pages.length; offset += 3) {
        rows.push(...await Promise.all(pages.slice(offset,offset+3).map(async page => {
            try {
                const response = await fetch(`https://graph.facebook.com/v24.0/${page.fb_page_id}/subscribed_apps`, {
                    headers: { Authorization: `Bearer ${page.access_token}` }, signal: AbortSignal.timeout(10000) });
                const body = await response.json();
                if (!response.ok || body.error) throw new Error(body.error?.message || 'Subscription read failed');
                let apps = (body.data || []).map(app => ({ id: app.id, fields: app.subscribed_fields || [] }));
                if (process.argv.includes('--repair-fields') && apps.length === 1 && apps[0].id === primary) {
                    const required = ['messages','messaging_postbacks','message_echoes'];
                    const previous = apps[0];
                    if (required.some(field => !previous.fields.includes(field))) {
                        const checked = await fetch('https://graph.facebook.com/v24.0/debug_token?' + new URLSearchParams({ input_token: page.access_token }), {
                            headers: { Authorization: `Bearer ${primary}|${process.env.FACEBOOK_CLIENT_SECRET || local.FACEBOOK_CLIENT_SECRET}` },
                            redirect: 'error', signal: AbortSignal.timeout(10000)
                        });
                        const tokenInfo = await checked.json();
                        if (!checked.ok || tokenInfo.error || tokenInfo.data?.is_valid !== true || String(tokenInfo.data.app_id) !== primary) {
                            throw new Error('Page field repair requires a verified token issued by the VEO app');
                        }
                        await writeFile(new URL(`../../data/chatbot-subscription-backup-${page.id}-${Date.now()}.json`,import.meta.url),
                            JSON.stringify({ pageId:page.id,fbPageId:page.fb_page_id,apps },null,2),{flag:'wx'});
                        const fields = [...new Set([...previous.fields,...required])];
                        const saved = await fetch(`https://graph.facebook.com/v24.0/${page.fb_page_id}/subscribed_apps`, { method:'POST',
                            headers:{Authorization:`Bearer ${page.access_token}`},body:new URLSearchParams({subscribed_fields:fields.join(',')}),signal:AbortSignal.timeout(10000) });
                        const result = await saved.json();
                        if (!saved.ok || result.success !== true) throw new Error(result.error?.message || 'Subscription repair failed');
                        const verify = await fetch(`https://graph.facebook.com/v24.0/${page.fb_page_id}/subscribed_apps`,{headers:{Authorization:`Bearer ${page.access_token}`},signal:AbortSignal.timeout(10000)});
                        const readback = await verify.json();
                        apps = (readback.data || []).map(app => ({id:app.id,fields:app.subscribed_fields || []}));
                        if (!apps.some(app=>app.id===previous.id && fields.every(field=>app.fields.includes(field)))) throw new Error('Subscription repair did not persist');
                    }
                }
                return { pageId: page.id, name: page.name.trim(), fbPageId: page.fb_page_id, enabled: page.enabled,
                    primarySubscribed: apps.some(app => app.id === primary), apps };
            } catch (error) { return { pageId: page.id, name: page.name.trim(), enabled: page.enabled, error: error.message }; }
        })));
    }
    const report = { at: new Date().toISOString(), scope: 'veo-only', primaryApp: primary, callbacks, pages: rows, customerEventsSent: 0 };
    await writeFile(new URL('../../data/all-chatbot-webhook-audit.json', import.meta.url), JSON.stringify(report,null,2));
    console.log(JSON.stringify(report));
} finally { await db.end(); }
