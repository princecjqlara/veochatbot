import fs from 'node:fs'
import {maintenanceClient} from './lib/veo-paused-maintenance.mjs'
import {secondaryClient} from './lib/veo-second-database.mjs'
import {SHARD_OWNER} from '../src/lib/veo-shard-history.mjs'
import {RESTORED_PROJECT} from './lib/veo-restored-baseline.mjs'
import {verifyShardKeyBackup} from './lib/veo-local-recovery.mjs'
import {createHash,createCipheriv,createDecipheriv,randomBytes,hkdfSync} from 'node:crypto'
import {join} from 'node:path'
import assert from 'node:assert/strict'
assert(process.argv.length===3 && process.argv[2]==='--backup')
const key=Buffer.from(process.env.VEO_SHARD_02_DATA_KEY,'base64url')
verifyShardKeyBackup(key,SHARD_OWNER)
const dir=join(process.env.LOCALAPPDATA,'VEO-Recovery',RESTORED_PROJECT,'owner-pages-v1')
fs.mkdirSync(dir,{recursive:true})
const derived=hkdfSync('sha256',key,SHARD_OWNER,'VEO owner pages 2026-12 v1',32)
function save(name,obj){
 const file=join(dir,name+'.bin'),raw=Buffer.from(JSON.stringify(obj)),iv=randomBytes(12)
 const cipher=createCipheriv('aes-256-gcm',derived,iv);cipher.setAAD(Buffer.from(name))
 const data=Buffer.concat([cipher.update(raw),cipher.final()])
 if(!fs.existsSync(file))fs.writeFileSync(file,Buffer.concat([iv,cipher.getAuthTag(),data]),{flag:'wx',flush:true})
 const copy=fs.readFileSync(file),dec=createDecipheriv('aes-256-gcm',derived,copy.subarray(0,12))
 dec.setAuthTag(copy.subarray(12,28));dec.setAAD(Buffer.from(name))
 assert(Buffer.concat([dec.update(copy.subarray(28)),dec.final()]).equals(raw))
}
const core=maintenanceClient(), db=secondaryClient()
const report={count:0,phase:'source'}
try{
 await Promise.all([db.connect(),core.connect()])
 for (const c of [db,core])await c.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;SET LOCAL statement_timeout='45s';SET LOCAL jit=off;SET LOCAL max_parallel_workers_per_gather=0;SET LOCAL work_mem='2MB'")
 assert.equal((await db.query('SELECT id FROM veo_messages.identity')).rows[0].id,SHARD_OWNER)
 assert((await db.query("SELECT to_regclass('veo_messages.history_blocks') IS NULL ok")).rows[0].ok)
 const routing={}
 for(const name of ['history','lanes','calendar_batches','offloaded']){
   routing[name]=(await core.query('SELECT t::text AS row FROM veo_routing.'+name+' t ORDER BY t::text')).rows
 }
 const groups=(await core.query('SELECT h.batch,sum(h.rows_verified)::int n FROM veo_routing.history h JOIN veo_routing.lanes l ON l.id=h.lane_id WHERE l.owner_id=$1 GROUP BY h.batch UNION ALL SELECT batch,rows_verified FROM veo_routing.calendar_batches WHERE owner_id=$1 ORDER BY batch',[SHARD_OWNER])).rows
 assert.equal(groups.length,51)
 assert.equal(groups.reduce((a,b)=>a+b.n,0),398394)
 await core.query('ROLLBACK')
 save('directory',routing)
 const manifest=[]
 for(const g of groups){
    report.phase='backup'
    const r=await db.query({text:"SELECT encode(lookup,'hex') id,encode(sealed,'base64') body FROM veo_messages.history WHERE batch=$1 ORDER BY lookup",values:[g.batch],query_timeout:90000})
    assert.equal(r.rows.length,g.n)
    const h=createHash('sha256')
    for(const {id,body} of r.rows)h.update(createHash('sha256').update(Buffer.from(id,'hex')).update(Buffer.from(body,'base64')).digest())
    const digest=h.digest('hex')
    const proof=(await db.query("SELECT encode(sha256(string_agg(sha256(lookup||sealed),''::bytea ORDER BY lookup)),'hex') proof FROM veo_messages.history WHERE batch=$1",[g.batch])).rows[0].proof
    assert(digest===proof)
    save('batch-'+manifest.length,{...g,digest,rows:r.rows})
    manifest.push({...g,digest})
    report.count+=g.n
    if(manifest.length%5===0)console.log(manifest.length,report.count)
 }
 assert.equal((await db.query('SELECT count(*)::int n FROM veo_messages.history')).rows[0].n,report.count)
 await db.query('ROLLBACK')
 save('manifest',manifest)
 report.phase='verified'
}catch(e){report.error=e.code||e.name;report.line=e.stack?.match(/backup-packed-owner\.mjs:(\d+)/)?.[1];process.exitCode=1}
finally{await Promise.allSettled([db.end(),core.end()]);console.log(JSON.stringify(report))}
