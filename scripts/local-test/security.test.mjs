import { describe,it,expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { objectKey } from './files.mjs';
import { sign,verify } from './common.mjs';

describe('isolated pilot boundaries',()=>{
    it('blocks fetch and raw socket transports before connecting to integrations',()=>{
        const code="const a=require('node:assert/strict');const net=require('node:net'),tls=require('node:tls');a.throws(()=>net.connect({port:443,host:'graph.facebook.com'}),{code:'LOCAL_TEST_EGRESS_BLOCKED'});a.throws(()=>tls.connect(443,'api.telegram.org'),{code:'LOCAL_TEST_EGRESS_BLOCKED'});Promise.all(['https://graph.facebook.com','https://api.telegram.org','https://mail.example.test','https://api.openai.com'].map(url=>a.rejects(fetch(url),{code:'LOCAL_TEST_EGRESS_BLOCKED'}))).then(()=>process.stdout.write('blocked'));";
        const result=spawnSync(process.execPath,['--require',path.resolve('scripts/local-test/egress-guard.cjs'),'-e',code],{windowsHide:true,encoding:'utf8',timeout:5000});
        expect(result.status).toBe(0);expect(result.stdout).toBe('blocked');
    });
    it('rejects traversal and Windows alternate paths before deriving an object name',()=>{
        for(const name of ['../secret','a/../../b','a\\..\\b','D:/secret','a:b','a//b','%2e%2e/secret','a\0b'])expect(()=>objectKey('receipts',name)).toThrow();
        expect(objectKey('receipts','tenant/page/photo.png')).toMatch(/^[a-f0-9]{64}$/);
    });
    it('binds expiring capabilities to the local instance and detects tampering',()=>{
        const c={instance:'test-a',storageSecret:'random-test-secret'};
        const token=sign(c,{op:'read',bucket:'receipts',name:'a.png'},60);
        expect(verify(c,token).name).toBe('a.png');expect(()=>verify({...c,instance:'test-b'},token)).toThrow();
        expect(()=>verify(c,token+'extra')).toThrow();expect(()=>verify(c,sign(c,{op:'read'},-1))).toThrow();
    });
});
