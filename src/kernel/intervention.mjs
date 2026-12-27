import { digestJson } from '../common/canonical.mjs';
import {diagnosticIdentity} from '../common/diagnostic-identity.mjs';
import { assert } from '../common/errors.mjs';
import { submissionAttempt } from './attempt-budget.mjs';
import { validateWorkGraph } from './work-graph.mjs';
import { INTERRUPTION_POLICY, MAX_INTERVENTIONS_PER_ROOT, featureContractDigest, interventionAllowance } from '../common/interruption-contract.mjs';
import { continuousPolicy, executionProblemId, executionBudgetBlocked, problemHistory, problemCycle } from '../common/continuous-execution.mjs';
import {dependencyRepairSourceBridges,inspectDependencyRepair,readAbandonedRepairDraft,readArchivedRepairCompletion,readDependencyRepairCarryoverHistory,readHeldRepairDraft} from './dependency-repair.mjs';
import { compatibilityReviewCode, needsCompatibilityClarification } from './dependency-repair.mjs';
import {hasMixedPrerequisiteDiagnosis} from './diagnostic-repair-actions.mjs';
import {correctionStreak} from '../common/task-repetition.mjs';
import { isDiagnosticFormatFailure, readCommittedAgentResult, readDiagnosticResultRejection } from './diagnostic-result-rejection.mjs';
import { inheritedRepairClarification, dependencyStopFeedback } from './inherited-dependency-repair.mjs';

export const INTERVENTION_LIMIT = MAX_INTERVENTIONS_PER_ROOT;
export const isIntervention = feature => feature?.kind === 'execution-diagnostic';
export const isExecutionComplete = feature => feature.state === 'completed'
  || isIntervention(feature) && ['blocked', 'failed-budget', 'cancelled'].includes(feature.state);
export const profileState = state => ({ ...state, features: state.features.filter(feature => !isIntervention(feature)) });

const amendmentReplacesDependencyRepair = ({ state, prior, source, owner, repair }) => {
  const approval = state.metadata?.approvedPlan;
  const proposal = source.metadata?.approvedProposal?.id;
  const progressOwner = source.metadata?.amendmentProgressBaselineOwner;
  const participants=[source,owner,...(repair.revalidation??[]).map(item=>state.features.find(f=>f.id===item.featureId))];
  const dependsOnOwner=feature=>{
    const seen=new Set(),queue=[...(feature.dependsOn??[])];
    while(queue.length){const id=queue.shift();if(id===owner.id)return true;if(seen.has(id))continue;
      seen.add(id);queue.push(...(state.features.find(f=>f.id===id)?.dependsOn??[]));}
    return false;
  };
  // A pending return cannot retain its old execution contract after an explicit
  // amendment replaces every participant. Keep the verified history, require all
  // replacements to run afresh, and preserve the owner-before-consumer order.
  const pendingReplacement=repair.status==='pending'&&participants.every(current=>{
    const original=prior.features.find(f=>f.id===current?.id);
    const id=current?.metadata?.deliveryOwnerProposal?.id??current?.metadata?.approvedProposal?.id;
    return current?.state==='pending'&&original&&!['running','dispatched'].includes(original.state)
      &&current.logicalRoot===original.logicalRoot&&approval?.typedPlan?.amendment?.affectedFeatureIds?.includes(id)
      &&approval.amendmentBaseline?.progress?.[current.metadata?.amendmentProgressBaselineOwner]?.runId===prior.runId
      &&(current.id===owner.id||dependsOnOwner(current));
  });
  return (repair.status === 'completed'||pendingReplacement) && source.state === 'pending'
    && ['superseded', 'failed', 'incomplete'].includes(prior.status)
    && approval?.typedPlan?.amendment?.affectedFeatureIds?.includes(proposal)
    && approval.amendmentBaseline?.progress?.[progressOwner]?.runId === prior.runId
    && (featureContractDigest(source) !== repair.sourceContractDigest
      ||pendingReplacement&&featureContractDigest(owner)!==repair.ownerContractDigest)
    && [[source.id, repair.sourceContractDigest], [owner.id, repair.ownerContractDigest],
      ...(repair.revalidation ?? []).map(item => [item.featureId, item.contractDigest])].every(([id, digest]) => {
      const original = prior.features.find(feature => feature.id === id);
      return original && featureContractDigest(original) === digest;
    });
};

const settledRepairCompletion = ({ state, prior, source, owner, repair }) => {
  if (repair.status !== 'completed' || !['superseded', 'failed', 'incomplete'].includes(prior.status)
    || featureContractDigest(source) !== repair.sourceContractDigest) return null;
  const approval = state.metadata.approvedPlan;
  const features = new Map(state.features.map(feature => [feature.id, feature]));
  const originals = new Map(prior.features.map(feature => [feature.id, feature]));
  const revalidation = repair.revalidation ?? [];
  const participants = [[source.id, repair.sourceContractDigest], [owner.id, repair.ownerContractDigest],
    ...revalidation.map(item => [item.featureId, item.contractDigest])];
  let replaced = false;
  for (const [id, digest] of participants) {
    const current = features.get(id), original = originals.get(id);
    if (!current || !original || current.logicalRoot !== original.logicalRoot
      || featureContractDigest(original) !== digest) return null;
    if (featureContractDigest(current) === digest) continue;
    const proposal = current.metadata?.deliveryOwnerProposal?.id ?? current.metadata?.approvedProposal?.id;
    const progressOwner = current.metadata?.amendmentProgressBaselineOwner;
    if (current.state !== 'pending' || current.submissionId
      || !approval.typedPlan?.amendment?.affectedFeatureIds?.includes(proposal)
      || approval.amendmentBaseline?.progress?.[progressOwner]?.runId !== prior.runId) return null;
    replaced = true;
  }
  if (!replaced) return null;

  const oldSource = originals.get(source.id);
  const completedSubmission = (id, featureId) => prior.submissions.find(item => item.submissionId === id
    && item.featureId === featureId && item.result.status === 'completed' && item.evidenceRefs?.length);
  if (oldSource.state !== 'completed' || oldSource.submissionId === repair.sourceSubmissionId
    || !revalidation.every(item => completedSubmission(item.verifiedSubmissionId, item.featureId))) return null;
  const completion = completedSubmission(oldSource.submissionId, source.id);
  return completion && !completion.supersededAt ? completion : null;
};

export const carryInterventions = async ({ state, prior, roots, evidenceStore, authorityStore = null,
  completionEvidenceAuthorityStore = authorityStore, amendmentAttemptCarryover = false }) => {
  const restoredFrontiers = new Map();
  const bridges = await dependencyRepairSourceBridges(prior,evidenceStore);
  if (bridges.length && !amendmentAttemptCarryover) {
    state.metadata.dependencyRepairSourceBridges = structuredClone(bridges);
    state.evidenceRefs = [...new Set([...state.evidenceRefs, ...bridges.map(bridge => bridge.evidenceRef)])];
  }
  // Recovery accounting belongs to the original goal, not an error label or Run ID.
  for(const d of prior.decisions.filter(d=>d.kind==='execution-action-recovery')){
    const proof=await evidenceStore.read(d.evidenceRef),body=JSON.parse(proof.bytes.toString('utf8'));
    assert(digestJson(body)===digestJson(d.recovery)&&proof.metadata.projectId===prior.projectId
      &&body.originProjectId===prior.projectId&&proof.metadata.runId===body.originRunId,
    'ACTION_RECOVERY_CARRYOVER_INVALID','Recovery accounting requires original evidence, never a caller label.');
    const existing=state.decisions.find(x=>x.id===d.id);
    assert(!existing||digestJson(existing)===digestJson(d),'ACTION_RECOVERY_CARRYOVER_CONFLICT','Recovery history cannot be reset or rewritten.');
    if(!existing)state.decisions.push(structuredClone(d));
    state.evidenceRefs=[...new Set([...state.evidenceRefs,d.evidenceRef])];
  }
  for (const feature of prior.features.filter(item => isIntervention(item))) {
    const binding = feature.metadata?.intervention;
    // H4 installs new diagnostic semantics. Old results remain audit history,
    // not executable assessments or a blocker on a current-policy observation.
    if(continuousPolicy(state)&&binding?.identityVersion!==3)continue;
    const parent = state.features.find(item => item.id === binding?.sourceFeatureId && roots.has(item.logicalRoot));
    if (!parent || binding.sourceDigest !== state.sourceDigest || state.features.some(item => item.id === feature.id)) continue;
    const originalParent = prior.features.find(item => item.id === parent.id);
    const result = feature.submissionId ? prior.submissions.find(item => item.submissionId === feature.submissionId) : null;
    const rejected = isDiagnosticFormatFailure(feature, result)
      ? await readDiagnosticResultRejection({ state: prior, feature, submission: result, evidenceStore, authorityStore }) : null;
    const changedContract = binding.contractDigest !== featureContractDigest(parent);
    const diagnosis = result?.result?.outputs?.diagnosis?.value;
    // A read-only unresolved diagnosis may remain audit evidence for a
    // replaced contract. It cannot become an intervention on the new task.
    const auditOnly = changedContract && continuousPolicy(state) && feature.state === 'completed'
      && result?.result?.status === 'completed' && result.changedFiles?.length === 0
      && result.evidenceRefs?.length && diagnosis?.conclusion === 'unresolved' && diagnosis.repairPaths?.length === 0
      && (diagnosis.resolutionActions ?? []).every(item => item.kind === 'blocked')
      && diagnosis.sourceSubmissionId === binding.sourceSubmissionId && diagnosis.contractDigest === binding.contractDigest
      && originalParent && featureContractDigest(originalParent) === binding.contractDigest;
    assert(feature.allowedPaths.length === 0 && (!changedContract || auditOnly)
      && state.metadata.interruptionLedger?.some(item => item.id === feature.id && item.sourceSubmissionId === binding.sourceSubmissionId),
    'INTERVENTION_CARRYOVER_INVALID', 'Diagnostic transfer requires its exact reservation and unchanged parent.');
    if (result) {
      assert(result.submissionDigest === digestJson(Object.fromEntries(Object.entries(result).filter(([key]) => key !== 'submissionDigest')))
        && result.inputSourceDigest === result.outputSourceDigest && result.outputSourceDigest === state.sourceDigest,
      'INTERVENTION_CARRYOVER_INVALID', 'Transferred diagnostic requires an unchanged read-only Submission.');
      for (const ref of result.evidenceRefs) {
        if (ref === rejected?.evidenceRef) continue;
        const { metadata } = await evidenceStore.read(ref);
        const originVerified = metadata.runId === prior.runId || await readCommittedAgentResult({
          state: prior, submission: result, evidenceRef: ref, evidenceStore, authorityStore: completionEvidenceAuthorityStore,
        });
        assert(originVerified && metadata.projectId === prior.projectId && metadata.featureId === feature.id
          && metadata.dispatchId === result.dispatchId && metadata.sourceDigest === result.inputSourceDigest,
        'INTERVENTION_CARRYOVER_EVIDENCE', 'Diagnostic transfer must verify the original evidence binding.');
      }
      state.evidenceRefs = [...new Set([...state.evidenceRefs, ...result.evidenceRefs])];
      if (auditOnly) continue;
      if(!state.submissions.some(s=>s.submissionId===result.submissionId))state.submissions.push(structuredClone(result));
    }
    assert(['pending', 'completed', 'blocked', 'failed-budget'].includes(feature.state),
      'INTERVENTION_CARRYOVER_ACTIVE', 'Active diagnostic transport cannot transfer.');
    state.features.push(structuredClone(feature));
    const correctionAssessment = result && prior.decisions.findLast(item => item.kind === 'execution-intervention-assessment'
      && item.decision === 'verified' && item.disposition === 'correction-required'
      && item.reviewSubmissionId === result.submissionId && item.featureId === parent.id
      && item.sourceSubmissionId === binding.sourceSubmissionId && item.contractDigest === binding.contractDigest
      && item.sourceDigest === state.sourceDigest && (rejected
        ? item.assessment?.rejectionEvidenceRef === rejected.evidenceRef
        : item.assessment?.issues.some(issue => ['DEPENDENCY_STOP_REVIEW_REQUIRED', 'MATERIAL_CONTRACT_CHANGE_REVIEW_REQUIRED',
          'DEPENDENCY_REPAIR_BASIS_REQUIRED', compatibilityReviewCode].includes(issue.code))));
    if (correctionAssessment) {
      const { bytes, metadata } = await evidenceStore.read(correctionAssessment.evidenceRef);
      const record = { ...correctionAssessment.assessment, reviewSubmissionId: result.submissionId,
        reviewSubmissionDigest: result.submissionDigest, sourceSubmissionId: binding.sourceSubmissionId,
        sourceDigest: state.sourceDigest, contractDigest: binding.contractDigest };
      assert(metadata.projectId === state.projectId && metadata.featureId === feature.id
        && metadata.sourceDigest === state.sourceDigest && digestJson(JSON.parse(bytes.toString('utf8'))) === digestJson(record),
      'INTERVENTION_CARRYOVER_EVIDENCE', 'Transferred validation feedback must match its original assessment evidence.');
      const existing = state.decisions.find(item => item.id === correctionAssessment.id);
      assert(!existing || digestJson(existing) === digestJson(correctionAssessment),
        'INTERVENTION_CARRYOVER_CONFLICT', 'Transferred diagnostic feedback cannot change across Runs.');
      if (!existing) state.decisions.push(structuredClone(correctionAssessment));
      state.evidenceRefs = [...new Set([...state.evidenceRefs, correctionAssessment.evidenceRef])];
    }
    const mixed=continuousPolicy(prior)&&prior.metadata.projectFilePolicy?.mode==='project-owned'&&hasMixedPrerequisiteDiagnosis(result?.result)
      &&prior.decisions.some(d=>d.kind==='execution-intervention-assessment'&&d.reviewSubmissionId===result.submissionId
        &&d.sourceSubmissionId===binding.sourceSubmissionId&&d.sourceDigest===state.sourceDigest
        &&(d.disposition==='blocked'&&!d.assessment.issues.length||d.disposition==='correction-required'
          &&d.assessment.issues.some(i=>i.code==='STRUCTURED_RESOLUTION_ACTIONS_REQUIRED')));
    const rejectedFrontier = rejected && originalParent.state === 'blocked' && originalParent.submissionId === binding.sourceSubmissionId;
    const blockedSubmission = prior.submissions.findLast(item => item.featureId === parent.id && !item.supersededAt);
    const clarifyInherited = inheritedRepairClarification(prior, feature, blockedSubmission, diagnosis);
    const reviewBeforeStop = dependencyStopFeedback(prior, feature, blockedSubmission, diagnosis).length > 0;
    const clarifyCompatibility = needsCompatibilityClarification(prior, feature, originalParent, diagnosis);
    if (originalParent.state==='blocked'&&(inspectDependencyRepair(prior,feature.id)||mixed||rejectedFrontier
      ||clarifyInherited||reviewBeforeStop||clarifyCompatibility||correctionAssessment?.assessment.issues.some(issue => issue.code === compatibilityReviewCode))) {
      const original = prior.submissions.findLast(item => item.featureId === parent.id && !item.supersededAt);
      assert(original?.submissionId === binding.sourceSubmissionId && ['blocked','failed'].includes(original.result.status)
        && (!rejectedFrontier || original.outputSourceDigest === state.sourceDigest) && original.evidenceRefs.length > 0,
      'INTERVENTION_CARRYOVER_EVIDENCE', 'A restored diagnostic requires its exact original blocker.');
      if (!restoredFrontiers.has(original.submissionId)) {
        const receipts = await Promise.all(original.evidenceRefs.map(evidenceRef =>
          readCommittedAgentResult({ state: prior, submission: original, evidenceRef, evidenceStore, authorityStore })));
        assert(receipts.some(Boolean), 'INTERVENTION_CARRYOVER_EVIDENCE', 'The original blocker must retain its committed result evidence.');
        restoredFrontiers.set(original.submissionId, { parent, original, citedAttempts:new Map() });
      }
      const {citedAttempts}=restoredFrontiers.get(original.submissionId);
      const citedIds=new Set(diagnosis?.contractReview?.alternatives.flatMap(item=>item.attemptSubmissionIds)??[]);
      for(const attempt of prior.submissions){
        if(attempt.featureId!==parent.id||attempt.submissionId===original.submissionId||!citedIds.has(attempt.submissionId)
          ||citedAttempts.has(attempt.submissionId))continue;
        const receipts=await Promise.all(attempt.evidenceRefs.map(evidenceRef=>
          readCommittedAgentResult({state:prior,submission:attempt,evidenceRef,evidenceStore,authorityStore})));
        assert(receipts.some(Boolean),'INTERVENTION_CARRYOVER_EVIDENCE','A cited diagnostic attempt requires its original committed result evidence.');
        citedAttempts.set(attempt.submissionId,attempt);
      }
      parent.state='blocked';parent.blocker=structuredClone(originalParent.blocker);
      parent.submissionId=originalParent.submissionId;
    }
    for (const [key, attempt] of Object.entries(prior.attempts).filter(([, item]) => item.logicalRoot === feature.logicalRoot)) {
      state.attempts[key] = structuredClone(attempt);
    }
  }
  for(const repair of prior.metadata?.dependencyRepairs??[]){
    const source=state.features.find(f=>f.id===repair.sourceFeatureId),owner=state.features.find(f=>f.id===repair.ownerFeatureId);
    if(!source||!owner||!roots.has(source.logicalRoot))continue;
    // Keep settled repairs as audit evidence when approved contracts replace
    // their owner or revalidation work, even if the consumer itself is unchanged.
    const replacesConsumer = amendmentAttemptCarryover && amendmentReplacesDependencyRepair({ state, prior, source, owner, repair });
    const settledConsumer = amendmentAttemptCarryover && !replacesConsumer
      ? settledRepairCompletion({ state, prior, source, owner, repair }) : null;
    if (settledConsumer) {
      const receipts = await Promise.all(settledConsumer.evidenceRefs.map(evidenceRef =>
        readCommittedAgentResult({ state: prior, submission: settledConsumer, evidenceRef, evidenceStore,
          authorityStore: completionEvidenceAuthorityStore })));
      assert(receipts.some(Boolean), 'DEPENDENCY_REPAIR_CARRYOVER_INVALID',
        'Settled repair requires the consumer’s original committed completion evidence.');
    }
    const auditOnly = replacesConsumer || Boolean(settledConsumer);
    assert(auditOnly || featureContractDigest(source)===repair.sourceContractDigest&&featureContractDigest(owner)===repair.ownerContractDigest,
      'DEPENDENCY_REPAIR_CARRYOVER_INVALID','Dependency repair cannot transfer to changed contracts.');
    const existing=state.metadata.dependencyRepairs?.find(r=>r.id===repair.id);
    assert(!existing||digestJson(existing)===digestJson(repair),'DEPENDENCY_REPAIR_CARRYOVER_INVALID','Repair history cannot be reset.');
    if(existing)continue;
    const submissionIds = new Set([repair.sourceSubmissionId, repair.reviewSubmissionId, repair.ownerSubmissionId,
      ...(repair.revalidation ?? []).flatMap(item => [item.submissionId, ...(item.verifiedSubmissionId ? [item.verifiedSubmissionId] : [])])]);
    const implementationHistory=authorityStore&&!auditOnly
      ?await readDependencyRepairCarryoverHistory(prior,repair,authorityStore,evidenceStore,{
        onBridges: recovered => {
          const known=state.metadata.dependencyRepairSourceBridges??[];
          state.metadata.dependencyRepairSourceBridges=structuredClone([...new Map([...known,...recovered]
            .map(bridge=>[bridge.evidenceRef,bridge])).values()]);
          state.evidenceRefs=[...new Set([...state.evidenceRefs,...recovered.map(bridge=>bridge.evidenceRef)])];
        },
      }):null;
    const implementationById=new Map(implementationHistory
      ? [...implementationHistory.chain,...implementationHistory.anchors].map(item=>[item.submissionId,item]) : []);
    for(const id of implementationById.keys())submissionIds.add(id);
    if (auditOnly && repair.status==='completed') submissionIds.add(repair.repairSubmissionId);
    if (settledConsumer) submissionIds.add(settledConsumer.submissionId);
    for(const id of submissionIds){
      const implementation=implementationById.get(id);
      let s=prior.submissions.find(s=>s.submissionId===id)??implementation;
      if (!s && auditOnly && id === repair.repairSubmissionId && completionEvidenceAuthorityStore) {
        const archived = await readArchivedRepairCompletion(prior, repair, completionEvidenceAuthorityStore);
        s = archived?.submission;
        assert(s?.featureId === repair.ownerFeatureId && s.result.status === 'completed' && s.evidenceRefs?.length,
          'DEPENDENCY_REPAIR_CARRYOVER_INVALID', 'Archived repair requires its exact owner completion.');
        const receipts = await Promise.all(s.evidenceRefs.map(evidenceRef => readCommittedAgentResult({
          state: archived.state, submission: s, evidenceRef, evidenceStore, authorityStore: completionEvidenceAuthorityStore,
        })));
        assert(receipts.some(Boolean), 'DEPENDENCY_REPAIR_CARRYOVER_INVALID',
          'Archived repair requires its original committed completion evidence.');
      }
      assert(s && s.submissionDigest===digestJson(Object.fromEntries(Object.entries(s).filter(([k])=>k!=='submissionDigest'))),
        'DEPENDENCY_REPAIR_CARRYOVER_INVALID','Repair requires its unchanged Submission lineage.');
      const existingSubmission=state.submissions.find(x=>x.submissionId===id);
      assert(!implementation||s.submissionDigest===implementation.submissionDigest
        &&(!existingSubmission||digestJson(existingSubmission)===digestJson(implementation)),
      'DEPENDENCY_REPAIR_CARRYOVER_INVALID','Carried repair implementation must match its original committed Submission.');
      for(const ref of s.evidenceRefs)await evidenceStore.read(ref);
      if(!auditOnly && !existingSubmission)state.submissions.push(structuredClone(s));
      state.evidenceRefs=[...new Set([...state.evidenceRefs,...s.evidenceRefs])];
    }
    await evidenceStore.read(repair.assessmentRef);
    if (auditOnly) {
      state.evidenceRefs = [...new Set([...state.evidenceRefs, repair.assessmentRef])];
      state.metadata.amendmentDependencyRepairHistory = [...(state.metadata.amendmentDependencyRepairHistory ?? []), {
        priorRunId: prior.runId, priorAuthorityDigest: prior.authorityDigest, repairId: repair.id, repairDigest: digestJson(repair),
      }];
      continue;
    }
    state.metadata.dependencyRepairs=[...(state.metadata.dependencyRepairs??[]),structuredClone(repair)];
    if(repair.status==='pending')for(const current of [source,owner]){
      const old=prior.features.find(f=>f.id===current.id);
      const draftDispatch = prior.dispatches.find(item => item.dispatchId === prior.metadata.interruptedWorkspaceDraft?.dispatchId);
      const abandoned = current.id === owner.id && (old.state === 'dispatched'
        || old.state === 'pending' && draftDispatch?.featureId === owner.id
          && prior.metadata.interruptedWorkspaceDraft.toSourceDigest === prior.sourceDigest)
        ? await readAbandonedRepairDraft({ state, prior, repair, owner, evidenceStore }) : null;
      assert(abandoned || !['running','dispatched'].includes(old.state),'DEPENDENCY_REPAIR_CARRYOVER_INVALID','Active repair cannot transfer.');
      for(const key of ['state','submissionId','blocker','reopenedAt','reopenReason'])if(old[key]!==undefined)current[key]=structuredClone(old[key]);
      if (abandoned) current.state = 'pending';
      const draft = abandoned ?? (current.id === owner.id && current.state === 'pending'
        ? await readHeldRepairDraft({ state, prior, repair, owner, evidenceStore }) : null);
      if (draft) {
        state.metadata.pendingDependencyRepairDrafts ??= {};
        state.metadata.pendingDependencyRepairDrafts[repair.id] = draft;
        state.evidenceRefs = [...new Set([...state.evidenceRefs, draft.evidenceRef,
          ...(draft.heldRegistrationEvidenceRef ? [draft.heldRegistrationEvidenceRef] : [])])];
      }
    }
    // Repair completion does not clear a different, still-recorded prerequisite.
    // Preserve that consumer frontier even when old-source diagnostics cannot transfer.
    if(repair.status==='completed'&&repair.unresolvedPrerequisites?.length){
      const old=prior.features.find(f=>f.id===source.id);
      const submission=prior.submissions.findLast(s=>s.featureId===source.id&&!s.supersededAt);
      if(old.state==='blocked'&&submission?.submissionId===repair.sourceSubmissionId)
        for(const key of ['state','submissionId','blocker','reopenedAt','reopenReason'])
          if(old[key]!==undefined)source[key]=structuredClone(old[key]);
    }
    for(const item of repair.revalidation??[]){
      const current=state.features.find(f=>f.id===item.featureId),old=prior.features.find(f=>f.id===item.featureId);
      assert(current&&old&&featureContractDigest(current)===item.contractDigest,'DEPENDENCY_REPAIR_CARRYOVER_INVALID','Revalidation requires its unchanged dependent contract.');
      if (item.verifiedSubmissionId) continue;
      if (['running', 'dispatched'].includes(old.state)) {
        // The sealed successor inherits the obligation and its history, never the retired transport state.
        const carryover = state.metadata.completionCarryover;
        assert(current.state === 'pending' && prior.status === 'superseded'
          && carryover?.priorRunId === prior.runId && carryover.priorAuthorityDigest === prior.authorityDigest
          && carryover.carryoverDigest === prior.metadata.completionCarryover?.plan?.carryoverDigest
          && prior.metadata.supersededByRunId === state.runId
          && !prior.dispatches.some(dispatch => dispatch.featureId === old.id && ['requested', 'assigned'].includes(dispatch.status))
          && !prior.leases.some(lease => lease.featureId === old.id && ['requested', 'active'].includes(lease.status)),
        'DEPENDENCY_REPAIR_CARRYOVER_INVALID', 'An interrupted revalidation requires its sealed successor and retired transport.');
        if (old.reopenReason !== undefined) current.reopenReason = old.reopenReason;
        continue;
      }
      for(const key of ['state','submissionId','blocker','reopenedAt','reopenReason'])if(old[key]!==undefined)current[key]=structuredClone(old[key]);
    }
  }
  // Dependency repair carry-over may append older consumer submissions.
  // Preserve the original blocker as the latest result of this frontier.
  for (const { parent, original, citedAttempts } of restoredFrontiers.values()) {
    if (parent.state !== 'blocked' || parent.submissionId !== original.submissionId) continue;
    for(const attempt of citedAttempts.values()){
      if(!state.submissions.some(item=>item.submissionId===attempt.submissionId))state.submissions.push(structuredClone(attempt));
      state.evidenceRefs=[...new Set([...state.evidenceRefs,...attempt.evidenceRefs])];
    }
    if (state.submissions.findLast(item => item.featureId === parent.id && !item.supersededAt)?.submissionId === original.submissionId) continue;
    const previous = state.submissions.findIndex(item => item.submissionId === original.submissionId);
    if (previous >= 0) state.submissions.splice(previous, 1);
    state.submissions.push(structuredClone(original));
    state.evidenceRefs = [...new Set([...state.evidenceRefs, ...original.evidenceRefs])];
  }
};

/** Neutral, read-only work reservation. A worker cannot mint execution authority. */
export const reserveIntervention = async (state, input, evidence, now, evidenceStore, authorityStore) => {
  const source = state.features.find(item => item.id === input.sourceFeatureId);
  assert(!state.metadata?.operatorStop?.requested, 'OPERATOR_EXECUTION_STOPPED', 'The user has stopped this execution.');
  const submission = state.submissions.findLast(item => item.featureId === source?.id && !item.supersededAt);
  assert(source?.state === 'blocked' && !isIntervention(source) && submission?.submissionId === input.sourceSubmissionId
    && submission.outputSourceDigest && submission.evidenceRefs?.length,
  'INTERVENTION_SOURCE_INVALID', 'Diagnostic requires the exact current committed blocker.');
  assert(!state.leases.some(item => ['requested', 'active'].includes(item.status))
    && !state.dispatches.some(item => ['requested', 'assigned'].includes(item.status))
    && !state.decisions.some(item => item.action === 'freeze-execution' && item.decision === 'approved'),
  'INTERVENTION_NOT_IDLE', 'Diagnostic reservation requires idle unfrozen execution.');
  const attempt = submissionAttempt(state, source, submission);
  assert(attempt && (continuousPolicy(state)||!attempt.exhausted) && !executionBudgetBlocked(state,source),
    'INTERVENTION_BUDGET_EXHAUSTED', 'Diagnostics cannot evade exhausted execution budgets.');
  const body = JSON.parse(evidence.bytes.toString('utf8'));
  assert(evidence.metadata.projectId === state.projectId && evidence.metadata.runId === state.runId
    && evidence.metadata.epoch === state.epoch && evidence.metadata.generation === state.generation
    && evidence.metadata.featureId === source.id && evidence.metadata.sourceDigest === state.sourceDigest
    && body.decisionDigest === digestJson(Object.fromEntries(Object.entries(body).filter(([key]) => key !== 'decisionDigest')))
    && body.policy === INTERRUPTION_POLICY && body.action === 'diagnose' && body.problem.submissionId === submission.submissionId
    && body.problem.sourceDigest === state.sourceDigest && body.problem.logicalRoot === source.logicalRoot,
  'INTERVENTION_EVIDENCE_INVALID', 'Reservation must bind a genuine current diagnostic decision.');
  assert(body.problem.contractDigest === featureContractDigest(source), 'INTERVENTION_CONTRACT_MISMATCH', 'Diagnostic must bind the unchanged original contract.');
  const ledger = state.metadata.interruptionLedger ?? [];
  const correctionOf = input.feature.metadata?.intervention?.correctionOf;
  const correction = correctionOf ? state.submissions.find(item => item.submissionId === correctionOf && !item.supersededAt) : null;
  const diagnostic = correction && state.features.find(item => item.id === correction.featureId);
  const assessment = state.decisions.find(item => item.id === body.problem.assessmentId);
  const rejectionEvidenceRef = assessment?.assessment?.rejectionEvidenceRef;
  const attestedRejection = rejectionEvidenceRef && await readDiagnosticResultRejection({
    state, feature: diagnostic, submission: correction, evidenceStore, authorityStore });
  const validCorrection = Boolean(correction && isIntervention(diagnostic)
    && (rejectionEvidenceRef ? attestedRejection?.evidenceRef === rejectionEvidenceRef
      : diagnostic.state === 'completed' && correction.result?.status === 'completed')
    && correction.inputSourceDigest === state.sourceDigest
    && correction.outputSourceDigest === state.sourceDigest && correction.changedFiles.length === 0
    && diagnostic.metadata.intervention.sourceSubmissionId === submission.submissionId
    && ledger.some(item => item.id === diagnostic.id)
    && assessment?.kind === 'execution-intervention-assessment' && assessment.decision === 'verified'
    && assessment.disposition === 'correction-required' && assessment.reviewSubmissionId === correctionOf
    && assessment.sourceSubmissionId === submission.submissionId && assessment.featureId === source.id
    && assessment.sourceDigest === state.sourceDigest && assessment.contractDigest === featureContractDigest(source)
    && body.problem.correctionOf === correctionOf
    && input.feature.metadata.intervention.assessmentId === assessment.id
    && !ledger.some(item => item.correctionOf === correctionOf));
  assert(!correctionOf || validCorrection, 'INTERVENTION_CORRECTION_INVALID', 'Clarification requires the exact unaccepted diagnosis and verified source-bound assessment.');
  const history=problemHistory(state,source);
  assert(!continuousPolicy(state) || body.problem.problemId===executionProblemId(source),'INTERVENTION_PROBLEM_MISMATCH','Problem identity must bind the current contract.');
  const maxCorrectionStreak = continuousPolicy(state)
    ? continuousPolicy(state).recovery.sameStrategyFailures
      + (assessment?.assessment?.issues?.length && assessment.assessment.issues.every(i => i.code === 'ANTIGRAVITY_SUBAGENT_RESULT_INVALID') ? 1 : 0)
    : 0;
  assert(body.budget.limit === interventionAllowance(source,state)
    && (continuousPolicy(state) ? !validCorrection||correctionStreak(state,source,assessment.assessment)<maxCorrectionStreak : history.length < interventionAllowance(source,state))
    && (validCorrection || !history.some(item => item.fingerprint === body.fingerprint)),
  'INTERVENTION_LIMIT_REACHED', 'Repeated unchanged evidence or exhausted recovery allowance cannot create more diagnostics.');
  const candidate = validateWorkGraph([...state.features, input.feature]).at(-1);
  const expectedId=candidate.metadata.intervention?.identityVersion>=2
    ? diagnosticIdentity({root:source.logicalRoot,submissionId:submission.submissionId,sourceDigest:state.sourceDigest,correctionOf})
    : `diagnostic/${digestJson({root:source.logicalRoot,submissionId:submission.submissionId,...(correctionOf?{correctionOf}:{})})}`;
  assert(isIntervention(candidate) && candidate.id === expectedId
    && candidate.allowedPaths.length === 0 && candidate.dependsOn.length === 0 && candidate.gatePlan.length === 0
    && candidate.attemptLimit === 1 && candidate.logicalRoot === `diagnostic:${source.logicalRoot}`
    && candidate.metadata.intervention?.sourceFeatureId === source.id
    && candidate.metadata.intervention.sourceSubmissionId === submission.submissionId
    && candidate.metadata.intervention.sourceDigest === state.sourceDigest
    && candidate.metadata.intervention.contractDigest === body.problem.contractDigest
    && candidate.metadata.intervention.decisionRef === input.evidenceRef,
  'INTERVENTION_FEATURE_INVALID', 'A diagnostic must be a single-attempt read-only task for the bound blocker.');
  state.features.push(candidate);
  state.metadata.interruptionLedger = [...ledger, { id: candidate.id, logicalRoot: source.logicalRoot,
    sourceDigest: state.sourceDigest, ...(continuousPolicy(state)?{problemId:executionProblemId(source),cycleGeneration:problemCycle(state,source)}:{}), fingerprint: body.fingerprint, action: 'diagnose',
    sourceSubmissionId: submission.submissionId, ...(correctionOf ? { correctionOf, assessmentId: assessment.id } : {}),
    evidenceRefs: [input.evidenceRef], reservedAt: now() }];
  return { featureId: candidate.id, scheduled: true };
};

export const assertInterventionReadOnly = (feature, input, dispatch) => {
  if (!isIntervention(feature)) return;
  assert(input.result.changedFiles.length === 0 && input.resultingSourceDigest === dispatch.sourceDigest,
    'INTERVENTION_SOURCE_WRITE_DENIED', 'Diagnostics must preserve the exact workspace source and cannot accept source writes.');
};
