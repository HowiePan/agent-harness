import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdir,writeFile,readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {makeFixture,startRun,feature,dispatchAndBind,recordResult,command} from './test-support.mjs';
import {sha256,digestJson} from '../src/common/canonical.mjs';
import {validateContinuousExecution,executionProblemId} from '../src/common/continuous-execution.mjs';
import {featureContractDigest} from '../src/common/interruption-contract.mjs';
import {inspectDependencyRepair,completeDependencyRepairs,previewDependencyRepairs,readDependencyRepairCarryoverHistory} from '../src/kernel/dependency-repair.mjs';
import {carryInterventions} from '../src/kernel/intervention.mjs';
import {prepareImplementationEvidenceInputs} from '../src/application/implementation-evidence-inputs.mjs';
import {completionCarryoverDigest,createCompletionCarryoverPlan} from '../src/kernel/completion-carryover.mjs';
import {captureWorkspace} from '../src/common/workspace-snapshot.mjs';
import {selectBlockedResumeFeature} from '../src/application/lifecycle-resume.mjs';
import {applyPendingInterruptionReviews,hasPendingIntervention,preparePendingDependencyRepair,reviewableInterruptions} from '../src/application/interruption-review.mjs';
import {applyContinuousPolicyMigration,sealContinuousPolicyMigrationBaseline} from '../src/application/continuous-policy-migration.mjs';

const setup=async (t,{sibling=false,mixed=false,explicit=false,independent=false,protectedBlocker=false,upstream=false,transitive=false,configuration}={})=>{
 const f=await makeFixture({policy:{continuousExecution:validateContinuousExecution({version:'continuous-execution/1'}),
   projectFilePolicy:{version:'project-files/1',mode:'project-owned',roots:['src','tests'],protectedPaths:['.git']}}});t.after(f.cleanup);
 await mkdir(resolve(f.workspace,'src'));await writeFile(resolve(f.workspace,'src/owner.mjs'),'export const leak=true;');
 if(configuration)await writeFile(resolve(f.workspace,'harness.json'),JSON.stringify(configuration));
 if(upstream||transitive)await writeFile(resolve(f.workspace,'src/upstream.mjs'),'export const available=false;');
 await startRun(f,{features:[...(independent?[feature('deferred',{stage:'implementation'},{dependsOn:['consumer']})]:[]),
   ...(upstream||transitive?[feature('upstream',{stage:'implementation'},{allowedPaths:['src']})]:[]),
   feature('owner',{stage:'implementation'},{allowedPaths:explicit?['tests']:['src'],dependsOn:upstream||transitive?['upstream']:[]}),
   ...(sibling?[feature('sibling',{stage:'implementation'},{dependsOn:['owner'],allowedPaths:['tests']})]:[]),
   ...(independent?[feature('independent',{stage:'implementation'})]:[]),
   feature('consumer',{stage:'implementation'},{dependsOn:['owner'],allowedPaths:['tests']})]});
 let d=await dispatchAndBind(f,'run');await recordResult(f,'run',d.dispatch);
 if(upstream||transitive){d=await dispatchAndBind(f,'run');await recordResult(f,'run',d.dispatch);}
 if(sibling||independent){d=await dispatchAndBind(f,'run');await recordResult(f,'run',d.dispatch);}
 d=await dispatchAndBind(f,'run');
 let earlierAttemptId;
 if(protectedBlocker&&independent){
   const {state}=await recordResult(f,'run',d.dispatch,{status:'blocked',summary:'The first consumer attempt cannot access its prerequisite.',
     changedFiles:[],failureClass:'scope-blocker',blocker:{kind:'scope',summary:'The current writer cannot grant this input.'}});
   earlierAttemptId=state.features.find(item=>item.id==='consumer').submissionId;
   await f.harness.kernel.reopenFeature(f.projectId,'run',{featureId:'consumer',reason:'Try the available bounded alternative.'},command(state));
   d=await dispatchAndBind(f,'run');
 }
 await recordResult(f,'run',d.dispatch,{status:'blocked',summary:'Public consumer reproduces defect.',changedFiles:[],
   failureClass:mixed?'external-prerequisite':'scope-blocker',blocker:mixed?{kind:'external',summary:'Historical input absent; owner script also broken.'}:{kind:'scope',summary:'Production repair belongs to declared dependency.',repairCandidatePaths:['src/owner.mjs']}});
 const repairPath=transitive?'src/upstream.mjs':'src/owner.mjs';
 if(transitive){
   const blocked=await f.harness.authorityStore.read(f.projectId,'run');
   const proposal={id:'historical',projectId:f.projectId,disposition:'project-owned',dependsOn:[],contracts:['Historical contract']};
   const inherited={proposalId:proposal.id,originRunId:'original-run',featureId:'original-owner',
     proposalDigest:digestJson(proposal),submissionId:'original-submission'};
   await f.harness.authorityStore.transact(f.projectId,'run',{expectedRevision:blocked.revision,commandId:'fixture-plan',payload:{}},
     state=>{state.metadata.approvedPlan={typedPlan:{proposedFeatures:[proposal]},
       amendmentBaseline:{completedProposals:[inherited]}};});
 }
 await f.harness.scheduleInterruptionReview(f.projectId,'run','consumer','review');d=await dispatchAndBind(f,'run');
 const spec=d.dispatch.featureSnapshot.metadata.intervention;
 const owner=(await f.harness.authorityStore.read(f.projectId,'run')).features.find(f=>f.id===(transitive?'upstream':'owner'));
 const protectedContract = protectedBlocker && {
   version: 'contract-applicability/1',
   criteria: [{ index: 0, criterion: 'consumer accepted', interpretation: 'Requires a separate protected input.',
     applicability: 'contract-change', evidencePaths: ['src/owner.mjs'] }],
   alternatives: [
     { actionId: 'owner-route', state: 'remaining', reason: 'The existing owner can repair its route.', attemptSubmissionIds: [] },
     { actionId: 'historical', state: 'protected', reason: 'The original consumer cannot grant this input.',
       attemptSubmissionIds: [spec.sourceSubmissionId,...(earlierAttemptId?[earlierAttemptId]:[])] },
   ],
   escalation: { requiredDecision: 'Authorize the protected input.', missingInputs: ['Original historical pack.'], nextAction: 'Bind the original pack.' },
 };
 await recordResult(f,'run',d.dispatch,{status:'completed',summary:'Current source-bound diagnosis.',changedFiles:[],
   ...(mixed?{deliveryPrerequisites:[{id:'owner-route',summary:'Repair proof selector.',affectedPaths:[repairPath],evidence:[repairPath],classification:'delivery-prerequisite',reason:'Existing dependency defect.'},
     {id:'historical',summary:'Bind exact historical input.',affectedPaths:['tests/historical.json'],evidence:[repairPath],classification:'delivery-prerequisite',reason:'Missing certified inputs.'}]}:{}),outputs:{diagnosis:{schemaId:'execution-diagnosis-v1',evidenceRefs:[repairPath],value:{
   sourceSubmissionId:spec.sourceSubmissionId,contractDigest:spec.contractDigest,conclusion:protectedBlocker?'contract-change':'external-prerequisite',reason:'Existing dependency must repair the public defect; original contract retained.',
   evidence:[{path:repairPath,sha256:sha256(await readFile(resolve(f.workspace,repairPath)))}],repairPaths:mixed?[]:['src/owner.mjs'],
   ...(explicit?{resolutionActions:[{id:'owner-route',kind:'dependency-repair',summary:'Repair existing dependency.',paths:[repairPath],ownerFeatureId:owner.id,ownerContractDigest:featureContractDigest(owner)},
     protectedBlocker ? {id:'historical',kind:'blocked',summary:'Bind the protected input.',paths:[]}
       : {id:'historical',kind:'input-discovery',summary:'Find historical input.',paths:[],discovery:{status:'pending',catalogs:[],inputs:[]}}]}:{}),
   ...(protectedBlocker ? {contractReview:protectedContract} : {}),
   remainingWork:[{work:'Dependency and receiver revalidation',existingImplementation:'Independent receiver reproduces defect.',remainingDevelopment:'Repair dependency then rerun original receiver.',verification:'Fresh complete original checks.',unknowns:[{question:'Dependency correction?',classification:'external-prerequisite',action:'Return to existing dependency.',verification:'Fresh dependency and receiver checks.',unitsIncluded:false}],units:3}]}}}});
 return {...f,reviewId:d.dispatch.featureId,state:await f.harness.authorityStore.read(f.projectId,'run')};
};

test('diagnosis can return an exact transitive dependency and list inherited owners without dispatching them', async t => {
 const {harness,projectId,state,reviewId} = await setup(t,{mixed:true,explicit:true,transitive:true});
 const subject=state.features.find(item=>item.id===reviewId).metadata.intervention.subject;
 assert.deepEqual(subject.dependencies.map(item=>[item.id,item.direct]),[['owner',true],['upstream',false]]);
 const [historical]=subject.approvedProposals;
 assert.equal(historical.id,'historical');
 assert.equal(historical.inheritedCompletion.submissionId,'original-submission');
 assert.deepEqual(historical.contracts,['Historical contract']);

 const unrelated=structuredClone(state);
 unrelated.features.find(item=>item.id==='owner').dependsOn=[];
 assert.equal(inspectDependencyRepair(unrelated,reviewId),null);
 const inherited=structuredClone(state);
 const action=inherited.submissions.at(-1).result.outputs.diagnosis.value.resolutionActions[0];
 action.ownerFeatureId=historical.inheritedCompletion.featureId;
 action.ownerContractDigest=historical.inheritedCompletion.proposalDigest;
 assert.equal(inspectDependencyRepair(inherited,reviewId),null);

 assert.equal(inspectDependencyRepair(state,reviewId)?.ownerFeatureId,'upstream');
 const {state:reserved}=await harness.applyInterruptionReview(projectId,'run',reviewId,'transitive-return');
 assert.equal(reserved.features.find(item=>item.id==='upstream').state,'pending');
 assert.equal(reserved.features.find(item=>item.id==='owner').state,'pending');
 assert.equal(reserved.features.find(item=>item.id==='consumer').state,'blocked');
});

test('a blocked repair owner may return upstream while its consumer reservation and previous work remain bound', async t => {
 const f=await setup(t,{upstream:true});
 await f.harness.applyInterruptionReview(f.projectId,'run',f.reviewId,'outer-return');
 const first=await dispatchAndBind(f,'run');
 assert.equal(first.dispatch.featureId,'owner');
 await writeFile(resolve(f.workspace,'src/owner.mjs'),'export const leak=false;');
 const initial=(await recordResult(f,'run',first.dispatch,{status:'blocked',summary:'Owner repair requires upstream readiness.',
   changedFiles:['src/owner.mjs'],failureClass:'scope-blocker',
   blocker:{kind:'scope',summary:'The upstream file belongs to its existing owner.',repairCandidatePaths:['src/upstream.mjs']}})).state;
 const ownerEdit=initial.submissions.at(-1);
 await f.harness.scheduleInterruptionReview(f.projectId,'run','owner','nested-review');
 const {dispatch:diagnostic}=await dispatchAndBind(f,'run');
 const binding=diagnostic.featureSnapshot.metadata.intervention;
 const {state:observed}=await recordResult(f,'run',diagnostic,{status:'completed',summary:'Both pending prerequisites were identified.',
   outputs:{diagnosis:{schemaId:'execution-diagnosis-v1',evidenceRefs:['src/upstream.mjs'],value:{
     sourceSubmissionId:binding.sourceSubmissionId,contractDigest:binding.contractDigest,conclusion:'external-prerequisite',
     reason:'Repair upstream first. Preserve the independently unavailable output binding.',repairPaths:[],
     evidence:[{path:'src/upstream.mjs',sha256:sha256(await readFile(resolve(f.workspace,'src/upstream.mjs')))}],
     resolutionActions:[{id:'upstream-route',kind:'dependency-repair',summary:'Repair the upstream route.',paths:['src/upstream.mjs'],
       ownerFeatureId:'upstream',ownerContractDigest:featureContractDigest(initial.features.find(item=>item.id==='upstream'))},
     {id:'external-output',kind:'blocked',summary:'Supply the output binding.',paths:[]}],
     remainingWork:[{work:'Upstream route and external output',existingImplementation:'The owner edit is retained.',
       remainingDevelopment:'Repair the upstream route and later bind outputs.',verification:'Fresh original checks.',units:2,
       unknowns:[{question:'Which effective output binding is available?',classification:'external-prerequisite',actionId:'external-output',
         action:'Bind outputs.',verification:'Verify the current Host output binding.',unitsIncluded:false}]}],
     contractReview:{version:'contract-applicability/1',criteria:[{index:0,criterion:'owner accepted',interpretation:'Keep the original check.',
       applicability:'applicable',evidencePaths:['src/upstream.mjs']}],alternatives:[
       {actionId:'upstream-route',state:'remaining',reason:'The declared dependency can repair its own path.',attemptSubmissionIds:[]},
       {actionId:'external-output',state:'unavailable',reason:'The Host owns artifact transport.',attemptSubmissionIds:[]}],
       escalation:{requiredDecision:'Bind the output.',missingInputs:['Host binding'],nextAction:'Bind the existing check.'}},
   }}}});
 const reviewId=diagnostic.featureId;
 assert.equal(inspectDependencyRepair(observed,reviewId)?.ownerFeatureId,'upstream');
 const unrelated=structuredClone(observed);
 unrelated.metadata.dependencyRepairs[0].ownerFeatureId='unrelated';
 assert.equal(inspectDependencyRepair(unrelated,reviewId),null);
 const {state:reserved}=await f.harness.applyInterruptionReview(f.projectId,'run',reviewId,'nested-return');
 assert.deepEqual(reserved.metadata.dependencyRepairs.map(r=>r.status),['pending','pending']);
 assert.deepEqual(reserved.attempts,observed.attempts);
 const {dispatch:upstream}=await dispatchAndBind(f,'run');
 assert.equal(upstream.featureId,'upstream');
 await writeFile(resolve(f.workspace,'src/upstream.mjs'),'export const available=true;');
 let {state:partial}=await recordResult(f,'run',upstream,{status:'failed',summary:'The repair is retained while correcting the handoff.',
   changedFiles:['src/upstream.mjs'],failureClass:'runtime-contract',blocker:{kind:'runtime-contract',summary:'Correct the handoff.'}});
 const upstreamEdit=partial.submissions.at(-1);
 await f.harness.kernel.reopenFeature(f.projectId,'run',{featureId:'upstream',reason:'Correct the handoff.'},command(partial));
 const fixtureAttempt=await dispatchAndBind(f,'run');
 await writeFile(resolve(f.workspace,'src/upstream-fixture.mjs'),'export const fixture=true;');
 ({state:partial}=await recordResult(f,'run',fixtureAttempt.dispatch,{status:'failed',summary:'The corrected check fixture is retained.',
   changedFiles:['src/upstream-fixture.mjs'],failureClass:'runtime-contract',blocker:{kind:'runtime-contract',summary:'Recheck the handoff.'}}));
 await f.harness.kernel.reopenFeature(f.projectId,'run',{featureId:'upstream',reason:'Recheck the handoff.'},command(partial));
 const accepted=await dispatchAndBind(f,'run');
 const {state:fixed}=await recordResult(f,'run',accepted.dispatch,{status:'completed',summary:'Upstream verified.'});
 assert.deepEqual(fixed.metadata.dependencyRepairs.map(r=>r.status),['pending','completed']);
 assert.deepEqual(fixed.metadata.dependencyRepairs[1].implementationSubmissionIds,[upstreamEdit.submissionId]);
 assert.equal(fixed.features.find(item=>item.id==='owner').state,'blocked');
 assert.equal(fixed.features.find(item=>item.id==='consumer').state,'blocked');
 await f.harness.kernel.reopenFeature(f.projectId,'run',{featureId:'owner',reason:'External output verified independently.'},command(fixed));
 const {dispatch:owner}=await dispatchAndBind(f,'run');
 assert.equal(owner.featureId,'owner');
 const {state:done}=await recordResult(f,'run',owner,{status:'completed',summary:'Owner verified.'});
 assert.deepEqual(done.metadata.dependencyRepairs.map(r=>r.status),['completed','completed']);
 assert.deepEqual(done.metadata.dependencyRepairs[0].implementationSubmissionIds,[ownerEdit.submissionId]);
 assert.equal(done.features.find(item=>item.id==='consumer').state,'pending');
});

test('a protected contract remainder permits exact dependency repair and keeps the original consumer blocked', async t => {
 const f = await setup(t, { explicit: true, protectedBlocker: true });
 const { state: before, reviewId } = f;
 const candidate = inspectDependencyRepair(before, reviewId);
 assert.equal(candidate.ownerFeatureId, 'owner');
 assert.equal(candidate.protectedRemainder, true);
 assert(candidate.unresolvedPrerequisites.some(item => item.id === 'historical'));
 const { state: reserved } = await f.harness.applyInterruptionReview(f.projectId, 'run', reviewId, 'protected-return');
 assert.equal(reserved.features.find(item => item.id === 'owner').state, 'pending');
 assert.equal(reserved.features.find(item => item.id === 'consumer').state, 'blocked');
 assert.deepEqual(reserved.attempts, before.attempts);
 assert.deepEqual(reserved.features.map(featureContractDigest), before.features.map(featureContractDigest));
 const assessment = reserved.decisions.find(item => item.reviewSubmissionId === candidate.reviewSubmissionId);
 assert.equal(assessment.assessment.dependencyRepairActionId, 'owner-route');
 assert.equal(assessment.assessment.contractReviewVerified, true);
 const { dispatch } = await dispatchAndBind(f, 'run');
 assert.equal(dispatch.featureId, 'owner');
 await writeFile(resolve(f.workspace, 'src/owner.mjs'), 'export const leak = false;');
 const { state: completed } = await recordResult(f, 'run', dispatch, {
   status: 'completed', summary: 'Repaired the existing route.', changedFiles: ['src/owner.mjs'],
 });
 assert.equal(completed.metadata.dependencyRepairs[0].status, 'completed');
 assert.equal(completed.features.find(item => item.id === 'consumer').state, 'blocked');
 assert.equal(reviewableInterruptions(completed)[0].feature.id, 'consumer');
});

test('source-bound dependency return preserves contracts/history/budgets and requires new implementation before consumer continuation',async t=>{
 const f=await setup(t),before=f.state,contracts=before.features.map(featureContractDigest),attempts=digestJson(before.attempts);
 const selected=inspectDependencyRepair(before,f.reviewId);assert.equal(selected.ownerFeatureId,'owner');
 let s=(await f.harness.applyInterruptionReview(f.projectId,'run',f.reviewId,'return')).state;
 assert.equal(s.features[0].state,'pending');assert.equal(s.features[1].state,'blocked');
 assert.deepEqual(s.features.map(featureContractDigest),contracts);assert.equal(digestJson(s.attempts),attempts);
 assert.equal(s.metadata.dependencyRepairs.length,1);assert.equal(inspectDependencyRepair(s,f.reviewId),null);
 const replay=await f.harness.kernel.requestDependencyRepair(f.projectId,'run',{reviewFeatureId:f.reviewId,candidate:selected},
   {commandId:'return.dependency-return'});assert.equal(replay.reused,true);
 const refs=await prepareImplementationEvidenceInputs({state:s,feature:s.features[0],authorityStore:f.harness.authorityStore,evidenceStore:f.harness.evidenceStore});
 assert.equal(refs.length,1);const input=JSON.parse(await readFile(refs[0].path,'utf8'));
 assert.equal(input.kind,'dependency-repair-input');assert.equal(input.completionCredit,false);
 const d=await dispatchAndBind(f,'run');assert.equal(d.dispatch.featureId,'owner');
 await assert.rejects(recordResult(f,'run',d.dispatch),{code:'DEPENDENCY_REPAIR_COMPLETION_INVALID'});
 await writeFile(resolve(f.workspace,'src/owner.mjs'),'export const leak=false;');
 s=(await recordResult(f,'run',d.dispatch,{status:'completed',summary:'Fixed production defect.',changedFiles:['src/owner.mjs']})).state;
 assert.equal(s.features[1].state,'pending');assert.equal(s.metadata.dependencyRepairs[0].status,'completed');
 assert.equal(s.submissions.filter(x=>x.featureId==='owner').length,2);
 assert.equal(digestJson(s.attempts),attempts);assert.match(s.features[1].reopenReason,/fresh original verification/);
 assert.equal((await dispatchAndBind(f,'run')).dispatch.featureId,'consumer');
});

test('the same typed request cannot reopen an accepted owner at the same source',async t=>{
 const f=await setup(t,{mixed:true,explicit:true}),state=f.state;
 const candidate=inspectDependencyRepair(state,f.reviewId),owner=state.features.find(item=>item.id==='owner');
 assert(candidate);
 state.metadata.dependencyRepairs=[{...candidate,status:'completed',reviewSubmissionId:'prior-review',repairSubmissionId:owner.submissionId}];
 assert.equal(inspectDependencyRepair(state,f.reviewId),null);
 const previous=state.submissions.find(item=>item.submissionId===owner.submissionId);
 previous.outputSourceDigest='1'.repeat(64);
 assert.equal(inspectDependencyRepair(state,f.reviewId)?.ownerFeatureId,'owner','A different source revision requires a fresh check.');
 previous.outputSourceDigest=candidate.sourceDigest;
 state.metadata.dependencyRepairs[0].sourceSubmissionId='different-consumer-failure';
 assert.equal(inspectDependencyRepair(state,f.reviewId)?.ownerFeatureId,'owner');
 state.metadata.dependencyRepairs[0].sourceSubmissionId=candidate.sourceSubmissionId;
 state.metadata.dependencyRepairs[0].repairPaths=['src/different.mjs'];
 assert.equal(inspectDependencyRepair(state,f.reviewId)?.ownerFeatureId,'owner');
});

for(const sourceDrift of [false,true])test(`a reserved repeat requires fresh exact Host checks, sourceDrift=${sourceDrift}`,async t=>{
 const f=await setup(t,{mixed:true,explicit:true}),state=f.state;
 const owner=state.features.find(item=>item.id==='owner');
 const check={id:'owner-check',command:['node','check.mjs']};
 owner.metadata.deliveryBatch={checks:[check]};
 const prior=state.submissions.find(item=>item.submissionId===owner.submissionId);
 if(sourceDrift)prior.outputSourceDigest='1'.repeat(64);
 const repair={status:'pending',actionId:'owner-route',ownerFeatureId:owner.id,ownerSubmissionId:prior.submissionId,
  ownerContractDigest:featureContractDigest(owner),sourceFeatureId:'consumer',repairPaths:['src/owner.mjs'],sourceDigest:state.sourceDigest,
  sourceSubmissionId:state.submissions.find(item=>item.featureId==='consumer').submissionId,
  sourceContractDigest:featureContractDigest(state.features.find(item=>item.id==='consumer')),
  unresolvedPrerequisites:[{id:'historical'}]};
 const completedRepair={...repair,status:'completed',sourceDigest:prior.outputSourceDigest,repairSubmissionId:prior.submissionId};
 state.metadata.dependencyRepairs=[completedRepair,repair];
 const submission={submissionId:'new-handoff',featureId:owner.id,dispatchId:'new-dispatch',changedFiles:[],evidenceRefs:['result'],
  inputSourceDigest:state.sourceDigest,outputSourceDigest:state.sourceDigest,result:{status:'completed'}};
 const metadata={projectId:state.projectId,runId:state.runId,featureId:owner.id,dispatchId:submission.dispatchId,
  epoch:state.epoch,generation:state.generation,sourceDigest:state.sourceDigest};
 const proof={kind:'delivery-verification-receipt',status:'passed',cacheHit:false,sourceDrift:false,approvedCheck:check,
  sourceBefore:state.sourceDigest,sourceAfter:state.sourceDigest,executorReceipt:{payload:{status:'passed',exitCode:0}}};
 const evidenceStore={read:async ref=>({metadata,bytes:Buffer.from(JSON.stringify(ref==='proof'?proof:{result:submission.result,
  inputSourceDigest:submission.inputSourceDigest,outputSourceDigest:submission.outputSourceDigest,
  runtimeEvidence:{deliveryVerification:[{checkId:check.id,status:'passed',cacheHit:false,evidenceRef:'proof'}]}}))})};
 completedRepair.actionId='different-repair';
 await assert.rejects(previewDependencyRepairs(state,submission,()=>'',evidenceStore),{code:'DEPENDENCY_REPAIR_COMPLETION_INVALID'});
 completedRepair.actionId=repair.actionId;
 await previewDependencyRepairs(state,submission,()=>'',evidenceStore);
 proof.sourceAfter='1'.repeat(64);
 await assert.rejects(completeDependencyRepairs(state,submission,()=>'',evidenceStore),{code:'DEPENDENCY_REPAIR_COMPLETION_INVALID'});
 proof.sourceAfter=submission.outputSourceDigest;
 proof.cacheHit=true;
 await assert.rejects(completeDependencyRepairs(state,submission,()=>'',evidenceStore),{code:'DEPENDENCY_REPAIR_COMPLETION_INVALID'});
 proof.cacheHit=false;
 metadata.dispatchId='unrelated-dispatch';
 await assert.rejects(completeDependencyRepairs(state,submission,()=>'',evidenceStore),{code:'DEPENDENCY_REPAIR_COMPLETION_INVALID'});
 metadata.dispatchId=submission.dispatchId;
 await completeDependencyRepairs(state,submission,()=>'',evidenceStore);
 assert.equal(repair.status,'completed');
 assert.equal(repair.reconciledSubmissionId,prior.submissionId);
 assert.equal(repair.implementationSubmissionIds,undefined);
 assert.equal(state.features.find(item=>item.id==='consumer').state,'blocked');
});

for(const explicit of [false,true])test(`mixed blockers repair the existing dependency before unavailable input; explicit identity=${explicit}`,async t=>{
 const f=await setup(t,{mixed:true,explicit});let reviewId=f.reviewId;
 if(!explicit){
  assert.equal(inspectDependencyRepair(f.state,reviewId),null,'Legacy mixed prose does not grant owner authority.');
  const clarified=(await f.harness.applyInterruptionReview(f.projectId,'run',reviewId,'clarify-mixed')).state;
  assert.equal(clarified.features.find(f=>f.id==='owner').state,'completed');
  const d=await dispatchAndBind(f,'run'),old=f.state.submissions.at(-1).result;
  const result=structuredClone(old),owner=clarified.features.find(f=>f.id==='owner');
  result.outputs.diagnosis.value.resolutionActions=[{id:'owner-route',kind:'dependency-repair',summary:'Repair existing owner.',paths:['src/owner.mjs'],ownerFeatureId:'owner',ownerContractDigest:featureContractDigest(owner)},
   {id:'historical',kind:'input-discovery',summary:'Find exact historical input.',paths:[],discovery:{status:'pending',catalogs:[],inputs:[]}}];
  await recordResult(f,'run',d.dispatch,result);reviewId=d.dispatch.featureId;
 }
 const before=await f.harness.authorityStore.read(f.projectId,'run');
 const candidate=inspectDependencyRepair(before,reviewId);assert.equal(candidate.ownerFeatureId,'owner');
 assert(candidate.unresolvedPrerequisites.some(p=>p.id==='historical'));
 const s=(await f.harness.applyInterruptionReview(f.projectId,'run',reviewId,'mixed-return')).state;
 assert.equal(s.features.find(f=>f.id==='owner').state,'pending');assert.equal(s.features.find(f=>f.id==='consumer').state,'blocked');
 assert.deepEqual(s.attempts,before.attempts);assert.deepEqual(s.features.map(featureContractDigest),before.features.map(featureContractDigest));
 const d=await dispatchAndBind(f,'run');assert.equal(d.dispatch.featureId,'owner');
 await writeFile(resolve(f.workspace,'src/owner.mjs'),'export const leak=false;');
 const completed=(await recordResult(f,'run',d.dispatch,{status:'completed',summary:'Repaired proof selector.',changedFiles:['src/owner.mjs']})).state;
 assert.equal(completed.metadata.dependencyRepairs[0].status,'completed');
 assert.equal(completed.features.find(f=>f.id==='consumer').state,'blocked','Missing historical evidence must not gain a retry or completion credit.');
 assert.equal(completed.features.find(f=>f.id==='owner').state,'completed');
 const carried={...structuredClone(completed),runId:'replacement',decisions:[],
  features:completed.features.filter(f=>f.kind!=='execution-diagnostic').map(f=>({...structuredClone(f),state:f.id==='consumer'?'pending':f.state})),
  metadata:{...structuredClone(completed.metadata),dependencyRepairs:[]}};
 await carryInterventions({state:carried,prior:completed,roots:new Set(completed.features.map(f=>f.logicalRoot)),evidenceStore:f.harness.evidenceStore});
 assert.equal(carried.features.find(f=>f.id==='consumer').state,'blocked','Formal replacement must preserve unresolved inputs after a completed repair.');
 assert.equal(carried.features.find(f=>f.id==='owner').state,'completed');
 assert.equal(reviewableInterruptions(carried)[0].feature.id,'consumer');
 const attemptsAfter=digestJson(completed.attempts),ledgerBefore=completed.metadata.interruptionLedger.length;
 assert.equal(hasPendingIntervention(completed),false,'Old-source completed diagnoses are audit history, not current work.');
 const settled=await applyPendingInterruptionReviews(f.harness,completed,'skip-stale-diagnoses');
 assert.equal(settled.revision,completed.revision);
 assert.equal(reviewableInterruptions(settled)[0].feature.id,'consumer');
 // The lifecycle keeps the same command prefix and original blocked Submission
 // after repairing its dependency. Only the current source observation changes.
 const original=completed.submissions.findLast(s=>s.featureId==='consumer');
 assert.equal(original.submissionId,before.submissions.findLast(s=>s.featureId==='consumer').submissionId);
 assert.notEqual(completed.sourceDigest,before.sourceDigest);
 const fresh=await f.harness.scheduleInterruptionReview(f.projectId,'run','consumer','review');
 assert.notEqual(fresh.result.featureId,reviewId,'Changed source must not collide with the old Submission diagnostic ID.');
 assert.equal(fresh.state.metadata.interruptionLedger.length,ledgerBefore+1);
 assert.equal(digestJson(fresh.state.attempts),attemptsAfter);
 const revision=fresh.state.revision;
 const again=await f.harness.scheduleInterruptionReview(f.projectId,'run','consumer','review');
 assert(!again||again.state.features.filter(x=>x.id===fresh.result.featureId).length===1);
 assert.equal((await f.harness.authorityStore.read(f.projectId,'run')).metadata.interruptionLedger.length,ledgerBefore+1);
 assert.equal((await f.harness.authorityStore.read(f.projectId,'run')).revision,revision,'A replay of the same observation must not transact again.');
});

test('approved amended consumer retains completed dependency repair as audit history without execution credit', async t => {
 const f = await setup(t, { mixed: true, explicit: true });
 await f.harness.applyInterruptionReview(f.projectId, 'run', f.reviewId, 'amendment-dependency-return');
 const d = await dispatchAndBind(f, 'run');
 await writeFile(resolve(f.workspace, 'src/owner.mjs'), 'export const leak=false;');
 const prior = (await recordResult(f, 'run', d.dispatch, {
  status: 'completed', summary: 'Old route repaired.', changedFiles: ['src/owner.mjs'],
 })).state;
 prior.status = 'superseded';
 const repair = prior.metadata.dependencyRepairs[0];
 assert.equal(repair.status, 'completed');
 const replacement = () => ({
  ...structuredClone(prior), runId: 'amended-implementation', decisions: [], submissions: [], evidenceRefs: [],
  features: prior.features.filter(item => item.kind !== 'execution-diagnostic').map(item => ({
   ...structuredClone(item), state: 'pending', blocker: undefined, submissionId: undefined,
   acceptance: [...item.acceptance, 'Run the newly approved check.'],
   metadata: { ...item.metadata, approvedProposal: { id: item.id }, amendmentProgressBaselineOwner: 'baseline-owner' },
  })),
  metadata: {
   approvedPlan: {
    typedPlan: { amendment: { affectedFeatureIds: ['consumer'] } },
    amendmentBaseline: { progress: { 'baseline-owner': { runId: prior.runId } } },
   },
  },
 });
 const roots = new Set(prior.features.map(item => item.logicalRoot));
 const carry = (state, origin = prior, amendmentAttemptCarryover = true) =>
  carryInterventions({ state, prior: origin, roots, evidenceStore: f.harness.evidenceStore, amendmentAttemptCarryover });

 const unapproved = replacement();
 unapproved.metadata.approvedPlan.typedPlan.amendment.affectedFeatureIds = ['other'];
 for (const attempt of [
  () => carry(unapproved),
  () => carry(replacement(), prior, false),
  () => carry(replacement(), { ...prior, metadata: { ...prior.metadata, dependencyRepairs: [{ ...repair, status: 'pending' }] } }),
 ]) await assert.rejects(attempt, { code: 'DEPENDENCY_REPAIR_CARRYOVER_INVALID' });

 const next = replacement();
 await carry(next);
 assert.deepEqual(next.features.map(item => item.state), ['pending', 'pending']);
 assert.equal(next.metadata.dependencyRepairs, undefined);
 assert.deepEqual(next.submissions, []);
 assert.deepEqual(next.attempts, prior.attempts);
 assert(next.evidenceRefs.includes(repair.assessmentRef));
 assert.deepEqual(next.metadata.amendmentDependencyRepairHistory, [{
  priorRunId: prior.runId, priorAuthorityDigest: prior.authorityDigest, repairId: repair.id, repairDigest: digestJson(repair),
 }]);
});

test('approved owner or revalidation changes retain settled dependency repairs as audit history', async t => {
 const f = await setup(t, { sibling: true, mixed: true, explicit: true });
 await f.harness.applyInterruptionReview(f.projectId, 'run', f.reviewId, 'settled-dependency-return');
 const { dispatch: owner } = await dispatchAndBind(f, 'run');
 assert.equal(owner.featureId, 'owner');
 await writeFile(resolve(f.workspace, 'src/owner.mjs'), 'export const leak=false;');
 await recordResult(f, 'run', owner, { status: 'completed', summary: 'Repaired owner.', changedFiles: ['src/owner.mjs'] });
 const { dispatch: sibling } = await dispatchAndBind(f, 'run');
 assert.equal(sibling.featureId, 'sibling');
 const { state: blocked } = await recordResult(f, 'run', sibling);
 const repair = blocked.metadata.dependencyRepairs[0];
 assert.equal(repair.status, 'completed');
 assert(repair.unresolvedPrerequisites.length);
 assert(repair.revalidation[0].verifiedSubmissionId);
 assert.equal(blocked.features.find(item => item.id === 'consumer').state, 'blocked');
 await f.harness.kernel.reopenFeature(f.projectId, 'run', {
  featureId: 'consumer', reason: 'The independent input is now available.',
 }, command(blocked));
 const { dispatch: consumer } = await dispatchAndBind(f, 'run');
 assert.equal(consumer.featureId, 'consumer');
 const { state: prior } = await recordResult(f, 'run', consumer);
 prior.status = 'superseded';
 const completion = prior.submissions.find(item => item.submissionId === prior.features.find(feature => feature.id === 'consumer').submissionId);
 const replacement = (changed, approved = changed) => ({
  ...structuredClone(prior), runId: 'amended-settled-repair', decisions: [], submissions: [], evidenceRefs: [],
  features: prior.features.filter(item => item.kind !== 'execution-diagnostic').map(item => ({
   ...structuredClone(item), state: 'pending', submissionId: undefined, blocker: undefined,
   acceptance: changed.includes(item.id) ? [...item.acceptance, 'Run the new approved check.'] : item.acceptance,
   metadata: { ...item.metadata, approvedProposal: { id: `batch-${item.id}` },
    deliveryOwnerProposal: { id: item.id }, amendmentProgressBaselineOwner: item.id },
  })),
  metadata: { approvedPlan: { typedPlan: { amendment: { affectedFeatureIds: approved } },
   amendmentBaseline: { progress: Object.fromEntries(approved.map(id => [id, { runId: prior.runId }])) } } },
 });
 const roots = new Set(prior.features.map(item => item.logicalRoot));
 const carry = (state, origin = prior, amendmentAttemptCarryover = true, completionEvidenceAuthorityStore) =>
  carryInterventions({ state, prior: origin, roots, evidenceStore: f.harness.evidenceStore,
   completionEvidenceAuthorityStore, amendmentAttemptCarryover });
 const unverified = structuredClone(prior);
 delete unverified.metadata.dependencyRepairs[0].revalidation[0].verifiedSubmissionId;
 const mismatchedOrigin = replacement(['owner']);
 mismatchedOrigin.metadata.approvedPlan.amendmentBaseline.progress.owner.runId = 'another-run';
 const mismatchedProof = structuredClone(prior);
 const altered = mismatchedProof.submissions.find(item => item.submissionId === completion.submissionId);
 altered.evidenceRefs = prior.submissions.find(item => item.submissionId === repair.repairSubmissionId).evidenceRefs;
 const { submissionDigest: _digest, ...record } = altered;
 altered.submissionDigest = digestJson(record);
 for (const attempt of [
  () => carry(replacement(['owner', 'sibling'], ['owner'])),
  () => carry(mismatchedOrigin),
  () => carry(replacement(['owner']), prior, false),
  () => carry(replacement(['owner']), { ...blocked, status: 'superseded' }),
  () => carry(replacement(['owner']), unverified),
  () => carry(replacement(['owner']), mismatchedProof),
 ]) await assert.rejects(attempt, { code: 'DEPENDENCY_REPAIR_CARRYOVER_INVALID' });

 for (const changed of [['owner'], ['sibling'], ['owner', 'sibling']]) {
  const next = replacement(changed);
  const freshGraph = structuredClone(next.features);
  await carry(next);
  assert.deepEqual(next.features, freshGraph);
  assert.equal(next.metadata.dependencyRepairs, undefined);
  assert.deepEqual(next.submissions, []);
  assert.deepEqual(next.attempts, prior.attempts);
  assert(next.evidenceRefs.includes(repair.assessmentRef));
  assert(completion.evidenceRefs.every(ref => next.evidenceRefs.includes(ref)));
  assert.deepEqual(next.metadata.amendmentDependencyRepairHistory, [{
   priorRunId: prior.runId, priorAuthorityDigest: prior.authorityDigest, repairId: repair.id, repairDigest: digestJson(repair),
  }]);
 }

 const inherited = { ...prior, runId: 'retired-replacement', dispatches: [], leases: [] };
 const inheritedReplacement = () => {
  const next = replacement(['owner']);
  next.metadata.approvedPlan.amendmentBaseline.progress.owner.runId = inherited.runId;
  return next;
 };
 await assert.rejects(carry(inheritedReplacement(), inherited), { code: 'DEPENDENCY_REPAIR_CARRYOVER_INVALID' });
 const inheritedNext = inheritedReplacement();
 await carry(inheritedNext, inherited, true, f.harness.authorityStore);
 assert.equal(inheritedNext.metadata.amendmentDependencyRepairHistory[0].priorRunId, inherited.runId);
 assert.deepEqual(inheritedNext.submissions, []);

 const lifeDigest = 'a'.repeat(64);
 const transfer = { replacementRunId: inherited.runId, replacementPlanDigest: lifeDigest };
 transfer.carryoverDigest = completionCarryoverDigest(transfer);
 const missing = inherited.submissions.filter(item => item.submissionId !== repair.repairSubmissionId);
 const archivedFrom = { ...structuredClone(inherited), submissions: missing,
  metadata: { ...inherited.metadata, lifecyclePlanDigest: lifeDigest },
  events: [{ type: 'feature.completion-carried-over', priorRunId: 'accounting-parent', carryoverDigest: transfer.carryoverDigest }] };
 const accountingParent = { ...archivedFrom, runId: 'accounting-parent', events: [],
  metadata: { ...archivedFrom.metadata, supersededByRunId: archivedFrom.runId, supersedePlanDigest: lifeDigest,
   completionCarryover: { plan: transfer }, attemptCarryover: { logicalRoots: [prior.features.find(item => item.id === 'consumer').logicalRoot],
    sources: [{ runId: prior.runId, authorityDigest: prior.authorityDigest }] } } };
 const archiveStore = { read: async (_projectId, runId) => runId === accountingParent.runId ? accountingParent : prior };
 const archivedNext = inheritedReplacement();
 await carry(archivedNext, archivedFrom, true, archiveStore);
 const archivedCompletion = prior.submissions.find(item => item.submissionId === repair.repairSubmissionId);
 assert(archivedCompletion.evidenceRefs.every(ref => archivedNext.evidenceRefs.includes(ref)));
 assert.deepEqual(archivedNext.submissions, []);

 // An amended consumer may need a fresh run even when its previously completed
 // repair is already archived and the consumer itself never cleared its blocker.
 const changedConsumer = () => {
  const next = replacement(['consumer'], ['batch-consumer']);
  next.metadata.approvedPlan.amendmentBaseline.progress.consumer = { runId: archivedFrom.runId };
  return next;
 };
 const blockedConsumer = structuredClone(archivedFrom);
 blockedConsumer.features.find(item => item.id === 'consumer').state = 'pending';
 const replacedConsumer = changedConsumer();
 const amendedGraph = structuredClone(replacedConsumer.features);
 await carry(replacedConsumer, blockedConsumer, true, archiveStore);
 assert.deepEqual(replacedConsumer.features, amendedGraph);
 assert.deepEqual(replacedConsumer.submissions, []);
 assert.equal(replacedConsumer.metadata.dependencyRepairs, undefined);
 assert.equal(replacedConsumer.metadata.amendmentDependencyRepairHistory[0].repairId, repair.id);
 assert(archivedCompletion.evidenceRefs.every(ref => replacedConsumer.evidenceRefs.includes(ref)));

 accountingParent.metadata.attemptCarryover.sources[0].authorityDigest = 'b'.repeat(64);
 await assert.rejects(carry(inheritedReplacement(), archivedFrom, true, archiveStore), { code: 'DEPENDENCY_REPAIR_CARRYOVER_INVALID' });
 await assert.rejects(carry(changedConsumer(), blockedConsumer, true, archiveStore), { code: 'DEPENDENCY_REPAIR_CARRYOVER_INVALID' });
});

test('approved replacement of every pending repair participant preserves history without transferring old execution credit',async t=>{
 const f=await setup(t,{sibling:true,mixed:true,explicit:true});
 const prior=(await f.harness.applyInterruptionReview(f.projectId,'run',f.reviewId,'pending-amendment-return')).state;
 prior.status='superseded';
 const repair=prior.metadata.dependencyRepairs[0];assert.equal(repair.status,'pending');
 const participants=[repair.sourceFeatureId,repair.ownerFeatureId,...repair.revalidation.map(x=>x.featureId)];
 const replacement=()=>({...structuredClone(prior),runId:'amended-pending',sourceDigest:'f'.repeat(64),decisions:[],submissions:[],evidenceRefs:[],
  features:prior.features.filter(x=>x.kind!=='execution-diagnostic').map(x=>({...structuredClone(x),state:'pending',
   submissionId:undefined,blocker:undefined,acceptance:[...x.acceptance,'New approved staged verification.'],
   metadata:{...x.metadata,approvedProposal:{id:x.id},amendmentProgressBaselineOwner:x.id}})),
  metadata:{approvedPlan:{typedPlan:{amendment:{affectedFeatureIds:participants}},
   amendmentBaseline:{progress:Object.fromEntries(participants.map(id=>[id,{runId:prior.runId}]))}}}});
 const carry=(state,origin=prior)=>carryInterventions({state,prior:origin,roots:new Set(prior.features.map(x=>x.logicalRoot)),
  evidenceStore:f.harness.evidenceStore,amendmentAttemptCarryover:true});
 const missingApproval=replacement();missingApproval.metadata.approvedPlan.typedPlan.amendment.affectedFeatureIds=['consumer'];
 const active=replacement();active.features.find(x=>x.id==='owner').state='running';
 const missingLineage=replacement();delete missingLineage.metadata.approvedPlan.amendmentBaseline.progress.sibling;
 const missingOrder=replacement();missingOrder.features.find(x=>x.id==='consumer').dependsOn=[];
 for(const next of [missingApproval,active,missingLineage,missingOrder])
  await assert.rejects(carry(next),{code:'DEPENDENCY_REPAIR_CARRYOVER_INVALID'});
 const activePrior=structuredClone(prior);activePrior.features.find(x=>x.id==='owner').state='running';
 await assert.rejects(carry(replacement(),activePrior),{code:'DEPENDENCY_REPAIR_CARRYOVER_INVALID'});
 const next=replacement();await carry(next);
 assert(next.features.every(x=>x.state==='pending'));
 assert.equal(next.metadata.dependencyRepairs,undefined);assert.deepEqual(next.submissions,[]);
 assert.deepEqual(next.attempts,prior.attempts);
 assert.equal(next.metadata.amendmentDependencyRepairHistory[0].repairDigest,digestJson(repair));
 for(const id of participants){
  const refs=await prepareImplementationEvidenceInputs({state:next,feature:next.features.find(x=>x.id===id),
   authorityStore:{read:async()=>prior},evidenceStore:f.harness.evidenceStore});
  const history=JSON.parse(await readFile(refs.find(x=>x.kind==='amended-dependency-repair-history-input').path,'utf8'));
  assert.equal(history.completionCredit,false);assert.equal(history.repair.status,'pending');
  assert.deepEqual(history.repair.unresolvedPrerequisites,repair.unresolvedPrerequisites);
  assert.equal(history.diagnosis.sourceSubmissionId,repair.sourceSubmissionId);
 }
 next.metadata.amendmentDependencyRepairHistory[0].repairDigest='0'.repeat(64);
 await assert.rejects(prepareImplementationEvidenceInputs({state:next,feature:next.features[0],
  authorityStore:{read:async()=>prior},evidenceStore:f.harness.evidenceStore}),{code:'DEPENDENCY_REPAIR_INPUT_MISSING'});
});

test('dependency return invalidates exactly its completed consumers and preserves their full contracts and old evidence',async t=>{
 const f=await setup(t,{sibling:true}),old=f.state.features.find(x=>x.id==='sibling');
 const contract=featureContractDigest(old),oldSubmission=old.submissionId;
 const s=(await f.harness.applyInterruptionReview(f.projectId,'run',f.reviewId,'return-sibling')).state;
 assert.equal(s.features.find(x=>x.id==='sibling').state,'pending');
 assert.equal(featureContractDigest(s.features.find(x=>x.id==='sibling')),contract);
 assert(s.submissions.some(x=>x.submissionId===oldSubmission&&x.result.status==='completed'));
 assert.deepEqual(s.metadata.dependencyRepairs[0].revalidation,[{featureId:'sibling',contractDigest:contract,submissionId:oldSubmission}]);
 assert.equal(s.features.find(x=>x.id==='consumer').state,'blocked');
});

test('mixed legacy diagnosis survives formal replacement as blocked work needing one structured clarification',async t=>{
 const f=await setup(t,{mixed:true});const prior=(await f.harness.applyInterruptionReview(f.projectId,'run',f.reviewId,'mixed-assess')).state;
 // Simulate a crash before the newly reserved clarification runs. Both original
 // and pending clarification remain bound to the same source and ledger.
 const next={...structuredClone(prior),runId:'replacement',features:prior.features.filter(f=>f.kind!=='execution-diagnostic').map(f=>({...f,state:f.id==='consumer'?'pending':f.state})),
  decisions:[],metadata:{...structuredClone(prior.metadata)}};
 await carryInterventions({state:next,prior,roots:new Set(prior.features.map(f=>f.logicalRoot)),evidenceStore:f.harness.evidenceStore});
 assert.equal(next.features.find(f=>f.id==='consumer').state,'blocked');
 assert.equal(next.features.filter(f=>f.kind==='execution-diagnostic'&&f.state==='pending').length,1);
 assert.deepEqual(next.metadata.interruptionLedger,prior.metadata.interruptionLedger);assert.deepEqual(next.attempts,prior.attempts);
});

test('dependency selection uses the Authority accepted completion rather than the last historical array item',async t=>{
 const f=await setup(t),s=structuredClone(f.state),owner=s.features.find(f=>f.id==='owner');
 const accepted=s.submissions.find(x=>x.submissionId===owner.submissionId);
 s.submissions.push({...structuredClone(accepted),submissionId:'later-historical-copy'});
 assert.equal(inspectDependencyRepair(s,f.reviewId).ownerSubmissionId,owner.submissionId);
 const invalid=structuredClone(s);invalid.submissions.find(x=>x.submissionId===owner.submissionId).featureId='foreign';
 assert.equal(inspectDependencyRepair(invalid,f.reviewId),null);
});

test('explicit dependency identities cannot target a consumer, another contract or protected project paths',async t=>{
 const f=await setup(t,{mixed:true,explicit:true});
 for(const mutate of [a=>a.ownerFeatureId='consumer',a=>a.ownerContractDigest='0'.repeat(64),a=>a.paths=['../outside'],a=>a.paths=['.git/config']]){
  const s=structuredClone(f.state);mutate(s.submissions.at(-1).result.outputs.diagnosis.value.resolutionActions[0]);
  assert.equal(inspectDependencyRepair(s,f.reviewId),null);
 }
});

for(const protectedBlocker of [false,true])test(`Kernel replacement restores the reviewed blocker and schedules its dependency without another diagnosis, protected=${protectedBlocker}`,async t=>{
 const f=await setup(t,{protectedBlocker,explicit:protectedBlocker,independent:protectedBlocker}),store=f.harness.authorityStore;
 const prior=(await store.transact(f.projectId,'run',{...command(f.state),payload:{}},s=>{s.metadata.commandIntent={action:'implement'};})).state;
 const replacementFeatures=prior.features.filter(f=>f.kind!=='execution-diagnostic').map(f=>{
   const x=structuredClone(f);x.state='pending';delete x.submissionId;delete x.blocker;return x;
 });
 const plan=createCompletionCarryoverPlan({prior,replacementFeatures,replacementRunId:'replacement',replacementPlanDigest:'b'.repeat(64),patchReceiptDigest:'c'.repeat(64),sourceDigest:prior.sourceDigest});
 if(protectedBlocker)assert.equal(plan.firstPendingFeatureId,'deferred');
 await f.harness.kernel.supersedeRun(f.projectId,'run',{replacementRunId:'replacement',planDigest:plan.replacementPlanDigest,reason:'test-h4',
   completionCarryover:{plan,replacementPlan:{planDigest:plan.replacementPlanDigest,run:{runId:'replacement'}}}},command(prior));
 let s=(await f.harness.kernel.startRun({projectId:f.projectId,runId:'replacement',profileId:prior.profile.id,features:replacementFeatures,
   sourceDigest:prior.sourceDigest,pluginSetDigest:prior.pluginSetDigest,metadata:{...prior.metadata,lifecyclePlanDigest:plan.replacementPlanDigest},
   completionCarryover:{priorRunId:'run',carryoverDigest:plan.carryoverDigest}},command())).state;
 assert.equal(s.features.find(x=>x.id==='consumer').state,'blocked');assert(inspectDependencyRepair(s,f.reviewId));
 if(protectedBlocker){
   assert.equal(s.submissions.filter(item=>item.featureId==='consumer').length,2);
   assert.equal(s.submissions.findLast(item=>item.featureId==='consumer').submissionId,s.features.find(item=>item.id==='consumer').submissionId);
   const preview=await preparePendingDependencyRepair({state:s,project:await f.harness.projectRegistry.get(f.projectId),
     kernel:f.harness.kernel,evidenceStore:f.harness.evidenceStore,authorityStore:store});
   assert.equal(preview.state.features.find(x=>x.id==='owner').state,'pending');
   assert.equal(preview.state.features.find(x=>x.id==='consumer').state,'blocked');
   assert.deepEqual(await store.read(f.projectId,'replacement'),s);
 }
 s=(await f.harness.applyInterruptionReview(f.projectId,'replacement',f.reviewId,'replacement-return')).state;
 assert.equal(s.features.find(x=>x.id==='owner').state,'pending');assert.equal(s.metadata.interruptionLedger.length,1);
 assert.deepEqual(s.attempts,prior.attempts);assert.equal(s.metadata.dependencyRepairs.length,1);
 if(protectedBlocker)assert(s.metadata.dependencyRepairs[0].unresolvedPrerequisites.some(item=>item.id==='historical'));
});

test('dependency return refuses ambiguity, foreign paths, stale source, active work, stopped/budgeted execution and completed consumers',async t=>{
 const f=await setup(t);
 for(const mutate of [
   s=>s.features.push({...structuredClone(s.features[0]),id:'second-owner'})&&s.features[1].dependsOn.push('second-owner'),
   s=>s.features[0].allowedPaths=['elsewhere'],
   s=>s.sourceDigest='f'.repeat(64),
   s=>s.leases.push({status:'active'}),
   s=>s.metadata.operatorStop={requested:true},
   s=>s.features.push({...structuredClone(s.features[1]),id:'accepted-consumer',state:'completed'}),
   s=>s.submissions.at(-1).result.outputs.diagnosis.value.conclusion='contract-change',
   s=>s.submissions.at(-1).result.outputs.diagnosis.value.repairPaths=['../escape'],
 ]){const s=structuredClone(f.state);mutate(s);assert.equal(inspectDependencyRepair(s,f.reviewId),null);}
 const candidate=inspectDependencyRepair(f.state,f.reviewId);
 await assert.rejects(f.harness.kernel.requestDependencyRepair(f.projectId,'run',{reviewFeatureId:f.reviewId,candidate},command(f.state)),{code:'DEPENDENCY_REPAIR_ASSESSMENT_REQUIRED'});
});

test('formal carry-over retains a blocked diagnostic frontier and pending dependency return without resetting history',async t=>{
 const f=await setup(t);let prior=f.state;
 const makeNext=()=>({...structuredClone(prior),runId:'replacement',features:prior.features.filter(x=>x.kind!=='execution-diagnostic').map(x=>({...structuredClone(x),state:x.id==='consumer'?'pending':x.state})),decisions:[],metadata:{...structuredClone(prior.metadata),dependencyRepairs:undefined}});
 let next=makeNext();await carryInterventions({state:next,prior,roots:new Set(prior.features.map(x=>x.logicalRoot)),evidenceStore:f.harness.evidenceStore});
 assert.equal(next.features.find(x=>x.id==='consumer').state,'blocked');assert(inspectDependencyRepair(next,f.reviewId));
 prior=(await f.harness.applyInterruptionReview(f.projectId,'run',f.reviewId,'return-before-recovery')).state;
 next=makeNext();await carryInterventions({state:next,prior,roots:new Set(prior.features.map(x=>x.logicalRoot)),evidenceStore:f.harness.evidenceStore});
 assert.deepEqual(next.metadata.dependencyRepairs,prior.metadata.dependencyRepairs);
 assert.equal(next.features.find(x=>x.id==='owner').state,'pending');assert.equal(next.features.find(x=>x.id==='consumer').state,'blocked');
 assert.deepEqual(next.attempts,prior.attempts);
});

const prepareCorrectedHandoff=async(t,{revert=false,independent=false,configuration}={})=>{
 const f=await setup(t,{independent,configuration});
 await f.harness.applyInterruptionReview(f.projectId,'run',f.reviewId,'return-corrected');
 let d=await dispatchAndBind(f,'run');
 await writeFile(resolve(f.workspace,'src/owner.mjs'),'export const leak=false;');
 let s=(await recordResult(f,'run',d.dispatch,{status:'failed',summary:'Implementation retained; result handoff rejected.',changedFiles:['src/owner.mjs'],
   failureClass:'runtime-contract',blocker:{kind:'runtime-contract',code:'DELIVERY_VERIFICATION_REQUEST_INVALID',summary:'Correct the handoff.'}})).state;
 const implementation=s.submissions.at(-1),accounting=digestJson(s.attempts);
 await f.harness.kernel.reopenFeature(f.projectId,'run',{featureId:'owner',reason:'Correct result contract without unnecessary code changes.'},command(s));
 if(revert){
   d=await dispatchAndBind(f,'run');await writeFile(resolve(f.workspace,'src/owner.mjs'),'export const leak=true;');
   await writeFile(resolve(f.workspace,'src/unrelated.mjs'),'export const unrelated=true;');
   s=(await recordResult(f,'run',d.dispatch,{status:'failed',summary:'Repair reverted with unrelated change.',changedFiles:['src/owner.mjs','src/unrelated.mjs'],
     failureClass:'runtime-contract',blocker:{kind:'runtime-contract',summary:'Still incomplete.'}})).state;
   await f.harness.kernel.reopenFeature(f.projectId,'run',{featureId:'owner',reason:'Inspect final evidence.'},command(s));
 }
 d=await dispatchAndBind(f,'run');
 return {...f,dispatch:d.dispatch,implementation,accounting};
};

test('corrected no-edit handoff completes the retained implementation chain and preserves failure accounting',async t=>{
 const f=await prepareCorrectedHandoff(t);
 const s=(await recordResult(f,'run',f.dispatch)).state,repair=s.metadata.dependencyRepairs[0];
 assert.equal(repair.status,'completed');assert.deepEqual(repair.implementationSubmissionIds,[f.implementation.submissionId]);
 assert.equal(repair.repairSubmissionId,s.submissions.at(-1).submissionId);
 assert.equal(s.submissions.at(-1).inputSourceDigest,s.submissions.at(-1).outputSourceDigest);
 assert.deepEqual(s.submissions.at(-1).changedFiles,[]);assert.equal(s.features[1].state,'pending');
 assert.equal(digestJson(s.attempts),f.accounting);assert.equal(s.submissions.find(x=>x.submissionId===f.implementation.submissionId).result.status,'failed');
});

test('corrected handoff may fix an owned check fixture while retaining the committed repair paths',async t=>{
 const f=await prepareCorrectedHandoff(t);
 await writeFile(resolve(f.workspace,'src/check-fixture.mjs'),'export const fixture=true;');
 const s=(await recordResult(f,'run',f.dispatch,{status:'completed',summary:'Corrected the check fixture.',
   changedFiles:['src/check-fixture.mjs']})).state,repair=s.metadata.dependencyRepairs[0],submission=s.submissions.at(-1);
 assert.equal(repair.status,'completed');
 assert.deepEqual(repair.implementationSubmissionIds,[f.implementation.submissionId]);
 assert.equal(repair.repairSubmissionId,submission.submissionId);
 assert.equal(submission.inputSourceDigest,f.implementation.outputSourceDigest);
 assert.notEqual(submission.outputSourceDigest,submission.inputSourceDigest);
 assert.equal(s.features.find(x=>x.id==='consumer').state,'pending');
 assert.equal(digestJson(s.attempts),f.accounting);
});

const replaceRepairRun=async(f,prior,replacementRunId,replacementPlanDigest)=>{
 const features=prior.features.filter(x=>x.kind!=='execution-diagnostic').map(x=>{
   const result=structuredClone(x);result.state='pending';delete result.submissionId;delete result.blocker;return result;
 });
 const plan=createCompletionCarryoverPlan({prior,replacementFeatures:features,replacementRunId,
   replacementPlanDigest,patchReceiptDigest:'c'.repeat(64),sourceDigest:prior.sourceDigest,includeIncomplete:true});
 await f.harness.kernel.supersedeRun(f.projectId,prior.runId,{replacementRunId,planDigest:replacementPlanDigest,reason:'test-h4',
   completionCarryover:{plan,replacementPlan:{planDigest:replacementPlanDigest,run:{runId:replacementRunId}}}},command(prior));
 const { continuousConfigurationRebase, ...metadata } = prior.metadata;
 const next=(await f.harness.kernel.startRun({projectId:f.projectId,runId:replacementRunId,profileId:prior.profile.id,features,
   sourceDigest:prior.sourceDigest,pluginSetDigest:prior.pluginSetDigest,metadata:{...metadata,lifecyclePlanDigest:plan.replacementPlanDigest},
   completionCarryover:{priorRunId:prior.runId,carryoverDigest:plan.carryoverDigest}},command())).state;
 assert.deepEqual(next.attempts,prior.attempts);assert.deepEqual(next.metadata.dependencyRepairs,prior.metadata.dependencyRepairs);
 assert.equal(selectBlockedResumeFeature(next),null,'Pending dependency repair must run before its blocked consumer.');
 return {next,plan};
};

for (const legacyOrphan of [false, true]) {
 test(`sealed replacement redispatches unfinished dependent revalidation (legacy orphan=${legacyOrphan})`, async t => {
  const f = await setup(t, { sibling: true });
  await f.harness.applyInterruptionReview(f.projectId, 'run', f.reviewId, 'return-before-revalidation');
  const { dispatch: repairDispatch } = await dispatchAndBind(f, 'run');
  assert.equal(repairDispatch.featureId, 'owner');
  await writeFile(resolve(f.workspace, 'src/owner.mjs'), 'export const leak=false;');
  const { state: fixed } = await recordResult(f, 'run', repairDispatch, {
   status: 'completed', summary: 'Repaired the original dependency.', changedFiles: ['src/owner.mjs'],
  });
  const repair = fixed.metadata.dependencyRepairs[0];
  assert.equal(repair.status, 'completed');
  const { result: { dispatches: [abandoned] }, state: dispatched } = await f.harness.dispatch(
   f.projectId, 'run', { maxConcurrency: 1 }, command(fixed));
  assert.equal(abandoned.featureId, 'sibling');
  const prior = (await f.harness.authorityStore.transact(f.projectId, 'run', {
   ...command(dispatched), payload: {},
  }, state => {
   state.metadata.commandIntent = { action: 'implement', target: 'fixture-version' };
   if (legacyOrphan) state.dispatches = state.dispatches.filter(item => item.dispatchId !== abandoned.dispatchId);
  })).state;

  const { next } = await replaceRepairRun(f, prior, 'replacement-revalidation', 'b'.repeat(64));
  const sibling = next.features.find(item => item.id === 'sibling');
  assert.equal(sibling.state, 'pending');
  assert.equal(sibling.submissionId, undefined);
  assert.deepEqual(next.dispatches, []);
  assert.deepEqual(next.leases, []);
  const original = prior.submissions.find(item => item.submissionId === repair.revalidation[0].submissionId);
  assert.deepEqual(next.submissions.find(item => item.submissionId === original.submissionId), original);

  const snapshot = await f.harness.evidenceStore.put(await captureWorkspace(f.workspace), {
   projectId: f.projectId, runId: next.runId, epoch: next.epoch, generation: next.generation,
   sourceDigest: next.sourceDigest,
  });
  const { result: { dispatches: [fresh] }, state: scheduled } = await f.harness.kernel.schedule(f.projectId, next.runId, {
   runtimePluginId: 'test-runtime', runtimeRequirements: abandoned.execution.runtime, sourceSnapshotRef: snapshot.ref,
   executionByFeatureId: { sibling: abandoned.execution },
  }, command(next));
  assert.equal(fresh.featureId, 'sibling');
  assert.notEqual(fresh.dispatchId, abandoned.dispatchId);
  await f.harness.bindDispatch(f.projectId, next.runId, {
   dispatchId: fresh.dispatchId, agentId: `agent-${fresh.dispatchId}`, runtimeReceipt: { runtimePluginId: 'test-runtime' },
  }, command(scheduled));
  const { state: revalidated } = await recordResult(f, next.runId, fresh);
  assert.equal(revalidated.metadata.dependencyRepairs[0].revalidation[0].verifiedSubmissionId,
   revalidated.features.find(item => item.id === 'sibling').submissionId);
 });
}

const correctAfterReplacement=async(f,next,result)=>{
 const evidence=await f.harness.evidenceStore.put(await captureWorkspace(f.workspace),{projectId:f.projectId,runId:next.runId,
   epoch:next.epoch,generation:next.generation,sourceDigest:next.sourceDigest});
 const scheduled=await f.harness.kernel.schedule(f.projectId,next.runId,{runtimePluginId:'test-runtime',
   runtimeRequirements:f.dispatch.execution.runtime,sourceSnapshotRef:evidence.ref,executionByFeatureId:{owner:f.dispatch.execution}},command(next));
 const dispatch=scheduled.result.dispatches[0];assert.equal(dispatch.featureId,'owner');
 await f.harness.bindDispatch(f.projectId,next.runId,{dispatchId:dispatch.dispatchId,packetDigest:dispatch.packetDigest,
   agentId:`agent-${dispatch.dispatchId}`,runtimeReceipt:{runtimePluginId:'test-runtime'}},command(scheduled.state));
 if(result)await writeFile(resolve(f.workspace,'src/check-fixture.mjs'),'export const fixture=true;');
 const s=(await recordResult(f,next.runId,dispatch,result)).state;
 assert.equal(s.metadata.dependencyRepairs[0].status,'completed');
 assert.deepEqual(s.metadata.dependencyRepairs[0].implementationSubmissionIds,[f.implementation.submissionId]);
 assert.equal(s.features.find(x=>x.id==='consumer').state,'pending');assert.deepEqual(s.attempts,next.attempts);
};

const retireTestTransport=async f=>{
 const store=f.harness.authorityStore;
 const current=await store.read(f.projectId,'run');
 const prior=(await f.harness.kernel.recover(f.projectId,'run',{mode:'ordinary-resume'},command(current))).state;
 return (await store.transact(f.projectId,'run',{...command(prior),payload:{}},s=>{s.metadata.commandIntent={action:'implement',target:'fixture-version'};})).state;
};

test('formal replacement retains the implementation chain for a fresh corrected handoff',async t=>{
 const f=await prepareCorrectedHandoff(t),prior=await retireTestTransport(f);
 const {next,plan}=await replaceRepairRun(f,prior,'replacement','b'.repeat(64));
 assert.equal(plan.progressOnly,true);
 await correctAfterReplacement(f,next);
});

test('a sealed memory adjustment connects archived repair progress to a fresh zero-edit handoff',async t=>{
 const policy=validateContinuousExecution({version:'continuous-execution/1'});
 const configuration={schemaVersion:'1.2',project:{input:{id:'project'},executionPolicy:policy}};
 const f=await prepareCorrectedHandoff(t,{configuration,independent:true});
 const prior=await retireTestTransport(f),{kernel,evidenceStore,authorityStore}=f.harness;
 const project=await f.harness.projectRegistry.get(f.projectId);
 const baseline=await sealContinuousPolicyMigrationBaseline({state:prior,project,evidenceStore});
 const nextPolicy={...policy,resources:{...policy.resources,testMemoryMiB:4096}};
 await writeFile(resolve(f.workspace,'harness.json'),JSON.stringify({...configuration,project:{...configuration.project,executionPolicy:nextPolicy}}));
 const {state:rebased}=await applyContinuousPolicyMigration({kernel,state:prior,project,evidenceStore,baselineRef:baseline.ref,
   commandId:'raise-test-memory',approval:{actor:'human-user',decision:'approved',action:'increase-continuous-execution-memory',
     previousPolicyDigest:digestJson(policy),policyDigest:digestJson(nextPolicy)}});
 const repair=rebased.metadata.dependencyRepairs[0];
 await assert.rejects(readDependencyRepairCarryoverHistory({...rebased,decisions:[]},repair,authorityStore,evidenceStore),
   {code:'CONTINUOUS_MIGRATION_APPROVAL_REQUIRED'});
 const {next}=await replaceRepairRun(f,rebased,'replacement-memory','b'.repeat(64));
 assert.deepEqual(next.metadata.dependencyRepairSourceBridges,[{evidenceRef:rebased.metadata.continuousConfigurationRebase.evidenceRef,
   from:prior.sourceDigest,to:rebased.sourceDigest,path:'harness.json'}]);
 assert.equal(next.features.find(item=>item.id==='owner').state,'pending');
 await correctAfterReplacement(f,next);
});

test('completion-bearing replacement recovers omitted pending repair history from its sealed ancestor',async t=>{
 const f=await prepareCorrectedHandoff(t,{independent:true}),prior=await retireTestTransport(f);
 const {next,plan}=await replaceRepairRun(f,prior,'replacement','b'.repeat(64));
 assert.equal(plan.firstPendingFeatureId,'deferred');
 assert.equal(plan.progressOnly,undefined);
 assert.deepEqual(plan.completedSubmissions.map(x=>x.featureId),['independent']);
 assert.deepEqual(next.submissions.find(x=>x.submissionId===f.implementation.submissionId),f.implementation);
 // Reproduce a previously persisted replacement that omitted the pending owner's
 // original Submission, without altering its separately sealed parent.
 const store=f.harness.authorityStore;
 const legacy=(await store.transact(f.projectId,next.runId,{...command(next),payload:{}},state=>{
   state.submissions=state.submissions.filter(x=>x.submissionId!==f.implementation.submissionId);
   state.evidenceRefs=state.evidenceRefs.filter(ref=>!f.implementation.evidenceRefs.includes(ref));
 })).state;
 const tampered=structuredClone(legacy);
 tampered.events.find(x=>x.type==='feature.completion-carried-over').carryoverDigest='0'.repeat(64);
 await assert.rejects(readDependencyRepairCarryoverHistory(tampered,tampered.metadata.dependencyRepairs[0],store,f.harness.evidenceStore),
   {code:'DEPENDENCY_REPAIR_CARRYOVER_INVALID'});
 const subsequent=(await replaceRepairRun(f,legacy,'second-replacement','d'.repeat(64))).next;
 assert.equal(subsequent.features.find(x=>x.id==='independent').state,'completed');
 assert.deepEqual(subsequent.submissions.find(x=>x.submissionId===f.implementation.submissionId),f.implementation);
 await correctAfterReplacement(f,subsequent,{status:'completed',summary:'Corrected the owner check fixture.',
   changedFiles:['src/check-fixture.mjs']});
});

test('registration restores omitted repair submissions within an already started replacement',async t=>{
 const f=await prepareCorrectedHandoff(t,{independent:true}),prior=await retireTestTransport(f);
 const {next}=await replaceRepairRun(f,prior,'replacement','b'.repeat(64));
 const store=f.harness.authorityStore;
 const legacy=(await store.transact(f.projectId,next.runId,{...command(next),payload:{}},state=>{
   state.submissions=state.submissions.filter(x=>x.submissionId!==f.implementation.submissionId);
   state.evidenceRefs=state.evidenceRefs.filter(ref=>!f.implementation.evidenceRefs.includes(ref));
 })).state;
 await correctAfterReplacement(f,legacy);
 const state=await store.read(f.projectId,next.runId);
 assert.deepEqual(state.submissions.find(item=>item.submissionId===f.implementation.submissionId),f.implementation);
});

for (const leased of [false, true]) test(`sealed replacement resumes an abandoned owner draft with fresh proof (leased=${leased})`, async t => {
 const f = await setup(t, { independent: true });
 const prior = (await f.harness.applyInterruptionReview(f.projectId, 'run', f.reviewId, 'return-draft')).state;
 const [repair] = prior.metadata.dependencyRepairs;
 const owner = prior.features.find(item => item.id === repair.ownerFeatureId);
 const check = { id: 'draft-owner-check', command: ['node', 'check.mjs'] };
 owner.metadata.deliveryBatch = { checks: [check] };
 repair.ownerContractDigest = featureContractDigest(owner);
 owner.state = leased ? 'pending' : 'dispatched';
 const dispatch = { dispatchId: 'abandoned', featureId: owner.id, packetDigest: 'a'.repeat(64),
   sourceSnapshotRef: 'baseline', status: 'superseded', epoch: prior.epoch, generation: prior.generation,
   ...(leased ? {} : { supersededReason: 'run-superseded' }) };
 prior.dispatches.push(dispatch);
 const leaseId = leased ? 'abandoned-lease' : null;
 if (leased) {
   prior.leases.push({ leaseId, dispatchId: dispatch.dispatchId, featureId: owner.id, status: 'superseded',
     packetDigest: dispatch.packetDigest, epoch: dispatch.epoch, generation: dispatch.generation });
   prior.generation += 1;
   prior.events.push({ sequence: prior.events.length + 1, type: 'run.recovered', mode: 'ordinary-resume',
     epoch: prior.epoch, generation: prior.generation });
 }
 await writeFile(resolve(f.workspace, 'src/owner.mjs'), 'export const leak=false;');
 const snapshot = await captureWorkspace(f.workspace);
 const changedFiles = ['src/owner.mjs'];
 const claim = { dispatchId: dispatch.dispatchId, fromSourceDigest: prior.sourceDigest,
   toSourceDigest: snapshot.digest, changedFilesDigest: digestJson(changedFiles) };
 const evidenceStore = f.harness.evidenceStore;
 const evidence = await evidenceStore.put({ kind: 'interrupted-workspace-draft', version: '1.0', leaseId,
   projectId: prior.projectId, runId: prior.runId, featureId: owner.id, ...claim, changedFiles, snapshot,
   packetDigest: dispatch.packetDigest, sourceSnapshotRef: dispatch.sourceSnapshotRef }, {
   projectId: prior.projectId, runId: prior.runId, featureId: owner.id, dispatchId: dispatch.dispatchId,
   sourceDigest: prior.sourceDigest, epoch: prior.epoch, generation: prior.generation, labels: ['interrupted-workspace-draft'],
 });
 claim.evidenceRef = evidence.ref;
 prior.events.push({ sequence: prior.events.length + 1, type: 'workspace.interrupted-draft-preserved', ...claim });
 prior.sourceDigest = snapshot.digest;
 prior.metadata.commandIntent = { action: 'implement' };
 prior.metadata.interruptedWorkspaceDraft = claim;
 const makeNext = () => ({ ...structuredClone(prior), runId: 'next', metadata: {
   ...structuredClone(prior.metadata), lifecyclePlanDigest: 'b'.repeat(64), dependencyRepairs: [],
 }, features: prior.features.filter(item => item.kind !== 'execution-diagnostic').map(item => ({ ...item, state: 'pending' })),
   decisions: [], submissions: [], dispatches: [], leases: [], evidenceRefs: [] });
 const next = makeNext();
 const plan = createCompletionCarryoverPlan({ prior, replacementFeatures: next.features, replacementRunId: next.runId,
   replacementPlanDigest: next.metadata.lifecyclePlanDigest, patchReceiptDigest: 'c'.repeat(64), sourceDigest: snapshot.digest });
 prior.status = 'superseded';
 prior.metadata.supersededByRunId = next.runId;
 prior.metadata.completionCarryover = { plan };
 const roots = new Set(prior.features.map(item => item.logicalRoot));
 const unsafe = structuredClone(prior);
 unsafe.dispatches.at(-1).status = 'requested';
 await assert.rejects(carryInterventions({ state: makeNext(), prior: unsafe, roots, evidenceStore }),
   { code: 'DEPENDENCY_REPAIR_CARRYOVER_INVALID' });
 if (leased) {
   const wrongLease = structuredClone(prior);
   wrongLease.leases.at(-1).leaseId = 'different-lease';
   await assert.rejects(carryInterventions({ state: makeNext(), prior: wrongLease, roots, evidenceStore }),
     { code: 'DEPENDENCY_REPAIR_CARRYOVER_INVALID' });
 }
 await carryInterventions({ state: next, prior, roots, evidenceStore });
 const resumed = next.metadata.dependencyRepairs[0];
 assert.deepEqual(resumed, repair);
 assert.equal(next.features.find(item => item.id === owner.id).state, 'pending');
 assert.equal(next.features.find(item => item.id === repair.sourceFeatureId).state, 'blocked');
 assert.equal(next.metadata.pendingDependencyRepairDrafts[repair.id].evidenceRef, evidence.ref);

 await writeFile(resolve(f.workspace, 'src/independent-check.mjs'), 'export const check = true;');
 const checked = await captureWorkspace(f.workspace);
 const submission = { submissionId: 'new-result', dispatchId: 'new-dispatch', featureId: owner.id,
   inputSourceDigest: snapshot.digest, outputSourceDigest: checked.digest, changedFiles: ['src/independent-check.mjs'], result: { status: 'completed' },
   evidenceRefs: ['result'] };
 next.dispatches.push({ dispatchId: submission.dispatchId, featureId: owner.id, sourceSnapshotRef: 'current-source', sourceDigest: snapshot.digest });
 const context = { projectId: next.projectId, runId: next.runId, dispatchId: submission.dispatchId,
   featureId: owner.id, epoch: next.epoch, generation: next.generation, sourceDigest: snapshot.digest };
 let cacheHit = true, checkInputDigest = checked.digest;
 const store = { async read(ref) {
   if (ref === evidence.ref) return evidenceStore.read(ref);
   const body = ref === 'current-source' ? snapshot : ref === 'result' ? { result: submission.result,
     inputSourceDigest: snapshot.digest, outputSourceDigest: checked.digest,
     runtimeEvidence: { deliveryVerification: [{ checkId: check.id, status: 'passed', cacheHit, evidenceRef: 'check' }] } }
     : { kind: 'delivery-verification-receipt', status: 'passed', cacheHit, sourceDrift: false, approvedCheck: check,
       sourceBefore: checkInputDigest, sourceAfter: checked.digest, executorReceipt: { payload: { status: 'passed', exitCode: 0 } } };
   const metadata = ref === 'check' ? { ...context, sourceDigest: checked.digest } : context;
   return { metadata, bytes: Buffer.from(JSON.stringify(body)) };
 } };
 await previewDependencyRepairs(next, submission, () => '', store);
 await assert.rejects(completeDependencyRepairs(next, submission, () => '', store), { code: 'DEPENDENCY_REPAIR_COMPLETION_INVALID' });
 assert.equal(resumed.status, 'pending');
 cacheHit = false;
  checkInputDigest = snapshot.digest;
  await assert.rejects(completeDependencyRepairs(next, submission, () => '', store), { code: 'DEPENDENCY_REPAIR_COMPLETION_INVALID' });
  checkInputDigest = checked.digest;
 await completeDependencyRepairs(next, submission, () => '', store);
 assert.equal(resumed.status, 'completed');
 assert.equal(resumed.repairSubmissionId, submission.submissionId);
 assert.equal(resumed.revalidatedDraftEvidenceRef, evidence.ref);
 assert.equal(next.features.find(item => item.id === repair.sourceFeatureId).state, 'pending');
});

test('handoff correction cannot credit reverted repair paths, foreign source history or missing implementation evidence',async t=>{
 const f=await prepareCorrectedHandoff(t,{revert:true});
 await writeFile(resolve(f.workspace,'src/check-fixture.mjs'),'export const fixture=true;');
 await assert.rejects(recordResult(f,'run',f.dispatch,{status:'completed',summary:'Corrected the check fixture.',
   changedFiles:['src/check-fixture.mjs']}),{code:'DEPENDENCY_REPAIR_COMPLETION_INVALID'});
 const g=await prepareCorrectedHandoff(t),state=await g.harness.authorityStore.read(g.projectId,'run');
 const candidate={submissionId:'candidate',featureId:'owner',dispatchId:g.dispatch.dispatchId,inputSourceDigest:state.sourceDigest,
   outputSourceDigest:state.sourceDigest,changedFiles:[],result:{status:'completed'}};
 for(const mutate of [s=>s.submissions.at(-1).featureId='consumer',s=>s.submissions.at(-1).evidenceRefs=[],
   s=>s.submissions.at(-1).inputSourceDigest='0'.repeat(64),s=>s.submissions.at(-1).submittedAt='2000-01-01T00:00:00.000Z']){
   const s=structuredClone(state);mutate(s);
   await assert.rejects(completeDependencyRepairs(s,candidate,()=>new Date().toISOString(),g.harness.evidenceStore),{code:'DEPENDENCY_REPAIR_COMPLETION_INVALID'});
 }
});
