// Interleaved local CPU comparison; no database, network or source-file writes.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { restoreArchive } from '../src/lib/veo-event-archive-codec.mjs';

const zip=promisify(gzip),root='.vercel/event-archive-backups';
const source=JSON.parse(fs.readFileSync(root+'/manifest.json','utf8'));
assert(source.complete&&source.project==='mjuluaqrvbnycisnarzi');
const report={at:new Date().toISOString(),local_only:true,production_connections:0,vercel_invocations:0,storage_requests:0,
    production_changes:0,raw_sample_exports_written:0,warmup_rounds:1,measured_rounds:5,snapshots_per_timing:25,variants:[]};
const chunks=[];
const median=values=>values.slice().sort((a,b)=>a-b)[Math.floor(values.length/2)];
try{
    let rows=0,raw=0;
    for(const archive of source.archives){
        assert(/^[a-f0-9-]{36}$/.test(archive.id));
        const restored=await restoreArchive(fs.readFileSync(root+'/'+archive.id+'.gz'),{...archive,sha256:archive.raw_sha256});
        chunks.push({raw:restored.raw,manifest:{...archive,sha256:archive.raw_sha256}});rows+=restored.records.length;raw+=restored.raw.length;
    }
    report.records=rows;report.raw_bytes=raw;report.files=chunks.length;
    const trials=new Map([1,3,6].map(level=>[level,{level,bytes:null,cpu_ms:[],wall_ms:[]}])) ;
    for(let round=0;round<6;round++){
        const levels=[1,3,6],offset=round%levels.length;
        for(const level of [...levels.slice(offset),...levels.slice(0,offset)]){
            const cpu=process.cpuUsage(),start=performance.now();let encoded;
            for(let repeat=0;repeat<report.snapshots_per_timing;repeat++){
                encoded=[];for(const chunk of chunks)encoded.push(await zip(chunk.raw,{level}));
            }
            const wall=performance.now()-start,used=process.cpuUsage(cpu),trial=trials.get(level);
            const bytes=encoded.reduce((n,b)=>n+b.length,0);trial.bytes??=bytes;assert.equal(trial.bytes,bytes);
            if(round>=1){trial.cpu_ms.push((used.user+used.system)/1000);trial.wall_ms.push(wall);}
            // Unchanged production decoder must restore old and new gzip levels.
            for(let i=0;i<chunks.length;i++){
                const restored=await restoreArchive(encoded[i],{...chunks[i].manifest,compressed_bytes:encoded[i].length});
                assert(restored.raw.equals(chunks[i].raw));
            }
        }
    }
    for(const trial of trials.values())report.variants.push({level:trial.level,compressed_bytes:trial.bytes,
        median_cpu_ms_per_snapshot:+(median(trial.cpu_ms)/report.snapshots_per_timing).toFixed(3),
        median_cpu_ms:+median(trial.cpu_ms).toFixed(3),median_wall_ms:+median(trial.wall_ms).toFixed(3),
        min_cpu_ms:Math.min(...trial.cpu_ms),max_cpu_ms:Math.max(...trial.cpu_ms),all_bytes_restored_by_current_reader:true});
    const baseline=report.variants[0],candidate=report.variants[1];
    report.level_3={extra_archive_saving_percent:+(100*(1-candidate.compressed_bytes/baseline.compressed_bytes)).toFixed(2),
        measured_cpu_ratio:+(candidate.median_cpu_ms/baseline.median_cpu_ms).toFixed(3),
        meets_local_candidate_gate:candidate.compressed_bytes<=baseline.compressed_bytes*.98&&candidate.median_cpu_ms<=baseline.median_cpu_ms*1.15};
    report.passed=true;
}catch(error){report.passed=false;report.error=error.message;process.exitCode=1;}
finally{
    report.finished_at=new Date().toISOString();fs.writeFileSync('.vercel/storage-next-20261202/gzip-levels-local.json',JSON.stringify(report,null,2));console.log(JSON.stringify(report));
}
