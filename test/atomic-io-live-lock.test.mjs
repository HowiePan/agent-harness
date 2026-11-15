import test from 'node:test';
import assert from 'node:assert/strict';
import {utimes,readFile,readdir} from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import {createHash} from 'node:crypto';
import {resolve} from 'node:path';
import {makeFixture} from './test-support.mjs';
import {withDirectoryLock,atomicWriteJson} from '../src/kernel/atomic-io.mjs';
import {digestJson} from '../src/common/canonical.mjs';

test('elapsed lock age never evicts an observed live owner',async t=>{
 const f=await makeFixture();t.after(f.cleanup);const path=resolve(f.dataRoot,'live-operation.lock');
 await withDirectoryLock(path,async()=>{
   await utimes(path,new Date(0),new Date(0));
   await assert.rejects(withDirectoryLock(path,()=>assert.fail('live lock was stolen'),{root:f.dataRoot,staleMs:1,timeoutMs:10,pollMs:2}),{code:'AUTHORITY_LOCK_TIMEOUT'});
   assert.equal(JSON.parse(await readFile(resolve(path,'owner.json'),'utf8')).pid,process.pid);
 },{root:f.dataRoot});
});

test('large atomic JSON writes exact canonical bytes and rolls back a late serialization failure', async t => {
 const f=await makeFixture();t.after(f.cleanup);
 const path=resolve(f.dataRoot,'large-record.json');
 const value={records:Array(72).fill({text:'证据😀\\\"'.repeat(65536)})};
 await atomicWriteJson(path,value,{root:f.dataRoot});
 const digest=createHash('sha256');let size=0;
 for await (const chunk of createReadStream(path)){size+=chunk.length;digest.update(chunk);}
 // Strip the persisted newline using an independent streamed digest of bytes.
 const expected=createHash('sha256');
 const {canonicalChunks}=await import('../src/common/canonical.mjs');
 for(const chunk of canonicalChunks(value))expected.update(chunk);expected.update('\n');
 assert.equal(digest.digest('hex'),expected.digest('hex'));
 assert.ok(size>60*1024*1024);
 await atomicWriteJson(path,{original:true},{root:f.dataRoot});
 await assert.rejects(atomicWriteJson(path,{a:'x'.repeat(131072),z:undefined},{root:f.dataRoot}));
 assert.equal(await readFile(path,'utf8'),'{"original":true}\n');
 assert.ok(!(await readdir(f.dataRoot)).some(name=>name.endsWith('.tmp')));
 assert.equal(digestJson(JSON.parse(await readFile(path,'utf8'))),digestJson({original:true}));
});
