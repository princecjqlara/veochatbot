import fs from 'node:fs';
import { parseEnv } from 'node:util';
import { createClient } from '@supabase/supabase-js';

const project = process.argv[2];
if (!['mjuluaqrvbnycisnarzi','fxjqwcqeyjfrfnkavjqc'].includes(project)) {
    throw Error('Supply the intended VEO project reference');
}
const env = { ...parseEnv(fs.readFileSync('.env.local','utf8')), ...process.env };
if (new URL(env.SUPABASE_URL).hostname !== project + '.supabase.co') {
    throw Error('Configured database differs from the requested project');
}
const db = createClient(env.SUPABASE_URL,env.SUPABASE_SERVICE_ROLE_KEY);
const name = 'veo-head-calendar-backups';
const buckets = await db.storage.listBuckets();
if (buckets.error) throw buckets.error;
if (!buckets.data.some(bucket => bucket.id === name)) {
    const result = await db.storage.createBucket(name,{
        public:false, fileSizeLimit:262144, allowedMimeTypes:['application/octet-stream']
    });
    if (result.error) throw result.error;
}
const {data,error} = await db.storage.getBucket(name);
if (error) throw error;
if (data.public || Number(data.file_size_limit) !== 262144 ||
    data.allowed_mime_types?.length !== 1 || data.allowed_mime_types[0] !== 'application/octet-stream') {
    throw Error('Calendar backup bucket configuration differs');
}
console.log('Private calendar backup bucket verified for ' + project);
