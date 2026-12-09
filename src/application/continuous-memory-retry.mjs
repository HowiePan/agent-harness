import { digestJson } from '../common/canonical.mjs';
import { continuousConfigurationDelta, continuousPolicy, executionBudgetBlocked } from '../common/continuous-execution.mjs';
import { featureContractDigest } from '../common/interruption-contract.mjs';
import { submissionAttempt } from '../kernel/attempt-budget.mjs';
import { readCommittedAgentResult } from '../kernel/diagnostic-result-rejection.mjs';
import { readVerifiedRunRecord } from './authority-history-reader.mjs';
import { readContinuousConfigurationBridge } from './continuous-policy-migration.mjs';

/** Reopen one reachable environment blocker after its authorized memory policy changed. */
export async function inspectRecoveredContinuousMemoryRetry({ state, project, authorityStore, evidenceStore }) {
  const transfer = state.metadata?.completionCarryover;
  if (!transfer?.priorRunId || state.metadata?.operatorStop?.requested
    || state.metadata.commandIntent?.action !== 'implement'
    || state.leases.some(lease => ['requested', 'active'].includes(lease.status))
    || state.dispatches.some(dispatch => ['requested', 'assigned', 'bound'].includes(dispatch.status))) return null;

  const candidates = state.features.filter(feature => feature.state === 'blocked' && feature.blocker?.kind === 'environment'
    && feature.metadata?.stage === 'implementation' && !executionBudgetBlocked(state, feature)
    && feature.dependsOn.every(id => state.features.some(parent => parent.id === id && parent.state === 'completed')));
  if (candidates.length !== 1) return null;
  const [feature] = candidates;
  if (state.dispatches.some(dispatch => dispatch.featureId === feature.id)) return null;

  const prior = await readVerifiedRunRecord(authorityStore, state.projectId, transfer.priorRunId);
  const claim = prior.metadata?.continuousConfigurationRebase;
  if (!claim || prior.status !== 'superseded' || prior.authorityDigest !== transfer.priorAuthorityDigest
    || prior.metadata.supersededByRunId !== state.runId
    || prior.metadata.supersedePlanDigest !== state.metadata.lifecyclePlanDigest
    || prior.metadata.completionCarryover?.plan?.carryoverDigest !== transfer.carryoverDigest
    || prior.sourceDigest !== state.sourceDigest || claim.toSourceDigest !== state.sourceDigest) return null;

  const reason = `continuous-memory-recovery:${claim.evidenceRef}. Retry the original verification with the newly bound memory policy.`;
  if (state.events.some(event => event.type === 'feature.reopened' && event.featureId === feature.id && event.reason === reason)) return null;

  const original = prior.features.find(item => item.id === feature.id);
  const submission = prior.submissions.findLast(item => item.featureId === feature.id && !item.supersededAt);
  if (!submission) return null;
  const attempt = submissionAttempt(state, feature, submission);
  const recordedAttempt = attempt?.records?.at(-1);
  if (original?.state !== 'blocked' || featureContractDigest(feature) !== featureContractDigest(original)
    || original.submissionId !== submission?.submissionId || feature.submissionId !== submission.submissionId
    || submission.outputSourceDigest !== claim.fromSourceDigest
    || submission.result.status !== 'blocked' || !['environment', 'environment-blocker'].includes(submission.result.failureClass)
    || digestJson(submission.result.blocker) !== digestJson(feature.blocker) || attempt?.exhausted
    || recordedAttempt?.submissionId !== submission.submissionId || recordedAttempt.dispatchId !== submission.dispatchId) return null;

  const proof = JSON.parse((await evidenceStore.read(claim.evidenceRef)).bytes.toString('utf8'));
  const baseline = JSON.parse((await evidenceStore.read(proof.baselineRef)).bytes.toString('utf8'));
  const change = continuousConfigurationDelta(baseline.configText, proof.configurationText);
  if (change.action !== 'increase-continuous-execution-memory'
    || digestJson(change.policy) !== digestJson(continuousPolicy(state))
    || digestJson(change.policy) !== digestJson(project.policy?.continuousExecution ?? null)) return null;
  await readContinuousConfigurationBridge({ origin: prior, evidenceStore, currentSnapshot: proof.snapshot,
    workspaceRoot: project.workspace.root });
  const receipts = await Promise.all(submission.evidenceRefs.map(evidenceRef =>
    readCommittedAgentResult({ state: prior, submission, evidenceRef, evidenceStore, authorityStore })));
  if (!receipts.some(Boolean)) return null;

  return { kind: 'continuous-memory-recovery', featureId: feature.id, sourceDigest: state.sourceDigest,
    submissionId: submission.submissionId, submissionDigest: submission.submissionDigest, evidenceRef: claim.evidenceRef, reason };
}
