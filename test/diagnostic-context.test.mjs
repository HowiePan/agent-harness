import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,mkdir,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {makeFixture,startRun,feature,dispatchAndBind,recordResult,command} from './test-support.mjs';
import {digestJson,sha256} from '../src/common/canonical.mjs';
import {captureWorkspace} from '../src/common/workspace-snapshot.mjs';
import {prepareDiagnosticContext} from '../src/application/diagnostic-context.mjs';
import {prepareImplementationEvidenceInputs} from '../src/application/implementation-evidence-inputs.mjs';
import {validateContinuousExecution} from '../src/common/continuous-execution.mjs';
const setup=async t=>{
 const f=await makeFixture({policy:{continuousExecution:validateContinuousExecution({version:'continuous-execution/1'})}});t.after(f.cleanup);
 await mkdir(resolve(f.workspace,'src'));await writeFile(resolve(f.workspace,'src/owner.mjs'),'source');
 await startRun(f,{features:[feature('owner',{stage:'implementation'},{logicalRoot:'owner',allowedPaths:['src']})]});
 const d=await dispatchAndBind(f,'run');
 await recordResult(f,'run',d.dispatch,{status:'blocked',summary:'Missing historic input.',changedFiles:[],failureClass:'missing-inputs',blocker:{kind:'prerequisite',summary:'Exact old checkpoint missing.'}});
 await f.harness.scheduleInterruptionReview(f.projectId,'run','owner','review');return f;
};
for(const explicit of [false,true])test(`diagnostic Dispatch carries exact blocker and sequential source inventory (${explicit?'explicit':'selected'})`,async t=>{
 const f=await setup(t);const state=await f.harness.authorityStore.read(f.projectId,'run');
 const diagnostic=state.features.find(f=>f.kind==='execution-diagnostic');
 const scheduled=await f.harness.dispatch(f.projectId,'run',{...(explicit?{candidateFeatureIds:[diagnostic.id]}:{}),maxConcurrency:1,runtimePluginId:'test-runtime'},command(state));
 const ref=scheduled.result.dispatches[0].packet.execution.diagnosticContext;
 const bytes=await readFile(ref.path);assert.equal(bytes.length,ref.size);assert.equal(sha256(bytes),ref.sha256);
 const context=JSON.parse(bytes);const original=JSON.parse(await readFile(context.originalSubmission.path));
 assert.equal(original.result.blocker.summary,'Exact old checkpoint missing.');assert.equal(context.sourceSubmissionId,original.submissionId);
 const files=[];for(const part of context.sourceInventory.parts){const bytes=await readFile(part.path);assert.equal(sha256(bytes),part.sha256);files.push(...JSON.parse(bytes).files);}
 assert.equal(digestJson(files),state.sourceDigest);assert.equal(ref.completionCredit,false);
 const snapshot=await captureWorkspace(f.workspace);
 await assert.rejects(prepareDiagnosticContext({state,feature:diagnostic,snapshot:{...snapshot,files:[]},evidenceStore:f.harness.evidenceStore}),{code:'DIAGNOSTIC_CONTEXT_SOURCE_DRIFT'});
});
test('resumed owner receives prior failure context without re-certifying it or redoing original development',async t=>{
 const f=await setup(t),state=await f.harness.authorityStore.read(f.projectId,'run');
 const owner=state.features.find(f=>f.id==='owner');owner.metadata.deliveryBatch={};state.metadata.completionCarryover={priorRunId:'prior'};
 const refs=await prepareImplementationEvidenceInputs({state,feature:owner,evidenceStore:f.harness.evidenceStore,authorityStore:f.harness.authorityStore});
 const ref=refs.find(r=>r.kind==='interruption-history-input');assert(ref);
 const context=JSON.parse(await readFile(ref.path));assert.equal(context.completionCredit,false);assert.equal(context.originalResult.status,'blocked');
 assert.match(context.instructions,/baseline applicability/);
});
