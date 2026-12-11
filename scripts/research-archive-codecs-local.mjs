// Compare lossless codecs using existing verified LOCAL backup files only.
// No credentials, database connection, API requests or raw sample exports.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import * as zlib from 'node:zlib';
import { restoreArchive } from '../src/lib/veo-event-archive-codec.mjs';

const zip=promisify(zlib.gzip),unzip=promisify(zlib.gunzip),br=promisify(zlib.brotliCompress),unbr=promisify(zlib.brotliDecompress);
const deflate=promisify(zlib.deflateRaw),inflate=promisify(zlib.inflateRaw);
const root='.vercel/event-archive-backups',manifest=JSON.parse(fs.readFileSync(root+'/manifest.json','utf8'));
assert(manifest.complete&&manifest.project==='mjuluaqrvbnycisnarzi','Complete verified local backup manifest required');
const report={at:new Date().toISOString(),local_only:true,node:process.version,production_connections:0,
    vercel_invocations:0,storage_requests:0,production_changes:0,raw_sample_exports_written:0,
    dictionary_bytes:0,layouts:[],zstd_native_available:typeof zlib.zstdCompress==='function'};
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const fields=['event_key','page_id','occurred_at','payload','status','attempts','lease_until','last_error','next_attempt_at','received_at','conversation_key',
    'entry','messaging','standby','changes','sender','recipient','message','mid','timestamp','id','text','is_echo'];
// Public schema words only. No trained customer-content dictionary is retained.
const dictionary=Buffer.from(fields.map(field=>'"'+field+'":').join('')+'{}[]null"done""queued""processing"messaging:standby:changes:');
report.dictionary_bytes=dictionary.length;
const variants=[
    ...[1,3,6].map(level=>({name:'gzip_'+level,encode:b=>zip(b,{level}),decode:b=>unzip(b)})),
    ...[1,4,6].map(quality=>({name:'brotli_'+quality,encode:b=>br(b,{params:{[zlib.constants.BROTLI_PARAM_QUALITY]:quality,[zlib.constants.BROTLI_PARAM_LGWIN]:18}}),decode:b=>unbr(b)})),
    {name:'deflate_1',encode:b=>deflate(b,{level:1}),decode:b=>inflate(b)},
    {name:'deflate_dictionary_1',dictionary:true,encode:b=>deflate(b,{level:1,dictionary}),decode:b=>inflate(b,{dictionary})},
];
const chunks=[],groups=new Map(),keys=new Set();let records=0,rawBytes=0;
try{
    for(const archive of manifest.archives){
        assert(/^[a-f0-9-]{36}$/.test(archive.id),'Invalid local archive filename');
        const compressed=fs.readFileSync(root+'/'+archive.id+'.gz');
        const restored=await restoreArchive(compressed,{...archive,sha256:archive.raw_sha256});
        assert.equal(hash(restored.raw),archive.raw_sha256);chunks.push(restored.raw);rawBytes+=restored.raw.length;
        const scope=archive.tenant_id+'/'+archive.page_id;if(!groups.has(scope))groups.set(scope,[]);
        for(const line of restored.records){const row=JSON.parse(line);assert(!keys.has(row.event_key),'Repeated exact source identity');keys.add(row.event_key);groups.get(scope).push(line);records++;}
    }
    report.source_files=chunks.length;report.records=records;report.raw_bytes=rawBytes;
    const combined=[];
    for(const lines of groups.values()){
        let current=[],bytes=0;
        const flush=()=>{if(current.length)combined.push(Buffer.from(current.join('\n')+'\n'));current=[];bytes=0;};
        for(const line of lines){const size=Buffer.byteLength(line)+1;assert(size<=256*1024);
            if(current.length>=250||bytes+size>256*1024)flush();current.push(line);bytes+=size;}
        flush();
    }
    assert.equal(combined.reduce((n,b)=>n+b.length,0),rawBytes);
    for(const [name,buffers]of[['existing_file_boundaries',chunks],['future_fuller_batches',combined]]){
        const layout={name,files:buffers.length,max_rows:250,max_raw_bytes:256*1024,variants:[]};report.layouts.push(layout);
        for(const variant of variants){
            const compressTimes=[],restoreTimes=[];let compressedBytes;
            for(let trial=0;trial<4;trial++){
                let size=0,compressMs=0,restoreMs=0;
                for(const raw of buffers){
                    let start=performance.now();const encoded=await variant.encode(raw);compressMs+=performance.now()-start;size+=encoded.length;
                    start=performance.now();const restored=await variant.decode(encoded);restoreMs+=performance.now()-start;
                    assert(restored.equals(raw),'Lossless restoration differs');assert.equal(hash(restored),hash(raw));
                }
                compressedBytes??=size;assert.equal(size,compressedBytes,'Nondeterministic compressed size');
                if(trial>0){compressTimes.push(compressMs);restoreTimes.push(restoreMs);}
            }
            compressTimes.sort((a,b)=>a-b);restoreTimes.sort((a,b)=>a-b);
            layout.variants.push({name:variant.name,compressed_bytes:compressedBytes,
                bytes_including_shared_dictionary_once:compressedBytes+(variant.dictionary?dictionary.length:0),
                raw_reduction_percent:+(100*(1-compressedBytes/rawBytes)).toFixed(2),
                median_compression_ms:+compressTimes[1].toFixed(3),median_restoration_ms:+restoreTimes[1].toFixed(3),
                all_records_and_bytes_restored:true});
        }
    }
    report.passed=true;
}catch(error){report.passed=false;report.error=error.message;process.exitCode=1;}
finally{
    const directory='.vercel/storage-next-20261202';fs.mkdirSync(directory,{recursive:true});
    fs.writeFileSync(directory+'/archive-codecs-local.json',JSON.stringify(report,null,2));
    console.log(JSON.stringify(report));
}
