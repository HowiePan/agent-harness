import test from 'node:test';
import assert from 'node:assert/strict';
import {utimes,readFile,readdir} from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import {createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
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

test('Windows replacement tolerates a short reader lock and preserves the old JSON on a persistent lock',
 {skip:process.platform!=='win32',timeout:15_000},async t=>{
 const f=await makeFixture();t.after(f.cleanup);
 const file=resolve(f.dataRoot,'locked-record.json'),options={root:f.dataRoot};
 await atomicWriteJson(file,{revision:1},options);
 const reader=spawn('powershell.exe',['-NoProfile','-NonInteractive','-Command',[
   '$ErrorActionPreference = "Stop"',
   '$stream = [System.IO.File]::Open($env:HARNESS_TEST_LOCKED_RECORD, "Open", "Read", "Read")',
   'try { [Console]::WriteLine("ready"); [void][Console]::ReadLine() } finally { $stream.Dispose() }',
 ].join('\n')],{windowsHide:true,env:{...process.env,HARNESS_TEST_LOCKED_RECORD:file},
   stdio:['pipe','pipe','inherit'],signal:t.signal});
 const exited=once(reader,'exit');
 try {
   const ready=await Promise.race([once(reader.stdout,'data'),exited.then(()=>[])]);
   assert.equal(ready[0]?.toString().trim(),'ready');
   await assert.rejects(atomicWriteJson(file,{revision:2},options),
     error=>error.syscall==='rename'&&['EPERM','EACCES','EBUSY'].includes(error.code));
   assert.deepEqual(JSON.parse(await readFile(file,'utf8')),{revision:1});
   assert.ok(!(await readdir(f.dataRoot)).some(name=>name.endsWith('.tmp')));

   const waitForReplace=atomicWriteJson(file,{revision:2},options).then(()=>null,error=>error);
   const deadline=Date.now()+1000;
   let temporary;
   while(!temporary&&Date.now()<deadline){
     temporary=(await readdir(f.dataRoot)).find(name=>name.startsWith('locked-record.json.')&&name.endsWith('.tmp'));
     if(!temporary)await delay(10);
   }
   assert.ok(temporary,'replacement must prepare the temporary file while the reader holds the lock');
   await delay(150);
   assert.ok((await readdir(f.dataRoot)).includes(temporary),'replacement must retain its prepared file while waiting');
   assert.deepEqual(JSON.parse(await readFile(file,'utf8')),{revision:1});
   reader.stdin.end('\n');
   assert.equal((await exited)[0],0);
   assert.equal(await waitForReplace,null);
   assert.deepEqual(JSON.parse(await readFile(file,'utf8')),{revision:2});
   assert.ok(!(await readdir(f.dataRoot)).some(name=>name.endsWith('.tmp')));
 } finally {
   if(!reader.stdin.writableEnded)reader.stdin.end('\n');
   await exited;
 }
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
