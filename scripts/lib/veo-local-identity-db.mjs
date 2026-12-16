// Disposable, loopback-only PostgreSQL for concurrency checks. Never read app credentials.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createServer} from 'node:net';
import pg from 'pg';

export async function withLocalDb(work){
    const bin=path.resolve('../../.report-work/identity-pg17/node_modules/@embedded-postgres/windows-x64/native/bin');
    const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'veo-identity-trial-'));
    const data=path.join(tmp,'data'),password=randomBytes(24).toString('hex');
    const env={SystemRoot:process.env.SystemRoot,PATH:bin+';'+process.env.PATH,TEMP:tmp,TMP:tmp};
    const command=(name,args)=>execFileSync(path.join(bin,name+'.exe'),args,
        {cwd:tmp,encoding:'utf8',timeout:45000,windowsHide:true,env,stdio:name==='pg_ctl'?'ignore':['ignore','pipe','pipe']});
    const port=await new Promise((resolve,reject)=>{
        const s=createServer().on('error',reject);
        s.listen(0,'127.0.0.1',()=>{const port=s.address().port;s.close(()=>resolve(port));});
    });
    const clients=new Set();
    const connect=async(database='veo_trial')=>{
        const db=new pg.Client({host:'127.0.0.1',port,user:'veo_local',database,password,ssl:false,
            connectionTimeoutMillis:5000,query_timeout:45000});
        clients.add(db);
        await db.connect();
        await db.query("SET statement_timeout='35s'; SET lock_timeout='2s'; SET timezone='UTC'; SET jit=off; SET max_parallel_workers_per_gather=0");
        return db;
    };
    let started=false;
    try{
        assert(command('initdb',['--version']).includes('17.12'));
        const pwfile=path.join(tmp,'local-init');
        fs.writeFileSync(pwfile,password+'\n',{mode:0o600,flag:'wx'});
        command('initdb',['-D',data,'--no-locale','-E','UTF8','-U','veo_local','--auth=scram-sha-256','--pwfile='+pwfile]);
        fs.unlinkSync(pwfile);
        command('pg_ctl',['start','-D',data,'-l',path.join(tmp,'server.log'),'-o',
            '-h 127.0.0.1 -p '+port+' -c shared_buffers=16MB -c max_connections=12','-w','-t','30']);
        started=true;
        const admin=await connect('postgres');
        await admin.query('CREATE DATABASE veo_trial');
        await work(await connect(),connect);
    }finally{
        await Promise.allSettled([...clients].map(c=>c.end()));
        if(started||fs.existsSync(path.join(data,'postmaster.pid')))command('pg_ctl',['stop','-D',data,'-m','fast','-w','-t','30']);
        if(path.dirname(tmp)===path.resolve(os.tmpdir()) && /^veo-identity-trial-[a-zA-Z0-9]+$/.test(path.basename(tmp))
            && !fs.existsSync(path.join(data,'postmaster.pid')))fs.rmSync(tmp,{recursive:true,force:true,maxRetries:3});
    }
}
