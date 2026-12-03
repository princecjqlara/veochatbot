import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { digest, ROOT, sign, verify } from './runtime-common.mjs';
const problem = (status, message) => Object.assign(Error(message), { status });
export function objectKey(bucket, name) {
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(bucket) || typeof name !== 'string' || name.length > 1024
        || name.split('/').some(part => !part || part === '.' || part === '..' || /[\\:%\x00-\x1f]/.test(part)))
        throw problem(400, 'Invalid storage path');
    return digest(bucket + '\0' + name);
}
export async function openFiles(c, pool) {
    const root = path.join(ROOT, 'files');await fs.mkdir(root, { recursive: true });
    async function location(key) {
        if ((await fs.lstat(root)).isSymbolicLink() || await fs.realpath(root) !== root) throw problem(503,'Storage directory changed');
        const file = path.join(root,key);
        try { const stat=await fs.lstat(file);if(!stat.isFile()||stat.isSymbolicLink()||await fs.realpath(file)!==file)throw problem(503,'Invalid storage entry'); }
        catch(e){if(e.code!=='ENOENT')throw e;}
        return file;
    }
    async function read(bucket,name,connection=pool) {
        const key=objectKey(bucket,name);
        const row=(await connection.query('SELECT metadata,version FROM storage.objects WHERE bucket_id=$1 AND name=$2',[bucket,name])).rows[0];
        if(!row)throw problem(404,'Object not found');
        const file=await location(key), handle=await fs.open(file,'r');let bytes;
        try {const stat=await handle.stat();if(stat.size>64*1024**2)throw problem(503,'Object exceeds bound');bytes=await handle.readFile();} finally{await handle.close();}
        if(bytes.length!==Number(row.metadata?.size)||digest(bytes)!==row.metadata?.sha256)throw problem(503,'Stored file checksum differs');
        return {bytes,...row};
    }
    let tail=Promise.resolve();
    async function upload(bucket,name,bytes,type,upsert=false) {
        const previous=tail;let release;tail=new Promise(resolve=>{release=resolve;});await previous;
        let temporary,replaced,published=false,committed=false,db;
        try {
            const key=objectKey(bucket,name),file=await location(key);
            if(!bytes.length||bytes.length>64*1024**2)throw problem(413,'File size exceeds local storage limit');
            const bucketRow=(await pool.query('SELECT file_size_limit,allowed_mime_types FROM storage.buckets WHERE id=$1',[bucket])).rows[0];
            if(!bucketRow)throw problem(404,'Bucket not found');
            if(bucketRow.file_size_limit&&bytes.length>Number(bucketRow.file_size_limit))throw problem(413,'Bucket file size limit exceeded');
            if(bucketRow.allowed_mime_types?.length&&!bucketRow.allowed_mime_types.some(t=>t===type||(t.endsWith('/*')&&type.startsWith(t.slice(0,-1)))))throw problem(415,'Unsupported file type');
            const prior=(await pool.query('SELECT id,metadata FROM storage.objects WHERE bucket_id=$1 AND name=$2',[bucket,name])).rows[0];
            if(prior&&!upsert)throw problem(409,'Object already exists');
            if(prior)await read(bucket,name);
            const disk=await fs.statfs(root),used=Number((await pool.query("SELECT coalesce(sum((metadata->>'size')::bigint),0) used FROM storage.objects")).rows[0].used);
            if(used-Number(prior?.metadata?.size||0)+bytes.length>c.fileQuota||disk.bavail*disk.bsize-bytes.length<128*1024**2)throw problem(507,'Local storage quota or disk headroom exhausted');
            temporary=await location('.upload-'+randomUUID());const handle=await fs.open(temporary,'wx',0o600);
            try{await handle.writeFile(bytes);await handle.sync();}finally{await handle.close();}
            if(digest(await fs.readFile(temporary))!==digest(bytes))throw problem(503,'Upload readback differs');
            db=await pool.connect();await db.query('BEGIN');
            const version=randomUUID(),id=prior?.id||randomUUID(),metadata={size:bytes.length,mimetype:type,sha256:digest(bytes)};
            if(prior){await db.query('UPDATE storage.objects SET metadata=$3,version=$4 WHERE bucket_id=$1 AND name=$2',[bucket,name,metadata,version]);
                replaced=await location('.replaced-'+randomUUID());await fs.rename(file,replaced);}
            else await db.query('INSERT INTO storage.objects(id,bucket_id,name,metadata,version) VALUES($1,$2,$3,$4,$5)',[id,bucket,name,metadata,version]);
            await fs.link(temporary,file);
            published=true;await db.query('COMMIT');committed=true;
            return {Id:id,Key:bucket+'/'+name,id,path:name,fullPath:bucket+'/'+name};
        } catch(e){if(db)await db.query('ROLLBACK').catch(()=>{});if(!committed){const file=await location(objectKey(bucket,name));if(published)await fs.unlink(file).catch(()=>{});if(replaced){await fs.rename(replaced,file);replaced=null;}}
            if(['ENOSPC','EDQUOT'].includes(e.code))throw problem(507,'Local storage is full');throw e;}
        finally{db?.release();if(temporary)await fs.unlink(temporary).catch(()=>{});if(replaced&&committed)await fs.unlink(replaced).catch(()=>{});release();}
    }
    async function remove(bucket,names) {
        if(!Array.isArray(names)||names.length>100)throw problem(400,'Bounded object paths required');
        const previous=tail;let release;tail=new Promise(resolve=>{release=resolve;});await previous;
        const output=[],moved=[];let db,committed=false;
        try{
            db=await pool.connect();await db.query("BEGIN;SET LOCAL storage.allow_delete_query='true'");await db.query('LOCK TABLE storage.objects IN ROW EXCLUSIVE MODE');
            for(const name of names){const file=await location(objectKey(bucket,name));
                try{await read(bucket,name,db);}catch(e){if(e.status===404)continue;throw e;}
                const trash=await location('.delete-'+randomUUID());await fs.rename(file,trash);moved.push({file,trash});
                await db.query('DELETE FROM storage.objects WHERE bucket_id=$1 AND name=$2',[bucket,name]);output.push({name});
            }
            await db.query('COMMIT');committed=true;for(const entry of moved)await fs.unlink(entry.trash);return output;
        }catch(e){if(db)await db.query('ROLLBACK').catch(()=>{});if(!committed)for(const entry of moved.reverse())await fs.rename(entry.trash,entry.file);throw e;}
        finally{db?.release();release();}
    }
    async function handle(req,res,url,body,admin) {
        const suffix=url.pathname.slice('/storage/v1/'.length),segments=suffix.split('/').map(decodeURIComponent),method=req.method;
        const reply=(status,value)=>{res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(value));};
        if(segments[0]==='bucket'){
            if(!admin)throw problem(403,'Private storage operation');
            if(method==='GET') {const row=(await pool.query('SELECT * FROM storage.buckets WHERE id=$1',[segments[1]])).rows[0];if(!row)throw problem(404,'Bucket not found');return reply(200,row);}
            const value=JSON.parse(body.toString()),id=segments[1]||value.id||value.name;
            objectKey(id,'bucket-check');if(value.public===true)throw problem(400,'Local buckets are private');
            if(method==='POST')await pool.query('INSERT INTO storage.buckets(id,name,public,file_size_limit,allowed_mime_types) VALUES($1,$1,false,$2,$3)',[id,value.file_size_limit||64*1024**2,value.allowed_mime_types||null]);
            else if(method==='PUT')await pool.query('UPDATE storage.buckets SET public=false,file_size_limit=$2,allowed_mime_types=$3 WHERE id=$1',[id,value.file_size_limit||64*1024**2,value.allowed_mime_types||null]);
            else throw problem(405,'Unsupported bucket method');
            return reply(200,{name:id});
        }
        if(segments[0]!=='object')throw problem(404,'Storage operation unavailable');
        let operation='object',start=1;
        if(['sign','upload','info','authenticated','public'].includes(segments[1])){operation=segments[1];start=2;}
        if(operation==='upload'&&segments[2]==='sign'){operation='upload-sign';start=3;}
        const bucket=segments[start],name=segments.slice(start+1).join('/');
        if(method==='DELETE') {if(!admin)throw problem(403,'Private storage operation');return reply(200,await remove(bucket,JSON.parse(body.toString()).prefixes));}
        objectKey(bucket,name);
        if(operation==='sign'&&method==='POST'){
            if(!admin)throw problem(403,'Private signing operation');await read(bucket,name);
            const expires=Number(JSON.parse(body.toString()).expiresIn);if(!Number.isSafeInteger(expires)||expires<1||expires>365*24*3600)throw problem(400,'Expiry must be between 1 second and the existing one-year photo-header lifetime');
            return reply(200,{signedURL:'/object/sign/'+bucket+'/'+name+'?token='+sign(c,{op:'read',bucket,name},expires)});
        }
        if(operation==='upload-sign'&&method==='POST'){
            if(!admin)throw problem(403,'Private signing operation');
            return reply(200,{url:'/object/upload/sign/'+bucket+'/'+name+'?token='+sign(c,{op:'upload',bucket,name,upsert:req.headers['x-upsert']==='true'},120)});
        }
        let capability;
        if(!admin){capability=verify(c,url.searchParams.get('token'));if(capability.bucket!==bucket||capability.name!==name||capability.op!==(method==='GET'?'read':'upload'))throw problem(403,'Capability scope differs');}
        if(method==='GET'){
            const stored=await read(bucket,name);
            res.writeHead(200,{'content-type':stored.metadata.mimetype||'application/octet-stream','content-length':stored.bytes.length,'cache-control':'private, no-store','x-content-type-options':'nosniff','x-checksum-sha256':stored.metadata.sha256});return res.end(stored.bytes);
        }
        if(['POST','PUT'].includes(method)){
            let bytes=body,type=String(req.headers['content-type']||'application/octet-stream');
            if(type.startsWith('multipart/form-data')){
                const form=await new Request('http://127.0.0.1/upload',{method:'POST',body,headers:{'content-type':type}}).formData();
                const file=[...form.values()].find(value=>typeof value!=='string');if(!file)throw problem(400,'Upload file required');
                bytes=Buffer.from(await file.arrayBuffer());type=file.type;
            }
            return reply(200,await upload(bucket,name,bytes,type.split(';')[0],admin?req.headers['x-upsert']==='true':capability?.upsert===true));
        }
        throw problem(405,'Unsupported object method');
    }
    return {read,upload,remove,handle,root};
}
