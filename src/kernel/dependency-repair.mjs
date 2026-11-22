import {digestJson,withoutKeys} from '../common/canonical.mjs';
import {assert} from '../common/errors.mjs';
import {featureContractDigest} from '../common/interruption-contract.mjs';
import {continuousPolicy,executionBudgetBlocked,executionProblemId,problemCycle} from '../common/continuous-execution.mjs';
import {assertFeatureFileAccess} from '../common/project-file-policy.mjs';
import {diffWorkspaceSnapshots} from '../common/workspace-snapshot.mjs';
import {diagnosticRepairActions,actionOwns,hasProtectedRemainder,remainingPrerequisites} from './diagnostic-repair-actions.mjs';
import {taskFailureStreak} from '../common/task-repetition.mjs';
import {completionCarryoverDigest} from './completion-carryover.mjs';
import { readVerifiedRegistrationHold, verifyHeldNativeHandoff } from './verified-registration-hold.mjs';

const latest=(state,id)=>state.submissions.findLast(s=>s.featureId===id&&!s.supersededAt);
const accepted=(state,feature)=>state.submissions.find(s=>s.submissionId===feature.submissionId&&s.featureId===feature.id&&!s.supersededAt);
const samePaths=(left,right)=>left.length===right.length&&left.every(path=>right.includes(path));

const readRepairDraftEvidence = async ({ state, owner, repair, draft, evidenceStore }) => {
  const record = await evidenceStore.read(draft.evidenceRef);
  const body = JSON.parse(record.bytes.toString('utf8'));
  const snapshot = body.snapshot;
  const native = body.kind === 'verified-registration-hold' && body.nativeHandoff && body.acceptanceCredit === false;
  const draftKind = native ? 'verified-registration-hold' : 'interrupted-workspace-draft';
  assert(record.metadata.projectId === state.projectId && record.metadata.runId === draft.originRunId
    && record.metadata.featureId === owner.id && record.metadata.dispatchId === body.dispatchId
    && record.metadata.sourceDigest === repair.sourceDigest && record.metadata.labels?.includes(draftKind)
    && body.kind === draftKind && body.version === '1.0' && (native || body.leaseId === null && body.featureId === owner.id)
    && body.projectId === state.projectId && body.runId === draft.originRunId
    && body.fromSourceDigest === repair.sourceDigest && body.toSourceDigest === draft.sourceDigest
    && (native || body.changedFilesDigest === digestJson(body.changedFiles)) && body.changedFiles.some(path => repair.repairPaths.includes(path))
    && snapshot?.root === state.metadata.workspace.root && snapshot.digest === body.toSourceDigest
    && digestJson(snapshot.files) === snapshot.digest,
  'DEPENDENCY_REPAIR_CARRYOVER_INVALID', 'The preserved draft must bind the original owner, repair source and current draft inventory.');
  if (native) verifyHeldNativeHandoff(body, { sessionId: body.nativeHandoff.receipt.sessionId,
    observationRequestDigest: body.nativeObservationRequestDigest, timeoutEvidenceRef: body.nativeHandoff.timeoutEvidenceRef });
  return body;
};

/** Retire transport without consuming the original repair reservation or granting acceptance credit. */
export const readAbandonedRepairDraft = async ({ state, prior, repair, owner, evidenceStore }) => {
  const claim = prior.metadata.interruptedWorkspaceDraft;
  const dispatch = prior.dispatches.find(item => item.dispatchId === claim?.dispatchId);
  const event = prior.events.find(item => item.type === 'workspace.interrupted-draft-preserved' && item.evidenceRef === claim?.evidenceRef);
  const transfer = prior.metadata.completionCarryover?.plan;
  assert(prior.status === 'superseded' && prior.metadata.supersededByRunId === state.runId
    && transfer?.projectId === state.projectId && transfer.priorRunId === prior.runId
    && transfer?.replacementRunId === state.runId && transfer.replacementPlanDigest === state.metadata.lifecyclePlanDigest
    && transfer.carryoverDigest === completionCarryoverDigest(transfer) && transfer.sourceDigest === state.sourceDigest
    && claim?.fromSourceDigest === repair.sourceDigest && claim.toSourceDigest === prior.sourceDigest
    && event?.dispatchId === claim.dispatchId && event.fromSourceDigest === claim.fromSourceDigest
    && event.toSourceDigest === claim.toSourceDigest && event.changedFilesDigest === claim.changedFilesDigest
    && dispatch?.status === 'superseded' && dispatch.supersededReason === 'run-superseded' && dispatch.featureId === owner.id
    && !prior.leases.some(item => ['requested', 'active'].includes(item.status) || item.dispatchId === dispatch.dispatchId)
    && !prior.dispatches.some(item => ['requested', 'assigned'].includes(item.status))
    && !prior.submissions.some(item => item.dispatchId === dispatch.dispatchId),
  'DEPENDENCY_REPAIR_CARRYOVER_INVALID', 'Active repair cannot transfer without an exact retired draft and sealed replacement.');
  const draft = { evidenceRef: claim.evidenceRef, originRunId: prior.runId, sourceDigest: claim.toSourceDigest };
  const body = await readRepairDraftEvidence({ state, owner, repair, draft, evidenceStore });
  assert(body.dispatchId === dispatch.dispatchId && body.packetDigest === dispatch.packetDigest
    && body.sourceSnapshotRef === dispatch.sourceSnapshotRef && body.changedFilesDigest === claim.changedFilesDigest,
  'DEPENDENCY_REPAIR_CARRYOVER_INVALID', 'The preserved draft must retain its abandoned Dispatch and source snapshot.');
  return draft;
};

const retainsDraftPaths = (body, snapshot, repair) => body.changedFiles.filter(path => repair.repairPaths.includes(path)).every(path =>
  digestJson(snapshot.files.find(item => item.path === path) ?? null)
    === digestJson(body.snapshot.files.find(item => item.path === path) ?? null));

export const readHeldRepairDraft = async ({ state, prior, repair, owner, evidenceStore }) => {
  const draft = prior.metadata.pendingDependencyRepairDrafts?.[repair.id];
  if (prior.metadata.verifiedRegistrationHold?.featureId !== owner.id) return null;
  const held = await readVerifiedRegistrationHold(prior, evidenceStore);
  if (!draft && !held.proof.nativeHandoff) return null;
  const transfer = prior.metadata.completionCarryover?.plan;
  assert(prior.status === 'superseded' && prior.metadata.supersededByRunId === state.runId
    && transfer?.replacementRunId === state.runId && transfer.replacementPlanDigest === state.metadata.lifecyclePlanDigest
    && transfer.carryoverDigest === completionCarryoverDigest(transfer) && transfer.sourceDigest === held.toSourceDigest
    && held.toSourceDigest === state.sourceDigest,
  'DEPENDENCY_REPAIR_CARRYOVER_INVALID', 'A held registration can transfer its original draft only to the sealed successor.');
  if (!draft) {
    const nativeDraft = { evidenceRef: held.evidenceRef, originRunId: prior.runId, sourceDigest: held.toSourceDigest };
    await readRepairDraftEvidence({ state, owner, repair, draft: nativeDraft, evidenceStore });
    return nativeDraft;
  }
  const body = await readRepairDraftEvidence({ state, owner, repair, draft, evidenceStore });
  assert(retainsDraftPaths(body, held.proof.snapshot, repair), 'DEPENDENCY_REPAIR_CARRYOVER_INVALID',
    'The held registration changed the original repair draft paths.');
  return { ...draft, heldRegistrationEvidenceRef: held.evidenceRef };
};
const previouslyCompletedOwnerRepair=(state,request,completion)=>request.actionId&&completion?.result.status==='completed'
  &&completion.evidenceRefs.length
  &&(state.metadata.dependencyRepairs??[]).some(previous=>previous.status==='completed'
    &&previous.repairSubmissionId===completion.submissionId
    &&previous.sourceSubmissionId===request.sourceSubmissionId&&previous.sourceContractDigest===request.sourceContractDigest
    &&previous.ownerFeatureId===request.ownerFeatureId&&previous.ownerContractDigest===request.ownerContractDigest
    &&previous.actionId===request.actionId&&samePaths(previous.repairPaths,request.repairPaths));
const idle=state=>!state.metadata?.operatorStop?.requested
  &&!state.decisions.some(d=>d.action==='freeze-execution'&&d.decision==='approved')
  &&!state.leases.some(l=>['requested','active'].includes(l.status))
  &&!state.dispatches.some(d=>['requested','assigned'].includes(d.status));
const owns=(state,feature,path)=>{
  if(typeof path!=='string'||/[\\:*?]/.test(path)||path.startsWith('/')||path.split('/').some(p=>!p||p==='.'||p==='..'))return false;
  try{assertFeatureFileAccess({feature,policy:state.metadata.projectFilePolicy,path});return true;}catch{return false;}
};

/** Select an existing declared dependency, never infer an owner from prose or enlarge a contract. */
export const inspectDependencyRepair = (state,reviewFeatureId) => {
  const policy=continuousPolicy(state),review=state.features.find(f=>f.id===reviewFeatureId);
  const result=review&&latest(state,review.id),spec=review?.metadata?.intervention;
  const source=state.features.find(f=>f.id===spec?.sourceFeatureId),submission=source&&latest(state,source.id);
  const diagnosis=result?.result?.outputs?.diagnosis?.value;
  if(!policy||!idle(state)||state.metadata?.projectFilePolicy?.mode!=='project-owned'
    ||review?.kind!=='execution-diagnostic'||review.state!=='completed'||review.allowedPaths.length
    ||source?.state!=='blocked'||source.metadata?.stage!=='implementation'
    ||submission?.submissionId!==spec.sourceSubmissionId||!['blocked','failed'].includes(submission.result.status)
    ||!diagnosis
    ||diagnosis.sourceSubmissionId!==submission.submissionId||diagnosis.contractDigest!==featureContractDigest(source)
    ||spec.sourceDigest!==state.sourceDigest||spec.contractDigest!==featureContractDigest(source)
    ||result.result.status!=='completed'||result.changedFiles.length||result.inputSourceDigest!==state.sourceDigest
    ||result.outputSourceDigest!==state.sourceDigest||!result.evidenceRefs.length)return null;
  const needsProtectedDecision = hasProtectedRemainder(diagnosis);
  const capacity=source.metadata?.deliveryBatch?.sizing?.capacityUnits;
  if(Number.isFinite(capacity)&&diagnosis.remainingWork.reduce((sum,w)=>sum+w.units,0)>capacity)return null;
  const problemId=executionProblemId(source),cycleGeneration=problemCycle(state,source),history=state.metadata.dependencyRepairs??[];
  if(history.some(r=>r.reviewSubmissionId===result.submissionId||r.status==='pending')||executionBudgetBlocked(state,source))return null;
  const actions=diagnosticRepairActions(state,source,submission,result.result);
  for(const action of actions){
   const paths=action.paths;
   if(needsProtectedDecision && (!action.explicit
     || !diagnosis.contractReview?.alternatives.some(item => item.actionId === action.id && item.state === 'remaining'))
     ||!Array.isArray(paths)||!paths.length||paths.length>64||new Set(paths).size!==paths.length
     ||!paths.every(p=>diagnosis.evidence.some(e=>e.path===p))
     ||action.legacyScope&&!paths.every(p=>submission.result.blocker.repairCandidatePaths?.includes(p)))continue;
   const owners=source.dependsOn.map(id=>state.features.find(f=>f.id===id)).filter(f=>
    f?.state==='completed'&&f.metadata?.stage==='implementation'&&f.task
    &&actionOwns(f,action)&&paths.every(p=>owns(state,f,p)));
   if(owners.length!==1)continue;
   const owner=owners[0];
   const completion=accepted(state,owner);
   if(completion?.result.status!=='completed'||completion.submissionId!==owner.submissionId||!completion.evidenceRefs.length
     ||executionBudgetBlocked(state,owner))continue;
   if(completion?.outputSourceDigest===state.sourceDigest&&previouslyCompletedOwnerRepair(state,{actionId:action.id,sourceSubmissionId:submission.submissionId,
     sourceContractDigest:featureContractDigest(source),ownerFeatureId:owner.id,ownerContractDigest:featureContractDigest(owner),
     repairPaths:paths},completion))continue;
   // Reopening invalidates only actual completed transitive consumers. Each must be safe to revalidate.
   const downstream=new Set([owner.id]);let changed=true;
   while(changed){changed=false;for(const f of state.features)if(!downstream.has(f.id)&&f.dependsOn.some(id=>downstream.has(id))){downstream.add(f.id);changed=true;}}
   const consumers=state.features.filter(f=>f.id!==owner.id&&downstream.has(f.id)&&f.state==='completed');
   if(consumers.some(f=>{const s=accepted(state,f);
     return f.metadata?.stage!=='implementation'||s?.result.status!=='completed'||!s.evidenceRefs.length;
   }))continue;
   const revalidation=consumers.map(f=>({featureId:f.id,contractDigest:featureContractDigest(f),submissionId:f.submissionId}));
   const same=history.filter(r=>r.problemId===problemId&&r.ownerFeatureId===owner.id
     &&digestJson(r.repairPaths)===digestJson(paths)&&r.sourceDigest===state.sourceDigest);
   if(same.length>=policy.recovery.sameStrategyFailures&&taskFailureStreak(state,source)>=policy.recovery.sameStrategyFailures)continue;
   return {version:'dependency-repair/1',id:`dependency-repair/${digestJson({sourceSubmissionId:submission.submissionId,reviewSubmissionId:result.submissionId,owner:owner.id})}`,
     sourceFeatureId:source.id,sourceSubmissionId:submission.submissionId,sourceContractDigest:featureContractDigest(source),
     ownerFeatureId:owner.id,ownerSubmissionId:completion.submissionId,ownerContractDigest:featureContractDigest(owner),
     reviewFeatureId:review.id,reviewSubmissionId:result.submissionId,sourceDigest:state.sourceDigest,
     problemId,cycleGeneration,repairPaths:[...paths],...(revalidation.length?{revalidation}: {}),
     ...(needsProtectedDecision ? { protectedRemainder: true } : {}),
     ...(!action.legacyScope?{actionId:action.id,unresolvedPrerequisites:remainingPrerequisites(diagnosis,result.result,action)}:{})};
  }
  return null;
};

export const reserveDependencyRepair = async (state,input,evidenceStore,now) => {
  const candidate=inspectDependencyRepair(state,input.reviewFeatureId);
  assert(candidate&&digestJson(candidate)===digestJson(input.candidate),'DEPENDENCY_REPAIR_INVALID','Return requires an idle, source-bound diagnosis and one existing authorized dependency.');
  const decision=state.decisions.findLast(d=>d.kind==='execution-intervention-assessment'&&d.reviewSubmissionId===candidate.reviewSubmissionId);
  assert(decision?.decision==='verified'&&decision.disposition==='blocked'&&!decision.assessment.issues.length,
    'DEPENDENCY_REPAIR_ASSESSMENT_REQUIRED','Independent diagnosis must have a verified current assessment.');
  const assessment=await evidenceStore.read(decision.evidenceRef),body=JSON.parse(assessment.bytes.toString('utf8'));
  assert(assessment.metadata.projectId===state.projectId&&assessment.metadata.runId===state.runId
    &&body.sourceDigest===state.sourceDigest&&body.reviewSubmissionId===candidate.reviewSubmissionId
    &&body.contractDigest===candidate.sourceContractDigest&&body.disposition==='blocked'&&!body.issues.length
    &&(!candidate.protectedRemainder||body.dependencyRepairActionId===candidate.actionId&&body.contractReviewVerified===true),
  'DEPENDENCY_REPAIR_ASSESSMENT_REQUIRED','Return requires the sealed assessment, not a model label.');
  for(const id of [candidate.sourceSubmissionId,candidate.reviewSubmissionId,candidate.ownerSubmissionId,...(candidate.revalidation??[]).map(x=>x.submissionId)]){
    const s=state.submissions.find(s=>s.submissionId===id);
    assert(s?.submissionDigest===digestJson(withoutKeys(s,['submissionDigest'])),'DEPENDENCY_REPAIR_EVIDENCE_INVALID','Submission history changed.');
    for(const ref of s.evidenceRefs){const r=await evidenceStore.read(ref),v=JSON.parse(r.bytes.toString('utf8'));
      assert(r.metadata.projectId===state.projectId&&r.metadata.featureId===s.featureId&&r.metadata.dispatchId===s.dispatchId
        &&r.metadata.sourceDigest===s.inputSourceDigest&&digestJson(v.result)===digestJson(s.result)
        &&v.outputSourceDigest===s.outputSourceDigest,'DEPENDENCY_REPAIR_EVIDENCE_INVALID','Return requires original committed result evidence.');}
  }
  const owner=state.features.find(f=>f.id===candidate.ownerFeatureId),review=state.submissions.find(s=>s.submissionId===candidate.reviewSubmissionId);
  const record={...candidate,status:'pending',assessmentRef:decision.evidenceRef,originRunId:state.runId,reservedAt:now()};
  state.metadata.dependencyRepairs=[...(state.metadata.dependencyRepairs??[]),record];
  owner.state='pending';owner.reopenedAt=now();
  owner.reopenReason=`Repair the existing dependency for ${candidate.sourceFeatureId}. Original completion ${candidate.ownerSubmissionId} is retained only as history and no longer satisfies dependents. Read the exact dependency-repair input. Preserve this complete task, acceptance, checks, ownership and spent budgets. Diagnosis: ${review.result.outputs.diagnosis.value.reason}`;
  for(const item of candidate.revalidation??[]){
    const consumer=state.features.find(f=>f.id===item.featureId);
    consumer.state='pending';consumer.reopenedAt=now();
    consumer.reopenReason=`Dependency repair ${record.id} invalidated completion ${item.submissionId}. Preserve its entire original contract and execute fresh checks after dependencies complete.`;
  }
  return record;
};

const repairImplementationChain = (repair,submissions) => {
  let cursor=repair.sourceDigest;
  const chain=[];
  for(const item of submissions.sort((a,b)=>a.submittedAt.localeCompare(b.submittedAt))){
    if(item.supersededAt||item.inputSourceDigest===item.outputSourceDigest||item.submittedAt<repair.reservedAt)continue;
    if(item.inputSourceDigest!==cursor)continue;
    if(item.featureId!==repair.ownerFeatureId||item.submissionId===repair.ownerSubmissionId)return null;
    chain.push(item);cursor=item.outputSourceDigest;
  }
  return {chain,cursor};
};

const readRepairImplementationEvidence = async (state,item,evidenceStore,originRunId) => {
  assert(item.submissionDigest===digestJson(withoutKeys(item,['submissionDigest']))&&item.evidenceRefs.length,
    'DEPENDENCY_REPAIR_COMPLETION_INVALID','Repair source history must retain its original Submission digest and Evidence.');
  let snapshotRef;
  for(const ref of item.evidenceRefs){
    const evidence=await evidenceStore.read(ref),body=JSON.parse(evidence.bytes.toString('utf8'));
    assert(evidence.metadata.projectId===state.projectId&&(!originRunId||evidence.metadata.runId===originRunId)
      &&evidence.metadata.featureId===item.featureId&&evidence.metadata.dispatchId===item.dispatchId
      &&evidence.metadata.sourceDigest===item.inputSourceDigest&&body.inputSourceDigest===item.inputSourceDigest
      &&body.outputSourceDigest===item.outputSourceDigest&&digestJson(body.result)===digestJson(item.result),
    'DEPENDENCY_REPAIR_COMPLETION_INVALID','Repair requires original source-bound implementation evidence.');
    snapshotRef=body.sourceSnapshotRef;
  }
  return snapshotRef;
};

/** Retain pending owner progress when an unchanged replacement also carries completions. */
export const readDependencyRepairCarryoverHistory = async (prior,repair,authorityStore,evidenceStore) => {
  if(repair.status!=='pending'||prior.sourceDigest===repair.sourceDigest)return [];
  const runs=[prior],seen=new Set([prior.runId]);
  while(runs.at(-1).runId!==repair.originRunId){
    const child=runs.at(-1);
    const incoming=child.events.filter(event=>event.type==='feature.completion-carried-over');
    assert(incoming.length===1&&incoming[0].priorRunId&&!seen.has(incoming[0].priorRunId),
      'DEPENDENCY_REPAIR_CARRYOVER_INVALID','Pending repair needs a unique sealed replacement path to its reservation.');
    const [link]=incoming;
    const parent=await authorityStore.read(prior.projectId,link.priorRunId);
    const transfer=parent.metadata?.completionCarryover?.plan;
    const parentRepair=parent.metadata?.dependencyRepairs?.find(row=>row.id===repair.id);
    assert(parent.status==='superseded'&&parent.metadata.supersededByRunId===child.runId
      &&parent.metadata.supersedePlanDigest===child.metadata.lifecyclePlanDigest
      &&transfer?.replacementRunId===child.runId&&transfer.replacementPlanDigest===child.metadata.lifecyclePlanDigest
      &&transfer.carryoverDigest===link.carryoverDigest&&transfer.carryoverDigest===completionCarryoverDigest(transfer)
      &&parentRepair&&digestJson(parentRepair)===digestJson(repair),
    'DEPENDENCY_REPAIR_CARRYOVER_INVALID','Pending repair history must come from its exact retired parent and unchanged reservation.');
    seen.add(parent.runId);runs.push(parent);
  }
  const origins=new Map();
  for(const run of runs.reverse()){
    const committed=new Map(run.dispatches.filter(d=>d.status==='committed').map(d=>[d.dispatchId,d.submissionId]));
    for(const item of run.submissions){
      if(committed.get(item.dispatchId)!==item.submissionId||item.submittedAt<repair.reservedAt
        ||item.inputSourceDigest===item.outputSourceDigest)continue;
      assert(!origins.has(item.submissionId),'DEPENDENCY_REPAIR_CARRYOVER_INVALID','Repair Submission has multiple committed origins.');
      origins.set(item.submissionId,{item,runId:run.runId});
    }
  }
  const history=repairImplementationChain(repair,[...origins.values()].map(entry=>entry.item));
  if(!history?.chain.length||history.cursor!==prior.sourceDigest)return [];
  for(const item of history.chain)await readRepairImplementationEvidence(prior,item,evidenceStore,origins.get(item.submissionId).runId);
  return history.chain;
};

/** A corrected handoff may retain committed repair paths while changing other owned files. */
const priorRepairImplementation = async (state,repair,submission,evidenceStore) => {
  const index=state.submissions.findIndex(item=>item.submissionId===submission.submissionId);
  const {chain,cursor}=repairImplementationChain(repair,state.submissions.slice(0,index<0?state.submissions.length:index))??{};
  // Registration has already checked the submitted paths against the actual
  // workspace diff. A disjoint edit leaves the repair paths at the Dispatch snapshot.
  const retainsRepairPaths=cursor===submission.outputSourceDigest
    ||(submission.changedFiles.length>0&&submission.changedFiles.every(path=>!repair.repairPaths.includes(path)));
  assert(chain?.length&&cursor===submission.inputSourceDigest&&retainsRepairPaths
    &&cursor!==repair.sourceDigest,'DEPENDENCY_REPAIR_COMPLETION_INVALID','Repair needs continuous new implementation history.');
  let initial;
  for(const item of chain){
    const snapshotRef=await readRepairImplementationEvidence(state,item,evidenceStore);
    if(item===chain[0])initial=snapshotRef;
  }
  const current=state.dispatches.find(d=>d.dispatchId===submission.dispatchId);
  const readSnapshot=async(ref,digest)=>{
    const record=await evidenceStore.read(ref),snapshot=JSON.parse(record.bytes.toString('utf8'));
    assert(record.metadata.projectId===state.projectId&&record.metadata.sourceDigest===digest
      &&snapshot.digest===digest&&snapshot.digest===digestJson(snapshot.files),
    'DEPENDENCY_REPAIR_COMPLETION_INVALID','Repair source inventory is not bound to its evidence.');return snapshot;
  };
  const before=await readSnapshot(initial,repair.sourceDigest),after=await readSnapshot(current?.sourceSnapshotRef,cursor);
  assert(before.root===after.root&&diffWorkspaceSnapshots(before,after).some(path=>repair.repairPaths.includes(path)),
    'DEPENDENCY_REPAIR_COMPLETION_INVALID','Repair paths must retain an actual source change, not a reverted edit.');
  return chain.map(item=>item.submissionId);
};

const assertReconciliationChecks = async (state,owner,submission,evidenceStore) => {
  const checks=owner.metadata.deliveryBatch.checks,verified=new Set();
  const contextMatches=(meta,sourceDigest)=>meta.projectId===state.projectId&&meta.runId===state.runId
    &&meta.featureId===owner.id&&meta.dispatchId===submission.dispatchId
    &&meta.epoch===state.epoch&&meta.generation===state.generation&&meta.sourceDigest===sourceDigest;
  for(const ref of submission.evidenceRefs){
    const record=await evidenceStore.read(ref),body=JSON.parse(record.bytes.toString('utf8'));
    if(!contextMatches(record.metadata,submission.inputSourceDigest)
      ||body.inputSourceDigest!==submission.inputSourceDigest||body.outputSourceDigest!==submission.outputSourceDigest
      ||digestJson(body.result)!==digestJson(submission.result))continue;
    for(const receipt of body.runtimeEvidence?.deliveryVerification??[]){
      if(receipt.status!=='passed'||receipt.cacheHit)continue;
      const check=checks.find(item=>item.id===receipt.checkId);
      if(!check)continue;
      const evidence=await evidenceStore.read(receipt.evidenceRef),value=JSON.parse(evidence.bytes.toString('utf8'));
      if(contextMatches(evidence.metadata,submission.outputSourceDigest)&&value.kind==='delivery-verification-receipt'&&value.status==='passed'
        &&value.cacheHit===false&&value.sourceDrift===false&&value.sourceBefore===submission.outputSourceDigest
        &&value.sourceAfter===submission.outputSourceDigest&&digestJson(value.approvedCheck)===digestJson(check)
        &&value.executorReceipt?.payload?.status==='passed'&&value.executorReceipt.payload.exitCode===0)verified.add(check.id);
    }
  }
  assert(checks.every(check=>verified.has(check.id)),'DEPENDENCY_REPAIR_COMPLETION_INVALID',
    'An unchanged dependency reconciliation requires fresh Host evidence for every approved owner check.');
};

const assertRetainedRepairDraft = async ({ state, owner, repair, draft, submission, evidenceStore }) => {
  const body = await readRepairDraftEvidence({ state, owner, repair, draft, evidenceStore });
  const dispatch = state.dispatches.find(item => item.dispatchId === submission.dispatchId);
  const evidence = await evidenceStore.read(dispatch?.sourceSnapshotRef);
  const snapshot = JSON.parse(evidence.bytes.toString('utf8'));
  assert(dispatch.featureId === owner.id && dispatch.sourceDigest === submission.inputSourceDigest
    && evidence.metadata.projectId === state.projectId
    && evidence.metadata.runId === state.runId && evidence.metadata.sourceDigest === submission.inputSourceDigest
    && snapshot.root === body.snapshot.root && snapshot.digest === submission.inputSourceDigest
    && digestJson(snapshot.files) === snapshot.digest
    && retainsDraftPaths(body, snapshot, repair),
  'DEPENDENCY_REPAIR_COMPLETION_INVALID', 'Draft repair paths must retain the exact preserved bytes at the new Dispatch.');
};

/** Completion revalidates the dependency; the consumer still owes every original check. */
export const previewDependencyRepairs = (state,submission,now,evidenceStore) =>
  completeDependencyRepairs(structuredClone(state),submission,now,evidenceStore,{preview:true});

export const completeDependencyRepairs = async (state,submission,now,evidenceStore,{preview=false}={}) => {
  const completed=[];
  for(const r of state.metadata.dependencyRepairs??[]){
    const revalidation=r.revalidation?.find(x=>x.featureId===submission.featureId&&!x.verifiedSubmissionId);
    if(revalidation&&submission.result.status==='completed'){
      assert(featureContractDigest(state.features.find(f=>f.id===submission.featureId))===revalidation.contractDigest
        &&submission.submissionId!==revalidation.submissionId,'DEPENDENCY_REPAIR_COMPLETION_INVALID','Revalidation must retain the original dependent contract.');
      revalidation.verifiedSubmissionId=submission.submissionId;
    }
    if(r.status!=='pending'||r.ownerFeatureId!==submission.featureId||submission.result.status!=='completed')continue;
    const owner=state.features.find(f=>f.id===r.ownerFeatureId),source=state.features.find(f=>f.id===r.sourceFeatureId);
    assert(featureContractDigest(owner)===r.ownerContractDigest&&source?.state==='blocked'
      &&featureContractDigest(source)===r.sourceContractDigest&&latest(state,source.id)?.submissionId===r.sourceSubmissionId
      &&submission.submissionId!==r.ownerSubmissionId,
    'DEPENDENCY_REPAIR_COMPLETION_INVALID','Repair needs a new implementation Submission; it cannot reuse the invalidated pass.');
    const previous=state.submissions.find(item=>item.submissionId===r.ownerSubmissionId
      &&item.featureId===owner.id&&!item.supersededAt);
    // A later source revision may require rechecking an already delivered repair.
    // Only fresh receipts for the current owner invocation can close this request.
    const unchanged=submission.inputSourceDigest===r.sourceDigest&&submission.outputSourceDigest===r.sourceDigest
      &&!submission.changedFiles.length&&previouslyCompletedOwnerRepair(state,r,previous)&&owner.metadata?.deliveryBatch?.checks?.length;
    const draft = state.metadata.pendingDependencyRepairDrafts?.[r.id];
    const changesRepair = submission.inputSourceDigest !== submission.outputSourceDigest
      && submission.changedFiles.some(path => r.repairPaths.includes(path));
    if (draft && !changesRepair) {
      await assertRetainedRepairDraft({ state, owner, repair: r, draft, submission, evidenceStore });
      if (preview) continue;
      assert(owner.metadata?.deliveryBatch?.checks?.length, 'DEPENDENCY_REPAIR_COMPLETION_INVALID',
        'Draft reconciliation requires approved owner checks.');
      await assertReconciliationChecks(state, owner, submission, evidenceStore);
      r.revalidatedDraftEvidenceRef = draft.evidenceRef;
    } else if(unchanged){
      if(preview)continue;
      await assertReconciliationChecks(state,owner,submission,evidenceStore);
      r.reconciledSubmissionId=previous.submissionId;
    }else{
      r.implementationSubmissionIds=changesRepair?[submission.submissionId]
        :await priorRepairImplementation(state,r,submission,evidenceStore);
    }
    if (draft) delete state.metadata.pendingDependencyRepairDrafts[r.id];
    r.status='completed';r.repairSubmissionId=submission.submissionId;r.completedAt=now();
    source.state=r.unresolvedPrerequisites?.length?'blocked':'pending';source.reopenedAt=now();
    source.reopenReason=`Dependency repair ${r.id} completed in ${submission.submissionId}. Recheck the current source and finish the entire original task. All previous consumer proof is stale; request fresh original verification. Remaining external inputs are unresolved until independently verified.`;
    if(source.state==='pending')delete source.blocker;
    completed.push(r.id);
  }
  return completed;
};
