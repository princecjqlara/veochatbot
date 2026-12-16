import {encodeEventKey,restoreArchive,sha256} from '../../src/lib/veo-event-archive-codec.mjs';
import assert from 'node:assert/strict';

export const archiveSnapshot=async(db,after=0,through=2147483647)=> (await db.query(`
 SELECT a.*, o.version current_primary,b.version current_backup,
  (SELECT array_agg(encode(k.event_key,'hex') ORDER BY ordinal) FROM app_private.veo_event_archive_keys k
   WHERE k.archive_number=a.archive_number) AS keys,
  (SELECT max(ordinal) FROM app_private.veo_event_archive_keys k WHERE k.archive_number=a.archive_number) AS last_index,
  (SELECT count(*) FROM storage.buckets WHERE id IN ('veo-event-archives','veo-event-archive-backups') AND NOT public) private_count
 FROM app_private.veo_event_archives a
 LEFT JOIN storage.objects o ON o.bucket_id=a.bucket AND o.name=a.object_path
 LEFT JOIN storage.objects b ON b.bucket_id='veo-event-archive-backups' AND b.name=a.object_path
 WHERE a.state='committed' AND a.archive_number>$1 AND a.archive_number<=$2 ORDER BY a.archive_number
`,[after,through])).rows;

// Return lines only after both private copies match the manifest and exact replay order.
export async function verifyArchivePair(api,m,report) {
    let verified;
    assert(Number(m.private_count)===2 && m.current_primary && m.current_backup);
    assert(m.object_path===m.tenant_id+'/'+m.page_id+'/'+m.id+'.jsonl.gz');
    assert(m.bucket==='veo-event-archives' && m.keys.length===m.row_count && m.last_index===m.row_count-1);
    if(m.current_primary!==m.object_version || m.current_backup!==m.backup_version) report.replacedVersionPairs++;
    for(const bucket of [m.bucket,'veo-event-archive-backups']) {
        const {data,error}=await api.storage.from(bucket).download(m.object_path);
        if(error) throw error;
        const bytes=Buffer.from(await data.arrayBuffer());
        assert(bytes.length===m.compressed_bytes && sha256(bytes)===m.compressed_sha256);
        const {records}=await restoreArchive(bytes,{...m,sha256:m.raw_sha256});
        assert(records.length===m.row_count && records.every((line,i)=>
            encodeEventKey(JSON.parse(line).event_key).toString('hex')===m.keys[i]));
        verified=records;
        report.downloads++;
        report.bytes+=bytes.length;
    }
    return verified;
}
