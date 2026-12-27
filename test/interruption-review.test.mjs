import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { makeFixture, startRun, feature, dispatchAndBind, recordResult, command } from './test-support.mjs';
import { sha256, digestJson, withoutKeys } from '../src/common/canonical.mjs';
import { featureContractDigest } from '../src/application/interruption-policy.mjs';
import { reviewableInterruptions, hasPendingIntervention, hasPendingResumableIntervention, applyPendingInterruptionReviews, interruptionContext, preparePendingDependencyRepair } from '../src/application/interruption-review.mjs';
import { decideInterruption } from '../src/application/interruption-policy.mjs';
import { sealInterruptionOutcome } from '../src/application/interruption-outcome.mjs';
import { advanceIdleInterruption, shouldRetryProjectLocalScope } from '../src/application/lifecycle-execution-service.mjs';
import { resolveAttemptCarryover } from '../src/kernel/attempt-carryover.mjs';
import { validateContinuousExecution } from '../src/common/continuous-execution.mjs';
import {prepareImplementationEvidenceInputs} from '../src/application/implementation-evidence-inputs.mjs';
import {captureWorkspace} from '../src/common/workspace-snapshot.mjs';

const blocked = { status: 'blocked', summary: 'Worker estimates too much remaining work.', changedFiles: [],
  failureClass: 'capacity-mismatch', blocker: { kind: 'capacity', summary: '44 estimated versus 36 capacity.' } };
const fixture = async (t, { reserve = null, continuous = false, projectOwned=false,inputCatalog=false, planning=false, upstream=false, extraUpstream=false } = {}) => {
  const f = await makeFixture(continuous ? {policy:{continuousExecution:validateContinuousExecution({version:'continuous-execution/1',recovery:{cyclesPerProblem:4,stagnantCycles:4}}),
    ...(projectOwned?{projectFilePolicy:{version:'project-files/1',mode:'project-owned',roots:['src'],protectedPaths:['.git']}}:{})}} : {}); t.after(f.cleanup);
  await mkdir(resolve(f.workspace, 'src'));
  await writeFile(resolve(f.workspace, 'src/owner.mjs'), 'export const existing = true;');
  if(inputCatalog){
    const input={path:'src/historical.json',sha256:sha256('independent historical input')};
    await writeFile(resolve(f.workspace,input.path),'independent historical input');
    await writeFile(resolve(f.workspace,'src/catalog.json'),JSON.stringify({version:'verification-input-catalog/1',inputs:[{...input,version:'prior',purpose:'historical-replay'}]}));
  }
  await startRun(f, { features: [
    ...(upstream ? [feature('producer', { stage: 'implementation' }, { allowedPaths: ['src/owner.mjs'] })] : []),
    ...(extraUpstream ? [feature('earlier-producer', { stage: 'implementation' }, { allowedPaths: ['src/owner.mjs'], dependsOn: ['producer'],
      acceptance: ['Contract 1: src/plan.json#/features/0/contracts'] })] : []),
    feature('owner', { stage: planning ? 'version-planning' : 'implementation', ...(reserve === null ? {} : { deliveryOwnerProposal: { id: 'owner', contracts: [], deliveryBatchReserve: reserve } }) },
      { logicalRoot: 'owner', allowedPaths: upstream ? ['src/consumer.mjs'] : ['src'], dependsOn: extraUpstream ? ['earlier-producer'] : upstream ? ['producer'] : [] }),
  ] });
  if (upstream) {
    const dispatched = await dispatchAndBind(f, 'run');
    await recordResult(f, 'run', dispatched.dispatch);
  }
  if (extraUpstream) {
    const dispatched = await dispatchAndBind(f, 'run');
    await recordResult(f, 'run', dispatched.dispatch);
  }
  const dispatched = await dispatchAndBind(f, 'run');
  const originalResult = planning ? { ...blocked, failureClass: 'planning-incomplete',
    blocker: { kind: 'verification', summary: 'The draft has an unresolved check order.' } } : upstream ? {
    ...blocked, failureClass: 'scope-blocker', blocker: { kind: 'scope', summary: 'A producer effect is unavailable.',
      repairCandidatePaths: ['src/owner.mjs'] },
  } : blocked;
  const state = (await recordResult(f, 'run', dispatched.dispatch, originalResult)).state;
  return { ...f, state };
};
const schedule = f => f.harness.scheduleInterruptionReview(f.projectId, 'run', 'owner', 'diagnose');
const reviewResult = async (f, dispatched, overrides = {}) => {
  const spec = dispatched.dispatch.featureSnapshot.metadata.intervention;
  const result={ status: 'completed', summary: 'Independent read-only diagnosis.', changedFiles: [], outputs: {
    diagnosis: { schemaId: 'execution-diagnosis-v1', evidenceRefs: ['src/owner.mjs'], value: {
      sourceSubmissionId: spec.sourceSubmissionId, contractDigest: spec.contractDigest, conclusion: 'in-scope',
      reason: 'Existing source eliminates rewriting; retain all original checks.',
      evidence: [{ path: 'src/owner.mjs', sha256: sha256(await readFile(resolve(f.workspace, 'src/owner.mjs'))) }],
      repairPaths: ['src/owner.mjs'], remainingWork: [{ work: 'Finish behavior', existingImplementation: 'Owner already exists.',
        remainingDevelopment: 'Wire one consumer.', verification: 'Run all approved checks.', unknowns: [], units: 4 }], ...overrides } } } };
  const value=result.outputs.diagnosis.value;
  value.contractReview={version:'contract-applicability/1',criteria:spec.subject.acceptance.map((criterion,index)=>({index,criterion,
    interpretation:'Preserve the original behavior and check; source establishes the present capability.',applicability:'applicable',evidencePaths:['src/owner.mjs']})),
    alternatives:(value.resolutionActions??[]).map(a=>({actionId:a.id,state:a.discovery?.status==='pending'?'remaining':'unavailable',
      reason:'Existing source and actual original attempt establish the recorded boundary.',attemptSubmissionIds:[spec.sourceSubmissionId]})),
    escalation:{requiredDecision:'Resolve the exact original input boundary.',missingInputs:['Independent original input.'],nextAction:'Supply and verify the exact input; preserve original acceptance.'}};
  return result;
};

test('continuous prerequisite without applicability analysis is clarified in the same Run before stopping',async t=>{
 const f=await fixture(t,{continuous:true,projectOwned:true});await schedule(f);
 const before=digestJson(f.state.attempts),contract=featureContractDigest(f.state.features[0]);
 let d=await dispatchAndBind(f,'run');const bad=await reviewResult(f,d,{conclusion:'external-prerequisite',repairPaths:[]});
 delete bad.outputs.diagnosis.value.contractReview;
 await recordResult(f,'run',d.dispatch,bad);
 let s=(await f.harness.applyInterruptionReview(f.projectId,'run',d.dispatch.featureId,'missing-contract-analysis')).state;
 assert.equal(s.features.find(f=>f.id==='owner').state,'blocked');assert(hasPendingIntervention(s));
 assert(s.decisions.at(-1).assessment.issues.some(i=>i.code==='CONTRACT_APPLICABILITY_REVIEW_REQUIRED'));
 d=await dispatchAndBind(f,'run');await recordResult(f,'run',d.dispatch,await reviewResult(f,d));
 s=(await f.harness.applyInterruptionReview(f.projectId,'run',d.dispatch.featureId,'interpreted-original-contract')).state;
 assert.equal(s.features.find(f=>f.id==='owner').state,'pending');
 assert.equal(featureContractDigest(s.features.find(f=>f.id==='owner')),contract);assert.equal(digestJson(s.attempts),before);
});

test('identical missing applicability corrections stop that failed strategy without creating an endless diagnostic loop',async t=>{
 const f=await fixture(t,{continuous:true,projectOwned:true});await schedule(f);let s;
 for(let i=0;i<2;i++){
   const d=await dispatchAndBind(f,'run'),bad=await reviewResult(f,d,{conclusion:'external-prerequisite',repairPaths:[]});
   delete bad.outputs.diagnosis.value.contractReview;await recordResult(f,'run',d.dispatch,bad);
   s=(await f.harness.applyInterruptionReview(f.projectId,'run',d.dispatch.featureId,`unchanged-missing-review-${i}`)).state;
 }
 assert.equal(hasPendingIntervention(s),false);assert.equal(s.features.find(f=>f.id==='owner').state,'blocked');
 assert.equal(s.features.filter(f=>f.kind==='execution-diagnostic').length,2);
});

test('supplemental strategy review reopens the same task without granting extra actions or resetting history',async t=>{
 const f=await fixture(t,{continuous:true,projectOwned:true});await schedule(f);
 const attempts=digestJson(f.state.attempts),contract=featureContractDigest(f.state.features[0]);
 const d=await dispatchAndBind(f,'run'),result=await reviewResult(f,d);
 const value=result.outputs.diagnosis.value;
 value.contractReview.alternatives=[
   {actionId:'previous-strategy',state:'attempted',reason:'Original failed task establishes the actual attempt.',attemptSubmissionIds:[value.sourceSubmissionId]},
   {actionId:'new-local-strategy',state:'remaining',reason:'Complete the original work with all checks retained.',attemptSubmissionIds:[]},
   {actionId:'change-acceptance',state:'protected',reason:'No acceptance waiver is authorized.',attemptSubmissionIds:[]}];
 await recordResult(f,'run',d.dispatch,result);
 const s=(await f.harness.applyInterruptionReview(f.projectId,'run',d.dispatch.featureId,'supplemental-strategy-review')).state;
 const owner=s.features.find(x=>x.id==='owner');
 assert.equal(owner.state,'pending');assert.equal(featureContractDigest(owner),contract);
 assert.equal(digestJson(s.attempts),attempts);assert.equal(s.submissions.filter(x=>x.featureId==='owner').length,1);
 assert.equal(s.features.length,2);assert.equal(hasPendingIntervention(s),false);
 const assessment=s.decisions.findLast(x=>x.kind==='execution-intervention-assessment').assessment;
 assert.equal(assessment.disposition,'accepted');assert.equal(assessment.contractReviewVerified,true);
 assert.deepEqual(assessment.inputAdmissions??[],[]);
 const next=await dispatchAndBind(f,'run');assert.equal(next.dispatch.featureId,'owner');
});

test('a future delivery prerequisite does not block in-scope planning with an executable next strategy', async t => {
  const cases = [
    { name: 'future delivery input', planning: true, marked: true, conclusion: 'in-scope', reopens: true },
    { name: 'missing remaining alternative', planning: true, marked: true, remainingAlternative: false, conclusion: 'in-scope', reopens: false },
    { name: 'current planning input', planning: true, marked: true, conclusion: 'external-prerequisite', reopens: false },
    { name: 'unclassified input', planning: true, marked: false, conclusion: 'in-scope', reopens: false },
    { name: 'unbound evidence', planning: true, marked: true, bound: false, conclusion: 'in-scope', reopens: false },
    { name: 'implementation input', planning: false, marked: true, conclusion: 'in-scope', reopens: false },
  ];
  for (const { name, planning, marked, conclusion, reopens, bound = true, remainingAlternative = true } of cases) await t.test(name, async t => {
    const f = await fixture(t, { continuous: true, projectOwned: true, planning });
    await schedule(f);
    const d = await dispatchAndBind(f, 'run');
    const path = 'src/owner.mjs';
    const ref = { path, sha256: sha256(await readFile(resolve(f.workspace, path))) };
    const result = await reviewResult(f, d, { conclusion, repairPaths: [],
      resolutionActions: [{ id: 'historic', kind: 'input-discovery', summary: 'Locate original receiver.', paths: [],
        discovery: { status: 'unavailable', catalogs: [ref], inputs: [] } }],
      remainingWork: [{ work: 'Reconcile dependency order', existingImplementation: 'A partial draft exists.',
        remainingDevelopment: 'Order the local producers and retain the original checks.',
        verification: 'Materialize and verify the draft against the original plan.', units: 4,
        unknowns: [{ question: 'When can the historical check run?', classification: 'external-prerequisite',
          action: 'Obtain the original receiver.', verification: 'Verify the original receiver identity.',
          unitsIncluded: false, actionId: 'historic' }] }] });
    const value = result.outputs.diagnosis.value;
    if (remainingAlternative) {
      value.contractReview.alternatives.push({ actionId: 'local-order', state: 'remaining',
        reason: 'The draft can be reconciled with current project inputs.', attemptSubmissionIds: [] });
    }
    if (marked) result.deliveryPrerequisites = [{ id: 'historic', classification: 'delivery-prerequisite',
      summary: 'Exact old receiver is unavailable.', reason: 'Required at the later delivery check.',
      evidence: [bound ? path : 'src/unbound.json'], affectedPaths: [path] }];
    await recordResult(f, 'run', d.dispatch, result);
    const s = (await f.harness.applyInterruptionReview(f.projectId, 'run', d.dispatch.featureId, 'future-delivery')).state;
    const owner = s.features.find(item => item.id === 'owner');
    const assessment = s.decisions.findLast(item => item.kind === 'execution-intervention-assessment').assessment;
    assert.equal(owner.state, reopens ? 'pending' : 'blocked');
    assert.equal(assessment.disposition, reopens ? 'accepted' : 'correction-required');
    assert.equal(assessment.inputDiscoveries[0].status, 'unavailable');
    assert.equal(featureContractDigest(owner), featureContractDigest(f.state.features[0]));
    assert.equal(digestJson(s.attempts), digestJson(f.state.attempts));
    if (reopens) {
      assert.deepEqual(assessment.deliveryPrerequisites, [{ ...result.deliveryPrerequisites[0], completionCredit: false }]);
      assert.match(owner.reopenReason, /Record the unavailable delivery inputs .*\(historic\)/);
      assert.equal(s.features.filter(item => item.kind === 'execution-diagnostic').length, 1);
      assert.equal((await dispatchAndBind(f, 'run')).dispatch.featureId, 'owner');
    } else {
      assert.equal(assessment.deliveryPrerequisites, undefined);
      assert(assessment.boundaries.some(item => item.actionId === 'historic'));
    }
  });
});

test('more than six different diagnostic corrections do not exhaust business repair or alter its contract',async t=>{
 const f=await fixture(t,{continuous:true,projectOwned:true});await schedule(f);
 let s;
 for(let i=0;i<8;i++){
   const d=await dispatchAndBind(f,'run');
   await recordResult(f,'run',d.dispatch,await reviewResult(f,d,{repairPaths:i<7?[`../rejected-${i}`]:['src/owner.mjs']}));
   s=(await f.harness.applyInterruptionReview(f.projectId,'run',d.dispatch.featureId,`correction-${i}`)).state;
 }
 assert.equal(s.metadata.interruptionLedger.length,8);
 assert.equal(s.features.find(x=>x.id==='owner').state,'pending');
 assert.equal(s.submissions.filter(x=>x.featureId==='owner').length,1);
 assert.equal(Object.values(s.attempts).find(a=>a.logicalRoot==='owner').failures,1);
});

for(const explicit of [false,true])test(`input preparation retains verified inventory and rejects drift; explicit selection=${explicit}`,async t=>{
 const f=await fixture(t,{continuous:true,projectOwned:true});await schedule(f);const d=await dispatchAndBind(f,'run');
 const candidate={path:'src/owner.mjs',sha256:sha256(await readFile(resolve(f.workspace,'src/owner.mjs')))};
 const original=f.state.features.find(x=>x.id==='owner');
 const result=await reviewResult(f,d,{conclusion:'external-prerequisite',repairPaths:[],
   resolutionActions:[{id:'admit',kind:'input-admission',summary:'Evaluate and register existing candidates.',paths:['src/catalog.json','src/owner.mjs'],
     admission:{candidates:[candidate],work:'Check independent provenance and exact original obligation mapping before writing a truthful catalog.',verification:'Run the full original check, keep failure if inputs are missing.'}}],
   remainingWork:[{work:'Evaluate and integrate input',existingImplementation:'Concrete candidate exists.',remainingDevelopment:'Authenticate, map, register and consume only if appropriate.',verification:'Original full semantic check.',units:4,
     unknowns:[{question:'Can this candidate satisfy the original historical acceptance?',classification:'external-prerequisite',action:'Evaluate existing material.',verification:'Authenticate and run original checks.',unitsIncluded:true,actionId:'admit'}]}]});
 await recordResult(f,'run',d.dispatch,result);
 const s=(await f.harness.applyInterruptionReview(f.projectId,'run',d.dispatch.featureId,'prepare-input')).state;
 const owner=s.features.find(x=>x.id==='owner');assert.equal(owner.state,'pending');
 assert.equal(featureContractDigest(owner),featureContractDigest(original));
 const assessment=s.decisions.findLast(x=>x.kind==='execution-intervention-assessment').assessment;
 assert.equal(assessment.acceptanceCredit,false);assert.equal(assessment.inputAdmissions[0].status,'preparation-required');
 const sourceSnapshot=await captureWorkspace(f.workspace);
 const args={state:s,feature:owner,authorityStore:f.harness.authorityStore,evidenceStore:f.harness.evidenceStore,sourceSnapshot};
 for(const invalid of [undefined,{...sourceSnapshot,root:resolve(f.workspace,'foreign')},
   {...sourceSnapshot,digest:'0'.repeat(64)},{...sourceSnapshot,files:[]}]){
   await assert.rejects(prepareImplementationEvidenceInputs({...args,sourceSnapshot:invalid}),{code:'INPUT_ADMISSION_SOURCE_DRIFT'});
 }
 const refs=await prepareImplementationEvidenceInputs(args);assert.equal(refs[0].kind,'input-admission-work');
 const context=JSON.parse(await readFile(refs[0].path,'utf8'));assert.equal(context.completionCredit,false);
 assert.match(context.instructions,/Never manufacture history/);
 // Both scheduler entry points must hand off the already verified source inventory.
 const scheduled=await f.harness.dispatch(f.projectId,'run',{...(explicit?{candidateFeatureIds:['owner']}:{}),maxConcurrency:1,runtimePluginId:'test-runtime'},command(s));
 assert.equal(scheduled.result.dispatches[0].featureId,'owner');
 await writeFile(resolve(f.workspace,candidate.path),'changed');
 await assert.rejects(prepareImplementationEvidenceInputs({...args,sourceSnapshot:await captureWorkspace(f.workspace)}),{code:'INPUT_ADMISSION_SOURCE_DRIFT'});
});

test('pending input discovery receives a read-only, accounted investigation; unavailable results do not reopen execution',async t=>{
 const f=await fixture(t,{continuous:true,projectOwned:true});await schedule(f);let d=await dispatchAndBind(f,'run');
 const actions=[{id:'history',kind:'input-discovery',summary:'Locate exact historic inputs.',paths:[],discovery:{status:'pending',catalogs:[],inputs:[]}}];
 await recordResult(f,'run',d.dispatch,await reviewResult(f,d,{conclusion:'external-prerequisite',repairPaths:[],resolutionActions:actions}));
 let s=(await f.harness.applyInterruptionReview(f.projectId,'run',d.dispatch.featureId,'discover-input')).state;
 assert.equal(s.features.find(f=>f.id==='owner').state,'blocked');
 assert.equal(s.features.filter(f=>f.kind==='execution-diagnostic'&&f.state==='pending').length,1);
 const before=digestJson(s.attempts);d=await dispatchAndBind(f,'run');assert.equal(d.dispatch.featureSnapshot.allowedPaths.length,0);
 const ref={path:'src/owner.mjs',sha256:sha256(await readFile(resolve(f.workspace,'src/owner.mjs')))};
 actions[0].discovery={status:'unavailable',catalogs:[ref],inputs:[]};
 await recordResult(f,'run',d.dispatch,await reviewResult(f,d,{conclusion:'external-prerequisite',repairPaths:[],resolutionActions:actions}));
 s=(await f.harness.applyInterruptionReview(f.projectId,'run',d.dispatch.featureId,'unavailable')).state;
 assert.equal(s.features.find(f=>f.id==='owner').state,'blocked');assert.equal(hasPendingIntervention(s),false);
 const decision=decideInterruption({...interruptionContext(s,s.features.find(f=>f.id==='owner')),capabilities:[]});
 assert.equal(decision.category,'prerequisite');assert.equal(digestJson(s.attempts),before);
});

test('verified discovered inputs reach the original consumer without acceptance credit and are rechecked before handoff',async t=>{
 const f=await fixture(t,{continuous:true,projectOwned:true,inputCatalog:true});await schedule(f);const d=await dispatchAndBind(f,'run');
 const ref=async path=>({path,sha256:sha256(await readFile(resolve(f.workspace,path)))});
 const catalog=await ref('src/catalog.json'),input=await ref('src/historical.json');
 const result=await reviewResult(f,d,{conclusion:'external-prerequisite',repairPaths:[],
   resolutionActions:[{id:'historic',kind:'input-discovery',summary:'Found exact catalog input.',paths:[],discovery:{status:'found',catalogs:[catalog],inputs:[input]}}],
   remainingWork:[{work:'Verify historical input',existingImplementation:'Receiver exists.',remainingDevelopment:'Consume discovered input.',verification:'Full unchanged check.',units:2,
     unknowns:[{question:'Which historical input?',classification:'external-prerequisite',action:'Read pinned catalog.',verification:'Original historical semantic checks.',unitsIncluded:true,actionId:'historic'}]}]});
 await recordResult(f,'run',d.dispatch,result);
 const s=(await f.harness.applyInterruptionReview(f.projectId,'run',d.dispatch.featureId,'found')).state;
 assert.equal(s.features.find(f=>f.id==='owner').state,'pending');
 const args={state:s,feature:s.features.find(f=>f.id==='owner'),authorityStore:f.harness.authorityStore,evidenceStore:f.harness.evidenceStore};
 const inputs=await prepareImplementationEvidenceInputs(args);assert.equal(inputs.length,1);assert.equal(inputs[0].kind,'verified-input-discovery');
 const context=JSON.parse(await readFile(inputs[0].path,'utf8'));assert.equal(context.completionCredit,false);assert.deepEqual(context.inputDiscoveries[0].inputs,[input]);
 await writeFile(resolve(f.workspace,input.path),'drift');
 await assert.rejects(prepareImplementationEvidenceInputs(args),{code:'INPUT_DISCOVERY_EVIDENCE_INVALID'});
});

test('a repeatedly failed strategy is sealed as rejected and cannot create a pending-review spin',async t=>{
 const f=await fixture(t,{continuous:true});await schedule(f);
 let d=await dispatchAndBind(f,'run');await recordResult(f,'run',d.dispatch,await reviewResult(f,d));
 await f.harness.applyInterruptionReview(f.projectId,'run',d.dispatch.featureId,'first-review');
 let s;
 for(let i=0;i<2;i++){
   d=await dispatchAndBind(f,'run');s=(await recordResult(f,'run',d.dispatch,blocked)).state;
   if(i===0)s=(await f.harness.kernel.reopenFeature(f.projectId,'run',{featureId:'owner',reason:'One bounded retry of approved strategy'},command(s))).state;
 }
 await f.harness.scheduleInterruptionReview(f.projectId,'run','owner','next-review');
 d=await dispatchAndBind(f,'run');await recordResult(f,'run',d.dispatch,await reviewResult(f,d));
 s=(await f.harness.applyInterruptionReview(f.projectId,'run',d.dispatch.featureId,'reject-repeated-strategy')).state;
 assert.equal(s.features.find(x=>x.id==='owner').state,'blocked');
 assert(s.decisions.some(x=>x.kind==='execution-strategy-rejected'));
 assert.equal(hasPendingIntervention(s),false);
 assert.equal((await applyPendingInterruptionReviews(f.harness,s,'no-spin')).revision,s.revision);
});

test('unknown committed blocker reserves a read-only native task, accounts review, and reopens only the original unchanged contract', async t => {
  const f = await fixture(t); const before = featureContractDigest(f.state.features[0]);
  const attempts = digestJson(f.state.attempts);
  assert.equal(reviewableInterruptions(f.state).length, 1);
  const reserved = await schedule(f);
  assert.equal(reserved.state.metadata.interruptionLedger.length, 1);
  assert(hasPendingIntervention(reserved.state));
  assert.equal(reserved.state.features[0].state, 'blocked');
  const dispatched = await dispatchAndBind(f, 'run');
  assert.equal(dispatched.dispatch.featureSnapshot.kind, 'execution-diagnostic');
  assert.deepEqual(dispatched.dispatch.featureSnapshot.allowedPaths, []);
  const completed = (await recordResult(f, 'run', dispatched.dispatch, await reviewResult(f, dispatched))).state;
  assert.equal(completed.features[0].state, 'blocked');
  const applied = await f.harness.applyInterruptionReview(f.projectId, 'run', dispatched.dispatch.featureId, 'review');
  assert.equal(applied.state.features[0].state, 'pending');
  assert.equal(featureContractDigest(applied.state.features[0]), before);
  assert.equal(digestJson(applied.state.attempts), attempts);
  assert.equal(applied.state.metadata.interruptionLedger.length, 1);
  assert.equal(applied.state.decisions[0].actor, 'harness');
  assert.equal(applied.state.decisions[0].decision, 'verified');
  assert.equal((await dispatchAndBind(f, 'run')).dispatch.featureId, 'owner');
});

test('invalid repair scope gets one accounted clarification, never an expanded write grant or an unhandled exception', async t => {
  const f = await fixture(t); await schedule(f);
  const dispatched = await dispatchAndBind(f, 'run');
  const bad = await reviewResult(f, dispatched, { repairPaths: ['outside/owned-by-someone-else'] });
  await recordResult(f, 'run', dispatched.dispatch, bad);
  const corrected = await f.harness.applyInterruptionReview(f.projectId, 'run', dispatched.dispatch.featureId, 'bad-review');
  assert.equal(corrected.state.features[0].state, 'blocked');
  assert.equal(corrected.state.metadata.interruptionLedger.length, 2);
  const clarification = await dispatchAndBind(f, 'run');
  assert.equal(clarification.dispatch.featureSnapshot.metadata.intervention.correctionOf, corrected.state.submissions.at(-1).submissionId);
  assert.deepEqual(clarification.dispatch.featureSnapshot.allowedPaths, []);
  await recordResult(f, 'run', clarification.dispatch, await reviewResult(f, clarification, { repairPaths: ['outside'] }));
  const exhausted = await f.harness.applyInterruptionReview(f.projectId, 'run', clarification.dispatch.featureId, 'still-invalid');
  assert.equal(exhausted.result.correctionScheduled, false);
  assert.equal(exhausted.state.metadata.interruptionLedger.length, 2);
  assert.equal(hasPendingIntervention(exhausted.state), false);
  assert.equal(exhausted.state.features[0].state, 'blocked');
});

test('mixed historical evidence and ordinary pending verification are clarified inside the original allowance, then only the original task reopens', async t => {
  const f = await fixture(t); await schedule(f);
  await writeFile(resolve(f.workspace, 'historical.log'), 'old passed output is observation only');
  const log = { path: 'historical.log', sha256: sha256(await readFile(resolve(f.workspace, 'historical.log'))) };
  const first = await dispatchAndBind(f, 'run');
  const bad = await reviewResult(f, first);
  bad.outputs.diagnosis.value.evidence.push(log);
  bad.outputs.diagnosis.value.remainingWork[0].unknowns = ['Fresh tests have not run.'];
  await recordResult(f, 'run', first.dispatch, bad);
  const before = await f.harness.authorityStore.read(f.projectId, 'run');
  const originalResultDigest = before.submissions.at(-1).submissionDigest;
  const corrected = await f.harness.applyInterruptionReview(f.projectId, 'run', first.dispatch.featureId, 'assess-mixed');
  assert.equal(corrected.state.features[0].state, 'blocked');
  const second = await dispatchAndBind(f, 'run');
  const feedback = second.dispatch.featureSnapshot.metadata.intervention.validationFeedback;
  assert.deepEqual(feedback.issues.map(item => item.code), ['SOURCE_EVIDENCE_REQUIRED', 'QUESTION_DISPOSITION_REQUIRED']);
  const good = await reviewResult(f, second, { observations: [log] });
  good.outputs.diagnosis.value.remainingWork[0].unknowns = [{ question: 'Fresh tests have not run.',
    classification: 'verification-pending', action: 'Execute the original declared checks after development.',
    verification: 'Retain every original check and failed result.', unitsIncluded: true }];
  await recordResult(f, 'run', second.dispatch, good);
  const accepted = await f.harness.applyInterruptionReview(f.projectId, 'run', second.dispatch.featureId, 'accept-clarified');
  assert.equal(accepted.state.features[0].state, 'pending');
  assert.equal(accepted.state.metadata.interruptionLedger.length, 2);
  assert.equal(accepted.state.submissions.find(item => item.submissionDigest === originalResultDigest).result.outputs.diagnosis.value.evidence.length, 2);
  const assessment = accepted.state.decisions.findLast(item => item.kind === 'execution-intervention-assessment').assessment;
  assert.equal(assessment.observations[0].acceptanceCredit, false);
  const sealed = await f.harness.evidenceStore.read(assessment.observations[0].evidenceRef);
  assert.equal(sealed.bytes.toString(), 'old passed output is observation only');
  assert.equal((await dispatchAndBind(f, 'run')).dispatch.featureId, 'owner');
});

test('typed external questions cannot be relabeled as permission to continue', async t => {
  const f = await fixture(t); await schedule(f); const first = await dispatchAndBind(f, 'run');
  const result = await reviewResult(f, first);
  result.outputs.diagnosis.value.remainingWork[0].unknowns = [{ question: 'External dependency is unavailable.',
    classification: 'external-prerequisite', action: 'Obtain exact external input.', verification: 'Verify the input digest.', unitsIncluded: true }];
  await recordResult(f, 'run', first.dispatch, result);
  const applied = await f.harness.applyInterruptionReview(f.projectId, 'run', first.dispatch.featureId, 'external');
  assert.equal(applied.state.features[0].state, 'blocked');
  assert.equal(applied.state.metadata.interruptionLedger.length, 1);
  assert.equal(hasPendingIntervention(applied.state), false);
});

test('honest unresolved and external costs block without spending a format clarification', async t => {
  for (const classification of ['unresolved', 'external-prerequisite', 'contract-change']) {
    const f = await fixture(t); await schedule(f); const first = await dispatchAndBind(f, 'run');
    const result = await reviewResult(f, first, { conclusion: classification });
    result.outputs.diagnosis.value.remainingWork[0].unknowns = [{ question: 'The prerequisite cost or authority is not established.',
      classification, action: 'Obtain concrete source-bound reconciliation.', verification: 'Retain the original complete contract.', unitsIncluded: false }];
    await recordResult(f, 'run', first.dispatch, result);
    const applied = await f.harness.applyInterruptionReview(f.projectId, 'run', first.dispatch.featureId, `boundary-${classification}`);
    const assessment = applied.state.decisions.findLast(row => row.kind === 'execution-intervention-assessment').assessment;
    assert.equal(assessment.disposition, 'blocked');
    assert.deepEqual(assessment.issues, []);
    assert.equal(assessment.boundaries[0].classification, classification);
    assert.equal(applied.state.metadata.interruptionLedger.length, 1);
    assert.equal(applied.state.features[0].state, 'blocked');
    assert.equal(hasPendingIntervention(applied.state), false);
  }
});

test('ordinary uncosted work still requires clarification', async t => {
  const f = await fixture(t); await schedule(f); const first = await dispatchAndBind(f, 'run');
  const result = await reviewResult(f, first);
  result.outputs.diagnosis.value.remainingWork[0].unknowns = [{ question: 'A normal check remains.',
    classification: 'verification-pending', action: 'Run the original check.', verification: 'Keep all assertions.', unitsIncluded: false }];
  await recordResult(f, 'run', first.dispatch, result);
  const applied = await f.harness.applyInterruptionReview(f.projectId, 'run', first.dispatch.featureId, 'uncosted');
  assert.equal(applied.state.metadata.interruptionLedger.length, 2);
  assert.equal(applied.state.features.at(-1).metadata.intervention.validationFeedback.issues[0].code, 'QUESTION_DISPOSITION_REQUIRED');
});

test('a reserved clarification and original diagnosis survive formal replacement without a third reservation', async t => {
  const f = await fixture(t); await schedule(f); const first = await dispatchAndBind(f, 'run');
  await recordResult(f, 'run', first.dispatch, await reviewResult(f, first, { repairPaths: ['outside'] }));
  await f.harness.applyInterruptionReview(f.projectId, 'run', first.dispatch.featureId, 'clarify-before-recovery');
  const prior = await f.harness.authorityStore.read(f.projectId, 'run');
  const next = await f.harness.kernel.startRun({ projectId: f.projectId, runId: 'replacement', profileId: prior.profile.id,
    profileConfig: prior.profile.config, features: [f.state.features[0]], sourceDigest: prior.sourceDigest,
    pluginSetDigest: prior.pluginSetDigest, policyDigest: prior.policyDigest, metadata: prior.metadata,
    attemptCarryover: { logicalRoots: ['owner'], sources: [{ runId: prior.runId, authorityDigest: prior.authorityDigest }] } }, command());
  assert.equal(next.state.features.filter(item => item.kind === 'execution-diagnostic').length, 2);
  assert.equal(next.state.metadata.interruptionLedger.length, 2);
  assert(next.state.submissions.some(item => item.submissionId === prior.submissions.at(-1).submissionId));
  assert(hasPendingIntervention(next.state));
  const spec = next.state.features.find(item => item.kind === 'execution-diagnostic' && item.state === 'pending').metadata.intervention;
  assert(spec.correctionOf);
  assert.equal(await f.harness.scheduleInterruptionReview(f.projectId, 'replacement', 'owner', 'no-free-review'), null);
  const second = await f.harness.kernel.startRun({ projectId: f.projectId, runId: 'second-replacement', profileId: next.state.profile.id,
    profileConfig: next.state.profile.config, features: [f.state.features[0]], sourceDigest: next.state.sourceDigest,
    pluginSetDigest: next.state.pluginSetDigest, policyDigest: next.state.policyDigest, metadata: next.state.metadata,
    attemptCarryover: { logicalRoots: ['owner'], sources: [{ runId: next.state.runId, authorityDigest: next.state.authorityDigest }] } }, command());
  assert.deepEqual(second.state.metadata.interruptionLedger, next.state.metadata.interruptionLedger);
  assert.deepEqual(second.state.submissions.find(item => item.submissionId === spec.correctionOf),
    prior.submissions.find(item => item.submissionId === spec.correctionOf));
  assert.equal(second.state.features.filter(item => item.kind === 'execution-diagnostic' && item.state === 'pending').length, 1);
});

test('assessment-to-reservation crash resumes its exact clarification once, retaining the original diagnostic', async t => {
  const f = await fixture(t); await schedule(f); const first = await dispatchAndBind(f, 'run');
  const observation = { path: 'README.md', sha256: sha256(await readFile(resolve(f.workspace, 'README.md'))) };
  await recordResult(f, 'run', first.dispatch, await reviewResult(f, first, { repairPaths: ['outside'], observations: [observation] }));
  const scheduleIntervention = f.harness.kernel.scheduleIntervention;
  f.harness.kernel.scheduleIntervention = async () => { throw new Error('simulated process loss after assessment'); };
  await assert.rejects(f.harness.applyInterruptionReview(f.projectId, 'run', first.dispatch.featureId, 'crash'), /simulated process loss/);
  f.harness.kernel.scheduleIntervention = scheduleIntervention;
  const prior = await f.harness.authorityStore.read(f.projectId, 'run');
  assert.equal(prior.metadata.interruptionLedger.length, 1);
  assert(hasPendingIntervention(prior));
  const resumed = await applyPendingInterruptionReviews(f.harness, prior, 'resume-assessment');
  assert.equal(resumed.metadata.interruptionLedger.length, 2);
  assert.equal(resumed.features.filter(item => item.kind === 'execution-diagnostic').length, 2);
  assert.equal((await applyPendingInterruptionReviews(f.harness, resumed, 'resume-again')).revision, resumed.revision);
});

test('a model correction claim without a verified assessment cannot reserve another diagnostic', async t => {
  const f = await fixture(t); await schedule(f); const first = await dispatchAndBind(f, 'run');
  const current = (await recordResult(f, 'run', first.dispatch, await reviewResult(f, first))).state;
  const original = current.submissions[0], diagnostic = current.submissions.at(-1), parent = current.features[0];
  const context = interruptionContext(current, parent);
  const decision = decideInterruption({ ...context, problem: { ...context.problem, correctionOf: diagnostic.submissionId, assessmentId: 'invented-assessment' },
    facts: { ...context.facts, diagnosticCorrectionVerified: true }, capabilities: [{ id: 'review', operation: 'diagnose', available: true, authorized: true, evidenceBound: true, readOnly: true }] });
  const proof = await f.harness.evidenceStore.put(decision, { projectId: f.projectId, runId: 'run', featureId: parent.id,
    epoch: current.epoch, generation: current.generation, sourceDigest: current.sourceDigest });
  const candidate = structuredClone(current.features[1]);
  candidate.id = `diagnostic/${digestJson({ root: parent.logicalRoot, submissionId: original.submissionId, correctionOf: diagnostic.submissionId })}`;
  Object.assign(candidate.metadata.intervention, { correctionOf: diagnostic.submissionId, assessmentId: 'invented-assessment', decisionRef: proof.ref });
  await assert.rejects(f.harness.kernel.scheduleIntervention(f.projectId, 'run', { sourceFeatureId: parent.id,
    sourceSubmissionId: original.submissionId, evidenceRef: proof.ref, feature: candidate }, command(current)), { code: 'INTERVENTION_CORRECTION_INVALID' });
});

test('missing, escaping and changed observations never become source evidence or acceptance', async t => {
  for (const path of ['missing.log', '../outside.log', 'changed.log']) {
    const f = await fixture(t); await schedule(f); const first = await dispatchAndBind(f, 'run');
    if (path === 'changed.log') await writeFile(resolve(f.workspace, path), 'changed bytes');
    await recordResult(f, 'run', first.dispatch, await reviewResult(f, first, { observations: [{ path, sha256: '0'.repeat(64) }] }));
    const assessed = await f.harness.applyInterruptionReview(f.projectId, 'run', first.dispatch.featureId, 'invalid-observation');
    assert.equal(assessed.state.features[0].state, 'blocked');
    assert.equal(assessed.state.features.at(-1).metadata.intervention.validationFeedback.issues[0].code, 'OBSERVATION_INVALID');
  }
});

test('a smaller approved reserve bounds clarification rather than increasing the allowance', async t => {
  const f = await fixture(t, { reserve: 1 }); await schedule(f); const first = await dispatchAndBind(f, 'run');
  await recordResult(f, 'run', first.dispatch, await reviewResult(f, first, { repairPaths: ['outside'] }));
  const result = await f.harness.applyInterruptionReview(f.projectId, 'run', first.dispatch.featureId, 'no-reserve');
  assert.equal(result.result.correctionScheduled, false);
  assert.equal(result.state.metadata.interruptionLedger.length, 1);
  assert.equal(result.state.features.length, 2);
  assert.equal(hasPendingIntervention(result.state), false);
});

test('a crash after accepted assessment resumes reopening without repeating diagnosis or approval', async t => {
  const f = await fixture(t); await schedule(f); const first = await dispatchAndBind(f, 'run');
  await recordResult(f, 'run', first.dispatch, await reviewResult(f, first));
  const reopen = f.harness.kernel.reopenFeature;
  f.harness.kernel.reopenFeature = async () => { throw new Error('simulated process loss before reopen'); };
  await assert.rejects(f.harness.applyInterruptionReview(f.projectId, 'run', first.dispatch.featureId, 'crash-accepted'), /simulated process loss/);
  f.harness.kernel.reopenFeature = reopen;
  const state = await f.harness.authorityStore.read(f.projectId, 'run');
  const resumed = await applyPendingInterruptionReviews(f.harness, state, 'resume-accepted');
  assert.equal(resumed.features[0].state, 'pending');
  assert.equal(resumed.metadata.interruptionLedger.length, 1);
  assert.equal(resumed.decisions.filter(item => item.kind === 'execution-intervention').length, 1);
});

test('contract changes stay blocked while unclassified questions get bounded clarification without approving a plan', async t => {
  for (const [name, overrides] of [
    ['contract', { conclusion: 'contract-change' }],
    ['unknown', { remainingWork: [{ work: 'Unknown dependency', existingImplementation: 'Some exists.', remainingDevelopment: 'Unknown.', verification: 'All original checks.', unknowns: ['Needs source proof.'], units: 1 }] }],
  ]) {
    const f = await fixture(t); await schedule(f); const dispatched = await dispatchAndBind(f, 'run');
    await recordResult(f, 'run', dispatched.dispatch, await reviewResult(f, dispatched, overrides));
    await f.harness.applyInterruptionReview(f.projectId, 'run', dispatched.dispatch.featureId, `review-${name}`);
    const state = await f.harness.authorityStore.read(f.projectId, 'run');
    assert.equal(state.features[0].state, 'blocked'); assert(!state.decisions.some(item => item.kind === 'execution-intervention'));
    assert.equal(state.metadata.interruptionLedger.length, name === 'unknown' ? 2 : 1);
    assert.equal(reviewableInterruptions(state).length, 0);
  }
});

test('terminal recovery reports a verified contract decision for the current blocker only', async t => {
  const f = await fixture(t, { continuous: true, projectOwned: true });
  await schedule(f);
  const dispatched = await dispatchAndBind(f, 'run');
  const result = await reviewResult(f, dispatched, { conclusion: 'contract-change', repairPaths: [],
    resolutionActions: [{ id: 'producer-contract', kind: 'blocked', summary: 'Approve the producer obligation.', paths: [] }],
  });
  result.outputs.diagnosis.value.remainingWork[0].unknowns = [{
    question: 'The producer contract does not authorize this effect.', classification: 'contract-change',
    action: 'Approve the bounded producer obligation.', actionId: 'producer-contract',
    verification: 'Preserve every original check.', unitsIncluded: false,
  }];
  const observed = await recordResult(f, 'run', dispatched.dispatch, result);
  const finish = state => sealInterruptionOutcome(f.harness, f.harness, { planDigest: 'test-plan' }, {
    status: 'attention-required', reason: 'blocked-dependencies', state,
  });
  assert.notEqual((await finish({ ...observed.state, status: 'superseded' })).interruption.category, 'contract');

  const { state } = await f.harness.applyInterruptionReview(f.projectId, 'run', dispatched.dispatch.featureId, 'verified-contract');
  const assessment = state.decisions.findLast(row => row.kind === 'execution-intervention-assessment');
  assert.equal(assessment.assessment.contractReviewVerified, true);
  assert.notEqual((await finish({ ...state, status: 'superseded', sourceDigest: 'different-source' })).interruption.category, 'contract');
  const outcome = await finish(state);
  assert.equal(outcome.interruption.category, 'contract');
  assert(outcome.interruption.evidenceRefs.includes(assessment.evidenceRef));
  assert.equal(outcome.coordination.userInputRequired, true);
  assert.equal(outcome.coordination.requiredDecision, 'approve-minimal-contract-delta');
  assert.equal(outcome.state.features[0].state, 'blocked');
});

test('a protected stop must review a completed current dependency before escalating', async t => {
  for (const covered of [true, false]) await t.test(covered ? 'in-scope repair resumes' : 'verified boundary stops', async t => {
    const f = await fixture(t, { continuous: true, projectOwned: true, upstream: true });
    const sourcePath = 'src/owner.mjs';
    const producer = f.state.features.find(item => item.id === 'producer');
    const producerDigest = featureContractDigest(producer);
    const escalation = { conclusion: 'contract-change', repairPaths: [],
      resolutionActions: [{ id: 'producer-contract', kind: 'blocked', summary: 'Approve a producer obligation.', paths: [sourcePath] }],
    };
    const escalate = async dispatched => {
      const result = await reviewResult(f, dispatched, escalation);
      result.outputs.diagnosis.value.remainingWork[0].unknowns = [{
        question: 'The producer may not cover this case.', classification: 'contract-change', actionId: 'producer-contract',
        action: 'Review exact producer boundaries.', verification: 'Preserve original checks.', unitsIncluded: false,
      }];
      return result;
    };
    await schedule(f);
    let dispatched = await dispatchAndBind(f, 'run');
    const initial = await escalate(dispatched);
    initial.outputs.diagnosis.value.resolutionActions = [{ ...escalation.resolutionActions[0], paths: [] }];
    const observed = (await recordResult(f, 'run', dispatched.dispatch, initial)).state;
    const projected = await preparePendingDependencyRepair({ state: observed, project: await f.harness.projectRegistry.get(f.projectId),
      kernel: f.harness.kernel, evidenceStore: f.harness.evidenceStore, authorityStore: f.harness.authorityStore });
    assert.equal(projected.result.clarification, true);
    assert.deepEqual(await f.harness.authorityStore.read(f.projectId, 'run'), observed);
    const corrected = await advanceIdleInterruption({ api: f.harness, state: observed, commandId: 'verify-stop-review' });
    const pending = corrected.features.find(item => item.id === projected.result.featureId);
    assert.deepEqual(pending.allowedPaths, []);
    assert.equal(pending.metadata.intervention.subject.dependencies[0].completionSubmissionId, producer.submissionId);
    assert.equal(pending.metadata.intervention.validationFeedback.issues.find(item => item.code === 'DEPENDENCY_STOP_REVIEW_REQUIRED')
      .owners[0].ownerDigest, producerDigest);

    const producerReview = { ownerFeatureId: producer.id, ownerDigest: producerDigest,
      ownerSubmissionId: producer.submissionId, criterion: producer.acceptance[0],
      reason: 'The original procedure accepts only single-audience effects; this request changes that behavior.', evidencePaths: [sourcePath] };
    dispatched = await dispatchAndBind(f, 'run');
    const thin = await escalate(dispatched);
    thin.outputs.diagnosis.value.contractReview.dependencyReviews = [producerReview];
    const previousPolicy = (await recordResult(f, 'run', dispatched.dispatch, thin)).state;
    const proof = async state => sealInterruptionOutcome(f.harness, f.harness, { planDigest: 'test-plan' }, {
      status: 'attention-required', reason: 'blocked-dependencies', state,
    });
    // A previously accepted stop with no exact change proof must not keep its terminal authority.
    const archived = structuredClone(previousPolicy);
    archived.decisions.push({ kind: 'execution-intervention-assessment', disposition: 'blocked',
      featureId: 'owner', reviewSubmissionId: archived.features.find(f => f.id === dispatched.dispatch.featureId).submissionId,
      sourceSubmissionId: thin.outputs.diagnosis.value.sourceSubmissionId, sourceDigest: archived.sourceDigest,
      contractDigest: thin.outputs.diagnosis.value.contractDigest, evidenceRef: 'archived-assessment',
      assessment: { contractReviewVerified: true, issues: [], boundaries: [{ classification: 'contract-change' }] } });
    assert.notEqual((await proof(archived)).interruption.category, 'contract');
    const clarified = await advanceIdleInterruption({ api: f.harness, state: previousPolicy, commandId: 'verify-material-change' });
    const next = clarified.features.find(item => item.kind === 'execution-diagnostic' && item.state === 'pending');
    assert(next.metadata.intervention.validationFeedback.issues.some(item => item.code === 'MATERIAL_CONTRACT_CHANGE_REVIEW_REQUIRED'));
    assert.deepEqual(next.allowedPaths, []);

    dispatched = await dispatchAndBind(f, 'run');
    const result = covered ? await reviewResult(f, dispatched, { repairPaths: [],
      resolutionActions: [{ id: 'producer-repair', kind: 'dependency-repair', summary: 'Fix the covered producer behavior.',
        paths: [sourcePath], ownerFeatureId: producer.id, ownerContractDigest: producerDigest }],
    }) : await escalate(dispatched);
    const contractReview = result.outputs.diagnosis.value.contractReview;
    if (covered) {
      contractReview.alternatives[0].state = 'remaining';
      contractReview.dependencyReviews = [{ ...producerReview, reason: 'The existing procedure can preserve all original effects while completing the same transaction.' }];
    } else {
      contractReview.dependencyReviews = [producerReview];
      contractReview.materialChange = { featureId: producer.id, criterion: producer.acceptance[0],
        change: 'Permit effects visible to both audiences from a single protected procedure.',
        whyPreservationFails: 'This changes the authorized audience of the existing effect and the consumer cannot meet both requirements.',
        evidencePaths: [sourcePath] };
    }
    await recordResult(f, 'run', dispatched.dispatch, result);
    const { state } = await f.harness.applyInterruptionReview(f.projectId, 'run', dispatched.dispatch.featureId, 'finish-stop-review');
    assert.equal(state.features.find(item => item.id === 'owner').state, 'blocked');
    if (covered) {
      assert.equal((await dispatchAndBind(f, 'run')).dispatch.featureId, 'producer');
    } else {
      assert.equal(hasPendingIntervention(state), false);
      const outcome = await proof(state);
      assert.equal(outcome.coordination.requiredDecision, 'approve-minimal-contract-delta');
    }
  });
});

test('partial dependency review progress gets a narrowly targeted correction before a protected stop', async t => {
  const f = await fixture(t, { continuous: true, projectOwned: true, upstream: true, extraUpstream: true });
  const sourcePath = 'src/owner.mjs';
  const producer = f.state.features.find(item => item.id === 'producer');
  const earlier = f.state.features.find(item => item.id === 'earlier-producer');
  const row = (owner, criterion) => ({ ownerFeatureId: owner.id, ownerDigest: featureContractDigest(owner),
    ownerSubmissionId: owner.submissionId, criterion, reason: 'This contract covers single-audience effects only.', evidencePaths: [sourcePath] });
  await schedule(f);
  let state;
  for (const [attempt, reviews] of [[], [row(producer, producer.acceptance[0]), row(earlier, 'Expanded contract text')],
    [row(producer, producer.acceptance[0]), row(earlier, earlier.acceptance[0])]].entries()) {
    const dispatched = await dispatchAndBind(f, 'run');
    const result = await reviewResult(f, dispatched, { conclusion: 'contract-change', repairPaths: [],
      resolutionActions: [{ id: 'contract', kind: 'blocked', summary: 'Approve the producer obligation.', paths: [sourcePath] }],
    });
    const value = result.outputs.diagnosis.value;
    value.remainingWork[0].unknowns = [{ question: 'Does the approved producer cover mixed audiences?',
      classification: 'contract-change', actionId: 'contract', action: 'Resolve the exact producer scope.',
      verification: 'Preserve original checks.', unitsIncluded: false }];
    value.contractReview.dependencyReviews = reviews;
    if (attempt === 2) value.contractReview.materialChange = {
      featureId: producer.id, criterion: producer.acceptance[0], evidencePaths: [sourcePath],
      change: 'Authorize mixed audiences within one effect.',
      whyPreservationFails: 'Both relevant approved owners only support single-audience effects, and grouping independent commits violates consumer atomicity.',
    };
    await recordResult(f, 'run', dispatched.dispatch, result);
    state = (await f.harness.applyInterruptionReview(f.projectId, 'run', dispatched.dispatch.featureId, `stop-review-${attempt}`)).state;
    if (attempt < 2) {
      const pending = state.features.find(item => item.kind === 'execution-diagnostic' && item.state === 'pending');
      assert(pending, 'A strict reduction in missing reviews must allow the next correction.');
      assert.deepEqual(pending.allowedPaths, []);
      const owners = pending.metadata.intervention.validationFeedback.issues.find(item => item.code === 'DEPENDENCY_STOP_REVIEW_REQUIRED').owners;
      assert.equal(owners.length, 2 - attempt);
      assert.deepEqual(owners.find(owner => owner.ownerFeatureId === earlier.id).criteria, earlier.acceptance);
      if (attempt === 1) {
        const projected = await f.harness.kernel.prepareRun({ projectId: f.projectId, runId: 'review-replacement',
          profileId: state.profile.id, profileConfig: state.profile.config, features: f.state.features,
          sourceDigest: state.sourceDigest, pluginSetDigest: state.pluginSetDigest, policyDigest: state.policyDigest,
          metadata: state.metadata, attemptCarryover: { logicalRoots: ['owner'], sources: [{ runId: state.runId,
            authorityDigest: state.authorityDigest }] } });
        assert.deepEqual(projected.decisions.filter(item => item.kind === 'execution-intervention-assessment'),
          state.decisions.filter(item => item.kind === 'execution-intervention-assessment'));
      }
    }
  }
  assert.equal(hasPendingIntervention(state), false);
  assert.equal(state.features.find(item => item.id === 'owner').state, 'blocked');
  const outcome = await sealInterruptionOutcome(f.harness, f.harness, { planDigest: 'test-plan' }, {
    status: 'attention-required', reason: 'blocked-dependencies', state,
  });
  assert.equal(outcome.coordination.requiredDecision, 'approve-minimal-contract-delta');
});

test('review history survives formal attempt transfer and an unchanged blocker cannot reserve another review', async t => {
  const f = await fixture(t); const reserved = await schedule(f);
  assert.equal(await f.harness.scheduleInterruptionReview(f.projectId, 'run', 'owner', 'again'), null);
  const dispatched = await dispatchAndBind(f, 'run');
  await recordResult(f, 'run', dispatched.dispatch, { ...blocked, summary: 'Read-only review could not resolve the required external input.' });
  const prior = await f.harness.authorityStore.read(f.projectId, 'run');
  const transfer = await resolveAttemptCarryover({ projectId: f.projectId, runId: 'replacement', attemptCarryover: {
    logicalRoots: ['owner'], sources: [{ runId: prior.runId, authorityDigest: prior.authorityDigest }] } }, [f.state.features[0]], f.harness.authorityStore);
  assert.deepEqual(transfer.interruptions, reserved.state.metadata.interruptionLedger);
  assert.equal(reviewableInterruptions(prior).length, 0);
});

test('a reserved pending diagnostic survives formal Run replacement without a new reservation or lost budget', async t => {
  const f = await fixture(t); await schedule(f);
  const prior = await f.harness.authorityStore.read(f.projectId, 'run');
  const next = await f.harness.kernel.startRun({ projectId: f.projectId, runId: 'replacement', profileId: prior.profile.id,
    profileConfig: prior.profile.config, features: [f.state.features[0]], sourceDigest: prior.sourceDigest,
    pluginSetDigest: prior.pluginSetDigest, policyDigest: prior.policyDigest, metadata: prior.metadata,
    attemptCarryover: { logicalRoots: ['owner'], sources: [{ runId: prior.runId, authorityDigest: prior.authorityDigest }] } }, command());
  assert.equal(next.state.features.length, 2);
  assert.equal(next.state.features[1].kind, 'execution-diagnostic');
  assert.equal(next.state.features[1].state, 'pending');
  assert(hasPendingIntervention(next.state));
  assert.deepEqual(next.state.metadata.interruptionLedger, prior.metadata.interruptionLedger);
  assert.deepEqual(next.state.attempts, prior.attempts);
});

test('diagnostic source writes cannot become a Submission or source acceptance', async t => {
  const f = await fixture(t); await schedule(f); const dispatched = await dispatchAndBind(f, 'run');
  const result = await reviewResult(f, dispatched);
  await writeFile(resolve(f.workspace, 'src/owner.mjs'), 'unauthorized diagnostic edit');
  result.changedFiles = ['src/owner.mjs'];
  await assert.rejects(recordResult(f, 'run', dispatched.dispatch, result), { code: 'FEATURE_PATH_NOT_ALLOWED' });
  const state = await f.harness.authorityStore.read(f.projectId, 'run');
  assert.equal(state.sourceDigest, f.state.sourceDigest);
  assert.equal(state.submissions.length, 1);
});

test('a verified user stop forbids scheduling, reopening and review, and formal transfer cannot clear it', async t => {
  const f = await fixture(t);
  const context = { projectId: f.projectId, runId: 'run', sourceDigest: f.state.sourceDigest, priorAuthorityDigest: f.state.authorityDigest };
  await assert.rejects(f.harness.kernel.recordDecision(f.projectId, 'run', { id: 'fake-stop', actor: 'agent', decision: 'approved',
    action: 'stop-execution', context }, command(f.state)), { code: 'OPERATOR_STOP_AUTHORITY_REQUIRED' });
  const stopped = await f.harness.kernel.recordDecision(f.projectId, 'run', { id: 'user-stop', actor: 'user', decision: 'approved',
    action: 'stop-execution', context }, command(f.state));
  assert.equal(stopped.state.metadata.operatorStop.requested, true);
  assert.equal(reviewableInterruptions(stopped.state).length, 0);
  await assert.rejects(f.harness.kernel.reopenFeature(f.projectId, 'run', { featureId: 'owner', reason: 'must not retry' }, command(stopped.state)),
    { code: 'OPERATOR_EXECUTION_STOPPED' });
  await assert.rejects(dispatchAndBind(f, 'run'), { code: 'OPERATOR_EXECUTION_STOPPED' });
  const transfer = await resolveAttemptCarryover({ projectId: f.projectId, runId: 'replacement', attemptCarryover: {
    logicalRoots: ['owner'], sources: [{ runId: 'run', authorityDigest: stopped.state.authorityDigest }] } }, [f.state.features[0]], f.harness.authorityStore);
  assert.deepEqual(transfer.operatorStop, stopped.state.metadata.operatorStop);
});

test('project-owned scope-blocker across planning references clarifies pre-fix contract-change and reopens in-scope without Amend', async t => {
  const f = await makeFixture({ policy: {
    continuousExecution: validateContinuousExecution({ version: 'continuous-execution/1', recovery: { cyclesPerProblem: 4, stagnantCycles: 4 } }),
    projectFilePolicy: { version: 'project-files/1', mode: 'project-owned', roots: ['src', 'tests'], protectedPaths: ['.git'] },
  } });
  t.after(f.cleanup);
  await mkdir(resolve(f.workspace, 'src/runtime'), { recursive: true });
  await mkdir(resolve(f.workspace, 'src/composition'), { recursive: true });
  await writeFile(resolve(f.workspace, 'src/runtime/mod.rs'), 'pub fn broken() {}');
  await writeFile(resolve(f.workspace, 'src/composition/mod.rs'), 'pub fn clean() {}');
  await startRun(f, { features: [
    feature('bypasses-fix', { stage: 'implementation' }, {
      logicalRoot: 'bypasses-fix', allowedPaths: ['src/composition'], forbiddenPaths: ['.git'],
      acceptance: ['Clean composition bypasses.', 'Verify workspace lib compile.'],
    }),
  ] });
  const initial = await dispatchAndBind(f, 'run');
  const blockedState = (await recordResult(f, 'run', initial.dispatch, {
    status: 'blocked', summary: 'Workspace lib compile fails in src/runtime/mod.rs outside allowedPaths.',
    changedFiles: [], failureClass: 'scope-blocker',
    blocker: { kind: 'scope', summary: 'Out-of-scope runtime compile error.', repairCandidatePaths: ['src/runtime/mod.rs'] },
  })).state;
  const contract = featureContractDigest(blockedState.features[0]);
  await f.harness.scheduleInterruptionReview(f.projectId, 'run', 'bypasses-fix', 'diagnose-scope');
  const firstDiag = await dispatchAndBind(f, 'run');
  const firstSpec = firstDiag.dispatch.featureSnapshot.metadata.intervention;
  assert.deepEqual(firstSpec.subject.projectFilePolicy.roots, ['src', 'tests']);
  assert.equal(firstSpec.projectLocalScopeReview, true);

  // Simulate a pre-fix diagnostic that lacked projectLocalScopeReview and wrongly escalated to contract-change.
  const runtimeHash = sha256(await readFile(resolve(f.workspace, 'src/runtime/mod.rs')));
  await recordResult(f, 'run', firstDiag.dispatch, {
    status: 'completed', summary: 'Escalated runtime compile error to contract-change.', changedFiles: [],
    outputs: { diagnosis: { schemaId: 'execution-diagnosis-v1', evidenceRefs: ['src/runtime/mod.rs'], value: {
      sourceSubmissionId: firstSpec.sourceSubmissionId, contractDigest: firstSpec.contractDigest,
      conclusion: 'contract-change', reason: 'src/runtime/mod.rs is outside allowedPaths.',
      evidence: [{ path: 'src/runtime/mod.rs', sha256: runtimeHash }],
      repairPaths: ['src/runtime/mod.rs'],
      resolutionActions: [{ id: 'runtime-scope', kind: 'blocked', summary: 'Grant runtime write scope.', paths: ['src/runtime/mod.rs'] }],
      remainingWork: [{ work: 'Fix runtime compile', existingImplementation: 'Duplicate method exists.',
        remainingDevelopment: 'Remove duplicate method.', verification: 'Run workspace lib compile.', units: 2,
        unknowns: [{ question: 'Grant runtime write scope?', classification: 'contract-change', actionId: 'runtime-scope',
          action: 'Amend writePaths.', verification: 'Run workspace lib compile.', unitsIncluded: true }] }],
      contractReview: { version: 'contract-applicability/1',
        criteria: [
          { index: 0, criterion: 'Clean composition bypasses.', interpretation: 'Already clean.', applicability: 'applicable', evidencePaths: ['src/runtime/mod.rs'] },
          { index: 1, criterion: 'Verify workspace lib compile.', interpretation: 'Needs runtime compile fix.', applicability: 'contract-change', evidencePaths: ['src/runtime/mod.rs'] },
        ],
        alternatives: [{ actionId: 'runtime-scope', state: 'protected', reason: 'Outside allowedPaths.', attemptSubmissionIds: [firstSpec.sourceSubmissionId] }],
        materialChange: { featureId: 'bypasses-fix', criterion: 'Verify workspace lib compile.', change: 'Grant runtime scope.',
          whyPreservationFails: 'src/runtime/mod.rs is outside allowedPaths.', evidencePaths: ['src/runtime/mod.rs'] },
        escalation: { requiredDecision: 'Amend allowedPaths.', missingInputs: ['Scope amendment'], nextAction: 'Run amend.' },
      },
    } } },
  });
  const legacyState = (await f.harness.authorityStore.transact(f.projectId, 'run',
    { ...command(await f.harness.authorityStore.read(f.projectId, 'run')), payload: {} },
    state => { delete state.features.find(item => item.id === firstDiag.dispatch.featureId).metadata.intervention.projectLocalScopeReview; })).state;

  assert.equal(hasPendingIntervention(legacyState), true);
  const preSeal = await sealInterruptionOutcome(f.harness, f.harness, { planDigest: 'test-plan' }, {
    status: 'attention-required', reason: 'blocked-dependencies', state: legacyState,
  });
  assert.notEqual(preSeal.interruption.category, 'contract');

  const clarified = await applyPendingInterruptionReviews(f.harness, legacyState, 'clarify-project-scope');
  const nextDiagFeature = clarified.features.find(item => item.kind === 'execution-diagnostic' && item.state === 'pending');
  assert.ok(nextDiagFeature);
  assert.equal(nextDiagFeature.metadata.intervention.projectLocalScopeReview, true);
  assert.ok(nextDiagFeature.metadata.intervention.validationFeedback.issues.some(item => item.code === 'PROJECT_LOCAL_SCOPE_REVIEW_REQUIRED'));

  const secondDiag = await dispatchAndBind(f, 'run');
  const secondSpec = secondDiag.dispatch.featureSnapshot.metadata.intervention;
  await recordResult(f, 'run', secondDiag.dispatch, {
    status: 'completed', summary: 'Confirmed in-scope project-local fix via scopeAdjustments.', changedFiles: [],
    outputs: { diagnosis: { schemaId: 'execution-diagnosis-v1', evidenceRefs: ['src/runtime/mod.rs'], value: {
      sourceSubmissionId: secondSpec.sourceSubmissionId, contractDigest: secondSpec.contractDigest,
      conclusion: 'in-scope', reason: 'Fix src/runtime/mod.rs inside projectFilePolicy.roots and document in scopeAdjustments.',
      evidence: [{ path: 'src/runtime/mod.rs', sha256: runtimeHash }],
      repairPaths: ['src/runtime/mod.rs'],
      remainingWork: [{ work: 'Fix runtime compile', existingImplementation: 'Duplicate method exists.',
        remainingDevelopment: 'Remove duplicate method and record scopeAdjustments.', verification: 'Run workspace lib compile.', units: 2, unknowns: [] }],
      contractReview: { version: 'contract-applicability/1',
        criteria: [
          { index: 0, criterion: 'Clean composition bypasses.', interpretation: 'Preserve bypass cleanup.', applicability: 'applicable', evidencePaths: ['src/runtime/mod.rs'] },
          { index: 1, criterion: 'Verify workspace lib compile.', interpretation: 'Fix pre-existing runtime compile blocker in-scope.', applicability: 'applicable', evidencePaths: ['src/runtime/mod.rs'] },
        ],
        alternatives: [{ actionId: 'project-local-fix', state: 'remaining', reason: 'Allowed within projectFilePolicy.roots.', attemptSubmissionIds: [] }],
        escalation: null,
      },
    } } },
  });
  const reopened = (await f.harness.applyInterruptionReview(f.projectId, 'run', secondDiag.dispatch.featureId, 'reopen-in-scope')).state;
  const parent = reopened.features.find(item => item.id === 'bypasses-fix');
  assert.equal(parent.state, 'pending');
  assert.equal(featureContractDigest(parent), contract);
  assert.match(parent.reopenReason, /scopeAdjustments/);
  assert.equal((await dispatchAndBind(f, 'run')).dispatch.featureId, 'bypasses-fix');
});

test('shouldRetryProjectLocalScope directly reopens unowned project-owned scope blockers once per source without weakening boundaries', async t => {
  const f = await makeFixture({ policy: {
    continuousExecution: validateContinuousExecution({ version: 'continuous-execution/1', recovery: { cyclesPerProblem: 4, stagnantCycles: 4 } }),
    projectFilePolicy: { version: 'project-files/1', mode: 'project-owned', roots: ['src', 'tests'], protectedPaths: ['.git'] },
  } });
  t.after(f.cleanup);
  await mkdir(resolve(f.workspace, 'src/runtime'), { recursive: true });
  await mkdir(resolve(f.workspace, 'src/upstream'), { recursive: true });
  await writeFile(resolve(f.workspace, 'src/runtime/mod.rs'), 'pub fn broken() {}');
  await writeFile(resolve(f.workspace, 'src/upstream/mod.rs'), 'pub fn owned() {}');
  await startRun(f, { features: [
    feature('upstream', { stage: 'implementation' }, { allowedPaths: ['src/upstream'] }),
    feature('bypasses-fix', { stage: 'implementation' }, {
      logicalRoot: 'bypasses-fix', allowedPaths: ['src/composition'], dependsOn: ['upstream'],
    }),
  ] });
  const up = await dispatchAndBind(f, 'run');
  await recordResult(f, 'run', up.dispatch);
  const worker = await dispatchAndBind(f, 'run');
  const blockedResult = {
    status: 'blocked', summary: 'Runtime compile fails outside allowedPaths.', changedFiles: [],
    failureClass: 'scope-blocker', blocker: { kind: 'scope', summary: 'Out of allowedPaths.', repairCandidatePaths: ['src/runtime/mod.rs'] },
  };
  const state = (await recordResult(f, 'run', worker.dispatch, blockedResult)).state;
  const feat = state.features.find(item => item.id === 'bypasses-fix');

  assert.deepEqual(shouldRetryProjectLocalScope({ feature: feat, result: blockedResult, state, workspaceRoot: f.workspace }), ['src/runtime/mod.rs']);
  // Refuses protected paths, cross-root paths, concurrent reservation expansion, and completed upstream owner paths.
  assert.deepEqual(shouldRetryProjectLocalScope({ feature: feat, state, workspaceRoot: f.workspace,
    result: { ...blockedResult, blocker: { ...blockedResult.blocker, repairCandidatePaths: ['.git/config'] } } }), []);
  assert.deepEqual(shouldRetryProjectLocalScope({ feature: feat, state, workspaceRoot: f.workspace,
    result: { ...blockedResult, blocker: { ...blockedResult.blocker, repairCandidatePaths: ['other/file.rs'] } } }), []);
  assert.deepEqual(shouldRetryProjectLocalScope({ feature: feat, state, workspaceRoot: f.workspace,
    result: { ...blockedResult, blocker: { ...blockedResult.blocker, code: 'EXECUTION_ACCESS_EXPANSION_REQUIRED' } } }), []);
  assert.deepEqual(shouldRetryProjectLocalScope({ feature: feat, state, workspaceRoot: f.workspace,
    result: { ...blockedResult, blocker: { ...blockedResult.blocker, repairCandidatePaths: ['src/upstream/mod.rs'] } } }), []);
  // Refuses repeating direct reopen at the exact same sourceDigest.
  const repeated = structuredClone(state);
  repeated.events.push({ type: 'feature.reopened', featureId: 'bypasses-fix', reason: `[project-local-scope-reopen:${state.sourceDigest}] retry` });
  assert.deepEqual(shouldRetryProjectLocalScope({ feature: feat, result: blockedResult, state: repeated, workspaceRoot: f.workspace }), []);
});

test('host-adapter diagnostic JSON format rejection carries over and schedules clarification inside continuous policy', async t => {
  const f = await fixture(t, { continuous: true, projectOwned: true });
  await schedule(f);
  const runState = await f.harness.authorityStore.read(f.projectId, 'run');
  const scheduled = await f.harness.dispatch(f.projectId, 'run', { maxConcurrency: 1, runtimePluginId: 'test-runtime' }, command(runState));
  const dispatch = scheduled.result.dispatches[0];
  const promptDigest = sha256('diagnostic-prompt');
  const bound = await f.harness.bindDispatch(f.projectId, 'run', {
    dispatchId: dispatch.dispatchId,
    agentId: `agent-${dispatch.dispatchId}`,
    runtimeReceipt: {
      runtimePluginId: 'test-runtime',
      receiptId: `receipt-${dispatch.dispatchId}`,
      prompt: { promptDigest },
      hostSpawnReceipt: { effectId: 'effect-1', provider: 'antigravity-host' },
    },
  }, command(scheduled.state));
  const lease = bound.result.lease;
  const failed = {
    status: 'failed',
    summary: 'Antigravity subagent output did not conform to visible-agent-result schema: Expected } at pos 10',
    changedFiles: [],
    failureClass: 'runtime-contract',
    blocker: { kind: 'runtime-contract', summary: 'Expected } at pos 10', resumeWhen: null, code: 'ANTIGRAVITY_SUBAGENT_RESULT_INVALID' },
  };
  const rejectionBody = {
    kind: 'result-rejected-receipt', version: '1.0', agentId: lease.agentId, dispatchId: dispatch.dispatchId,
    packetDigest: dispatch.packetDigest, promptDigest,
    resultContractDigest: dispatch.execution.result.contractDigest,
    code: 'ANTIGRAVITY_SUBAGENT_RESULT_INVALID', nativeOutputDigest: sha256('{"status":"completed"'),
    errors: [], observationRequestDigest: 'a'.repeat(64),
  };
  const receiptDigest = digestJson(rejectionBody);
  const hostResultReceipt = {
    protocolVersion: '1.0', kind: 'antigravity-host-result-receipt', provider: 'antigravity-host',
    operation: 'result', agentId: lease.agentId, dispatchId: dispatch.dispatchId,
    effectId: 'effect-1',
    resultDigest: digestJson(failed), observationRequestDigest: rejectionBody.observationRequestDigest,
    rejectionDigest: receiptDigest,
  };
  await f.harness.recordResult(f.projectId, 'run', dispatch.dispatchId, failed, {
    commandId: command().commandId,
    runtimeEvidence: { resultRejection: { ...rejectionBody, receiptDigest }, hostResultReceipt },
  });
  const prior = await f.harness.authorityStore.read(f.projectId, 'run');
  assert.equal(prior.features.find(item => item.id === dispatch.featureId).state, 'failed-budget');
  assert.equal(await hasPendingResumableIntervention(prior, f.harness.evidenceStore, f.harness.authorityStore), true);

  const next = await f.harness.kernel.startRun({
    projectId: f.projectId, runId: 'replacement-format-clarify', profileId: prior.profile.id,
    profileConfig: prior.profile.config, features: [structuredClone(prior.features[0])], sourceDigest: prior.sourceDigest,
    pluginSetDigest: prior.pluginSetDigest, policyDigest: prior.policyDigest, metadata: withoutKeys(prior.metadata, ['interruptionLedger']),
    attemptCarryover: { logicalRoots: ['owner'], sources: [{ runId: prior.runId, authorityDigest: prior.authorityDigest }] },
  }, command());
  assert.equal(await hasPendingResumableIntervention(next.state, f.harness.evidenceStore, f.harness.authorityStore), true);

  // First rejection in `run` -> schedule 2nd diagnostic in `run`, fail it with ANTIGRAVITY_SUBAGENT_RESULT_INVALID,
  // then verify carryover into a replacement Run still stays resumable (sameStrategyFailures + 1 = 3).
  const clarified = await applyPendingInterruptionReviews(f.harness, prior, 'clarify-host-format-rejection');
  const pendingDiag = clarified.features.find(item => item.kind === 'execution-diagnostic' && item.state === 'pending');
  assert.ok(pendingDiag);
  assert.equal(pendingDiag.metadata.intervention.validationFeedback.issues[0].code, 'ANTIGRAVITY_SUBAGENT_RESULT_INVALID');

  const sched2 = await f.harness.dispatch(f.projectId, 'run', { maxConcurrency: 1, runtimePluginId: 'test-runtime' }, command(clarified));
  const d2 = sched2.result.dispatches[0];
  const promptDigest2 = sha256('diagnostic-prompt-2');
  const bound2 = await f.harness.bindDispatch(f.projectId, 'run', {
    dispatchId: d2.dispatchId,
    agentId: `agent-${d2.dispatchId}`,
    runtimeReceipt: {
      runtimePluginId: 'test-runtime',
      receiptId: `receipt-${d2.dispatchId}`,
      prompt: { promptDigest: promptDigest2 },
      hostSpawnReceipt: { effectId: 'effect-2', provider: 'antigravity-host' },
    },
  }, command(sched2.state));
  const rej2 = {
    ...rejectionBody,
    agentId: bound2.result.lease.agentId,
    dispatchId: d2.dispatchId,
    packetDigest: d2.packetDigest,
    promptDigest: promptDigest2,
    resultContractDigest: d2.execution.result.contractDigest,
    observationRequestDigest: 'b'.repeat(64),
  };
  const rej2Digest = digestJson(rej2);
  await f.harness.recordResult(f.projectId, 'run', d2.dispatchId, failed, {
    commandId: command().commandId,
    runtimeEvidence: {
      resultRejection: { ...rej2, receiptDigest: rej2Digest },
      hostResultReceipt: { ...hostResultReceipt, agentId: bound2.result.lease.agentId, dispatchId: d2.dispatchId, effectId: 'effect-2', observationRequestDigest: rej2.observationRequestDigest, rejectionDigest: rej2Digest },
    },
  });
  const afterSecond = await f.harness.authorityStore.read(f.projectId, 'run');
  assert.equal(await hasPendingResumableIntervention(afterSecond, f.harness.evidenceStore, f.harness.authorityStore), true);
  const next2 = await f.harness.kernel.startRun({
    projectId: f.projectId, runId: 'replacement-format-clarify-3', profileId: afterSecond.profile.id,
    profileConfig: afterSecond.profile.config, features: [structuredClone(afterSecond.features[0])], sourceDigest: afterSecond.sourceDigest,
    pluginSetDigest: afterSecond.pluginSetDigest, policyDigest: afterSecond.policyDigest, metadata: withoutKeys(afterSecond.metadata, ['interruptionLedger']),
    attemptCarryover: { logicalRoots: ['owner'], sources: [{ runId: afterSecond.runId, authorityDigest: afterSecond.authorityDigest }] },
  }, command());
  assert.equal(await hasPendingResumableIntervention(next2.state, f.harness.evidenceStore, f.harness.authorityStore), true);
  const clarified3 = await applyPendingInterruptionReviews(f.harness, next2.state, 'clarify-host-format-rejection-3');
  const pendingDiag3 = clarified3.features.filter(item => item.kind === 'execution-diagnostic' && item.state === 'pending');
  assert.equal(pendingDiag3.length, 1);
});
