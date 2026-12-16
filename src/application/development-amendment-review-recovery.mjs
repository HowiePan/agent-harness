import { assert } from '../common/errors.mjs';
import { digestJson, withoutKeys } from '../common/canonical.mjs';
import { planApprovalSnapshot, planApprovalSatisfied } from '../flows/delivery-lifecycle/plan-approval.mjs';
import { readPlanAmendmentScope } from './plan-amendment-artifacts.mjs';
import { createLifecycleCommandPlan } from './lifecycle-command-plan.mjs';
import { deriveQualityTargetSnapshot } from '../platform/execution/quality-target.mjs';
import { sealLegacyFindingInventory } from '../platform/execution/known-finding-inventory.mjs';
import { isBoundIntervention } from './interruption-review.mjs';
import { continuousPolicy } from '../common/continuous-execution.mjs';
import { featureContractDigest } from '../common/interruption-contract.mjs';
import { diffWorkspaceSnapshots } from '../common/workspace-snapshot.mjs';
import { readQualityPlanningHistory } from './planning-history-inputs.mjs';
import { VISIBLE_HOST_PROVIDERS, listAllVisibleHostEffects, readHostNativeObservation, readVisibleHostEffect } from './visible-host-effect-journal.mjs';
import { readVerifiedRegistration, registrationBinding, ResultRegistration } from './result-registration.mjs';
import { readAmendmentReference } from '../flows/delivery-lifecycle/amendment-reference.mjs';

const within = (root, path) => path === root || path.startsWith(`${root}/`);

const leasedPlanningHistory = (state, planner, transport) => {
  const carried = new Set(state.metadata.attemptCarryover?.submissionIds ?? []);
  const history = [];
  for (const row of state.submissions.filter(item => item.featureId === planner.id)) {
    if (row.dispatchId === transport.dispatchId || row.result?.status === 'completed'
      || row.submissionDigest !== digestJson(withoutKeys(row, ['submissionDigest']))) return null;
    if (carried.has(row.submissionId)) continue;
    const previous = state.dispatches.find(item => item.dispatchId === row.dispatchId);
    if (row.supersededAt || row.result?.failureClass !== 'planning-incomplete'
      || !['blocked', 'failed'].includes(row.result?.status) || !row.evidenceRefs?.length
      || !Array.isArray(row.changedFiles) || !row.changedFiles.every(path =>
        within(state.metadata.planRevision.amendmentScope.artifactRoot, path)
        && planner.allowedPaths.some(root => within(root, path))
        && !planner.forbiddenPaths.some(root => within(root, path)))
      || previous?.status !== 'committed' || previous.submissionId !== row.submissionId
      || previous.featureId !== planner.id || !previous.sourceSnapshotRef
      || previous.sourceDigest !== row.inputSourceDigest
      || (history.length && history.at(-1).outputSourceDigest !== row.inputSourceDigest)) return null;
    history.push(row);
  }
  return history.length && history.at(-1).outputSourceDigest !== transport.sourceDigest ? null : history;
};

const completedReviewHistory = (state, preceding, planner, transport) => {
  const history = [];
  let previousReview = null;
  for (let index = 0; index < preceding.length; index += 2) {
    const [plan, review] = preceding.slice(index, index + 2);
    if (plan?.metadata?.stage !== 'version-planning' || review?.metadata?.stage !== 'plan-review'
      || plan.state !== 'completed' || review.state !== 'completed' || review.allowedPaths?.length !== 0
      || digestJson(plan.dependsOn ?? null) !== digestJson(previousReview ? [previousReview.id] : [])
      || digestJson(review.dependsOn ?? null) !== digestJson([plan.id])) return null;
    for (const feature of [plan, review]) {
      const row = state.submissions.find(item => item.submissionId === feature.submissionId);
      const dispatch = state.dispatches.find(item => item.dispatchId === row?.dispatchId);
      const isReview = feature === review;
      if (!row || row.featureId !== feature.id || row.supersededAt || row.result?.status !== 'completed'
        || !row.evidenceRefs?.length || !Array.isArray(row.changedFiles)
        || row.submissionDigest !== digestJson(withoutKeys(row, ['submissionDigest']))
        || dispatch?.status !== 'committed' || dispatch.submissionId !== row.submissionId
        || dispatch.featureId !== feature.id || !dispatch.sourceSnapshotRef || dispatch.sourceDigest !== row.inputSourceDigest
        || history.length && history.at(-1).outputSourceDigest !== row.inputSourceDigest
        || (isReview ? row.result.outputs?.['plan-review']?.value?.approved !== false
          || row.changedFiles.length !== 0 || row.outputSourceDigest !== row.inputSourceDigest
          : !row.changedFiles.every(path => within(state.metadata.planRevision.amendmentScope.artifactRoot, path)
            && feature.allowedPaths.some(root => within(root, path)) && !feature.forbiddenPaths.some(root => within(root, path))))) return null;
      history.push(row);
    }
    previousReview = review;
  }
  const feedback = planner.metadata.planReviewFeedback;
  if (!previousReview || planner.metadata.planReviewRound !== preceding.length / 2 + 1
    || digestJson(planner.dependsOn ?? null) !== digestJson([previousReview.id]) || feedback?.priorReviewFeatureId !== previousReview.id
    || history.at(-1).outputSourceDigest !== transport.sourceDigest
    || digestJson(feedback.findings ?? []) !== digestJson(history.at(-1).result.outputs['plan-review'].value.findings ?? [])
    || (state.findings ?? []).some(row => row.status !== 'resolved' && !feedback.findingDetails?.some(item => item.id === row.id))) return null;
  return history;
};

const retriedPrecedingFailure = (state, preceding, prior, row) => {
  const owner = preceding.find(item => item.id === row.featureId && item.state === 'completed');
  const dispatch = state.dispatches.find(item => item.dispatchId === row.dispatchId);
  return Boolean(owner && row !== prior.find(item => item.featureId === owner.id)
    && ['failed', 'blocked'].includes(row.result?.status) && row.changedFiles?.length === 0
    && row.inputSourceDigest === row.outputSourceDigest && row.evidenceRefs?.length
    && row.submissionDigest === digestJson(withoutKeys(row, ['submissionDigest']))
    && dispatch?.status === 'committed' && dispatch.submissionId === row.submissionId
    && dispatch.featureId === owner.id && dispatch.sourceSnapshotRef
    && dispatch.sourceDigest === row.inputSourceDigest);
};

/** A leased planner may have left scoped files without submitting a result. */
export const interruptedLeasedAmendmentDraft = state => {
  const metadata = state.metadata;
  if (metadata?.commandIntent?.action !== 'amend' || !continuousPolicy(state)
    || !['running', 'superseded'].includes(state.status)
    || state.status === 'superseded' && !/^development-h[23]-recovery:[a-f0-9]{64}$/.test(metadata.supersededReason ?? '')
    || metadata.operatorStop?.requested
    || state.decisions?.some(row => row.id === 'implementation-plan-approved')) return null;
  const main = state.features.filter(row => !isBoundIntervention(state, row));
  const [planner, review] = main.slice(-2);
  const revised = main.length > 2;
  if (planner?.metadata?.stage !== 'version-planning' || planner.state !== 'running'
    || review?.metadata?.stage !== 'plan-review' || review.state !== 'pending'
    || revised && (review.metadata.planReviewRound !== planner.metadata.planReviewRound
      || digestJson(review.dependsOn ?? null) !== digestJson([planner.id]))
    || !revised && (metadata.planRevision?.replacesAmendment?.preservedDraft || state.findings?.some(row => row.status !== 'resolved'))
    || !planner.allowedPaths?.length || !metadata.planRevision?.amendmentScope?.artifactRoot) return null;
  const dispatch = state.dispatches.at(-1);
  const leases = state.leases.filter(row => row.dispatchId === dispatch?.dispatchId);
  const lease = leases[0], retired = state.status === 'superseded';
  if (dispatch?.status !== (retired ? 'superseded' : 'assigned') || dispatch.featureId !== planner.id
    || !dispatch.sourceSnapshotRef || dispatch.sourceDigest !== state.sourceDigest
    || leases.length !== 1 || lease.status !== (retired ? 'superseded' : 'active')
    || lease.featureId !== planner.id || !lease.runtimeReceipt?.hostSpawnReceipt
    || state.leases.some(row => row !== lease && row.status === 'active')
    || state.dispatches.some(row => row !== dispatch && ['requested', 'assigned'].includes(row.status))
    || state.submissions.some(row => row.dispatchId === dispatch.dispatchId)) return null;
  const history = leasedPlanningHistory(state, planner, dispatch);
  if (!history) return null;
  if (!revised) return { planner, transport: dispatch, history };
  const preceding = main.slice(0, -2);
  const prior = completedReviewHistory(state, preceding, planner, dispatch);
  if (!prior || history.length || Object.values(state.attempts ?? {}).some(item => item.logicalRoot === planner.logicalRoot)
    || metadata.interruptionLedger?.some(item => item.logicalRoot === planner.logicalRoot)
    || state.submissions.some(row => !prior.includes(row)
    && !metadata.attemptCarryover?.submissionIds?.includes(row.submissionId)
    && !retriedPrecedingFailure(state, preceding, prior, row))) return null;
  return { planner, transport: dispatch, history: prior, lease, priorReview: prior.at(-1) };
};

const leasedDraftChanges = ({ state, draft, before, snapshot }) => {
  const paths = diffWorkspaceSnapshots(before, snapshot).sort();
  const root = state.metadata.planRevision.amendmentScope.artifactRoot;
  assert(before.root === snapshot.root && before.digest === state.sourceDigest && paths.length > 0
    && paths.every(path => within(root, path) && draft.planner.allowedPaths.some(bound => within(bound, path))
      && !draft.planner.forbiddenPaths.some(bound => within(bound, path))),
  'DEVELOPMENT_AMENDMENT_PLANNING_SOURCE_CHANGED', 'The interrupted planning changes must stay within the original draft and Dispatch write bounds.');
  return paths;
};

// The native spawn was requested but never leased. Only committed partial
// planning and source-bound read-only diagnoses can survive this recovery.
export const interruptedAmendmentPlanningDraft = state => {
  if (state.metadata?.commandIntent?.action !== 'amend' || !continuousPolicy(state)
    || !['running', 'superseded'].includes(state.status)
    || state.status === 'superseded' && !/^development-h[23]-recovery:[a-f0-9]{64}$/.test(state.metadata.supersededReason ?? '')
    || state.metadata.operatorStop?.requested || state.metadata.planRevision?.recoveryDraft
    || state.metadata.planRevision?.replacesAmendment?.preservedDraft
    || state.decisions?.some(row => row.id === 'implementation-plan-approved')
    || state.findings?.some(row => row.status !== 'resolved')
    || state.leases.some(row => row.status === 'active')) return null;
  const main = state.features.filter(row => !isBoundIntervention(state, row));
  const planner = main.find(row => row.metadata?.stage === 'version-planning');
  const review = main.find(row => row.metadata?.stage === 'plan-review');
  if (main.length !== 2 || planner?.state !== 'dispatched' || review?.state !== 'pending') return null;
  const transport = state.dispatches.at(-1);
  if (transport?.status !== (state.status === 'superseded' ? 'superseded' : 'requested')
    || transport.featureId !== planner.id || transport.sourceDigest !== state.sourceDigest || !transport.sourceSnapshotRef
    || state.leases.some(row => row.dispatchId === transport.dispatchId)
    || state.dispatches.some(row => row !== transport && ['requested', 'assigned'].includes(row.status))) return null;
  const partials = state.submissions.filter(row => row.featureId === planner.id);
  if (state.submissions.some(row => row.featureId !== planner.id && !state.features.some(feature =>
    feature.id === row.featureId && isBoundIntervention(state, feature) && row.changedFiles?.length === 0))) return null;
  const latest = partials.at(-1);
  if (latest?.outputSourceDigest !== state.sourceDigest || !partials.some(row => row.changedFiles?.length)
    || partials.some(row => row.supersededAt || row.result?.failureClass !== 'planning-incomplete'
      || !['blocked', 'failed'].includes(row.result?.status) || !row.evidenceRefs?.length
      || row.submissionDigest !== digestJson(withoutKeys(row, ['submissionDigest']))
      || !state.dispatches.some(dispatch => dispatch.dispatchId === row.dispatchId && dispatch.status === 'committed'
        && dispatch.submissionId === row.submissionId && dispatch.featureId === planner.id))) return null;
  return { planner, latest, transport };
};

/** A retired file-capacity blocker may supply draft bytes to a new planner. */
export const capacityBlockedAmendmentDraft = state => {
  const metadata = state.metadata;
  if (metadata?.commandIntent?.action !== 'amend' || !continuousPolicy(state)
    || !['ready', 'superseded'].includes(state.status)
    || state.status === 'superseded' && !/^development-h[23]-recovery:[a-f0-9]{64}$/.test(metadata.supersededReason ?? '')
    || metadata.operatorStop?.requested || metadata.planRevision?.replacesAmendment?.preservedDraft
    || state.decisions?.some(row => row.id === 'implementation-plan-approved')
    || state.findings?.some(row => row.status !== 'resolved')
    || state.leases.some(row => row.status === 'active')
    || state.dispatches.some(row => ['assigned', 'requested'].includes(row.status))) return null;
  const main = state.features.filter(row => !isBoundIntervention(state, row));
  const planner = main.find(row => row.metadata?.stage === 'version-planning');
  if (main.length !== 2 || planner?.state !== 'blocked'
    || !main.some(row => row.metadata?.stage === 'plan-review' && row.state === 'pending')) return null;
  const carried = new Set(metadata.attemptCarryover?.submissionIds ?? []);
  const planning = state.submissions.filter(row => row.featureId === planner.id);
  if (planning.some(row => carried.has(row.submissionId) && row.result?.failureClass !== 'planning-incomplete')) return null;
  const local = planning.filter(row => !carried.has(row.submissionId));
  const latest = local[0], root = metadata.planRevision?.amendmentScope?.artifactRoot;
  const committed = row => !row?.supersededAt && row?.evidenceRefs?.length
    && row.submissionDigest === digestJson(withoutKeys(row, ['submissionDigest']))
    && state.dispatches.find(item => item.dispatchId === row.dispatchId && item.featureId === row.featureId
      && item.status === 'committed' && item.submissionId === row.submissionId && item.sourceSnapshotRef
      && item.sourceDigest === row.inputSourceDigest);
  if (local.length !== 1 || !committed(latest) || latest.submissionId !== planner.submissionId
    || latest.result?.status !== 'blocked' || latest.result.failureClass !== 'protected-plan-blocker'
    || latest.result.blocker?.kind !== 'protected' || latest.result.blocker.code !== 'PLAN_AMENDMENT_TOO_LARGE'
    || digestJson(latest.result.blocker) !== digestJson(planner.blocker)
    || latest.outputSourceDigest !== state.sourceDigest || !root
    || !(planner.allowedPaths?.length > 0) || !latest.changedFiles?.length
    || !latest.changedFiles.every(path => within(root, path)
      && planner.allowedPaths.some(bound => within(bound, path))
      && !planner.forbiddenPaths.some(bound => within(bound, path)))) return null;
  const diagnostic = state.submissions.at(-1);
  const probe = state.features.find(row => row.id === diagnostic?.featureId);
  const spec = probe?.metadata?.intervention, value = diagnostic?.result?.outputs?.diagnosis?.value;
  const transport = committed(diagnostic);
  if (!transport || !probe || !isBoundIntervention(state, probe) || probe.state !== 'completed'
    || probe.submissionId !== diagnostic.submissionId || probe.allowedPaths?.length !== 0
    || diagnostic.result?.status !== 'completed' || diagnostic.changedFiles?.length !== 0
    || diagnostic.inputSourceDigest !== state.sourceDigest || diagnostic.outputSourceDigest !== state.sourceDigest
    || spec.sourceFeatureId !== planner.id || spec.sourceSubmissionId !== latest.submissionId
    || spec.sourceDigest !== state.sourceDigest || spec.contractDigest !== featureContractDigest(planner)
    || value?.sourceSubmissionId !== latest.submissionId || value.contractDigest !== spec.contractDigest
    || value.conclusion !== 'unresolved' || value.repairPaths?.length !== 0) return null;
  return { planner, latest, diagnostic, transport };
};

export const recoverableAmendmentPlanningDraft = state =>
  interruptedAmendmentPlanningDraft(state) ?? capacityBlockedAmendmentDraft(state);

/** An interrupted replacement may fail before reading its immutable input. */
export const interruptedAmendmentTransportDraft = state => {
  const ref = state.metadata?.planRevision?.recoveryDraft;
  const primary = state.features.filter(row => row.metadata?.stage === 'version-planning');
  if (state.metadata?.commandIntent?.action !== 'amend' || !['ready', 'superseded'].includes(state.status)
    || state.status === 'superseded' && !/^development-h[23]-recovery:[a-f0-9]{64}$/.test(state.metadata?.supersededReason ?? '')
    || ref?.kind !== 'interrupted-amendment-review/1' || ref.sourceDigest !== state.sourceDigest
    || ref.acceptance !== 'unaccepted-requires-planning-and-review'
    || !/^[a-f0-9]{64}$/.test(ref.submissionDigest ?? '') || !ref.evidenceRefs?.length
    || primary.length !== 1 || primary[0].state !== 'blocked'
    || state.features.some(row => !['version-planning', 'plan-review'].includes(row.metadata?.stage) && !isBoundIntervention(state, row))
    || state.features.some(row => row.metadata?.stage === 'plan-review' && row.state !== 'pending')
    || state.findings?.some(row => row.status !== 'resolved')
    || state.decisions?.some(row => row.id === 'implementation-plan-approved' && row.decision === 'approved')
    || state.leases.some(row => row.status === 'active')
    || state.dispatches.some(row => ['requested', 'assigned'].includes(row.status))
    || !state.submissions.some(row => row.featureId === primary[0].id && row.result?.blocker?.kind === 'input')
    || state.submissions.some(row => row.changedFiles?.length || row.result?.status !== 'blocked'
      || row.inputSourceDigest !== state.sourceDigest || row.outputSourceDigest !== state.sourceDigest
      || row.submissionDigest !== digestJson(withoutKeys(row, ['submissionDigest']))
      || !state.dispatches.some(dispatch => dispatch.dispatchId === row.dispatchId && dispatch.status === 'committed'
        && dispatch.submissionId === row.submissionId))) return null;
  return { transportFailure: true, originRunId: ref.priorRunId, deltaRef: structuredClone(ref.deltaRef),
    planner: { submissionId: ref.submissionId, submissionDigest: ref.submissionDigest, evidenceRefs: [...ref.evidenceRefs] } };
};

/** A committed candidate is reusable draft input, never inherited plan approval. */
export const interruptedAmendmentReviewDraft = state => {
  if (state.metadata?.commandIntent?.action !== 'amend'
    || !['running', 'superseded'].includes(state.status)
    || state.status === 'superseded' && !/^development-h[23]-recovery:[a-f0-9]{64}$/.test(state.metadata?.supersededReason ?? '')
    || state.decisions?.some(row => row.id === 'implementation-plan-approved' && row.decision === 'approved')
    || state.findings?.some(row => row.status !== 'resolved')
    || state.features.some(row => !['version-planning', 'plan-review'].includes(row.metadata?.stage))) return null;
  const running = state.features.filter(row => row.state === 'running');
  // History selection also supplies verified identity-only projections. They
  // cannot prove a read-only review or be promoted to recoverable Authority.
  if (running.length !== 1 || running[0].metadata.stage !== 'plan-review'
    || !Array.isArray(running[0].allowedPaths) || running[0].allowedPaths.length) return null;
  const review = running[0];
  if (state.submissions.some(row => !row.supersededAt && row.featureId === review.id)) return null;
  const planners = state.submissions.filter(row => !row.supersededAt && row.result?.status === 'completed'
    && state.features.some(feature => feature.id === row.featureId && feature.metadata.stage === 'version-planning'
      && feature.state === 'completed' && feature.submissionId === row.submissionId));
  const planner = planners.at(-1), revision = state.metadata.planRevision;
  const delta = planner?.result.outputs?.amendment?.value;
  if (!planner || !revision || delta?.version !== 'plan-amendment/1' || delta.plan
    || delta.basePlanDigest !== revision.parentPlanDigest || delta.changeRequestDigest !== revision.changeRequestDigest
    || !delta.deltaRef?.path?.startsWith(`${revision.amendmentScope.artifactRoot}/`)
    || !/^[a-f0-9]{64}$/.test(delta.deltaRef.sha256 ?? '')
    || planner.outputSourceDigest !== state.sourceDigest || !planner.evidenceRefs?.length
    || planner.submissionDigest !== digestJson(withoutKeys(planner, ['submissionDigest']))
    || !state.dispatches.some(row => row.dispatchId === planner.dispatchId && row.status === 'committed'
      && row.submissionId === planner.submissionId)) return null;
  const leases = state.leases.filter(row => row.featureId === review.id
    && row.status === (state.status === 'superseded' ? 'superseded' : 'active'));
  const dispatch = state.dispatches.find(row => row.dispatchId === leases[0]?.dispatchId
    && row.featureId === review.id && row.status === (state.status === 'superseded' ? 'superseded' : 'assigned'));
  if (leases.length !== 1 || !dispatch) return null;
  return { planner, review, dispatch, lease: leases[0], deltaRef: structuredClone(delta.deltaRef) };
};

// A verified but uncommitted rejection can inform planning. It creates no
// Submission, Finding, review completion or approval in either Run.
export const verifiedInterruptedReviewFeedback = async ({ state, snapshot, authorityStore, evidenceStore }) => {
  const draft = interruptedAmendmentReviewDraft(state);
  const spawn = draft?.lease.runtimeReceipt?.hostSpawnReceipt;
  if (!spawn || !state.metadata.lifecycleInvocationId) return null;
  const { lease, dispatch, review, planner } = draft;
  const { root, controlRoot } = authorityStore;
  const effect = await readVisibleHostEffect({ controlRoot, dataRoot: root, effectId: spawn.effectId });
  if (effect?.state !== 'settled' || effect.outcome?.disposition !== 'result-observed') return null;
  const fail = condition => assert(condition, 'DEVELOPMENT_AMENDMENT_REVIEW_RESULT_UNVERIFIED',
    'Recovered review feedback must match the settled Host result, verified registration and unchanged candidate.');
  fail(effect.sessionId === spawn.sessionId && effect.canonicalAgentName === lease.agentId
    && effect.binding.projectId === state.projectId && effect.binding.runId === state.runId
    && effect.binding.dispatchId === dispatch.dispatchId && effect.binding.packetDigest === dispatch.packetDigest
    && effect.binding.promptDigest === lease.runtimeReceipt.prompt?.promptDigest);
  const { resultDigest, observationRequestDigest } = effect.outcome;
  const commandId = `${state.metadata.lifecycleInvocationId}.submit.${dispatch.dispatchId}`;
  const registration = new ResultRegistration({ root, evidenceStore,
    binding: registrationBinding({ state, dispatch, feature: review, nativeResultDigest: resultDigest, commandId }) });
  const checkpoint = await registration.read();
  if (checkpoint?.stage !== 'verified') return null;
  const observed = await registration.value('observed');
  const result = observed?.result;
  const value = result?.outputs?.['plan-review']?.value;
  if (result?.status !== 'completed' || value?.approved !== false) return null;
  const receipt = observed.runtimeEvidence?.hostResultReceipt;
  const prechecked = await registration.value('prechecked');
  const verified = await readVerifiedRegistration({ registration, resultingSourceDigest: snapshot.digest, evidenceStore });
  const revision = state.metadata.planRevision;
  const delta = readAmendmentReference(revision, planner.result.outputs.amendment.value, snapshot.root);
  fail(snapshot.digest === state.sourceDigest && snapshot.digest === dispatch.sourceDigest
    && snapshot.digest === prechecked?.resultingSourceDigest && prechecked.changedFiles.length === 0
    && result.changedFiles?.length === 0 && review.metadata.sourcePolicy === 'read-only'
    && digestJson(result) === resultDigest && digestJson(verified.result.outputs['plan-review'].value) === digestJson(value)
    && VISIBLE_HOST_PROVIDERS.includes(receipt?.provider) && receipt.operation === 'result' && receipt.agentId === lease.agentId
    && receipt.effectId === spawn.effectId && receipt.dispatchId === dispatch.dispatchId
    && receipt.resultDigest === resultDigest && receipt.observationRequestDigest === observationRequestDigest
    && value.basePlanDigest === revision.parentPlanDigest && value.deltaDigest === digestJson(delta)
    && digestJson([...value.reviewedFeatureIds].sort()) === digestJson([...revision.amendmentScope.featureIds].sort()));
  return { dispatchId: dispatch.dispatchId, hostEffectDigest: effect.effectDigest, resultDigest,
    evidenceRef: checkpoint.evidenceRef, findings: value.findings, findingDetails: result.findings ?? [] };
};

export const amendmentReviewRecoveryIntent = ({ state, project, snapshot, patchReceiptDigest, leased = null, reviewFeedback = null }) => {
  const partial = recoverableAmendmentPlanningDraft(state);
  const draft = leased?.draft ?? partial ?? interruptedAmendmentReviewDraft(state) ?? interruptedAmendmentTransportDraft(state);
  const fail = condition => assert(condition, 'DEVELOPMENT_AMENDMENT_REVIEW_RECOVERY_UNSAFE',
    'Review recovery requires the unchanged, unapproved committed candidate, request and implementation ancestry.');
  const original = state.metadata?.commandIntent;
  const revision = state.metadata?.planRevision;
  fail(draft && (leased || snapshot.digest === state.sourceDigest) && snapshot.root === state.metadata.workspace.root
    && snapshot.digest === digestJson(snapshot.files) && /^[a-f0-9]{64}$/.test(patchReceiptDigest ?? '')
    && project.id === state.projectId
    && digestJson(project.policy?.planChangeRequests?.[original.selector] ?? null) === revision.changeRequestDigest
    && digestJson(original.planRevision) === digestJson(revision));
  const intent = structuredClone(original);
  const submission = partial?.latest ?? draft.planner;
  if (partial || leased) delete intent.planRevision.replacesAmendment;
  intent.planRevision.recoveryDraft = leased ? {
    kind: 'interrupted-leased-amendment-planning/1', priorRunId: state.runId, retiredRunId: state.runId,
    patchReceiptDigest, sourceDigest: snapshot.digest, inputSourceDigest: state.sourceDigest,
    dispatchId: draft.transport.dispatchId, sourceSnapshotRef: draft.transport.sourceSnapshotRef,
    changedFiles: leased.changedFiles, acceptance: 'unaccepted-requires-planning-and-review',
    ...(leased.candidate ? { ...leased.candidate,
      priorReview: { submissionId: draft.priorReview.submissionId, submissionDigest: draft.priorReview.submissionDigest,
        findings: draft.planner.metadata.planReviewFeedback.findingDetails } } : {}),
  } : { kind: partial ? 'interrupted-amendment-planning/1' : 'interrupted-amendment-review/1',
    priorRunId: draft.originRunId ?? state.runId, retiredRunId: state.runId,
    patchReceiptDigest, sourceDigest: state.sourceDigest, submissionId: submission.submissionId,
    submissionDigest: submission.submissionDigest, evidenceRefs: [...submission.evidenceRefs],
    ...(partial?.diagnostic ? { diagnosticSubmissionId: partial.diagnostic.submissionId,
      diagnosticSubmissionDigest: partial.diagnostic.submissionDigest, diagnosticEvidenceRefs: [...partial.diagnostic.evidenceRefs] } : {}),
    ...(partial ? { changedFiles: [...submission.changedFiles] } : { deltaRef: draft.deltaRef,
      ...(reviewFeedback ? { reviewFeedback } : {}) }),
    acceptance: 'unaccepted-requires-planning-and-review' };
  for (const baseline of intent.planRevision.implementationBaselines ?? []) {
    fail(!(baseline.retirementChain ?? []).includes(state.runId));
    baseline.retirementChain = [...(baseline.retirementChain ?? []), state.runId];
  }
  return intent;
};

export const createAmendmentReviewRecoveryPlan = async ({ state, project, snapshot, patchReceiptDigest,
  authorityStore, evidenceStore = null, extension, releaseIdentity, executionConstraintDigest, sourceToolBinding = null,
  refreshingCapacityClaim = false, refreshingRevisionClaim = false }) => {
  const draft = interruptedLeasedAmendmentDraft(state);
  assert(!(refreshingCapacityClaim || refreshingRevisionClaim) || state.status === 'superseded'
    && (refreshingCapacityClaim && capacityBlockedAmendmentDraft(state) || refreshingRevisionClaim && draft?.priorReview),
  'DEVELOPMENT_AMENDMENT_REVIEW_PLAN_STALE', 'Only a verified amendment recovery may refresh an unstarted claim.');
  let leased = null;
  if (draft) {
    const { assertDispatchSourceSnapshotEvidence, assertDevelopmentRunRecoveryEffects } = await import('./development-run-recovery.mjs');
    const before = assertDispatchSourceSnapshotEvidence({ evidence: await evidenceStore.read(draft.transport.sourceSnapshotRef),
      state, dispatch: draft.transport });
    leased = { draft, changedFiles: leasedDraftChanges({ state, draft, before, snapshot }) };
    const { verifyLeasedPlanningHistory } = await import('./plan-amendment-draft-artifacts.mjs');
    await verifyLeasedPlanningHistory({ state, history: draft.history, snapshot: before, evidenceStore });
    if (draft.priorReview) {
      const { root, controlRoot } = authorityStore;
      const spawn = draft.lease.runtimeReceipt.hostSpawnReceipt;
      const effects = await listAllVisibleHostEffects({ dataRoot: root, controlRoot, include: item => item.binding?.projectId === state.projectId && item.binding?.runId === state.runId });
      assertDevelopmentRunRecoveryEffects(state, effects);
      const effect = effects.find(item => item.effectId === spawn.effectId);
      const fail = condition => assert(condition, 'DEVELOPMENT_AMENDMENT_DRAFT_RESULT_UNVERIFIED',
        'A revised amendment draft requires its original completed native result and exact scoped file changes.');
      if (effect?.state === 'contained' && effect.outcome.disposition === 'absent-after-interrupt') {
        // A restarted native Host may no longer expose an unsubmitted result.
        // Recover only the deterministically verified workspace draft after fencing.
        const revision = state.metadata.planRevision;
        const rootPath = revision.amendmentScope.artifactRoot;
        const candidates = snapshot.files.filter(file => leased.changedFiles.includes(file.path)
          && file.path.startsWith(`${rootPath}/`)
          && /^[a-f0-9]{64}\/amendment\.json$/.test(file.path.slice(rootPath.length + 1)));
        assert(candidates.length === 1, 'DEVELOPMENT_AMENDMENT_DRAFT_CANDIDATE_AMBIGUOUS',
          'The fenced revision must have one newly changed content-addressed amendment candidate.');
        const [{ path, sha256 }] = candidates;
        const { verifyMaterializedAmendment } = await import('./plan-amendment-artifacts.mjs');
        const verified = await verifyMaterializedAmendment({ revision, feature: draft.planner,
          workspaceRoot: before.root, value: { version: 'plan-amendment/1', basePlanDigest: revision.parentPlanDigest,
            changeRequestDigest: revision.changeRequestDigest, deltaRef: { path, sha256 } } });
        assert(digestJson(verified.deltaRef) === digestJson({ path, sha256 }),
          'DEVELOPMENT_AMENDMENT_DRAFT_CANDIDATE_MISMATCH', 'The recovered candidate differs from its workspace snapshot.');
        leased.candidate = { deltaRef: verified.deltaRef, hostContainmentEffectDigest: effect.effectDigest };
      } else {
        fail(effect?.state === 'settled' && effect.outcome.disposition === 'result-observed'
          && !effect.outcome.rejectionDigest && !effect.outcome.terminalFailureDigest);
        const { result, receipt } = await readHostNativeObservation({ dataRoot: root, controlRoot, effect,
          expectedCwd: before.root, agentId: draft.lease.agentId });
        const { validateBusinessResult } = await import('../platform/execution/result-contract.mjs');
        const native = validateBusinessResult(result, { conversationVisible: true, feature: draft.planner });
        const delta = native.outputs?.amendment?.value;
        fail(digestJson(result) === effect.outcome.resultDigest && native.status === 'completed' && delta?.deltaRef && !delta.plan
          && digestJson([...new Set(native.changedFiles.map(path => path.replaceAll('\\', '/')))].sort()) === digestJson(leased.changedFiles));
        const { verifyPlanAmendmentArtifacts } = await import('./plan-amendment-artifacts.mjs');
        await verifyPlanAmendmentArtifacts({ state, feature: draft.planner, result: native, workspaceRoot: before.root });
        leased.candidate = { deltaRef: delta.deltaRef, nativeResultDigest: effect.outcome.resultDigest,
          hostObservationReceiptDigest: receipt.receiptDigest };
      }
    }
  }
  const transport = interruptedAmendmentTransportDraft(state);
  let reviewFeedback = await verifiedInterruptedReviewFeedback({ state, snapshot, authorityStore, evidenceStore });
  if (transport) {
    const origin = await authorityStore.read(project.id, transport.originRunId);
    const original = interruptedAmendmentReviewDraft(origin);
    assert(origin.status === 'superseded' && original && evidenceStore
      && original.planner.submissionId === transport.planner.submissionId
      && original.planner.submissionDigest === transport.planner.submissionDigest
      && digestJson(original.planner.evidenceRefs) === digestJson(transport.planner.evidenceRefs)
      && digestJson(original.deltaRef) === digestJson(transport.deltaRef)
      && origin.sourceDigest === snapshot.digest,
    'DEVELOPMENT_AMENDMENT_REVIEW_ORIGIN_CHANGED', 'Transport recovery requires the exact committed draft origin and Evidence.');
    const { verifyBlockedDraftArtifacts } = await import('./plan-amendment-draft-artifacts.mjs');
    await verifyBlockedDraftArtifacts({ drafts: [origin], snapshot, evidenceStore,
      artifactRoot: origin.metadata.planRevision.amendmentScope.artifactRoot });
    const previous = state.metadata.planRevision.recoveryDraft.reviewFeedback;
    if (previous) {
      reviewFeedback = await verifiedInterruptedReviewFeedback({ state: origin, snapshot, authorityStore, evidenceStore });
      assert(digestJson(previous) === digestJson(reviewFeedback),
        'DEVELOPMENT_AMENDMENT_REVIEW_ORIGIN_CHANGED', 'Recovered review feedback no longer matches the original evidence.');
    }
  }
  const intent = amendmentReviewRecoveryIntent({ state, project, snapshot, patchReceiptDigest, leased, reviewFeedback });
  if (intent.planRevision.recoveryDraft.kind === 'interrupted-amendment-planning/1') {
    const { verifyBlockedDraftArtifacts } = await import('./plan-amendment-draft-artifacts.mjs');
    await verifyBlockedDraftArtifacts({ drafts: [state], snapshot, evidenceStore,
      artifactRoot: intent.planRevision.amendmentScope.artifactRoot });
  }
  const revision = intent.planRevision;
  const base = await authorityStore.read(project.id, revision.parentRunId);
  const approval = planApprovalSnapshot(base);
  assert(base.status === 'closed' && planApprovalSatisfied(base)
    && base.authorityDigest === revision.parentAuthorityDigest && approval?.planDigest === revision.parentPlanDigest,
  'DEVELOPMENT_AMENDMENT_REVIEW_BASE_CHANGED', 'The original approved base changed.');
  const scope = await readPlanAmendmentScope(project.policy.planChangeRequests[intent.selector], snapshot.root);
  assert(digestJson(scope) === digestJson(revision.amendmentScope),
    'DEVELOPMENT_AMENDMENT_REVIEW_SCOPE_CHANGED', 'Registered scope or document pins changed during recovery.');
  if (intent.qualityTarget) {
    const declaration = project.policy?.knownFindingInventories?.[intent.target];
    // This candidate has no review result or Findings. Exclude its changing
    // transport status from both derivations; all other quality evidence stays.
    intent.qualityTarget = deriveQualityTargetSnapshot({ projectId: project.id, workflowId: intent.workflowId,
      target: intent.target, sourceDigest: snapshot.digest,
      runs: (await readQualityPlanningHistory(authorityStore, project.id)).filter(row => row.runId !== state.runId),
      legacyInventory: declaration ? sealLegacyFindingInventory({ projectId: project.id, target: intent.target, declaration }) : null,
      findingScopePaths: project.policy?.qualityFindingPaths ?? [] });
  }
  const plan = createLifecycleCommandPlan({ intent, project, extension, releaseIdentity,
    sourceDigest: snapshot.digest, executionWorkspaceRoot: snapshot.root,
    workspaceIdentity: state.metadata.workspace.identity,
    executionConstraintDigest, sourceToolBinding, compiler: extension.operations?.createLifecyclePlan });
  if (state.status === 'superseded' && !refreshingCapacityClaim && !refreshingRevisionClaim) assert(state.metadata.supersededByRunId === plan.run.runId
    && state.metadata.supersedePlanDigest === plan.planDigest,
  'DEVELOPMENT_AMENDMENT_REVIEW_PLAN_STALE', 'The pending recovery Plan no longer matches current identities.');
  return plan;
};
