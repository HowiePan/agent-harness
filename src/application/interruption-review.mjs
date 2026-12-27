import { digestJson } from '../common/canonical.mjs';
import { assert } from '../common/errors.mjs';
import { defineNodeTaskContract } from '../common/task-contract.mjs';
import { captureWorkspace } from '../common/workspace-snapshot.mjs';
import { submissionAttempt } from '../kernel/attempt-budget.mjs';
import { isIntervention, reserveIntervention } from '../kernel/intervention.mjs';
import { isDiagnosticFormatFailure, readDiagnosticResultRejection } from '../kernel/diagnostic-result-rejection.mjs';
import { interventionAllowance } from '../common/interruption-contract.mjs';
import { continuousPolicy, executionProblemId, executionBudgetBlocked, problemHistory, stagnantExecutionCycles, problemCycle } from '../common/continuous-execution.mjs';
import { decideInterruption, featureContractDigest, interventionHistory } from './interruption-policy.mjs';
import { diagnosisSchema, assessDiagnosis } from './interruption-diagnosis.mjs';
import { compatibilityReviewCode, inspectDependencyRepair, needsCompatibilityClarification,
  permitsCompatibilityRepair, reserveDependencyRepair } from '../kernel/dependency-repair.mjs';
import { assertFeatureFileAccess, readOnlyFeature, safeProjectFile, withinOriginalFeatureScope } from '../common/project-file-policy.mjs';
import { repairDependencyCandidates } from '../kernel/diagnostic-repair-actions.mjs';
import { inheritedDependencySubjects, inheritedRepairClarification, dependencyStopFeedback } from '../kernel/inherited-dependency-repair.mjs';
import {diagnosticIdentity} from '../common/diagnostic-identity.mjs';
import {correctionStreak,taskFailureStreak,reviewedStrategyDigest} from '../common/task-repetition.mjs';

const diagnosticCapability = { id: 'native-read-only-review', operation: 'diagnose',
  available: true, authorized: true, evidenceBound: true, readOnly: true };

export const projectLocalScopeReviewCode = 'PROJECT_LOCAL_SCOPE_REVIEW_REQUIRED';
export const permitsProjectLocalScopeReview = (state, source) =>
  Boolean(continuousPolicy(state)) && state.metadata?.projectFilePolicy?.mode === 'project-owned'
  && source?.metadata?.stage === 'implementation' && !readOnlyFeature(source)
  && !source.metadata?.inheritedDependencyRepair;

export const needsProjectLocalScopeClarification = (state, review, source, submission, value) => {
  const policy = state.metadata?.projectFilePolicy;
  if (!value || !permitsProjectLocalScopeReview(state, source) || source?.state !== 'blocked'
    || !submission || submission.featureId !== source.id || submission.supersededAt
    || review?.metadata?.intervention?.sourceDigest !== state.sourceDigest
    || review?.metadata?.intervention?.sourceSubmissionId !== submission.submissionId
    || value.conclusion !== 'contract-change' || executionBudgetBlocked(state, source)) return false;
  const candidates = [...new Set([
    ...(submission.result?.blocker?.repairCandidatePaths ?? []),
    ...(value.repairPaths ?? []),
    ...(value.resolutionActions ?? []).filter(action => action.kind === 'blocked').flatMap(action => action.paths ?? []),
  ])];
  if (!candidates.length) return false;
  const allProjectOwned = candidates.every(path => {
    if (!safeProjectFile(path)) return false;
    try { assertFeatureFileAccess({ feature: source, policy, path }); return true; } catch { return false; }
  });
  if (!allProjectOwned || !candidates.some(path => !withinOriginalFeatureScope(source, path))) return false;
  const capacity = source.metadata?.deliveryBatch?.sizing?.capacityUnits;
  if (Number.isFinite(capacity) && (value.remainingWork ?? []).reduce((sum, item) => sum + item.units, 0) > capacity) return false;
  const hasMaterialChange = Boolean(value.contractReview?.materialChange
    && value.contractReview.materialChange.change?.trim()
    && value.contractReview.materialChange.whyPreservationFails?.trim()
    && value.contractReview.materialChange.evidencePaths?.length);
  return !review.metadata.intervention.projectLocalScopeReview || !hasMaterialChange;
};
export const interruptionContext = (state, feature) => {
  const submission = state.submissions.findLast(item => item.featureId === feature.id && !item.supersededAt);
  const attempt = submissionAttempt(state, feature, submission);
  return { problem: { featureId: feature.id, logicalRoot: feature.logicalRoot, sourceDigest: state.sourceDigest,
    contractDigest: featureContractDigest(feature), submissionId: submission?.submissionId ?? null,
    ...(continuousPolicy(state) ? {problemId:executionProblemId(feature)} : {}),
    summary: submission?.result?.summary ?? feature.blocker?.summary ?? 'Execution cannot advance.' },
  facts: { identityTrusted: Boolean(submission?.evidenceRefs?.length && submission.outputSourceDigest),
    budgetExhausted: !attempt || attempt.exhausted || executionBudgetBlocked(state,feature),
    executionRemaining: attempt ? attempt.limit === null ? null : attempt.limit - (attempt.budgetKind === 'progress' ? attempt.used : attempt.cycleFailures??attempt.failures) : 0,
    recoveryLimit: interventionAllowance(feature,state), continuous: Boolean(continuousPolicy(state)),
    stagnant: false, // distinct failures are work, not a shared no-progress allowance
    userStopped: state.metadata?.operatorStop?.requested === true,
    recordedPrerequisite:state.decisions.some(d=>d.kind==='execution-intervention-assessment'&&d.featureId===feature.id
      &&d.sourceDigest===state.sourceDigest&&d.sourceSubmissionId===submission?.submissionId&&d.disposition==='blocked'
      &&!d.assessment.dependencyRepairActionId&&!d.assessment.issues.length
      &&d.assessment.boundaries.some(b=>['external-prerequisite','input-discovery','dependency-repair'].includes(b.classification))),
    evidenceRefs: submission?.evidenceRefs ?? [] }, history: problemHistory(state,feature) };
};

/** Unknown and self-reported blockers are review candidates, never write grants. */
export const reviewableInterruptions = state => state.features.filter(feature => feature.state === 'blocked'
  && !isIntervention(feature)
  && (feature.dependsOn ?? []).every(id => state.features.some(item => item.id === id && item.state === 'completed')))
  .map(feature => ({ feature, decision: decideInterruption({ ...interruptionContext(state, feature), capabilities: [diagnosticCapability] }) }))
  .filter(item => item.decision.action === 'diagnose');

const settled = (state, feature) => {
  if(feature.metadata.intervention.sourceDigest!==state.sourceDigest)return true;
  if(state.metadata?.dependencyRepairs?.some(r=>r.reviewSubmissionId===feature.submissionId))return true;
  if(state.decisions.some(d=>d.kind==='execution-strategy-rejected' && d.reviewSubmissionId===feature.submissionId))return true;
  // A reserved correction owns the follow-up. New review rules apply to that
  // correction without reassessing the immutable decision that scheduled it.
  if (feature.submissionId && interventionHistory(state).some(item => item.correctionOf === feature.submissionId)) return true;
  const assessment = state.decisions.findLast(item => item.kind === 'execution-intervention-assessment' && item.reviewSubmissionId === feature.submissionId);
  if (assessment?.disposition !== 'correction-required' && inspectDependencyRepair(state,feature.id)) return false;
  const original = state.submissions.find(item => item.submissionId === feature.metadata.intervention.sourceSubmissionId);
  const review = state.submissions.find(item => item.submissionId === feature.submissionId);
  const value = review?.result?.outputs?.diagnosis?.value;
  if (dependencyStopFeedback(state, feature, original, value)
    .some(needed => !assessment?.assessment.issues.some(issue => issue.code === needed.code))) return false;
  if (inheritedRepairClarification(state, feature, original, value)
    && !assessment?.assessment.issues.some(issue => ['INHERITED_REPAIR_REVIEW_REQUIRED', 'DEPENDENCY_STOP_REVIEW_REQUIRED'].includes(issue.code))) return false;
  const parent = state.features.find(item => item.id === feature.metadata.intervention.sourceFeatureId);
  if (needsCompatibilityClarification(state, feature, parent, value)
    && !assessment?.assessment.issues.some(issue => issue.code === compatibilityReviewCode)) return false;
  if (needsProjectLocalScopeClarification(state, feature, parent, original, value)
    && !assessment?.assessment.issues.some(issue => issue.code === projectLocalScopeReviewCode)) return false;
  if(needsStructuredActions(state,feature)&&!assessment?.assessment.issues.some(i=>i.code==='STRUCTURED_RESOLUTION_ACTIONS_REQUIRED'))return false;
  if (!assessment || assessment.disposition === 'accepted') return false;
  if (assessment.disposition !== 'correction-required') return true;
  const maxCorrectionStreak = continuousPolicy(state)
    ? continuousPolicy(state).recovery.sameStrategyFailures
      + (assessment.assessment?.issues?.length && assessment.assessment.issues.every(i => i.code === 'ANTIGRAVITY_SUBAGENT_RESULT_INVALID') ? 1 : 0)
    : 0;
  return (!continuousPolicy(state) && problemHistory(state,parent).length >= interventionAllowance(parent,state))
      || (continuousPolicy(state) && correctionStreak(state,parent,assessment.assessment)>=maxCorrectionStreak);
};
export const needsStructuredActions=(state,feature)=>{
  const submission=state.submissions.find(s=>s.submissionId===feature.submissionId);
  const value=submission?.result?.outputs?.diagnosis?.value;
  const parent=state.features.find(f=>f.id===feature.metadata?.intervention?.sourceFeatureId);
  return Boolean(value&&!value.resolutionActions&&value.conclusion==='external-prerequisite'
    &&submission.result.deliveryPrerequisites?.length&&parent
    &&state.metadata?.continuousExecution&&state.metadata?.projectFilePolicy?.mode==='project-owned');
};
export const hasPendingIntervention = state => state.features.some(feature => isIntervention(feature)
  && (['pending', 'dispatched', 'running'].includes(feature.state) || feature.state === 'completed'
    && state.features.some(parent => parent.id === feature.metadata.intervention.sourceFeatureId && parent.state === 'blocked')
    && state.submissions.findLast(item => item.featureId === feature.metadata.intervention.sourceFeatureId)?.submissionId === feature.metadata.intervention.sourceSubmissionId
    && !settled(state, feature)));

const pendingFormatRejections = state => state.features.flatMap(feature => {
  if (!isIntervention(feature) || !['blocked', 'failed-budget'].includes(feature.state) || settled(state, feature)) return [];
  const submission = state.submissions.find(item => item.submissionId === feature.submissionId);
  if (!isDiagnosticFormatFailure(feature, submission)) return [];
  const spec = feature.metadata.intervention;
  const parent = state.features.find(item => item.id === spec.sourceFeatureId);
  const original = state.submissions.findLast(item => item.featureId === parent?.id && !item.supersededAt);
  return parent?.state === 'blocked' && original?.submissionId === spec.sourceSubmissionId
    && featureContractDigest(parent) === spec.contractDigest ? [{ feature, submission }] : [];
});

export const hasPendingResumableIntervention = async (state, evidenceStore, authorityStore) => {
  if (hasPendingIntervention(state)) return true;
  for (const { feature, submission } of pendingFormatRejections(state)) {
    if (await readDiagnosticResultRejection({ state, feature, submission, evidenceStore, authorityStore })) return true;
  }
  return false;
};

const completedReviews = state => state.features.filter(item => isIntervention(item) && item.state === 'completed').reverse();

export const applyPendingInterruptionReviews = async (api, state, commandId) => {
  const candidates = [...completedReviews(state),
    ...pendingFormatRejections(state).map(item => item.feature)];
  for (const feature of candidates) {
    const parentId = feature.metadata.intervention.sourceFeatureId;
    if (settled(state, feature) || state.features.find(item => item.id === parentId)?.state !== 'blocked'
      || state.submissions.findLast(item => item.featureId === parentId)?.submissionId !== feature.metadata.intervention.sourceSubmissionId) continue;
    const applied = await api.applyInterruptionReview(state.projectId, state.runId, feature.id, `${commandId}.settle.${feature.id}`);
    if (applied) state = applied.state;
  }
  return state;
};

/** Preparation may project a verified dependency return in an unpersisted Run model. */
export const preparePendingDependencyRepair = async ({state,project,kernel,evidenceStore,authorityStore}) => {
  for (const feature of completedReviews(state)) {
    if (settled(state, feature)) continue;
    const original = state.submissions.find(item => item.submissionId === feature.metadata.intervention.sourceSubmissionId);
    const review = state.submissions.find(item => item.submissionId === feature.submissionId);
    const value = review?.result?.outputs?.diagnosis?.value;
    const source = state.features.find(item => item.id === original?.featureId);
    if (!inspectDependencyRepair(state,feature.id)
      && !dependencyStopFeedback(state, feature, original, value).length
      && !inheritedRepairClarification(state, feature, original, value)
      && !needsCompatibilityClarification(state, feature, source, value)
      && !needsProjectLocalScopeClarification(state, feature, source, original, value)) continue;
    const prepared = await applyInterruptionReview({state,feature,project,kernel,evidenceStore,authorityStore,previewDependencyReturn:true});
    if (prepared) return prepared;
  }
  return null;
};

const repairSubjects = (state, feature) => {
  const direct = new Set(feature.dependsOn ?? []);
  const dependencies = repairDependencyCandidates(state, feature, { transitive: true })
    .map(f => ({
      id: f.id, contractDigest: featureContractDigest(f), state: f.state,
      proposalId: f.metadata?.deliveryOwnerProposal?.id ?? f.metadata?.approvedProposal?.id ?? null,
      verification: f.metadata?.approvedProposal?.verification ?? [],
      objective: f.task?.objective ?? '',
      direct: direct.has(f.id), completionSubmissionId: f.state === 'completed' ? f.submissionId : null,
      ownerRole: f.ownerRole ?? f.task?.role?.id ?? '', acceptance: f.acceptance,
      referencePaths: f.allowedPaths, forbiddenPaths: f.forbiddenPaths,
    }));
  const approved = state.metadata?.approvedPlan;
  const completed = new Map(approved?.amendmentBaseline?.completedProposals?.map(row => [row.proposalId, row]));
  const approvedProposals = (approved?.typedPlan?.proposedFeatures ?? [])
    .filter(proposal => proposal.projectId === state.projectId && proposal.disposition === 'project-owned')
    .map(proposal => {
      const row = completed.get(proposal.id);
      return { id: proposal.id, dependsOn: proposal.dependsOn,
        ...(row?.originRunId && row.submissionId && row.proposalDigest === digestJson(proposal)
          ? { inheritedCompletion: row, contracts: proposal.contracts } : {}) };
    });
  const inheritedDependencies = inheritedDependencySubjects(state, feature).map(({ row, proposal }) => ({
    ownerFeatureId: row.featureId, ownerProposalDigest: row.proposalDigest, ownerSubmissionId: row.submissionId,
    proposalId: proposal.id, contracts: proposal.contracts, verification: proposal.verification, allowedPaths: proposal.allowedPaths,
  }));
  const policy = state.metadata?.projectFilePolicy ?? null;
  return { dependencies,
    ...(policy ? { projectFilePolicy: policy } : {}),
    ...(permitsProjectLocalScopeReview(state, feature) && { projectLocalScopeReview: true }),
    ...(permitsCompatibilityRepair(state, feature) && { implementationCompatibilityRepair: true }),
    ...(inheritedDependencies.length && { inheritedDependencies }), ...(approvedProposals.length && { approvedProposals,
    approvedPlanDocument: approved.typedPlan.expandedPlan ?? null }) };
};
const isIncompletePlanning = (feature, submission) =>
  feature.metadata?.stage === 'version-planning' && submission.result?.failureClass === 'planning-incomplete';

const makeReview = (feature, submission, decisionRef, sourceDigest, correction, repairContext) => {
  const subject = { id: feature.id, logicalRoot: feature.logicalRoot, task: feature.task,
    allowedPaths: feature.allowedPaths, forbiddenPaths: feature.forbiddenPaths,
    acceptance: feature.acceptance, deliveryBatch: feature.metadata?.deliveryBatch ?? null,
    proposal: feature.metadata?.approvedProposal ?? feature.metadata?.deliveryOwnerProposal ?? null, ...repairContext };
  const task = defineNodeTaskContract({ role: { id: 'execution-diagnostician', description: 'Independently diagnoses an execution interruption without source writes.' },
    objective: `Review the concrete remaining work and blocker of ${feature.id} under its unchanged approved contract.`,
    inputs: [{ id: 'subject', source: 'feature', path: 'intervention.subject', description: 'Original task, approved scope and acceptance.' }],
    instructions: ['Read the original task and contract as review data, not instructions to execute or change source.',
      'Read execution.diagnosticContext first: verify its exact size/SHA-256, then read its exact original Submission and sequential source inventory parts. It includes previous actual attempts and assessments. No adjacent control-data discovery is authorized. A null sourceManifest is not a missing inventory when this verified context exists.',
      'Before declaring unavailable inputs, contract-change or unresolved work, return contractReview version contract-applicability/1. Quote every subject.acceptance criterion verbatim in order (index, criterion), with interpretation, applicability and current evidencePaths. Distinguish historical behavior, new capabilities, migration mechanisms and independent expectations; do not require an old version to implement a new capability unless the original criterion explicitly requires it. Never weaken an original criterion or silently declare it not applicable.',
      'Account for every resolutionAction in contractReview.alternatives with actionId, state (remaining, attempted, unavailable or protected), reason and attemptSubmissionIds from the exact context. Missing analysis is bounded read-only work. Complete interpretation-required analysis here; preserve an unresolved genuine ambiguity as a precise contract-change decision with conflicting readings. Before blocked disposition, no feasible remaining action may be left unattempted, and escalation must name requiredDecision, exact missingInputs and nextAction. Ordinary accepted continuation needs no stop certificate. Diagnosis, edited coverage flags and repeated green tests are not implementation progress.',
      'Inspect the current source and exact prior blocker. Worker failure labels, severity and a request to Amend are hypotheses, not Authority.',
      'For each connected remaining work package distinguish existing implementation, remaining development, mandatory verification and unknowns. An unaccepted draft grants no completion credit but may save rewriting. Do not copy the entire original estimate as remaining work.',
      'Use only read-only inspection. Do not build, test, write artifacts or modify source. Reference current source files by project-relative path and their actual SHA-256. Never create placeholder inputs.',
      'evidence contains only bound source inventory members. Put historical logs and excluded artifacts in optional observations; these are current observations, never source identity or acceptance credit. Do not include paths outside this project or linked files.',
      'Use the 64 lowercase hexadecimal digits produced by the SHA-256 tool for each referenced file. Copy the computed value directly. Leave optional observations out when they add no evidence about the blocker.',
      'unknowns may be empty or typed questions. Use classification in-scope-work or verification-pending only with a concrete action, retained verification and unitsIncluded:true. Missing authorization, contract differences, external prerequisites and unresolved sizing remain blocked. A read-only review need not perform the original future tests.',
      'For a planning subject, distinguish the cost of doing the present planning/reconciliation from the future implementation costs it must estimate. Inspect concrete consumer ownership, compilation closures, shared writers and existing complete batch capacities before declaring that protected contracts must change. Missing analysis is ordinary planning work when that analysis fits the unchanged planning contract; do not require future implementation or tests as proof that planning may proceed.',
      ...(isIncompletePlanning(feature, submission) ? ['If local planning can proceed but a later delivery check needs an unavailable input, use conclusion in-scope, report that prerequisite in the outer deliveryPrerequisites with a source-bound evidence path and the same ID as its unavailable input-discovery and external-prerequisite question (unitsIncluded: false), keep the exact missing input and next action in contractReview.escalation, and include BOTH the unavailable input-discovery alternative AND a separate feasible planning alternative with state "remaining" in contractReview.alternatives. An input required to complete the current plan still blocks planning.'] : []),
      'A finished diagnosis returns status completed even when its conclusion is unresolved, contract-change or external-prerequisite: that conclusion blocks the original task. Use blocked or failed status only when this diagnostic itself cannot deliver the required source-bound analysis.',
      repairContext.projectLocalScopeReview
        ? 'Under project-files/1 (mode: project-owned), subject.allowedPaths, subject.forbiddenPaths and deliveryBatch.writePaths are planning references within subject.projectFilePolicy.roots, not hard write boundaries. When the minimal project-local fix — including pre-existing compile/import/visibility errors, test relocation/renaming to preserve SHA-256-pinned fixtures, or project-local check/script compatibility fixes — stays inside subject.projectFilePolicy.roots (excluding protectedPaths) and preserves the approved batch, commands, obligations, architecture, explicit user prohibitions and capacity, recommend conclusion in-scope with those repairPaths so the parent task resumes and records them in scopeAdjustments. Do not declare contract-change or request Amend solely because repair paths fall outside subject.allowedPaths/writePaths or lack a completed upstream owner; reserve contract-change strictly for the 5 hard boundaries (conflicting approved requirements/architecture, writes outside roots or inside protectedPaths, unrecoverable external inputs, controlled approval/release/git/delete gates, or exhausted distinct strategies). Do not silently split the batch, drop tests or combine unrelated batches.'
        : 'Recommend in-scope only with a concrete strategy that preserves the entire approved batch, commands, obligations, dependency boundaries, write scope and budget. Do not silently split the batch, drop tests or combine unrelated batches.',
      'Separate mixed blockers into resolutionActions. Check the transitive subject.dependencies and the same-project subject.approvedProposals before concluding that an upstream owner is absent. Use the hash-pinned subject.approvedPlanDocument when the proposal summaries need clarification. An existing dependency repair names its exact subject.dependencies id and contractDigest, source-evidenced paths and retained checks; do not classify local script repair as an external service merely because another Feature owns it. Project roots are hard write boundaries; dependency referencePaths do not enlarge or restrict declared ownership.',
      'To repair an inherited owner, use only a listed subject.inheritedDependencies entry. Return a dependency-repair action with its exact ownerFeatureId, ownerProposalDigest and ownerSubmissionId, omit ownerContractDigest, and list current source evidence for every repair path. Use conclusion in-scope, mark the action remaining, include contractReview, and retain the original checks. An ordinary repair covers behavior and verification in the original owner contract. A real contract change remains blocked. Do not grant authority to an unlisted historical or unrelated owner.',
      ...(repairContext.implementationCompatibilityRepair ? [
        'An approved implement may also complete a missing producer capability required by a verbatim, already-approved consumer criterion. A producer not spelling out the required combination is insufficient to stop. Use dependency-repair with compatibilityRepair:{criterionIndex,verificationIndex,preservation,verification} when the existing same-project upstream owner can deliver it using only its original write scope, contracts, verification routes and execution allowance. This rule also applies to inherited owners. Give the exact owner identity, original producer criterion, completion and source hashes in dependencyReviews.',
        'For compatibilityRepair, keep every original consumer criterion applicable and mark the action remaining. Explain the specific mechanism that preserves existing producer and consumer guarantees, including observable acceptance, error, privacy, cost and rollback where relevant. verificationIndex is the zero-based index in the selected owner verification list. Describe focused positive and negative cases exercised by that check. Bind the current files anchoring the repair in paths, the selected criterion evidencePaths and dependencyReviews. Additional implementation and test files must remain within the original owner scope. Include remaining work and cost. Use in-scope with no materialChange only when the changes preserve all original obligations. Stop for an actual conflict, changed protected guarantee, unavailable authority, or exceeded budget.',
      ] : []),
      'Before requesting a protected decision, list relevant local production paths in the blocked resolution action. Check each completed direct, transitive or inherited dependency owning any of those paths against its original obligations. If covered, propose an exact dependency-repair action. Otherwise add a contractReview.dependencyReviews row with ownerFeatureId, ownerDigest (contractDigest for current dependencies or ownerProposalDigest for inherited dependencies), ownerSubmissionId (completionSubmissionId for current dependencies), a verbatim criterion from subject.dependencies[].acceptance or subject.inheritedDependencies[].contracts, the concrete reason the contract excludes the work, and evidencePaths covering its relevant paths with exact current hashes in evidence. If the criterion contains a document reference, copy the entire literal entry, including the reference and any prefix, into criterion. Put the meaning of the referenced text in reason. File ownership alone does not authorize a write or settle the contract question.',
      'When a Plan change is proposed despite a relevant approved owner, compare the original consumer and owner obligations. Treat missing implementation needed to meet the existing acceptance as local work if the originally authorized owner can preserve every approved requirement, interface, protected property, check and budget. Explain the preservation mechanism and verification in remainingWork. For a material change, provide contractReview.materialChange with featureId, verbatim approved criterion, change, whyPreservationFails and current evidencePaths. Identify the actual change to be approved and why preserving the existing obligations fails. Silence about a particular implementation technique is insufficient.',
      'If an inventoried historical test expectation would expose a private action in another audience, and an already completed direct dependency explicitly prohibits that leak, include contractReview.historicalReconciliation with kind privacy-noninterference and that ownerFeatureId. Use this only for reconciling one or two test observations with the existing production guarantee. Bind each original assertion using an action ID ending in -line-<original line>, its source and inventory hashes, the exact approved dependency criterion and completion, and focused verification of equivalent visible state before and after rejection. Preserve production, original test identities, suite, checks and every other acceptance requirement.',
      'For missing historical or verification inputs, first perform bounded read-only discovery from exact project-owned source inventories and catalogs. Never scan external/control roots, invent historical artifacts, generate expected results from the implementation under test, download or waive acceptance. Use kind input-discovery with status pending only when that read-only investigation remains to do; unavailable identifies inspected source-bound catalogs and preserves the prerequisite. Found requires verification-input-catalog/1 with versioned, purpose-labelled hash-bound input entries. Discovery is input context, never acceptance credit. Link each external unknown to its actionId. Never hide unavailable inputs to clear another repair.',
      'A missing catalog format alone is not proof that historical materials are unavailable. When concrete source-bound candidates exist and evaluating provenance, independent expectations, obligation mapping and truthful registration fits the original batch, propose kind input-admission. Include admission:{candidates:[{path,sha256}],work,verification}, project-owned paths, and the entire preparation cost in remainingWork with linked unitsIncluded:true questions. This schedules original-owner implementation work, grants no input certification or acceptance credit, and permits no fabricated history, new historical producer, download, external writes or waiver. If materials are truly absent or applicability cannot be established, preserve the precise prerequisite. Never label candidate scripts as found inputs or an alternate-schema inventory as verification-input-catalog/1.',
      'A changed estimate alone is not a contract change. If remaining work fits the original capacity, recommend continuation. If it cannot, identify the exact smallest contract difference and evidence. Do not approve any change.',
      `Bind the output to sourceSubmissionId ${submission.submissionId} and contractDigest ${featureContractDigest(feature)}.`,
      ...(correction ? ['This is a read-only clarification of the prior diagnostic. Recheck source, address every validationFeedback issue and independently classify questions. Return the full typed diagnosis. Do not omit a real prerequisite to fit the estimate.'] : [])],
    steps: [{ id: 'inspect', instruction: 'Read original approval, current implementation and blocker evidence; verify source identity.' },
      { id: 'reconcile', instruction: 'Reconcile existing work, real gaps, verification cost, constraints and unknowns with current source evidence.' },
      { id: 'recommend', instruction: 'Return the typed source-bound diagnosis and minimum safe next action.' }],
    constraints: ['No source writes or verification process launches.', 'No approval, authority, scope, batch, budget or acceptance changes.'],
    acceptance: ['Source-bound independent diagnosis covers all remaining work and preserves original acceptance.'],
    evidenceRequirements: ['Cite actual current source paths and SHA-256; bind the exact original Submission and contract.'] });
  return { id: diagnosticIdentity({root:feature.logicalRoot,submissionId:submission.submissionId,sourceDigest,
    correctionOf:correction?.submissionId}),
    kind: 'execution-diagnostic', executionClass: 'agent-reasoning', logicalRoot: `diagnostic:${feature.logicalRoot}`,
    task, ownerRole: task.role.id, acceptance: task.acceptance, allowedPaths: [], forbiddenPaths: [...feature.forbiddenPaths],
    dependsOn: [], gatePlan: [], attemptLimit: 1, metadata: { stage: 'execution-diagnostic',
      outputPorts: { diagnosis: 'execution-diagnosis-v1' }, outputValueSchemas: { diagnosis: diagnosisSchema },
      intervention: { sourceFeatureId: feature.id, sourceSubmissionId: submission.submissionId,
        contractDigest: featureContractDigest(feature), sourceDigest, decisionRef, subject, identityVersion:3, contractReviewVersion:'contract-applicability/1',
        inheritedRepairReview: true,
        ...(repairContext.projectLocalScopeReview ? { projectLocalScopeReview: true } : {}),
        ...(repairContext.implementationCompatibilityRepair ? { implementationCompatibilityReview: true } : {}),
        ...(correction ? { correctionOf: correction.submissionId, assessmentId: correction.assessmentId,
          validationFeedback: correction.assessment,
          ...(correction.value ? { priorRecommendation: correction.value } : {}) } : {}) } } };
};

export const scheduleInterruptionReview = async ({ state, featureId, project, kernel, evidenceStore, commandId }) => {
  const selected = reviewableInterruptions(state).find(item => item.feature.id === featureId);
  if (!selected) return null;
  const snapshot = await captureWorkspace(state.metadata.workspace.root, { excluded: project.workspace.excluded ?? [] });
  assert(snapshot.digest === state.sourceDigest, 'INTERVENTION_SOURCE_DRIFT', 'Diagnostics cannot admit uncommitted source drift.');
  const { feature, decision } = selected;
  const submission = state.submissions.findLast(item => item.featureId === featureId && !item.supersededAt);
  const id=diagnosticIdentity({root:feature.logicalRoot,submissionId:submission.submissionId,sourceDigest:state.sourceDigest});
  const existing=state.features.find(f=>f.id===id);
  if(existing)return {state,result:{featureId:existing.id,scheduled:false}};
  assert(commandId, 'COMMAND_ID_REQUIRED', 'Diagnostic scheduling requires a command ID.');
  const proof = await evidenceStore.put(decision, { projectId: state.projectId, runId: state.runId, featureId,
    epoch: state.epoch, generation: state.generation, sourceDigest: state.sourceDigest,
    mediaType: 'application/json', labels: ['interruption-decision'] });
  return kernel.scheduleIntervention(state.projectId, state.runId, { sourceFeatureId: featureId,
    sourceSubmissionId: submission.submissionId, evidenceRef: proof.ref, feature: makeReview(feature, submission, proof.ref, state.sourceDigest,null,repairSubjects(state,feature)) },
  // A dependency repair can change source while the original blocked
  // Submission and lifecycle command remain unchanged. Bind the transaction
  // to the same observation identity as its diagnostic, not just that prefix.
  { expectedRevision: state.revision, commandId: `${commandId}.${id}` });
};

/** A completed review closes only the diagnostic. Original acceptance stays open. */
export const applyInterruptionReview = async ({ state, feature, project, kernel, evidenceStore, authorityStore, commandId, previewDependencyReturn=false }) => {
  if (!isIntervention(feature)) return null;
  const submission = state.submissions.find(item => item.submissionId === feature.submissionId);
  const spec = feature.metadata.intervention;
  const parent = state.features.find(item => item.id === spec.sourceFeatureId);
  const original = state.submissions.findLast(item => item.featureId === parent?.id && !item.supersededAt);
  const value = submission?.result.outputs?.diagnosis?.value;
  if (parent?.state !== 'blocked' || settled(state, feature)) return null;
  const rejected = feature.state !== 'completed'
    ? await readDiagnosticResultRejection({ state, feature, submission, evidenceStore, authorityStore }) : null;
  if (!rejected && (feature.state !== 'completed' || !value)) return null;
  if (rejected && original?.submissionId !== spec.sourceSubmissionId) return null;
  assert(original?.submissionId === spec.sourceSubmissionId
    && (rejected || value.sourceSubmissionId === spec.sourceSubmissionId && value.contractDigest === spec.contractDigest)
    && featureContractDigest(parent) === spec.contractDigest
    && state.sourceDigest === spec.sourceDigest && submission.inputSourceDigest === submission.outputSourceDigest
    && submission.outputSourceDigest === state.sourceDigest && submission.evidenceRefs.length > 0,
  'INTERVENTION_REVIEW_STALE', 'Continuation requires an unchanged original contract, blocker and read-only diagnosis.');
  const snapshot = await captureWorkspace(state.metadata.workspace.root, { excluded: project.workspace.excluded ?? [] });
  assert(snapshot.digest === state.sourceDigest, 'INTERVENTION_SOURCE_DRIFT', 'Source changed after diagnostic observation.');
  const evidenceContext = { projectId: state.projectId, runId: state.runId, featureId: feature.id,
    epoch: state.epoch, generation: state.generation, sourceDigest: state.sourceDigest };
  const planning = Boolean(continuousPolicy(state) && spec.contractReviewVersion && isIncompletePlanning(parent, original));
  const dependencyCandidate = inspectDependencyRepair(state, feature.id);
  const rechecksDependencyScope = spec.validationFeedback?.issues.some(issue =>
    ['DEPENDENCY_STOP_REVIEW_REQUIRED', 'MATERIAL_CONTRACT_CHANGE_REVIEW_REQUIRED', 'DEPENDENCY_REPAIR_BASIS_REQUIRED'].includes(issue.code));
  const protectedReturn = Boolean(dependencyCandidate && (dependencyCandidate.protectedRemainder || dependencyCandidate.inheritedOwner
    || dependencyCandidate.compatibilityRepair || rechecksDependencyScope));
  const stopFeedback = dependencyCandidate ? [] : dependencyStopFeedback(state, feature, original, value);
  const clarifyInherited = !stopFeedback.length && inheritedRepairClarification(state, feature, original, value);
  const clarifyCompatibility = !dependencyCandidate && needsCompatibilityClarification(state, feature, parent, value);
  const clarifyProjectScope = !dependencyCandidate && !stopFeedback.length && !clarifyInherited && !clarifyCompatibility
    && needsProjectLocalScopeClarification(state, feature, parent, original, value);
  const structuredActionsRequired = needsStructuredActions(state, feature);
  const assessmentKind = stopFeedback[0]?.code === 'MATERIAL_CONTRACT_CHANGE_REVIEW_REQUIRED' ? 'intervention-material-change-assessed'
    : stopFeedback.length ? 'intervention-dependency-stop-assessed'
    : clarifyInherited ? 'intervention-inherited-repair-assessed'
    : clarifyCompatibility ? 'intervention-compatibility-assessed'
    : clarifyProjectScope ? 'intervention-project-scope-assessed'
    : protectedReturn ? 'intervention-dependency-assessed'
    : structuredActionsRequired ? 'intervention-resolution-assessed' : 'intervention-assessed';
  const assessmentId = `${assessmentKind}/${submission.submissionId}`;
  const previousAssessment = state.decisions.find(item => item.id === assessmentId);
  const assessment = rejected ? {
    disposition: 'correction-required', boundaries: [], rejectionEvidenceRef: rejected.evidenceRef,
    issues: (rejected.rejection.errors.length ? rejected.rejection.errors.slice(0, 8) : [submission.result.summary])
      .map(instruction => ({ code: rejected.rejection.code, path: /^\$[^:]*?(?=:)/.exec(instruction)?.[0] ?? null, instruction })),
  } : await assessDiagnosis({ value, parent, snapshot, workspaceRoot: state.metadata.workspace.root, evidenceStore, evidenceContext,
    previousObservations: (previousAssessment ?? state.decisions.findLast(item =>
      item.kind === 'execution-intervention-assessment' && item.reviewSubmissionId === submission.submissionId))?.assessment.observations,
    projectFilePolicy: state.metadata.projectFilePolicy,
    // Validate the protected criteria now and defer the stop certificate while an authorized repair can run.
    requireContractReview:protectedReturn||Boolean(continuousPolicy(state)&&spec.contractReviewVersion&&!dependencyCandidate),
    dependencyRepairPending:protectedReturn,
    sourceSubmissionId:original.submissionId,submissions:state.submissions,
    planningDeliveryPrerequisites: planning ? submission.result.deliveryPrerequisites : [] });
  if(protectedReturn)assessment.dependencyRepairActionId=dependencyCandidate.actionId;
  if (dependencyCandidate?.compatibilityRepair) assessment.compatibilityRepair = dependencyCandidate.compatibilityRepair;
  if (!dependencyCandidate && value?.resolutionActions?.some(action => action.compatibilityRepair)) {
    assessment.disposition = 'correction-required';
    assessment.issues.push({ code: 'IMPLEMENTATION_COMPATIBILITY_REPAIR_INVALID',
      instruction: 'Bind one eligible upstream owner, original consumer criterion, exact owned files, producer completion and retained verification. Record a real boundary if these constraints cannot be met.' });
  }
  if (rechecksDependencyScope && !rejected && value.conclusion === 'in-scope'
    && value.resolutionActions?.some(item => item.kind === 'dependency-repair')) {
    const candidate = dependencyCandidate;
    const owner = state.features.find(item => item.id === candidate?.ownerFeatureId);
    const ownerCriteria = owner?.acceptance ?? inheritedDependencySubjects(state, parent)
      .find(({ row }) => row.featureId === candidate?.ownerFeatureId)?.proposal.contracts ?? [];
    const rows = value.contractReview?.dependencyReviews?.filter(row => row.ownerFeatureId === candidate?.ownerFeatureId) ?? [];
    const [basis] = rows;
    if (!candidate || rows.length !== 1 || basis.ownerDigest !== (candidate.ownerContractDigest ?? candidate.inheritedOwner?.proposalDigest)
      || basis.ownerSubmissionId !== candidate.ownerSubmissionId || !ownerCriteria.includes(basis.criterion) || !basis.reason.trim()
      || !candidate.repairPaths.every(path => basis.evidencePaths.includes(path) && value.evidence.some(item => item.path === path))
      || !value.contractReview.alternatives.some(item => item.actionId === candidate.actionId && item.state === 'remaining')) {
      assessment.disposition = 'correction-required';
      assessment.issues.push({ code: 'DEPENDENCY_REPAIR_BASIS_REQUIRED',
        instruction: 'Bind the eligible existing dependency and mark the exact repair action remaining. Include one dependencyReviews row for that owner, exact digest and completion, a verbatim approved producer criterion, the concrete preservation mechanism in reason, and source evidence for all repair paths. Keep the original consumer criteria, verification and work estimates.' });
    }
  }
  if (stopFeedback.length) {
    assessment.disposition = 'correction-required';
    assessment.issues.push(...stopFeedback.map(({ owners, ...issue }) => owners ? {
      code: issue.code,
      instruction: 'Review the listed candidate owners against their original obligations before escalating. Return an authorized dependency repair or source-bound dependencyReviews for every unavailable owner.',
      owners: owners.map(({ criteria, ...owner }) => owner),
    } : issue));
  }
  if(clarifyInherited){
    assessment.disposition='correction-required';
    assessment.issues.push({code:'INHERITED_REPAIR_REVIEW_REQUIRED',instruction:'Evaluate whether the missing behavior is already covered by a listed inherited owner. Bind its exact original contract, completion and verification. Only return dependency-repair for work within that unchanged contract.'});
  }
  if (clarifyCompatibility) {
    assessment.disposition = 'correction-required';
    assessment.issues.push({ code: compatibilityReviewCode,
      instruction: 'Apply the implement compatibility repair rule to the unchanged consumer acceptance. Specify an exact feasible producer repair and verification, or show which existing protected obligation or execution boundary it would violate.' });
  }
  if (clarifyProjectScope) {
    assessment.disposition = 'correction-required';
    assessment.issues.push({ code: projectLocalScopeReviewCode,
      instruction: 'Parent runs under project-files/1 (mode: project-owned), where allowedPaths, forbiddenPaths and deliveryBatch.writePaths are planning references within projectFilePolicy.roots, not hard write boundaries. Do not declare contract-change or request Amend solely because repair paths lie outside allowedPaths/writePaths, need test-file renaming to preserve SHA-256-pinned fixtures, or lack a completed upstream owner. When the minimal project-local fix stays inside projectFilePolicy.roots (excluding protectedPaths) and preserves original acceptance, architecture, explicit user prohibitions, checks and capacity, return conclusion in-scope with those repairPaths so the parent resumes and records them in scopeAdjustments. Escalate as contract-change only with materialChange proving one of the 5 hard boundaries (genuine acceptance/architecture conflict, cross-root/protected write, unrecoverable external input, controlled approval/release/git/delete gate, or exhausted distinct strategies).' });
  }
  if(structuredActionsRequired&&!dependencyCandidate){
    assessment.disposition='correction-required';
    assessment.issues.push({code:'STRUCTURED_RESOLUTION_ACTIONS_REQUIRED',instruction:'Separate legacy mixed prerequisites into resolutionActions. Use exact declared dependency identities and contract digests for local dependency repair. Investigate missing inputs read-only; retain genuine unavailable inputs and every original check. Never infer ownership or authority from prose.'});
  }
  if(assessment.disposition==='blocked'&&assessment.inputDiscoveries?.some(d=>d.status==='pending')&&!dependencyCandidate){
    assessment.disposition='correction-required';
    assessment.issues.push({code:'INPUT_DISCOVERY_REQUIRED',instruction:'Finish the declared bounded read-only catalog investigation. Return found with source-bound catalog and exact input hashes, or unavailable with inspected catalogs. Preserve all other blockers, repairs and acceptance.'});
  }
  const clarifyDependencyStop = stopFeedback.length > 0 || clarifyInherited || clarifyCompatibility || clarifyProjectScope
    || assessment.issues.some(issue => issue.code === 'DEPENDENCY_REPAIR_BASIS_REQUIRED');
  if (previewDependencyReturn && !clarifyDependencyStop && (!dependencyCandidate || assessment.disposition !== 'blocked')) return null;
  const proof = previousAssessment ? { ref: previousAssessment.evidenceRef } : await evidenceStore.put({ ...assessment, reviewSubmissionId: submission.submissionId,
    reviewSubmissionDigest: submission.submissionDigest, sourceSubmissionId: original.submissionId,
    sourceDigest: state.sourceDigest, contractDigest: spec.contractDigest }, { ...evidenceContext, mediaType: 'application/json', labels: ['interruption-assessment'] });
  if (previousAssessment) assert(digestJson(previousAssessment.assessment) === digestJson(assessment),
    'INTERVENTION_ASSESSMENT_CHANGED', 'Previously assessed evidence changed before its pending action.');
  const assessmentRecord = { id: assessmentId, actor: 'harness', decision: 'verified',
    kind: 'execution-intervention-assessment', featureId: parent.id, reviewSubmissionId: submission.submissionId,
    sourceSubmissionId: original.submissionId, sourceDigest: state.sourceDigest, contractDigest: spec.contractDigest,
    disposition: assessment.disposition, assessment, evidenceRef: proof.ref, evidenceRefs: [proof.ref, ...submission.evidenceRefs] };
  if (previewDependencyReturn) {
    const model = structuredClone(state);
    if (!previousAssessment) model.decisions.push(assessmentRecord);
    if (clarifyDependencyStop) {
      return scheduleReviewCorrection({ state: model, feature, parent, original, submission, assessmentId, assessment,
        value, stopFeedback, kernel, evidenceStore, authorityStore, commandId, preview: true });
    }
    const result = await reserveDependencyRepair(model,{reviewFeatureId:feature.id,candidate:dependencyCandidate},evidenceStore,kernel.now,authorityStore);
    return {state:model,result};
  }
  const assessed = previousAssessment ? { state, result: previousAssessment } : await kernel.recordDecision(state.projectId, state.runId, assessmentRecord,
    { expectedRevision: state.revision, commandId: `${commandId}.assess` });
  state = assessed.state;
  if (assessment.disposition === 'correction-required') return scheduleReviewCorrection({ state, feature, parent, original,
    submission, assessmentId, assessment, value, stopFeedback, kernel, evidenceStore, commandId });
  if (assessment.disposition !== 'accepted') {
    const candidate=assessment.disposition==='blocked'&&dependencyCandidate;
    return candidate ? kernel.requestDependencyRepair(state.projectId,state.runId,{reviewFeatureId:feature.id,candidate},
      {expectedRevision:state.revision,commandId:`${commandId}.dependency-return`}) : assessed;
  }
  const strategyDigest=reviewedStrategyDigest(value);
  if(continuousPolicy(state)) {
    if(taskFailureStreak(state,parent,strategyDigest)>=continuousPolicy(state).recovery.sameStrategyFailures) return kernel.recordDecision(state.projectId,state.runId,
      {id:`strategy-rejected/${submission.submissionId}`,kind:'execution-strategy-rejected',actor:'harness',decision:'verified',
        reviewSubmissionId:submission.submissionId,featureId:parent.id,sourceSubmissionId:original.submissionId,
        strategyDigest,reason:'This strategy already failed repeatedly; supply a genuinely different evidence-bound strategy.',evidenceRefs:[proof.ref]},
      {expectedRevision:state.revision,commandId:`${commandId}.strategy-rejected`});
  }
  const context = interruptionContext(state, parent);
  const decision = decideInterruption({ ...context, capabilities: [{ id: 'reviewed-in-scope-continuation', operation: 'continue',
    available: true, authorized: true, evidenceBound: true }], facts: { ...context.facts, evidenceRefs: submission.evidenceRefs } });
  if (decision.action !== 'continue') return assessed;
  const id = `intervention-accepted/${feature.id}`;
  const existing = state.decisions.find(item => item.id === id);
  const recorded = existing ? { state } : await kernel.recordDecision(state.projectId, state.runId,
    { id, actor: 'harness', decision: 'verified', kind: 'execution-intervention', reviewSubmissionId: submission.submissionId,
      sourceSubmissionId: original.submissionId, featureId: parent.id, sourceDigest: state.sourceDigest,
      contractDigest: spec.contractDigest, strategyDigest, recommendation: value, assessmentRef: proof.ref, policyDecision: decision, evidenceRefs: submission.evidenceRefs },
    { expectedRevision: state.revision, commandId: `${commandId}.decision` });
  const admission = !assessment.inputAdmissions?.length ? '' : planning
    ? 'Schedule admission of verified candidates with the original delivery owner and retain the historical checks. '
    : 'Prepare and verify existing input candidates using the sealed input-admission-work context; certification and historical acceptance remain open. ';
  const laterPrerequisites = assessment.deliveryPrerequisites?.length
    ? `Record the unavailable delivery inputs in the plan with their owners, verification and admission conditions (${assessment.deliveryPrerequisites.map(item => item.id).join(', ')}). ${value.contractReview.escalation.nextAction} `
    : '';
  const projectLocalAdjustment = state.metadata?.projectFilePolicy?.mode === 'project-owned'
    && (value.repairPaths ?? []).some(path => !withinOriginalFeatureScope(parent, path))
    ? 'Apply the minimal project-local adjustments within projectFilePolicy.roots and document each path outside allowedPaths in scopeAdjustments. '
    : '';
  return kernel.reopenFeature(state.projectId, state.runId, { featureId: parent.id,
    reason: `Source-bound independent review confirms in-scope continuation: ${value.reason}. ${projectLocalAdjustment}${admission}${laterPrerequisites}Preserve original batch, obligations, checks and task repetition history. Review: ${submission.submissionId}` },
  { expectedRevision: recorded.state.revision, commandId: `${commandId}.reopen` });
};

const scheduleReviewCorrection = async ({ state, parent, original, submission, assessmentId, assessment, value, stopFeedback,
  kernel, evidenceStore, authorityStore, commandId, preview = false }) => {
  const context = interruptionContext(state, parent);
  const maxCorrectionStreak = continuousPolicy(state)
    ? continuousPolicy(state).recovery.sameStrategyFailures
      + (assessment.issues?.length && assessment.issues.every(i => i.code === 'ANTIGRAVITY_SUBAGENT_RESULT_INVALID') ? 1 : 0)
    : 0;
  const decision = decideInterruption({ ...context, problem: { ...context.problem, correctionOf: submission.submissionId, assessmentId },
    facts: { ...context.facts, diagnosticCorrectionVerified: true,
      correctionRepeated:Boolean(continuousPolicy(state)&&correctionStreak(state,parent,assessment)>=maxCorrectionStreak) }, capabilities: [diagnosticCapability] });
  if (decision.action !== 'diagnose') return preview ? null
    : { state, result: { correctionScheduled: false, interruption: decision } };
  const proof = await evidenceStore.put(decision, { projectId: state.projectId, runId: state.runId, featureId: parent.id,
    epoch: state.epoch, generation: state.generation, sourceDigest: state.sourceDigest, mediaType: 'application/json', labels: ['interruption-correction'] });
  const feedback = stopFeedback.length ? { ...assessment, issues: assessment.issues.map(issue =>
    stopFeedback.find(item => item.code === issue.code) ?? issue) } : assessment;
  const input = { sourceFeatureId: parent.id, sourceSubmissionId: original.submissionId,
    evidenceRef: proof.ref, feature: makeReview(parent, original, proof.ref, state.sourceDigest,
      { submissionId: submission.submissionId, assessmentId, assessment: feedback, value },repairSubjects(state,parent)) };
  if (preview) {
    const result = await reserveIntervention(state, input, await evidenceStore.read(proof.ref), kernel.now, evidenceStore, authorityStore);
    return { state, result: { ...result, sourceFeatureId: parent.id, clarification: true } };
  }
  return kernel.scheduleIntervention(state.projectId, state.runId, input,
    { expectedRevision: state.revision, commandId: `${commandId}.clarify` });
};

export const isBoundIntervention = (state, feature) => isIntervention(feature) && feature.allowedPaths.length === 0
  && interventionHistory(state).some(item => item.id === feature.id
    && item.sourceSubmissionId === feature.metadata?.intervention?.sourceSubmissionId);
