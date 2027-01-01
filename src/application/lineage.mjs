import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { digestJson, withoutKeys } from '../common/canonical.mjs';
import { assert } from '../common/errors.mjs';
import { assertJsonSchema } from '../common/json-schema.mjs';
import { safeSegment } from '../common/paths.mjs';
import { atomicWriteJson, readJson, withDirectoryLock } from '../kernel/atomic-io.mjs';
import { leaseHealth } from '../kernel/kernel.mjs';
import { assertHarnessWritePath } from '../common/write-boundary.mjs';
import { planApprovalSatisfied } from '../flows/delivery-lifecycle/plan-approval.mjs';
import { matchesAmendmentRetry } from './plan-amendment-retry.mjs';

const resolutionSchema = JSON.parse(readFileSync(new URL('../../schemas/run-lineage-resolution.schema.json', import.meta.url), 'utf8'));
const lineageSchema = JSON.parse(readFileSync(new URL('../../schemas/run-lineage.schema.json', import.meta.url), 'utf8'));
const activeLease = lease => lease.status === 'active';
const activeDispatch = dispatch => ['requested', 'assigned'].includes(dispatch.status);
const terminalStatus = status => ['closed', 'incomplete', 'failed', 'superseded'].includes(status);
const blockedFeatureState = state => ['blocked', 'failed-budget', 'cancelled'].includes(state);
const effectivelyAllRemainingBlocked = state => {
  if (state?.status === 'all-remaining-blocked') return true;
  if (state?.status !== 'ready' || !Array.isArray(state.features) || !state.features.length) return false;
  if ((state.leases ?? []).some(activeLease) || (state.dispatches ?? []).some(activeDispatch)) return false;
  const remaining = state.features.filter(feature => !['completed', 'superseded'].includes(feature.state));
  if (!remaining.length) return false;
  const blockedIds = new Set(remaining.filter(feature => blockedFeatureState(feature.state)).map(feature => feature.id));
  if (!blockedIds.size) return false;
  let progressed = true;
  while (progressed) {
    progressed = false;
    for (const feature of remaining) {
      if (blockedIds.has(feature.id)) continue;
      if ((feature.dependsOn ?? []).some(depId => blockedIds.has(depId))) {
        blockedIds.add(feature.id);
        progressed = true;
      }
    }
  }
  return remaining.every(feature => blockedIds.has(feature.id));
};
const rejectedPlanReview = state => state.status === 'closure-blocked' && state.submissions?.some(submission =>
  state.features?.some(feature => feature.id === submission.featureId && feature.metadata?.stage === 'plan-review')
  && submission.result?.status === 'completed' && submission.result.outputs?.['plan-review']?.value?.approved === false);

export const runLineageResolutionDigest = resolution => digestJson(withoutKeys(resolution, ['resolutionDigest']));
export const runLineageResolutionIdentity = resolution =>
  digestJson(withoutKeys(resolution, ['createdAt', 'expiresAt', 'resolutionDigest']));
export const runLineageAuthorityDigest = lineage => digestJson(withoutKeys(lineage, ['authorityDigest']));

export const validateRunLineageResolution = input => {
  assertJsonSchema(input, resolutionSchema, { code: 'RUN_LINEAGE_RESOLUTION_INVALID', label: 'Run Lineage Resolution' });
  assert(input.resolutionDigest === runLineageResolutionDigest(input), 'RUN_LINEAGE_RESOLUTION_DIGEST_MISMATCH', 'Run Lineage Resolution digest does not match its contents.');
  return structuredClone(input);
};

export const validateRunLineage = input => {
  assertJsonSchema(input, lineageSchema, { code: 'RUN_LINEAGE_INVALID', label: 'Run Lineage Authority' });
  assert(input.authorityDigest === runLineageAuthorityDigest(input), 'RUN_LINEAGE_AUTHORITY_DIGEST_MISMATCH', 'Run Lineage Authority digest does not match its contents.');
  return structuredClone(input);
};

const candidateFor = (state, now) => {
  const activeLeases = state.leases.filter(activeLease);
  const health = leaseHealth(state, Date.parse(now));
  return {
    runId: state.runId,
    revision: state.revision,
    authorityDigest: state.authorityDigest,
    status: state.status,
    sourceDigest: state.sourceDigest,
    planDigest: state.metadata?.lifecyclePlanDigest ?? null,
    activeLeaseCount: activeLeases.length,
    expiredLeaseCount: health.filter(item => item.hardExpired).length,
    activeDispatchCount: state.dispatches.filter(activeDispatch).length,
    rejectedPlanReview: Boolean(rejectedPlanReview(state)),
    updatedAt: state.updatedAt,
  };
};

const belongsToLogicalTask = (state, plan) => {
  if (state.metadata?.logicalTaskKey) return state.metadata.logicalTaskKey === plan.logicalTaskKey;
  const intent = state.metadata?.commandIntent;
  return intent?.action === plan.intent.action
    && intent?.target === plan.intent.target
    && (!intent?.preset || intent.preset === plan.intent.preset)
    && state.profile?.id === plan.run.profileId;
};

const sealResolution = body => validateRunLineageResolution({ ...body, resolutionDigest: runLineageResolutionDigest(body) });

// Only a newly approved revision may replace terminal implementation attempts.
// Its captured Authority identities must still match; a failed status alone is
// never permission to restart an exhausted or otherwise blocked implementation.
const approvedRevisionCoversTerminalImplementation = (plan, states, candidates) => {
  if (plan.intent.action !== 'implement' || !candidates.every(candidate => terminalStatus(candidate.status)
    && candidate.activeLeaseCount === 0 && candidate.activeDispatchCount === 0)) return false;
  const retired = candidates.filter(candidate => ['failed', 'incomplete'].includes(candidate.status));
  if (!retired.length) return false;
  return states.some(state => state.projectId === plan.project.id && state.status === 'closed'
    && state.profile?.id === plan.run.profileId
    && ['replan', 'amend'].includes(state.metadata?.commandIntent?.action)
    && state.metadata.commandIntent.target === plan.intent.target
    && state.metadata.commandIntent.workflowId === plan.intent.workflowId
    && planApprovalSatisfied(state)
    && retired.every(candidate => state.metadata?.planRevision?.affectedImplementationRuns?.some(affected =>
      affected.runId === candidate.runId && affected.revision === candidate.revision
      && affected.authorityDigest === candidate.authorityDigest)));
};

export const resolveRunLineage = ({ plan, states, currentLineage = null, policy = {}, now = () => new Date().toISOString(), ttlMs = 60000 }) => {
  const createdAt = typeof now === 'function' ? now() : now;
  const candidates = states
    .filter(state => !['superseded'].includes(state.status) && belongsToLogicalTask(state, plan))
    .map(state => candidateFor(state, createdAt))
    .sort((left, right) => left.runId.localeCompare(right.runId));
  const expectedRevisions = Object.fromEntries(candidates.map(candidate => [candidate.runId, candidate.revision]));
  const exact = candidates.find(candidate => candidate.runId === plan.run.runId && candidate.planDigest === plan.planDigest);
  let action = 'start';
  let reasonCode = 'NO_EXISTING_LOGICAL_RUN';
  let selectedRunId = plan.run.runId;
  let blockers = [];

  const priorExhaustiveRunIds = plan.intent.preset === 'release-exhaustive'
    ? (plan.intent.qualityTarget?.exhaustiveRunIds ?? []).filter(runId => runId !== plan.run.runId)
    : [];

  const liveIncompatible = candidates.filter(candidate => candidate.runId !== exact?.runId && candidate.activeLeaseCount > candidate.expiredLeaseCount);
  if (priorExhaustiveRunIds.length) {
    action = 'block';
    selectedRunId = null;
    reasonCode = 'EXHAUSTIVE_RELEASE_ALREADY_STARTED';
    blockers = priorExhaustiveRunIds.map(runId => ({ code: reasonCode, message: 'The major-release exhaustive review must continue its original Run.', runId }));
  } else if (liveIncompatible.length) {
    action = 'block';
    selectedRunId = null;
    reasonCode = 'INCOMPATIBLE_LIVE_LEASE';
    blockers = liveIncompatible.map(candidate => ({ code: 'INCOMPATIBLE_LIVE_LEASE', message: `Run ${candidate.runId} has a live Lease under an incompatible lifecycle plan.`, runId: candidate.runId }));
  } else if (exact) {
    selectedRunId = exact.runId;
    if (exact.status === 'closed') {
      action = 'return-closed';
      reasonCode = 'EXACT_PLAN_ALREADY_CLOSED';
    } else if (terminalStatus(exact.status)) {
      action = 'block';
      selectedRunId = null;
      reasonCode = 'TERMINAL_RUN_REQUIRES_NEW_PLAN';
      blockers = [{ code: reasonCode, message: 'A terminal incomplete or failed Run cannot be resumed under its old Plan.', runId: exact.runId }];
    } else if (exact.activeLeaseCount > 0 && exact.expiredLeaseCount < exact.activeLeaseCount && plan.run.agentExecutionMode === 'conversation-visible') {
      action = 'reattach';
      reasonCode = 'EXACT_PLAN_ACTIVE_LEASE';
    } else if (exact.activeLeaseCount > 0 || exact.activeDispatchCount > 0) {
      action = 'ordinary-resume';
      reasonCode = 'EXACT_PLAN_STALE_TRANSPORT';
    } else {
      action = 'continue';
      reasonCode = 'EXACT_PLAN_RESUMABLE';
    }
  } else {
    if (candidates.length) {
      const idle = candidate => candidate.activeLeaseCount === 0 && candidate.activeDispatchCount === 0;
      const revision = plan.intent.planRevision;
      const retiredActive = currentLineage?.activeRunId && states.find(state => state.runId === currentLineage.activeRunId
        && state.status === 'superseded' && state.metadata?.supersededByRunId
        && /^development-h[1234]-recovery:[a-f0-9]{64}$/.test(state.metadata?.supersededReason ?? '')
        && belongsToLogicalTask(state, plan));
      // A verified development patch may retire a rejected plan before its
      // replacement starts. The replacement replan still binds that exact
      // parent's current Authority digest and the active lineage pointer.
      const retiredParent = revision && retiredActive && states.find(state => state.runId === revision.parentRunId
        && state.status === 'superseded' && state.metadata?.supersededByRunId && state.metadata?.supersedePlanDigest
        && /^development-h[1234]-recovery:[a-f0-9]{64}$/.test(state.metadata?.supersededReason ?? '')
        && belongsToLogicalTask(state, plan)
        && !states.some(candidate => candidate.runId === state.metadata.supersededByRunId)
        && retiredActive.metadata?.planRevision?.parentRunId === state.runId
        && retiredActive.metadata.planRevision.parentAuthorityDigest === state.authorityDigest
        && retiredActive.metadata.planRevision.parentPlanDigest === revision.parentPlanDigest);
      const parent = revision && (candidates.find(candidate => candidate.runId === revision.parentRunId)
        ?? (retiredActive?.runId === revision.parentRunId ? candidateFor(retiredActive, createdAt) : null)
        ?? (retiredParent ? candidateFor(retiredParent, createdAt) : null));
      const amendmentRetry = plan.intent.action === 'amend' && revision?.replacesAmendment
        && states.find(state => state.runId === revision.replacesAmendment.runId && matchesAmendmentRetry(state, plan));
      const blockedCandidate = candidate => {
        if (candidate.status === 'all-remaining-blocked') return true;
        const raw = states.find(item => item.runId === candidate.runId);
        return Boolean(raw && effectivelyAllRemainingBlocked(raw));
      };
      const failedGateCandidate = candidate => {
        if (candidate.status !== 'ready') return false;
        const raw = states.find(item => item.runId === candidate.runId);
        return Boolean(Array.isArray(raw?.gates) && raw.gates.some(gate => gate.status === 'failed'));
      };
      if (plan.intent.action === 'quality' && plan.intent.preset === 'release-exhaustive') {
        action = 'block';
        selectedRunId = null;
        reasonCode = 'EXHAUSTIVE_RELEASE_ALREADY_STARTED';
        blockers = [{ code: reasonCode, message: 'The major-release exhaustive review must continue its original Run and cannot start a second invocation.' }];
      } else if (amendmentRetry && parent && parent.authorityDigest === revision.parentAuthorityDigest
        && currentLineage?.activeRunId === amendmentRetry.runId
        && candidates.every(candidate => candidate.status === 'closed' || candidate.runId === amendmentRetry.runId)) {
        action = 'supersede-and-start';
        reasonCode = revision.replacesAmendment.preservedDraft?.returnedReview ? 'AMENDMENT_RETURNED_FOR_REVISION'
          : revision.replacesAmendment.replacementArtifactDigest ? 'AMENDMENT_RUNTIME_REPAIR_REQUESTED' : 'AMENDMENT_SCOPE_CORRECTION_REQUESTED';
      } else if (['replan', 'amend'].includes(plan.intent.action) && parent && parent.authorityDigest === revision.parentAuthorityDigest
        && (!currentLineage?.activeRunId || currentLineage.activeRunId === parent.runId || Boolean(retiredActive))
        && candidates.every(candidate => candidate.status === 'closed' || idle(candidate))
        && candidates.every(candidate => candidate.status === 'closed' || candidate.runId === parent.runId)) {
        action = 'supersede-and-start';
        reasonCode = 'PLAN_REVISION_REQUESTED';
      } else if (['replan', 'amend'].includes(plan.intent.action)) {
        action = 'block';
        selectedRunId = null;
        reasonCode = 'REPLAN_PARENT_STALE_OR_BUSY';
        blockers = [{ code: reasonCode, message: 'The referenced plan is no longer the current idle revision or its Authority changed.' }];
      } else if (plan.intent.action === 'plan'
        && candidates.some(candidate => candidate.rejectedPlanReview && candidate.sourceDigest !== plan.run.sourceDigest)
        && candidates.every(candidate => candidate.status === 'closed' || (candidate.rejectedPlanReview && idle(candidate)))) {
        action = 'supersede-and-start';
        reasonCode = 'REJECTED_PLAN_SOURCE_REPLANNED';
      } else if (plan.intent.action === 'quality' && candidates.every(candidate => terminalStatus(candidate.status))) {
        action = 'start';
        reasonCode = 'PREVIOUS_QUALITY_RUNS_TERMINAL';
      } else if (approvedRevisionCoversTerminalImplementation(plan, states, candidates)) {
        action = 'start';
        reasonCode = 'APPROVED_REPLAN_REPLACES_TERMINAL_IMPLEMENTATION';
      } else if (policy.automaticBlockedRunReplacement === true
        && plan.intent.action === 'produce'
        && candidates.every(candidate => candidate.status === 'closed' || blockedCandidate(candidate))
        && candidates.some(blockedCandidate)
        && candidates.every(candidate => candidate.activeLeaseCount === 0 && candidate.activeDispatchCount === 0)
        && candidates.some(candidate => candidate.sourceDigest !== plan.run.sourceDigest)) {
        action = 'supersede-and-start';
        reasonCode = 'BLOCKED_RUN_SOURCE_REPLANNED';
      } else if (plan.intent.action === 'produce'
        && candidates.every(candidate => candidate.status === 'closed' || failedGateCandidate(candidate))
        && candidates.some(failedGateCandidate)
        && candidates.every(candidate => candidate.activeLeaseCount === 0 && candidate.activeDispatchCount === 0)
        && candidates.some(candidate => candidate.sourceDigest !== plan.run.sourceDigest)) {
        action = 'supersede-and-start';
        reasonCode = 'GATE_FAILED_RUN_SOURCE_REPLANNED';
      } else if (plan.intent.action === 'prerelease'
        && candidates.every(candidate => ['closed', 'all-remaining-blocked'].includes(candidate.status))
        && candidates.some(candidate => candidate.status === 'all-remaining-blocked')
        && candidates.every(candidate => candidate.activeLeaseCount === 0 && candidate.activeDispatchCount === 0)
        && candidates.some(candidate => {
          if (candidate.sourceDigest !== plan.run.sourceDigest) return true;
          const priorState = states.find(item => item.runId === candidate.runId);
          return Boolean(priorState?.metadata?.projectDescriptorDigest && plan.project?.descriptorDigest
            && priorState.metadata.projectDescriptorDigest !== plan.project.descriptorDigest);
        })) {
        action = 'supersede-and-start';
        reasonCode = 'BLOCKED_RUN_SOURCE_REPLANNED';
      } else if (candidates.some(candidate => candidate.status !== 'closed')) {
        action = 'block';
        selectedRunId = null;
        reasonCode = 'EXISTING_RUN_REQUIRES_INTERNAL_CONTINUATION';
        blockers = candidates.filter(candidate => candidate.status !== 'closed').map(candidate => ({ code: reasonCode, message: 'An unfinished Run must be continued internally; a new lifecycle command cannot replace it.', runId: candidate.runId }));
      } else {
        action = 'supersede-and-start';
        reasonCode = 'INCOMPATIBLE_RUNS_SAFE_TO_SUPERSEDE';
      }
    }
  }

  if (action === 'ordinary-resume' && policy.automaticOrdinaryResume === false) {
    action = 'block';
    selectedRunId = null;
    reasonCode = 'ORDINARY_RESUME_POLICY_DENIED';
    blockers = [{ code: reasonCode, message: 'Project recovery policy denies automatic ordinary resume.' }];
  } else if ((['reattach', 'supersede-and-start'].includes(action)
    || reasonCode === 'APPROVED_REPLAN_REPLACES_TERMINAL_IMPLEMENTATION') && policy.automaticLineageResolution === false) {
    action = 'block';
    selectedRunId = null;
    reasonCode = 'AUTOMATIC_LINEAGE_POLICY_DENIED';
    blockers = [{ code: reasonCode, message: 'Project recovery policy denies automatic Run lineage resolution.' }];
  }

  const body = {
    protocolVersion: '1.0',
    kind: 'run-lineage-resolution',
    projectId: plan.project.id,
    logicalTaskKey: plan.logicalTaskKey,
    planDigest: plan.planDigest,
    plannedRunId: plan.run.runId,
    selectedRunId,
    lineageRevision: currentLineage?.revision ?? 0,
    activeLineageRunId: currentLineage?.activeRunId ?? null,
    action,
    reasonCode,
    candidates,
    expectedRevisions,
    ...(blockers.length ? { blockers } : {}),
    createdAt,
    expiresAt: new Date(Date.parse(createdAt) + ttlMs).toISOString(),
  };
  return sealResolution(body);
};

export const verifyRunLineageResolution = (input, { plan, states, currentLineage = null, now = () => new Date().toISOString() }) => {
  const resolution = validateRunLineageResolution(input);
  assert(resolution.projectId === plan.project.id && resolution.logicalTaskKey === plan.logicalTaskKey && resolution.planDigest === plan.planDigest && resolution.plannedRunId === plan.run.runId, 'RUN_LINEAGE_RESOLUTION_PLAN_MISMATCH', 'Run Lineage Resolution belongs to another Lifecycle Plan.');
  assert(Date.parse(resolution.expiresAt) > Date.parse(typeof now === 'function' ? now() : now), 'RUN_LINEAGE_RESOLUTION_EXPIRED', 'Run Lineage Resolution has expired.');
  assert(resolution.lineageRevision === (currentLineage?.revision ?? 0) && resolution.activeLineageRunId === (currentLineage?.activeRunId ?? null), 'RUN_LINEAGE_RESOLUTION_STALE', 'Run Lineage Authority changed after lineage resolution.');
  const current = new Map(states.map(state => [state.runId, state]));
  const currentCandidateIds = states.filter(state => state.status !== 'superseded' && belongsToLogicalTask(state, plan)).map(state => state.runId).sort();
  assert(digestJson(currentCandidateIds) === digestJson(resolution.candidates.map(candidate => candidate.runId).sort()), 'RUN_LINEAGE_RESOLUTION_STALE', 'The logical Run candidate set changed after lineage resolution.');
  for (const candidate of resolution.candidates) {
    const state = current.get(candidate.runId);
    assert(state && state.revision === candidate.revision && state.authorityDigest === candidate.authorityDigest, 'RUN_LINEAGE_RESOLUTION_STALE', 'Run Authority changed after lineage resolution.', { runId: candidate.runId });
  }
  return resolution;
};

/** A readiness report can be fresh at startup while the verified history read
 * takes longer than its lineage window. Re-issue the same decision from that
 * history only when its authority, selected action, and transport still match. */
export const resolveRunLineageForStart = (input, { readinessAcceptedAt, ...observed }) => {
  try {
    return verifyRunLineageResolution(input, observed);
  } catch (error) {
    if (error.code === 'RUN_LINEAGE_RESOLUTION_STALE') return resolveRunLineage(observed);
    if (error.code !== 'RUN_LINEAGE_RESOLUTION_EXPIRED') throw error;
    const previous = verifyRunLineageResolution(input, { ...observed, now: readinessAcceptedAt });
    const current = resolveRunLineage(observed);
    assert(runLineageResolutionIdentity(previous) === runLineageResolutionIdentity(current),
      'EXECUTION_READINESS_AUTHORITY_CHANGED', 'Run lineage or transport changed while checking history for startup.');
    return current;
  }
};

export class RunLineageStore {
  constructor({ root, controlRoot, now = () => new Date().toISOString() }) {
    this.root = assertHarnessWritePath(root, 'Run lineage root', controlRoot);
    this.controlRoot = controlRoot;
    this.now = now;
  }

  file(projectId, logicalTaskKey) {
    return resolve(this.root, 'lineages', safeSegment(projectId, 'projectId'), `${safeSegment(logicalTaskKey, 'logicalTaskKey')}.json`);
  }

  async read(projectId, logicalTaskKey, { required = false } = {}) {
    const value = await readJson(this.file(projectId, logicalTaskKey), null);
    if (!value && required) assert(false, 'RUN_LINEAGE_NOT_FOUND', 'Run Lineage Authority was not found.');
    return value ? validateRunLineage(value) : null;
  }

  async activate({ projectId, logicalTaskKey, activeRunId, planDigest, resolutionDigest }, { expectedRevision = 0, commandId }) {
    assert(commandId, 'COMMAND_ID_REQUIRED', 'Run lineage activation requires a command ID.');
    const file = this.file(projectId, logicalTaskKey);
    return withDirectoryLock(`${file}.lock`, async () => {
      const current = await this.read(projectId, logicalTaskKey);
      const payload = { projectId, logicalTaskKey, activeRunId, planDigest, resolutionDigest };
      const payloadDigest = digestJson(payload);
      const prior = current?.commands?.[commandId];
      if (prior) {
        assert(prior.payloadDigest === payloadDigest, 'COMMAND_ID_REUSED', 'The lineage command ID was reused with different input.');
        return { lineage: current, receipt: prior, reused: true };
      }
      assert((current?.revision ?? 0) === expectedRevision, 'RUN_LINEAGE_REVISION_CONFLICT', 'Run Lineage Authority changed before activation.', { expected: expectedRevision, actual: current?.revision ?? 0 });
      const at = this.now();
      const revision = expectedRevision + 1;
      const history = [...(current?.history ?? [])];
      if (current?.activeRunId && current.activeRunId !== activeRunId) history.push({ runId: current.activeRunId, planDigest: current.planDigest, supersededAt: at, resolutionDigest });
      const receipt = { commandId, payloadDigest, revision, committedAt: at, result: { activeRunId, planDigest, resolutionDigest } };
      const body = {
        protocolVersion: '1.0', kind: 'run-lineage', projectId, logicalTaskKey, revision, activeRunId, planDigest, resolutionDigest,
        history, commands: { ...(current?.commands ?? {}), [commandId]: receipt }, createdAt: current?.createdAt ?? at, updatedAt: at,
      };
      const lineage = validateRunLineage({ ...body, authorityDigest: runLineageAuthorityDigest(body) });
      await atomicWriteJson(file, lineage, { root: this.root });
      return { lineage, receipt, reused: false };
    }, { root: this.root });
  }

  async assertActive(projectId, logicalTaskKey, runId) {
    const lineage = await this.read(projectId, logicalTaskKey, { required: true });
    assert(lineage.activeRunId === runId, 'RUN_LINEAGE_NOT_ACTIVE', `Run ${runId} is not the active Run for its logical task.`, { activeRunId: lineage.activeRunId });
    return lineage;
  }
}
