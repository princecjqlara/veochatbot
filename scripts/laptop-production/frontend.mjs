import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { ROOT,repo,PROJECT,PUBLIC_ORIGIN,loadConfig,readJson,writeJson,buildEdgeConfig } from './config.mjs';

const slash=value=>value.split(path.sep).join('/');
// Next 14's Windows bundler requires its source and linked dependencies on the same drive.
const FRONTEND_ROOT=path.join(repo,'.vercel');
export function frontendSourceAllowed(relative) {
    const name=slash(relative);
    return !/(^|\/)(?:api|local-test)(?:\/|$)/.test(name)
        && !/(^|\/)(?:middleware\.[^/]+|route\.[^/]+|\.env[^/]*|[^/]+\.test\.[^/]+|[^/]+\.spec\.[^/]+)$/.test(name);
}

async function prepare() {
    const c=await loadConfig();
    await fs.mkdir(FRONTEND_ROOT,{recursive:true});
    if(await fs.realpath(FRONTEND_ROOT)!==path.resolve(FRONTEND_ROOT))throw Error('Frontend preparation root must be a real directory');
    const directory=path.join(FRONTEND_ROOT,'vercel-frontend-'+new Date().toISOString().replace(/\D/g,''));
    await fs.mkdir(directory);
    let sourceFiles=0;
    for(const folder of ['src','public']) {
        const source=path.join(repo,folder);
        try{await fs.access(source);}catch(error){if(error.code==='ENOENT')continue;throw error;}
        await fs.cp(source,path.join(directory,folder),{recursive:true,filter:async file=>{
            if(!frontendSourceAllowed(path.relative(repo,file)))return false;
            const stat=await fs.lstat(file);if(stat.isSymbolicLink())throw Error('Frontend source must not contain links');
            if(stat.isFile())sourceFiles++;return true;
        }});
    }
    for(const name of ['package-lock.json','postcss.config.js','tailwind.config.ts','next-env.d.ts'])await fs.copyFile(path.join(repo,name),path.join(directory,name));
    const pkg=await readJson(path.join(repo,'package.json'));
    await writeJson(path.join(directory,'package.json'),{name:pkg.name,version:pkg.version,private:true,
        scripts:{build:'next build',start:'next start'},dependencies:pkg.dependencies,devDependencies:pkg.devDependencies,overrides:pkg.overrides});
    const tsconfig=await readJson(path.join(repo,'tsconfig.json'));
    await writeJson(path.join(directory,'tsconfig.json'),{compilerOptions:tsconfig.compilerOptions,
        // auth.ts owns the shared next-auth type augmentation; it is typechecked,
        // but no API route imports it into the frontend server bundle.
        include:['next-env.d.ts','src/app/**/*.ts','src/app/**/*.tsx','src/lib/auth.ts','.next/types/**/*.ts'],exclude:['node_modules']});
    await fs.writeFile(path.join(directory,'next.config.js'),[
        '// Frontend only: API handlers, middleware and environment files are excluded.',
        `process.env.NEXTAUTH_URL=${JSON.stringify(PUBLIC_ORIGIN)};`,
        "delete process.env.NEXTAUTH_URL_INTERNAL;",
        'module.exports={trailingSlash:false,experimental:{cpus:2,workerThreads:false},',
        "env:{NEXT_PUBLIC_VEO_LOCAL_BACKEND:'true',NEXT_PUBLIC_VEO_LOCAL_TEST:'false'}};",''].join('\n'));
    await writeJson(path.join(directory,'vercel.json'),{framework:'nextjs',buildCommand:'npm run build',installCommand:'npm ci',crons:[],regions:['sin1']});
    await writeJson(path.join(directory,'.vercel/project.json'),PROJECT);
    const report={kind:'veo-frontend-package-v1',instance:c.instance,at:new Date().toISOString(),directory,
        architecture:'vercel-frontend-laptop-backend',source:'working tree',sourceFiles,publicOrigin:PUBLIC_ORIGIN,
        apiHandlersIncluded:false,middlewareIncluded:false,environmentFilesIncluded:false,deployed:false};
    await writeJson(path.join(directory,'.veo-frontend-package.json'),report);
    await writeJson(path.join(ROOT,'frontend-package.json'),report);
    return report;
}

async function current() {
    const c=await loadConfig(),report=await readJson(path.join(ROOT,'frontend-package.json'));
    const directory=path.resolve(report.directory),relative=path.relative(FRONTEND_ROOT,directory);
    if(relative.startsWith('..')||path.isAbsolute(relative)||!/^vercel-frontend-\d+$/.test(relative)
        ||await fs.realpath(directory)!==directory)throw Error('A prepared frontend directory inside the frontend root is required');
    const marker=await readJson(path.join(directory,'.veo-frontend-package.json'));
    if(marker.kind!=='veo-frontend-package-v1'||marker.instance!==c.instance||report.instance!==c.instance)throw Error('Frontend identity differs');
    return {c,directory,report};
}

async function build() {
    const {c,directory,report}=await current();
    const modules=path.join(directory,'node_modules'),target=await fs.realpath(path.join(repo,'node_modules'));
    try{await fs.symlink(target,modules,'junction');}catch(error){if(error.code!=='EEXIST'||await fs.realpath(modules)!==target)throw error;}
    // Start with OS essentials only. Backend credentials and .env files never enter this build.
    const env={};
    for(const [key,value] of Object.entries(process.env))if(/^(?:path|systemroot|windir|comspec|temp|tmp|userprofile|appdata|localappdata|pathext)$/i.test(key))env[key]=value;
    Object.assign(env,{NODE_ENV:'production',NEXT_TELEMETRY_DISABLED:'1',NODE_OPTIONS:'--max-old-space-size=1536',
        NEXT_FONT_GOOGLE_MOCKED_RESPONSES:path.join(repo,'scripts/laptop-production/fonts.cjs')});
    const started=Date.now(),logfile=path.join(directory,'frontend-build.log'),log=await fs.open(logfile,'w',0o600);
    let code;
    try{
        const child=spawn(process.execPath,[path.join(target,'next/dist/bin/next'),'build'],{cwd:directory,env,windowsHide:true,stdio:['ignore',log.fd,log.fd]});
        code=await new Promise((resolve,reject)=>{child.on('error',reject);child.on('exit',resolve);});
    }finally{await log.close();}
    if(code!==0)throw Error('Frontend build failed; inspect '+logfile);
    const manifest=await readJson(path.join(directory,'.next/server/app-paths-manifest.json'));
    if(Object.keys(manifest).some(route=>/^\/api(?:\/|$)/.test(route)||/^\/local-test(?:\/|$)/.test(route)))throw Error('Backend route found in frontend build');
    const secrets=[...c.originSecrets];
    try{
        const sourceEnv=parseEnv(await fs.readFile(path.join(repo,'.env.local'),'utf8'));
        secrets.push(...Object.entries(sourceEnv).filter(([key,value])=>value.length>12&&/SECRET|TOKEN|SERVICE_ROLE|DATABASE_URL|API_KEY/.test(key)).map(([,value])=>value));
    }catch(error){if(error.code!=='ENOENT')throw error;}
    try{
        const runtime=await readJson(path.join(ROOT,'runtime-config.json'));
        for(const key of ['pgPassword','restPassword','listenerPassword','jwtSecret','storageSecret','controlSecret'])if(runtime[key])secrets.push(runtime[key]);
    }catch(error){if(error.code!=='ENOENT')throw error;}
    let filesScanned=0;
    async function scan(folder) {
        for(const entry of await fs.readdir(folder,{withFileTypes:true})) {
            const file=path.join(folder,entry.name);
            if(entry.isSymbolicLink())throw Error('Unexpected frontend artifact link');
            if(entry.isDirectory()){await scan(file);continue;}
            if(!/\.(?:js|json|html|map|rsc)$/.test(file))continue;
            const content=await fs.readFile(file,'utf8');
            if(secrets.some(value=>content.includes(value)||content.includes(encodeURIComponent(value))))throw Error('Private credential detected in frontend artifact: '+entry.name);
            filesScanned++;
        }
    }
    await scan(path.join(directory,'.next/static'));await scan(path.join(directory,'.next/server/app'));
    const result={...report,passed:true,frontendRoutes:Object.keys(manifest).length,elapsedMs:Date.now()-started,backendRoutes:0,
        backendCredentialsProvided:false,filesScanned,privateCredentialsExposed:0,log:logfile};
    await writeJson(path.join(ROOT,'evidence/frontend-build.json'),result);
    return result;
}

async function attach() {
    const {c,directory}=await current(),output=path.join(directory,'.vercel/output'),configFile=path.join(output,'config.json');
    const functions=path.join(output,'functions');
    try{
        const names=await fs.readdir(functions);
        if(names.some(name=>/^api(?:\.|$)/i.test(name)||/middleware/i.test(name)))throw Error('Backend functions found in frontend output');
    }catch(error){if(error.code!=='ENOENT')throw error;}
    const frontend=await readJson(configFile),merged=buildEdgeConfig(c,frontend);
    await writeJson(path.join(output,'frontend-config-before-routing.json'),frontend);
    await writeJson(configFile,merged);
    return {directory,backendRoutingAttached:true,publicOrigin:PUBLIC_ORIGIN,deployed:false};
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
    const command=process.argv[2];
    if(process.argv.length!==3||!['prepare','build','attach'].includes(command))throw Error('Usage: node scripts/laptop-production/frontend.mjs prepare|build|attach');
    console.log(JSON.stringify(await ({prepare,build,attach}[command])()));
}
