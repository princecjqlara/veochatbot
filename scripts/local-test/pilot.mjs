import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { ROOT, CONFIG, repo, json, save, config, command, pgTool, pgEnv, client, assertDatabase, digest, ident } from './common.mjs';

const action = process.argv[2];
async function initialize() {
    const inventory = await json(path.join(ROOT, 'evidence/source-inventory.json'));
    if (!inventory.passed || Math.floor(inventory.version.number / 10000) !== 17) throw Error('Inspect source first; PostgreSQL major version must match');
    try { await fs.access(CONFIG);throw Error('Pilot already initialized; use health/start, or the guarded reset command'); } catch(e) { if (e.code !== 'ENOENT') throw e; }
    const c = { kind: 'veo-isolated-pilot-v1', root: path.resolve(ROOT), instance: randomUUID(), database: 'veo_local_pilot',
        pgPort: 55440, restPort: 54331, servicePort: 54332, appPort: 3210,
        pgPassword: randomBytes(32).toString('hex'), restPassword: randomBytes(32).toString('hex'), listenerPassword: randomBytes(32).toString('hex'),
        jwtSecret: randomBytes(48).toString('hex'), storageSecret: randomBytes(48).toString('hex'), controlSecret: randomBytes(48).toString('hex'),
        authSecret: randomBytes(48).toString('hex'), accountPassword: randomBytes(18).toString('base64url'),
        fileQuota: 512 * 1024 ** 2, created: new Date().toISOString() };
    await save(CONFIG, c);await save(path.join(ROOT, '.veo-local-test.json'), { kind: c.kind, instance: c.instance });
    await command('icacls.exe', [path.resolve(ROOT), '/inheritance:r', '/grant:r', process.env.USERNAME + ':(OI)(CI)F', 'SYSTEM:(OI)(CI)F']);
    const passwordFile = path.join(ROOT, '.init-password');await fs.writeFile(passwordFile, c.pgPassword);
    try { await command(pgTool('initdb'), ['-D', path.join(ROOT, 'database'), '-U', 'postgres', '--pwfile', passwordFile, '--auth=scram-sha-256', '--encoding=UTF8', '--locale=C'], pgEnv(c)); }
    finally { await fs.unlink(passwordFile); }
    await fs.appendFile(path.join(ROOT, 'database/postgresql.conf'), "\nlisten_addresses='127.0.0.1'\nport=55440\nshared_buffers=64MB\nmax_connections=20\nwork_mem=4MB\nmaintenance_work_mem=32MB\nmax_parallel_workers_per_gather=0\njit=off\n");
    await fs.writeFile(path.join(ROOT, 'database/pg_hba.conf'), 'host all all 127.0.0.1/32 scram-sha-256\nhost all all ::1/128 reject\n');
    await save(path.join(ROOT, 'scheduler.json'), { enabled: false, source_jobs: inventory.jobs.map(job => ({ ...job, source_active: job.active, active: false })),
        application_jobs: (await json(path.join(repo, 'scripts/local-cron/jobs.json'))).jobs.map(job => ({ ...job, active: false })) });
    console.log('Initialized isolated pilot. Credentials: D:\\VEO-Local-Test\\pilot.json');
}
async function startDb(c) {
    try { await command(pgTool('pg_ctl'), ['status','-D',path.join(ROOT,'database')], pgEnv(c)); }
    catch { await command(pgTool('pg_ctl'), ['start','-D',path.join(ROOT,'database'),'-l',path.join(ROOT,'postgres.log'),'-w','-t','25'], pgEnv(c)); }
}
async function installSchema(c) {
    await startDb(c);
    const admin = client(c, 'postgres');await admin.connect();
    try {
        if ((await admin.query('SELECT 1 FROM pg_database WHERE datname=$1',[c.database])).rowCount) throw Error('Database exists; schema restore requires a fresh pilot database');
        for (const role of ['anon','authenticated','service_role','supabase_auth_admin','supabase_storage_admin','supabase_admin','dashboard_user','pgbouncer','authenticator','veo_listener']) {
            if (!(await admin.query('SELECT 1 FROM pg_roles WHERE rolname=$1',[role])).rowCount)
                await admin.query('CREATE ROLE ' + ident(role) + (role === 'service_role' ? ' NOLOGIN BYPASSRLS' : ' NOLOGIN'));
        }
        await admin.query("ALTER ROLE authenticator LOGIN NOINHERIT PASSWORD '" + c.restPassword + "';ALTER ROLE veo_listener LOGIN PASSWORD '" + c.listenerPassword + "';GRANT service_role TO authenticator");
        await admin.query('CREATE DATABASE ' + ident(c.database));
    } finally { await admin.end(); }
    const manifest = await json(path.join(ROOT,'evidence/source-schema-manifest.json'));
    const bytes = await fs.readFile(manifest.file);
    if (digest(bytes) !== manifest.sha256) throw Error('Source schema checksum differs');
    let sql = bytes.toString('utf8').replace(/^CREATE SCHEMA public;\r?$/m,'').replace(/^CREATE SCHEMA extensions;\r?$/m,'');
    const prefix = "CREATE SCHEMA extensions;CREATE EXTENSION vector VERSION '0.8.2' SCHEMA extensions;CREATE EXTENSION pgcrypto SCHEMA extensions;CREATE EXTENSION pg_trgm SCHEMA extensions;CREATE EXTENSION \"uuid-ossp\" SCHEMA extensions;CREATE EXTENSION pg_stat_statements SCHEMA extensions;\n";
    await fs.writeFile(path.join(ROOT, 'evidence/local-schema.sql'), prefix + sql);
    await command(pgTool('psql'), ['-X','-v','ON_ERROR_STOP=1','--single-transaction','-f',path.join(ROOT,'evidence/local-schema.sql')], pgEnv(c));
    const db = client(c);await db.connect();
    try {
        await db.query(await fs.readFile(path.join(repo,'scripts/local-test/identity.sql'),'utf8'));
        await db.query('INSERT INTO pilot_control.identity(instance,kind) VALUES($1,$2)',[c.instance,c.kind]);
        await db.query('GRANT CONNECT ON DATABASE ' + ident(c.database) + ' TO authenticator,veo_listener,service_role');
        await db.query('GRANT USAGE ON SCHEMA public,app_private,extensions,auth,storage TO service_role;GRANT ALL ON ALL TABLES IN SCHEMA public,app_private,storage TO service_role;GRANT ALL ON ALL SEQUENCES IN SCHEMA public,app_private,storage TO service_role;GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public,app_private,auth,storage TO service_role');
        await db.query('GRANT USAGE ON SCHEMA public,pilot_control TO veo_listener;GRANT SELECT ON pilot_control.identity TO veo_listener;GRANT EXECUTE ON FUNCTION public.veo_access_context(uuid) TO veo_listener');
        // Preserve source ACLs as inventory evidence; browser roles have no grants.
        await db.query('REVOKE ALL ON SCHEMA public,app_private,storage,auth,extensions FROM anon,authenticated;REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public,app_private FROM PUBLIC');
        await db.query('GRANT EXECUTE ON FUNCTION public.veo_access_context(uuid) TO veo_listener');
        await db.query("SELECT set_config('search_path','public,extensions',false)");
        const vector = (await db.query("SELECT '[1,0,0]'::extensions.vector <=> '[1,0,0]'::extensions.vector distance")).rows[0];
        if (Number(vector.distance) !== 0) throw Error('Vector distance failed');
        await save(path.join(ROOT,'evidence/schema-restore.json'), { passed: true, at: new Date().toISOString(), source_sha256: manifest.sha256,
            local_sha256: digest(prefix+sql), vector_version: '0.8.2', vector_distance: vector.distance,
            functions: (await db.query("SELECT count(*)::int n FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname IN('public','app_private')")).rows[0].n,
            adaptations: ['Portable extensions explicitly installed','Source schema restored without source owners/ACLs','Private Node service role only; browser roles revoked','pg_cron and vault not installed; all jobs disabled'] });
    } finally { await db.end(); }
    const rest = ['db-uri = "postgresql://authenticator:' + c.restPassword + '@127.0.0.1:' + c.pgPort + '/' + c.database + '"',
        'db-schemas = "public"','db-extra-search-path = "public,extensions"','db-pool = 4','db-max-rows = 1000','db-config = false',
        'db-pre-request = "pilot_control.check_request"','jwt-secret = "' + c.jwtSecret + '"','server-host = "127.0.0.1"','server-port = '+c.restPort,
        'openapi-mode = "disabled"','log-level = "warn"'].join('\n');
    await fs.writeFile(path.join(ROOT,'postgrest.conf'), rest);
    console.log('Source schema restored; pgvector distance check passed.');
}
async function health(c) {
    const result = { at: new Date().toISOString(), database: false, service: false, app: false };
    const db = client(c);
    try { await db.connect();await assertDatabase(db,c);result.database = true;result.version = (await db.query('SHOW server_version')).rows[0].server_version; }
    catch(e) { result.database_error = e.code || e.message; } finally { await db.end().catch(()=>{}); }
    for (const [key,port,endpoint] of [['service',c.servicePort,'/health'],['app',c.appPort,'/api/auth/providers']]) {
        try { result[key] = (await fetch(`http://127.0.0.1:${port}${endpoint}`,{signal:AbortSignal.timeout(4000)})).ok; } catch {}
    }
    console.log(JSON.stringify(result));return result;
}
async function stop(c) {
    try { await fetch(`http://127.0.0.1:${c.servicePort}/control/stop`,{method:'POST',headers:{'x-pilot-control':c.controlSecret},signal:AbortSignal.timeout(10000)}); }
    catch(e) { if (e.cause?.code !== 'ECONNREFUSED') throw e; }
    try { await command(pgTool('pg_ctl'),['stop','-D',path.join(ROOT,'database'),'-m','fast','-w','-t','25'],pgEnv(c)); } catch(e) { if (!/not running|does not exist/i.test(e.message)) throw e; }
}
async function start(c) {
    await startDb(c);const db = client(c);await db.connect();try { await assertDatabase(db,c);
        const format=(await db.query('SELECT phase,enabled FROM app_private.veo_calendar_compact_control WHERE singleton')).rows[0];
        if(format?.phase!=='retired'||format.enabled)throw Error('Restore the calendar format state with npm run local:calendar before starting');
    } finally { await db.end(); }
    try { const r=await fetch(`http://127.0.0.1:${c.servicePort}/health`,{signal:AbortSignal.timeout(1000)});if(r.ok){console.log('Pilot already running');return;}throw Error('Service port occupied'); }
    catch(e) { if(e.message==='Service port occupied')throw e; }
    const handle=await fs.open(path.join(ROOT,'service.log'),'a');
    const child=spawn(process.execPath,[path.join(repo,'scripts/local-test/service.mjs'),...(process.argv.includes('--dev')?['--dev']:[])],
        {cwd:repo,windowsHide:true,detached:true,stdio:['ignore',handle.fd,handle.fd],env:{...process.env,VEO_LOCAL_TEST:'true'}});
    child.unref();await handle.close();
    for(let n=0;n<50;n++){await new Promise(r=>setTimeout(r,400));try{const r=await fetch(`http://127.0.0.1:${c.appPort}/api/auth/providers`,{signal:AbortSignal.timeout(1000)});if(r.ok){console.log('Local app: http://127.0.0.1:3210');return;}}catch{}}
    throw Error('Pilot did not start; inspect D:\\VEO-Local-Test\\service.log');
}
async function reset(c) {
    if (!process.argv.includes('--confirm-instance='+c.instance)) throw Error('Reset requires --confirm-instance='+c.instance);
    const db=client(c);await db.connect();try{await assertDatabase(db,c);}finally{await db.end();}
    await stop(c);
    for(const name of ['database','files','archives','backups']){
        const target=path.resolve(ROOT,name);if(path.dirname(target)!==path.resolve(ROOT))throw Error('Reset escaped pilot directory');
        try{if(await fs.realpath(target)!==target || (await fs.lstat(target)).isSymbolicLink())throw Error('Reset refuses linked targets');await fs.rm(target,{recursive:true});}
        catch(e){if(e.code!=='ENOENT')throw e;}
    }
    for(const name of ['accounts.json','fixture.json','runtime.json','scheduler.json','postgrest.conf']){
        const target=path.resolve(ROOT,name);if(path.dirname(target)!==path.resolve(ROOT))throw Error('Reset escaped pilot directory');
        try{if((await fs.lstat(target)).isSymbolicLink())throw Error('Reset refuses linked files');await fs.unlink(target);}catch(e){if(e.code!=='ENOENT')throw e;}
    }
    await fs.unlink(CONFIG);await fs.unlink(path.join(ROOT,'.veo-local-test.json'));console.log('Pilot data removed; tools/evidence retained. Reinitialize before use.');
}
try {
    for(const flag of process.argv.slice(3))if(flag!=='--dev'&&!/^--confirm-instance=[a-f0-9-]{36}$/.test(flag))throw Error('Unsupported pilot option: '+flag);
    if(action==='init')await initialize();
    else { const c=await config();if(action==='schema')await installSchema(c);else if(action==='start-db')await startDb(c);
        else if(action==='start')await start(c);else if(action==='stop')await stop(c);else if(action==='health'){const h=await health(c);if(!h.database||!h.service||!h.app)process.exitCode=1;}else if(action==='reset')await reset(c);
        else throw Error('Usage: node scripts/local-test/pilot.mjs init|schema|start-db|start [--dev]|stop|health|reset --confirm-instance=UUID'); }
} catch(e) { console.error(e.message.replace(/postgres(?:ql)?:\/\/\S+/g,'[redacted]'));process.exitCode=1; }
