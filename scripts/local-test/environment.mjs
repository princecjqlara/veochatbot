import fs from 'node:fs/promises';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { repo } from './common.mjs';
export async function environment(c, dev=false) {
    const env={};
    for(const name of ['.env','.env.local','.env.development','.env.production','.env.development.local','.env.production.local']){
        try{for(const key of Object.keys(parseEnv(await fs.readFile(path.join(repo,name),'utf8'))))env[key]='';}catch(e){if(e.code!=='ENOENT')throw e;}
    }
    return {...env,PATH:'D:/VEO-Local-Test/tools/pgsql/bin;'+process.env.PATH,VEO_LOCAL_TEST:'true',NEXT_PUBLIC_VEO_LOCAL_TEST:'true',VEO_LOCAL_EGRESS_GUARD:'active',VEO_LOCAL_INSTANCE:c.instance,
        VEO_LOCAL_JWT_SECRET:c.jwtSecret,VEO_LOCAL_CONTROL_SECRET:c.controlSecret,
        VEO_WORKSPACE_ENABLED:'true',VEO_DATABASE_RECOVERY_MODE:'false',VEO_PAGE_SCOPE_ENFORCED:'false',VEO_ENFORCE_PAGE_RUNTIME_SCOPE:'false',
        NEXT_PUBLIC_SUPABASE_URL:'http://127.0.0.1:'+c.restPort,SUPABASE_URL:'http://127.0.0.1:'+c.restPort,
        NEXT_PUBLIC_SUPABASE_ANON_KEY:'local-test-browser',SUPABASE_SERVICE_ROLE_KEY:'local-test-server',SUPABASE_ANON_KEY:'local-test-browser',
        NEXTAUTH_URL:'http://127.0.0.1:'+c.appPort,NEXTAUTH_URL_INTERNAL:'http://127.0.0.1:'+c.appPort,PUBLIC_APP_URL:'http://127.0.0.1:'+c.appPort,
        NEXTAUTH_SECRET:c.authSecret,CRON_SECRET:'disabled-local-pilot',NEXT_TELEMETRY_DISABLED:'1',NODE_ENV:dev?'development':'production',
        NEXT_FONT_GOOGLE_MOCKED_RESPONSES:path.join(repo,'scripts/local-test/fonts.cjs'),
        VEO_EVENT_ARCHIVE_ENABLED:'false',VEO_LAPTOP_ARCHIVE_ENABLED:'false',UV_THREADPOOL_SIZE:'2',
        NODE_OPTIONS:'--max-old-space-size=1536 --require "'+path.join(repo,'scripts/local-test/egress-guard.cjs').replaceAll('\\','/')+'"'};
}
