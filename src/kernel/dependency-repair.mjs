import {digestJson,withoutKeys} from '../common/canonical.mjs';
import {assert} from '../common/errors.mjs';
import {featureContractDigest} from '../common/interruption-contract.mjs';
import {continuousPolicy,executionBudgetBlocked,executionProblemId,problemCycle} from '../common/continuous-execution.mjs';
import {assertFeatureFileAccess,withinOriginalFeatureScope} from '../common/project-file-policy.mjs';
import {diffWorkspaceSnapshots} from '../common/workspace-snapshot.mjs';
import {verificationPathsOverlap} from '../common/verification-output-contract.mjs';
import {diagnosticRepairActions,actionOwns,hasProtectedRemainder,remainingPrerequisites,repairDependencyCandidates} from './diagnostic-repair-actions.mjs';
import {taskFailureStreak} from '../common/task-repetition.mjs';
import {completionCarryoverDigest} from './completion-carryover.mjs';
import {readContinuousConfigurationTransition} from './continuous-configuration-bridge.mjs';
import { readVerifiedRegistrationHold, verifyHeldNativeHandoff } from './verified-registration-hold.mjs';
import { activateInheritedRepair, inheritedDependencySubjects, inheritedRepairAction, inheritedRepairDependents } from './inherited-dependency-repair.mjs';

const latest=(state,id)=>state.submissions.findLast(s=>s.featureId===id&&!s.supersededAt);
const accepted=(state,feature)=>state.submissions.find(s=>s.submissionId===feature.submissionId&&s.featureId===feature.id&&!s.supersededAt);
const samePaths=(left,right)=>left.length===right.length&&left.every(path=>right.includes(path));

// The only additional reservation allowed while a repair is pending is an
// upstream return from the blocked owner at the end of that same chain.
const atRepairFrontier = (pending, featureId) => {
  const visited = new Set();
  let ownerId = featureId;
  while (true) {
    const parents = pending.filter(repair => repair.ownerFeatureId === ownerId);
    if (parents.length === 0) return visited.size === pending.length;
    const [parent] = parents;
    if (parents.length !== 1 || visited.has(parent.id)) return false;
    visited.add(parent.id);
    ownerId = parent.sourceFeatureId;
  }
};

const readRepairDraftEvidence = async ({ state, owner, repair, draft, evidenceStore }) => {
  const record = await evidenceStore.read(draft.evidenceRef);
  const body = JSON.parse(record.bytes.toString('utf8'));
  const snapshot = body.snapshot;
  const native = body.kind === 'verified-registration-hold' && body.nativeHandoff && body.acceptanceCredit === false;
  const inheritedHold = body.kind === 'verified-registration-hold' && body.inheritedPathStopRef
    && repair.inheritedOwner && body.acceptanceCredit === false && body.checkRefs?.length === 0;
  const held = native || inheritedHold;
  const draftKind = held ? 'verified-registration-hold' : 'interrupted-workspace-draft';
  assert(record.metadata.projectId === state.projectId && record.metadata.runId === draft.originRunId
    && record.metadata.featureId === owner.id && record.metadata.dispatchId === body.dispatchId
    && record.metadata.sourceDigest === repair.sourceDigest && record.metadata.labels?.includes(draftKind)
    && body.kind === draftKind && body.version === '1.0' && (held || body.featureId === owner.id)
    && body.projectId === state.projectId && body.runId === draft.originRunId
    && body.fromSourceDigest === repair.sourceDigest && body.toSourceDigest === draft.sourceDigest
    && (held || body.changedFilesDigest === digestJson(body.changedFiles)) && body.changedFiles.some(path => repair.repairPaths.includes(path))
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
  const lease = prior.leases.find(item => item.dispatchId === claim?.dispatchId);
  const event = prior.events.find(item => item.type === 'workspace.interrupted-draft-preserved' && item.evidenceRef === claim?.evidenceRef);
  const ordinaryResume = lease && prior.events.find(item => item.type === 'run.recovered' && item.mode === 'ordinary-resume'
    && item.epoch === dispatch?.epoch && item.generation === dispatch?.generation + 1
    && item.sequence === event?.sequence - 1);
  const retiredTransport = lease ? dispatch && ordinaryResume && lease.status === 'superseded'
    && lease.featureId === owner.id && lease.epoch === dispatch.epoch && lease.generation === dispatch.generation
    && lease.packetDigest === dispatch.packetDigest
    : dispatch?.supersededReason === 'run-superseded';
  const transfer = prior.metadata.completionCarryover?.plan;
  assert(prior.status === 'superseded' && prior.metadata.supersededByRunId === state.runId
    && transfer?.projectId === state.projectId && transfer.priorRunId === prior.runId
    && transfer?.replacementRunId === state.runId && transfer.replacementPlanDigest === state.metadata.lifecyclePlanDigest
    && transfer.carryoverDigest === completionCarryoverDigest(transfer) && transfer.sourceDigest === state.sourceDigest
    && claim?.fromSourceDigest === repair.sourceDigest && claim.toSourceDigest === prior.sourceDigest
    && event?.dispatchId === claim.dispatchId && event.fromSourceDigest === claim.fromSourceDigest
    && event.toSourceDigest === claim.toSourceDigest && event.changedFilesDigest === claim.changedFilesDigest
    && dispatch?.status === 'superseded' && dispatch.featureId === owner.id && retiredTransport
    && !prior.leases.some(item => ['requested', 'active'].includes(item.status))
    && !prior.dispatches.some(item => ['requested', 'assigned'].includes(item.status))
    && !prior.submissions.some(item => item.dispatchId === dispatch.dispatchId),
  'DEPENDENCY_REPAIR_CARRYOVER_INVALID', 'Active repair cannot transfer without an exact retired draft and sealed replacement.');
  const draft = { evidenceRef: claim.evidenceRef, originRunId: prior.runId, sourceDigest: claim.toSourceDigest };
  const body = await readRepairDraftEvidence({ state, owner, repair, draft, evidenceStore });
  assert(body.dispatchId === dispatch.dispatchId && body.leaseId === (lease?.leaseId ?? null) && body.packetDigest === dispatch.packetDigest
    && body.sourceSnapshotRef === dispatch.sourceSnapshotRef && body.changedFilesDigest === claim.changedFilesDigest,
  'DEPENDENCY_REPAIR_CARRYOVER_INVALID', 'The preserved draft must retain its abandoned Dispatch and source snapshot.');
  return draft;
};

const retainsDraftPaths = (body, snapshot, repair, { reservedPathsOnly = false } = {}) => body.changedFiles.filter(path =>
  (!reservedPathsOnly && body.inheritedPathStopRef) || repair.repairPaths.includes(path)).every(path =>
  digestJson(snapshot.files.find(item => item.path === path) ?? null)
    === digestJson(body.snapshot.files.find(item => item.path === path) ?? null));

export const readHeldRepairDraft = async ({ state, prior, repair, owner, evidenceStore }) => {
  const draft = prior.metadata.pendingDependencyRepairDrafts?.[repair.id];
  if (prior.metadata.verifiedRegistrationHold?.featureId !== owner.id) return null;
  const held = await readVerifiedRegistrationHold(prior, evidenceStore);
  if (!draft && !held.proof.nativeHandoff && !(repair.inheritedOwner && held.proof.inheritedPathStopRef)) return null;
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

export const permitsCompatibilityRepair = (state, source) =>
  Boolean(continuousPolicy(state)) && state.metadata?.projectFilePolicy?.mode === 'project-owned'
  && source?.state === 'blocked' && source.metadata?.stage === 'implementation'
  && state.metadata.commandIntent?.action === 'implement'
  && state.metadata?.approvedPlan?.projectId === state.projectId
  && state.metadata.approvedPlan.typedPlan?.proposedFeatures?.some(proposal =>
    proposal.id === (source.metadata.deliveryOwnerProposal?.id ?? source.metadata.approvedProposal?.id)
    && proposal.projectId === state.projectId && proposal.disposition === 'project-owned');

export const compatibilityReviewCode = 'IMPLEMENTATION_COMPATIBILITY_REVIEW_REQUIRED';
export const needsCompatibilityClarification = (state, review, source, value) => {
  if (!permitsCompatibilityRepair(state, source) || review.metadata.intervention.implementationCompatibilityReview
    || review.metadata.intervention.sourceDigest !== state.sourceDigest
    || value?.conclusion !== 'contract-change' || value.contractReview?.materialChange?.featureId !== source.id
    || value.contractReview.criteria.length !== source.acceptance.length
    || value.contractReview.criteria.some((criterion, index) => criterion.criterion !== source.acceptance[index]
      || criterion.applicability !== 'applicable') || executionBudgetBlocked(state, source)) return false;
  const capacity = source.metadata?.deliveryBatch?.sizing?.capacityUnits;
  if (Number.isFinite(capacity) && value.remainingWork.reduce((sum, item) => sum + item.units, 0) > capacity) return false;
  const owners = [
    ...repairDependencyCandidates(state, source, { transitive: true }).filter(owner =>
      owner.state === 'completed' && owner.metadata?.stage === 'implementation' && owner.metadata.approvedProposal?.verification?.length
      && !executionBudgetBlocked(state, owner)),
    ...inheritedDependencySubjects(state, source).map(({ proposal }) => ({
      ...proposal, forbiddenPaths: proposal.forbiddenPaths ?? [],
    })),
  ];
  return Boolean(value.resolutionActions?.some(action => action.kind === 'blocked' && action.paths.length
    && owners.some(owner => action.paths.every(path => owns(state, owner, path)
      && withinOriginalFeatureScope(owner, path) && value.evidence.some(item => item.path === path)))));
};

/** A repair may implement an existing consumer criterion in the owning producer. */
const compatibilityRepairBasis = (state, source, diagnosis, action, owner, completion, inherited) => {
  const claim = action.compatibilityRepair;
  const review = diagnosis.contractReview;
  if (!claim || !permitsCompatibilityRepair(state, source) || hasProtectedRemainder(diagnosis)
    || diagnosis.conclusion !== 'in-scope' || review?.materialChange
    || review?.criteria.length !== source.acceptance.length
    || !review.criteria.every((criterion, index) => criterion.index === index
      && criterion.criterion === source.acceptance[index] && criterion.applicability === 'applicable')
    || !review.alternatives.some(item => item.actionId === action.id && item.state === 'remaining')
    || !claim.preservation.trim() || !claim.verification.trim()) return null;
  const criterion = review.criteria[claim.criterionIndex];
  const proposal = inherited?.proposal ?? owner.metadata?.approvedProposal;
  const verificationItem = proposal?.verification?.[claim.verificationIndex];
  const ownerScope = inherited ? { ...proposal, forbiddenPaths: proposal.forbiddenPaths ?? [] } : owner;
  if (!criterion || !verificationItem || !action.paths.every(path =>
    owns(state, ownerScope, path) && withinOriginalFeatureScope(ownerScope, path)
    && criterion.evidencePaths.includes(path))) return null;
  const ownerDigest = inherited?.row.proposalDigest ?? featureContractDigest(owner);
  const ownerSubmissionId = inherited?.row.submissionId ?? completion.submissionId;
  const [basis, duplicate] = (review.dependencyReviews ?? []).filter(row => row.ownerFeatureId === owner.id);
  if (!basis || duplicate || action.ownerSubmissionId !== ownerSubmissionId
    || basis.ownerDigest !== ownerDigest || basis.ownerSubmissionId !== ownerSubmissionId
    || !(inherited ? proposal.contracts : owner.acceptance).includes(basis.criterion) || !basis.reason.trim()
    || !action.paths.every(path => basis.evidencePaths.includes(path))) return null;
  return { criterion: criterion.criterion, preservation: claim.preservation, verification: claim.verification,
    verificationIndex: claim.verificationIndex, verificationItem };
};

export const assertCompatibilityRepairPaths = (state, feature, changedFiles) => {
  const repair = state.metadata?.dependencyRepairs?.find(row => row.status === 'pending'
    && row.ownerFeatureId === feature.id && row.compatibilityRepair);
  if (!repair) return;
  assert(changedFiles.every(path => withinOriginalFeatureScope(feature, path)), 'COMPATIBILITY_REPAIR_PATH_OUTSIDE_OWNER',
    'An implementation compatibility repair must stay within the original owner scope.');
};

/** Select an existing declared dependency, never infer an owner from prose or enlarge its write scope. */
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
  if(history.some(r=>r.reviewSubmissionId===result.submissionId)||executionBudgetBlocked(state,source)
    ||!atRepairFrontier(history.filter(r=>r.status==='pending'),source.id))return null;
  const actions=diagnosticRepairActions(state,source,submission,result.result);
  for(const action of actions){
   const paths=action.paths;
   if(needsProtectedDecision && (!action.explicit
     || !diagnosis.contractReview?.alternatives.some(item => item.actionId === action.id && item.state === 'remaining'))
     ||!Array.isArray(paths)||!paths.length||paths.length>64||new Set(paths).size!==paths.length
     ||!paths.every(p=>diagnosis.evidence.some(e=>e.path===p))
     ||action.legacyScope&&!paths.every(p=>submission.result.blocker.repairCandidatePaths?.includes(p)))continue;
   const inherited = !needsProtectedDecision && diagnosis.conclusion === 'in-scope' && action.explicit
     && diagnosis.contractReview?.alternatives.some(item => item.actionId === action.id && item.state === 'remaining')
     ? inheritedRepairAction(state, source, action) : null;
   const owners=repairDependencyCandidates(state,source,{transitive:action.explicit===true}).filter(f=>
    f.state==='completed'&&f.metadata?.stage==='implementation'&&f.task
    &&actionOwns(f,action)&&paths.every(p=>owns(state,f,p)));
   if(inherited ? owners.length : owners.length!==1)continue;
   const owner=owners[0]??{id:inherited.row.featureId};
   const completion=inherited ? null : accepted(state,owner);
   if(!inherited &&
     (completion?.result.status!=='completed'||completion.submissionId!==owner.submissionId||!completion.evidenceRefs.length
     ||executionBudgetBlocked(state,owner)))continue;
   const compatibilityRepair = action.compatibilityRepair
     && compatibilityRepairBasis(state, source, diagnosis, action, owner, completion, inherited);
   if (action.compatibilityRepair && !compatibilityRepair) continue;
   if(completion?.outputSourceDigest===state.sourceDigest&&previouslyCompletedOwnerRepair(state,{actionId:action.id,sourceSubmissionId:submission.submissionId,
     sourceContractDigest:featureContractDigest(source),ownerFeatureId:owner.id,ownerContractDigest:featureContractDigest(owner),
     repairPaths:paths},completion))continue;
   // Reopening invalidates only actual completed transitive consumers. Each must be safe to revalidate.
   const inheritedDependents = inherited ? inheritedRepairDependents(state, source, inherited.row) : [];
   const downstream=new Set([owner.id,...inheritedDependents]);let changed=true;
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
     ownerFeatureId:owner.id,ownerSubmissionId:inherited?.row.submissionId??completion.submissionId,
     ...(inherited ? {inheritedOwner:inherited.row,inheritedDependents} : {ownerContractDigest:featureContractDigest(owner)}),
     reviewFeatureId:review.id,reviewSubmissionId:result.submissionId,sourceDigest:state.sourceDigest,
     problemId,cycleGeneration,repairPaths:[...paths],...(revalidation.length?{revalidation}: {}),
     ...(needsProtectedDecision ? { protectedRemainder: true } : {}),
     ...(compatibilityRepair ? { compatibilityRepair } : {}),
     ...(!action.legacyScope?{actionId:action.id,unresolvedPrerequisites:remainingPrerequisites(diagnosis,result.result,action)}:{})};
  }
  return null;
};

export const reserveDependencyRepair = async (state,input,evidenceStore,now,authorityStore) => {
  const candidate=inspectDependencyRepair(state,input.reviewFeatureId);
  assert(candidate&&digestJson(candidate)===digestJson(input.candidate),'DEPENDENCY_REPAIR_INVALID','Return requires an idle, source-bound diagnosis and one existing authorized dependency.');
  const decision=state.decisions.findLast(d=>d.kind==='execution-intervention-assessment'&&d.reviewSubmissionId===candidate.reviewSubmissionId);
  assert(decision?.decision==='verified'&&decision.disposition==='blocked'&&!decision.assessment.issues.length,
    'DEPENDENCY_REPAIR_ASSESSMENT_REQUIRED','Independent diagnosis must have a verified current assessment.');
  const assessment=await evidenceStore.read(decision.evidenceRef),body=JSON.parse(assessment.bytes.toString('utf8'));
  assert(assessment.metadata.projectId===state.projectId&&assessment.metadata.runId===state.runId
    &&body.sourceDigest===state.sourceDigest&&body.reviewSubmissionId===candidate.reviewSubmissionId
    &&body.contractDigest===candidate.sourceContractDigest&&body.disposition==='blocked'&&!body.issues.length
    &&(!(candidate.protectedRemainder||candidate.inheritedOwner||candidate.compatibilityRepair)
      ||body.dependencyRepairActionId===candidate.actionId&&body.contractReviewVerified===true)
    &&(!candidate.compatibilityRepair||digestJson(body.compatibilityRepair??null)===digestJson(candidate.compatibilityRepair)),
  'DEPENDENCY_REPAIR_ASSESSMENT_REQUIRED','Return requires the sealed assessment, not a model label.');
  for(const id of [candidate.sourceSubmissionId,candidate.reviewSubmissionId,...(candidate.inheritedOwner?[]:[candidate.ownerSubmissionId]),...(candidate.revalidation??[]).map(x=>x.submissionId)]){
    const s=state.submissions.find(s=>s.submissionId===id);
    assert(s?.submissionDigest===digestJson(withoutKeys(s,['submissionDigest'])),'DEPENDENCY_REPAIR_EVIDENCE_INVALID','Submission history changed.');
    for(const ref of s.evidenceRefs){const r=await evidenceStore.read(ref),v=JSON.parse(r.bytes.toString('utf8'));
      assert(r.metadata.projectId===state.projectId&&r.metadata.featureId===s.featureId&&r.metadata.dispatchId===s.dispatchId
        &&r.metadata.sourceDigest===s.inputSourceDigest&&digestJson(v.result)===digestJson(s.result)
        &&v.outputSourceDigest===s.outputSourceDigest,'DEPENDENCY_REPAIR_EVIDENCE_INVALID','Return requires original committed result evidence.');}
  }
  const owner = candidate.inheritedOwner ? await activateInheritedRepair(state,candidate,authorityStore,evidenceStore)
    : state.features.find(f=>f.id===candidate.ownerFeatureId);
  assert(!executionBudgetBlocked(state,owner),'DEPENDENCY_REPAIR_BUDGET_EXHAUSTED','The original owner must have remaining execution allowance.');
  const review=state.submissions.find(s=>s.submissionId===candidate.reviewSubmissionId);
  const record={...candidate,ownerContractDigest:featureContractDigest(owner),status:'pending',assessmentRef:decision.evidenceRef,originRunId:state.runId,reservedAt:now()};
  state.metadata.dependencyRepairs=[...(state.metadata.dependencyRepairs??[]),record];
  owner.state='pending';owner.reopenedAt=now();
  owner.reopenReason=`Repair the existing dependency for ${candidate.sourceFeatureId}. Original completion ${candidate.ownerSubmissionId} is retained only as history and no longer satisfies dependents. Read the exact dependency-repair input. Preserve this complete task, acceptance, checks, ownership and spent budgets. Diagnosis: ${review.result.outputs.diagnosis.value.reason}`;
  if (candidate.compatibilityRepair) owner.reopenReason += ' Complete the approved consumer criterion in the repair input. Add its focused regression coverage to the original verification route. Repair the reserved files within the original owner scope and retain the existing producer and consumer guarantees.';
  for(const item of candidate.revalidation??[]){
    const consumer=state.features.find(f=>f.id===item.featureId);
    consumer.state='pending';consumer.reopenedAt=now();
    consumer.reopenReason=`Dependency repair ${record.id} invalidated completion ${item.submissionId}. Preserve its entire original contract and execute fresh checks after dependencies complete.`;
  }
  return record;
};

export const dependencyRepairSourceBridges = async (state,evidenceStore) => {
  const bridges = [...(state.metadata.dependencyRepairSourceBridges ?? [])];
  const transition = await readContinuousConfigurationTransition(state, evidenceStore);
  if (transition && !bridges.some(bridge => bridge.evidenceRef === transition.evidenceRef)) {
    const { evidenceRef, fromSourceDigest: from, toSourceDigest: to, path } = transition;
    bridges.push({ evidenceRef, from, to, path });
  }
  if (state.metadata.verifiedRegistrationHold) {
    const { evidenceRef, fromSourceDigest: from, toSourceDigest: to, proof } = await readVerifiedRegistrationHold(state, evidenceStore);
    if (proof.precheckStopRef && from !== to && !bridges.some(bridge => bridge.evidenceRef === evidenceRef)) {
      // The stopped registration preserves only source continuity. The
      // successor still has to submit the original verification result.
      bridges.push({ evidenceRef, from, to, paths: proof.changedFiles });
    }
  }
  const claim = state.metadata.verificationOutputSourceRecovery;
  if (claim) {
    const { metadata, bytes } = await evidenceStore.read(claim.evidenceRef);
    const proof = JSON.parse(bytes.toString('utf8'));
    if (proof.files?.length === 1 && proof.files[0].path === 'harness.json') {
      const event = state.events.find(item => item.type === 'workspace.verification-output-source-recovered'
        && item.evidenceRef === claim.evidenceRef);
      const original = await evidenceStore.read(proof.sourceSnapshotRef);
      const before = JSON.parse(original.bytes.toString('utf8'));
      assert(metadata.projectId === state.projectId && metadata.runId === state.runId
        && metadata.sourceDigest === claim.fromSourceDigest
        && metadata.labels.includes('verification-output-source-recovery')
        && proof.kind === 'verification-output-source-recovery' && proof.projectId === state.projectId && proof.runId === state.runId
        && event && Object.entries(claim).every(([key, value]) => event[key] === value)
        && state.dispatches.some(item => item.sourceSnapshotRef === proof.sourceSnapshotRef && item.sourceDigest === claim.fromSourceDigest)
        && original.metadata.projectId === state.projectId && original.metadata.runId === state.runId
        && original.metadata.sourceDigest === claim.fromSourceDigest && before.digest === claim.fromSourceDigest
        && digestJson(before.files) === before.digest && proof.snapshot?.digest === claim.toSourceDigest
        && digestJson(proof.snapshot.files) === proof.snapshot.digest && before.root === proof.snapshot.root
        && before.root === state.metadata.workspace.root
        && digestJson(diffWorkspaceSnapshots(before, proof.snapshot)) === digestJson(['harness.json'])
        && proof.authorityDigest === claim.authorityDigest && proof.fromSourceDigest === claim.fromSourceDigest
        && proof.toSourceDigest === claim.toSourceDigest && claim.acceptanceCredit === false,
      'DEPENDENCY_REPAIR_EVIDENCE_INVALID', 'A configuration bridge requires exact authoritative snapshots and delta.');
      bridges.push({ evidenceRef: claim.evidenceRef, from: claim.fromSourceDigest, to: claim.toSourceDigest, path: proof.files[0].path });
    }
  }
  return bridges;
};

const repairImplementationChain = (repair,submissions,repairs,bridges,throughSource) => {
  let cursor=repair.sourceDigest;
  const chain=[];
  const ownerChanges=[];
  const anchors=new Set();
  const upstreamIds = new Set([repair.ownerFeatureId]);
  const upstreamSubmissions = new Set();
  for (const [index,upstream] of repairs.entries()) {
    if (upstream.id === repair.id || upstream.status !== 'completed' || upstream.reservedAt < repair.reservedAt
      || !upstreamIds.has(upstream.sourceFeatureId)) continue;
    upstreamIds.add(upstream.ownerFeatureId);
    for (const id of [...(upstream.implementationSubmissionIds ?? []), upstream.repairSubmissionId,
      ...(upstream.revalidation ?? []).map(item => item.verifiedSubmissionId)]) upstreamSubmissions.add(id);
    // Corrected handoffs record the edits to the reserved paths. They can
    // also certify disjoint changes on the way to the accepted input.
    const accepted = submissions.find(item => item.submissionId === upstream.repairSubmissionId
      && item.featureId === upstream.ownerFeatureId && item.result.status === 'completed' && !item.supersededAt);
    if (!accepted || upstream.implementationSubmissionIds?.includes(accepted.submissionId)) continue;
    const history = repairImplementationChain(upstream,
      submissions.filter(item => item.submittedAt <= accepted.submittedAt && item !== accepted),
      repairs.slice(index+1),bridges,accepted.inputSourceDigest);
    if (history?.cursor === accepted.inputSourceDigest && upstream.implementationSubmissionIds?.length
      && digestJson(history.ownerChanges) === digestJson(upstream.implementationSubmissionIds)) {
      const addsHistory = history.chain.some(item => !upstreamSubmissions.has(item.submissionId));
      for (const item of history.chain) upstreamSubmissions.add(item.submissionId);
      if (addsHistory) for (const item of [accepted,...history.anchors]) anchors.add(item);
    }
  }
  const advance = () => {
    const seen = new Set();
    while (cursor !== throughSource) {
      const matching = bridges.filter(item => item.from === cursor && !(item.paths ?? [item.path])
        .some(changed => repair.repairPaths.some(path => verificationPathsOverlap(path, changed))));
      assert(matching.length <= 1, 'DEPENDENCY_REPAIR_EVIDENCE_INVALID', 'A repair source has ambiguous configuration transitions.');
      const [bridge] = matching;
      if (!bridge || seen.has(bridge.evidenceRef)) break;
      seen.add(bridge.evidenceRef);
      cursor = bridge.to;
    }
  };
  for(const item of submissions.toSorted((a,b)=>a.submittedAt.localeCompare(b.submittedAt))){
    if(item.supersededAt||item.inputSourceDigest===item.outputSourceDigest||item.submittedAt<repair.reservedAt)continue;
    advance();
    if (cursor === throughSource) break;
    if(item.inputSourceDigest!==cursor)continue;
    const ownerEdit=item.featureId===repair.ownerFeatureId&&item.submissionId!==repair.ownerSubmissionId;
    const touchesRepair = item.changedFiles.some(file => repair.repairPaths.some(path => verificationPathsOverlap(path, file)));
    if(!ownerEdit&&(touchesRepair || item.result.status !== 'completed' && !upstreamSubmissions.has(item.submissionId)))return null;
    if(ownerEdit&&touchesRepair)ownerChanges.push(item.submissionId);
    chain.push(item);cursor=item.outputSourceDigest;
  }
  advance();
  return {chain,cursor,ownerChanges,anchors:[...anchors]};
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

const readSealedRepairPredecessor = async (child, repair, authorityStore, seen) => {
  const incoming = child.events.filter(event => event.type === 'feature.completion-carried-over');
  assert(incoming.length === 1 && incoming[0].priorRunId && !seen.has(incoming[0].priorRunId),
    'DEPENDENCY_REPAIR_CARRYOVER_INVALID', 'Repair needs a unique sealed replacement path.');
  const [link] = incoming;
  const parent = await authorityStore.read(child.projectId, link.priorRunId);
  const transfer = parent.metadata?.completionCarryover?.plan;
  const parentRepair = parent.metadata?.dependencyRepairs?.find(row => row.id === repair.id);
  assert(parent.status === 'superseded' && parent.metadata.supersededByRunId === child.runId
    && parent.metadata.supersedePlanDigest === child.metadata.lifecyclePlanDigest
    && transfer?.replacementRunId === child.runId && transfer.replacementPlanDigest === child.metadata.lifecyclePlanDigest
    && transfer.carryoverDigest === link.carryoverDigest && transfer.carryoverDigest === completionCarryoverDigest(transfer)
    && parentRepair && digestJson(parentRepair) === digestJson(repair),
  'DEPENDENCY_REPAIR_CARRYOVER_INVALID', 'Repair history must come from its exact retired parent and unchanged record.');
  return parent;
};

/** Recover the original inherited draft after later, unrelated replacements. */
export const findRetainedInheritedRepairDraft = async ({ state, repair, owner, snapshot, authorityStore, evidenceStore,
  sourceDigest = state.sourceDigest }) => {
  if (!repair.inheritedOwner || !authorityStore || !snapshot || state.runId === repair.originRunId
    || !state.events.some(event => event.type === 'feature.completion-carried-over')) return null;
  assert(snapshot.root === state.metadata.workspace.root && snapshot.digest === sourceDigest
    && digestJson(snapshot.files) === snapshot.digest,
  'DEPENDENCY_REPAIR_CARRYOVER_INVALID', 'Draft recovery requires the current source-bound inventory.');
  const seen = new Set([state.runId]);
  let successor = state;
  let origin = await readSealedRepairPredecessor(successor, repair, authorityStore, seen);
  while (origin.runId !== repair.originRunId) {
    seen.add(origin.runId);
    successor = origin;
    origin = await readSealedRepairPredecessor(successor, repair, authorityStore, seen);
  }
  const claim = origin.metadata.verifiedRegistrationHold;
  const draft = successor.metadata.pendingDependencyRepairDrafts?.[repair.id];
  if (claim?.featureId !== owner.id || !draft || draft.originRunId !== origin.runId || draft.evidenceRef !== claim.evidenceRef) return null;
  const held = await readVerifiedRegistrationHold(origin, evidenceStore);
  if (!held.proof.inheritedPathStopRef) return null;
  const body = await readRepairDraftEvidence({ state, owner, repair, draft, evidenceStore });
  // The initial recovery accounted for every changed path. Later dispatches
  // can update a fixture without invalidating the reserved implementation.
  const retained = retainsDraftPaths(body, snapshot, repair, { reservedPathsOnly: true });
  return retained ? draft : null;
};

/** Find an omitted repair result only in the pinned carry-over lineage. */
export const readArchivedRepairCompletion = async (prior, repair, authorityStore) => {
  const seen = new Set([prior.runId]);
  const queue = [prior];
  const repairDigest = digestJson(repair);
  while (queue.length) {
    const current = queue.shift();
    const submission = current.submissions.find(item => item.submissionId === repair.repairSubmissionId);
    if (submission) return { state: current, submission };
    if (current.events.some(event => event.type === 'feature.completion-carried-over')) {
      const parent = await readSealedRepairPredecessor(current, repair, authorityStore, seen);
      seen.add(parent.runId);
      queue.push(parent);
    }
    const source = current.features.find(item => item.id === repair.sourceFeatureId);
    const accounting = current.metadata.attemptCarryover;
    if (!accounting?.logicalRoots.includes(source?.logicalRoot)) continue;
    for (const pin of accounting.sources) {
      if (seen.has(pin.runId)) continue;
      const parent = await authorityStore.read(prior.projectId, pin.runId);
      assert(parent.authorityDigest === pin.authorityDigest && ['superseded', 'failed', 'incomplete'].includes(parent.status),
        'DEPENDENCY_REPAIR_CARRYOVER_INVALID', 'Archived repair requires its pinned terminal accounting source.');
      const record = parent.metadata?.dependencyRepairs?.find(item => item.id === repair.id);
      if (record && digestJson(record) === repairDigest) {
        seen.add(parent.runId);
        queue.push(parent);
      }
    }
  }
  return null;
};

/** Retain pending owner progress when an unchanged replacement also carries completions. */
export const readDependencyRepairCarryoverHistory = async (prior,repair,authorityStore,evidenceStore,
  { throughSource = prior.sourceDigest, excludeSubmissionId, onBridges = () => {} } = {}) => {
  if(repair.status!=='pending'||throughSource===repair.sourceDigest)return null;
  const runs=[prior],seen=new Set([prior.runId]);
  while(runs.at(-1).runId!==repair.originRunId){
    const parent = await readSealedRepairPredecessor(runs.at(-1), repair, authorityStore, seen);
    seen.add(parent.runId);runs.push(parent);
  }
  const origins=new Map();
  const bridges=new Map();
  for(const run of runs.reverse()){
    for (const bridge of await dependencyRepairSourceBridges(run, evidenceStore)) {
      const original = bridges.get(bridge.evidenceRef);
      assert(!original || digestJson(original) === digestJson(bridge), 'DEPENDENCY_REPAIR_EVIDENCE_INVALID',
        'Configuration evidence cannot describe different source transitions.');
      bridges.set(bridge.evidenceRef, bridge);
    }
    const committed=new Map(run.dispatches.filter(d=>d.status==='committed').map(d=>[d.dispatchId,d.submissionId]));
    for(const item of run.submissions){
      if(item.submissionId===excludeSubmissionId||committed.get(item.dispatchId)!==item.submissionId||item.submittedAt<repair.reservedAt)continue;
      assert(!origins.has(item.submissionId),'DEPENDENCY_REPAIR_CARRYOVER_INVALID','Repair Submission has multiple committed origins.');
      origins.set(item.submissionId,{item,runId:run.runId});
    }
  }
  const sourceBridges = [...bridges.values()];
  const history=repairImplementationChain(repair,[...origins.values()].map(entry=>entry.item),
    prior.metadata.dependencyRepairs??[],sourceBridges,throughSource);
  if(!history?.ownerChanges.length||history.cursor!==throughSource)return null;
  for(const item of [...history.chain,...history.anchors])
    await readRepairImplementationEvidence(prior,item,evidenceStore,origins.get(item.submissionId).runId);
  onBridges(sourceBridges);
  return history;
};

/** A corrected handoff may retain committed repair paths while changing other owned files. */
const priorRepairImplementation = async (state,repair,submission,evidenceStore,authorityStore) => {
  const index=state.submissions.findIndex(item=>item.submissionId===submission.submissionId);
  const local=state.submissions.slice(0,index<0?state.submissions.length:index);
  const repairs=state.metadata.dependencyRepairs??[];
  let bridges=await dependencyRepairSourceBridges(state,evidenceStore);
  let history=repairImplementationChain(repair,local,repairs,bridges,submission.inputSourceDigest);
  if ((!history?.ownerChanges.length||history.cursor!==submission.inputSourceDigest) && authorityStore && state.metadata.completionCarryover?.priorRunId) {
    const recovered=await readDependencyRepairCarryoverHistory(state,repair,authorityStore,evidenceStore,{
      throughSource: submission.inputSourceDigest, excludeSubmissionId: submission.submissionId,
      onBridges: value => { bridges=value; },
    });
    if (recovered) {
      history=recovered;
      const carried=[...recovered.chain,...recovered.anchors];
      for (const item of carried) {
        const existing=state.submissions.find(row=>row.submissionId===item.submissionId);
        assert(!existing||digestJson(existing)===digestJson(item),'DEPENDENCY_REPAIR_EVIDENCE_INVALID',
          'A recovered repair submission must match the existing Authority record.');
        if (!existing) state.submissions.splice(index<0?state.submissions.length:state.submissions.length-1,0,structuredClone(item));
      }
      state.metadata.dependencyRepairSourceBridges=structuredClone(bridges);
      state.evidenceRefs=[...new Set([...state.evidenceRefs,...bridges.map(item=>item.evidenceRef),...carried.flatMap(item=>item.evidenceRefs)])];
    }
  }
  const {chain,cursor,ownerChanges}=history??{};
  // Registration has already checked the submitted paths against the actual
  // workspace diff. A disjoint edit leaves the repair paths at the Dispatch snapshot.
  const retainsRepairPaths=cursor===submission.outputSourceDigest
    ||(submission.changedFiles.length>0&&submission.changedFiles.every(path=>!repair.repairPaths.includes(path)));
  assert(ownerChanges?.length&&cursor===submission.inputSourceDigest&&retainsRepairPaths
    &&cursor!==repair.sourceDigest,'DEPENDENCY_REPAIR_COMPLETION_INVALID','Repair needs continuous new implementation history.');
  let initial;
  for(const item of chain){
    const snapshotRef=await readRepairImplementationEvidence(state,item,evidenceStore);
    if(item===chain[0])initial=snapshotRef;
  }
  for(const item of history.anchors) await readRepairImplementationEvidence(state,item,evidenceStore);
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
  return ownerChanges;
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

const readRepairDispatchSnapshot = async ({ state, owner, submission, evidenceStore }) => {
  const dispatch = state.dispatches.find(item => item.dispatchId === submission.dispatchId);
  assert(dispatch?.featureId === owner.id && dispatch.sourceDigest === submission.inputSourceDigest,
    'DEPENDENCY_REPAIR_COMPLETION_INVALID', 'Draft reconciliation needs its original Dispatch.');
  const evidence = await evidenceStore.read(dispatch.sourceSnapshotRef);
  const snapshot = JSON.parse(evidence.bytes.toString('utf8'));
  assert(evidence.metadata.projectId === state.projectId
    && evidence.metadata.runId === state.runId && evidence.metadata.sourceDigest === submission.inputSourceDigest
    && snapshot.root === state.metadata.workspace.root && snapshot.digest === submission.inputSourceDigest
    && digestJson(snapshot.files) === snapshot.digest,
  'DEPENDENCY_REPAIR_COMPLETION_INVALID', 'Draft reconciliation needs its exact Dispatch inventory.');
  return snapshot;
};

/** Completion revalidates the dependency; the consumer still owes every original check. */
export const previewDependencyRepairs = (state,submission,now,evidenceStore,authorityStore) =>
  completeDependencyRepairs(structuredClone(state),submission,now,evidenceStore,{preview:true,authorityStore});

export const completeDependencyRepairs = async (state,submission,now,evidenceStore,{preview=false,authorityStore}={}) => {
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
    if (r.inheritedOwner) {
      const expected = owner.metadata.approvedProposal.verification;
      const received = submission.result.outputs?.implement?.value?.verificationResults ?? [];
      const historical = previous?.result.outputs?.implement?.value?.verificationResults ?? [];
      assert(previous && received.length === expected.length && expected.every(item => {
        const key = digestJson(item);
        const oldRefs = historical.find(result => digestJson(result.item) === key)?.evidenceRefs ?? [];
        return received.some(result => result.status === 'completed' && digestJson(result.item) === key
          && result.evidenceRefs?.some(ref => !oldRefs.includes(ref)));
      }),
      'DEPENDENCY_REPAIR_COMPLETION_INVALID', 'Inherited owner repair requires all original checks and new verification evidence.');
    }
    // A later source revision may require rechecking an already delivered repair.
    // Only fresh receipts for the current owner invocation can close this request.
    const unchanged=submission.inputSourceDigest===r.sourceDigest&&submission.outputSourceDigest===r.sourceDigest
      &&!submission.changedFiles.length&&previouslyCompletedOwnerRepair(state,r,previous)&&owner.metadata?.deliveryBatch?.checks?.length;
    const localDraft = state.metadata.pendingDependencyRepairDrafts?.[r.id];
    const changesRepair = submission.inputSourceDigest !== submission.outputSourceDigest
      && submission.changedFiles.some(path => r.repairPaths.includes(path));
    let draft;
    if (!changesRepair && !unchanged && (localDraft || r.inheritedOwner && authorityStore)) {
      const snapshot = await readRepairDispatchSnapshot({ state, owner, submission, evidenceStore });
      draft = localDraft ?? await findRetainedInheritedRepairDraft({ state, repair: r, owner, snapshot, authorityStore,
        evidenceStore, sourceDigest: submission.inputSourceDigest });
      if (localDraft) {
        const body = await readRepairDraftEvidence({ state, owner, repair: r, draft, evidenceStore });
        assert(retainsDraftPaths(body, snapshot, r), 'DEPENDENCY_REPAIR_COMPLETION_INVALID',
          'Draft repair paths must retain the exact preserved bytes at the new Dispatch.');
      }
    }
    if (draft) {
      if (!preview && !r.inheritedOwner) {
        assert(owner.metadata?.deliveryBatch?.checks?.length, 'DEPENDENCY_REPAIR_COMPLETION_INVALID',
          'Draft reconciliation requires approved owner checks.');
        await assertReconciliationChecks(state, owner, submission, evidenceStore);
      }
      r.revalidatedDraftEvidenceRef = draft.evidenceRef;
      state.evidenceRefs = [...new Set([...state.evidenceRefs, draft.evidenceRef])];
    } else if(unchanged){
      if(preview)continue;
      await assertReconciliationChecks(state,owner,submission,evidenceStore);
      r.reconciledSubmissionId=previous.submissionId;
    }else{
      r.implementationSubmissionIds=changesRepair?[submission.submissionId]
        :await priorRepairImplementation(state,r,submission,evidenceStore,authorityStore);
      if (!preview && !changesRepair && owner.metadata?.deliveryBatch?.checks?.length)
        await assertReconciliationChecks(state,owner,submission,evidenceStore);
    }
    if (localDraft) delete state.metadata.pendingDependencyRepairDrafts[r.id];
    r.status='completed';r.repairSubmissionId=submission.submissionId;r.completedAt=now();
    source.state=r.unresolvedPrerequisites?.length?'blocked':'pending';source.reopenedAt=now();
    source.reopenReason=`Dependency repair ${r.id} completed in ${submission.submissionId}. Recheck the current source and finish the entire original task. All previous consumer proof is stale; request fresh original verification. Remaining external inputs are unresolved until independently verified.`;
    if(source.state==='pending')delete source.blocker;
    completed.push(r.id);
  }
  return completed;
};
