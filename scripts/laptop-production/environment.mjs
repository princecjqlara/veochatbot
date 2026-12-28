import fs from 'node:fs/promises';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { ROOT, repo } from './runtime-common.mjs';
export async function environment(c, build = false) {
    const env = parseEnv((await fs.readFile(path.join(repo, '.env.local'), 'utf8')).replace(/^\uFEFF/, ''));
    if (env.FACEBOOK_CLIENT_ID !== '1303511521581652') throw Error('Only VEO production configuration is permitted');
    for (const key of Object.keys(env)) if (/^(VERCEL_|LOCAL_TEST_|PG)/.test(key)) delete env[key];
    for (const key of new Set([...Object.keys(env), ...Object.keys(process.env)])) if (/^(DATABASE_|POSTGRES_|SUPABASE_|NEXT_PUBLIC_SUPABASE_)/.test(key)) env[key] = '';
    return { ...env, PATH: path.join(ROOT, 'tools/pgsql/bin') + ';' + process.env.PATH,
        VEO_LOCAL_TEST:'false', NEXT_PUBLIC_VEO_LOCAL_TEST:'false', VEO_LOCAL_EGRESS_GUARD:'', VEO_LOCAL_BACKEND:'true', NEXT_PUBLIC_VEO_LOCAL_BACKEND:'true',
        VEO_LOCAL_KIND:c.kind, VEO_LOCAL_INSTANCE:c.instance, VEO_LOCAL_JWT_SECRET:c.jwtSecret, VEO_LOCAL_CONTROL_SECRET:c.controlSecret,
        VEO_BACKEND_STAGE:c.phase === 'production' ? 'false' : 'true',
        VEO_WORKSPACE_ENABLED:'true', VEO_DATABASE_RECOVERY_MODE:'false',
        NEXT_PUBLIC_SUPABASE_URL:'http://127.0.0.1:' + c.restPort, SUPABASE_URL:'http://127.0.0.1:' + c.restPort,
        NEXT_PUBLIC_SUPABASE_ANON_KEY:'local-browser', SUPABASE_ANON_KEY:'local-browser', SUPABASE_SERVICE_ROLE_KEY:'local-server',
        NEXTAUTH_URL:'https://veoworkspace2.vercel.app', NEXTAUTH_URL_INTERNAL:'http://127.0.0.1:' + c.appPort, PUBLIC_APP_URL:'https://veoworkspace2.vercel.app',
        FACEBOOK_WEBHOOK_URL:'https://veoworkspace2.vercel.app/api/facebook/webhook',
        VEO_EVENT_ARCHIVE_ENABLED:'false', VEO_LAPTOP_ARCHIVE_ENABLED:'false', NEXTAUTH_DEBUG:'false', NODE_ENV:'production',
        NEXT_TELEMETRY_DISABLED:'1', NEXT_FONT_GOOGLE_MOCKED_RESPONSES:path.join(repo, 'scripts/laptop-production/fonts.cjs'),
        NODE_OPTIONS:'--max-old-space-size=' + (build ? '1536' : '768') + ' --require "' + path.join(repo, 'scripts/laptop-production/backend-guard.cjs').replaceAll('\\','/') + '"', UV_THREADPOOL_SIZE:'2' };
}
