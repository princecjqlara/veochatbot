import { afterAll, beforeAll, beforeEach, afterEach, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { createHmac } from 'node:crypto';
import { createConversationRouter, type ConversationDatabase } from '../veo-conversation-router';
import { receiveWorkspaceEvents } from '../veo-events';
import { hostedConversationQueue } from '../veo-conversation-transport';
import { SHARD_OWNER, SHARD_PROJECT } from '../veo-shard-history.mjs';

const sql = (path: string) => readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
const migration = (name: string) => sql('supabase/migrations/' + name + '.sql');
const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const page = id(1), tenant = id(2), other = id(3), a = id(4), b = id(5);
let core: PGlite, first: PGlite, second: PGlite;
type Router = ReturnType<typeof createConversationRouter>;
let router: Router;
const connect = (one: ConversationDatabase = first, two: ConversationDatabase = second) =>
    createConversationRouter(core, new Map([[a, one], [b, two]]));
const count = async (db: PGlite, table: string) =>
    (await db.query<{ n: number }>('SELECT count(*)::int n FROM ' + table)).rows[0].n;
const events = (db: PGlite) => db.query<{ event_key: string }>(
    'SELECT event_key FROM veo_messages.events ORDER BY seq').then(r => r.rows.map(row => row.event_key));
const at = Date.parse('2026-01-01T00:00:00Z');
function msg(mid: string, peer = '777', fb = '111', echo = false) {
    return { timestamp: at, sender: { id: echo ? fb : peer }, recipient: { id: echo ? peer : fb },
        message: { mid, text: 'example', is_echo: echo } };
}
const wake = vi.fn();
async function send(entries: unknown[], using = router, secret = 'fixture') {
    const body = JSON.stringify({ object: 'page', entry: entries });
    const signature = createHmac('sha256', secret).update(body).digest('hex');
    const req = new Request('https://app.test/api/facebook/webhook', { method: 'POST', body,
        headers: { 'x-hub-signature-256': 'sha256=' + signature } });
    return (await receiveWorkspaceEvents(req, wake, using.persist)).status;
}
const incoming = (...messages: unknown[]) => [{ id: '111', messaging: messages }];
const rotate = () => core.exec(`INSERT INTO veo_routing.pool VALUES('${page}','${b}');
    UPDATE veo_routing.destinations SET accepting=false WHERE id='${a}'`);

beforeAll(async () => {
    core = await PGlite.create();
    first = await PGlite.create();
    second = await PGlite.create();
    for (const [owner, db] of [[a, first], [b, second]] as const) {
        await db.exec(sql('database/conversation-shards/owner.sql'));
        await db.query('INSERT INTO veo_messages.identity(id) VALUES($1)', [owner]);
    }
    await core.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role; CREATE SCHEMA app_private;
        CREATE TABLE veo_tenants(id uuid PRIMARY KEY,launch_at timestamptz);
        CREATE TABLE pages(id uuid PRIMARY KEY,fb_page_id text UNIQUE,veo_tenant_id uuid,veo_enabled boolean);
        CREATE TABLE veo_event_inbox(event_key text PRIMARY KEY,page_id uuid,occurred_at timestamptz,payload jsonb,
            status text DEFAULT 'queued',conversation_key text);
        CREATE TABLE contacts(id uuid DEFAULT gen_random_uuid(),page_id uuid,psid text,first_interaction_at timestamptz,
            last_interaction_at timestamptz,last_inbound_at timestamptz,UNIQUE(page_id,psid));
        CREATE TABLE app_private.veo_event_archives(archive_number integer PRIMARY KEY,page_id uuid,state text);
        CREATE TABLE app_private.veo_event_archive_keys(event_key bytea PRIMARY KEY,archive_number integer);
        INSERT INTO veo_tenants VALUES('${tenant}','2025-01-01');
        INSERT INTO pages VALUES('${page}','111','${tenant}',true),('${other}','222','${tenant}',true);`);
    const codec = migration('202612020002_veo_completed_event_archives')
        .match(/CREATE FUNCTION app_private\.veo_archive_key\(p_key text\)[\s\S]*?END \$\$;/)![0];
    await core.exec(codec);
    await core.exec(migration('202611130006_veo_automatic_contact_collection')
        .split('DO $$ DECLARE definition')[0].replace('BEGIN;', ''));
    await core.exec(migration('202611050026_veo_calendar_message_metadata')
        .split('CREATE FUNCTION veo_calendar_outbound_inserted')[0].replace('BEGIN;', ''));
    await core.exec(migration('202612030001_veo_webhook_ingest_batches'));
    await core.exec(migration('202612150018_veo_conversation_directory'));
    await core.exec(`INSERT INTO veo_routing.destinations VALUES('${a}',true),('${b}',true);
        INSERT INTO veo_routing.pages VALUES('${page}','${tenant}',true),('${other}','${tenant}',true)`);
}, 45000);
beforeEach(async () => {
    vi.stubEnv('FACEBOOK_APP_SECRET', 'fixture');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    wake.mockClear();
    router = connect();
    await core.exec(`TRUNCATE veo_routing.tickets,veo_routing.lanes,veo_event_inbox,contacts,
        veo_routing.completed,veo_calendar_messages,app_private.veo_event_archives,app_private.veo_event_archive_keys;
        UPDATE veo_routing.destinations SET accepting=true;
        TRUNCATE veo_routing.pool;
        INSERT INTO veo_routing.pool VALUES('${page}','${a}'),('${other}','${b}');
        UPDATE pages SET veo_enabled=true,veo_tenant_id='${tenant}';`);
    for (const db of [first, second]) await db.exec('TRUNCATE veo_messages.events');
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
afterAll(async () => { for (const db of [core, first, second]) await db?.close(); });

async function sharedDirectory() {
    await core.exec(`UPDATE veo_routing.pages SET route_writes=false;
        ALTER TABLE contacts ADD COLUMN pipeline_stage text;
        CREATE TABLE veo_orders(id uuid,contact_id uuid,tenant_id uuid,page_id uuid);
        CREATE TABLE veo_payments(id uuid,order_id uuid,page_id uuid);
        CREATE TABLE veo_closed_deals(id uuid,contact_id uuid,tenant_id uuid,page_id uuid);
        CREATE TABLE veo_accounts(user_id uuid,tenant_id uuid,active boolean);
        CREATE TABLE veo_order_facts(id uuid,contact_id uuid);
        INSERT INTO veo_routing.pool VALUES('${page}','${b}')`);
    for (const file of ['202612150020_veo_virtual_customers','202612150021_veo_shared_customer_routing']) {
        await core.exec(migration(file).replace(/^(BEGIN|COMMIT);$/gm,''));
    }
}

it('writes an encrypted event to exactly one database and recovers a lost HTTP receipt',async()=>{
    vi.stubEnv('VEO_SHARD_02_READS','true');
    vi.stubEnv('VEO_SHARD_02_PROJECT_REF',SHARD_PROJECT);
    vi.stubEnv('VEO_SHARD_02_SUPABASE_URL','https://'+SHARD_PROJECT+'.supabase.co');
    vi.stubEnv('VEO_SHARD_02_SECRET_KEY','fixture');
    vi.stubEnv('VEO_SHARD_02_DATA_KEY',Buffer.alloc(32,9).toString('base64url'));
    await core.exec('BEGIN');
    await first.exec('BEGIN');
    try {
        await sharedDirectory();
        await core.exec(migration('202612150022_veo_conversation_transport').replace(/^(BEGIN|COMMIT);$/gm,''));
        await core.exec(`UPDATE veo_routing.destinations SET accepting=false;
            INSERT INTO veo_routing.destinations VALUES('${SHARD_OWNER}',true);
            INSERT INTO veo_routing.pool VALUES('${page}','${SHARD_OWNER}')`);
        await core.exec(`CREATE TABLE enqueued(id uuid);
            CREATE FUNCTION public.veo_demographic_enqueue(uuid) RETURNS void LANGUAGE sql AS 'INSERT INTO public.enqueued VALUES($1)';
            UPDATE veo_routing.buckets SET owner_id='${SHARD_OWNER}'`);
        await core.exec(migration('202612150024_veo_routed_receipts').replace(/^(BEGIN|COMMIT);$/gm,''));
        await core.exec('UPDATE veo_routing.pages SET route_writes=true');
        await first.exec(`CREATE ROLE anon;CREATE ROLE authenticated;CREATE ROLE service_role;
            UPDATE veo_messages.identity SET id='${SHARD_OWNER}'`);
        await first.exec(sql('database/conversation-shards/inbox.sql').replace(/^(BEGIN|COMMIT);$/gm,''));
        const rpc = vi.fn(async (_name:string,args:{p_op:string;p_args:unknown})=>{
            if (_name==='veo_recoverable_routes') return (await core.query(
                'SELECT public.veo_recoverable_routes($1) data',[SHARD_OWNER])).rows[0];
            const result = await core.query<{data:unknown}>('SELECT public.veo_conversation_queue($1,$2) data',
                [args.p_op,JSON.stringify(args.p_args)]);
            return result.rows[0];
        });
        let lost = true;
        const requests:string[]=[];
        vi.stubGlobal('fetch',vi.fn(async (_url:string,init:RequestInit)=>{
            requests.push(String(init.body));
            const args=JSON.parse(String(init.body));
            const result=await first.query<{data:unknown}>('SELECT public.veo_sealed_inbox($1,$2) data',
                [args.p_owner,JSON.stringify(args.p_batch)]);
            if(lost){lost=false;throw Error('lost response');}
            return Response.json(result.rows[0].data);
        }));
        const remote=hostedConversationQueue({rpc} as unknown as Parameters<typeof hostedConversationQueue>[0],new AbortController().signal);
        const body=incoming(msg('confidential-test'));
        expect(await send(body,remote)).toBe(503);
        expect(await count(first,'veo_messages.inbox')).toBe(1);
        expect(await count(core,'veo_event_inbox')).toBe(0);
        expect(await count(core,'contacts')).toBe(0);
        expect(await remote.recoverDue()).toMatchObject({recovered:0});
        await core.exec('UPDATE veo_routing.tickets SET retry_read_at=now()');
        expect(await remote.recoverDue()).toMatchObject({recovered:1,unresolved:0});
        const handler=vi.fn();
        expect(await remote.drain(SHARD_OWNER,handler)).toEqual({processed:1,deferred:0});
        expect(handler).toHaveBeenCalledWith(expect.objectContaining({p_key:'111:messaging:confidential-test'}));
        expect(await send(body,remote)).toBe(200);
        expect(await count(core,'veo_routing.completed')).toBe(0);
        expect(await count(core,'veo_routing.messages')).toBe(1);
        expect(await count(core,'enqueued')).toBe(1);
        const view=migration('202612150025_veo_routed_reporting').split('-- Keep the exact archive')[0];
        await core.exec(view.replace('BEGIN;',''));
        const {route,mid}= (await core.query<{route:import('../veo-conversation-router').Route;mid:string}>(
            'SELECT route,mid FROM veo_routing.report_messages')).rows[0];
        expect(mid).toBe('confidential-test');
        const {resolveExportHistory,resolveDemographicHistory,readRoutedMessage}=await import('../veo-routed-reporting');
        const batch={events:[{event_key:route.key,occurred_at:new Date(at).toISOString(),messages:[{s:'777',r:'111',route}]}]};
        const fresh=async()=>({data:batch,error:null});
        expect((await resolveExportHistory(batch,page,'111',fresh))[0].messages)
            .toEqual([{s:'777',r:'111',t:'example',m:mid,a:false}]);
        const source={sender:'customer',id:mid,at:new Date(at).toISOString(),text:null};
        const sources={messages:[{...source,route}]};
        expect(await resolveDemographicHistory(sources,async()=>({data:sources,error:null})))
            .toEqual([{...source,text:'example'}]);
        await expect(resolveExportHistory(batch,page,'111',async()=>({data:null,error:true}))).rejects.toThrow('unavailable');
        const record={route,fb:'111',occurred_at:source.at,received_at:source.at};
        const lookup=vi.fn(async()=>({data:record,error:null}));
        const signal=new AbortController().signal;
        const read=await readRoutedMessage(page,route.key,lookup,signal);
        expect(read?.payload).toEqual({object:'page',entry:body});
        expect(read).not.toHaveProperty('route');
        expect(lookup).toHaveBeenCalledTimes(2);
        await expect(readRoutedMessage(other,route.key,lookup,signal)).rejects.toThrow('Incomplete');
        route.digest='incorrect';
        await expect(resolveExportHistory(batch,page,'111',fresh)).rejects.toThrow('unavailable');
        expect(await count(first,'veo_messages.inbox')).toBe(1);
        expect(await count(first,'veo_messages.inbox')).toBe(1);
        expect(requests.join('')).not.toMatch(/confidential-test|example|p_payload|sender/);
    } finally { await core.exec('ROLLBACK'); await first.exec('ROLLBACK'); }
});

it('uses the same virtual bucket for finance and first contact, preserving prior ownership on reassignment', async () => {
    await core.exec('BEGIN');
    try {
        await sharedDirectory();
        const read = async (peer:string) => (await core.query<{slot:number;owner_id:string|null;pinned:boolean}>(
            'SELECT * FROM veo_routing.customer($1,$2,$3)',[tenant,page,peer])).rows[0];
        const {slot} = await read('777');
        const assign = (version:number,owner:string) => core.query('SELECT veo_routing.assign_bucket($1,$2,$3)',[slot,version,owner]);
        await assign(1,a);
        expect((await read('777')).owner_id).toBe(a);
        const localPeer = (await core.query<{peer:string}>(
            'SELECT n::text peer FROM generate_series(1000,1050) n WHERE veo_routing.slot($1,$2,n::text)<>$3 LIMIT 1',
            [tenant,page,slot])).rows[0].peer;
        await core.exec('UPDATE veo_routing.pages SET route_writes=true');
        expect(await send(incoming(msg('remote'),msg('local',localPeer)))).toBe(200);
        expect(await events(first)).toEqual(['111:messaging:remote']);
        expect(await count(core,'veo_event_inbox')).toBe(1);
        expect((await read(localPeer)).owner_id).toBeNull();
        await core.exec('SAVEPOINT blocked');
        await expect(assign(2,b)).rejects.toThrow('Bucket cannot be reassigned');
        await core.exec('ROLLBACK TO SAVEPOINT blocked;UPDATE veo_routing.pages SET route_writes=false');
        await assign(2,b);
        expect(await read('777')).toMatchObject({owner_id:a,pinned:true});
        await core.exec('SAVEPOINT stale');
        await expect(assign(2,a)).rejects.toThrow();
        await core.exec('ROLLBACK TO SAVEPOINT stale;UPDATE veo_routing.pages SET route_writes=true');
        expect(await send(incoming(msg('echo','777','111',true)))).toBe(200);
        expect(await events(first)).toEqual(['111:messaging:remote','111:messaging:echo']);
        expect(await events(second)).toEqual([]);
    } finally { await core.exec('ROLLBACK'); }
});

it('pins both directions and standby across rotation and process restart, with one physical owner', async () => {
    expect(await send(incoming(msg('one')))).toBe(200);
    await rotate();
    router = connect();
    expect(await send([{ id: '111', messaging: [msg('echo','777','111',true), msg('new','888')],
        standby: [msg('standby')] }, { id: '222', messaging: [msg('other','777','222')] }])).toBe(200);
    expect(await events(first)).toEqual(['111:messaging:one','111:messaging:echo','111:standby:standby']);
    expect(await events(second)).toEqual(['111:messaging:new','222:messaging:other']);
    expect(await count(core, 'veo_event_inbox')).toBe(0);
    expect(await count(core, 'contacts')).toBe(3);
    expect(await count(core, 'veo_calendar_messages')).toBe(5);
    expect(await count(core, "veo_calendar_messages WHERE direction='out'")).toBe(1);
    expect(await count(core, 'veo_routing.lanes')).toBe(3);
    expect(await send(incoming(msg('one')))).toBe(200);
    expect(await count(core, 'veo_routing.tickets')).toBe(5);
});

it('reconciles a lost owner response and blocks later events until the first is processed', async () => {
    const lost = connect({ async query(sql, values) {
        await first.query(sql, values);
        throw new Error('response lost');
    } });
    expect(await send(incoming(msg('early')), lost)).toBe(503);
    expect(wake).not.toHaveBeenCalled();
    expect(await count(core, 'contacts')).toBe(0);
    await rotate();
    expect(await send(incoming(msg('late')))).toBe(200);
    const picked: string[] = [];
    const handler = async (event: { p_key: string }) => { picked.push(event.p_key); };
    expect((await router.drain(a, handler)).processed).toBe(0);
    expect(await router.reconcile(a)).toMatchObject({ recovered: 1, unresolved: 0 });
    expect(await send(incoming(msg('early')))).toBe(200);
    for (let i=0; i<2; i++) expect((await router.drain(a, handler)).processed).toBe(1);
    expect(picked).toEqual(['111:messaging:early','111:messaging:late']);
    expect(await count(core,'veo_routing.tickets')).toBe(0);
    expect(await count(core,'veo_routing.completed')).toBe(2);
    expect(await send(incoming(msg('early')))).toBe(200);
    expect(await count(core,'veo_routing.tickets')).toBe(0);
    expect(await events(second)).toEqual([]);
    expect(await count(core, 'veo_calendar_messages')).toBe(2);
});

it('allows healthy owners to persist a mixed delivery without moving the offline lane', async () => {
    const down = connect({ query: async () => { throw new Error('offline'); } });
    const batch = [...incoming(msg('one')), { id: '222', messaging: [msg('two','888','222')] }];
    expect(await send(batch, down)).toBe(503);
    expect(wake).not.toHaveBeenCalled();
    expect(await events(second)).toEqual(['222:messaging:two']);
    expect(await router.reconcile(a)).toMatchObject({ recovered: 0, unresolved: 1 });
    await rotate();
    expect(await send(batch)).toBe(200);
    expect(await events(first)).toEqual(['111:messaging:one']);
    expect(await events(second)).toEqual(['222:messaging:two']);
    expect(await count(core, 'veo_event_inbox')).toBe(0);
});

it('preserves existing contacts, pending lanes, anonymous Page changes and archived replay protection', async () => {
    await core.exec(`INSERT INTO contacts(page_id,psid) VALUES('${page}','777');
        INSERT INTO app_private.veo_event_archives VALUES(1,'${page}','committed');
        INSERT INTO app_private.veo_event_archive_keys VALUES(app_private.veo_archive_key('111:messaging:old'),1);`);
    expect(await send([{ id:'111', messaging:[msg('legacy'), msg('old','888')], changes:[{timestamp:at,field:'feed'}] }])).toBe(200);
    expect(await count(core, 'veo_event_inbox')).toBe(2);
    expect(await events(first)).toEqual([]);
    expect(await count(core, 'veo_routing.tickets')).toBe(0);
});

it('rejects identity conflicts, signature failures, swapped destinations and legacy bypass writes', async () => {
    expect(await send(incoming(msg('x')),router,'wrong')).toBe(401);
    expect(await count(core, 'veo_routing.lanes')).toBe(0);
    expect(await send(incoming(msg('x')),connect(second, first))).toBe(503);
    expect(await events(second)).toEqual([]);
    expect(await send(incoming(msg('x')))).toBe(200);
    expect(await send(incoming(msg('x','999')))).toBe(503);
    await expect(core.query("SELECT public.veo_ingest_event('111','111:messaging:other',now(),$1)",
        [JSON.stringify({object:'page',entry:incoming(msg('other'))})])).rejects.toThrow('requires routing');
    expect(await count(core, 'veo_event_inbox')).toBe(0);
    expect(() => connect(first, first)).toThrow('distinct');
});

it('keeps a failed lease ahead of later events and refuses corrupt bodies', async () => {
    expect(await send(incoming(msg('one'),msg('two')))).toBe(200);
    expect(await router.drain(a, async () => { throw new Error('failed'); })).toEqual({ processed:0, deferred:1 });
    const handler = vi.fn();
    expect((await router.drain(a,handler)).processed).toBe(0);
    await core.exec("UPDATE veo_routing.tickets SET due=now() WHERE state='ready'");
    await first.exec("UPDATE veo_messages.events SET envelope='{}' WHERE event_key='111:messaging:one'");
    expect((await router.drain(a,handler)).deferred).toBe(1);
    expect(handler).not.toHaveBeenCalled();
});

it('serializes overlapping deliveries and fences a stale lease after recovery', async () => {
    expect(await Promise.all([send(incoming(msg('a'))),send(incoming(msg('a'),msg('b')))])).toEqual([200,200]);
    expect(await count(core,'veo_routing.lanes')).toBe(1);
    expect(await events(first)).toEqual(['111:messaging:a','111:messaging:b']);
    const claim = async () => (await core.query<{jobs: {seq:string;attempt:number}[]}>(
        'SELECT veo_routing.claim($1,10) jobs',[a])).rows[0].jobs;
    const [original] = await claim();
    expect(await claim()).toEqual([]);
    await core.exec("UPDATE veo_routing.tickets SET due=now() WHERE state='leased'");
    const [retry] = await claim();
    expect(retry.seq).toBe(original.seq);
    expect(retry.attempt).toBe(original.attempt+1);
    const finish = async (attempt:number) => (await core.query<{ok:boolean}>(
        'SELECT veo_routing.finish($1,$2,true) ok',[original.seq,attempt])).rows[0].ok;
    expect(await finish(original.attempt)).toBe(false);
    expect(await finish(retry.attempt)).toBe(true);
    expect((await claim())[0].seq).not.toBe(original.seq);
});

it('preserves a pending Core lane without a contact and refuses tenant changes', async () => {
    await rotate();
    await core.exec(`INSERT INTO veo_event_inbox(event_key,page_id,conversation_key,payload)
        VALUES ('legacy','${page}','${page}:777','{"object":"page","entry":[{"id":"111","changes":[{}]}]}');`);
    expect(await send(incoming(msg('legacy-next'),msg('new','888')))).toBe(200);
    expect(await count(core,'veo_event_inbox')).toBe(2);
    expect(await events(second)).toEqual(['111:messaging:new']);
    await core.exec(`INSERT INTO veo_tenants VALUES('${id(6)}','2025-01-01') ON CONFLICT DO NOTHING;
        UPDATE pages SET veo_tenant_id='${id(6)}' WHERE id='${page}'`);
    expect(await send(incoming(msg('wrong','888')))).toBe(503);
    const handler = vi.fn();
    expect((await router.drain(b,handler)).processed).toBe(0);
    expect(handler).not.toHaveBeenCalled();
});

it('rolls over a webhook chunk at 50, stores each body once and compacts finished tickets', async () => {
    const many = Array.from({length:51}, (_,i) => msg('bulk-test-'+i,String(1000+i)));
    expect(await send(incoming(...many))).toBe(200);
    expect(wake).toHaveBeenCalledOnce();
    expect(await count(first,'veo_messages.events')).toBe(51);
    expect(await count(core,'veo_event_inbox')).toBe(0);
    const handler = vi.fn();
    for (const n of [20,20,11]) expect((await router.drain(a,handler)).processed).toBe(n);
    expect(handler).toHaveBeenCalledTimes(51);
    expect(await count(core,'veo_routing.tickets')).toBe(0);
    const sizes = await core.query<{bytes:number}>('SELECT max(pg_column_size(c)) bytes FROM veo_routing.completed c');
    expect(sizes.rows[0].bytes).toBeLessThan(100);
    expect(await send(incoming(...many))).toBe(200);
    expect(await count(core,'veo_routing.tickets')).toBe(0);
    expect(await count(core,'veo_routing.completed')).toBe(51);
}, 20000);

it('spreads new conversations from one Page across its pool and never rehashes an assigned customer', async () => {
    await core.exec(`INSERT INTO veo_routing.pool VALUES('${page}','${b}')`);
    const peers = Array.from({length:40}, (_,i) => String(3000+i));
    expect(await send(incoming(...peers.map(peer => msg('in-'+peer,peer))))).toBe(200);
    const identities = async (db: PGlite) => (await db.query<{psid:string}>(
        'SELECT psid FROM veo_messages.events ORDER BY psid')).rows.map(row => row.psid);
    const left = await identities(first), right = await identities(second);
    expect(left.length).toBeGreaterThan(0);
    expect(right.length).toBeGreaterThan(0);
    expect([...left,...right].sort()).toEqual(peers);
    await core.exec('UPDATE veo_routing.destinations SET accepting=false');
    expect(await send(incoming(...peers.map(peer => msg('out-'+peer,peer,'111',true))))).toBe(200);
    expect(await identities(first)).toEqual([...left,...left].sort());
    expect(await identities(second)).toEqual([...right,...right].sort());
    expect(await send(incoming(msg('new','9999')))).toBe(503);
    expect(await count(core,'veo_event_inbox')).toBe(0);
});
