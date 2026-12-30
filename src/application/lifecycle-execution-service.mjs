import { assert } from '../common/errors.mjs';
import { submissionAttempt } from '../kernel/attempt-budget.mjs';
import { continuousPolicy, executionBudgetBlocked } from '../common/continuous-execution.mjs';
import {taskFailureStreak} from '../common/task-repetition.mjs';
import { selectBlockedResumeFeature } from './lifecycle-resume.mjs';
import { inspectDevelopmentHostCheckReview } from './development-host-check-review.mjs';
import {deliveryOwnerRetryReason,findHeadroomRetry,headroomRetryReason,inspectDeliveryFailureRetries} from './delivery-failure-retry.mjs';
import { ACCEPTANCE_CONTINUATION_POLICY, hasNewAcceptanceCheckpoint } from './implementation-continuation.mjs';
import { hasTargetImplementationProgress, shouldCorrectImplementationHandoff, implementationHandoffCorrectionReason } from './implementation-handoff.mjs';
import { AUTO_CONCURRENCY, AUTO_CONCURRENCY_LIMIT, resolveConcurrencyLimit } from '../common/concurrency.mjs';
import { RunCoordinator } from '../platform/workflow/coordinator/run-coordinator.mjs';
import { ProjectGateRunner, runPendingFeatureGates } from '../platform/workflow/gates/project-gate-runner.mjs';
import { isVisibleHostAdapter } from '../platform/plugins/runtime/visible-host-adapter.mjs';
import { canonicalize, digestJson, sha256 } from '../common/canonical.mjs';
import { assertInside, assertNoLinkPath } from '../common/paths.mjs';
import { assertFeatureFileAccess, readOnlyFeature, withinOriginalFeatureScope } from '../common/project-file-policy.mjs';
import { repairDependencyCandidates } from '../kernel/diagnostic-repair-actions.mjs';
import { inheritedDependencySubjects } from '../kernel/inherited-dependency-repair.mjs';
import { sharedWorkspaceLimit, executionAccessOf, SERIAL_ACCESS_FALLBACK } from '../common/execution-access.mjs';
import { resolve } from 'node:path';
import { atomicWrite } from '../kernel/atomic-io.mjs';
import { validateBusinessResult, validateProfileResult } from '../platform/execution/result-contract.mjs';
import { ensureVersionClearance } from './version-clearance.mjs';
import { ensurePreReleaseCandidate } from './version-prerelease.mjs';
import { ensureBatchPreReleaseCandidate } from './batch-prerelease.mjs';
import { verifyCollectionScenarioInventories } from './collection-exhaustion.mjs';
import { ensurePlanApprovalArtifact } from '../flows/delivery-lifecycle/plan-approval.mjs';
import { performance } from 'node:perf_hooks';
import { qualityRepairScopeCandidates } from '../kernel/quality.mjs';
import { resolvePlanAmendmentResult } from './plan-amendment-artifacts.mjs';
import { INPUT_BINDING_BLOCKER, inspectVerificationInputRepairs } from './verification-input-recovery.mjs';
import { inspectHistoricalSealRetries } from './verification-output-recovery.mjs';
import { inspectRecoveredOutputBindingRetry } from './verification-output-source-recovery.mjs';
import { inspectRecoveredContinuousMemoryRetry } from './continuous-memory-retry.mjs';
import { reviewableInterruptions, hasPendingResumableIntervention, interruptionContext, applyPendingInterruptionReviews } from './interruption-review.mjs';
import { decideInterruption, interventionHistory } from './interruption-policy.mjs';
import { isIntervention, isExecutionComplete, profileState } from '../kernel/intervention.mjs';
import { sealInterruptionOutcome, describeInterruptionError } from './interruption-outcome.mjs';
import {isResultCorrection} from '../platform/execution/result-correction.mjs';
import {recordResultContinuously} from './record-result-continuously.mjs';
import {createActionRecovery,recoveryAwareApi} from './action-recovery.mjs';

export const visibleLifecycleStopReason = state => {
  if (state.profile?.id === 'collection-batch' && state.features.some(feature => ['blocked', 'failed-budget'].includes(feature.state)
    && feature.blocker?.kind !== 'engine-artifact')) return 'collection-attention-required';
  return state.status === 'ready' && state.features.some(feature => ['blocked', 'failed-budget'].includes(feature.state))
    ? 'blocked-dependencies' : state.status;
};
const historicalSealReviews = (context, api, state, onProgress) => inspectHistoricalSealRetries({ state,
  evidenceStore: api.evidenceStore, authorityStore: context.authorityStore, lineageStore: context.lineageStore, onProgress });

const retryHistoricalSeal = async (context, api, state, commandId, onProgress) => {
  const [review] = await historicalSealReviews(context, api, state, onProgress);
  if (!review) return null;
  const result = await api.retryHistoricalSealBlocker(state.projectId, state.runId, review.featureId,
    `${commandId}.historical-seal.${review.submissionDigest}`);
  return result?.state ?? null;
};

// Exhaust available, evidence-bound actions on the idle graph before an
// individual Gate or Feature blocker can become a workflow exit.
export const advanceIdleInterruption = async ({ context, api, state, project, commandId, onProgress }) => {
  if (state.metadata?.operatorStop?.requested || ['closed','failed','incomplete','superseded'].includes(state.status)
    || state.leases.some(lease => lease.status === 'active')
    || state.dispatches.some(dispatch => ['requested','assigned','bound'].includes(dispatch.status))) return null;
  const settled = await applyPendingInterruptionReviews(api, state, commandId);
  if (settled.revision !== state.revision) return settled;
  const dependencyReady = featureId => state.features.find(feature => feature.id === featureId)?.dependsOn
    .every(id => state.features.some(feature => feature.id === id && feature.state === 'completed'));
  if (state.metadata?.commandIntent?.action === 'implement') {
    const reconciled = await api.reconcileHistoricalExpectation?.(state.projectId, state.runId,
      `${commandId}.idle-historical-expectation.${state.revision}`);
    if (reconciled) return reconciled;
    const workspaceRoot = state.metadata.workspace.root;
    for (const repair of await inspectVerificationInputRepairs(state, workspaceRoot, project.workspace.excluded ?? [])) {
      if (!dependencyReady(repair.featureId)) continue;
      await api.assertCurrentCommandState(state.projectId, state.runId);
      const applied = await api.repairVerificationInputBlocker(state.projectId, state.runId, repair.featureId,
        `${commandId}.idle-input.${repair.submissionId}`);
      if (applied) return applied.state;
    }
    const retry = (await inspectDeliveryFailureRetries(state, api.evidenceStore, project))
      .find(candidate => (candidate.outputGeneration || candidate.toolchainResolved || candidate.headroomRestored || candidate.ownerRepair)
        && dependencyReady(candidate.featureId));
    if (retry) {
      await api.assertCurrentCommandState(state.projectId, state.runId);
      const repaired = retry.toolchainResolved ? 'a newly resolved toolchain' : 'a verified fresh output binding';
      const reopened = await api.kernel.reopenFeature(state.projectId, state.runId, { featureId: retry.featureId,
        reason: retry.headroomRestored ? headroomRetryReason(retry) : retry.ownerRepair ? deliveryOwnerRetryReason(retry)
          : `The approved check ${retry.checkId} has ${repaired}. Rerun the original check. Failure evidence: ${retry.evidenceRef}` },
      { expectedRevision: state.revision, commandId: `${commandId}.idle-verification.${retry.submissionDigest}` });
      return reopened.state;
    }
  }
  for (const review of reviewableInterruptions(state)) {
    const scheduled = await api.scheduleInterruptionReview(state.projectId, state.runId, review.feature.id,
      `${commandId}.diagnose.${review.decision.problem.submissionId}`);
    if (scheduled) return scheduled.state;
  }
  return retryHistoricalSeal(context, api, state, commandId, onProgress);
};

const safeProjectPath = path => typeof path === 'string' && path.length > 0 && !path.includes('\\')
  && !path.includes(':') && !path.startsWith('/') && path.split('/').every(segment => segment && segment !== '.' && segment !== '..' && !segment.includes('*'));
const insideScope = (scope, path) => path === scope || path.startsWith(`${scope}/`);
const safeQualityScopePaths = (feature, blocker, workspaceRoot) => {
  const candidates = qualityRepairScopeCandidates(feature, blocker);
  try {
    for (const path of candidates) assertNoLinkPath(workspaceRoot, resolve(workspaceRoot, path), 'Quality repair candidate');
    return candidates;
  } catch { return []; }
};
export const shouldRetryProjectLocalScope = ({ feature, result, state, workspaceRoot = null }) => {
  const policy = state.metadata?.projectFilePolicy;
  if (policy?.mode !== 'project-owned' || feature?.metadata?.stage !== 'implementation'
    || readOnlyFeature(feature) || feature.metadata?.inheritedDependencyRepair
    || result?.status !== 'blocked' || result.failureClass !== 'scope-blocker'
    || result.blocker?.kind !== 'scope' || result.blocker?.code === 'EXECUTION_ACCESS_EXPANSION_REQUIRED') return [];
  const candidates = [...new Set(result.blocker?.repairCandidatePaths ?? [])];
  if (!candidates.length || !candidates.some(path => !withinOriginalFeatureScope(feature, path))) return [];
  for (const path of candidates) {
    try { assertFeatureFileAccess({ feature, policy, path, workspaceRoot }); }
    catch { return []; }
  }
  const current = state.features.find(item => item.id === feature.id);
  const submission = state.submissions?.findLast(item => item.featureId === feature.id && !item.supersededAt);
  const attempt = submission && submissionAttempt(state, current ?? feature, submission);
  if (current?.state !== 'blocked' || !attempt || attempt.exhausted || executionBudgetBlocked(state, current)) return [];
  if (continuousPolicy(state) && taskFailureStreak(state, current) >= continuousPolicy(state).recovery.sameStrategyFailures) return [];
  const tag = `project-local-scope-reopen:${state.sourceDigest}`;
  if (state.events?.some(event => event.type === 'feature.reopened' && event.featureId === feature.id && event.reason?.includes(tag))) return [];
  const completedOwners = [
    ...repairDependencyCandidates(state, current, { transitive: true })
      .filter(owner => owner.state === 'completed' && owner.metadata?.stage === 'implementation'),
    ...inheritedDependencySubjects(state, current)
      .map(({ proposal }) => ({ ...proposal, forbiddenPaths: proposal.forbiddenPaths ?? [] })),
  ];
  if (completedOwners.some(owner => candidates.some(path => withinOriginalFeatureScope(owner, path)))) return [];
  return candidates;
};
export const shouldRetryImplementationVerificationPath = ({ feature, result, state }) => {
  if (feature?.metadata?.stage !== 'implementation' || result?.status !== 'blocked' || result.failureClass !== 'verification-path-prohibited') return false;
  const candidates = result.blocker?.repairCandidatePaths;
  if (!Array.isArray(candidates) || !candidates.length || !candidates.every(path => {
    if (state.metadata?.projectFilePolicy) {
      try { assertFeatureFileAccess({ feature, policy: state.metadata.projectFilePolicy, path }); return true; }
      catch { return false; }
    }
    return safeProjectPath(path) && feature.allowedPaths?.some(scope => safeProjectPath(scope) && insideScope(scope, path))
      && !feature.forbiddenPaths?.some(scope => safeProjectPath(scope) && insideScope(scope, path));
  })) return false;
  const retries = feature.metadata.verificationRepairRetries;
  if (!Number.isInteger(retries) || retries < 1) return false;
  const current = state.features.find(item => item.id === feature.id);
  const attempt = submissionAttempt(state,feature,state.submissions?.findLast(s=>s.featureId===feature.id)??{result});
  return current?.state === 'blocked' && attempt && !attempt.exhausted && (continuousPolicy(state)
    ?taskFailureStreak(state,feature)<continuousPolicy(state).recovery.sameStrategyFailures:attempt.failures <= retries);
};
export const shouldContinueImplementationProgress = ({ feature, result, state, submission }) => {
  if (result.failureClass === 'implementation-sizing-review') return false;
  if (feature?.metadata?.stage !== 'implementation' || result?.status !== 'blocked') return false;
  // A project-owned verification failure can still be active implementation
  // work. The source-progress and cycle checks below make this a bounded
  // continuation, while authority/scope/external blockers remain terminal.
  const failure = `${result.failureClass ?? ''} ${result.blocker?.kind ?? ''}`;
  if (/(?:permission|authority|out-of-scope|scope-violation|policy|forbidden|external|approval|security|host|environment|dependency)/i.test(failure)
    && result.failureClass !== 'external-prerequisite-and-incomplete-implementation') return false;
  const current = state.features.find(item => item.id === feature.id);
  if (current?.state !== 'blocked' || !submission || submission.featureId !== feature.id) return false;
  const continuation = state.dispatches?.find(item => item.dispatchId === submission.dispatchId)?.execution?.implementationContinuation;
  const acceptanceProgress = continuation?.policy === ACCEPTANCE_CONTINUATION_POLICY;
  if (acceptanceProgress && !hasNewAcceptanceCheckpoint(state, feature, submission, continuation)
    && !hasTargetImplementationProgress(state, feature, submission, continuation)) return false;
  const sourceChanged = submission.outputSourceDigest !== submission.inputSourceDigest;
  if (!acceptanceProgress && (!sourceChanged || !Array.isArray(submission.changedFiles) || !submission.changedFiles.length)) return false;
  const seenSource = state.submissions.some(item => item.submissionId !== submission.submissionId
    && item.featureId === feature.id
    && [item.inputSourceDigest, item.outputSourceDigest].includes(submission.outputSourceDigest));
  if (sourceChanged && seenSource) return false;
  const additions = (state.metadata?.attemptBudgetExtensions ?? []).filter(item => item.logicalRoot === feature.logicalRoot
    && item.attemptKey === (submission.attemptBudgetKey ?? `${feature.logicalRoot}:${result.failureClass}`))
    .reduce((total, item) => total + item.additional, 0);
  const budget = feature.metadata.implementationProgressRetries + additions;
  if (!continuousPolicy(state) && (!Number.isInteger(budget) || budget < 1)) return false;
  const continuations = state.submissions.filter(item => item.featureId === feature.id
    && item.result?.status === 'blocked' && item.outputSourceDigest !== item.inputSourceDigest).length;
  const attempt = submissionAttempt(state, feature, { ...submission, result });
  return Boolean(attempt && !attempt.exhausted) && (continuousPolicy(state) || attempt.budgetKind === 'progress' || continuations <= budget);
};
export const shouldContinueCollectionProgress = ({ feature, result, state, submission }) => {
  const expectedClass = feature?.metadata?.stage === 'shared-capability' ? 'collection-shared-incomplete'
    : feature?.metadata?.stage === 'produce' && state.profile?.id === 'collection-batch' ? 'collection-game-incomplete' : null;
  if (!expectedClass || result?.status !== 'blocked' || result.failureClass !== expectedClass) return false;
  const current = state.features.find(item => item.id === feature.id);
  if (current?.state !== 'blocked' || !submission || submission.featureId !== feature.id
    || submission.outputSourceDigest === submission.inputSourceDigest || !submission.changedFiles?.length) return false;
  const budget = feature.metadata.collectionProgressRetries;
  const attempt = submissionAttempt(state,feature,submission);
  if (!attempt || attempt.exhausted || !continuousPolicy(state)&&(!Number.isInteger(budget)||budget<1||attempt.failures>budget)) return false;
  return !state.submissions.some(item => item.submissionId !== submission.submissionId && item.featureId === feature.id
    && [item.inputSourceDigest, item.outputSourceDigest].includes(submission.outputSourceDigest));
};
const previousFreshGates = (state, scope, ids) => {
  const results = ids.map(id => [...state.gates].reverse().find(gate => gate.id === id && gate.scope === scope && gate.status === 'passed' && gate.forcedFresh && gate.sourceDigest === state.sourceDigest));
  return results.every(Boolean) ? { results, state } : null;
};
const completionReceipts = async (api, dataRoot, plan, state) => ({
  planApprovalArtifact: await ensurePlanApprovalArtifact(dataRoot, state),
  versionClearance: await ensureVersionClearance(dataRoot, state),
  prereleaseCandidate: state.metadata?.commandIntent?.action === 'prerelease' && !state.metadata.commandIntent.batchClearance
    ? await ensurePreReleaseCandidate({ dataRoot, project: await api.projectRegistry.get(plan.project.id), state, workspaceRoot: plan.run.executionWorkspaceRoot })
    : null,
  ...(state.metadata?.commandIntent?.action === 'prerelease' && state.metadata.commandIntent.batchClearance
    ? { batchPrereleaseCandidate: await ensureBatchPreReleaseCandidate({ dataRoot, project: await api.projectRegistry.get(plan.project.id), state, workspaceRoot: plan.run.executionWorkspaceRoot }) }
    : {}),
});

const finishExhaustedQualityRun = async (api, plan, state, commandId, reason) => {
  if (reason !== 'quality-review-limit-reached') return null;
  const finished = await api.kernel.finishRun(plan.project.id, state.runId,
    { status: 'incomplete', reason, evidenceRefs: [...new Set(state.submissions.flatMap(item => item.evidenceRefs ?? []))] },
    { expectedRevision: state.revision, commandId: `${commandId}.quality-incomplete` });
  return { status: 'incomplete', reason, planDigest: plan.planDigest, state: finished.state };
};

const rejectVisibleResult = ({ error, result, receipt, runtimeReceipt, agentId, dispatchId, packetDigest }) => {
  const fields = (error.details?.errors ?? []).slice(0, 12);
  const remediationHint = error.code === 'RESULT_CHANGED_FILES_MISMATCH'
    ? ' Actual workspace edits from the rejected attempt have been preserved in Authority. On this result-only correction, inspect the current workspace without inventing unnecessary code edits, report changedFiles: [] (or only new byte changes made in this correction attempt), and omit stale scopeAdjustments.'
    : error.code === 'PROJECT_SCOPE_ADJUSTMENT_INVALID' || error.code === 'PROJECT_SCOPE_EXPLANATION_REQUIRED'
      ? ' Report scopeAdjustments only for paths actually modified in this attempt and provide a non-empty reason linking each adjustment to current acceptance.'
      : error.code === 'DELIVERY_BATCH_ACCEPTANCE_INCOMPLETE' || error.code === 'DELIVERY_BATCH_OUTPUT_SOURCE_MISMATCH'
        ? ' Provide evidence-backed checkpoints for every assigned obligation ID and keep typed output changedFiles aligned with actual changedFiles.'
        : error.code === 'RESULT_OUTPUT_VALUE_SCHEMA_INVALID'
          ? ' Correct the reported fields against the declared output value Schema; preserve the original native result as rejected evidence.'
          : error.code.startsWith('RESULT_OUTPUT_')
            ? ' Return the full declared outputs in the native JSON result itself; a path to a JSON file is not a typed output.'
            : '';
  const summary = `Agent result rejected by ${error.code}: ${error.message}${error.details?.reason ? ` (${error.details.reason})` : ''}${fields.length ? ` Validation details: ${JSON.stringify(fields)}` : ''}${remediationHint}`;
  const body = {
    kind: 'result-rejected-receipt', version: '1.0', agentId, dispatchId,
    packetDigest,
    promptDigest: runtimeReceipt.prompt.promptDigest,
    resultContractDigest: runtimeReceipt.resultContractDigest,
    code: error.code, nativeOutputDigest: digestJson(result),
    errors: structuredClone(error.details?.errors ?? []),
    observationRequestDigest: receipt.observationRequestDigest,
  };
  const rejection = { ...body, receiptDigest: digestJson(body) };
  return {
    result: { status: 'failed', summary, changedFiles: [], failureClass: 'runtime-contract', blocker: { kind: 'runtime-contract', summary, code: error.code } },
    rejection,
    receipt: { ...receipt, rejectionDigest: rejection.receiptDigest },
  };
};

const runHeadlessLifecyclePlan = async (context, api, planInput, { commandId, preflightReport, maxConcurrency, maxRounds = 100,
  forceFreshGates = true, onGateProgress = null, continuedStart = null, gateDiagnosticAttempts = 0 } = {}) => {
  const { authorityStore, projectRegistry } = context;
  assert(commandId, 'COMMAND_ID_REQUIRED', 'Lifecycle execution requires a command ID.');
  let started = continuedStart;
  if (!started) try { started = await api.startLifecyclePlan(planInput, { commandId, preflightReport }); }
  catch (error) {
    if (error.code !== 'EXECUTION_READINESS_EXPIRED') throw error;
    const refreshed = await api.createExecutionReadinessReport(planInput, { onGateProgress });
    if (!refreshed.executionReady) return { status: 'attention-required', reason: 'refreshed-execution-readiness-not-ready', preflightReport: refreshed };
    started = await api.startLifecyclePlan(planInput, { commandId, preflightReport: refreshed });
  }
  if (started.status === 'attention-required') return started;
  const { plan, runtimePolicy } = started;
  const project = await projectRegistry.get(plan.project.id);
  let { state } = started;
  if (state.status === 'closed') return { status: 'closed', planDigest: plan.planDigest, state, ...await completionReceipts(api, authorityStore.root, plan, state) };
  assert(state.status !== 'superseded', 'LIFECYCLE_PLAN_RUN_SUPERSEDED', 'Lifecycle execution cannot resume a superseded Run.');
  if (runtimePolicy.hostOrchestrated) return { status: 'attention-required', reason: 'user-visible-runtime-requires-host-orchestration', planDigest: plan.planDigest, state };
  const activeRunId = state.runId;
  state = await applyPendingInterruptionReviews(api, state, commandId);
  const retryFailedGates = async results => {
    if (!continuousPolicy(state)&&gateDiagnosticAttempts >= 5 || plan.intent.action === 'prerelease'
      || !results.some(gate => ['failed', 'environment-failed', 'budget-exceeded'].includes(gate.status))) return null;
    state = await authorityStore.read(plan.project.id, activeRunId);
    if (!state.features.every(isExecutionComplete) || !api.profileRegistry.get(state.profile.id).createGateDiagnosticReview) return null;
    const scheduled = await api.kernel.scheduleGateDiagnosticReview(plan.project.id, activeRunId, { gateResults: results },
      { expectedRevision: state.revision, commandId: `${commandId}.gate-diagnostic.${state.revision}` });
    if (!scheduled.result.scheduled) return null;
    return runHeadlessLifecyclePlan(context, api, planInput, { commandId, preflightReport, maxConcurrency, maxRounds,
      forceFreshGates, onGateProgress, continuedStart: { ...started, state: scheduled.state }, gateDiagnosticAttempts: gateDiagnosticAttempts + 1 });
  };
  const coordinator = new RunCoordinator({ harness: api, onGateProgress });
  let execution;
  for (;;) {
    execution = await coordinator.run({ projectId: plan.project.id, runId: activeRunId, runtimePluginId: plan.run.runtimePluginId, maxConcurrency,
    maxRounds: continuousPolicy(state) || plan.intent.preset === 'release-exhaustive' || (plan.intent.action === 'produce' && state.profile.id === 'collection-batch') ? Infinity : maxRounds });
    state = await authorityStore.read(plan.project.id, activeRunId);
    const advanced = await advanceIdleInterruption({ context, api, state, project, commandId, onProgress: onGateProgress });
    if (!advanced) break;
    state = advanced;
  }
  if (!state.features.every(isExecutionComplete)) {
    if (state.profile.id === 'collection-batch' && plan.intent.action === 'produce') {
      const exhaustion = api.profileRegistry.get(state.profile.id).project(state).collectionExhaustion;
      if (exhaustion?.onlyEngineRemaining && plan.stopCondition.requiredFinalGates?.includes('collection-produce-exhaustion-verify')) {
        const inventory = await verifyCollectionScenarioInventories({ workspaceRoot: plan.run.executionWorkspaceRoot, state });
        if (!inventory.ok) return { status: 'attention-required', reason: 'collection-scenario-inventory-mismatch', planDigest: plan.planDigest,
          execution, collectionExhaustion: exhaustion, inventory, state };
        const gateRunner = new ProjectGateRunner({ harness: api, onProgress: onGateProgress });
        const gates = await gateRunner.run({ projectId: plan.project.id, runId: activeRunId, scope: 'final', forceFresh: true,
          gateIds: plan.stopCondition.requiredFinalGates });
        return { status: 'attention-required', reason: gates.results.every(gate => gate.status === 'passed') ? 'engine-only-blocked' : 'collection-exhaustion-gates-not-passed',
          planDigest: plan.planDigest, execution, gates: gates.results, collectionExhaustion: exhaustion, inventory, state: gates.state };
      }
    }
    return { status: execution.status, planDigest: plan.planDigest, execution, state };
  }
  const gateRunner = new ProjectGateRunner({ harness: api, onProgress: onGateProgress });
  const featureGates = await runPendingFeatureGates({ harness: api, projectId: plan.project.id, runId: activeRunId, onProgress: onGateProgress });
  if (!featureGates.ok) return await retryFailedGates(featureGates.results)
    ?? { status: 'attention-required', reason: 'feature-gates-not-passed', planDigest: plan.planDigest, execution, gates: featureGates.results, state: featureGates.state };
  const stableGateIds = (featureGates.state.metadata?.gateRecipes ?? []).filter(recipe => recipe.scope === 'stable' && recipe.required !== false).map(recipe => recipe.id);
  if (stableGateIds.length) {
    const stable = (state.profile.config.repairOnly ? previousFreshGates(featureGates.state, 'stable', stableGateIds) : null) ?? await gateRunner.run({ projectId: plan.project.id, runId: activeRunId, scope: 'stable', forceFresh: true, gateIds: stableGateIds });
    if (!stable.results.every(gate => gate.status === 'passed')) return await retryFailedGates(stable.results)
      ?? { status: 'attention-required', reason: 'stable-gates-not-passed', planDigest: plan.planDigest, execution, gates: stable, state: stable.state };
  }
  const finalForceFresh = plan.intent.action === 'prerelease' ? false : forceFreshGates;
  const gates = plan.stopCondition.requiredFinalGates?.length
    ? (state.profile.config.repairOnly ? previousFreshGates(state, 'final', plan.stopCondition.requiredFinalGates) : null) ?? await gateRunner.run({ projectId: plan.project.id, runId: activeRunId, scope: 'final', forceFresh: finalForceFresh, gateIds: plan.stopCondition.requiredFinalGates })
    : { results: [], state };
  state = await authorityStore.read(plan.project.id, activeRunId);
  if (!gates.results.every(gate => gate.status === 'passed')) return await retryFailedGates(gates.results)
    ?? { status: 'attention-required', reason: 'final-gates-not-passed', planDigest: plan.planDigest, execution, gates, state };
  const closure = api.profileRegistry.get(state.profile.id).canClose(profileState(state));
  if (!closure.ok) return { ...(await finishExhaustedQualityRun(api, plan, state, commandId, closure.reason)
    ?? { status: 'attention-required', reason: closure.reason, planDigest: plan.planDigest, state }), execution, gates };
  const closed = await api.kernel.closeRun(plan.project.id, activeRunId, {}, { expectedRevision: state.revision, commandId: `${commandId}.close` });
  return { status: 'closed', planDigest: plan.planDigest, execution, gates, state: closed.state, ...await completionReceipts(api, authorityStore.root, plan, closed.state) };
};

const continueVisibleLifecyclePlan = async (context, api, planInput, { commandId, preflightReport, maxConcurrency, maxRounds = 100, forceFreshGates = true, onGateProgress = null, gateDiagnosticAttempts = 0, continuedStart = null, resume = null } = {}) => {
  const { authorityStore, projectRegistry, pluginHost, resolveVisibleHostAdapter } = context;
  assert(commandId, 'COMMAND_ID_REQUIRED', 'Visible lifecycle execution requires a command ID.');
  let started = continuedStart;
  if (!started) {
    if (resume) {
      const observed = await authorityStore.read(planInput.project.id, resume.runId);
      assert(observed.revision === resume.authorityRevision && observed.authorityDigest === resume.authorityDigest,
        'LIFECYCLE_RESUME_AUTHORITY_STALE', 'Run Authority changed after resume planning.');
    }
    try { started = await api.startLifecyclePlan(planInput, { commandId, preflightReport, resumeRunId: resume?.runId ?? null }); }
    catch (error) {
      if (error.code !== 'EXECUTION_READINESS_EXPIRED') throw error;
      const refreshed = await api.createExecutionReadinessReport(planInput, { onGateProgress });
      if (!refreshed.executionReady) return { status: 'attention-required', reason: 'refreshed-execution-readiness-not-ready', preflightReport: refreshed };
      started = await api.startLifecyclePlan(planInput, { commandId, preflightReport: refreshed, resumeRunId: resume?.runId ?? null });
    }
  }
  if (started.status === 'attention-required') return started;
  if (started.status === 'closed') return { ...started, ...await completionReceipts(api, authorityStore.root, started.plan ?? planInput, started.state) };
  const { plan, runtimePolicy } = started;
  assert(runtimePolicy.hostOrchestrated, 'VISIBLE_LIFECYCLE_RUNTIME_REQUIRED', 'Visible lifecycle execution requires a host-orchestrated Runtime.');
  const trustedAgentAdapter = resolveVisibleHostAdapter(plan.run.runtimePluginId);
  assert(isVisibleHostAdapter(trustedAgentAdapter) && ['spawn', 'wait', 'result', 'reconcile', 'confirm', 'contain'].every(capability => trustedAgentAdapter.capabilities?.[capability]), 'VISIBLE_AGENT_HOST_COORDINATOR_UNAVAILABLE', 'Visible lifecycle execution requires a complete trusted Host Coordinator adapter.');
  const project = await projectRegistry.get(plan.project.id);
  const runtimeManifest = pluginHost.get(plan.run.runtimePluginId, 'agent-runtime').manifest;
  const configuredLimit = resolveConcurrencyLimit(project.policy?.maxConcurrency, project.policy?.maxConcurrency === AUTO_CONCURRENCY ? AUTO_CONCURRENCY_LIMIT : 1);
  const requestedLimit = resolveConcurrencyLimit(maxConcurrency, configuredLimit);
  const physicalLimit = sharedWorkspaceLimit(runtimeManifest, requestedLimit, started.state.features);
  const pendingReviewAtEntry = await hasPendingResumableIntervention(started.state, api.evidenceStore, authorityStore);
  let state = await applyPendingInterruptionReviews(api, started.state, commandId);
  const activeRunId = state.runId;
  const memoryRetry = await inspectRecoveredContinuousMemoryRetry({ state, project, authorityStore, evidenceStore: api.evidenceStore });
  if (!resume) {
    const outputBindingRetry = await inspectRecoveredOutputBindingRetry({ state, project, authorityStore, evidenceStore: api.evidenceStore });
    const headroomRetry = outputBindingRetry || memoryRetry ? null : await findHeadroomRetry(state, api.evidenceStore, project);
    const retry = outputBindingRetry ?? memoryRetry ?? headroomRetry;
    if (retry) state = (await api.kernel.reopenFeature(plan.project.id, activeRunId, {
      featureId: retry.featureId, reason: headroomRetry ? headroomRetryReason(headroomRetry) : retry.reason },
    { expectedRevision: state.revision, commandId: `${commandId}.${outputBindingRetry ? 'output-binding' : memoryRetry ? 'continuous-memory' : 'host-headroom'}.reopen.${retry.featureId}` })).state;
  }
  const hostCheckReviews = [...await inspectDevelopmentHostCheckReview(state, authorityStore, api.evidenceStore),
    ...await inspectDeliveryFailureRetries(state,api.evidenceStore),
    ...(resume && memoryRetry ? [memoryRetry] : []),
    ...((resume || state.metadata?.completionCarryover?.progressOnly)
      ? await historicalSealReviews(context, api, state, onGateProgress) : [])];
  const repairHistoricalResume = async featureId => {
    const review = hostCheckReviews.find(item => item.featureId === featureId && item.kind === 'historical-verification-seal');
    if (!review) return null;
    const repaired = await api.retryHistoricalSealBlocker(plan.project.id, activeRunId, featureId,
      `${commandId}.historical-seal.${review.submissionDigest}`);
    assert(repaired, 'VERIFICATION_SEAL_REPAIR_STALE', 'Historical seal proof changed before reopening.');
    return repaired;
  };
  const reviewedHostReason = featureId => {
    const review = hostCheckReviews.find(item => item.featureId === featureId);
    if (review?.kind === 'continuous-memory-recovery') return review.reason;
    if (review?.headroomRestored) return headroomRetryReason(review);
    if (review?.ownerRepair) return deliveryOwnerRetryReason(review);
    if (review?.toolchainResolved) return `The approved check ${review.checkId} has a newly resolved toolchain. Rerun the original check. Failure evidence: ${review.evidenceRef}`;
    return review ? review.kind==='delivery-failure-retry'
      ? `Repair the failed original Host check ${review.checkId} within the existing project boundary and remaining attempt budget. Failure evidence: ${review.evidenceRef}. Preserve all acceptance and resource limits; rerun fresh original checks. This is not a passing review or completion.`
      : `development-host-check-reviewed:${review.evidenceRef}` : null;
  };
  const historicalAtEntry = plan.intent.action === 'implement' && (resume || state.metadata?.completionCarryover?.progressOnly)
    && resume?.blockedFeatureId == null
    ? await api.reconcileHistoricalExpectation(plan.project.id, activeRunId, `${commandId}.entry-historical-expectation.${state.revision}`)
    : null;
  if (historicalAtEntry) state = historicalAtEntry;
  if (resume) {
    assert(activeRunId === resume.runId, 'LIFECYCLE_RESUME_RUN_MISMATCH', 'Lifecycle execution selected a different Run.');
    const inputBindingRepairs = await inspectVerificationInputRepairs(state, plan.run.executionWorkspaceRoot, project.workspace.excluded ?? []);
    const interruptionReviews = reviewableInterruptions(state);
    // Settling a committed diagnostic can reopen the parent, reserve a
    // clarification, or exhaust its allowance. Let the shared loop resolve
    // that new frontier; it is not drift of the original resume selection.
    assert(pendingReviewAtEntry || historicalAtEntry ? resume.blockedFeatureId === null
      : selectBlockedResumeFeature(state, { inputBindingRepairs, interruptionReviews, hostCheckReviews }) === resume.blockedFeatureId,
      'LIFECYCLE_RESUME_FEATURE_MISMATCH', 'The blocked Feature set changed after resume planning.');
    if (resume.blockedFeatureId) {
      const blocked = state.features.find(feature => feature.id === resume.blockedFeatureId);
      assert(blocked?.state === 'blocked', 'LIFECYCLE_RESUME_FEATURE_STALE', 'The selected blocked Feature changed before reopening.');
      assert(!state.leases.some(lease => lease.status === 'active') && !state.dispatches.some(dispatch => ['requested', 'assigned'].includes(dispatch.status)),
        'LIFECYCLE_RESUME_TRANSPORT_ACTIVE', 'Blocked Feature cannot be reopened while transport is active.');
      const repaired = inputBindingRepairs.some(item => item.featureId === blocked.id)
        ? await api.repairVerificationInputBlocker(plan.project.id, activeRunId, blocked.id, `${commandId}.resume`)
        : await repairHistoricalResume(blocked.id);
      assert(!inputBindingRepairs.some(item => item.featureId === blocked.id) || repaired,
        'VERIFICATION_INPUT_REPAIR_STALE', 'Input binding proof changed before reopening.');
      const directOwnerRepair = hostCheckReviews.some(item => item.featureId === blocked.id && item.ownerRepair);
      const reviewed = !repaired && !directOwnerRepair && interruptionReviews.some(item => item.feature.id === blocked.id)
        ? await api.scheduleInterruptionReview(plan.project.id, activeRunId, blocked.id, `${commandId}.resume.diagnose`) : null;
      state = repaired?.state ?? reviewed?.state ?? (await api.kernel.reopenFeature(plan.project.id, activeRunId,
        { featureId: blocked.id, reason: reviewedHostReason(blocked.id) ?? 'implement-automatic-continuation' },
        { expectedRevision: state.revision, commandId: `${commandId}.resume.reopen.${blocked.id}` })).state;
    }
  } else if (state.metadata?.completionCarryover?.progressOnly && !pendingReviewAtEntry && !historicalAtEntry) {
    // Starting the sealed replacement is an explicit implement invocation.
    // Migration itself preserved every blocker and never started work.
    const inputBindingRepairs = await inspectVerificationInputRepairs(state, plan.run.executionWorkspaceRoot, project.workspace.excluded ?? []);
    const interruptionReviews = reviewableInterruptions(state);
    const featureId = selectBlockedResumeFeature(state, { inputBindingRepairs, interruptionReviews, hostCheckReviews });
    const repaired = featureId && inputBindingRepairs.some(item => item.featureId === featureId)
      ? await api.repairVerificationInputBlocker(plan.project.id, activeRunId, featureId, `${commandId}.partial-carryover`)
      : featureId ? await repairHistoricalResume(featureId) : null;
    assert(!inputBindingRepairs.some(item => item.featureId === featureId) || repaired,
      'VERIFICATION_INPUT_REPAIR_STALE', 'Input binding proof changed before reopening.');
    const reviewed = featureId && !repaired && interruptionReviews.some(item => item.feature.id === featureId)
      ? await api.scheduleInterruptionReview(plan.project.id, activeRunId, featureId, `${commandId}.partial-carryover.diagnose`) : null;
    if (featureId) state = repaired?.state ?? reviewed?.state ?? (await api.kernel.reopenFeature(plan.project.id, activeRunId,
      { featureId, reason: reviewedHostReason(featureId) ?? 'implement-migrated-partial-continuation' },
      { expectedRevision: state.revision, commandId: `${commandId}.partial-carryover.reopen.${featureId}` })).state;
  }
  const rounds = [];
  const blockedFeatures = current => current.features
    .filter(feature => ['blocked', 'failed-budget'].includes(feature.state))
    .map(feature => ({
      id: feature.id,
      state: feature.state,
      blocker: structuredClone(feature.blocker ?? null),
      allowedPaths: [...feature.allowedPaths],
      verificationOutputPaths: [...(feature.metadata?.verificationOutputPaths ?? [])],
      ...(feature.state === 'failed-budget' ? { budgetAttention: (() => {
        const submission = [...current.submissions].reverse().find(item => item.featureId === feature.id);
        const attempt = submissionAttempt(current, feature, submission);
        return attempt ? { attemptKey: attempt.key, budgetKind: attempt.budgetKind ?? 'legacy-failure',
          used: attempt.budgetKind === 'progress' ? attempt.used : attempt.failures, limit: attempt.limit,
          next: 'request-explicit-bounded-budget-extension', replanRequired: false } : null;
      })() } : {}),
    }));
  const retryFailedGates = async results => {
    if (plan.intent.action === 'prerelease') return null;
    if (!continuousPolicy(state)&&gateDiagnosticAttempts >= 5 || !results.some(gate => ['failed', 'environment-failed', 'budget-exceeded'].includes(gate.status))) return null;
    state = await authorityStore.read(plan.project.id, activeRunId);
    const profile = api.profileRegistry.get(state.profile.id);
    if (!profile.createGateDiagnosticReview) return null;
    if (state.leases.some(lease => lease.status === 'active')
      || state.dispatches.some(dispatch => ['requested', 'assigned'].includes(dispatch.status))) return null;
    if (!state.features.every(isExecutionComplete)) return null;
    const scheduled = await api.kernel.scheduleGateDiagnosticReview(plan.project.id, activeRunId, { gateResults: results }, { expectedRevision: state.revision, commandId: `${commandId}.gate-diagnostic.${state.revision}` });
    if (!scheduled.result.scheduled) return null;
    const resumed = await continueVisibleLifecyclePlan(context, api, planInput, { commandId, preflightReport, maxConcurrency, maxRounds, forceFreshGates, onGateProgress,
      gateDiagnosticAttempts: gateDiagnosticAttempts + 1, continuedStart: { ...started, state: scheduled.state } });
    return { ...resumed, rounds: [...rounds, ...(resumed.rounds ?? [])] };
  };
  const coordinatorRoundLimit = continuousPolicy(state) || plan.intent.preset === 'release-exhaustive' || plan.intent.action === 'implement'
    || (plan.intent.action === 'produce' && state.profile.id === 'collection-batch') ? Infinity : maxRounds;
  let completedRounds = 0;
  while (completedRounds < coordinatorRoundLimit) {
    const roundStarted = performance.now();
    const timing = { spawnMs: 0, waitMs: 0, resultMs: 0, registrationMs: 0 };
    state = await authorityStore.read(plan.project.id, activeRunId);
    if (state.status === 'closed') return { status: 'closed', planDigest: plan.planDigest, rounds, state, ...await completionReceipts(api, authorityStore.root, plan, state) };
    if (state.metadata?.operatorStop?.requested) {
      for (const lease of state.leases.filter(item => item.status === 'active')) await trustedAgentAdapter.contain({
        agentId: lease.agentId, dispatchId: lease.dispatchId, runtimeReceipt: lease.runtimeReceipt,
        hostSpawnReceipt: lease.runtimeReceipt?.hostSpawnReceipt, reason: 'user-stop' });
      return { status: 'attention-required', reason: 'user-stop', planDigest: plan.planDigest, rounds, state };
    }
    const activeLeases = state.leases.filter(lease => lease.status === 'active');
    let featureGates = null;
    if (!activeLeases.length) {
      featureGates = await runPendingFeatureGates({ harness: api, projectId: plan.project.id, runId: activeRunId, onProgress: onGateProgress });
      state = featureGates.state;
      let requested = state.dispatches.filter(dispatch => dispatch.status === 'requested');
      if (!requested.length && !state.features.every(isExecutionComplete)) {
        const scheduled = await api.dispatch(plan.project.id, activeRunId, { maxConcurrency: physicalLimit, runtimePluginId: plan.run.runtimePluginId }, { expectedRevision: state.revision, commandId: `${commandId}.schedule.${state.revision}` });
        state = scheduled.state;
        requested = scheduled.result.dispatches;
      }
      for (const dispatch of requested.slice(0, physicalLimit)) {
        const compiled = await api.readDispatchPacket(plan.project.id, activeRunId, dispatch.dispatchId);
        // Persist every immutable packet before exposing its Prompt to a Host.
        // Transport availability must not depend on a list of Prompt versions.
        const packetFile = assertInside(authorityStore.root, `${compiled.packet.outputRef}.dispatch-packet.json`, 'Dispatch packet transport');
        const packetBytes = canonicalize(compiled.packet);
        assert(sha256(packetBytes) === compiled.prompt.packetDigest, 'DISPATCH_PACKET_TRANSPORT_DIGEST_MISMATCH', 'Dispatch packet transport differs from the generated Prompt.');
        await atomicWrite(packetFile, packetBytes, { root: authorityStore.root });
        let spawned = null;
        let runtimeReceipt = null;
        try {
          const spawnStarted = performance.now();
          spawned = await trustedAgentAdapter.spawn({
            projectId: plan.project.id,
            runId: activeRunId,
            dispatchId: dispatch.dispatchId,
            packetDigest: dispatch.packetDigest,
            promptDigest: compiled.prompt.promptDigest,
            prompt: compiled.prompt.text,
            packet: structuredClone(compiled.packet),
          });
          timing.spawnMs += performance.now() - spawnStarted;
          assert(spawned?.agentId && spawned.visibility?.mode === 'user-visible' && spawned.visibility.surface && spawned.visibility.inspectRef, 'VISIBLE_AGENT_HOST_SPAWN_RECEIPT_INVALID', 'Host spawn must return an Agent identity and inspectable user-visible task reference.');
          state = await authorityStore.read(plan.project.id, activeRunId);
          runtimeReceipt = {
            runtimePluginId: plan.run.runtimePluginId,
            agentId: spawned.agentId,
            dispatchId: dispatch.dispatchId,
            packetDigest: dispatch.packetDigest,
            resultContractDigest: dispatch.execution?.result?.contractDigest ?? null,
            prompt: { contractVersion: compiled.prompt.contractVersion, codecPluginId: compiled.prompt.codecPluginId, codecPluginVersion: compiled.prompt.codecPluginVersion, packetDigest: compiled.prompt.packetDigest, promptDigest: compiled.prompt.promptDigest },
            visibility: structuredClone(spawned.visibility),
            hostSpawnReceipt: structuredClone(spawned.receipt ?? null),
          };
          await api.bindDispatch(plan.project.id, activeRunId, { dispatchId: dispatch.dispatchId, agentId: spawned.agentId, runtimeReceipt }, { expectedRevision: state.revision, commandId: `${commandId}.bind.${dispatch.dispatchId}` });
        } catch (error) {
          if (spawned && error.details?.leaseBound !== true) {
            try {
              await trustedAgentAdapter.contain({ agentId: spawned.agentId, dispatchId: dispatch.dispatchId, runtimeReceipt, hostSpawnReceipt: spawned.receipt ?? null, reason: error.code ?? 'lease-bind-failed' });
            } catch (containmentError) {
              error.details = { ...(error.details ?? {}), containmentError: { code: containmentError.code ?? 'VISIBLE_AGENT_HOST_CONTAINMENT_FAILED', message: containmentError.message } };
            }
          }
          throw error;
        }
      }
    }
    state = await authorityStore.read(plan.project.id, activeRunId);
    const leases = state.leases.filter(lease => lease.status === 'active');
    if (!leases.length) {
      if (state.features.every(isExecutionComplete)) break;
      const advanced = await advanceIdleInterruption({ context, api, state, project, commandId, onProgress: onGateProgress });
      if (advanced) { state = advanced; continue; }
      if (featureGates && !featureGates.ok) {
        if (state.profile.id === 'collection-batch' && plan.intent.action === 'produce') {
          const retried = await retryFailedGates(featureGates.results);
          if (retried) return retried;
        }
        return { status: 'attention-required', reason: 'feature-gates-not-passed', planDigest: plan.planDigest, rounds, gates: featureGates.results, state };
      }
      if (state.profile.id === 'collection-batch' && plan.intent.action === 'produce') {
        const exhaustion = api.profileRegistry.get(state.profile.id).project(state).collectionExhaustion;
        if (exhaustion?.onlyEngineRemaining && plan.stopCondition.requiredFinalGates?.includes('collection-produce-exhaustion-verify')) {
          const inventory = await verifyCollectionScenarioInventories({ workspaceRoot: plan.run.executionWorkspaceRoot, state });
          if (!inventory.ok) return { status: 'attention-required', reason: 'collection-scenario-inventory-mismatch', planDigest: plan.planDigest,
            rounds, collectionExhaustion: exhaustion, inventory, blockedFeatures: blockedFeatures(state), state };
          const gateRunner = new ProjectGateRunner({ harness: api, onProgress: onGateProgress });
          const gates = await gateRunner.run({ projectId: plan.project.id, runId: activeRunId, scope: 'final', forceFresh: true,
            gateIds: plan.stopCondition.requiredFinalGates });
          state = gates.state;
          if (!gates.results.every(gate => gate.status === 'passed')) return await retryFailedGates(gates.results)
            ?? { status: 'attention-required', reason: 'collection-exhaustion-gates-not-passed', planDigest: plan.planDigest, rounds, gates: gates.results, state };
          return { status: 'attention-required', reason: 'engine-only-blocked', planDigest: plan.planDigest,
            rounds, gates: gates.results, collectionExhaustion: exhaustion, inventory, blockedFeatures: blockedFeatures(state), state };
        }
      }
      const reason = visibleLifecycleStopReason(state);
      rounds.push({ round: completedRounds + 1, status: 'attention-required', reason });
      return { status: 'attention-required', reason, planDigest: plan.planDigest, rounds, blockedFeatures: blockedFeatures(state), state };
    }
    let terminalLeaseObserved = false;
    const observations = [];
    for (const lease of leases) {
      const dispatch = state.dispatches.find(item => item.dispatchId === lease.dispatchId);
      const waitStarted = performance.now();
      const waited = await api.recoverExecutionAction({name:'host.wait',mode:'read',target:lease.featureId},
        ()=>trustedAgentAdapter.wait({ agentId: lease.agentId, dispatchId: lease.dispatchId, visibility: structuredClone(lease.runtimeReceipt.visibility), runtimeReceipt: structuredClone(lease.runtimeReceipt) }));
      timing.waitMs += performance.now() - waitStarted;
      state = await authorityStore.read(plan.project.id, activeRunId);
      const heartbeat = await api.recordHeartbeat(plan.project.id, activeRunId, { leaseId: lease.leaseId, dispatchId: lease.dispatchId, agentId: lease.agentId, progress: waited?.progress ?? waited?.status ?? 'completed' }, { expectedRevision: state.revision, commandId: `${commandId}.heartbeat.${lease.dispatchId}.${state.revision}` });
      state = heartbeat.state;
      observations.push({ lease, dispatch, waited });
    }
    // Co-scheduled writers finish their source edits before any Host build or
    // result attribution. Partial/failed results are retained through the same
    // native transport; a slow peer is observed rather than time-limited.
    if (leases.length > 1 && observations.some(row => !['completed', 'failed', 'blocked'].includes(row.waited?.status))) continue;
    for (const { lease, dispatch, waited } of observations) {
      if (!['completed', 'failed', 'blocked'].includes(waited?.status)) continue;
      terminalLeaseObserved = true;
      const resultStarted = performance.now();
      const transported = await api.recoverExecutionAction({name:'host.result',mode:'read',target:lease.featureId},
        ()=>trustedAgentAdapter.result({ agentId: lease.agentId, dispatchId: lease.dispatchId, visibility: structuredClone(lease.runtimeReceipt.visibility), runtimeReceipt: structuredClone(lease.runtimeReceipt) }));
      timing.resultMs += performance.now() - resultStarted;
      assert(transported?.result, 'VISIBLE_AGENT_STRUCTURED_RESULT_REQUIRED', 'Host result transport must return a structured Agent result.');
      // Registration rechecks the Lease and renews it through the trusted Host
      // only if transport or verification has outlasted the heartbeat window.
      state = await authorityStore.read(plan.project.id, activeRunId);
      const feature = state.features.find(item => item.id === dispatch.featureId);
      let businessResult = transported.result;
      let hostResultReceipt = transported.receipt ?? null;
      let runtimeEvidence = transported.runtimeEvidence ?? {};
      let rejected = null;
      try {
        const validatedPreview = validateBusinessResult(businessResult, { conversationVisible: true, repair: Boolean(feature?.metadata?.repairFindingId), feature, allowVerificationReady: true });
        const preview = await resolvePlanAmendmentResult({ state, feature, result: validatedPreview,
          workspaceRoot: state.metadata?.workspace?.root ?? plan.run.executionWorkspaceRoot });
        validateProfileResult({ profile: api.profileRegistry.get(state.profile.id), state, feature, result: preview.result });
      }
      catch (error) {
        if (!isResultCorrection(error) || !['completed', 'blocked', 'verification-ready'].includes(businessResult.status) || !hostResultReceipt?.observationRequestDigest) throw error;
        if (error.code.startsWith('REPAIR_') && !feature?.metadata?.repairFindingId) throw error;
        if (error.code.startsWith('QUALITY_') && !feature?.metadata?.qualityReview) throw error;
        rejected = rejectVisibleResult({ error, result: businessResult, receipt: hostResultReceipt, runtimeReceipt: lease.runtimeReceipt, agentId: lease.agentId, dispatchId: dispatch.dispatchId, packetDigest: dispatch.packetDigest });
        businessResult = rejected.result;
        hostResultReceipt = rejected.receipt;
        runtimeEvidence = { ...runtimeEvidence, resultRejection: rejected.rejection };
      }
      let submitted;
      const registrationStarted = performance.now();
      try {
        submitted = await recordResultContinuously(api, plan.project.id, activeRunId, dispatch.dispatchId, businessResult, { commandId: `${commandId}.submit.${dispatch.dispatchId}`,
          onVerificationProgress: onGateProgress, runtimeEvidence: { ...runtimeEvidence, hostWaitReceipt: waited?.receipt ?? null, hostResultReceipt } });
      } catch (error) {
        if (rejected || !isResultCorrection(error) || !['completed', 'blocked', 'verification-ready'].includes(businessResult.status) || !hostResultReceipt?.observationRequestDigest) throw error;
        if (error.code.startsWith('REPAIR_') && !feature?.metadata?.repairFindingId) throw error;
        if (error.code.startsWith('QUALITY_') && !feature?.metadata?.qualityReview) throw error;
        rejected = rejectVisibleResult({ error, result: businessResult, receipt: hostResultReceipt, runtimeReceipt: lease.runtimeReceipt, agentId: lease.agentId, dispatchId: dispatch.dispatchId, packetDigest: dispatch.packetDigest });
        businessResult = rejected.result;
        hostResultReceipt = rejected.receipt;
        runtimeEvidence = { ...runtimeEvidence, resultRejection: rejected.rejection };
        submitted = await recordResultContinuously(api, plan.project.id, activeRunId, dispatch.dispatchId, businessResult, { commandId: `${commandId}.submit.${dispatch.dispatchId}`,
          onVerificationProgress: onGateProgress, runtimeEvidence: { ...runtimeEvidence, hostWaitReceipt: waited?.receipt ?? null, hostResultReceipt } });
      }
      timing.registrationMs += performance.now() - registrationStarted;
      state = submitted.state;
      // Application may reject a claimed delivery completion after actual
      // verification. Continuation follows the accepted Authority result.
      businessResult = state.submissions.find(item => item.dispatchId === dispatch.dispatchId)?.result ?? businessResult;
      if (isIntervention(feature)) {
        const reviewed = await api.applyInterruptionReview(plan.project.id, activeRunId, feature.id,
          `${commandId}.review.${dispatch.dispatchId}`);
        if (reviewed) state = reviewed.state;
        continue;
      }
      const qualityScopePaths = businessResult.status === 'blocked' && businessResult.failureClass === 'scope-blocker'
        ? safeQualityScopePaths(feature, businessResult.blocker, plan.run.executionWorkspaceRoot) : [];
      const projectLocalScopePaths = shouldRetryProjectLocalScope({
        feature, result: businessResult, state, workspaceRoot: plan.run.executionWorkspaceRoot,
      });
      const submission = state.submissions.find(item => item.dispatchId === dispatch.dispatchId);
      if (executionAccessOf(feature) && businessResult.status === 'blocked'
        && businessResult.blocker?.code === 'EXECUTION_ACCESS_EXPANSION_REQUIRED') {
        state = (await api.kernel.reopenFeature(plan.project.id, activeRunId, { featureId: feature.id,
          reason: `${SERIAL_ACCESS_FALLBACK} Continue the same complete task with sole-writer scheduling inside the unchanged project boundary. Explain any project-local path adjustment. Original checks, acceptance and failure history remain unchanged.` },
        { expectedRevision: state.revision, commandId: `${commandId}.serialize.${dispatch.dispatchId}` })).state;
        continue;
      }
      const inputReady = businessResult.blocker?.code === INPUT_BINDING_BLOCKER
        && (await inspectVerificationInputRepairs(state, plan.run.executionWorkspaceRoot, project.workspace.excluded ?? []))
          .some(item => item.featureId === feature.id);
      const deliveryOwnerRepair = businessResult.status === 'blocked' && businessResult.failureClass === 'implementation-incomplete'
        && feature.metadata?.deliveryBatch && (await inspectDeliveryFailureRetries(state, api.evidenceStore, project))
          .find(review => review.featureId === feature.id && review.ownerRepair);
      const eligible = [
        ['input-binding', inputReady],
        ['native-interruption', businessResult.failureClass === 'runtime-interrupted'
          && await api.canRecoverNativeInterruption(plan.project.id, activeRunId, feature.id)],
        ['result-correction', rejected && submitted.result.featureState === 'blocked'],
        ['delivery-owner-repair', deliveryOwnerRepair],
        ['quality-scope', businessResult.status === 'blocked' && businessResult.failureClass === 'scope-blocker' && qualityScopePaths.length > 0],
        ['project-local-scope', projectLocalScopePaths.length > 0],
        ['verification-path', shouldRetryImplementationVerificationPath({ feature, result: businessResult, state })],
        ['implementation-progress', shouldContinueImplementationProgress({ feature, result: businessResult, state, submission })],
        ['handoff-correction', shouldCorrectImplementationHandoff({ state, feature: state.features.find(item => item.id === feature.id), submission, commandId })],
        ['collection-progress', shouldContinueCollectionProgress({ feature, result: businessResult, state, submission })],
      ];
      const policy = decideInterruption({ ...interruptionContext(state, feature), capabilities: eligible.map(([id, ready]) => ({
        id, operation: 'repair', available: Boolean(ready), authorized: Boolean(ready), evidenceBound: Boolean(ready) })) });
      const selected = policy.capabilityId;
      if (selected) state = (await api.recordInterruptionDecision(plan.project.id, activeRunId, policy,
        `${commandId}.interruption.${dispatch.dispatchId}`)).state;
      const inputRepair = selected === 'input-binding'
        ? await api.repairVerificationInputBlocker(plan.project.id, activeRunId, feature.id, `${commandId}.input-repair.${dispatch.dispatchId}`) : null;
      if (inputRepair) {
        state = inputRepair.state;
      } else if (selected === 'native-interruption') {
        state = (await api.kernel.reopenFeature(plan.project.id, activeRunId, { featureId: feature.id,
          reason: 'Verified original native interruption and unchanged source; continue the same task within its existing allowance.' },
        { expectedRevision: state.revision, commandId: `${commandId}.native-interruption.${dispatch.dispatchId}` })).state;
      } else if (selected === 'result-correction') {
        const prefix = executionAccessOf(feature) && rejected.rejection?.code === 'RESULT_CHANGED_FILES_MISMATCH'
          ? `${SERIAL_ACCESS_FALLBACK} ` : '';
        const reopened = await api.kernel.reopenFeature(plan.project.id, activeRunId, {
          featureId: feature.id,
          reason: `${prefix}${rejected.result.summary}. Reinspect the current source and correct the rejected result before reporting completion.`,
        }, { expectedRevision: state.revision, commandId: `${commandId}.reopen.${dispatch.dispatchId}` });
        state = reopened.state;
      } else if (selected === 'delivery-owner-repair') {
        state = (await api.kernel.reopenFeature(plan.project.id, activeRunId, {
          featureId: feature.id, reason: deliveryOwnerRetryReason(deliveryOwnerRepair),
        }, { expectedRevision: state.revision, commandId: `${commandId}.delivery-owner-repair.${dispatch.dispatchId}` })).state;
      } else if (selected === 'quality-scope') {
        const added = qualityScopePaths;
        const reopened = await api.kernel.reopenFeature(plan.project.id, activeRunId, {
          featureId: feature.id, additionalAllowedPaths: added,
          reason: `Continue the same quality repair from the committed scope blocker. The additional source paths ${added.join(', ')} were checked against the pinned project repair scope; retain prior repair and verification evidence.`,
        }, { expectedRevision: state.revision, commandId: `${commandId}.quality-scope-reopen.${dispatch.dispatchId}` });
        state = reopened.state;
      } else if (selected === 'project-local-scope') {
        const tag = `project-local-scope-reopen:${state.sourceDigest}`;
        const reopened = await api.kernel.reopenFeature(plan.project.id, activeRunId, {
          featureId: feature.id,
          reason: `[${tag}] All reported paths (${projectLocalScopePaths.join(', ')}) are already inside projectFilePolicy.roots and outside protectedPaths. Under project-files/1, allowedPaths/forbiddenPaths/deliveryBatch.writePaths are planning references only. Apply the minimal project-local fix directly without requesting Amend, record each path outside allowedPaths in scopeAdjustments, preserve all approved obligations and checks, and verify before returning verification-ready.`,
        }, { expectedRevision: state.revision, commandId: `${commandId}.project-local-scope-reopen.${dispatch.dispatchId}` });
        state = reopened.state;
      } else if (selected === 'verification-path') {
        const reopened = await api.kernel.reopenFeature(plan.project.id, activeRunId, {
          featureId: feature.id,
          reason: `The verification path is outside this Dispatch's output allowance. Inspect the check's output route and repair it only within allowedPaths, then retry the check. If no in-scope repair exists, report the exact path and blocker again. Prior evidence: ${businessResult.blocker?.summary ?? businessResult.summary}`,
        }, { expectedRevision: state.revision, commandId: `${commandId}.verification-path-reopen.${dispatch.dispatchId}` });
        state = reopened.state;
      } else if (selected === 'implementation-progress') {
        const reopened = await api.kernel.reopenFeature(plan.project.id, activeRunId, {
          featureId: feature.id,
          reason: `Implementation or acceptance progress was submitted, but the approved project-owned implementation remains incomplete. Continue the next final-target step and remaining obligations from current source and prior evidence. Partial implementation checkpoints are not final acceptance. Prior progress: ${businessResult.summary}`,
        }, { expectedRevision: state.revision, commandId: `${commandId}.implementation-progress-reopen.${dispatch.dispatchId}` });
        state = reopened.state;
      } else if (selected === 'handoff-correction') {
        const continuation = dispatch.execution.implementationContinuation;
        const reopened = await api.kernel.reopenFeature(plan.project.id, activeRunId, {
          featureId: feature.id, reason: implementationHandoffCorrectionReason(commandId, feature, continuation),
        }, { expectedRevision: state.revision, commandId: `${commandId}.implementation-handoff-correction.${dispatch.dispatchId}` });
        state = reopened.state;
      } else if (selected === 'collection-progress') {
        const reopened = await api.kernel.reopenFeature(plan.project.id, activeRunId, {
          featureId: feature.id,
          reason: `Verified Collection source progress was submitted, and in-scope work remains. Continue from the current source and prior Submission. Prior progress: ${businessResult.summary}`,
        }, { expectedRevision: state.revision, commandId: `${commandId}.collection-progress-reopen.${dispatch.dispatchId}` });
        state = reopened.state;
      }
    }
    // A running Agent may require many Host waits. Only a terminal result
    // consumes the coordination budget; heartbeats are not work rounds.
    if (!terminalLeaseObserved) continue;
    completedRounds += 1;
    rounds.push({ round: completedRounds, status: 'progressed', revision: state.revision, physicalLimit, timing: Object.fromEntries(Object.entries(timing).map(([key, value]) => [key, Math.round(value)])), elapsedMs: Math.round(performance.now() - roundStarted) });
  }
  state = await authorityStore.read(plan.project.id, activeRunId);
  if (!state.features.every(isExecutionComplete)) return { status: 'attention-required', reason: 'visible-coordinator-round-limit', planDigest: plan.planDigest, rounds, state };
  const gateRunner = new ProjectGateRunner({ harness: api, onProgress: onGateProgress });
  const featureGates = await runPendingFeatureGates({ harness: api, projectId: plan.project.id, runId: activeRunId, onProgress: onGateProgress });
  if (!featureGates.ok) return { status: 'attention-required', reason: 'feature-gates-not-passed', planDigest: plan.planDigest, rounds, gates: featureGates.results, state: featureGates.state };
  const stableGateIds = (featureGates.state.metadata?.gateRecipes ?? []).filter(recipe => recipe.scope === 'stable' && recipe.required !== false).map(recipe => recipe.id);
  if (stableGateIds.length) {
    const stable = (state.profile.config.repairOnly ? previousFreshGates(featureGates.state, 'stable', stableGateIds) : null) ?? await gateRunner.run({ projectId: plan.project.id, runId: activeRunId, scope: 'stable', forceFresh: true, gateIds: stableGateIds });
    if (!stable.results.every(gate => gate.status === 'passed')) return await retryFailedGates(stable.results) ?? { status: 'attention-required', reason: 'stable-gates-not-passed', planDigest: plan.planDigest, rounds, gates: stable, state: stable.state };
  }
  const finalForceFresh = plan.intent.action === 'prerelease' ? false : forceFreshGates;
  const gates = plan.stopCondition.requiredFinalGates?.length
    ? (state.profile.config.repairOnly ? previousFreshGates(state, 'final', plan.stopCondition.requiredFinalGates) : null) ?? await gateRunner.run({ projectId: plan.project.id, runId: activeRunId, scope: 'final', forceFresh: finalForceFresh, gateIds: plan.stopCondition.requiredFinalGates })
    : { results: [], state };
  state = await authorityStore.read(plan.project.id, activeRunId);
  if (!gates.results.every(gate => gate.status === 'passed')) return await retryFailedGates(gates.results) ?? { status: 'attention-required', reason: 'final-gates-not-passed', planDigest: plan.planDigest, rounds, gates, state };
  const closure = api.profileRegistry.get(state.profile.id).canClose(profileState(state));
  if (!closure.ok) return { ...(await finishExhaustedQualityRun(api, plan, state, commandId, closure.reason)
    ?? { status: 'attention-required', reason: closure.reason, planDigest: plan.planDigest, state }), rounds, gates };
  const closed = await api.kernel.closeRun(plan.project.id, activeRunId, {}, { expectedRevision: state.revision, commandId: `${commandId}.close` });
  return { status: 'closed', planDigest: plan.planDigest, rounds, gates, state: closed.state, ...await completionReceipts(api, authorityStore.root, plan, closed.state) };
};

const withPlanArtifact = async (context, result) => result?.state
  ? { ...result, planApprovalArtifact: await ensurePlanApprovalArtifact(context.authorityStore.root, result.state) }
  : result;

const executeWithInterruptionPolicy = async (context, api, plan, options, operation) => {
  const recovery=createActionRecovery({context,api,plan,onProgress:options?.onGateProgress});
  const recoveredApi=recoveryAwareApi(api,recovery,context.authorityStore);
  try {
    const result = await operation(recoveredApi);
    return withPlanArtifact(context, await sealInterruptionOutcome(context, recoveredApi, plan, result, options?.onGateProgress));
  } catch (error) {
    // Unknown failures receive a real bounded read-only inspection, not static "attempted" prose.
    if(!error.details?.actionRecovery){
      const {body}=await recovery.diagnose(error,{name:'lifecycle-boundary',mode:'observe'});
      error.details={...error.details,actionRecovery:body};
    }
    error.details = { ...error.details, interruption: describeInterruptionError(error, { plan }) };
    throw error;
  }
};
export const executeHeadlessLifecyclePlan = async (context, api, planInput, options = {}) => executeWithInterruptionPolicy(context, api, planInput,options,
  recoveredApi => runHeadlessLifecyclePlan(context, recoveredApi, planInput, options));
export const executeVisibleLifecyclePlan = async (context, api, planInput, options = {}) => executeWithInterruptionPolicy(context, api, planInput,options,
  recoveredApi => continueVisibleLifecyclePlan(context, recoveredApi, planInput, { ...options, continuedStart: null, gateDiagnosticAttempts: 0 }));
