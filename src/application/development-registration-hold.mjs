import { resolve } from 'node:path';
import { digestJson, withoutKeys } from '../common/canonical.mjs';
import { assert } from '../common/errors.mjs';
import { assertFeatureFileAccess } from '../common/project-file-policy.mjs';
import { captureWorkspace, diffWorkspaceSnapshots } from '../common/workspace-snapshot.mjs';
import { assertNoLinkPath } from '../common/paths.mjs';
import { readJson } from '../kernel/atomic-io.mjs';
import { matchesDependencyRepairObservation, readDependencyRepairRegistrationStop, readHistoricalExpectationRegistrationStop,
  readInheritedRepairPathStop, readVerifiedRegistrationHold, validateDependencyRepairObservationSource,
  validateHistoricalExpectationObservationSource, validateInheritedRepairDraft, verifiedRegistrationHoldCapability } from '../kernel/verified-registration-hold.mjs';
import { previewDependencyRepairs } from '../kernel/dependency-repair.mjs';
import { ExtensionRegistry } from '../platform/extensions/registry.mjs';
import { assertDispatchSourceSnapshotEvidence } from './development-run-recovery.mjs';
import { loadHeartbeatRecoveryExtensions } from './development-heartbeat-recovery.mjs';
import { createDevelopmentPatchPlan, verifyDevelopmentPatchPlan } from './development-patch.mjs';
import { createLocalDevelopmentInvocation } from './local-development-invocation.mjs';
import { loadProjectHarnessConfig } from './project-initialization.mjs';
import { createHarness } from './harness.mjs';
import {
  VISIBLE_HOST_EXCHANGE_CLOSED_CODES,
  VISIBLE_HOST_RESPONSE_TIMEOUT_CODES,
  VISIBLE_HOST_USER_COMMAND_PROVIDERS,
  readVisibleHostEffect,
} from './visible-host-effect-journal.mjs';
import { ResultRegistration, readVerifiedRegistration, registrationBinding } from './result-registration.mjs';

const require = (condition, message) => assert(condition, 'DEVELOPMENT_REGISTRATION_HOLD_UNVERIFIED', message);

/** Local maintenance only. Retire proven terminal transport and preserve draft provenance. */
export async function holdDevelopmentRegistration({ manifestFile, runId, dispatchId, expectedRevision, commandId,
  checkOnly = false, readNativeHandoff = null, cwd = process.cwd() }) {
  require(runId && dispatchId && Number.isInteger(expectedRevision) && commandId, 'An exact Run, Dispatch, revision and command ID are required.');
  const plan = await createDevelopmentPatchPlan(manifestFile);
  const { manifest } = await verifyDevelopmentPatchPlan(plan);
  require(plan.level === 'H4' && plan.activeRuns.length === 1 && plan.activeRuns[0].runId === runId,
    'Only a single in-scope Run blocking an explicit H4 migration is eligible.');
  const { controlRoot, dataRoot, projectRoot, configPath } = manifest;
  await createLocalDevelopmentInvocation({ projectRoot, configPath, controlRoot, dataRoot, cwd });
  const { request } = await loadProjectHarnessConfig(configPath, { projectRoot });
  const projectId = request.binding.projectId;
  const registry = new ExtensionRegistry({ controlRoot, dataRoot, developmentMode: true });
  const extensions = await registry.loadInstalled().catch(error => {
    if (error.code !== 'EXTENSION_ARTIFACT_DIGEST_MISMATCH') throw error;
    return loadHeartbeatRecoveryExtensions(manifest, registry);
  });
  const harness = await createHarness({ controlRoot, dataRoot, extensions, strictProjectIdentity: false, initializeStorage: false,
    releaseIdentity: { version: manifest.release.version, artifactDigest: manifest.release.artifactDigest, verified: true, development: true } });
  const { authorityStore, evidenceStore, kernel } = harness;
  const state = await authorityStore.read(projectId, runId);
  const project = await harness.projectRegistry.get(projectId);
  require(state.metadata.commandIntent?.action === 'implement' && state.metadata.approvedPlan?.typedPlan
    && !state.metadata.operatorStop?.requested && !state.decisions.some(item => item.action === 'freeze-execution' && item.decision === 'approved')
    && resolve(state.metadata.workspace.root) === resolve(projectRoot) && resolve(project.workspace.root) === resolve(projectRoot)
    && state.artifactDigest === manifest.release.artifactDigest,
  'The approved implementation must retain its original checkout and development binding.');
  if (state.metadata.verifiedRegistrationHold && state.commands?.[commandId]) {
    const saved = await readVerifiedRegistrationHold(state, evidenceStore);
    require(saved.dispatchId === dispatchId && saved.proof.priorRevision === expectedRevision, 'The original hold invocation changed.');
    return { held: true, reused: true, runId, revision: state.revision, ...saved.claim };
  }
  const activeLeases = state.leases.filter(item => item.status === 'active');
  const activeDispatches = state.dispatches.filter(item => ['requested', 'assigned'].includes(item.status));
  const [lease] = activeLeases, [dispatch] = activeDispatches;
  const feature = state.features.find(item => item.id === dispatch?.featureId);
  require(state.revision === expectedRevision && state.revision === plan.activeRuns[0].revision && state.status === 'running'
    && activeLeases.length === 1 && activeDispatches.length === 1 && dispatch.dispatchId === dispatchId
    && dispatch.status === 'assigned' && lease.dispatchId === dispatchId && lease.packetDigest === dispatch.packetDigest
    && lease.epoch === dispatch.epoch && lease.generation === dispatch.generation && dispatch.sourceDigest === state.sourceDigest
    && feature?.metadata?.stage === 'implementation' && feature.state === 'running'
    && !state.submissions.some(item => item.dispatchId === dispatchId), 'The original unsubmitted Lease and Dispatch must be uniquely active.');

  const provider = state.metadata.lifecycleUserProvider ?? 'codex-native-user-command', reference = state.metadata.lifecycleUserReference;
  const commandKey = digestJson({ provider, reference });
  const ledger = await readJson(assertNoLinkPath(dataRoot, resolve(dataRoot, 'lifecycle-commands', `${commandKey}.json`)));
  require(reference && ledger.reference === reference && VISIBLE_HOST_USER_COMMAND_PROVIDERS.includes(ledger.provider)
    && ledger.commandId === state.metadata.lifecycleUserCommandId && ledger.activeRunId === runId
    && ledger.status === 'interrupted' && ledger.recordDigest === digestJson(withoutKeys(ledger, ['recordDigest'])),
  'The exact original lifecycle command must have exited before its transport can be held.');
  const spawn = lease.runtimeReceipt?.hostSpawnReceipt;
  assert(spawn?.contract, 'VISIBLE_HOST_CONTRACT_REQUIRED', 'Registration hold requires the bound Host contract.');
  let nativeHandoff = null;
  if (readNativeHandoff) {
    const stopped = state.decisions.findLast(item => item.kind === 'execution-action-recovery'
      && item.recovery.operation === 'host.wait' && item.recovery.action === 'stop'
      && VISIBLE_HOST_EXCHANGE_CLOSED_CODES.includes(item.recovery.code) && item.recovery.sourceDigest === state.sourceDigest
      && digestJson(item.recovery.effects) === digestJson({ dispatches: [dispatchId], leases: [lease.leaseId] }));
    require(stopped && state.decisions.some(item => item.kind === 'execution-action-recovery'
      && item.recovery.problemId === stopped.recovery.problemId && VISIBLE_HOST_RESPONSE_TIMEOUT_CODES.includes(item.recovery.code)),
    'An interrupted Host wait and its exact transport must be recorded in Authority.');
    await evidenceStore.read(stopped.evidenceRef);
    nativeHandoff = { ...await readNativeHandoff({ lease, dispatch, manifest, spawn }), timeoutEvidenceRef: stopped.evidenceRef };
  }
  const effect = await readVisibleHostEffect({ controlRoot, dataRoot, effectId: spawn.effectId, required: true });
  require(effect.state === 'settled' && effect.outcome?.disposition === 'result-observed'
    && !effect.outcome.rejectionDigest && !effect.outcome.terminalFailureDigest
    && effect.canonicalAgentName === lease.agentId && effect.nativeTaskName === spawn.nativeTaskName
    && effect.sessionId === spawn.sessionId && effect.requestDigest === spawn.requestDigest
    && effect.binding.projectId === projectId && effect.binding.runId === runId && effect.binding.dispatchId === dispatchId
    && effect.binding.packetDigest === dispatch.packetDigest && effect.binding.promptDigest === spawn.promptDigest,
  'The original Host must report a bound, terminal native result.');

  const registrationCommandId = `${ledger.commandId}.submit.${dispatchId}`;
  const nativeResultDigest = effect.outcome.resultDigest;
  const binding = registrationBinding({ state, dispatch, feature, commandId: registrationCommandId, nativeResultDigest });
  const registration = new ResultRegistration({ root: dataRoot, binding, evidenceStore });
  return registration.exclusive(async () => {
    const checkpoint = await registration.read();
    const observed = nativeHandoff ?? await registration.value('observed');
    const precheckStopRef = checkpoint?.stage === 'observed' && !nativeHandoff
      ? await readDependencyRepairRegistrationStop(evidenceStore, state, dispatch, lease) : null;
    const historicalExpectationStopRef = checkpoint?.stage === 'observed' && !nativeHandoff && !precheckStopRef
      ? await readHistoricalExpectationRegistrationStop(evidenceStore, state, dispatch, lease) : null;
    const inheritedPathStopRef = checkpoint?.stage === 'observed' && !nativeHandoff && !precheckStopRef
      && feature.metadata.inheritedDependencyRepair ? await readInheritedRepairPathStop(evidenceStore, state, dispatch, lease) : null;
    require((precheckStopRef ? matchesDependencyRepairObservation(state, feature, observed?.result)
      : observed?.result?.status === (inheritedPathStopRef ? 'blocked' : 'verification-ready'))
      && digestJson(observed.result) === nativeResultDigest,
      'The exact original native handoff is required.');
    if (nativeHandoff) {
      require(!checkpoint && nativeHandoff.receipt.sessionId === effect.sessionId
        && nativeHandoff.receipt.requestDigest === effect.outcome.observationRequestDigest,
      'The native handoff must be independently observed and have no existing registration.');
    } else {
      const receipt = observed.runtimeEvidence?.hostResultReceipt;
      require((checkpoint?.stage === 'verified' || precheckStopRef || inheritedPathStopRef || historicalExpectationStopRef)
        && receipt?.resultDigest === nativeResultDigest
        && receipt.effectId === effect.effectId && receipt.dispatchId === dispatchId && receipt.agentId === lease.agentId
        && receipt.observationRequestDigest === effect.outcome.observationRequestDigest,
      'The exact original verified registration checkpoint is required.');
    }
    const before = assertDispatchSourceSnapshotEvidence({ evidence: await evidenceStore.read(dispatch.sourceSnapshotRef), state, dispatch });
    const snapshot = await captureWorkspace(projectRoot, { excluded: project.workspace.excluded ?? [] });
    const changedFiles = precheckStopRef ? validateDependencyRepairObservationSource(state, dispatch, observed.result, before, snapshot, projectRoot)
      : inheritedPathStopRef ? validateInheritedRepairDraft(state, dispatch, observed.result, before, snapshot, projectRoot)
        : historicalExpectationStopRef ? await validateHistoricalExpectationObservationSource({
          store: evidenceStore, state, dispatch, result: observed.result, before, after: snapshot, workspaceRoot: projectRoot })
        : diffWorkspaceSnapshots(before, snapshot);
    require((precheckStopRef || changedFiles.length > 0)
      && digestJson(changedFiles) === digestJson([...observed.result.changedFiles].sort())
      && digestJson(state.metadata.projectFilePolicy) === digestJson(project.policy.projectFilePolicy),
    'The entire source delta must match the original result and registered ownership.');
    for (const path of changedFiles) assertFeatureFileAccess({ feature, policy: state.metadata.projectFilePolicy, path, workspaceRoot: projectRoot });
    if (precheckStopRef) {
      const repaired = await previewDependencyRepairs(state, { submissionId: `registration-preview/${dispatchId}`,
        dispatchId, featureId: feature.id, inputSourceDigest: dispatch.sourceDigest, outputSourceDigest: snapshot.digest,
        changedFiles, result: { ...observed.result, status: 'completed' } }, kernel.now, evidenceStore, authorityStore);
      require(repaired.length === 1, 'The observed registration must reconcile its original pending repair.');
    }
    const verified = nativeHandoff || precheckStopRef || inheritedPathStopRef || historicalExpectationStopRef ? null
      : await readVerifiedRegistration({ registration, resultingSourceDigest: snapshot.digest, evidenceStore, workspaceRoot: projectRoot });
    const checks = feature.metadata.deliveryBatch?.checks ?? [];
    require(inheritedPathStopRef || precheckStopRef || historicalExpectationStopRef || checks.length && (nativeHandoff
      ? digestJson(observed.result.verificationRequest?.checkIds ?? []) === digestJson(checks.map(item => item.id))
        && observed.result.verificationRequest?.batchDigest === feature.metadata.deliveryPlanBinding?.batchDigest
      : verified?.result?.status === 'completed' && checks.every(check => verified.receipts.some(item => item.status === 'passed'
        && item.cacheHit === false && digestJson(item.approvedCheck) === digestJson(check)))),
    'The held verification request or fresh receipts must bind every original approved check.');
    require((await captureWorkspace(projectRoot, { excluded: project.workspace.excluded ?? [] })).digest === snapshot.digest,
      'Workspace changed during handoff preservation.');
    const proof = { kind: 'verified-registration-hold', version: '1.0', projectId, runId, dispatchId, leaseId: lease.leaseId,
      priorRevision: state.revision, priorAuthorityDigest: state.authorityDigest, packetDigest: dispatch.packetDigest,
      hostEffectId: effect.effectId, hostEffectDigest: effect.effectDigest, nativeResultDigest, registrationCommandId,
      ...(nativeHandoff ? { nativeHandoff, nativeObservationRequestDigest: effect.outcome.observationRequestDigest, checkRefs: [] }
        : { checkpointRef: checkpoint.evidenceRef, checkRefs: verified?.receipts.map(item => item.evidenceRef) ?? [],
          ...(precheckStopRef || inheritedPathStopRef || historicalExpectationStopRef
            ? { nativeObservationRequestDigest: effect.outcome.observationRequestDigest } : {}),
          ...(precheckStopRef ? { precheckStopRef } : {}), ...(historicalExpectationStopRef ? { historicalExpectationStopRef } : {}),
          ...(inheritedPathStopRef ? { inheritedPathStopRef } : {}) }),
      sourceSnapshotRef: dispatch.sourceSnapshotRef, fromSourceDigest: state.sourceDigest, toSourceDigest: snapshot.digest,
      changedFiles, snapshot, acceptanceCredit: false };
    const summary = { runId, dispatchId, changedFiles, checkIds: checks.map(item => item.id),
      ...(proof.checkpointRef ? { checkpointRef: proof.checkpointRef } : {}),
      ...(nativeHandoff || precheckStopRef || inheritedPathStopRef || historicalExpectationStopRef ? { verificationPending: true } : {}),
      sourceDigest: proof.toSourceDigest, acceptanceCredit: false };
    if (checkOnly) return { ...summary, verified: true, held: false };
    const record = await evidenceStore.put(proof, { projectId, runId, dispatchId, featureId: feature.id,
      epoch: dispatch.epoch, generation: dispatch.generation, sourceDigest: state.sourceDigest,
      artifactDigest: state.artifactDigest, policyDigest: state.policyDigest, pluginSetDigest: state.pluginSetDigest,
      mediaType: 'application/json', labels: [proof.kind] });
    const recovered = await kernel.recover(projectId, runId, { mode: 'ordinary-resume', verifiedRegistrationHoldRef: record.ref },
      { expectedRevision, commandId }, verifiedRegistrationHoldCapability);
    return { ...summary, verified: true, held: true, revision: recovered.state.revision, evidenceRef: record.ref };
  });
}
