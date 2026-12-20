#!/usr/bin/env node
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHarness } from '../../../../src/application/harness.mjs';
import { ExtensionRegistry } from '../../../../src/platform/extensions/registry.mjs';
import { loadReleaseIdentity } from '../../../../src/application/release-identity.mjs';
import { validateActiveReleaseBinding } from '../lib/active-release-binding.mjs';
import { createCodexCollaborationHostAdapter } from '../lib/codex-collaboration-host-adapter.mjs';
import { assertMachineBoundQualityTransport } from '../lib/stdio-host-exchange.mjs';
import { createHookHostExchange } from '../lib/hook-host-exchange.mjs';
import { createCodexRolloutHostExchange } from '../lib/codex-rollout-host-exchange.mjs';
import { createRolloutSpawnClaims } from '../lib/codex-rollout-spawn-claim.mjs';
import { assertLocalProcessGateHost } from '../lib/local-process-gate-readiness.mjs';
import { createHostExchangeDiagnosticWriter } from '../lib/host-exchange-diagnostics.mjs';
import { resolveVisibleLifecycleIntentArgument } from '../lib/visible-lifecycle-intent-reference.mjs';
import { canRefreshReadinessLineage, createPlannedLifecycleEvent, createPreflightLifecycleEvent, createThrottledGateProgressEmitter, preRunProcessGateRetry } from '../lib/visible-lifecycle-events.mjs';
import { captureSourceManifest } from '../../../../src/platform/workflow/source-manifest.mjs';
import { classifyLocalIncident } from '../../../../src/application/local-incident.mjs';
import { resolveCommandIntent } from '../../../../src/platform/extensions/command-contract.mjs';
import { historicalExpectationSelector } from '../../../../src/application/historical-expectation-change.mjs';
import { selectAmendmentContinuationRun, selectImplementationContinuationRun, selectQualityContinuationRun } from '../../../../src/application/lifecycle-resume.mjs';
import { readVerifiedRunHistory } from '../../../../src/application/authority-history-reader.mjs';
import { retireUnresumableQualityRun } from '../../../../src/application/quality-run-retirement.mjs';
import { describeInterruptionError } from '../../../../src/application/interruption-outcome.mjs';
import { coordinationRecoveryDirective } from '../../../../src/application/coordination-recovery.mjs';
import { preserveVisibleResult } from '../lib/visible-lifecycle-result.mjs';
import { createCodexUserCommandHost } from '../lib/codex-user-command.mjs';
import { createLifecycleCommandBoundary } from '../../../../src/application/lifecycle-command-context.mjs';
import { monitorVisibleCoordination } from '../lib/visible-coordination-monitor.mjs';

const samePath = (left, right) => process.platform === 'win32'
  ? resolve(left).toLowerCase() === resolve(right).toLowerCase()
  : resolve(left) === resolve(right);

const emit = value => process.stdout.write(`${JSON.stringify({ protocolVersion: '1.0', ...value })}\n`);
const emitRetirementPreflight = (intent, state, code, message) => {
  emit({ kind: 'codex-visible-lifecycle-event', phase: 'preflight', commandId: intent.commandId,
    intentDigest: intent.intentDigest, executionReady: false,
    checks: [{ id: 'quality-prior-run', ready: false, issueCount: 1,
      issues: [{ code, message, runId: state.runId }], omittedIssues: 0 }],
    checkSummary: { total: 1, ready: 0, blockers: 1, omittedBlockers: 0 },
    writeProbe: { attempted: false, ready: true, cleaned: true },
    lineage: { action: 'block', reasonCode: code } });
  process.exitCode = 2;
};
let localIncidentContext = null;
let runCreationAttempted = false;
const renderWorkflowInput = (value, intent) => {
  if (value === '{command-timestamp}') return Date.parse(intent.createdAt);
  if (typeof value === 'string') return value.replaceAll('{target}', intent.command.target);
  if (Array.isArray(value)) return value.map(item => renderWorkflowInput(item, intent));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, renderWorkflowInput(item, intent)]));
  return value;
};

const main = async () => {
  const preflightOnly = process.argv.length === 5 && process.argv[4] === '--preflight-only';
  if (![4, 5].includes(process.argv.length) || process.argv[2] !== '--intent' || (process.argv.length === 5 && !preflightOnly)) throw Object.assign(new Error('Usage: visible-lifecycle-coordinator.mjs --intent <base64url-intent> [--preflight-only]'), { code: 'VISIBLE_LIFECYCLE_COORDINATOR_ARGUMENTS_INVALID' });
  const intent = await resolveVisibleLifecycleIntentArgument(process.argv[3]);
  const lifecycleCommandHost = createCodexUserCommandHost({ intent });
  const commandRoot = intent.project.workspaceId ? resolve(intent.harness.dataRoot, 'workspaces', intent.project.workspaceId) : intent.harness.dataRoot;
  const lifecycleCommandBoundary = createLifecycleCommandBoundary({ root: commandRoot, host: lifecycleCommandHost });
  const execute = () => coordinate(intent, lifecycleCommandBoundary, preflightOnly);
  return lifecycleCommandBoundary.run({ commandId: intent.commandId }, () =>
    intent.harness.release.mode === 'source-link' && !preflightOnly
      ? monitorVisibleCoordination(intent, execute) : execute());
};

const coordinate = async (intent, lifecycleCommandBoundary, preflightOnly) => {
  if (intent.harness.release.mode === 'source-link') localIncidentContext = { phase: 'binding', projectId: intent.project.projectId, workflowId: intent.project.workflowId, action: intent.command.action, target: intent.command.target, commandId: intent.commandId, intentDigest: intent.intentDigest };
  const active = await validateActiveReleaseBinding({
    controlRoot: intent.harness.controlRoot,
    dataRoot: intent.harness.dataRoot,
    entrypoint: intent.harness.entrypoint,
    declaredRelease: intent.harness.release,
  });
  if (!samePath(active.coordinatorEntrypoint, intent.harness.coordinatorEntrypoint) || !samePath(active.coordinatorEntrypoint, fileURLToPath(import.meta.url))) throw Object.assign(new Error('Visible lifecycle intent does not target this verified active Coordinator.'), { code: 'VISIBLE_LIFECYCLE_COORDINATOR_IDENTITY_MISMATCH' });

  const developmentMode = active.mode === 'source-link';
  const releaseIdentity = developmentMode ? { version: active.version, artifactDigest: active.artifactDigest, verified: true, development: true } : await loadReleaseIdentity({ root: active.runtimeRoot, artifactDigest: active.artifactDigest });
  const extensionRegistry = new ExtensionRegistry({ dataRoot: intent.harness.dataRoot, controlRoot: intent.harness.controlRoot, developmentMode });
  const extensions = await extensionRegistry.loadInstalled();
  if (developmentMode && intent.codexSessionId !== process.env.CODEX_SESSION_ID) throw Object.assign(new Error('Source-link Coordinator must run in the Codex session named by its intent.'), { code: 'CODEX_ROLLOUT_SESSION_MISMATCH' });
  if (intent.command.action === 'release') {
    if (intent.project.workspaceId) throw Object.assign(new Error('Formal release requires a single bound Project.'), { code: 'VISIBLE_RELEASE_PROJECT_REQUIRED' });
    const harness = await createHarness({ controlRoot: intent.harness.controlRoot, dataRoot: intent.harness.dataRoot,
      releaseIdentity, extensions, strictProjectIdentity: !developmentMode, lifecycleCommandBoundary });
    const descriptor = await harness.projectRegistry.get(intent.project.projectId);
    const workflow = descriptor.workflows?.find(item => item.id === intent.project.workflowId);
    if (intent.project.workflowId && descriptor.workflows?.length && (!workflow || workflow.version !== intent.project.workflowVersion || workflow.artifactDigest !== intent.project.workflowDigest
      || workflow.extensionId !== intent.project.extensionId || workflow.profileId !== intent.project.profileId)) throw Object.assign(new Error('Formal release Workflow binding differs from the Project Descriptor.'), { code: 'VISIBLE_RELEASE_WORKFLOW_MISMATCH' });
    if (!samePath(descriptor.workspace.root, intent.executionWorkspaceRoot)) throw Object.assign(new Error('Formal release must use the exact registered Project checkout.'), { code: 'VISIBLE_RELEASE_WORKSPACE_MISMATCH' });
    const extension = extensions.find(item => item.id === intent.project.extensionId);
    if (!extension?.commandManifest) throw Object.assign(new Error('Formal release requires the bound Extension command manifest.'), { code: 'VISIBLE_RELEASE_MANIFEST_REQUIRED' });
    const resolved = resolveCommandIntent(extension.commandManifest, intent.command);
    const batchRelease = resolved.scope === 'batch-release-promotion';
    if (resolved.action !== 'release' || resolved.profileId !== intent.project.profileId || resolved.workflowId !== intent.project.workflowId
      || !['version-release-promotion', 'batch-release-promotion'].includes(resolved.scope) || resolved.stateChanging !== true
      || (batchRelease ? intent.releaseCandidate.namespace !== 'batch-releases' : intent.releaseCandidate.namespace !== undefined)) throw Object.assign(new Error('Formal release action is not declared by the bound Workflow or candidate namespace.'), { code: 'VISIBLE_RELEASE_ACTION_MISMATCH' });
    const current = batchRelease ? await harness.readScopedRelease(intent.project.projectId, intent.command.target)
      : await harness.readVersionRelease(intent.project.projectId, intent.command.target);
    const retryGitPublication = !batchRelease && current.state.status === 'released' && !current.state.publication;
    if ((current.state.status !== 'prereleased' && !retryGitPublication) || current.state.candidateDigest !== intent.releaseCandidate.candidateDigest
      || current.state.revision !== intent.releaseCandidate.revision || current.candidate?.candidateDigest !== intent.releaseCandidate.candidateDigest) throw Object.assign(new Error('Frozen release candidate changed after the user command.'), { code: 'VISIBLE_RELEASE_CANDIDATE_STALE' });
    emit({ kind: 'codex-visible-lifecycle-event', phase: 'preflight', commandId: intent.commandId, intentDigest: intent.intentDigest,
      executionReady: true, candidateDigest: intent.releaseCandidate.candidateDigest, revision: intent.releaseCandidate.revision });
    if (preflightOnly) return;
    const approval = { id: batchRelease ? 'formal-batch-release' : 'formal-version-release', actor: 'codex-user-command', decision: 'approved',
      projectId: intent.project.projectId, target: intent.command.target, candidateDigest: intent.releaseCandidate.candidateDigest,
      authorityBasis: 'explicit-harness-command', commandId: intent.commandId, intentDigest: intent.intentDigest };
    const promoted = retryGitPublication ? current : await (batchRelease ? harness.promoteScopedRelease : harness.promoteVersionRelease)({ projectId: intent.project.projectId, target: intent.command.target,
      candidateDigest: intent.releaseCandidate.candidateDigest, expectedRevision: intent.releaseCandidate.revision,
      commandId: intent.commandId, approval });
    const result = batchRelease ? promoted : await harness.publishVersionRelease({ projectId: intent.project.projectId,
      target: intent.command.target, candidateDigest: intent.releaseCandidate.candidateDigest });
    emit({ kind: 'codex-visible-lifecycle-event', phase: 'complete', commandId: intent.commandId, intentDigest: intent.intentDigest,
      status: result.state.status, result });
    return;
  }
  const hostOptions = { controlRoot: intent.harness.controlRoot, dataRoot: intent.harness.dataRoot, codexSessionId: intent.codexSessionId, onRejected: createHostExchangeDiagnosticWriter({ controlRoot: intent.harness.controlRoot, dataRoot: intent.harness.dataRoot }), ...(developmentMode ? { responseTimeoutMs: 1800000 } : {}) };
  const hostExchange = developmentMode ? createCodexRolloutHostExchange({ ...hostOptions, spawnClaims: createRolloutSpawnClaims({
    controlRoot: intent.harness.controlRoot, dataRoot: intent.harness.dataRoot, sessionId: intent.codexSessionId,
    command: { commandId: intent.commandId, intentDigest: intent.intentDigest },
  }) }) : createHookHostExchange(hostOptions);
  try {
    const host = createCodexCollaborationHostAdapter({
      exchange: hostExchange.exchange,
      controlRoot: intent.harness.controlRoot,
      dataRoot: intent.harness.dataRoot,
      ...(developmentMode ? { sessionId: intent.codexSessionId } : {}),
      ...(developmentMode ? { waitTimeoutMs: 30000, observeAfterLocalWait: true } : {}),
      memoryRoot: intent.harness.memoryRoot ?? null,
    });
    const installedRuntimeIds = new Set(
      extensions.flatMap(extension => (extension.plugins ?? [])
        .filter(plugin => plugin.manifest?.kind === 'agent-runtime')
        .map(plugin => plugin.manifest.id)),
    );
    const agentAdapters = Object.fromEntries(
      ['codex-conversation-runtime', 'visible-conversation-runtime']
        .filter(id => installedRuntimeIds.has(id))
        .map(id => [id, host.adapter]),
    );
    if (!Object.keys(agentAdapters).length) agentAdapters['codex-conversation-runtime'] = host.adapter;
    const harness = await createHarness({
      controlRoot: intent.harness.controlRoot,
      dataRoot: intent.harness.dataRoot,
      ...(intent.project.workspaceId ? { workspaceId: intent.project.workspaceId } : {}),
      releaseIdentity,
      extensions,
      strictProjectIdentity: !developmentMode,
      agentAdapters,
      lifecycleCommandBoundary,
    });
    const descriptor = await harness.projectRegistry.get(intent.project.projectId);
    const workflowBinding = intent.project.workflowId ? descriptor.workflows?.find(workflow => workflow.id === intent.project.workflowId) : null;
    if (intent.project.workflowId && descriptor.workflows?.length && (!workflowBinding || workflowBinding.version !== intent.project.workflowVersion || workflowBinding.artifactDigest !== intent.project.workflowDigest || workflowBinding.extensionId !== intent.project.extensionId)) throw Object.assign(new Error('Visible lifecycle Workflow binding differs from the approved Project Descriptor.'), { code: 'VISIBLE_LIFECYCLE_WORKFLOW_IDENTITY_MISMATCH' });
    if (intent.project.workspaceId) {
      const workspace = await harness.workspaceRegistry.get(intent.project.workspaceId);
      const bound = workspace.workflows.find(workflow => workflow.id === intent.project.workflowId);
      const target = workspace.executionTargets.find(item => item.id === intent.project.executionTargetId);
      if (workspace.alias !== intent.project.workspaceAlias || !bound || bound.executionTargetId !== intent.project.executionTargetId || !target || !samePath(target.root, intent.executionWorkspaceRoot)) throw Object.assign(new Error('Visible lifecycle Workspace binding differs from the approved Registry.'), { code: 'VISIBLE_LIFECYCLE_WORKSPACE_IDENTITY_MISMATCH' });
    }
    let resume = null;
    let plan;
    const expectation = intent.command.action === 'implement' && historicalExpectationSelector(intent.command.arguments);
    const commandForPlan = expectation ? { ...intent.command, arguments: [] } : intent.command;
    if (['implement', 'quality', 'amend'].includes(intent.command.action)) {
      const extension = extensions.find(item => item.id === intent.project.extensionId);
      const resolved = extension?.commandManifest && resolveCommandIntent(extension.commandManifest, commandForPlan);
      if (resolved?.action !== intent.command.action) throw Object.assign(new Error('Lifecycle continuation requires the bound action.'), { code: 'VISIBLE_LIFECYCLE_CONTINUATION_COMMAND_INVALID' });
      const selectContinuation = resolved.action === 'implement' ? selectImplementationContinuationRun
        : resolved.action === 'quality' ? selectQualityContinuationRun : selectAmendmentContinuationRun;
      const readContinuation = async () => selectContinuation(
        await readVerifiedRunHistory(harness.authorityStore, descriptor.id, {
          include: state => Boolean(selectContinuation([state], resolved)),
        }), resolved);
      let continuation = await readContinuation();
      // A changed registration or runtime uses the existing scoped replacement
      // checks. Only identical bindings can resume the immutable old Plan.
      if (resolved.action === 'amend' && continuation
        && (continuation.metadata.projectDescriptorDigest !== descriptor.descriptorDigest
          || continuation.artifactDigest !== releaseIdentity.artifactDigest)) continuation = null;
      if (resolved.action === 'quality' && continuation?.features.every(feature => feature.state === 'completed')
        && !continuation.leases.some(lease => lease.status === 'active')
        && !continuation.dispatches.some(dispatch => ['requested', 'assigned'].includes(dispatch.status))
        && harness.profileRegistry.get(continuation.profile.id).canClose(continuation).reason === 'quality-review-limit-reached') {
        if (preflightOnly) {
          emitRetirementPreflight(intent, continuation, 'QUALITY_PRIOR_RUN_INCOMPLETE',
            'The prior quality Run must be terminalized before a fresh quality Plan can be checked.');
          return;
        }
        await harness.kernel.finishRun(descriptor.id, continuation.runId,
          { status: 'incomplete', reason: 'quality-review-limit-reached', evidenceRefs: [...new Set(continuation.submissions.flatMap(item => item.evidenceRefs ?? []))] },
          { expectedRevision: continuation.revision, commandId: `${intent.commandId}.quality-prior-incomplete` });
        continuation = await readContinuation();
      }
      if (continuation) {
        if(continuation.metadata?.operatorStop?.requested && (continuation.leases.some(l=>l.status==='active')
          || continuation.dispatches.some(d=>['requested','assigned'].includes(d.status)))){
          if(preflightOnly){emitRetirementPreflight(intent,continuation,'USER_RESTART_TRANSPORT_PREPARATION_REQUIRED',
            'The stopped transport must be contained before the new user command can execute.');return;}
          continuation=await harness.prepareUserRequestedRestart({projectId:descriptor.id,runId:continuation.runId});
        }
        try {
          resume = await harness.createLifecycleResumePlan({ projectId: descriptor.id, runId: continuation.runId, executionWorkspaceRoot: intent.executionWorkspaceRoot });
          plan = resume.plan;
        } catch (error) {
          if (resolved.action !== 'quality') throw error;
          const retired = await retireUnresumableQualityRun({ harness, state: continuation, error,
            commandId: intent.commandId, dryRun: preflightOnly });
          if (!retired) throw error;
          if (preflightOnly) {
            emitRetirementPreflight(intent, continuation, 'QUALITY_PRIOR_RUN_FAILED',
              'The prior quality Run cannot be safely reconstructed and must be recorded as failed before a fresh quality Plan can be checked.');
            return;
          }
          continuation = null;
        }
      }
      if (continuation) {
        if (plan.run.profileId !== intent.project.profileId || plan.extension.id !== intent.project.extensionId
          || plan.intent.action !== resolved.action || plan.intent.target !== resolved.target
          || plan.intent.workflowId !== resolved.workflowId || plan.intent.preset !== resolved.preset
          || resolved.action === 'amend' && plan.intent.selector !== resolved.selector)
          throw Object.assign(new Error('Continuation Run differs from the verified Project binding.'), { code: 'VISIBLE_LIFECYCLE_CONTINUATION_BINDING_MISMATCH' });
      }
    }
    if (!plan) {
      let workflowInput = intent.project.workflowId ? renderWorkflowInput(descriptor.policy?.workflowInputs?.[intent.project.workflowId] ?? null, intent) : null;
      if (!intent.project.workspaceId && workflowInput?.sourceDeclarations) {
        workflowInput.sourceManifest = await captureSourceManifest({ projectId: descriptor.id, sources: workflowInput.sourceDeclarations });
        delete workflowInput.sourceDeclarations;
      }
      plan = await harness.createLifecyclePlan({
        ...(intent.project.workspaceId ? { workspaceId: intent.project.workspaceId, workspaceAlias: intent.project.workspaceAlias, projectIds: intent.project.projectIds, executionTargetId: intent.project.executionTargetId } : { projectId: intent.project.projectId }),
        profileId: intent.project.profileId,
        extensionId: intent.project.extensionId,
        ...(intent.project.workflowId ? { workflowId: intent.project.workflowId } : {}),
        ...(workflowInput ? { workflowInput } : {}),
        action: intent.command.action,
        target: intent.command.target,
        arguments: commandForPlan.arguments,
        executionWorkspaceRoot: intent.executionWorkspaceRoot,
      });
    }
    await harness.assertCurrentCommandPlan(plan);
    if (localIncidentContext) localIncidentContext = { ...localIncidentContext, phase: 'planned', runId: plan.run.runId, planDigest: plan.planDigest };
    if (intent.project.workflowId && (plan.workflow?.id !== intent.project.workflowId || plan.workflow.version !== intent.project.workflowVersion || plan.workflow.artifactDigest !== intent.project.workflowDigest)) throw Object.assign(new Error('Visible lifecycle Plan differs from the verified Workflow binding.'), { code: 'VISIBLE_LIFECYCLE_WORKFLOW_IDENTITY_MISMATCH' });
    emit(createPlannedLifecycleEvent({ commandId: intent.commandId, intentDigest: intent.intentDigest, plan }));
    assertMachineBoundQualityTransport(hostExchange, intent.command.action);
    if (developmentMode) assertLocalProcessGateHost({ recipes: descriptor.gateRecipes });
    const onGateProgress = createThrottledGateProgressEmitter(
      event => emit({ kind: 'codex-visible-lifecycle-event', phase: 'gate-progress', commandId: intent.commandId, planDigest: plan.planDigest, event }),
    );
    let preflight = await harness.createExecutionReadinessReport(plan, { onGateProgress });
    if (canRefreshReadinessLineage(preflight)) {
      await harness.assertCurrentCommandPlan(plan);
      onGateProgress({ phase: 'readiness-lineage-refresh', priorReportDigest: preflight.reportDigest });
      preflight = await harness.createExecutionReadinessReport(plan, { onGateProgress });
    }
    emit(createPreflightLifecycleEvent({ commandId: intent.commandId, intentDigest: intent.intentDigest, planDigest: plan.planDigest, report: preflight }));
    if (!preflight.executionReady) {
      if (localIncidentContext) {
        const blockers = preflight.checks.filter(check => !check.ready);
        const seen = new Set();
        for (const check of blockers) for (const issue of check.issues) {
          const code = issue.code ?? 'UNKNOWN_READINESS_ISSUE';
          if (seen.has(code)) continue;
          seen.add(code);
          const incident = classifyLocalIncident({ error: code, ...localIncidentContext, phase: 'preflight' });
          emit({ kind: 'codex-visible-lifecycle-incident', code, incident, details: { checkId: check.id } });
        }
        if (!seen.size) {
          const incident = classifyLocalIncident({ error: 'PREFLIGHT_NOT_READY', ...localIncidentContext, phase: 'preflight' });
          emit({ kind: 'codex-visible-lifecycle-incident', code: incident.code, incident, details: { blockerCount: blockers.length } });
        }
      }
      process.exitCode = 2;
      return;
    }
    if (preflightOnly) return;
    if (localIncidentContext) localIncidentContext = { ...localIncidentContext, phase: 'execution' };
    runCreationAttempted = true;
    const result = await harness.executeVisibleLifecyclePlan(plan, { commandId: intent.commandId, preflightReport: preflight, onGateProgress, ...(resume ? { resume } : {}) });
    if (result.planApprovalArtifact) emit({ kind: 'codex-visible-lifecycle-event', phase: 'plan-review-ready', commandId: intent.commandId,
      status: result.planApprovalArtifact.reviewApproved ? 'awaiting-user-approval' : 'independent-review-rejected',
      artifact: result.planApprovalArtifact });
    const summary = await preserveVisibleResult({ result, dataRoot: intent.harness.dataRoot, controlRoot: intent.harness.controlRoot, commandId: intent.commandId });
    emit({ kind: 'codex-visible-lifecycle-event', phase: 'complete', commandId: intent.commandId, intentDigest: intent.intentDigest, planDigest: plan.planDigest, status: result.status, result: summary });
    if (localIncidentContext && result.status === 'attention-required' && result.reason && !['implementation-plan-user-approval-required', 'plan-scope-review-not-approved'].includes(result.reason)) {
      const incident = classifyLocalIncident({ error: result.reason, ...localIncidentContext });
      emit({ kind: 'codex-visible-lifecycle-incident', code: incident.code, incident, details: { reason: result.reason } });
    }
    if (!['closed', 'completed'].includes(result.status)) process.exitCode = 3;
  } finally {
    hostExchange.close();
  }
};

main().catch(error => {
  error.details = { ...error.details, interruption: error.details?.interruption
    ?? describeInterruptionError(error, { phase: localIncidentContext?.phase ?? 'startup' }) };
  if (localIncidentContext) {
    const incident = classifyLocalIncident({ error, ...localIncidentContext });
    const retry = preRunProcessGateRetry({ error, phase: localIncidentContext.phase, runCreationAttempted });
    emit({ kind: 'codex-visible-lifecycle-error', code: incident.code, message: error?.message ?? String(error), incident, details: error?.details ?? null,
      coordination: coordinationRecoveryDirective({ incident, interruption: error.details.interruption,
        commandId: localIncidentContext.commandId, intentDigest: localIncidentContext.intentDigest,
        planDigest: localIncidentContext.planDigest, runId: localIncidentContext.runId }),
      commandId: localIncidentContext.commandId, intentDigest: localIncidentContext.intentDigest,
      ...(localIncidentContext.planDigest ? { planDigest: localIncidentContext.planDigest } : {}),
      ...(retry ? { retry } : {}),
    });
  } else emit({ kind: 'codex-visible-lifecycle-error', code: error?.code ?? 'UNEXPECTED_ERROR', message: error?.message ?? String(error), details: error?.details ?? null });
  process.exitCode = 1;
});
