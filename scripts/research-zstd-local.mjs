// Local backup bytes only. No production credentials, connections or requests.
// Pin the official reference CLI; customer records travel through stdin/stdout.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { restoreArchive } from '../src/lib/veo-event-archive-codec.mjs';

const directory=path.resolve('.vercel/storage-next-20261202');
const executable=path.join(directory,'tools/zstd-v1.5.7-win64/zstd-v1.5.7-win64/zstd.exe');
const backups='.vercel/event-archive-backups';
const manifest=JSON.parse(fs.readFileSync(backups+'/manifest.json','utf8'));
assert(manifest.complete&&manifest.project==='mjuluaqrvbnycisnarzi');
const MAX=256*1024,sha=b=>createHash('sha256').update(b).digest('hex');
const report={at:new Date().toISOString(),local_only:true,production_connections:0,vercel_invocations:0,storage_requests:0,
    production_changes:0,raw_customer_exports_written:0,tool_sha256:sha(fs.readFileSync(executable)),
    tool_source:'https://github.com/meta/zstd/releases/download/v1.5.7/zstd-v1.5.7-win64.zip',variants:[],checks:[]};
const training=path.join(directory,'synthetic-zstd-training-'+Date.now());
const dictionary=path.join(directory,'synthetic-schema-2048.dict');
const files=[];let trainingCreated=false;
function run(args,input=Buffer.alloc(0),maxBytes=MAX+65536){
    return new Promise((resolve,reject)=>{
        const start=performance.now(),child=spawn(executable,args,{windowsHide:true,stdio:['pipe','pipe','pipe']});
        const buffers=[];let size=0,stderr='',overflow=false;
        const timer=setTimeout(()=>child.kill(),15000);
        child.stdout.on('data',buffer=>{size+=buffer.length;if(size>maxBytes){overflow=true;child.kill();}else buffers.push(buffer);});
        child.stderr.on('data',b=>{if(stderr.length<2048)stderr+=b.toString();});
        child.stdin.on('error',()=>{});child.on('error',error=>{clearTimeout(timer);reject(error);});
        child.on('close',code=>{clearTimeout(timer);if(code!==0||overflow){const error=new Error(overflow?'Bounded output rejected':('Zstd rejected frame or options: '+stderr.trim()));error.exitCode=code;reject(error);}
            else resolve({bytes:Buffer.concat(buffers),wall_ms:performance.now()-start});});
        child.stdin.end(input);
    });
}
const encode=(raw,options)=>run(['-q','--single-thread','--check','--stream-size='+raw.length,...options,'-c'],raw);
const decode=(bytes,dict)=>run(['-q','--single-thread','-d','--memory=1MB',...(dict?['-D',dict]:[]),'-c'],bytes,MAX);
try{
    report.version=(await run(['--version'])).bytes.toString().trim();
    fs.mkdirSync(training);trainingCreated=true;
    for(let i=0;i<256;i++){
        const seed=sha(Buffer.from('public synthetic example '+i));
        const row={event_key:'100000000000000:messaging:m_'+Buffer.from(seed,'hex').toString('base64url'),
            page_id:'00000000-0000-4000-8000-'+(i%12+1).toString().padStart(12,'0'),occurred_at:'2026-12-01T01:02:03.123456+00:00',
            payload:i%4?{}:{object:'page',entry:[{id:'100000000000000',messaging:[{sender:{id:'200000000000000'},recipient:{id:'100000000000000'},
                message:{mid:'m_'+seed,text:'Synthetic schema dictionary training example'},timestamp:1796086923123}]}]},
            status:'done',attempts:1,lease_until:null,last_error:null,next_attempt_at:'2026-12-01T01:02:03.123456+00:00',
            received_at:'2026-12-01T01:02:03.123456+00:00',conversation_key:null};
        const file=path.join(training,'sample-'+i+'.json');fs.writeFileSync(file,JSON.stringify(row)+'\n');files.push(file);
    }
    const trained=await run(['-q','-T1','--train-fastcover=k=50,d=8,f=14,steps=4,accel=10','--maxdict=2048','--dictID=1202002','-f','-o',dictionary,'-r',training]);
    report.training={synthetic_only:true,samples:files.length,wall_ms:+trained.wall_ms.toFixed(2),dictionary_bytes:fs.statSync(dictionary).size,dictionary_sha256:sha(fs.readFileSync(dictionary))};
    const chunks=[];let total=0,records=0;
    for(const archive of manifest.archives){
        assert(/^[a-f0-9-]{36}$/.test(archive.id));
        const restored=await restoreArchive(fs.readFileSync(backups+'/'+archive.id+'.gz'),{...archive,sha256:archive.raw_sha256});
        assert.equal(sha(restored.raw),archive.raw_sha256);chunks.push(restored.raw);total+=restored.raw.length;records+=restored.records.length;
    }
    report.source_files=chunks.length;report.records=records;report.raw_bytes=total;
    for(const variant of [{name:'zstd_fast_1',args:['--fast=1']},...[1,3,6].flatMap(level=>[
        {name:'zstd_'+level,args:['-'+level]}, {name:'zstd_dictionary_'+level,args:['-'+level,'-D',dictionary],dict:dictionary}
    ])]){
        let bytes=0,compressMs=0,decodeMs=0;let first;
        for(const raw of chunks){
            const encoded=await encode(raw,variant.args),restored=await decode(encoded.bytes,variant.dict);
            assert(restored.bytes.equals(raw));assert.equal(sha(restored.bytes),sha(raw));
            bytes+=encoded.bytes.length;compressMs+=encoded.wall_ms;decodeMs+=restored.wall_ms;first??=encoded.bytes;
        }
        const corrupt=Buffer.from(first);corrupt[corrupt.length-1]^=255;
        await assert.rejects(decode(corrupt,variant.dict));await assert.rejects(decode(first.subarray(0,first.length-3),variant.dict));
        if(variant.dict)await assert.rejects(decode(first));
        const bomb=await encode(Buffer.alloc(MAX+1,97),variant.args);await assert.rejects(decode(bomb.bytes,variant.dict));
        report.variants.push({name:variant.name,compressed_bytes:bytes,
            bytes_with_dictionary_once:bytes+(variant.dict?report.training.dictionary_bytes:0),
            raw_reduction_percent:+(100*(1-bytes/total)).toFixed(2),all_bytes_restored:true,
            corrupt_and_truncated_rejected:true,oversized_output_rejected:true,
            missing_dictionary_rejected:variant.dict?true:null,
            cli_compression_wall_ms:+compressMs.toFixed(2),cli_decompression_wall_ms:+decodeMs.toFixed(2)});
        console.log(JSON.stringify({stage:'variant_complete',variant:variant.name,compressed_bytes:bytes}));
    }
    report.checks.push('all source backups verified','all original bytes and hashes restored','corrupted and truncated frames rejected',
        'missing dictionaries rejected','decompression output bounded to 256 KiB');
    report.timing_limit='CLI wall times include per-frame process startup and are not comparable with in-process Node codec timings; hosted CPU/peak memory not measured.';
    report.passed=true;
}catch(error){report.passed=false;report.error=error.message;process.exitCode=1;}
finally{
    // Only remove this run's synthetic files and its now-empty owned directory.
    assert.equal(path.dirname(training),directory);
    if(trainingCreated){for(const file of files){assert.equal(path.dirname(file),training);fs.unlinkSync(file);}fs.rmdirSync(training);report.synthetic_training_samples_removed=true;}
    report.finished_at=new Date().toISOString();fs.writeFileSync(path.join(directory,'zstd-local.json'),JSON.stringify(report,null,2));
    console.log(JSON.stringify(report));
}
