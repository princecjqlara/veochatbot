import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync,readFileSync,writeFileSync,existsSync} from 'node:fs';
import {join,isAbsolute} from 'node:path';
import {restoreArchive,sha256} from '../../src/lib/veo-event-archive-codec.mjs';
import {RESTORED_PROJECT} from './veo-restored-baseline.mjs';

// No raw payloads, keys or secrets in command arguments, logs or files.
// Only the current Windows account can open the independent local copy.
function protect(data,operation){
    assert(['Protect','Unprotect'].includes(operation));
    const program=`$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Security
$bytes=[Convert]::FromBase64String([Console]::In.ReadToEnd())
$result=[System.Security.Cryptography.ProtectedData]::${operation}($bytes,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser)
[Console]::Out.Write([Convert]::ToBase64String($result))`;
    const out=execFileSync(join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),
        ['-NonInteractive','-NoProfile','-Command',program],{input:data.toString('base64'),
        windowsHide:true,timeout:60000,encoding:'utf8',maxBuffer:2*1024*1024,stdio:['pipe','pipe','pipe']});
    assert(out.length);
    return Buffer.from(out,'base64');
}
export function checkRecoveryProtection(){
    const trial=Buffer.alloc(262144,53);
    const sealed=protect(trial,'Protect');
    assert(!sealed.equals(trial) && protect(sealed,'Unprotect').equals(trial));
}
// Independent recovery of the server-side shard encryption key. Never replace
// an existing recovery file if a different local key is presented.
export function verifyShardKeyBackup(key,owner){
    assert(Buffer.isBuffer(key) && key.length===32);
    const file=location(owner)+'.key';
    if(!existsSync(file))writeFileSync(file,protect(key,'Protect'),{flag:'wx',flush:true});
    assert(protect(readFileSync(file),'Unprotect').equals(key));
}
function location(id){
    assert(process.platform==='win32' && isAbsolute(process.env.LOCALAPPDATA));
    assert(/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id));
    const folder=join(process.env.LOCALAPPDATA,'VEO-Recovery',RESTORED_PROJECT);
    mkdirSync(folder,{recursive:true});
    return join(folder,id+'.dpapi');
}
export async function readRecovery(id){
    const envelope=JSON.parse(protect(readFileSync(location(id)),'Unprotect').toString('utf8'));
    const {manifest:m,project}=envelope;
    assert(project===RESTORED_PROJECT && m.id===id);
    const bytes=Buffer.from(envelope.contents,'base64');
    assert.equal(sha256(bytes),m.compressed_sha256);
    const {records}=await restoreArchive(bytes,{...m,sha256:m.raw_sha256});
    return {manifest:m,bytes,records};
}
export async function saveRecovery(manifest,bytes){
    const dest=location(manifest.id);
    if(!existsSync(dest)){
        const data=Buffer.from(JSON.stringify({project:RESTORED_PROJECT,manifest,contents:bytes.toString('base64')}));
        writeFileSync(dest,protect(data,'Protect'),{flag:'wx',flush:true});
    }
    const copy=await readRecovery(manifest.id);
    for(const k of ['id','tenant_id','page_id','archive_number','compressed_sha256','raw_sha256','row_count'])
        assert.equal(copy.manifest[k],manifest[k]);
    assert(copy.bytes.equals(bytes));
    return copy.records;
}
