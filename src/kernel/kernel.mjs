import { resolve } from 'node:path';
import { digestJson, newId, withoutKeys, sha256 } from '../common/canonical.mjs';
import { assert, fail } from '../common/errors.mjs';
import { safeSegment } from '../common/paths.mjs';
import { assertFeatureFileAccess, projectPathAdjustments, validateProjectFilePolicy } from '../common/project-file-policy.mjs';
import { cloneJson } from '../common/clone-json.mjs';
import { continuousPolicy, executionBudgetBlocked, continuousConfigurationDelta, assertContinuousConfigurationApproval, problemCycle } from '../common/continuous-execution.mjs';
import { installContinuousAccounting } from './continuous-accounting.mjs';
import { assertHardRecoveryDecision, hardRecoveryCapability } from '../platform/recovery/authorization.mjs';
import { readRecoveryVerification } from '../platform/recovery/verification.mjs';
import { readRecoveryResolution } from '../platform/recovery/resolution.mjs';
import { atomicWriteJson } from './atomic-io.mjs';
import { qualityCanClose, qualityRepairScopeCandidates, validateFinding } from './quality.mjs';
import { assertArtifactRebaseDecision } from '../platform/maintenance/upgrade-authorization.mjs';
import { buildRunReceipt, writeRunReceipt } from './receipts.mjs';
import { scheduleFeatures, validateWorkGraph } from './work-graph.mjs';
import { assertDispatchResultContract, validateBusinessResult, validateProfileResult } from '../platform/execution/result-contract.mjs';
import { completionCarryoverDigest, verifyCompletionCarryover } from './completion-carryover.mjs';
import { assertBudgetExtensionApproval, prepareBudgetExtension, selectAttemptBudget, submissionAttempt } from './attempt-budget.mjs';
import { resolveAttemptCarryover } from './attempt-carryover.mjs';
import { reserveIntervention, assertInterventionReadOnly, isIntervention, isExecutionComplete, profileState, carryInterventions } from './intervention.mjs';
import {reserveDependencyRepair,completeDependencyRepairs,assertCompatibilityRepairPaths} from './dependency-repair.mjs';
import { loadVerifiedRegistrationHold, verifiedRegistrationHoldCapability } from './verified-registration-hold.mjs';

const activeLease = lease => ['requested', 'active'].includes(lease.status);
const activeDispatch = dispatch => ['requested', 'assigned'].includes(dispatch.status);
const terminalRun = state => ['closed', 'incomplete', 'failed', 'superseded'].includes(state.status);
const assertMutableRun = state => assert(!terminalRun(state), 'RUN_TERMINAL', 'A terminal Run cannot be mutated.');

export const leaseHealth = (state, now = Date.now()) => state.leases.filter(activeLease).map(lease => {
  const elapsedMs = Math.max(0, now - Date.parse(lease.lastHeartbeatAt));
  const dispatch = state.dispatches.find(item => item.dispatchId === lease.dispatchId);
  const defaultTimeoutMs = dispatch?.execution?.runtime?.mode === 'conversation-visible' ? 120000 : Number.POSITIVE_INFINITY;
  const timeoutMs = Number(lease.heartbeatTimeoutMs ?? defaultTimeoutMs);
  const hardExpired = Number.isFinite(timeoutMs) && elapsedMs >= timeoutMs;
  return { leaseId: lease.leaseId, featureId: lease.featureId, elapsedMs, health: hardExpired ? 'expired' : elapsedMs >= 60 * 1000 ? 'warning' : 'healthy', hardExpired };
});

const selectPath = (value, path) => path === '$' ? value : String(path).split('.').filter(Boolean).reduce((current, segment) => current?.[segment], value);

const taskInputValues = (state, feature, upstreamOutputs) => (feature.task?.inputs ?? []).map(binding => {
  if (binding.source === 'upstream') {
    const values = feature.dependsOn.flatMap(featureId => {
      const dependency = state.features.find(candidate => candidate.id === featureId);
      if (dependency?.metadata?.workflow?.nodeId !== binding.nodeId) return [];
      const output = upstreamOutputs[featureId]?.[binding.portId];
      if (!output) return [];
      assert(output.schemaId === binding.schemaId, 'NODE_TASK_INPUT_SCHEMA_MISMATCH', `Task input ${binding.id} expected ${binding.schemaId} from ${binding.nodeId}.${binding.portId}.`);
      return [{ featureId, schemaId: output.schemaId, value: structuredClone(output.value), evidenceRefs: structuredClone(output.evidenceRefs ?? []) }];
    });
    assert(!binding.required || values.length > 0, 'NODE_TASK_INPUT_MISSING', `Required upstream Task input ${binding.id} is unavailable.`);
    return { ...structuredClone(binding), values };
  }
  const roots = {
    intent: state.metadata?.commandIntent,
    feature: feature.metadata,
    workspace: state.metadata?.workspace,
    'source-manifest': state.metadata?.sourceManifest,
    memory: state.metadata?.memorySnapshot,
    'quality-target': state.metadata?.qualityTarget,
  };
  const value = selectPath(roots[binding.source], binding.path);
  assert(!binding.required || (value !== undefined && value !== null), 'NODE_TASK_INPUT_MISSING', `Required Task input ${binding.id} is unavailable at ${binding.source}:${binding.path}.`);
  return { ...structuredClone(binding), value: structuredClone(value ?? null) };
});

export const buildDispatchPacket = (state, dispatch, feature) => {
  const upstreamOutputs = Object.fromEntries(feature.dependsOn.map(id => [id, structuredClone([...state.submissions].reverse().find(submission => submission.featureId === id && !submission.supersededAt)?.result?.outputs ?? {})]));
  const workflowContext = state.metadata?.workflow || feature.task ? {
    workflow: structuredClone(state.metadata?.workflow ?? null),
    sourceManifest: structuredClone(state.metadata?.sourceManifest ?? null),
    memorySnapshot: structuredClone(state.metadata?.memorySnapshot ?? null),
    upstreamOutputs,
    taskInputs: taskInputValues(state, feature, upstreamOutputs),
  } : null;
  return {
  protocolVersion: '1.0', projectId: state.projectId, runId: state.runId, profileId: state.profile.id,
  epoch: state.epoch, generation: state.generation, dispatchId: dispatch.dispatchId, feature: structuredClone(feature), outputRef: dispatch.outputRef,
  sourceDigest: dispatch.sourceDigest ?? state.sourceDigest, sourceSnapshotRef: dispatch.sourceSnapshotRef, policyDigest: state.policyDigest, pluginSetDigest: state.pluginSetDigest, artifactDigest: state.artifactDigest,
  gates: structuredClone(dispatch.gateSnapshot ?? state.gates),
  execution: structuredClone(dispatch.execution ?? {}),
  ...(state.metadata?.projectFilePolicy ? { projectFilePolicy: structuredClone(state.metadata.projectFilePolicy) } : {}),
  ...(continuousPolicy(state) ? { continuousExecution: structuredClone(continuousPolicy(state)),
    scriptPolicyBinding:{dataRoot:state.metadata.resourceDataRoot,projectId:state.projectId,runId:state.runId,dispatchId:dispatch.dispatchId} } : {}),
  ...(state.metadata?.workspace ? { workspace: structuredClone(state.metadata.workspace) } : {}),
  ...(state.metadata?.workspaceRef ? { workspaceRef: structuredClone(state.metadata.workspaceRef) } : {}),
  ...(state.metadata?.sourceToolBinding ? { sourceToolBinding: structuredClone(state.metadata.sourceToolBinding) } : {}),
  ...(workflowContext ? { workflowContext } : {}),
  };
};

const event = (state, type, payload, now) => {
  state.events.push({ sequence: state.events.length + 1, type, at: now(), epoch: state.epoch, generation: state.generation, ...structuredClone(payload) });
};

const deriveStatus = (state, profile) => {
  if (terminalRun(state)) return state.status;
  if (state.leases.some(activeLease) || state.dispatches.some(activeDispatch)) return 'running';
  if (state.features.every(isExecutionComplete)) return profile.canClose(profileState(state)).ok && qualityCanClose(state.findings) ? 'ready-to-close' : 'closure-blocked';
  const remaining = state.features.filter(feature => !isExecutionComplete(feature));
  if (remaining.every(feature => ['blocked', 'failed-budget', 'cancelled'].includes(feature.state))) return 'all-remaining-blocked';
  return 'ready';
};

export class HarnessKernel {
  constructor({ authorityStore, evidenceStore, profiles, now = () => new Date().toISOString(), id = newId }) {
    this.authorityStore = authorityStore;
    this.evidenceStore = evidenceStore;
    this.profiles = profiles;
    this.now = now;
    this.id = id;
  }

  profile(id) {
    const profile = this.profiles.get(id);
    assert(profile, 'PROFILE_NOT_FOUND', `Profile is not registered: ${id}`);
    return profile;
  }

  async startRun(input, command) {
    const state = await this.prepareRun(input);
    return this.authorityStore.create(state, { commandId: command.commandId, payload: input });
  }

  /** Build and validate a model only. No Authority, Lease or Agent is created. */
  async prepareRun(input) {
    validateProjectFilePolicy(input.metadata?.projectFilePolicy);
    const profile = this.profile(input.profileId);
    const features = validateWorkGraph(input.features);
    assert(!(input.completionCarryover && input.attemptCarryover), 'ATTEMPT_CARRYOVER_CONFLICT', 'Use one authorized counter transfer route.');
    const attemptCarryover = await resolveAttemptCarryover(input, features, this.authorityStore);
    let priorCarryover = null;
    if (input.completionCarryover) {
      const { priorRunId, carryoverDigest } = input.completionCarryover;
      const prior = await this.authorityStore.read(input.projectId, priorRunId);
      const approved = prior.metadata?.completionCarryover;
      assert(prior.status === 'superseded' && prior.metadata?.supersededByRunId === input.runId
        && prior.metadata?.supersedePlanDigest === input.metadata?.lifecyclePlanDigest
        && approved?.plan?.carryoverDigest === carryoverDigest
        && approved?.plan?.replacementRunId === input.runId
        && approved?.plan?.replacementPlanDigest === input.metadata.lifecyclePlanDigest,
      'CARRYOVER_REPLACEMENT_AUTHORITY_MISMATCH', 'Replacement Run is not bound to the retired Run and exact carry-over plan.');
      await verifyCompletionCarryover({ plan: approved.plan, prior, replacementFeatures: features,
        evidenceStore: this.evidenceStore, authorityStore: this.authorityStore });
      assert(approved.plan.replacementWorkflowDigest === (input.metadata?.workflow?.artifactDigest ?? null),
        'CARRYOVER_REPLACEMENT_WORKFLOW_MISMATCH', 'Replacement Run does not bind the verified Workflow artifact.');
      assert(prior.sourceDigest === input.sourceDigest, 'CARRYOVER_SOURCE_CHANGED', 'Replacement source differs from the retired Run.');
      priorCarryover = { prior, plan: approved.plan };
    }
    assert(features.every(feature => !isIntervention(feature)), 'INTERVENTION_RESERVATION_REQUIRED', 'Initial task input cannot mint diagnostic authority.');
    const profileConfig = profile.validateConfig(structuredClone(input.profileConfig ?? {}), features);
    if (input.initialFindings?.length) {
      assert((profileConfig.repairOnly === true || profileConfig.repairKnownBeforeReview === true)
        && input.metadata?.qualityRepairInventory?.findings
        && digestJson(input.initialFindings) === digestJson(input.metadata.qualityRepairInventory.findings),
      'INITIAL_FINDINGS_AUTHORITY_REQUIRED', 'Initial Findings require an exact pinned Authority repair inventory.');
    }
    const at = this.now();
    const state = {
      protocolVersion: '1.0',
      projectId: safeSegment(input.projectId, 'projectId'),
      runId: safeSegment(input.runId, 'runId'),
      profile: { id: profile.id, version: profile.version, config: profileConfig },
      epoch: 1,
      generation: 1,
      status: 'ready',
      sourceDigest: input.sourceDigest,
      policyDigest: input.policyDigest ?? digestJson(profileConfig),
      pluginSetDigest: input.pluginSetDigest,
      artifactDigest: input.artifactDigest ?? null,
      metadata: cloneJson(input.metadata ?? {}),
      features,
      dispatches: [],
      leases: [],
      attempts: {},
      submissions: [],
      evidenceRefs: [],
      gates: [],
      findings: (input.initialFindings ?? []).map(finding => validateFinding({ ...finding, source: 'authority-snapshot', status: 'open', openedAt: at })),
      decisions: [],
      receipts: [],
      recoveryArchives: [],
      events: [{ sequence: 1, type: 'run.started', at, epoch: 1, generation: 1, profileId: profile.id }],
    };
    assert(state.sourceDigest && state.pluginSetDigest, 'RUN_DIGESTS_REQUIRED', 'Run requires source and plugin-set digests.');
    delete state.metadata.interruptionLedger;
    delete state.metadata.dependencyRepairs;
    delete state.metadata.pendingDependencyRepairDrafts;
    delete state.metadata.dependencyRepairSourceBridges;
    delete state.metadata.verificationOutputSourceRecovery;
    delete state.metadata.amendmentDependencyRepairHistory;
    delete state.metadata.operatorStop;
    if (priorCarryover) {
      const { prior, plan } = priorCarryover;
      state.metadata.interruptionLedger = structuredClone(prior.metadata?.interruptionLedger ?? []);
      if (prior.metadata?.operatorStop) state.metadata.operatorStop = structuredClone(prior.metadata.operatorStop);
      const completedIds = new Set(plan.completedSubmissions.map(item => item.featureId));
      for (const feature of state.features.filter(item => completedIds.has(item.id))) {
        const source = prior.features.find(item => item.id === feature.id);
        feature.state = 'completed';
        feature.submissionId = source.submissionId;
      }
      state.submissions = plan.completedSubmissions.map(item => structuredClone(prior.submissions.find(submission => submission.submissionId === item.submissionId)));
      state.evidenceRefs = [...new Set(plan.completedSubmissions.flatMap(item => item.evidenceRefs))];
      const roots = new Set(prior.features.filter(item => item.metadata?.stage === 'implementation').map(item => item.logicalRoot));
      state.attempts = Object.fromEntries(Object.entries(prior.attempts).filter(([key]) => [...roots].some(root => key.startsWith(`${root}:`))));
      // Carry-over preserves the prior accounting contract and approved additions.
      if (prior.metadata?.attemptAccounting) state.metadata.attemptAccounting = prior.metadata.attemptAccounting;
      else delete state.metadata.attemptAccounting;
      if (prior.metadata?.attemptBudgetExtensions) state.metadata.attemptBudgetExtensions = structuredClone(prior.metadata.attemptBudgetExtensions);
      const pending = prior.features.find(item => item.id === plan.firstPendingFeatureId)
        ?? state.features.find(item => item.id === plan.firstPendingFeatureId);
      const lastPendingSubmission = !pending || pending.state === 'completed'
        ? null
        : [...prior.submissions].reverse().find(item => item.featureId === pending.id);
      if (lastPendingSubmission) {
        const resumed = state.features.find(item => item.id === pending.id);
        resumed.reopenReason = `Continue ${pending.id} from retired Run ${prior.runId}. Prior attempt: ${lastPendingSubmission.result?.summary ?? 'no summary'}. Recheck its blocker against the current Feature authority and source before acting.`;
        const priorAttempt = submissionAttempt(prior, pending, lastPendingSubmission);
        if (priorAttempt) {
          const history = prior.submissions.filter(item => item.featureId === pending.id && item.result?.status !== 'completed');
          for (const item of history) assert(item.submissionDigest === digestJson(withoutKeys(item, ['submissionDigest'])),
            'CARRYOVER_ATTEMPT_HISTORY_INVALID', 'Incomplete attempt history must retain its original Submission digest.');
          state.submissions.push(...structuredClone(history));
          state.evidenceRefs = [...new Set([...state.evidenceRefs, ...history.flatMap(item => item.evidenceRefs ?? [])])];
          if (priorAttempt.exhausted) {
            resumed.state = 'failed-budget';
            resumed.blocker = structuredClone(pending.blocker ?? lastPendingSubmission.result.blocker);
          }
        }
      }
      state.metadata.completionCarryover = { priorRunId: prior.runId, priorAuthorityDigest: prior.authorityDigest,
        carryoverDigest: plan.carryoverDigest, completedFeatureIds: [...completedIds], firstPendingFeatureId: pending.id,
        ...(plan.progressOnly ? { progressOnly: true } : {}),
        ...(lastPendingSubmission ? { pendingHistory: { failureClass: lastPendingSubmission.result?.failureClass ?? null,
          summary: lastPendingSubmission.result?.summary ?? null, blocker: structuredClone(lastPendingSubmission.result?.blocker ?? null),
          evidenceRefs: [...(lastPendingSubmission.evidenceRefs ?? [])] } } : {}) };
      event(state, 'feature.completion-carried-over', { priorRunId: prior.runId,
        carryoverDigest: plan.carryoverDigest, completedFeatureIds: [...completedIds],
        partialSubmissionIds:(plan.partialSubmissions??[]).map(item=>item.submissionId) }, this.now);
      if (plan.progressOnly) {
        const transferred = await resolveAttemptCarryover({ projectId: input.projectId, runId: input.runId,
          attemptCarryover: { sources: [{ runId: prior.runId, authorityDigest: prior.authorityDigest }],
            logicalRoots: [...roots] } }, state.features, this.authorityStore);
        state.attempts = transferred.attempts;
        state.submissions = transferred.submissions;
        state.evidenceRefs = [...new Set(state.submissions.flatMap(item => item.evidenceRefs ?? []))];
        state.metadata.attemptCarryover = transferred.receipt;
        state.metadata.attemptBudgetExtensions = structuredClone(transferred.extensions);
        state.metadata.interruptionLedger = transferred.interruptions;
        if (transferred.operatorStop) state.metadata.operatorStop = structuredClone(transferred.operatorStop);
        for (const feature of state.features) {
          const original = prior.features.find(item => item.id === feature.id);
          if (!['blocked', 'failed-budget'].includes(original?.state)) continue;
          feature.state = original.state;
          feature.blocker = structuredClone(original.blocker);
          if (original.submissionId) feature.submissionId = original.submissionId;
        }
        event(state, 'attempts.carried-over', transferred.receipt, this.now);
      }
      state.status = deriveStatus(state, profile);
    }
    if (attemptCarryover) {
      state.attempts = attemptCarryover.attempts;
      state.submissions = attemptCarryover.submissions;
      state.evidenceRefs = [...new Set(state.submissions.flatMap(item => item.evidenceRefs))];
      state.metadata.attemptCarryover = attemptCarryover.receipt;
      state.metadata.attemptBudgetExtensions = attemptCarryover.extensions;
      state.metadata.interruptionLedger = attemptCarryover.interruptions;
      if (attemptCarryover.operatorStop) state.metadata.operatorStop = structuredClone(attemptCarryover.operatorStop);
      for (const feature of state.features.filter(item => attemptCarryover.exhausted.includes(item.id))) {
        feature.state = 'failed-budget';
        feature.blocker = { kind: 'attempt-budget-carryover', summary: 'The inherited allowance is exhausted; an explicit bounded budget approval is required.' };
      }
      event(state, 'attempts.carried-over', attemptCarryover.receipt, this.now);
      state.status = deriveStatus(state, profile);
    }
    if (priorCarryover) await carryInterventions({ state, prior: priorCarryover.prior, roots: new Set(features.map(item => item.logicalRoot)),
      evidenceStore: this.evidenceStore, authorityStore: this.authorityStore });
    if (attemptCarryover) for (const pin of attemptCarryover.receipt.sources) {
      await carryInterventions({ state, prior: await this.authorityStore.read(input.projectId, pin.runId),
        roots: new Set(attemptCarryover.receipt.logicalRoots), evidenceStore: this.evidenceStore,
        completionEvidenceAuthorityStore: this.authorityStore,
        amendmentAttemptCarryover: Boolean(state.metadata.approvedPlan?.amendmentBaseline) });
    }
    const continuousMigration=installContinuousAccounting(state);
    if(continuousPolicy(state)) state.metadata.resourceDataRoot=this.authorityStore.root;
    if(continuousMigration?.length) event(state,'execution.policy-migrated',{version:continuousPolicy(state).version,problems:continuousMigration},this.now);
    state.status=deriveStatus(state,profile);
    profile.validateRun(profileState(state));
    return state;
  }

  async schedule(projectId, runId, input, command) {
    return this.authorityStore.transact(projectId, runId, { expectedRevision: command.expectedRevision, commandId: command.commandId, payload: input },
      state => this.prepareSchedule(state, input, command));
  }

  /** Mutate an unpersisted model through the same scheduling checks as commit. */
  async prepareSchedule(state, input, command) {
    const { projectId, runId } = state;
    assert(input.runtimePluginId, 'DEFAULT_RUNTIME_REQUIRED', 'Scheduling requires an explicit Runtime identity.');
    assert(['conversation-visible', 'headless'].includes(input.runtimeRequirements?.mode), 'RUNTIME_REQUIREMENTS_REQUIRED', 'Scheduling requires explicit Agent execution requirements.');
    assert(Object.values(input.executionByFeatureId ?? {}).every(execution => execution.prompt?.pluginId && execution.prompt?.pluginVersion && execution.prompt?.contractVersion), 'AGENT_PROMPT_BINDING_REQUIRED', 'Scheduling requires an exact Prompt Codec and contract binding for every candidate Feature.');
    const snapshotEvidence = await this.evidenceStore.read(input.sourceSnapshotRef);
      assert(!terminalRun(state), 'RUN_TERMINAL', 'A terminal Run cannot schedule new work.');
      assert(!state.metadata?.operatorStop?.requested, 'OPERATOR_EXECUTION_STOPPED', 'The user has stopped this execution.');
      assert(!state.decisions.some(item => item.action === 'freeze-execution' && item.decision === 'approved'),
        'RUN_EXECUTION_FROZEN', 'This Run is frozen for a reviewed replacement; it cannot dispatch work.');
      assert(snapshotEvidence.metadata.projectId === projectId && snapshotEvidence.metadata.runId === runId && snapshotEvidence.metadata.epoch === state.epoch && snapshotEvidence.metadata.generation === state.generation && snapshotEvidence.metadata.sourceDigest === state.sourceDigest, 'SOURCE_SNAPSHOT_CONTEXT_MISMATCH', 'Scheduling requires a workspace snapshot bound to the current Authority source.');
      const profile = this.profile(state.profile.id);
      const activeFeatures = [...new Set([...state.leases.filter(activeLease).map(lease => lease.featureId), ...state.dispatches.filter(activeDispatch).map(dispatch => dispatch.featureId)])];
      const capacity = Math.max(0, Number(input.maxConcurrency ?? 1) - activeFeatures.length);
      const featureGateIds = new Set((state.metadata?.gateRecipes ?? []).filter(recipe => recipe.scope === 'feature').map(recipe => recipe.id));
      const gateComplete = feature => feature.gatePlan.filter(id => featureGateIds.has(id)).every(id => state.gates.some(gate => gate.id === id && gate.scope === 'feature' && gate.featureId === feature.id && gate.status === 'passed' && gate.sourceDigest === state.sourceDigest));
      const selected = scheduleFeatures({ features: state.features, activeFeatureIds: activeFeatures, limit: capacity,
        canDispatch: feature => !executionBudgetBlocked(state,feature)
          && profile.canDispatch(isIntervention(feature) ? state.features.find(item => item.id === feature.metadata.intervention.sourceFeatureId) : feature,
            profileState(state)).ok
          && feature.dependsOn.every(id => gateComplete(state.features.find(item => item.id === id))),
        candidateFeatureIds: input.candidateFeatureIds ?? null, projectFilePolicy: state.metadata?.projectFilePolicy });
      const dispatches = selected.map(feature => {
        const dispatchId = this.id('dispatch');
        const outputRef = resolve(this.authorityStore.root, 'outputs', state.projectId, state.runId, `epoch-${state.epoch}`, `generation-${state.generation}`, `${dispatchId}.json`);
        const featureSnapshot = structuredClone(feature);
        const execution = { runtime: structuredClone(input.runtimeRequirements), ...structuredClone(input.executionByFeatureId?.[feature.id] ?? {}) };
        if (feature.metadata?.deliveryBatch?.executionAccess && !feature.reopenReason?.startsWith('execution-access-serial-fallback:'))
          execution.accessGroup = digestJson({ projectId, runId, epoch: state.epoch, generation: state.generation, commandId: command.commandId });
        const gateSnapshot = structuredClone(state.gates);
        const packet = buildDispatchPacket(state, { dispatchId, outputRef, sourceDigest: state.sourceDigest, sourceSnapshotRef: input.sourceSnapshotRef, gateSnapshot, execution }, featureSnapshot);
        const dispatch = { dispatchId, featureId: feature.id, featureSnapshot, epoch: state.epoch, generation: state.generation, sourceDigest: state.sourceDigest, sourceSnapshotRef: input.sourceSnapshotRef, gateSnapshot, execution, packetDigest: digestJson(packet), outputRef, status: 'requested', requestedAt: this.now(), runtimePluginId: input.runtimePluginId ?? null };
        feature.state = 'dispatched';
        state.dispatches.push(dispatch);
        event(state, 'dispatch.requested', { dispatchId, featureId: feature.id }, this.now);
        return { ...dispatch, packet };
      });
      state.status = deriveStatus(state, profile);
      return { dispatches };
  }

  async bindLease(projectId, runId, input, command) {
    return this.authorityStore.transact(projectId, runId, { expectedRevision: command.expectedRevision, commandId: command.commandId, payload: input }, state => {
      assertMutableRun(state);
      const dispatch = state.dispatches.find(item => item.dispatchId === input.dispatchId);
      assert(dispatch, 'DISPATCH_NOT_FOUND', `Dispatch not found: ${input.dispatchId}`);
      assert(dispatch.status === 'requested', 'DISPATCH_NOT_BINDABLE', 'Only a requested Dispatch can be bound.');
      assert(dispatch.epoch === state.epoch && dispatch.generation === state.generation, 'STALE_DISPATCH', 'Dispatch belongs to an older epoch or generation.');
      assert(input.agentId && input.runtimeReceipt?.runtimePluginId, 'RUNTIME_RECEIPT_REQUIRED', 'Lease binding requires an agent identity and Runtime Receipt.');
      assert(input.runtimeReceipt.runtimePluginId === dispatch.runtimePluginId, 'RUNTIME_RECEIPT_PLUGIN_MISMATCH', 'Runtime Receipt does not match the Runtime selected for this Dispatch.');
      if (dispatch.execution?.runtime?.mode === 'conversation-visible') {
        assert(input.runtimeReceipt.visibility?.mode === 'user-visible', 'USER_VISIBLE_RUNTIME_RECEIPT_REQUIRED', 'A conversation-visible Dispatch requires a user-visible Runtime Receipt.');
        assert(typeof input.runtimeReceipt.visibility.surface === 'string' && input.runtimeReceipt.visibility.surface.length > 0, 'USER_VISIBLE_RUNTIME_SURFACE_REQUIRED', 'A conversation-visible Dispatch requires a visible surface kind.');
        assert(typeof input.runtimeReceipt.visibility.inspectRef === 'string' && input.runtimeReceipt.visibility.inspectRef.length > 0, 'USER_VISIBLE_RUNTIME_INSPECT_REF_REQUIRED', 'A conversation-visible Dispatch requires an inspectable task reference.');
        assert(input.runtimeReceipt.agentId === input.agentId && input.runtimeReceipt.dispatchId === dispatch.dispatchId && input.runtimeReceipt.packetDigest === dispatch.packetDigest, 'USER_VISIBLE_RUNTIME_BINDING_MISMATCH', 'Visible Runtime Receipt must bind the Agent, Dispatch, and immutable packet.');
        assert(input.runtimeReceipt.prompt?.codecPluginId === dispatch.execution?.prompt?.pluginId && input.runtimeReceipt.prompt?.codecPluginVersion === dispatch.execution?.prompt?.pluginVersion && input.runtimeReceipt.prompt?.contractVersion === dispatch.execution?.prompt?.contractVersion, 'AGENT_PROMPT_RECEIPT_IDENTITY_MISMATCH', 'Visible Runtime Receipt must bind the immutable Prompt Codec and contract identity.');
        assert(input.runtimeReceipt.prompt?.packetDigest === dispatch.packetDigest && /^[a-f0-9]{64}$/.test(input.runtimeReceipt.prompt?.promptDigest ?? ''), 'AGENT_PROMPT_RECEIPT_DIGEST_MISMATCH', 'Visible Runtime Receipt must bind the exact generated Prompt and Dispatch packet.');
        assert(input.runtimeReceipt.hostAttestation?.verified === true, 'VISIBLE_AGENT_HOST_ATTESTATION_REQUIRED', 'A conversation-visible Dispatch requires trusted host attestation.');
        assert(typeof input.runtimeReceipt.hostAttestation.provider === 'string' && input.runtimeReceipt.hostAttestation.provider.length > 0 && typeof input.runtimeReceipt.hostAttestation.assertionId === 'string' && input.runtimeReceipt.hostAttestation.assertionId.length > 0 && typeof input.runtimeReceipt.hostAttestation.observedAt === 'string' && !Number.isNaN(Date.parse(input.runtimeReceipt.hostAttestation.observedAt)), 'VISIBLE_AGENT_HOST_ATTESTATION_INVALID', 'Visible host attestation must include provider, assertion ID, and observation timestamp.');
        assert(input.runtimeReceipt.hostAttestation.agentId === input.agentId && input.runtimeReceipt.hostAttestation.dispatchId === dispatch.dispatchId && input.runtimeReceipt.hostAttestation.packetDigest === dispatch.packetDigest && input.runtimeReceipt.hostAttestation.promptDigest === input.runtimeReceipt.prompt.promptDigest, 'VISIBLE_AGENT_HOST_ATTESTATION_MISMATCH', 'Visible host attestation must bind the exact Agent, Dispatch, packet, and generated Prompt.');
      }
      assert(input.packetDigest === dispatch.packetDigest, 'PACKET_DIGEST_MISMATCH', 'Runtime receipt does not match the managed Dispatch packet.');
      const feature = state.features.find(item => item.id === dispatch.featureId);
      const lease = { leaseId: this.id('lease'), dispatchId: dispatch.dispatchId, featureId: feature.id, logicalRoot: feature.logicalRoot, agentId: input.agentId, runtimePluginId: input.runtimeReceipt.runtimePluginId, runtimeReceipt: structuredClone(input.runtimeReceipt), epoch: state.epoch, generation: state.generation, packetDigest: dispatch.packetDigest, outputRef: dispatch.outputRef, status: 'active', startedAt: this.now(), lastHeartbeatAt: this.now(), heartbeatCount: 0, ...(dispatch.execution?.runtime?.heartbeatTimeoutMs ? { heartbeatTimeoutMs: dispatch.execution.runtime.heartbeatTimeoutMs } : {}) };
      dispatch.status = 'assigned';
      dispatch.agentId = input.agentId;
      feature.state = 'running';
      state.leases.push(lease);
      event(state, 'lease.bound', { leaseId: lease.leaseId, dispatchId: dispatch.dispatchId, featureId: feature.id, agentId: input.agentId }, this.now);
      state.status = 'running';
      return { lease };
    });
  }

  async heartbeat(projectId, runId, input, command) {
    return this.authorityStore.transact(projectId, runId, { expectedRevision: command.expectedRevision, commandId: command.commandId, payload: input }, state => {
      assertMutableRun(state);
      const lease = state.leases.find(item => item.leaseId === input.leaseId);
      assert(lease?.status === 'active', 'LEASE_NOT_ACTIVE', 'Heartbeat requires an active Lease.');
      assert(lease.agentId === input.agentId && lease.epoch === state.epoch && lease.generation === state.generation, 'LEASE_IDENTITY_MISMATCH', 'Heartbeat identity does not match the active Lease.');
      lease.lastHeartbeatAt = this.now();
      lease.heartbeatCount = Number(lease.heartbeatCount ?? 0) + 1;
      lease.progress = input.progress ?? null;
      event(state, 'lease.heartbeat', { leaseId: lease.leaseId, progress: lease.progress }, this.now);
      return { leaseId: lease.leaseId, lastHeartbeatAt: lease.lastHeartbeatAt };
    });
  }

  async submit(projectId, runId, input, command) {
    const evidenceRecords = [];
    for (const ref of input.evidenceRefs ?? []) evidenceRecords.push(await this.evidenceStore.read(ref));
    return this.authorityStore.transact(projectId, runId, { expectedRevision: command.expectedRevision, commandId: command.commandId, payload: input }, async state => {
      assertMutableRun(state);
      assert(!state.metadata?.operatorStop?.requested,'OPERATOR_EXECUTION_STOPPED','The user stopped execution before result registration.');
      const profile = this.profile(state.profile.id);
      const dispatch = state.dispatches.find(item => item.dispatchId === input.dispatchId);
      const lease = state.leases.find(item => item.dispatchId === input.dispatchId && item.status === 'active');
      assert(dispatch && lease, 'ACTIVE_LEASE_REQUIRED', 'Submission requires an active managed Lease.');
      assert(input.outputRef === dispatch.outputRef, 'OUTPUT_REF_OVERRIDE_REJECTED', 'Submission output must use the Dispatch-managed output reference.');
      assert(input.agentId === lease.agentId && input.packetDigest === lease.packetDigest, 'SUBMISSION_IDENTITY_MISMATCH', 'Submission identity does not match the Lease.');
      if (dispatch.execution?.runtime?.mode === 'conversation-visible') {
        assert(Number(lease.heartbeatCount ?? 0) > 0, 'VISIBLE_AGENT_HEARTBEAT_REQUIRED', 'Conversation-visible Agent submission requires at least one recorded host heartbeat.');
        const timeoutMs = Number(lease.heartbeatTimeoutMs ?? 120000);
        assert(Date.parse(this.now()) - Date.parse(lease.lastHeartbeatAt) < timeoutMs, 'VISIBLE_AGENT_HEARTBEAT_EXPIRED', 'Conversation-visible Agent heartbeat expired before submission.');
      }
      assert(input.epoch === state.epoch && input.generation === state.generation, 'STALE_SUBMISSION', 'Submission belongs to an older epoch or generation.');
      const feature = state.features.find(item => item.id === lease.featureId);
      if (dispatch.execution?.result) assertDispatchResultContract(dispatch.execution.result, feature, { conversationVisible: dispatch.execution?.runtime?.mode === 'conversation-visible' });
      const result = validateBusinessResult(input.result, { conversationVisible: dispatch.execution?.runtime?.mode === 'conversation-visible', repair: Boolean(feature?.metadata?.repairFindingId), feature });
      validateProfileResult({ profile, state, feature, result });
      for (const evidence of evidenceRecords) {
        const metadata = evidence.metadata;
        assert(metadata.projectId === projectId && metadata.runId === runId && metadata.epoch === state.epoch && metadata.generation === state.generation && metadata.featureId === feature.id && metadata.dispatchId === dispatch.dispatchId, 'EVIDENCE_CONTEXT_MISMATCH', 'Evidence does not belong to the active Feature Lease.', { ref: metadata.ref });
        if (state.metadata?.workspaceRef) assert(digestJson(metadata.workspaceRef) === digestJson(state.metadata.workspaceRef), 'EVIDENCE_WORKSPACE_MISMATCH', 'Evidence belongs to another Workspace revision or scope.');
        assert(metadata.sourceDigest === dispatch.sourceDigest && metadata.policyDigest === state.policyDigest && metadata.pluginSetDigest === state.pluginSetDigest, 'EVIDENCE_BASELINE_MISMATCH', 'Evidence baseline does not match the immutable Dispatch.', { ref: metadata.ref });
      }
      const changedFiles = [...new Set(result.changedFiles)].map(path => String(path).replaceAll('\\', '/'));
      const findingIntents = result.findings ?? [];
      assert(Array.isArray(findingIntents), 'RESULT_FINDINGS_INVALID', 'Result findings must be an array.');
      assert(!state.profile.config.repairOnly || findingIntents.length === 0, 'REPAIR_ONLY_NEW_FINDINGS_FORBIDDEN', 'Repair-only results must report incidental issues as diagnostics, not add new Findings to this frozen inventory.');
      const findingIds = new Set();
      const reopenedFindingIds = new Set();
      const confirmedFindingIds = new Set();
      const findings = findingIntents.map(intent => {
        assert(intent && typeof intent === 'object' && !Array.isArray(intent), 'RESULT_FINDINGS_INVALID', 'Every result finding must be an object.');
        if (feature.metadata?.qualityReview === true || feature.metadata?.stage === 'quality' || feature.metadata?.stage === 'quality-recheck') {
          assert(Array.isArray(intent.evidence) && intent.evidence.length > 0, 'QUALITY_FINDING_EVIDENCE_REQUIRED', 'Every quality-review Finding requires non-empty evidence.');
          assert(Array.isArray(intent.affectedPaths) && intent.affectedPaths.length > 0, 'QUALITY_FINDING_PATH_REQUIRED', 'Every actionable quality-review Finding requires at least one affected path.');
        }
        const existingFinding = state.findings.find(item => item.id === intent?.id);
        const qualityReview = feature.metadata?.qualityReview === true || feature.metadata?.stage === 'quality-recheck';
        assert(!findingIds.has(intent?.id), 'FINDING_DUPLICATE', `Finding is duplicated in the same result: ${intent?.id}`);
        assert(!existingFinding || qualityReview, 'FINDING_DUPLICATE', `Finding already exists: ${intent?.id}`);
        findingIds.add(intent.id);
        const nextFinding = validateFinding({ ...intent, source: 'review', featureId: feature.id, evidenceRefs: input.evidenceRefs, openedAt: this.now(), status: 'open' });
        if (existingFinding?.status === 'resolved') {
          reopenedFindingIds.add(intent.id);
          nextFinding.history = [...(existingFinding.history ?? []), {
            openedAt: existingFinding.openedAt,
            resolvedAt: existingFinding.resolvedAt,
            resolution: structuredClone(existingFinding.resolution ?? null),
            resolutionEvidenceRefs: [...(existingFinding.resolutionEvidenceRefs ?? [])],
          }];
          nextFinding.reopenedAt = this.now();
        } else if (existingFinding) {
          confirmedFindingIds.add(intent.id);
          nextFinding.openedAt = existingFinding.openedAt;
          nextFinding.history = structuredClone(existingFinding.history ?? []);
          nextFinding.confirmedAt = this.now();
        }
        return nextFinding;
      });
      for (const file of changedFiles) {
        assertFeatureFileAccess({ feature, policy: state.metadata?.projectFilePolicy, path: file });
      }
      assertCompatibilityRepairPaths(state, feature, changedFiles);
      const scopeAdjustments = projectPathAdjustments({ feature, policy: state.metadata?.projectFilePolicy, changedFiles, result });
      if (scopeAdjustments.length) event(state, 'feature.project-local-scope-adjusted', { featureId: feature.id, adjustments: scopeAdjustments }, this.now);
      assert(input.resultingSourceDigest, 'RESULTING_SOURCE_DIGEST_REQUIRED', 'Submission requires the resulting workspace source digest.');
      assertInterventionReadOnly(feature, input, dispatch);
      if (result.status === 'completed') assert((input.evidenceRefs ?? []).length > 0, 'COMPLETION_EVIDENCE_REQUIRED', 'Completed Features require content-addressed evidence.');
      const submission = { submissionId: this.id('submission'), dispatchId: dispatch.dispatchId, leaseId: lease.leaseId, featureId: feature.id, agentId: lease.agentId, epoch: state.epoch, generation: state.generation, inputSourceDigest: dispatch.sourceDigest, outputSourceDigest: input.resultingSourceDigest, changedFiles, result: structuredClone(result), evidenceRefs: [...new Set(input.evidenceRefs ?? [])], submittedAt: this.now() };
      const recoveryStrategy=continuousPolicy(state) && state.decisions.findLast(d=>d.kind==='execution-intervention' && d.featureId===feature.id && d.strategyDigest);
      if(recoveryStrategy) {submission.recoveryStrategyDigest=recoveryStrategy.strategyDigest;submission.recoveryCycleGeneration=problemCycle(state,feature);}
      const budget = result.status === 'completed' ? null : selectAttemptBudget({ state, feature, submission, profile });
      if (budget) submission.attemptBudgetKey = budget.key;
      submission.submissionDigest = digestJson(submission);
      state.submissions.push(submission);
      for (const finding of findings) {
        const existingIndex = state.findings.findIndex(item => item.id === finding.id);
        if (existingIndex >= 0) state.findings[existingIndex] = finding;
        else state.findings.push(finding);
        event(state, reopenedFindingIds.has(finding.id) ? 'finding.reopened' : confirmedFindingIds.has(finding.id) ? 'finding.confirmed' : 'finding.opened', { id: finding.id, severity: finding.severity, featureId: feature.id }, this.now);
      }
      state.sourceDigest = submission.outputSourceDigest;
      state.evidenceRefs.push(...submission.evidenceRefs.filter(ref => !state.evidenceRefs.includes(ref)));
      lease.status = 'committed';
      lease.committedAt = this.now();
      dispatch.status = 'committed';
      dispatch.submissionId = submission.submissionId;
      feature.submissionId = submission.submissionId;
      if (result.status === 'completed') feature.state = 'completed';
      else {
        const { key } = budget;
        const attempt = state.attempts[key] ?? { key, logicalRoot: feature.logicalRoot, failureClass: result.failureClass ?? result.status,
          budgetKind: budget.budgetKind, ...(budget.problemId ? {problemId:budget.problemId} : {}), failures: 0, ...(budget.budgetKind === 'progress' ? { used: 0 } : {}), limit: budget.limit, records: [] };
        assert(!attempt.budgetKind || attempt.budgetKind === budget.budgetKind, 'ATTEMPT_BUDGET_KIND_COLLISION', 'A failure class cannot alias the progress ledger.');
        if (attempt.budgetKind === 'progress') {
          attempt.used += 1;
          if(continuousPolicy(state)) {
            const failed=state.attempts[`${feature.logicalRoot}:task:${budget.problemId}:failure`];
            if(failed) {failed.cycleFailures=0;failed.cycleGeneration=(failed.cycleGeneration??0)+1;failed.exhausted=false;}
          }
        } else {
          attempt.failures += 1;
          if(budget.problemId)attempt.cycleFailures=(attempt.cycleFailures??attempt.failures-1)+1;
        }
        attempt.records.push({ dispatchId: dispatch.dispatchId, submissionId: submission.submissionId, at: this.now(), summary: result.summary ?? null });
        attempt.exhausted = attempt.limit !== null && (attempt.budgetKind === 'progress' ? attempt.used : attempt.cycleFailures??attempt.failures) >= attempt.limit;
        state.attempts[key] = attempt;
        feature.state = attempt.exhausted ? 'failed-budget' : 'blocked';
        feature.blocker = structuredClone(result.blocker ?? { kind: result.failureClass ?? 'execution', summary: result.summary ?? 'Feature blocked.' });
      }
      const repairFindingIds = feature.metadata?.repairFindingIds ?? (feature.metadata?.repairFindingId ? [feature.metadata.repairFindingId] : []);
      if (result.status === 'completed' && repairFindingIds.length) {
        assert(submission.evidenceRefs.length > 0, 'FINDING_RESOLUTION_EVIDENCE_REQUIRED', 'A completed repair Feature requires resolution Evidence.');
        const hasVerificationReceipt = evidenceRecords.some(record => {
          try { return JSON.parse(record.bytes.toString('utf8'))?.runtimeEvidence?.verificationReceipts?.length > 0; }
          catch { return false; }
        });
        assert(hasVerificationReceipt, 'REPAIR_VERIFICATION_RECEIPT_REQUIRED', 'A completed repair requires host-preserved verification Receipts.');
        for (const repairFindingId of repairFindingIds) {
          const finding = state.findings.find(item => item.id === repairFindingId);
          assert(finding?.status === 'open', 'REPAIR_FINDING_NOT_OPEN', `Repair Feature is not bound to an open Finding: ${repairFindingId}`);
          finding.status = 'resolved';
          finding.resolution = { status: 'fixed', summary: result.summary };
          finding.resolutionEvidenceRefs = [...submission.evidenceRefs];
          finding.resolvedAt = this.now();
          event(state, 'finding.resolved', { id: finding.id, repairFeatureId: feature.id, evidenceRefs: submission.evidenceRefs }, this.now);
        }
      }
      for(const repairId of await completeDependencyRepairs(state,submission,this.now,this.evidenceStore,{authorityStore:this.authorityStore}))
        event(state,'execution.dependency-repair-completed',{repairId,submissionId:submission.submissionId,featureId:feature.id},this.now);
      const followUps = typeof profile.createFollowUpFeatures === 'function'
        ? profile.createFollowUpFeatures({ state: structuredClone(state), feature: structuredClone(feature), findings: structuredClone(findings), result: structuredClone(result) })
        : [];
      if (followUps.length) {
        assert(followUps.every(item => !isIntervention(item)), 'INTERVENTION_RESERVATION_REQUIRED', 'Profile follow-ups cannot mint diagnostic reservations.');
        const existingIds = new Set(state.features.map(item => item.id));
        const normalized = validateWorkGraph([...state.features, ...followUps]);
        state.features.push(...normalized.filter(item => !existingIds.has(item.id)));
        for (const followUp of normalized.filter(item => !existingIds.has(item.id))) event(state, 'feature.follow-up-created', { featureId: followUp.id, sourceFeatureId: feature.id, findingId: followUp.metadata?.findingId ?? null }, this.now);
      }
      event(state, 'submission.committed', { submissionId: submission.submissionId, featureId: feature.id, status: feature.state }, this.now);
      state.status = deriveStatus(state, profile);
      return { submission, findings, featureState: feature.state, runStatus: state.status };
    });
  }

  async recordGate(projectId, runId, input, command) {
    const evidence = [];
    for (const ref of input.evidenceRefs ?? []) {
      const record = await this.evidenceStore.read(ref);
      const body = JSON.parse(record.bytes.toString('utf8'));
      if (body.cacheHit) {
        assert(body.cacheOriginRef && body.cacheOriginRef !== ref, 'GATE_CACHE_EVIDENCE_INVALID', 'Cached Gate result requires a distinct origin Evidence.');
        const origin = await this.evidenceStore.read(body.cacheOriginRef);
        const original = JSON.parse(origin.bytes.toString('utf8'));
        assert(origin.metadata.sourceDigest === record.metadata.sourceDigest && origin.metadata.gateSpecDigest === record.metadata.gateSpecDigest && origin.metadata.toolchainDigest === record.metadata.toolchainDigest && original.cacheHit === false && original.status === 'passed' && original.sourceDrift === false && digestJson(original.executorReceipt) === digestJson(body.executorReceipt), 'GATE_CACHE_EVIDENCE_INVALID', 'Cached Gate origin does not substantiate the current result.');
      }
      evidence.push(record);
    }
    return this.authorityStore.transact(projectId, runId, { expectedRevision: command.expectedRevision, commandId: command.commandId, payload: input }, state => {
      assertMutableRun(state);
      assert(input.id && ['passed', 'failed', 'environment-failed', 'budget-exceeded'].includes(input.status), 'GATE_RESULT_INVALID', 'Gate result requires id and a valid status.');
      const gate = { id: input.id, scope: input.scope ?? 'run', featureId: input.featureId ?? null, specDigest: input.specDigest, sourceDigest: input.sourceDigest, toolchainDigest: input.toolchainDigest, status: input.status, evidenceRefs: [...new Set(input.evidenceRefs ?? [])], forcedFresh: Boolean(input.forcedFresh), recordedAt: this.now() };
      assert(gate.specDigest && gate.sourceDigest && gate.toolchainDigest && gate.evidenceRefs.length > 0, 'GATE_EVIDENCE_INCOMPLETE', 'Gate results require spec, source, toolchain, and evidence digests.');
      assert(gate.sourceDigest === state.sourceDigest, 'GATE_SOURCE_STALE', 'Gate result does not bind the active source digest.');
      const declared = state.metadata?.gateRecipes?.find(recipe => recipe.id === gate.id && (recipe.scope ?? 'feature') === gate.scope);
      assert(declared, 'GATE_RECIPE_NOT_BOUND', 'Gate result must match a Recipe pinned by this Run.');
      assert(gate.scope !== 'feature' || state.features.some(feature => feature.id === gate.featureId && feature.gatePlan.includes(gate.id) && feature.state === 'completed'), 'GATE_FEATURE_INVALID', 'Feature Gate requires a completed, bound Feature.');
      assert(gate.scope === 'feature' || gate.featureId === null, 'GATE_FEATURE_INVALID', 'Only a Feature Gate may name a Feature.');
      assert(evidence.length === gate.evidenceRefs.length, 'GATE_EVIDENCE_INCOMPLETE', 'Gate Evidence references must be unique.');
      for (const record of evidence) {
        const meta = record.metadata;
        assert(meta.projectId === projectId && meta.runId === runId && meta.epoch === state.epoch && meta.generation === state.generation && meta.sourceDigest === gate.sourceDigest && meta.artifactDigest === state.artifactDigest && meta.policyDigest === state.policyDigest && meta.pluginSetDigest === state.pluginSetDigest && meta.toolchainDigest === gate.toolchainDigest && meta.gateSpecDigest === gate.specDigest && meta.labels.includes('gate-result') && meta.labels.includes(`gate:${gate.id}`), 'GATE_EVIDENCE_CONTEXT_MISMATCH', 'Gate Evidence does not bind the current Run and Gate identity.');
        let body;
        try { body = JSON.parse(record.bytes.toString('utf8')); } catch { assert(false, 'GATE_EVIDENCE_INVALID', 'Gate Evidence must contain a JSON result.'); }
        const expectedStatus = body.sourceDrift ? 'failed' : body.executorReceipt?.payload?.status;
        assert(body.recipe?.id === gate.id && digestJson(body.recipe) === digestJson({ scope: 'feature', required: true, ...declared, command: declared.command.map(String) }) && (body.recipe.scope ?? 'feature') === gate.scope && body.status === gate.status && body.specDigest === gate.specDigest && body.specDigest === digestJson({ recipe: body.recipe, featureId: gate.featureId, command: body.recipe.command, cwd: body.recipe.cwd ?? '.', timeoutMs: body.recipe.timeoutMs ?? 0 }) && body.spec?.featureId === gate.featureId && body.sourceBefore === gate.sourceDigest && (body.sourceDrift === (body.sourceAfter !== gate.sourceDigest)) && expectedStatus === gate.status && body.executorReceipt?.type === 'receipt' && body.executorReceipt.payload?.operation === 'gate' && body.executorReceipt.payload?.gateId === gate.id && body.executorReceipt.pluginId === body.executorPlugin?.id && body.executorReceipt.pluginVersion === body.executorPlugin?.version && (!gate.forcedFresh || body.cacheHit === false) && body.cacheHit === Boolean(input.cacheHit) && (!body.cacheHit || body.cacheOriginRef), 'GATE_EVIDENCE_INVALID', 'Gate Evidence does not substantiate the recorded result.');
        if (!body.cacheHit) assert(body.executorReceipt.payload.specDigest === digestJson(body.spec) && body.spec.projectId === projectId && body.spec.runId === runId && body.spec.epoch === state.epoch && body.spec.generation === state.generation && body.spec.sourceDigest === state.sourceDigest && body.spec.featureId === gate.featureId, 'GATE_INVOCATION_MISMATCH', 'Gate Receipt does not bind the current invocation.');
      }
      state.gates = state.gates.filter(item => !(item.id === gate.id && item.scope === gate.scope && item.featureId === gate.featureId));
      state.gates.push(gate);
      event(state, 'gate.recorded', { id: gate.id, status: gate.status, featureId: gate.featureId }, this.now);
      state.status = deriveStatus(state, this.profile(state.profile.id));
      return { gate };
    });
  }

  async recordFinding(projectId, runId, input, command) {
    return this.authorityStore.transact(projectId, runId, { expectedRevision: command.expectedRevision, commandId: command.commandId, payload: input }, state => {
      assertMutableRun(state);
      assert(!state.findings.some(item => item.id === input.id), 'FINDING_DUPLICATE', `Finding already exists: ${input.id}`);
      const finding = validateFinding({ ...input, openedAt: this.now(), status: 'open' });
      state.findings.push(finding);
      event(state, 'finding.opened', { id: finding.id, severity: finding.severity }, this.now);
      state.status = deriveStatus(state, this.profile(state.profile.id));
      return { finding };
    });
  }

  async resolveFinding(projectId, runId, input, command) {
    for (const ref of input.evidenceRefs ?? []) await this.evidenceStore.read(ref);
    return this.authorityStore.transact(projectId, runId, { expectedRevision: command.expectedRevision, commandId: command.commandId, payload: input }, state => {
      assertMutableRun(state);
      const finding = state.findings.find(item => item.id === input.id);
      assert(finding?.status === 'open', 'FINDING_NOT_OPEN', `Finding is not open: ${input.id}`);
      assert((input.evidenceRefs ?? []).length > 0, 'FINDING_RESOLUTION_EVIDENCE_REQUIRED', 'Finding resolution requires evidence.');
      finding.status = 'resolved';
      finding.resolution = input.resolution;
      finding.resolutionEvidenceRefs = [...new Set(input.evidenceRefs)];
      finding.resolvedAt = this.now();
      event(state, 'finding.resolved', { id: finding.id }, this.now);
      state.status = deriveStatus(state, this.profile(state.profile.id));
      return { finding };
    });
  }

  async recordDecision(projectId, runId, input, command) {
    return this.authorityStore.transact(projectId, runId, { expectedRevision: command.expectedRevision, commandId: command.commandId, payload: input }, state => {
      assertMutableRun(state);
      assert(input.id && input.actor && input.decision, 'DECISION_INVALID', 'Decision requires id, actor, and decision.');
      if (['stop-execution', 'resume-execution'].includes(input.action)) {
        assert(['user', 'human-user'].includes(input.actor) && input.decision === 'approved'
          && input.context?.projectId === projectId && input.context?.runId === runId
          && input.context?.sourceDigest === state.sourceDigest && input.context?.priorAuthorityDigest === state.authorityDigest,
        'OPERATOR_STOP_AUTHORITY_REQUIRED', 'Only an exact user Decision can stop or resume execution.');
        if (input.action === 'resume-execution') assert(!state.leases.some(activeLease) && !state.dispatches.some(activeDispatch),
          'OPERATOR_RESUME_EFFECT_ACTIVE', 'Resume requires contained or formally recovered prior transport.');
        state.metadata.operatorStop = { requested: input.action === 'stop-execution', decisionId: input.id, at: this.now() };
      }
      if (input.action === 'freeze-execution') assert(input.decision === 'approved'
        && input.context?.projectId === projectId && input.context?.runId === runId
        && input.context?.sourceDigest === state.sourceDigest && input.context?.priorAuthorityDigest === state.authorityDigest
        && !state.leases.some(activeLease) && !state.dispatches.some(activeDispatch),
      'EXECUTION_FREEZE_CONTEXT_MISMATCH', 'Execution freeze requires the exact idle Run, source and Authority.');
      assert(!state.decisions.some(item => item.id === input.id), 'DECISION_DUPLICATE', `Decision already exists: ${input.id}`);
      const decision = { ...structuredClone(input), recordedAt: this.now(), digest: digestJson(input) };
      state.decisions.push(decision);
      event(state, 'decision.recorded', { id: decision.id, decision: decision.decision }, this.now);
      state.status = deriveStatus(state, this.profile(state.profile.id));
      return { decision };
    });
  }

  async recover(projectId, runId, input, command, capability = null) {
    const verifiedEvidence = new Map();
    let registrationHold = null;
    if (input.verifiedRegistrationHoldRef) {
      assert(input.mode === 'ordinary-resume' && capability === verifiedRegistrationHoldCapability,
        'VERIFIED_REGISTRATION_HOLD_REQUIRED', 'A registration hold requires the scoped maintenance entrypoint.');
      registrationHold = await loadVerifiedRegistrationHold(this.evidenceStore,
        await this.authorityStore.read(projectId, runId), input.verifiedRegistrationHoldRef);
    }
    let recoveryVerification = null;
    let recoveryResolution = null;
    if (input.rollbackSnapshotRef) {
      const rollback = await this.evidenceStore.read(input.rollbackSnapshotRef);
      assert(rollback.metadata.projectId === projectId && rollback.metadata.runId === runId, 'RECOVERY_ROLLBACK_CONTEXT_MISMATCH', 'Recovery rollback snapshot belongs to another run.');
    }
    if (input.mode === 'hard-recovery') {
      assert(capability === hardRecoveryCapability, 'RECOVERY_COORDINATOR_REQUIRED', 'Live hard recovery must use the verified Recovery Coordinator path.');
      recoveryVerification = await readRecoveryVerification(this.evidenceStore, input.recoveryVerificationRef, { projectId, runId, now: this.now });
      if (input.recoveryResolutionRef) {
        const current = await this.authorityStore.read(projectId, runId);
        recoveryResolution = await readRecoveryResolution(this.evidenceStore, input.recoveryResolutionRef, { projectId, runId, state: current, verification: recoveryVerification, now: this.now });
      }
      for (const [featureId, refs] of Object.entries(input.verifiedEvidenceRefs ?? {})) {
        const values = [];
        for (const ref of refs) values.push(await this.evidenceStore.read(ref));
        verifiedEvidence.set(featureId, values);
      }
    }
    return this.authorityStore.transact(projectId, runId, { expectedRevision: command.expectedRevision, commandId: command.commandId, payload: input }, state => {
      assertMutableRun(state);
      assert(['ordinary-resume', 'hard-recovery'].includes(input.mode), 'RECOVERY_MODE_INVALID', 'Recovery mode must be ordinary-resume or hard-recovery.');
      if (registrationHold) {
        const { proof, claim } = registrationHold;
        const leases = state.leases.filter(activeLease);
        const dispatches = state.dispatches.filter(activeDispatch);
        assert(state.authorityDigest === proof.priorAuthorityDigest && state.revision === proof.priorRevision
          && state.sourceDigest === claim.fromSourceDigest && !state.metadata.operatorStop?.requested
          && !state.decisions.some(item => item.action === 'freeze-execution' && item.decision === 'approved')
          && leases.length === 1 && leases[0].leaseId === proof.leaseId
          && dispatches.length === 1 && dispatches[0].dispatchId === claim.dispatchId,
        'VERIFIED_REGISTRATION_HOLD_STALE', 'Run source, stop state or active transport changed after preparation.');
      }
      if (input.mode === 'hard-recovery') {
        assert(recoveryVerification.authorityEpoch === state.epoch && recoveryVerification.authorityGeneration === state.generation && recoveryVerification.targetEpoch === state.epoch + 1, 'RECOVERY_VERIFICATION_CONTEXT_MISMATCH', 'Recovery verification Receipt does not match the current Authority epoch and generation.');
        assert(recoveryVerification.assessmentDigest === input.assessmentDigest && recoveryVerification.sourceDigest === input.sourceDigest, 'RECOVERY_VERIFICATION_CONTEXT_MISMATCH', 'Hard recovery inputs do not match the verified Capsule.');
        if (input.recoveryResolutionRef) assert(recoveryResolution?.expectedRevision === state.revision, 'RECOVERY_RESOLUTION_CONTEXT_MISMATCH', 'Recovery Resolution does not match current Authority revision.');
        else assertHardRecoveryDecision(state, input.authorityDecisionId, recoveryVerification, this.now);
      }
      const archive = {
        epoch: state.epoch, generation: state.generation, authorityDigest: state.authorityDigest, status: state.status,
        archivedAt: this.now(), mode: input.mode, rollbackSnapshotRef: input.rollbackSnapshotRef ?? null,
        ...(input.mode === 'hard-recovery' ? { commandId: command.commandId, recoveryRequestDigest: input.recoveryRequestDigest, recoveryCallerDigest: input.recoveryCallerDigest ?? input.recoveryRequestDigest, recoveryVerificationRef: input.recoveryVerificationRef, recoveryResolutionRef: input.recoveryResolutionRef ?? null, authorityDecisionId: input.authorityDecisionId ?? null } : {}),
      };
      state.recoveryArchives.push(archive);
      state.generation += 1;
      for (const lease of state.leases.filter(activeLease)) { lease.status = 'superseded'; lease.supersededAt = this.now(); }
      for (const dispatch of state.dispatches.filter(activeDispatch)) dispatch.status = 'superseded';
      for (const feature of state.features.filter(item => ['dispatched', 'running'].includes(item.state))) feature.state = 'pending';
      if (input.mode === 'hard-recovery') {
        assert(input.assessmentDigest, 'RECOVERY_ASSESSMENT_REQUIRED', 'Hard recovery requires an assessment digest.');
        state.epoch += 1;
        for (const feature of state.features) {
          const disposition = input.dispositions?.[feature.id];
          const records = verifiedEvidence.get(feature.id) ?? [];
          if (disposition === 'verified-current') {
            assert(records.length > 0, 'RECOVERY_VERIFIED_EVIDENCE_REQUIRED', `Feature ${feature.id} cannot be verified-current without new-epoch Evidence.`);
            for (const record of records) assert(record.metadata.projectId === projectId && record.metadata.runId === runId && record.metadata.epoch === state.epoch && record.metadata.generation === state.generation && record.metadata.featureId === feature.id && record.metadata.sourceDigest === state.sourceDigest, 'RECOVERY_EVIDENCE_CONTEXT_MISMATCH', `Recovery Evidence does not bind the new epoch for ${feature.id}.`);
          }
          feature.state = disposition === 'verified-current' ? 'completed' : 'pending';
          feature.recoveryDisposition = disposition ?? 'stale-revalidate';
          feature.recoveryEvidenceRefs = records.map(record => record.metadata.ref);
          delete feature.submissionId;
          delete feature.blocker;
        }
        state.gates = [];
        state.findings = [];
        state.evidenceRefs = [...new Set([...verifiedEvidence.values()].flatMap(records => records.map(record => record.metadata.ref)))];
        state.metadata.lastRecoveryAssessmentDigest = input.assessmentDigest;
        state.metadata.lastRecoverySourceDigest = input.sourceDigest;
        state.metadata.lastRecoveryVerificationRef = input.recoveryVerificationRef;
        state.metadata.lastRecoveryDecisionId = input.authorityDecisionId;
      }
      event(state, 'run.recovered', { mode: input.mode, previous: archive, epoch: state.epoch, generation: state.generation }, this.now);
      if (registrationHold) {
        const { claim, proof } = registrationHold;
        state.sourceDigest = claim.toSourceDigest;
        state.metadata.verifiedRegistrationHold = claim;
        state.evidenceRefs = [...new Set([...state.evidenceRefs, claim.evidenceRef,
          proof.checkpointRef ?? proof.nativeHandoff.timeoutEvidenceRef, ...proof.checkRefs])];
        event(state, 'workspace.verified-registration-held', claim, this.now);
      }
      state.status = deriveStatus(state, this.profile(state.profile.id));
      return { epoch: state.epoch, generation: state.generation, status: state.status };
    });
  }

  async rollbackRecovery(projectId, runId, input, command) {
    assert(input.rollbackSnapshotRef, 'RECOVERY_ROLLBACK_SNAPSHOT_REQUIRED', 'Recovery rollback requires a snapshot Evidence reference.');
    const record = await this.evidenceStore.read(input.rollbackSnapshotRef);
    assert(record.metadata.projectId === projectId && record.metadata.runId === runId, 'RECOVERY_ROLLBACK_CONTEXT_MISMATCH', 'Recovery rollback snapshot belongs to another run.');
    const snapshot = JSON.parse(record.bytes.toString('utf8'));
    assert(snapshot.projectId === projectId && snapshot.runId === runId && snapshot.authorityDigest, 'RECOVERY_ROLLBACK_SNAPSHOT_INVALID', 'Recovery rollback Evidence is not an Authority snapshot.');
    return this.authorityStore.transact(projectId, runId, { expectedRevision: command.expectedRevision, commandId: command.commandId, payload: input }, state => {
      assertMutableRun(state);
      const archive = state.recoveryArchives.find(item => item.rollbackSnapshotRef === input.rollbackSnapshotRef);
      assert(archive, 'RECOVERY_ROLLBACK_NOT_LINKED', 'Snapshot is not linked to a recovery archive in the current run.');
      const previous = { epoch: state.epoch, generation: state.generation, authorityDigest: state.authorityDigest };
      state.epoch += 1;
      state.generation += 1;
      state.profile = structuredClone(snapshot.profile);
      state.sourceDigest = snapshot.sourceDigest;
      state.policyDigest = snapshot.policyDigest;
      state.pluginSetDigest = snapshot.pluginSetDigest;
      state.artifactDigest = snapshot.artifactDigest;
      state.metadata = { ...structuredClone(snapshot.metadata ?? {}), rollbackOfRecoverySnapshotRef: input.rollbackSnapshotRef };
      state.features = structuredClone(snapshot.features).map(feature => {
        const restored = { ...feature, state: feature.state === 'cancelled' ? 'cancelled' : 'pending', recoveryDisposition: 'rollback-revalidate', recoveryEvidenceRefs: [] };
        delete restored.submissionId;
        delete restored.blocker;
        return restored;
      });
      state.attempts = structuredClone(snapshot.attempts ?? {});
      state.gates = [];
      state.findings = structuredClone(snapshot.findings ?? []);
      state.decisions = structuredClone(snapshot.decisions ?? []);
      state.evidenceRefs = [];
      for (const lease of state.leases.filter(activeLease)) { lease.status = 'superseded'; lease.supersededAt = this.now(); lease.supersededReason = 'recovery-rollback'; }
      for (const dispatch of state.dispatches.filter(activeDispatch)) { dispatch.status = 'superseded'; dispatch.supersededAt = this.now(); }
      event(state, 'run.recovery-rolled-back', { rollbackSnapshotRef: input.rollbackSnapshotRef, previous, restoredAuthorityDigest: snapshot.authorityDigest, epoch: state.epoch, generation: state.generation }, this.now);
      state.status = deriveStatus(state, this.profile(state.profile.id));
      return { rollbackSnapshotRef: input.rollbackSnapshotRef, epoch: state.epoch, generation: state.generation, status: state.status };
    });
  }

  async extendAttemptBudget(projectId, runId, input, command) {
    return this.authorityStore.transact(projectId, runId, { expectedRevision: command.expectedRevision, commandId: command.commandId, payload: input }, state => {
      const proposal = prepareBudgetExtension({ state, ...input.proposal });
      assert(digestJson(proposal) === digestJson(input.proposal), 'BUDGET_EXTENSION_PROPOSAL_STALE', 'Budget proposal no longer matches Authority.');
      assertBudgetExtensionApproval(proposal, input.approval);
      assert(!state.decisions.some(item => item.id === input.approval.id), 'DECISION_DUPLICATE', 'Budget approval has already been consumed.');
      const attempt = state.attempts[proposal.attemptKey];
      attempt.limit = proposal.afterLimit;
      attempt.exhausted = (attempt.budgetKind === 'progress' ? attempt.used : attempt.failures) >= attempt.limit;
      const feature = state.features.find(item => item.id === proposal.featureId);
      if (feature.state === 'failed-budget' && !attempt.exhausted) feature.state = 'blocked';
      const decision = { ...structuredClone(input.approval), recordedAt: this.now(), digest: digestJson(input.approval) };
      state.decisions.push(decision);
      const extension = { ...proposal, approval: decision, commandId: command.commandId, recordedAt: this.now() };
      state.metadata.attemptBudgetExtensions = [...(state.metadata.attemptBudgetExtensions ?? []), extension];
      event(state, 'attempt.budget-extended', { featureId: feature.id, attemptKey: proposal.attemptKey,
        proposalDigest: proposal.proposalDigest, decisionId: decision.id, beforeLimit: proposal.beforeLimit,
        afterLimit: proposal.afterLimit, additional: proposal.additional }, this.now);
      state.status = deriveStatus(state, this.profile(state.profile.id));
      return { extension, continuation: 'await-explicit-implement' };
    });
  }

  async scheduleIntervention(projectId, runId, input, command) {
    const evidence = await this.evidenceStore.read(input.evidenceRef);
    return this.authorityStore.transact(projectId, runId,
      { expectedRevision: command.expectedRevision, commandId: command.commandId, payload: input }, async state => {
        assertMutableRun(state);
        const result = await reserveIntervention(state, input, evidence, this.now, this.evidenceStore, this.authorityStore);
        event(state, 'execution.intervention-reserved', { ...result, sourceFeatureId: input.sourceFeatureId, evidenceRef: input.evidenceRef }, this.now);
        state.status = deriveStatus(state, this.profile(state.profile.id));
        return result;
      });
  }

  async requestDependencyRepair(projectId,runId,input,command) {
    return this.authorityStore.transact(projectId,runId,{...command,payload:input},async state=>{
      assertMutableRun(state);
      const result=await reserveDependencyRepair(state,input,this.evidenceStore,this.now,this.authorityStore);
      event(state,'execution.dependency-repair-requested',{repairId:result.id,sourceFeatureId:result.sourceFeatureId,
        ownerFeatureId:result.ownerFeatureId,reviewSubmissionId:result.reviewSubmissionId},this.now);
      state.status=deriveStatus(state,this.profile(state.profile.id));
      return result;
    });
  }

  async rebaseControlConfiguration(projectId,runId,input,command) {
    const record=await this.evidenceStore.read(input.evidenceRef),proof=JSON.parse(record.bytes.toString('utf8'));
    const baselineRecord=await this.evidenceStore.read(proof.baselineRef),baseline=JSON.parse(baselineRecord.bytes.toString('utf8'));
    const change=continuousConfigurationDelta(baseline.configText,proof.configurationText);
    const oldFiles=new Map(baseline.snapshot.files.map(f=>[f.path,f.sha256])),newFiles=new Map(proof.snapshot.files.map(f=>[f.path,f.sha256]));
    const changed=[...new Set([...oldFiles.keys(),...newFiles.keys()])].filter(p=>oldFiles.get(p)!==newFiles.get(p));
    return this.authorityStore.transact(projectId,runId,{...command,payload:input},state=>{
      assertMutableRun(state);
      assertContinuousConfigurationApproval(input.approval,change);
      assert(['ready','all-remaining-blocked'].includes(state.status) && !state.leases.some(activeLease) && !state.dispatches.some(activeDispatch)
        && !state.metadata.operatorStop?.requested && !state.metadata.continuousConfigurationRebase
        && proof.kind==='continuous-policy-configuration-migration' && proof.configurationPath==='harness.json'
        && proof.acceptanceCredit===false
        && proof.priorAuthorityDigest===state.authorityDigest && record.metadata.projectId===projectId && record.metadata.runId===runId
        && record.metadata.sourceDigest===state.sourceDigest && proof.fromSourceDigest===state.sourceDigest
        && baselineRecord.metadata.projectId===projectId && baselineRecord.metadata.runId===runId
        && baselineRecord.metadata.sourceDigest===state.sourceDigest
        && digestJson(baseline.snapshot.files)===state.sourceDigest && baseline.priorAuthorityDigest===state.authorityDigest
        && digestJson(change.policy)===digestJson(proof.policy)
        && (!change.previousPolicyDigest || change.previousPolicyDigest===digestJson(continuousPolicy(state)))
        && changed.length===1 && changed[0]===proof.configurationPath
        && oldFiles.get(proof.configurationPath)===sha256(baseline.configText) && newFiles.get(proof.configurationPath)===sha256(proof.configurationText)
        && digestJson(proof.snapshot.files)===proof.toSourceDigest && proof.snapshot.digest===proof.toSourceDigest,
      'CONTROL_CONFIGURATION_REBASE_INVALID','Control configuration migration requires exact idle source-bound evidence and approval.');
      state.sourceDigest=proof.toSourceDigest;
      state.metadata.continuousConfigurationRebase={evidenceRef:input.evidenceRef,fromSourceDigest:proof.fromSourceDigest,
        toSourceDigest:proof.toSourceDigest,acceptanceCredit:false};
      state.evidenceRefs.push(input.evidenceRef);
      state.decisions.push({...input.approval,id:command.commandId,kind:'continuous-policy-migration',evidenceRef:input.evidenceRef});
      event(state,'control.configuration-rebased',{evidenceRef:input.evidenceRef,fromSourceDigest:proof.fromSourceDigest,toSourceDigest:proof.toSourceDigest,acceptanceCredit:false},this.now);
      return {sourceDigest:state.sourceDigest,policyDigest:input.approval.policyDigest};
    });
  }

  async reopenFeature(projectId, runId, input, command) {
    return this.authorityStore.transact(projectId, runId, { expectedRevision: command.expectedRevision, commandId: command.commandId, payload: input }, state => {
      assertMutableRun(state);
      assert(!state.metadata?.operatorStop?.requested, 'OPERATOR_EXECUTION_STOPPED', 'The user has stopped this execution.');
      const feature = state.features.find(item => item.id === input.featureId);
      assert(feature?.state === 'blocked', 'FEATURE_NOT_REOPENABLE', 'Only a blocked Feature with remaining budget can be reopened.');
      const last = [...state.submissions].reverse().find(item => item.featureId === feature.id);
      assert(!submissionAttempt(state, feature, last)?.exhausted, 'FEATURE_BUDGET_EXHAUSTED', 'Reopening cannot reset an exhausted budget.');
      if (input.additionalAllowedPaths !== undefined) {
        const submission = state.submissions.findLast(item => item.featureId === feature.id);
        const candidates = qualityRepairScopeCandidates(feature, submission?.result?.blocker);
        assert(submission?.result?.status === 'blocked' && submission.result.failureClass === 'scope-blocker'
          && candidates.length > 0 && digestJson(candidates) === digestJson(input.additionalAllowedPaths),
        'QUALITY_REPAIR_SCOPE_EXTENSION_INVALID', 'Quality repair path extension must match the latest structured scope blocker and its pinned repair scope.');
        const before = [...feature.allowedPaths];
        feature.allowedPaths = [...new Set([...before, ...candidates])];
        feature.metadata.scopeExtensions = [...(feature.metadata.scopeExtensions ?? []), {
          submissionId: submission.submissionId, before, added: candidates, after: [...feature.allowedPaths],
        }];
        event(state, 'feature.quality-scope-extended', { featureId: feature.id, submissionId: submission.submissionId, before, added: candidates, after: feature.allowedPaths }, this.now);
      }
      feature.state = 'pending';
      feature.reopenedAt = this.now();
      feature.reopenReason = feature.reopenReason?.startsWith('execution-access-serial-fallback:')
        ? `${feature.reopenReason}\n${input.reason}` : input.reason;
      delete feature.blocker;
      event(state, 'feature.reopened', { featureId: feature.id, reason: input.reason }, this.now);
      state.status = deriveStatus(state, this.profile(state.profile.id));
      return { featureId: feature.id, state: feature.state };
    });
  }

  async scheduleGateDiagnosticReview(projectId, runId, input, command) {
    return this.authorityStore.transact(projectId, runId, { expectedRevision: command.expectedRevision, commandId: command.commandId, payload: input }, state => {
      assertMutableRun(state);
      const profile = this.profile(state.profile.id);
      assert(typeof profile.createGateDiagnosticReview === 'function', 'GATE_DIAGNOSTIC_REVIEW_UNSUPPORTED', 'The Run profile does not support Gate diagnostic review.');
      assert(state.features.every(isExecutionComplete) && !state.leases.some(activeLease), 'GATE_DIAGNOSTIC_REVIEW_NOT_READY', 'Gate diagnosis requires completed Features and no active Lease.');
      const failed = input.gateResults.filter(gate => gate.status !== 'passed');
      assert(failed.length > 0 && failed.every(gate => state.gates.some(record => record.id === gate.id && record.status === gate.status && record.sourceDigest === state.sourceDigest && gate.evidenceRefs?.every(ref => record.evidenceRefs.includes(ref)))), 'GATE_DIAGNOSTIC_EVIDENCE_STALE', 'Failed Gate evidence must bind the current source.');
      const candidate = profile.createGateDiagnosticReview({ state: structuredClone(state), gateResults: structuredClone(input.gateResults) });
      if (!candidate) return { scheduled: false, reason: 'gate-diagnostic-already-reviewed-or-unavailable' };
      const normalized = validateWorkGraph([...state.features, candidate]);
      const review = normalized.at(-1);
      state.features.push(review);
      event(state, 'feature.gate-diagnostic-created', { featureId: review.id, failedGateIds: failed.map(gate => gate.id) }, this.now);
      state.status = deriveStatus(state, profile);
      return { scheduled: true, featureId: review.id };
    });
  }

  async supersedeRun(projectId, runId, input, command) {
    const pendingTarget = input.pendingReplacement
      ? await this.authorityStore.read(projectId, input.pendingReplacement.replacementRunId, { required: false }) : null;
    return this.authorityStore.transact(projectId, runId, { expectedRevision: command.expectedRevision, commandId: command.commandId, payload: input }, state => {
      const pending = input.pendingReplacement;
      if (pending) {
        const carry = state.metadata?.completionCarryover;
        assert(state.status === 'superseded' && !pendingTarget
          && !state.leases.some(activeLease) && !state.dispatches.some(activeDispatch)
          && state.metadata.supersededByRunId === pending.replacementRunId
          && state.metadata.supersedePlanDigest === pending.planDigest
          && carry?.plan?.carryoverDigest === pending.carryoverDigest
          && carry.plan.carryoverDigest === completionCarryoverDigest(carry.plan)
          && carry.plan.replacementRunId === pending.replacementRunId
          && carry.plan.replacementPlanDigest === pending.planDigest
          && carry.replacementPlan?.planDigest === pending.planDigest
          && input.replacementRunId !== pending.replacementRunId && !input.completionCarryover,
        'RUN_PENDING_REPLACEMENT_CHANGED', 'Only an exact unstarted sealed replacement may be redirected.');
        state.metadata.retiredPendingReplacement = { ...cloneJson(pending), reason: state.metadata.supersededReason,
          completionCarryover: carry };
        delete state.metadata.completionCarryover;
        event(state, 'run.pending-replacement-retired', pending, this.now);
      } else assert(!terminalRun(state), 'RUN_NOT_SUPERSEDABLE', `Run cannot be superseded from status ${state.status}.`);
      assert(input.replacementRunId && input.planDigest, 'RUN_SUPERSEDE_CONTEXT_REQUIRED', 'Run supersede requires a replacement Run ID and Command Plan digest.');
      if (input.completionCarryover) {
        const carried = input.completionCarryover;
        assert(carried.plan?.carryoverDigest === completionCarryoverDigest(carried.plan)
          && carried.plan.priorRunId === runId && carried.plan.projectId === projectId
          && carried.plan.priorAuthorityDigest === state.authorityDigest && carried.plan.priorRevision === state.revision
          && carried.plan.replacementRunId === input.replacementRunId && carried.plan.replacementPlanDigest === input.planDigest
          && carried.replacementPlan?.planDigest === input.planDigest
          && carried.replacementPlan?.run?.runId === input.replacementRunId,
        'CARRYOVER_SUPERSEDE_MISMATCH', 'Carry-over does not bind the exact prior and replacement Plans.');
      }
      for (const lease of state.leases.filter(activeLease)) { lease.status = 'superseded'; lease.supersededAt = this.now(); lease.supersededReason = 'run-superseded'; }
      for (const dispatch of state.dispatches.filter(activeDispatch)) { dispatch.status = 'superseded'; dispatch.supersededAt = this.now(); dispatch.supersededReason = 'run-superseded'; }
      state.status = 'superseded';
      state.metadata = { ...(state.metadata ?? {}), supersededByRunId: input.replacementRunId, supersedePlanDigest: input.planDigest, supersededReason: input.reason ?? 'replacement-lifecycle-plan',
        ...(input.completionCarryover ? { completionCarryover: cloneJson(input.completionCarryover) } : {}) };
      event(state, 'run.superseded', { replacementRunId: input.replacementRunId, planDigest: input.planDigest }, this.now);
      return { runId, replacementRunId: input.replacementRunId, planDigest: input.planDigest, status: state.status };
    });
  }

  async rebaseArtifact(projectId, runId, input, command) {
    return this.authorityStore.transact(projectId, runId, { expectedRevision: command.expectedRevision, commandId: command.commandId, payload: input }, state => {
      assertMutableRun(state);
      assert(input.artifactDigest && input.artifactDigest !== state.artifactDigest, 'ARTIFACT_REBASE_INVALID', 'Artifact rebase requires a new artifact digest.');
      const impacted = new Set(input.impactedFeatureIds ?? []);
      assert(impacted.size > 0 && [...impacted].every(id => state.features.some(feature => feature.id === id)), 'ARTIFACT_IMPACT_SET_INVALID', 'Artifact rebase requires a valid non-empty Feature impact set.');
      const decision = assertArtifactRebaseDecision(state, input.decisionId, input, this.now);
      const previous = state.artifactDigest;
      state.artifactDigest = input.artifactDigest;
      state.generation += 1;
      for (const lease of state.leases.filter(item => activeLease(item) && impacted.has(item.featureId))) { lease.status = 'superseded'; lease.supersededAt = this.now(); lease.supersededReason = 'artifact-rebase'; }
      for (const dispatch of state.dispatches.filter(item => activeDispatch(item) && impacted.has(item.featureId))) { dispatch.status = 'superseded'; dispatch.supersededAt = this.now(); }
      for (const feature of state.features.filter(item => impacted.has(item.id))) {
        feature.state = 'pending';
        feature.recoveryDisposition = 'artifact-rebase-required';
        delete feature.submissionId;
        delete feature.blocker;
      }
      for (const submission of state.submissions.filter(item => impacted.has(item.featureId))) { submission.supersededAt = this.now(); submission.supersededReason = 'artifact-rebase'; }
      state.gates = state.gates.filter(gate => gate.featureId && !impacted.has(gate.featureId));
      state.evidenceRefs = state.submissions.filter(item => !item.supersededAt).flatMap(item => item.evidenceRefs).filter((ref, index, values) => values.indexOf(ref) === index);
      event(state, 'artifact.rebased', { previousArtifactDigest: previous, artifactDigest: input.artifactDigest, impactedFeatureIds: [...impacted], authorityDecisionId: decision.id }, this.now);
      state.status = deriveStatus(state, this.profile(state.profile.id));
      return { previousArtifactDigest: previous, artifactDigest: input.artifactDigest, impactedFeatureIds: [...impacted], authorityDecisionId: decision.id, generation: state.generation };
    });
  }

  async closeRun(projectId, runId, input, command) {
    const current = await this.authorityStore.read(projectId, runId);
    assert(current.revision === command.expectedRevision, 'REVISION_CONFLICT', 'Authority revision changed before closure.', { expected: command.expectedRevision, actual: current.revision });
    assert(!terminalRun(current), 'RUN_TERMINAL', 'A terminal Run cannot be closed again.');
    const profile = this.profile(current.profile.id);
    const closure = profile.canClose(profileState(current));
    assert(current.features.every(isExecutionComplete), 'FEATURES_INCOMPLETE', 'All business Features must be completed before closure.');
    assert(qualityCanClose(current.findings), 'QUALITY_FINDINGS_OPEN', 'All P0-P3 findings must be resolved before closure.');
    assert(current.gates.every(gate => gate.status === 'passed' && gate.sourceDigest === current.sourceDigest), 'GATES_NOT_PASSED', 'All current Gate results must pass on the active source before closure.');
    const gateRecipes = current.metadata?.gateRecipes ?? [];
    const featureGateIds = new Set(gateRecipes.filter(recipe => recipe.scope === 'feature').map(recipe => recipe.id));
    for (const feature of current.features) for (const id of feature.gatePlan.filter(value => featureGateIds.has(value))) assert(current.gates.some(gate => gate.id === id && gate.scope === 'feature' && gate.featureId === feature.id && gate.status === 'passed' && gate.sourceDigest === current.sourceDigest), 'FEATURE_GATE_REQUIRED', `Feature ${feature.id} requires Gate ${id}.`);
    for (const recipe of gateRecipes.filter(item => item.scope === 'stable' && item.required !== false)) assert(current.gates.some(gate => gate.id === recipe.id && gate.scope === 'stable' && gate.status === 'passed' && gate.sourceDigest === current.sourceDigest), 'STABLE_GATE_REQUIRED', `Stable Gate ${recipe.id} must pass.`);
    assert(closure.ok, 'PROFILE_CLOSURE_BLOCKED', closure.reason ?? 'Profile closure policy rejected the run.');
    const staged = structuredClone(current);
    staged.revision = current.revision + 1;
    staged.status = 'closed';
    staged.closedAt = this.now();
    const receipt = buildRunReceipt(staged);
    const receiptFile = await writeRunReceipt(this.authorityStore.root, receipt);
    return this.authorityStore.transact(projectId, runId, { expectedRevision: command.expectedRevision, commandId: command.commandId, payload: input }, state => {
      state.status = 'closed';
      state.closedAt = staged.closedAt;
      state.receipts.push({ kind: receipt.kind, digest: receipt.receiptDigest, file: receiptFile });
      event(state, 'run.closed', { receiptDigest: receipt.receiptDigest }, this.now);
      return { receipt, receiptFile };
    });
  }

  async finishRun(projectId, runId, input, command) {
    const evidence = [];
    for (const ref of input.evidenceRefs ?? []) evidence.push(await this.evidenceStore.read(ref));
    return this.authorityStore.transact(projectId, runId, { expectedRevision: command.expectedRevision, commandId: command.commandId, payload: input }, state => {
      assert(!terminalRun(state), 'RUN_TERMINAL', 'Run already has a terminal outcome.');
      assert(!state.leases.some(activeLease) && !state.dispatches.some(activeDispatch), 'RUN_ACTIVE_EFFECT', 'Run cannot finish while an Agent Lease or Dispatch is active.');
      assert(['incomplete', 'failed'].includes(input.status) && typeof input.reason === 'string' && input.reason.length > 0,
        'RUN_FINISH_INVALID', 'Run finish requires an incomplete or failed outcome and a reason.');
      if (input.status === 'incomplete') {
        assert(input.reason === 'quality-review-limit-reached' && state.features.every(isExecutionComplete)
          && this.profile(state.profile.id).canClose(profileState(state)).reason === 'quality-review-limit-reached',
        'RUN_QUALITY_INCOMPLETE_UNVERIFIED', 'A bounded quality outcome requires completed Features and an exhausted current-source review budget.');
      } else {
        assert(evidence.length > 0 && evidence.every(record => record.metadata.projectId === projectId && record.metadata.runId === runId),
          'RUN_FAILURE_EVIDENCE_REQUIRED', 'An unrecoverable execution failure requires evidence references.');
      }
      state.status = input.status;
      state.metadata = { ...(state.metadata ?? {}), terminalOutcome: { status: input.status, reason: input.reason,
        evidenceRefs: [...new Set(input.evidenceRefs ?? [])], sourceDigest: state.sourceDigest, at: this.now() } };
      event(state, input.status === 'failed' ? 'run.failed' : 'run.incomplete', state.metadata.terminalOutcome, this.now);
      return { runId, status: state.status, terminalOutcome: state.metadata.terminalOutcome };
    });
  }
}
