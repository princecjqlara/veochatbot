// Offline consistency checks. Never loads deployment credentials or runs SQL.
import { applicationRpcs } from './lib/application-rpcs.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { schemaMigrationPlan } from './lib/database-migration-safety.mjs';

const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const config = readJson('vercel.json');
const plan = schemaMigrationPlan();
const jobs = readJson('scripts/local-cron/jobs.json').jobs;
const files = fs.readdirSync('src', { recursive: true })
    .map(file => 'src/' + file.split(path.sep).join('/'));
const routes = files.filter(file => file.startsWith('src/app/api/') && file.endsWith('/route.ts'));
const failures = [];
const definitions = new Set();
const generated = new Set();
const { calls, wrapperOnly } = applicationRpcs(files);

for (const migration of plan) {
    for (const match of migration.sql.matchAll(/create\s+(?:or\s+replace\s+)?function\s+(?:public\.)?(\w+)/gi)) {
        definitions.add(match[1].toLowerCase());
    }
    // Dashboard and salary migrations generate functions from existing definitions.
    // Also require a reference to the new signature in the same migration.
    for (const match of migration.sql.matchAll(/replace\(definition,\s*(?:'FUNCTION public\.\w+\('|needle),\s*'FUNCTION public\.(\w+)\('/gi)) {
        const name = match[1];
        if (migration.sql.includes('ALTER FUNCTION public.' + name + '(') ||
            migration.sql.includes('GRANT EXECUTE ON FUNCTION ' + name + '(')) generated.add(name);
    }
}
for (const rpc of calls) {
    if (!definitions.has(rpc) && !generated.has(rpc)) failures.push('No migration definition found for literal RPC ' + rpc);
}
for (const file of Object.keys(config.functions)) {
    if (!routes.includes(file)) failures.push('Unknown function path ' + file);
}
for (const job of jobs) {
    if (!routes.includes('src/app' + job.path + '/route.ts')) failures.push('Missing handler for ' + job.path);
}
if (process.argv.includes('--built')) {
    const built = readJson('.next/server/app-paths-manifest.json');
    for (const file of routes) {
        const key = file.slice('src/app'.length, -3);
        if (!Object.hasOwn(built, key)) failures.push('Missing from production build ' + key);
    }
    // A stale build can still serve removed endpoints, including the former
    // browser and calendar transfers, even when every current route exists.
    for (const key of Object.keys(built)) {
        if (key.startsWith('/api/') && key.endsWith('/route') && !routes.includes('src/app' + key + '.ts')) {
            failures.push('Removed API still in production build ' + key);
        }
    }
}
const versions = plan.map(item => item.name.split('_')[0]);
console.log(JSON.stringify({
    apiRoutes: routes.length, adjacentTests: routes.filter(r => files.includes(r.replace(/\.ts$/, '.test.ts'))).length,
    jobs: jobs.length, migrations: plan.length, literalRpcNames: calls.size, wrapperOnly,
    generatedRpcNames: [...calls].filter(name => !definitions.has(name) && generated.has(name)),
    sharedMigrationPrefixes: [...new Set(versions.filter((v, i) => versions.indexOf(v) !== i))],
    checkedBuild: process.argv.includes('--built'), failures
}, null, 2));
if (!routes.length || !calls.size || failures.length) process.exitCode = 1;
