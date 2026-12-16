import {createCipheriv,createDecipheriv,createHash,hkdfSync,randomBytes} from 'node:crypto';
import {gzipSync,gunzipSync} from 'node:zlib';
import {existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {isAbsolute,join} from 'node:path';
import assert from 'node:assert/strict';
import {RESTORED_PROJECT} from './veo-restored-baseline.mjs';
import {verifyShardKeyBackup} from './veo-local-recovery.mjs';
import {SHARD_OWNER} from '../../src/lib/veo-shard-history.mjs';

const sha=b=>createHash('sha256').update(b).digest('hex');
const dir=()=>{
    assert(process.platform==='win32' && isAbsolute(process.env.LOCALAPPDATA));
    return join(process.env.LOCALAPPDATA,'VEO-Recovery',RESTORED_PROJECT);
};
let verifiedKey;
function backupKey(){
    const key=Buffer.from(process.env.VEO_SHARD_02_DATA_KEY,'base64url');
    if(!verifiedKey?.equals(key)){
        verifyShardKeyBackup(key,SHARD_OWNER);
        verifiedKey=Buffer.from(key);
    }
    return hkdfSync('sha256',key,SHARD_OWNER,'veo-offload-recovery-v1',32);
}
export function readHandoffBackup(hash,key=backupKey()){
    assert(/^[0-9a-f]{64}$/.test(hash));
    const data=readFileSync(join(dir(),hash+'.history'));
    const decipher=createDecipheriv('aes-256-gcm',key,data.subarray(0,12));
    decipher.setAAD(Buffer.from(hash));
    decipher.setAuthTag(data.subarray(12,28));
    const raw=gunzipSync(Buffer.concat([decipher.update(data.subarray(28)),decipher.final()]),{maxOutputLength:64000000});
    assert.equal(sha(raw),hash);
    return JSON.parse(raw.toString('utf8'));
}
export function backupHistory(records){
    const key=backupKey();
    const raw=Buffer.from(JSON.stringify(records));
    assert(raw.length<=64000000);
    const hash=sha(raw);
    mkdirSync(dir(),{recursive:true});
    const path=join(dir(),hash+'.history');
    if(!existsSync(path)){
        const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,iv);
        cipher.setAAD(Buffer.from(hash));
        const data=Buffer.concat([cipher.update(gzipSync(raw)),cipher.final()]);
        writeFileSync(path,Buffer.concat([iv,cipher.getAuthTag(),data]),{flag:'wx',flush:true});
    }
    return {hash,restored:readHandoffBackup(hash,key)};
}
