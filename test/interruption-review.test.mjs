import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { makeFixture, startRun, feature, dispatchAndBind, recordResult, command } from './test-support.mjs';
import { sha256, digestJson } from '../src/common/canonical.mjs';
import { featureContractDigest } from '../src/application/interruption-policy.mjs';
import { reviewableInterruptions, hasPendingIntervention, applyPendingInterruptionReviews, interruptionContext } from '../src/application/interruption-review.mjs';
import { decideInterruption } from '../src/application/interruption-policy.mjs';
import { resolveAttemptCarryover } from '../src/kernel/attempt-carryover.mjs';
import { validateContinuousExecution } from '../src/common/continuous-execution.mjs';
import {prepareImplementationEvidenceInputs} from '../src/application/implementation-evidence-inputs.mjs';
import {captureWorkspace} from '../src/common/workspace-snapshot.mjs';

const blocked = { status: 'blocked', summary: 'Worker estimates too much remaining work.', changedFiles: [],
  failureClass: 'capacity-mismatch', blocker: { kind: 'capacity', summary: '44 estimated versus 36 capacity.' } };
const fixture = async (t, { reserve = null, continuous = false, projectOwned=false,inputCatalog=false, planning=false } = {}) => {
  const f = await makeFixture(continuous ? {policy:{continuousExecution:validateContinuousExecution({version:'continuous-execution/1',recovery:{cyclesPerProblem:4,stagnantCycles:4}}),
    ...(projectOwned?{projectFilePolicy:{version:'project-files/1',mode:'project-owned',roots:['src'],protectedPaths:['.git']}}:{})}} : {}); t.after(f.cleanup);
  await mkdir(resolve(f.workspace, 'src'));
  await writeFile(resolve(f.workspace, 'src/owner.mjs'), 'export const existing = true;');
  if(inputCatalog){
    const input={path:'src/historical.json',sha256:sha256('independent historical input')};
    await writeFile(resolve(f.workspace,input.path),'independent historical input');
    await writeFile(resolve(f.workspace,'src/catalog.json'),JSON.stringify({version:'verification-input-catalog/1',inputs:[{...input,version:'prior',purpose:'historical-replay'}]}));
  }
  await startRun(f, { features: [feature('owner', { stage: planning ? 'version-planning' : 'implementation', ...(reserve === null ? {} : { deliveryOwnerProposal: { id: 'owner', contracts: [], deliveryBatchReserve: reserve } }) }, { logicalRoot: 'owner', allowedPaths: ['src'] })] });
  const dispatched = await dispatchAndBind(f, 'run');
  const originalResult = planning ? { ...blocked, failureClass: 'planning-incomplete',
    blocker: { kind: 'verification', summary: 'The draft has an unresolved check order.' } } : blocked;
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
    { name: 'current planning input', planning: true, marked: true, conclusion: 'external-prerequisite', reopens: false },
    { name: 'unclassified input', planning: true, marked: false, conclusion: 'in-scope', reopens: false },
    { name: 'unbound evidence', planning: true, marked: true, bound: false, conclusion: 'in-scope', reopens: false },
    { name: 'implementation input', planning: false, marked: true, conclusion: 'in-scope', reopens: false },
  ];
  for (const { name, planning, marked, conclusion, reopens, bound = true } of cases) await t.test(name, async t => {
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
    value.contractReview.alternatives.push({ actionId: 'local-order', state: 'remaining',
      reason: 'The draft can be reconciled with current project inputs.', attemptSubmissionIds: [] });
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
});

test('assessment-to-reservation crash resumes its exact clarification once, retaining the original diagnostic', async t => {
  const f = await fixture(t); await schedule(f); const first = await dispatchAndBind(f, 'run');
  await recordResult(f, 'run', first.dispatch, await reviewResult(f, first, { repairPaths: ['outside'] }));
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
