import { assert } from '../common/errors.mjs';
import { digestJson } from '../common/canonical.mjs';
import { completionCarryoverDigest, verifyCompletionCarryover } from '../kernel/completion-carryover.mjs';
import { validateLifecycleCommandPlan } from './lifecycle-command-plan.mjs';

/** A sealed recovery claim is unfinished work, even before its Run is created. */
export function pendingImplementationReplacement(state, states) {
  const carried = state.metadata?.completionCarryover;
  if (state.status !== 'superseded' || state.metadata?.commandIntent?.action !== 'implement'
    || !/^development-h[234]-recovery:[a-f0-9]{64}$/.test(state.metadata?.supersededReason ?? '')
    || !carried?.plan || states.some(row => row.runId === state.metadata.supersededByRunId)) return null;
  assert(carried.plan.carryoverDigest === completionCarryoverDigest(carried.plan)
    && carried.plan.replacementRunId === state.metadata.supersededByRunId
    && carried.plan.replacementPlanDigest === state.metadata.supersedePlanDigest
    && carried.replacementPlan?.planDigest === state.metadata.supersedePlanDigest
    && state.metadata.approvedPlan?.typedPlan,
  'PLAN_REVISION_PENDING_REPLACEMENT_INVALID', 'The retired implementation has an invalid unstarted replacement claim.');
  return { replacementRunId: state.metadata.supersededByRunId, planDigest: state.metadata.supersedePlanDigest,
    carryoverDigest: carried.plan.carryoverDigest };
}

export async function verifyPendingImplementationRevision({ state, identity, authorityStore, evidenceStore }) {
  const target = await authorityStore.read(state.projectId, identity.replacementRunId, { required: false });
  assert(!target && digestJson(pendingImplementationReplacement(state, [])) === digestJson(identity),
    'PLAN_REVISION_PENDING_REPLACEMENT_CHANGED', 'The prepared implementation replacement started or changed.');
  const carried = state.metadata.completionCarryover;
  const sealed = validateLifecycleCommandPlan(carried.replacementPlan);
  assert(sealed.workflow.artifactDigest === carried.plan.replacementWorkflowDigest
    && sealed.run.runId === identity.replacementRunId && sealed.run.sourceDigest === state.sourceDigest
    && sealed.planDigest === identity.planDigest,
    'PLAN_REVISION_PENDING_REPLACEMENT_INVALID', 'The prepared Workflow differs from its carry-over proof.');
  const features = state.features.map(feature => feature.metadata?.stage === 'implementation'
    ? { ...feature, metadata: { ...feature.metadata, workflow: { ...feature.metadata.workflow,
      artifactDigest: sealed.workflow.artifactDigest } } } : feature);
  await verifyCompletionCarryover({ plan: carried.plan, prior: state, replacementFeatures: features,
    authorityStore, evidenceStore });
}
