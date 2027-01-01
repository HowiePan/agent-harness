import { readdir } from 'node:fs/promises';
import { readVerifiedRunHistory, readVerifiedRunRecord } from './authority-history-reader.mjs';
import { resolve } from 'node:path';
import { assert } from '../common/errors.mjs';
import { captureWorkspace, diffWorkspaceSnapshots } from '../common/workspace-snapshot.mjs';
import { digestJson, withoutKeys } from '../common/canonical.mjs';
import { readJson } from '../kernel/atomic-io.mjs';
import { verifyDevelopmentSourceManifest } from './development-source.mjs';
import { developmentPatchReceiptDigest } from './development-patch.mjs';
import { createLocalDevelopmentInvocation } from './local-development-invocation.mjs';
import { loadProjectHarnessConfig } from './project-initialization.mjs';
import { createHarness } from './harness.mjs';
import { ExtensionRegistry } from '../platform/extensions/registry.mjs';
import { listAllVisibleHostEffects, readHostNativeObservation } from './visible-host-effect-journal.mjs';
import { validateBusinessResult } from '../platform/execution/result-contract.mjs';
import { prepareDevelopmentCoordinationReview,reviewDevelopmentCoordination,rebindDevelopmentCoordinationReview } from './development-coordination-review.mjs';
import { expandApprovedImplementation } from '../flows/delivery-lifecycle/approved-implementation.mjs';
import { createCompletionCarryoverPlan, verifyCompletionCarryover } from '../kernel/completion-carryover.mjs';

/** Core distinguishes committed work from inherited audit context. Absence of
 * transferable work needs no completion claim; every integrity error still fails. */
export const optionalImplementationCarryoverPlan = input => {
  try { return createCompletionCarryoverPlan(input); }
  catch(error){if(error.code==='CARRYOVER_NO_COMPLETIONS')return null;throw error;}
};
import { assertPlanningReplacementScope, developmentRecoveryArguments, isPlanningRecovery } from './development-planning-recovery.mjs';
import { hasUnleasedNativeFence, latestOrdinaryResumeEvent, recoverInterruptedWorkspace, readInterruptedWorkspaceDraft,
  requestedUnleasedImplementation, settledActiveImplementation } from './interrupted-workspace-recovery.mjs';
import { approvedBudgetExtensionProgress, approvedPostPatchBudgetProgress } from './development-budget-migration.mjs';
import { environmentBlockedFeatures, reviewDevelopmentEnvironment } from './development-environment-review.mjs';
import { reviewDevelopmentHostCheck } from './development-host-check-review.mjs';
import { assertDeliveryOutputRejection, inspectDeliveryOutputRejection } from './delivery-output-rejection.mjs';
import { capacityBlockedAmendmentDraft, createAmendmentReviewRecoveryPlan, interruptedAmendmentPlanningDraft,
  interruptedAmendmentReviewDraft, interruptedAmendmentTransportDraft, interruptedLeasedAmendmentDraft,
  recoverableAmendmentPlanningDraft } from './development-amendment-review-recovery.mjs';
import { validateLifecycleCommandPlan } from './lifecycle-command-plan.mjs';
import {inspectPendingConfigurationRebase} from './development-configuration-rebase.mjs';
import { carryInterventions } from '../kernel/intervention.mjs';
import { validateWorkGraph } from '../kernel/work-graph.mjs';
import { projectDescriptorInput } from '../platform/registry/project-contract.mjs';
import { outputBindingRecoveryPrefix, prepareVerificationOutputSourceRecovery, readVerificationOutputSourceRecovery,
  recordVerificationOutputSourceRecovery } from './verification-output-source-recovery.mjs';

const activeLeaseIds = state => state.leases.filter(lease => lease.status === 'active').map(lease => lease.leaseId).sort();
const activeDispatchIds = state => state.dispatches.filter(dispatch => ['requested', 'assigned'].includes(dispatch.status)).map(dispatch => dispatch.dispatchId).sort();

export const hasRejectedPlanReview = state => {
  if (state.status !== 'closure-blocked' || !state.features.some(feature => feature.metadata?.stage === 'plan-review' && feature.state === 'completed')) return false;
  const reviews = state.submissions.filter(submission => state.features.some(feature => feature.id === submission.featureId && feature.metadata?.stage === 'plan-review')
    && submission.result?.status === 'completed');
  return reviews.at(-1)?.result.outputs?.['plan-review']?.value?.approved === false;
};

export const assertH4QualityRestartable = state => {
  assert(state.metadata?.commandIntent?.action === 'quality'
    && state.status === 'all-remaining-blocked'
    && state.features.some(feature => feature.metadata?.stage === 'quality' && feature.state === 'completed')
    && state.features.some(feature => feature.metadata?.stage === 'quality-repair' && feature.state === 'blocked')
    && state.features.every(feature => ['completed', 'blocked'].includes(feature.state))
    && !state.leases.some(lease => lease.status === 'active')
    && !state.dispatches.some(dispatch => ['requested', 'assigned'].includes(dispatch.status)),
  'DEVELOPMENT_H4_QUALITY_NOT_RESTARTABLE', 'H4 quality restart requires a reviewed, blocked, idle quality Run.');
};

export const selectDevelopmentRecoveryExtension = ({ state, intent, project, installedExtensions }) => {
  const workflow = state.metadata?.workflow;
  assert(workflow?.id === intent.workflowId && state.profile?.id === intent.profileId && state.metadata?.workspace?.root,
    'DEVELOPMENT_RUN_SCOPE_MISMATCH', 'Recovery cannot identify the original Workflow, Profile, and workspace.');
  const matches = installedExtensions.filter(extension => project.extensions?.some(bound => bound.id === extension.id && bound.digest === extension.digest)
    && extension.workflows?.some(item => item.id === intent.workflowId && item.profileId === intent.profileId));
  assert(matches.length === 1, 'DEVELOPMENT_RUN_SCOPE_MISMATCH', 'Recovery cannot uniquely identify the current project-bound Workflow.');
  return matches[0];
};

export const assertDevelopmentRunRecoveryEffects = (state, effects, { allowUnobservedAbsence = false } = {}) => {
  const hostLeases = state.leases.filter(item => item.runtimeReceipt?.hostSpawnReceipt);
  assert(hostLeases.length > 0, 'DEVELOPMENT_RUN_HOST_LEASE_REQUIRED', 'Recovery requires a Lease with a completed Host observation.');
  for (const lease of hostLeases) {
    const dispatch = state.dispatches.find(item => item.dispatchId === lease.dispatchId);
    const spawn = lease.runtimeReceipt?.hostSpawnReceipt;
    const matches = effects.filter(effect => effect.effectId === spawn?.effectId && effect.binding?.projectId === state.projectId
      && effect.binding?.runId === state.runId && effect.binding?.dispatchId === dispatch?.dispatchId);
    assert(matches.length === 1, 'DEVELOPMENT_RUN_HOST_EFFECT_REQUIRED', 'Every active Lease must have one matching Codex Host Effect.', { leaseId: lease.leaseId });
    const effect = matches[0];
    const terminalResult = effect.state === 'settled' && ['result-observed', 'result-rejected'].includes(effect.outcome?.disposition);
    const hasDigests = (...values) => values.every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value));
    const resumedContainment = effect.outcome?.reason === 'preflight-reconciliation'
      && lease.status === 'superseded'
      && state.events.some(event => event.type === 'run.recovered' && event.mode === 'ordinary-resume'
        && event.epoch === lease.epoch && event.generation === lease.generation + 1
        && event.previous?.epoch === lease.epoch && event.previous?.generation === lease.generation);
    const fenced = effect.state === 'contained' && (effect.outcome?.reason === 'development-run-recovery' || resumedContainment) && (
      (effect.outcome.disposition === 'absent-after-interrupt' && effect.outcome.target === lease.agentId
        && hasDigests(effect.outcome.observationRequestDigest, effect.outcome.interruptRequestDigest,
          effect.outcome.interruptResultDigest, effect.outcome.verificationRequestDigest))
      || (effect.outcome.disposition === 'interrupted' && effect.outcome.target === lease.agentId
        && hasDigests(effect.outcome.interruptRequestDigest, effect.outcome.interruptResultDigest,
          effect.outcome.verificationRequestDigest))
      || (effect.outcome.disposition === 'already-terminal' && effect.outcome.observedAgentName === lease.agentId
        && hasDigests(effect.outcome.observationRequestDigest)));
    assert((terminalResult || fenced)
      && effect.canonicalAgentName === lease.agentId && effect.nativeTaskName === spawn.nativeTaskName
      && effect.binding.packetDigest === dispatch.packetDigest
      && effect.binding.promptDigest === lease.runtimeReceipt?.prompt?.promptDigest
      && effect.sessionId === spawn.sessionId && effect.requestDigest === spawn.requestDigest,
    'DEVELOPMENT_RUN_HOST_EFFECT_UNSETTLED', 'The active Lease has no terminal result or identity-bound native absence fence.', { leaseId: lease.leaseId, effectId: effect.effectId });
  }
  const planningDispatch = interruptedAmendmentPlanningDraft(state)?.transport;
  const unleasedDispatches = (state.dispatches ?? []).filter(dispatch => dispatch.status === 'requested'
    && !state.leases.some(lease => lease.dispatchId === dispatch.dispatchId));
  if (planningDispatch && !unleasedDispatches.some(dispatch => dispatch.dispatchId === planningDispatch.dispatchId))
    unleasedDispatches.push(planningDispatch);
  for (const transport of unleasedDispatches) {
    const bound = effects.filter(effect => effect.binding?.projectId === state.projectId
      && effect.binding?.runId === state.runId && effect.binding?.dispatchId === transport.dispatchId);
    if (!bound.length && transport.dispatchId !== planningDispatch?.dispatchId) continue;
    const effect = bound[0];
    assert(bound.length === 1 && effect.binding.packetDigest === transport.packetDigest,
    'DEVELOPMENT_RUN_HOST_EFFECT_REQUIRED', 'Interrupted dispatch requires its unique packet-bound Host Effect.');
    const allowUnobservedForDispatch = (allowUnobservedAbsence
      && transport.dispatchId === requestedUnleasedImplementation(state)?.dispatchId)
      || (effect.contract?.id === 'antigravity-subagent-native'
        && effect.state === 'contained'
        && effect.nativeTaskName === null && effect.nativeResult === null
        && effect.outcome?.disposition === 'not-observed'
        && ['development-run-recovery-unleased', 'preflight-reconciliation'].includes(effect.outcome?.reason));
    assert(hasUnleasedNativeFence(effect, { allowUnobservedAbsence: allowUnobservedForDispatch }),
    'DEVELOPMENT_RUN_HOST_EFFECT_PENDING', 'The unleased Agent needs a verified native fence.', { effectId: effect.effectId });
  }
  assert(!effects.some(effect => effect.binding?.projectId === state.projectId && effect.binding?.runId === state.runId
    && !['settled', 'contained'].includes(effect.state)), 'DEVELOPMENT_RUN_HOST_EFFECT_PENDING', 'A Codex Host Effect for this Run is unresolved.');
};

export const terminalFailureProgress = async (run, state, evidenceStore) => {
  if (run.activeLeaseIds?.length !== 1 || run.activeDispatchIds?.length !== 1
    || state.revision !== run.revision + 3 || state.sourceDigest === null) return false;
  // A transaction may emit several events. Its Authority revision is not an
  // event sequence; new patch receipts pin both independent counters.
  const priorSequence = run.eventSequence ?? run.revision;
  const events = state.events.filter(event => event.sequence > priorSequence);
  if (events.length !== 3 || !events.every((event, index) => event.sequence === priorSequence + index + 1)
    || events[0].type !== 'lease.heartbeat'
    || events[0].progress !== 'terminal-failure-recovery'
    || events[1].type !== 'lease.heartbeat' || events[1].progress !== 'terminal-result-observed'
    || events[2].type !== 'submission.committed' || events[2].status !== 'blocked'
    || events[0].leaseId !== run.activeLeaseIds[0] || events[1].leaseId !== run.activeLeaseIds[0]) return false;
  const submission = state.submissions.find(item => item.submissionId === events[2].submissionId);
  const feature = state.features.find(item => item.id === submission?.featureId);
  const lease = state.leases.find(item => item.leaseId === submission?.leaseId);
  const dispatch = state.dispatches.find(item => item.dispatchId === submission?.dispatchId);
  if (!submission || submission.leaseId !== run.activeLeaseIds[0]
    || submission.dispatchId !== run.activeDispatchIds[0]
    || submission.featureId !== events[2].featureId || feature?.metadata?.stage !== 'implementation'
    || lease?.agentId !== submission.agentId || dispatch?.packetDigest !== lease?.packetDigest
    || !['failed', 'blocked'].includes(submission.result?.status)
    || !Array.isArray(submission.changedFiles) || submission.outputSourceDigest !== state.sourceDigest
    || (submission.changedFiles.length === 0) !== (submission.inputSourceDigest === state.sourceDigest)
    || submission.submissionDigest !== digestJson(withoutKeys(submission, ['submissionDigest']))
    || submission.evidenceRefs?.length !== 1) return false;
  const evidence = await evidenceStore.read(submission.evidenceRefs[0]);
  const record = JSON.parse(evidence.bytes.toString('utf8'));
  const terminal = record.runtimeEvidence?.hostTerminalFailure;
  const hostResult = record.runtimeEvidence?.hostResultReceipt;
  if (!terminal && submission.changedFiles.length > 0 && submission.result.status === 'blocked' && !record.runtimeEvidence?.resultRejection) {
    return evidence.metadata.projectId === state.projectId && evidence.metadata.runId === state.runId
      && evidence.metadata.featureId === submission.featureId && evidence.metadata.dispatchId === submission.dispatchId
      && record.inputSourceDigest === submission.inputSourceDigest
      && record.outputSourceDigest === submission.outputSourceDigest
      && digestJson(record.result) === digestJson(submission.result)
      && digestJson(submission.result.changedFiles) === digestJson(submission.changedFiles)
      && hostResult?.provider === 'codex-host' && hostResult.operation === 'result'
      && hostResult.agentId === submission.agentId && hostResult.dispatchId === submission.dispatchId
      && hostResult.effectId === lease.runtimeReceipt?.hostSpawnReceipt?.effectId
      && hostResult.resultDigest === digestJson(submission.result)
      && /^[a-f0-9]{64}$/.test(hostResult.observationRequestDigest ?? '')
      && !hostResult.terminalFailureDigest && !hostResult.rejectionDigest;
  }
  const { receiptDigest, ...body } = terminal ?? {};
  if (submission.changedFiles.length === 0 && (terminal?.version !== '1.0'
    || !/^[a-f0-9]{64}$/.test(terminal.nativeStatusDigest ?? '')
    || terminal.resultContractDigest !== lease.runtimeReceipt?.resultContractDigest
    || terminal.observationRequestDigest !== hostResult?.observationRequestDigest
    || hostResult?.provider !== 'codex-host' || hostResult.operation !== 'result'
    || !/^[a-f0-9]{64}$/.test(hostResult.observationRequestDigest ?? '')
    || digestJson(submission.result.changedFiles) !== digestJson(submission.changedFiles))) return false;
  return submission.result.failureClass === 'runtime-provider'
    && submission.result.status === 'failed' && submission.result.blocker?.kind === 'runtime-provider'
    && !record.runtimeEvidence?.resultRejection
    && evidence.metadata.projectId === state.projectId && evidence.metadata.runId === state.runId
    && evidence.metadata.featureId === submission.featureId && evidence.metadata.dispatchId === submission.dispatchId
    && record.inputSourceDigest === submission.inputSourceDigest
    && record.outputSourceDigest === submission.outputSourceDigest
    && digestJson(record.result) === digestJson(submission.result)
    && terminal?.kind === 'host-terminal-failure-receipt' && receiptDigest === digestJson(body)
    && terminal.code === submission.result.blocker?.code
    && terminal.agentId === submission.agentId && terminal.dispatchId === submission.dispatchId
    && terminal.packetDigest === dispatch.packetDigest
    && terminal.promptDigest === lease.runtimeReceipt?.prompt?.promptDigest
    && terminal.resultDigest === digestJson({ ...submission.result, changedFiles: [] })
    && hostResult?.terminalFailureDigest === receiptDigest
    && hostResult.agentId === submission.agentId && hostResult.dispatchId === submission.dispatchId
    && hostResult.effectId === lease.runtimeReceipt?.hostSpawnReceipt?.effectId
    && hostResult.resultDigest === terminal.resultDigest;
};

export const currentPatchReceipt = async (manifest, state, evidenceStore, { allowMissing = false } = {}) => {
  const root = resolve(manifest.dataRoot, 'development', 'patches');
  const entries = await readdir(root, { withFileTypes: true }).catch(error => {
    if (allowMissing && error.code === 'ENOENT') return [];
    throw error;
  });
  const matches = [];
  for (const entry of entries.filter(item => item.isFile() && item.name.endsWith('.json'))) {
    const receipt = await readJson(resolve(root, entry.name));
    if (receipt?.kind !== 'development-patch-receipt' || receipt.manifestDigest !== manifest.manifestDigest) continue;
    assert(receipt.receiptDigest === developmentPatchReceiptDigest(receipt), 'DEVELOPMENT_PATCH_RECEIPT_DIGEST_MISMATCH', 'Development patch Receipt digest is invalid.');
    // A rejected Plan review also needs a new Plan after a corrected H1 template.
    // Its negative decision remains in the retired Run; it cannot grant writes.
    if ((['H2', 'H3'].includes(receipt.level) || (receipt.level === 'H4' && receipt.migrationRunId === state.runId)
      || (receipt.level === 'H1' && hasRejectedPlanReview(state))) && receipt.afterRuntimeDigest === manifest.release.artifactDigest
    ) {
      for (const run of (receipt.affectedRuns ?? []).filter(item => item.projectId === state.projectId && item.runId === state.runId)) {
        const unchanged = run.revision === state.revision
          && digestJson(run.activeLeaseIds ?? []) === digestJson(activeLeaseIds(state))
          && digestJson(run.activeDispatchIds ?? []) === digestJson(activeDispatchIds(state));
        const draft = state.revision === run.revision + 1
          && state.events.at(-1)?.type === 'workspace.interrupted-draft-preserved'
          ? await readInterruptedWorkspaceDraft({ state, evidenceStore,
            controlRoot: manifest.controlRoot, dataRoot: manifest.dataRoot }) : null;
        const sourceRecovery = state.revision === run.revision + 1
          && state.events.at(-1)?.type === 'workspace.verification-output-source-recovered'
          ? await readVerificationOutputSourceRecovery(state, evidenceStore) : null;
        const covered = receipt.budgetExtension ? approvedBudgetExtensionProgress(run, state, receipt)
          : unchanged || draft?.patchReceiptDigest === receipt.receiptDigest
            || (sourceRecovery?.patchReceiptDigest === receipt.receiptDigest && sourceRecovery.authorityDigest === run.authorityDigest
              && sourceRecovery.fromSourceDigest === run.sourceDigest && sourceRecovery.toSourceDigest === state.sourceDigest)
            || approvedPostPatchBudgetProgress(run, state, receipt) || await terminalFailureProgress(run, state, evidenceStore);
        if (covered) { matches.push(receipt); break; }
      }
    }
  }
  if (allowMissing && matches.length === 0) return null;
  assert(matches.length === 1, 'DEVELOPMENT_RUN_PATCH_RECEIPT_REQUIRED', 'Exactly one current H2/H3 patch Receipt, an explicit H4 migration Receipt, or H1 receipt for a rejected Plan review must cover the unchanged Run.');
  return matches[0];
};

export const assessUnacceptedTerminalResult = ({ feature, result, before, after, outputRejection = null, workspaceRoot = null }) => {
  const nativeResult = validateBusinessResult(result, { conversationVisible: true, feature });
  assert(nativeResult.status === 'completed' && before?.digest && after?.digest,
    'DEVELOPMENT_RUN_RETIREMENT_RESULT_MISMATCH', 'Retirement requires a completed result and two source snapshots.');
  const pathWithin = (root, file) => file === root || file.startsWith(`${root.replace(/\/$/, '')}/`);
  const claimedChangedFiles = [...new Set(nativeResult.changedFiles.map(path => String(path).replaceAll('\\', '/')))].sort();
  const rejectedPaths = claimedChangedFiles.filter(path => !feature.allowedPaths.some(root => pathWithin(root, path))
    || feature.forbiddenPaths.some(root => pathWithin(root, path)));
  if (!rejectedPaths.length && outputRejection) assertDeliveryOutputRejection({ feature, rejection: outputRejection, workspaceRoot });
  assert(rejectedPaths.length > 0 || outputRejection, 'DEVELOPMENT_RUN_RETIREMENT_REJECTION_UNVERIFIED',
    'The pinned Feature does not substantiate rejection of the completed result.');
  const changedPaths = diffWorkspaceSnapshots(before, after);
  assert(claimedChangedFiles.every(path => changedPaths.includes(path)),
    'DEVELOPMENT_RUN_RETIREMENT_CLAIM_DRIFT', 'The original result claims a file absent from the current source delta.');
  return { claimedChangedFiles, rejectedPaths, ...(!rejectedPaths.length && outputRejection ? { outputRejection } : {}),
    unclaimedChangedPaths: changedPaths.filter(path => !claimedChangedFiles.includes(path)) };
};

/** Scheduling stores one Run-scoped workspace snapshot; the Dispatch binds it by sourceSnapshotRef. */
export const assertDispatchSourceSnapshotEvidence = ({ evidence, state, dispatch }) => {
  const metadata = evidence.metadata;
  const snapshot = JSON.parse(evidence.bytes.toString('utf8'));
  assert(metadata.ref === dispatch.sourceSnapshotRef
    && metadata.projectId === state.projectId && metadata.runId === state.runId
    && metadata.epoch === dispatch.epoch && metadata.epoch === state.epoch
    && metadata.generation === dispatch.generation && metadata.generation === state.generation
    && metadata.featureId === null && metadata.dispatchId === null
    && metadata.sourceDigest === dispatch.sourceDigest && metadata.sourceDigest === state.sourceDigest
    && metadata.artifactDigest === state.artifactDigest
    && metadata.policyDigest === state.policyDigest
    && metadata.pluginSetDigest === state.pluginSetDigest
    && metadata.labels?.includes('workspace-snapshot')
    && metadata.mediaType === 'application/json'
    && snapshot.protocolVersion === '1.0' && snapshot.root === resolve(state.metadata.workspace.root)
    && Array.isArray(snapshot.files) && snapshot.digest === digestJson(snapshot.files)
    && snapshot.digest === dispatch.sourceDigest,
  'DEVELOPMENT_RUN_RETIREMENT_SOURCE_EVIDENCE_INVALID',
  'The Run-scoped source snapshot does not bind this Dispatch and Authority baseline.');
  return snapshot;
};

export const planningRecoverySnapshots = async ({ state, plan, project, evidenceStore }) => {
  const running = state.features.filter(feature => feature.state === 'running');
  const reviewDraft = interruptedAmendmentReviewDraft(state);
  const transportDraft = interruptedAmendmentTransportDraft(state);
  const partial = recoverableAmendmentPlanningDraft(state);
  const leased = interruptedLeasedAmendmentDraft(state);
  assert(leased || partial || transportDraft || running.length === 1 && (running[0].metadata?.stage === 'version-planning' || running[0].metadata?.stage === 'execution-diagnostic' || reviewDraft),
    'DEVELOPMENT_PLANNING_RECOVERY_DISPATCH_REQUIRED', 'Planning recovery requires exactly one interrupted planning Feature.');
  const feature = partial?.planner ?? (transportDraft ? state.features.find(row => row.metadata?.stage === 'version-planning') : running[0]);
  const dispatches = leased || partial ? [(leased ?? partial).transport] : state.dispatches.filter(dispatch => dispatch.featureId === feature.id
    && dispatch.sourceDigest === state.sourceDigest && dispatch.sourceSnapshotRef);
  assert(dispatches.length === 1, 'DEVELOPMENT_PLANNING_RECOVERY_DISPATCH_REQUIRED',
    'Planning recovery requires the exact interrupted source snapshot.');
  const dispatch = dispatches[0];
  const before = assertDispatchSourceSnapshotEvidence({ evidence: await evidenceStore.read(dispatch.sourceSnapshotRef), state, dispatch });
  const after = await captureWorkspace(state.metadata.workspace.root, { excluded: project.workspace.excluded ?? [] });
  if (reviewDraft) {
    const { verifyBlockedDraftArtifacts } = await import('./plan-amendment-draft-artifacts.mjs');
    await verifyBlockedDraftArtifacts({ drafts: [state], snapshot: after, evidenceStore,
      artifactRoot: state.metadata.planRevision.amendmentScope.artifactRoot });
  }
  assertPlanningReplacementScope({ retired: state, plan, project, before, after });
  return { before, after };
};

export const commitUnacceptedDevelopmentRetirement = async ({ authorityStore, evidenceStore, state, lease, dispatch, feature,
  evidenceRef, patchReceiptDigest, hostReceiptDigest, resultDigest, observedSourceDigest,
  claimedChangedFiles, unclaimedChangedPaths, commandId, now = () => new Date().toISOString() }) => {
  const projectId = state.projectId;
  const runId = state.runId;
  const evidence = await evidenceStore.read(evidenceRef);
  const record = JSON.parse(evidence.bytes.toString('utf8'));
  const outputRejected = record.rejection?.code === 'MANAGED_PATH_LINK_FORBIDDEN';
  if (outputRejected) {
    assertDeliveryOutputRejection({ feature, rejection: record.rejection, workspaceRoot: state.metadata?.workspace?.root });
    assert(digestJson(record.originalResult) === resultDigest,
      'DEVELOPMENT_RUN_RETIREMENT_EVIDENCE_INVALID', 'Output rejection must preserve the unchanged original native result.');
  }
  assert(evidence.metadata.projectId === projectId && evidence.metadata.runId === runId
    && evidence.metadata.epoch === state.epoch && evidence.metadata.generation === state.generation
    && evidence.metadata.featureId === feature.id && evidence.metadata.dispatchId === dispatch.dispatchId
    && evidence.metadata.sourceDigest === state.sourceDigest
    && evidence.metadata.artifactDigest === state.artifactDigest
    && evidence.metadata.policyDigest === state.policyDigest
    && evidence.metadata.pluginSetDigest === state.pluginSetDigest
    && record.kind === 'unaccepted-terminal-result-retirement' && record.version === '1.0'
    && record.priorAuthorityDigest === state.authorityDigest
    && record.patchReceiptDigest === patchReceiptDigest
    && record.hostObservationReceipt?.receiptDigest === hostReceiptDigest
    && record.originalResultDigest === resultDigest
    && record.sourceDelta?.fromSourceDigest === state.sourceDigest
    && record.sourceDelta?.observedSourceDigest === observedSourceDigest
    && digestJson(record.sourceDelta.claimedChangedFiles) === digestJson(claimedChangedFiles)
    && digestJson(record.sourceDelta.unclaimedChangedPaths) === digestJson(unclaimedChangedPaths)
    && (outputRejected || record.rejection?.code === 'FEATURE_PATH_NOT_ALLOWED'
      && record.rejection.rejectedPaths?.length > 0),
  'DEVELOPMENT_RUN_RETIREMENT_EVIDENCE_INVALID', 'Retirement evidence does not bind the current Run, Host result, rejection, and source delta.');
  const outcome = { projectId, priorRunId: runId, evidenceRef, patchReceiptDigest, observedSourceDigest,
    claimedChangedFiles, unclaimedChangedPaths, continuation: 'replan-command-ready' };
  const retired = await authorityStore.transact(projectId, runId,
    { expectedRevision: state.revision, commandId, payload: { ...outcome, priorAuthorityDigest: state.authorityDigest } }, currentState => {
      assert(currentState.authorityDigest === state.authorityDigest && currentState.status === 'running'
        && currentState.leases.some(item => item.leaseId === lease.leaseId && item.status === 'active')
        && currentState.dispatches.some(item => item.dispatchId === dispatch.dispatchId && item.status === 'assigned'),
      'DEVELOPMENT_RUN_RETIREMENT_AUTHORITY_CHANGED', 'Run Authority changed before trusted retirement.');
      const at = now();
      const activeLease = currentState.leases.find(item => item.leaseId === lease.leaseId);
      const activeDispatch = currentState.dispatches.find(item => item.dispatchId === dispatch.dispatchId);
      const activeFeature = currentState.features.find(item => item.id === feature.id);
      activeLease.status = 'superseded'; activeLease.supersededAt = at; activeLease.supersededReason = 'unaccepted-terminal-result';
      activeDispatch.status = 'superseded'; activeDispatch.supersededAt = at; activeDispatch.supersededReason = 'unaccepted-terminal-result';
      activeFeature.state = 'blocked';
      activeFeature.blocker = { kind: 'runtime-contract', code: record.rejection.code,
        summary: outputRejected ? 'Completed Agent result remains unaccepted because a pinned verification output traverses a link.'
          : 'Completed Agent result was rejected by the pinned Feature path contract.' };
      currentState.status = 'failed';
      currentState.evidenceRefs.push(...[evidenceRef].filter(ref => !currentState.evidenceRefs.includes(ref)));
      currentState.metadata = { ...currentState.metadata,
        unacceptedTerminalResult: { dispatchId: dispatch.dispatchId, resultDigest,
          hostReceiptDigest, evidenceRef },
        terminalOutcome: { status: 'failed', reason: 'unaccepted-terminal-result-for-replan',
          evidenceRefs: [evidenceRef], sourceDigest: currentState.sourceDigest, at } };
      currentState.events.push({ sequence: currentState.events.length + 1, type: 'run.failed', at,
        epoch: currentState.epoch, generation: currentState.generation,
        ...structuredClone(currentState.metadata.terminalOutcome) });
      return outcome;
    });
  return { ...outcome, status: retired.state.status, priorRevision: retired.state.revision };
};

/** Preserve a rejected native completion without assigning later workspace edits to its Feature. */
export const retireUnacceptedDevelopmentRun = async ({ manifestFile, runId, commandId, cwd = process.cwd(), onProgress }) => {
  assert(commandId && runId, 'DEVELOPMENT_RUN_RETIREMENT_INPUT_REQUIRED', 'Retirement requires a Run and stable command ID.');
  const { manifest, releaseIdentity } = await verifyDevelopmentSourceManifest(manifestFile);
  await createLocalDevelopmentInvocation({ projectRoot: manifest.projectRoot, configPath: manifest.configPath,
    controlRoot: manifest.controlRoot, dataRoot: manifest.dataRoot, cwd });
  const config = await loadProjectHarnessConfig(manifest.configPath, { projectRoot: manifest.projectRoot });
  const registry = new ExtensionRegistry({ dataRoot: manifest.dataRoot, controlRoot: manifest.controlRoot, developmentMode: true });
  const extensions = await registry.loadInstalled();
  const harness = await createHarness({ controlRoot: manifest.controlRoot, dataRoot: manifest.dataRoot, releaseIdentity,
    extensions, strictProjectIdentity: false, initializeStorage: false });
  const projectId = config.request.binding.projectId;
  const state = await harness.authorityStore.read(projectId, runId);
  if (state.status === 'failed' && state.metadata?.terminalOutcome?.reason === 'unaccepted-terminal-result-for-replan') {
    const prior = state.commands?.[commandId];
    assert(prior?.result?.evidenceRef === state.metadata.unacceptedTerminalResult?.evidenceRef,
      'DEVELOPMENT_RUN_RETIREMENT_ALREADY_DONE', 'This Run was retired under another command.');
    return { ...structuredClone(prior.result), status: state.status, priorRevision: state.revision };
  }
  assert(state.status === 'running' && state.metadata?.commandIntent?.action === 'implement'
    && state.metadata?.lifecycleInvocationId && !state.findings.some(item => item.status !== 'resolved'),
  'DEVELOPMENT_RUN_RETIREMENT_SCOPE_INVALID', 'Only an active implementation Run without open Findings can be retired for a new plan.');
  const activeLeases = state.leases.filter(item => item.status === 'active');
  const activeDispatches = state.dispatches.filter(item => ['requested', 'assigned'].includes(item.status));
  assert(activeLeases.length === 1 && activeDispatches.length === 1
    && activeLeases[0].dispatchId === activeDispatches[0].dispatchId,
  'DEVELOPMENT_RUN_RETIREMENT_EFFECT_SCOPE_INVALID', 'Retirement requires exactly one active bound Lease and Dispatch.');
  const lease = activeLeases[0];
  const dispatch = activeDispatches[0];
  const feature = state.features.find(item => item.id === dispatch.featureId);
  assert(feature?.metadata?.stage === 'implementation' && feature.state === 'running'
    && lease.featureId === feature.id && lease.agentId === lease.runtimeReceipt?.hostSpawnReceipt?.agentId,
  'DEVELOPMENT_RUN_RETIREMENT_FEATURE_MISMATCH', 'The active Feature is not the bound implementation task.');
  const patch = await currentPatchReceipt(manifest, state, harness.evidenceStore);
  assert(['H2', 'H3'].includes(patch.level), 'DEVELOPMENT_RUN_RETIREMENT_PATCH_INVALID', 'Retirement requires a current H2/H3 repair Receipt.');
  const effects = await listAllVisibleHostEffects({ controlRoot: manifest.controlRoot, dataRoot: manifest.dataRoot });
  assertDevelopmentRunRecoveryEffects(state, effects);
  const effect = effects.find(item => item.effectId === lease.runtimeReceipt.hostSpawnReceipt.effectId);
  assert(effect?.state === 'settled' && effect.outcome?.disposition === 'result-observed'
    && effect.sessionId === lease.runtimeReceipt.hostSpawnReceipt.sessionId
    && effect.canonicalAgentName === lease.agentId && effect.binding?.dispatchId === dispatch.dispatchId,
  'DEVELOPMENT_RUN_RETIREMENT_HOST_UNVERIFIED', 'The original Agent completion is not bound to this active Lease.');
  // The original Host receipt and JSONL must agree byte-for-byte. A later chat
  // summary or a fresh native observation cannot substitute for that observation.
  const observed = await readHostNativeObservation({ controlRoot: manifest.controlRoot, dataRoot: manifest.dataRoot,
    effect, expectedCwd: state.metadata.workspace.root, agentId: lease.agentId });
  assert(digestJson(observed.result) === effect.outcome.resultDigest,
  'DEVELOPMENT_RUN_RETIREMENT_RESULT_MISMATCH', 'The original completed Agent result differs from the settled Host Effect.');
  const sourceEvidence = await harness.evidenceStore.read(dispatch.sourceSnapshotRef);
  const before = assertDispatchSourceSnapshotEvidence({ evidence: sourceEvidence, state, dispatch });
  const project = await harness.projectRegistry.get(projectId);
  const workspaceRoot = state.metadata.workspace.root;
  const after = await captureWorkspace(workspaceRoot, { excluded: project.workspace.excluded ?? [] });
  let assessment;
  try { assessment = assessUnacceptedTerminalResult({ feature, result: observed.result, before, after }); }
  catch (error) {
    if (error.code !== 'DEVELOPMENT_RUN_RETIREMENT_REJECTION_UNVERIFIED') throw error;
    const outputRejection = await inspectDeliveryOutputRejection({ feature, workspaceRoot, onProgress });
    assessment = assessUnacceptedTerminalResult({ feature, result: observed.result, before, after, outputRejection, workspaceRoot });
  }
  const { claimedChangedFiles, rejectedPaths, unclaimedChangedPaths } = assessment;
  const evidence = await harness.evidenceStore.put({
    kind: 'unaccepted-terminal-result-retirement', version: '1.0',
    priorAuthorityDigest: state.authorityDigest, patchReceiptDigest: patch.receiptDigest,
    hostEffectDigest: effect.effectDigest, hostObservationReceipt: observed.receipt,
    originalResult: observed.result, originalResultDigest: effect.outcome.resultDigest,
    rejection: assessment.outputRejection ?? { code: 'FEATURE_PATH_NOT_ALLOWED', rejectedPaths },
    sourceDelta: { fromSourceDigest: before.digest, observedSourceDigest: after.digest,
      observedSnapshot: after,
      claimedChangedFiles, unclaimedChangedPaths, attribution: 'unaccepted-agent-claim-and-unattributed-later-changes' },
  }, { mediaType: 'application/json', projectId, runId, epoch: state.epoch, generation: state.generation,
    featureId: feature.id, dispatchId: dispatch.dispatchId, sourceDigest: dispatch.sourceDigest,
    artifactDigest: state.artifactDigest, policyDigest: state.policyDigest, pluginSetDigest: state.pluginSetDigest,
    createdAt: observed.receipt.observedAt, labels: ['unaccepted-result', 'run-retirement'] });
  const current = await captureWorkspace(workspaceRoot, { excluded: project.workspace.excluded ?? [] });
  assert(current.digest === after.digest, 'DEVELOPMENT_RUN_RETIREMENT_SOURCE_DRIFT', 'Project source changed during retirement verification.');
  return commitUnacceptedDevelopmentRetirement({ authorityStore: harness.authorityStore, evidenceStore: harness.evidenceStore,
    state, lease, dispatch,
    feature, evidenceRef: evidence.ref, patchReceiptDigest: patch.receiptDigest,
    hostReceiptDigest: observed.receipt.receiptDigest, resultDigest: effect.outcome.resultDigest,
    observedSourceDigest: after.digest, claimedChangedFiles, unclaimedChangedPaths, commandId });
};

/** Retire a stopped source-link Run only after its Host effects and replacement Plan are verified. */
export const recoverDevelopmentRun = async ({ manifestFile, runId, commandId, cwd = process.cwd(),
  environmentReview = null, verificationOutputRepair = null, rebindOutputConfiguration = null, onEnvironmentProgress = null }) => {
  assert(commandId && runId, 'DEVELOPMENT_RUN_RECOVERY_INPUT_REQUIRED', 'Development Run recovery requires a Run and command ID.');
  const { manifest, releaseIdentity } = await verifyDevelopmentSourceManifest(manifestFile);
  await createLocalDevelopmentInvocation({ projectRoot: manifest.projectRoot, configPath: manifest.configPath,
    controlRoot: manifest.controlRoot, dataRoot: manifest.dataRoot, cwd });
  const config = await loadProjectHarnessConfig(manifest.configPath, { projectRoot: manifest.projectRoot });
  const registry = new ExtensionRegistry({ dataRoot: manifest.dataRoot, controlRoot: manifest.controlRoot, developmentMode: true });
  const installedExtensions = await registry.loadInstalled();
  const harness = await createHarness({ controlRoot: manifest.controlRoot, dataRoot: manifest.dataRoot, releaseIdentity,
    extensions: installedExtensions, strictProjectIdentity: false, initializeStorage: false });
  const projectId = config.request.binding.projectId;
  let state = await harness.authorityStore.read(projectId, runId);
  assert(state.status !== 'closed' && state.status !== 'superseded' && state.metadata?.lifecycleInvocationId,
    'DEVELOPMENT_RUN_NOT_RECOVERABLE', 'Only an unfinished, lifecycle-owned Run can be retired by source-link recovery.');
  const allowConfigurationOnly = verificationOutputRepair?.kind === 'verification-output-source-recovery' && !environmentReview;
  const receipt = await currentPatchReceipt(manifest, state, harness.evidenceStore, { allowMissing: allowConfigurationOnly });
  const intent = state.metadata.commandIntent;
  assert(intent?.action && intent?.target && intent?.workflowId && intent?.profileId && intent?.preset,
    'DEVELOPMENT_RUN_INTENT_REQUIRED', 'Recovery requires the original lifecycle command intent.');
  assert(!intent.workflowInput, 'DEVELOPMENT_RUN_WORKFLOW_INPUT_UNSUPPORTED', 'Recovery cannot recompile a pinned Workflow input without a new source capture.');
  let project = await harness.projectRegistry.get(projectId);
  const configurationBinding = receipt ? null : { projectId, artifactDigest: releaseIdentity.artifactDigest,
    workspaceRoot: config.request.binding.workspaceRoot, configDigest: config.configDigest };
  const requestedProject = configurationBinding ? { ...project, policy: { ...project.policy,
    verificationOutputBindings: config.request.project.input.verificationOutputBindings } } : project;
  const recordedConfiguration = configurationBinding && state.metadata.verificationOutputSourceRecovery
    ? await readVerificationOutputSourceRecovery(state, harness.evidenceStore) : null;
  const sourceRecovery = verificationOutputRepair && !state.metadata.verificationOutputSourceRecovery
    ? await prepareVerificationOutputSourceRecovery({ state, project: requestedProject, receipt, configurationBinding, request: verificationOutputRepair,
      evidenceStore: harness.evidenceStore, authorityStore: harness.authorityStore, lineageStore: harness.lineageStore }) : null;
  const configurationReceiptDigest = sourceRecovery?.configurationReceiptDigest ?? recordedConfiguration?.configurationReceiptDigest;
  const recoveryDigest = receipt?.receiptDigest ?? configurationReceiptDigest;
  if (configurationBinding) {
    assert(configurationReceiptDigest && state.artifactDigest === project.harness.artifactDigest,
      'VERIFICATION_OUTPUT_SOURCE_RECOVERY_INVALID', 'Configuration-only recovery must use the original bound Harness artifact.');
    if (sourceRecovery) {
      await verifyRecoveryHostEffects(manifest, state, onEnvironmentProgress);
      assert(rebindOutputConfiguration, 'VERIFICATION_OUTPUT_SOURCE_RECOVERY_INVALID', 'Configuration-only recovery requires the project rebind entry.');
      const unchanged = await harness.authorityStore.read(projectId, runId);
      assert(unchanged.authorityDigest === state.authorityDigest,
        'VERIFICATION_OUTPUT_SOURCE_RECOVERY_INVALID', 'Implementation Authority changed before the configuration rebind.');
      await rebindOutputConfiguration({ manifest, releaseIdentity, project, configDigest: configurationBinding.configDigest });
      project = await harness.projectRegistry.get(projectId);
    }
    assert(digestJson(projectDescriptorInput(project)) === digestJson(projectDescriptorInput(requestedProject)),
    'VERIFICATION_OUTPUT_SOURCE_RECOVERY_INVALID', 'The project rebind must preserve the exact workspace and apply only the verified output policy.');
  }
  assert(!sourceRecovery || !environmentReview, 'VERIFICATION_OUTPUT_SOURCE_RECOVERY_INVALID',
    'Output binding maintenance requires its own recovery operation.');
  const unleased = receipt && !sourceRecovery && !environmentReview && ['H2', 'H3'].includes(receipt.level)
    && Boolean(requestedUnleasedImplementation(state));
  const settledActive = receipt && !sourceRecovery && !environmentReview && !unleased && ['H2', 'H3'].includes(receipt.level)
    && Boolean(settledActiveImplementation(state));
  if (state.metadata.commandIntent.action === 'implement'
    && receipt && (unleased || settledActive || latestOrdinaryResumeEvent(state)))
    state = await recoverInterruptedWorkspace({ state, project, authorityStore: harness.authorityStore,
    evidenceStore: harness.evidenceStore, controlRoot: manifest.controlRoot, dataRoot: manifest.dataRoot,
    commandId: `${commandId}.interrupted-source`, patchReceiptDigest: receipt.receiptDigest, unleased, settledActive });
  const extension = selectDevelopmentRecoveryExtension({ state, intent, project, installedExtensions });
  if(environmentReview?.kind==='delivery-coordination-review') {
    onEnvironmentProgress?.({phase:'coordination-input-preflight',status:'checking',runId});
    await prepareDevelopmentCoordinationReview({state,project,review:environmentReview,authorityStore:harness.authorityStore,evidenceStore:harness.evidenceStore});
    onEnvironmentProgress?.({phase:'coordination-input-preflight',status:'verified',runId});
  }
  if (capacityBlockedAmendmentDraft(state)) {
    assert(receipt && ['H2', 'H3'].includes(receipt.level) && receipt.changes?.some(row =>
      row.path === 'src/flows/delivery-lifecycle/plan-amendment.mjs'),
    'DEVELOPMENT_AMENDMENT_CAPACITY_PATCH_REQUIRED', 'This blocked draft requires a verified amendment materialization patch.');
  }
  const plan = (interruptedLeasedAmendmentDraft(state) || recoverableAmendmentPlanningDraft(state) || interruptedAmendmentReviewDraft(state)
    || interruptedAmendmentTransportDraft(state)) && ['H2', 'H3'].includes(receipt?.level)
    ? await createAmendmentReviewRecoveryPlan({ state, project, extension, releaseIdentity,
      snapshot: await captureWorkspace(state.metadata.workspace.root, { excluded: project.workspace.excluded ?? [] }),
      patchReceiptDigest: receipt.receiptDigest, authorityStore: harness.authorityStore, evidenceStore: harness.evidenceStore,
      executionConstraintDigest: state.metadata.lifecycleExecution.executionConstraintDigest,
      sourceToolBinding: state.metadata.sourceToolBinding ?? null })
    : await harness.createLifecyclePlan({ projectId, extensionId: extension.id, workflowId: intent.workflowId,
      profileId: intent.profileId, action: intent.action, target: intent.target,
      arguments: developmentRecoveryArguments(intent), executionWorkspaceRoot: state.metadata.workspace.root });
  assert(plan.logicalTaskKey === state.metadata.logicalTaskKey && plan.run.runId !== runId && plan.planDigest !== state.metadata.lifecyclePlanDigest,
    'DEVELOPMENT_RUN_REPLACEMENT_INVALID', 'The current source did not produce a distinct Plan for the same logical task.');
  const planningSource = isPlanningRecovery(state)
    ? await planningRecoverySnapshots({ state, plan, project, evidenceStore: harness.evidenceStore }) : null;
  if (receipt?.level === 'H4' && intent.action === 'quality') {
    assertH4QualityRestartable(state);
    const snapshot = await captureWorkspace(state.metadata.workspace.root, { excluded: project.workspace.excluded ?? [] });
    assert(snapshot.digest === state.sourceDigest && plan.run.sourceDigest === state.sourceDigest,
      'DEVELOPMENT_H4_SOURCE_CHANGED', 'H4 quality restart requires the exact authoritative project source.');
    const hostContract = state.leases.find(lease => lease.runtimeReceipt?.hostSpawnReceipt)?.runtimeReceipt.hostSpawnReceipt.contract;
    assert(hostContract, 'DEVELOPMENT_RUN_HOST_CONTRACT_REQUIRED', 'Recovery requires the bound Host contract.');
    assertDevelopmentRunRecoveryEffects(state, await listAllVisibleHostEffects({ controlRoot: manifest.controlRoot, dataRoot: manifest.dataRoot }));
    const evidenceRefs = [...new Set(state.submissions.flatMap(item => item.evidenceRefs ?? []))];
    assert(evidenceRefs.length > 0, 'DEVELOPMENT_H4_QUALITY_EVIDENCE_REQUIRED', 'The stopped quality Run has no submission evidence.');
    const finished = await harness.kernel.finishRun(projectId, runId,
      { status: 'failed', reason: 'development-h4-quality-restart', evidenceRefs },
      { expectedRevision: state.revision, commandId });
    return { projectId, priorRunId: runId, priorRevision: finished.state.revision,
      patchReceiptDigest: receipt.receiptDigest, status: finished.state.status,
      continuation: 'new-quality-command-ready' };
  }
  if (receipt?.level === 'H4' && intent.action === 'implement'
    && state.features.every(feature => feature.state === 'completed')
    && harness.profileRegistry.get(state.profile.id).canClose(state).reason === 'quality-review-limit-reached') {
    const snapshot = await captureWorkspace(state.metadata.workspace.root, { excluded: project.workspace.excluded ?? [] });
    assert(snapshot.digest === state.sourceDigest && plan.run.sourceDigest === state.sourceDigest,
      'DEVELOPMENT_H4_SOURCE_CHANGED', 'H4 quality terminalization requires the exact authoritative project source.');
    if (state.dispatches.length > 0 || state.leases.length > 0) {
      const hostContract = state.leases.find(lease => lease.runtimeReceipt?.hostSpawnReceipt)?.runtimeReceipt.hostSpawnReceipt.contract;
      assert(hostContract, 'DEVELOPMENT_RUN_HOST_CONTRACT_REQUIRED', 'Recovery requires the bound Host contract.');
      assertDevelopmentRunRecoveryEffects(state, await listAllVisibleHostEffects({ controlRoot: manifest.controlRoot, dataRoot: manifest.dataRoot }));
    }
    const finished = await harness.kernel.finishRun(projectId, runId,
      { status: 'incomplete', reason: 'quality-review-limit-reached',
        evidenceRefs: [...new Set(state.submissions.flatMap(item => item.evidenceRefs ?? []))] },
      { expectedRevision: state.revision, commandId });
    return { projectId, priorRunId: runId, priorRevision: finished.state.revision,
      patchReceiptDigest: receipt.receiptDigest, status: finished.state.status,
      continuation: 'new-quality-command-ready' };
  }
  const completedImplementation = state.metadata?.commandIntent?.action === 'implement'
    && (state.features.some(feature => feature.metadata?.stage === 'implementation' && feature.state === 'completed')
      || state.submissions.some(submission => state.features.some(feature => feature.id === submission.featureId
        && feature.metadata?.stage === 'implementation')));
  let completionCarryover = null;
  let makeCarryoverPlan;
  if (completedImplementation) {
    const typedPlan = state.metadata?.approvedPlan?.typedPlan;
    assert(typedPlan, 'CARRYOVER_APPROVED_PLAN_REQUIRED', 'Completed implementation requires its original approved typed plan.');
    const replacementFeatures = expandApprovedImplementation({ features: plan.run.features, typedPlan, projectId, approvalBinding: state.metadata.approvedPlan, priorRun: state });
    assert(replacementFeatures.filter(feature => feature.metadata?.stage === 'implementation')
      .every(feature => feature.metadata?.workflow?.artifactDigest === plan.workflow?.artifactDigest),
    'CARRYOVER_REPLACEMENT_WORKFLOW_MISMATCH', 'Replacement Features do not bind the approved current Workflow.');
    makeCarryoverPlan = prior => optionalImplementationCarryoverPlan({ prior, replacementFeatures,
      replacementRunId: plan.run.runId, replacementPlanDigest: plan.planDigest,
      patchReceiptDigest: recoveryDigest, sourceDigest: plan.run.sourceDigest, includeIncomplete: true });
    const prior = sourceRecovery ? { ...state, sourceDigest: sourceRecovery.toSourceDigest } : state;
    const carryoverPlan = makeCarryoverPlan(prior);
    if(carryoverPlan){
      await verifyCompletionCarryover({ plan: carryoverPlan, prior, replacementFeatures,
        evidenceStore: harness.evidenceStore, authorityStore: harness.authorityStore });
      completionCarryover = { plan: carryoverPlan, replacementPlan: plan };
    }
  }
  if (environmentReview?.kind === 'delivery-coordination-review') {
    onEnvironmentProgress?.({phase:'coordination-capability',status:'checking',runId});
    assert(completionCarryover?.plan?.progressOnly, 'DEVELOPMENT_COORDINATION_REVIEW_INVALID',
      'Coordination restoration requires verified partial implementation carry-over.');
    completionCarryover.environmentReview = await reviewDevelopmentCoordination({state,project,review:environmentReview,
      carryover:completionCarryover.plan,authorityStore:harness.authorityStore,evidenceStore:harness.evidenceStore});
    onEnvironmentProgress?.({phase:'coordination-capability',status:'verified',runId});
  } else if (environmentReview?.kind === 'delivery-host-check-review') {
    assert(completionCarryover?.plan?.progressOnly, 'DEVELOPMENT_HOST_CHECK_REVIEW_INVALID',
      'Host check review requires sealed partial implementation carry-over.');
    completionCarryover.environmentReview = await reviewDevelopmentHostCheck({ state, project,
      review: environmentReview, carryover: completionCarryover.plan, evidenceStore: harness.evidenceStore,
      dataRoot: manifest.dataRoot, controlRoot: manifest.controlRoot, onProgress: onEnvironmentProgress });
  } else if (receipt && environmentBlockedFeatures(state).length > 0) {
    assert(completionCarryover, 'DEVELOPMENT_ENVIRONMENT_REVIEW_INVALID',
      'Environment recovery requires the sealed implementation completion carry-over.');
    completionCarryover.environmentReview = await reviewDevelopmentEnvironment({ state, project,
      review: environmentReview, evidenceStore: harness.evidenceStore, patchReceiptDigest: receipt.receiptDigest,
      onProgress: onEnvironmentProgress });
  } else assert(environmentReview === null, 'DEVELOPMENT_ENVIRONMENT_REVIEW_INVALID', 'This Run has no environment blocker to review.');
  // Check the replacement Plan before fencing any Host effect. A source or
  // scope mismatch must leave the old Agent and Run untouched.
  if (!configurationBinding || recordedConfiguration) await verifyRecoveryHostEffects(manifest, state, onEnvironmentProgress,
    { allowUnobservedAbsence: unleased && plan.run.sourceDigest === state.sourceDigest });
  if (sourceRecovery) {
    assert(completionCarryover?.plan.completedSubmissions.length, 'VERIFICATION_OUTPUT_SOURCE_RECOVERY_INVALID',
      'Source maintenance requires verified completed deliveries to carry forward.');
    const current = await captureWorkspace(state.metadata.workspace.root, { excluded: project.workspace.excluded ?? [] });
    assert(current.digest === sourceRecovery.toSourceDigest && current.digest === plan.run.sourceDigest,
      'VERIFICATION_OUTPUT_SOURCE_RECOVERY_INVALID', 'Workspace changed between review and recovery.');
    state = await recordVerificationOutputSourceRecovery({ proof: sourceRecovery, state, authorityStore: harness.authorityStore,
      evidenceStore: harness.evidenceStore, commandId: `${commandId}.verification-source` });
    completionCarryover.plan = makeCarryoverPlan(state);
  }
  let draftEvidence = null;
  if (planningSource) {
    const current = await captureWorkspace(state.metadata.workspace.root, { excluded: project.workspace.excluded ?? [] });
    assert(current.digest === planningSource.after.digest, 'DEVELOPMENT_PLANNING_RECOVERY_SOURCE_DRIFT',
      'Planning source changed during Host containment; preserve the old Run.');
    draftEvidence = await harness.evidenceStore.put({ kind: 'unaccepted-planning-draft-recovery', version: '1.0',
      priorRunId: runId, priorAuthorityDigest: state.authorityDigest, patchReceiptDigest: receipt.receiptDigest,
      replacementRunId: plan.run.runId, replacementPlanDigest: plan.planDigest,
      ...assertPlanningReplacementScope({ retired: state, plan, project, ...planningSource }),
      snapshot: planningSource.after }, { projectId, runId, epoch: state.epoch, generation: state.generation,
      sourceDigest: state.sourceDigest, artifactDigest: state.artifactDigest, policyDigest: state.policyDigest,
      pluginSetDigest: state.pluginSetDigest, labels: ['unaccepted-planning-draft'] });
  }
  onEnvironmentProgress?.({phase:'supersede-run',status:'checking',runId});
  const retired = await harness.kernel.supersedeRun(projectId, runId, {
    replacementRunId: plan.run.runId, planDigest: plan.planDigest,
    reason: receipt ? `development-${receipt.level.toLowerCase()}-recovery:${receipt.receiptDigest}`
      : `${outputBindingRecoveryPrefix}${configurationReceiptDigest}`,
    ...(completionCarryover ? { completionCarryover } : {}),
  }, { expectedRevision: state.revision, commandId });
  return { projectId, priorRunId: runId, priorRevision: retired.state.revision,
    ...(receipt ? { patchReceiptDigest: receipt.receiptDigest } : { configurationReceiptDigest }),
    ...(draftEvidence ? { unacceptedDraftEvidenceRef: draftEvidence.ref } : {}),
    replacementRunId: plan.run.runId, replacementPlanDigest: plan.planDigest, status: retired.state.status,
    ...(completionCarryover ? { completedFeatureIds: completionCarryover.plan.completedSubmissions.map(item => item.featureId),
      firstPendingFeatureId: completionCarryover.plan.firstPendingFeatureId, carryoverDigest: completionCarryover.plan.carryoverDigest } : {}),
    ...(completionCarryover?.environmentReview ? { environmentReview: completionCarryover.environmentReview } : {}),
    ...(state.metadata.verificationOutputSourceRecovery
      ? { verificationOutputSourceRecovery: state.metadata.verificationOutputSourceRecovery } : {}),
    continuation: 'new-lifecycle-command-ready' };
};

async function verifyRecoveryHostEffects(manifest, state, onProgress, options) {
  if (!state.dispatches.length && !state.leases.length) return;
  const { runId, projectId } = state;
  onProgress?.({ phase: 'host-effect-fence', status: 'checking', runId });
  const hostContract = state.leases.find(lease => lease.runtimeReceipt?.hostSpawnReceipt)?.runtimeReceipt.hostSpawnReceipt.contract;
  assert(hostContract, 'DEVELOPMENT_RUN_HOST_CONTRACT_REQUIRED', 'Recovery requires the bound Host contract.');
  assertDevelopmentRunRecoveryEffects(state, await listAllVisibleHostEffects({ controlRoot: manifest.controlRoot, dataRoot: manifest.dataRoot, include: effect =>
    effect.binding?.projectId === projectId && effect.binding?.runId === runId }), options);
  onProgress?.({ phase: 'host-effect-fence', status: 'verified', runId });
}

export const pendingCarryoverRefreshOriginValid = (prior, receipt = null) => {
  const origin = /^development-h([234])-recovery:([a-f0-9]{64})$/.exec(prior.metadata?.supersededReason ?? '');
  if (!origin || activeLeaseIds(prior).length || activeDispatchIds(prior).length) return false;
  if (origin[1] !== '4') return true;
  return receipt?.kind === 'development-patch-receipt' && receipt.level === 'H4'
    && receipt.migrationRunId === prior.runId && receipt.receiptDigest === origin[2]
    && receipt.receiptDigest === developmentPatchReceiptDigest(receipt)
    && prior.metadata?.completionCarryover?.plan?.patchReceiptDigest === receipt.receiptDigest
    && receipt.affectedRuns?.some(run => run.projectId === prior.projectId && run.runId === prior.runId);
};

/** Rebind an unstarted amendment recovery after a verified follow-up patch. */
export const refreshPreparedAmendmentRecovery = async ({ manifest, releaseIdentity, prior, project,
  extension, authorityStore, evidenceStore, commandId, readEffects }) => {
  const capacity = prior.status === 'superseded' && capacityBlockedAmendmentDraft(prior);
  const revision = prior.status === 'superseded' && interruptedLeasedAmendmentDraft(prior)?.priorReview;
  if (!capacity && !revision) return null;
  const previousId = prior.metadata.supersededByRunId;
  if (await authorityStore.read(prior.projectId, previousId, { required: false })) return null;
  const originDigest = prior.metadata.supersededReason.split(':').at(-1);
  const root = resolve(manifest.dataRoot, 'development', 'patches');
  const receipts = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const receipt = await readJson(resolve(root, entry.name));
    if (receipt?.kind === 'development-patch-receipt' && (receipt.receiptDigest === originDigest
      || receipt.manifestDigest === manifest.manifestDigest)) receipts.push(receipt);
  }
  const fixes = receipts.filter(row => row.manifestDigest === manifest.manifestDigest && (capacity
    ? row.level === 'H4' && row.idleRebind && row.changes?.some(change => change.path === 'src/kernel/intervention.mjs')
    : row.level === 'H3' && row.changes?.some(change => change.path === 'src/application/harness.mjs')));
  if (!fixes.length) return null;
  const [patch] = fixes;
  const origin = receipts.find(row => row.receiptDigest === originDigest);
  assert(fixes.length === 1 && patch.receiptDigest === developmentPatchReceiptDigest(patch)
    && patch.afterRuntimeDigest === releaseIdentity.artifactDigest
    && (revision ? !patch.affectedRuns?.some(row => row.runId === prior.runId) : patch.affectedRuns?.length === 0)
    && origin && ['H2', 'H3'].includes(origin.level) && origin.receiptDigest === developmentPatchReceiptDigest(origin)
    && origin.changes?.some(change => change.path === (capacity ? 'src/flows/delivery-lifecycle/plan-amendment.mjs'
      : 'src/application/development-amendment-review-recovery.mjs'))
    && origin.afterRuntimeDigest === patch.beforeRuntimeDigest
    && origin.affectedRuns?.some(row => row.projectId === prior.projectId && row.runId === prior.runId
      && row.sourceDigest === prior.sourceDigest && (capacity ? row.activeLeaseIds.length === 0 && row.activeDispatchIds.length === 0
        : row.activeLeaseIds.length === 1 && row.activeDispatchIds.length === 1
          && prior.leases.some(lease => lease.leaseId === row.activeLeaseIds[0] && lease.status === 'superseded'
            && lease.dispatchId === row.activeDispatchIds[0]))),
  'DEVELOPMENT_AMENDMENT_REFRESH_INVALID', 'Amendment recovery requires matching original and follow-up patch Receipts.');
  const refreshKey = capacity ? 'capacityAmendmentRefresh' : 'revisionAmendmentRefresh';
  if (prior.metadata[refreshKey]?.patchReceiptDigest === patch.receiptDigest) return null;
  const snapshot = await captureWorkspace(prior.metadata.workspace.root, { excluded: project.workspace.excluded ?? [] });
  const plan = await createAmendmentReviewRecoveryPlan({ state: prior, project, snapshot, patchReceiptDigest: originDigest,
    authorityStore, evidenceStore, extension, releaseIdentity, refreshingCapacityClaim: Boolean(capacity),
    refreshingRevisionClaim: Boolean(revision),
    executionConstraintDigest: prior.metadata.lifecycleExecution.executionConstraintDigest,
    sourceToolBinding: prior.metadata.sourceToolBinding ?? null });
  await planningRecoverySnapshots({ state: prior, plan, project, evidenceStore });
  assertDevelopmentRunRecoveryEffects(prior, await readEffects());
  if (capacity) {
    const rehearsal = { features: validateWorkGraph(plan.run.features), submissions: [], attempts: {}, decisions: [], evidenceRefs: [],
      sourceDigest: prior.sourceDigest, metadata: { continuousExecution: project.policy?.continuousExecution,
        interruptionLedger: structuredClone(prior.metadata.interruptionLedger) } };
    await carryInterventions({ state: rehearsal, prior, roots: new Set([capacity.planner.logicalRoot]), evidenceStore });
  }
  const output = { patchReceiptDigest: patch.receiptDigest, previousRunId: previousId,
    previousPlanDigest: prior.metadata.supersedePlanDigest, runId: plan.run.runId, planDigest: plan.planDigest };
  const source = await captureWorkspace(snapshot.root, { excluded: project.workspace.excluded ?? [] });
  assert(source.digest === snapshot.digest && !await authorityStore.read(prior.projectId, previousId, { required: false })
    && !await authorityStore.read(prior.projectId, plan.run.runId, { required: false }),
  'DEVELOPMENT_AMENDMENT_REFRESH_INVALID', 'The source or pending replacement changed during recovery preparation.');
  await authorityStore.transact(prior.projectId, prior.runId, { expectedRevision: prior.revision, commandId, payload: output }, state => {
    assert(state.authorityDigest === prior.authorityDigest, 'AUTHORITY_HISTORY_CHANGED', 'The retired draft changed before refresh.');
    state.metadata.supersededByRunId = plan.run.runId;
    state.metadata.supersedePlanDigest = plan.planDigest;
    state.metadata[refreshKey] = output;
    state.events.push({ sequence: state.events.length + 1, type: 'run.replacement-prepared',
      at: new Date().toISOString(), epoch: state.epoch, generation: state.generation, ...output });
    return output;
  });
  return output;
};

/** Re-seal an unstarted replacement after a later source-link rebind. */
export const refreshPendingDevelopmentCarryover = async ({ manifestFile, commandId, cwd = process.cwd(), configurationBaselineRef = null }) => {
  assert(commandId, 'COMMAND_ID_REQUIRED', 'Pending carry-over refresh requires a command ID.');
  const { manifest, releaseIdentity } = await verifyDevelopmentSourceManifest(manifestFile);
  await createLocalDevelopmentInvocation({ projectRoot: manifest.projectRoot, configPath: manifest.configPath,
    controlRoot: manifest.controlRoot, dataRoot: manifest.dataRoot, cwd });
  const config = await loadProjectHarnessConfig(manifest.configPath, { projectRoot: manifest.projectRoot });
  const registry = new ExtensionRegistry({ dataRoot: manifest.dataRoot, controlRoot: manifest.controlRoot, developmentMode: true });
  const installedExtensions = await registry.loadInstalled();
  const harness = await createHarness({ controlRoot: manifest.controlRoot, dataRoot: manifest.dataRoot, releaseIdentity,
    extensions: installedExtensions, strictProjectIdentity: false, initializeStorage: false });
  const projectId = config.request.binding.projectId;
  const project = await harness.projectRegistry.get(projectId);
  const knownRunIds = new Set();
  const candidates = [];
  await readVerifiedRunHistory(harness.authorityStore, projectId, { include: state => {
    knownRunIds.add(state.runId);
    if (state.status === 'superseded' && state.metadata?.completionCarryover?.replacementPlan) candidates.push({
      runId: state.runId, replacementRunId: state.metadata.supersededByRunId, authorityDigest: state.authorityDigest });
    return false;
  } });
  const pending = candidates.filter(state => !knownRunIds.has(state.replacementRunId));
  assert(pending.length <= 1, 'CARRYOVER_PENDING_AMBIGUOUS', 'More than one retired Run has an unstarted replacement Plan.');
  if (!pending.length) return null;
  const prior = await readVerifiedRunRecord(harness.authorityStore, projectId, pending[0].runId);
  assert(prior.authorityDigest === pending[0].authorityDigest,
    'AUTHORITY_HISTORY_CHANGED', 'Pending carry-over changed while loading its selected history.');
  let originReceipt = null;
  if (prior.metadata.supersededReason?.startsWith('development-h4-recovery:')) {
    const patchRoot = resolve(manifest.dataRoot, 'development', 'patches');
    for (const entry of await readdir(patchRoot, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const receipt = await readJson(resolve(patchRoot, entry.name));
      if (receipt.receiptDigest === prior.metadata.completionCarryover?.plan?.patchReceiptDigest) { originReceipt = receipt; break; }
    }
  }
  const outputBindingOrigin = prior.metadata.supersededReason?.startsWith(outputBindingRecoveryPrefix)
    ? await readVerificationOutputSourceRecovery(prior, harness.evidenceStore) : null;
  assert(pendingCarryoverRefreshOriginValid(prior, originReceipt)
    || outputBindingOrigin?.configurationReceiptDigest && !activeLeaseIds(prior).length && !activeDispatchIds(prior).length
      && prior.metadata.supersededReason === `${outputBindingRecoveryPrefix}${outputBindingOrigin.configurationReceiptDigest}`
      && prior.metadata.completionCarryover.plan.patchReceiptDigest === outputBindingOrigin.configurationReceiptDigest,
    'CARRYOVER_REFRESH_SOURCE_INVALID', 'Refresh requires the original verified migration or configuration receipt.');
  const intent = prior.metadata.commandIntent;
  assert(intent?.action === 'implement' && intent.workflowId && intent.profileId && intent.preset,
    'CARRYOVER_REFRESH_INTENT_INVALID', 'Pending claim is not a bound implementation command.');
  const extension = selectDevelopmentRecoveryExtension({ state: prior, intent, project, installedExtensions });
  const previous = prior.metadata.completionCarryover;
  assert(previous.plan?.replacementRunId === prior.metadata.supersededByRunId
    && previous.plan?.replacementPlanDigest === prior.metadata.supersedePlanDigest,
  'CARRYOVER_REFRESH_CLAIM_INVALID', 'Retired Run and its sealed replacement claim differ.');
  const typedPlan = prior.metadata.approvedPlan?.typedPlan;
  assert(typedPlan, 'CARRYOVER_APPROVED_PLAN_REQUIRED', 'Pending implementation carry-over requires its approved plan.');
  await (async()=>{
    const sealed=validateLifecycleCommandPlan(previous.replacementPlan);
    assert(sealed.workflow.artifactDigest===previous.plan.replacementWorkflowDigest,
      'CARRYOVER_REFRESH_CLAIM_INVALID','The sealed replacement Workflow differs from its carry-over proof.');
    // Verify the old sealed graph from its original Authority, rather than
    // compiling it again with a newer Runtime. Only the already sealed Workflow
    // artifact rebinding is applied; Kernel checks the entire immutable graph.
    const previousFeatures=prior.features.map(feature=>feature.metadata?.stage==='implementation'?{
      ...feature,metadata:{...feature.metadata,workflow:{...feature.metadata.workflow,artifactDigest:sealed.workflow.artifactDigest}},
    }:feature);
    await verifyCompletionCarryover({ plan: previous.plan, prior, replacementFeatures: previousFeatures,
      evidenceStore: harness.evidenceStore, authorityStore: harness.authorityStore });
  })();
  const configurationRebase = await inspectPendingConfigurationRebase({prior,project,evidenceStore:harness.evidenceStore,baselineRef:configurationBaselineRef});
  const carryoverSource = configurationRebase ? {...prior,sourceDigest:configurationRebase.toSourceDigest} : prior;
  const plan = await harness.createLifecyclePlan({ projectId, extensionId: extension.id, workflowId: intent.workflowId,
    profileId: intent.profileId, action: intent.action, target: intent.target,
    arguments: intent.preset === 'default' ? [] : [intent.preset], executionWorkspaceRoot: prior.metadata.workspace.root },
  { ignorePendingCompletionCarryover: true });
  if (plan.planDigest === previous.replacementPlan.planDigest) return null;
  assert(plan.logicalTaskKey === prior.metadata.logicalTaskKey && plan.run.sourceDigest === carryoverSource.sourceDigest
    && plan.run.runId !== prior.runId && !knownRunIds.has(plan.run.runId),
  'CARRYOVER_REFRESH_REPLACEMENT_INVALID', 'Current Plan cannot safely replace the unstarted claim.');
  const replacementFeatures = expandApprovedImplementation({ features: plan.run.features, typedPlan, projectId, approvalBinding: prior.metadata.approvedPlan, priorRun: prior });
  const carryoverPlan = createCompletionCarryoverPlan({ prior: { ...carryoverSource, status: 'ready' }, replacementFeatures,
    replacementRunId: plan.run.runId, replacementPlanDigest: plan.planDigest,
    patchReceiptDigest: previous.plan.patchReceiptDigest, sourceDigest: plan.run.sourceDigest,
    includeIncomplete: previous.plan.progressOnly === true });
  await verifyCompletionCarryover({ plan: carryoverPlan, prior:carryoverSource, replacementFeatures,
    evidenceStore: harness.evidenceStore, authorityStore: harness.authorityStore });
  const output = { projectId, priorRunId: prior.runId, priorReplacementRunId: previous.plan.replacementRunId,
    replacementRunId: plan.run.runId, firstPendingFeatureId: carryoverPlan.firstPendingFeatureId,
    carryoverDigest: carryoverPlan.carryoverDigest,...(configurationRebase?{configurationRebase}:{}) };
  const environmentReview=previous.environmentReview?await rebindDevelopmentCoordinationReview({prior,carryover:carryoverPlan,evidenceStore:harness.evidenceStore}):null;
  await harness.authorityStore.transact(projectId, prior.runId,
    { expectedRevision: prior.revision, commandId, payload: output }, state => {
      assert(state.status === 'superseded' && state.metadata.supersededByRunId === previous.plan.replacementRunId
        && state.metadata.completionCarryover.plan.carryoverDigest === previous.plan.carryoverDigest,
      'CARRYOVER_REFRESH_AUTHORITY_CHANGED', 'Pending replacement changed before refresh.');
      state.metadata.supersededByRunId = plan.run.runId;
      if(configurationRebase){state.sourceDigest=configurationRebase.toSourceDigest;
        state.metadata.configurationRebase=configurationRebase;state.evidenceRefs.push(configurationRebase.evidenceRef);}
      state.metadata.supersedePlanDigest = plan.planDigest;
      state.metadata.completionCarryover = { plan: carryoverPlan, replacementPlan: plan,...(environmentReview?{environmentReview}:{}) };
      state.events.push({ sequence: state.events.length + 1, type: 'feature.completion-carryover-refreshed',
        at: new Date().toISOString(), epoch: state.epoch, generation: state.generation,
        previousReplacementRunId: previous.plan.replacementRunId, replacementRunId: plan.run.runId,
        carryoverDigest: carryoverPlan.carryoverDigest });
      return output;
    });
  return output;
};
