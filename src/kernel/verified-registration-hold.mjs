import { digestJson } from '../common/canonical.mjs';
import { assert } from '../common/errors.mjs';
import { assertFeatureFileAccess, projectPathAdjustments, withinOriginalFeatureScope } from '../common/project-file-policy.mjs';
import { diffWorkspaceSnapshots } from '../common/workspace-snapshot.mjs';

export const verifiedRegistrationHoldCapability = Symbol('verified-registration-hold');
const label = 'verified-registration-hold';
const code = 'VERIFIED_REGISTRATION_HOLD_INVALID';

const readRegistrationStop = async (store, state, dispatch, lease, failureCode, reasons) => {
  const decision = state.decisions.findLast(item => {
    const recovery = item.recovery;
    return item.kind === 'execution-action-recovery' && recovery?.version === 'action-recovery/1'
      && recovery.operation === 'lifecycle-boundary' && recovery.code === failureCode
      && recovery.action === 'stop' && reasons.includes(recovery.reason) && recovery.facts?.committed === false
      && recovery.originRunId === state.runId && recovery.originProjectId === state.projectId
      && recovery.sourceDigest === dispatch.sourceDigest
      && digestJson(recovery.effects) === digestJson({ dispatches: [dispatch.dispatchId], leases: [lease.leaseId] });
  });
  if (!decision) return null;
  const evidence = await store.read(decision.evidenceRef);
  assert(evidence.metadata.projectId === state.projectId && evidence.metadata.runId === state.runId
    && evidence.metadata.sourceDigest === dispatch.sourceDigest && evidence.metadata.labels.includes('action-recovery')
    && digestJson(JSON.parse(evidence.bytes)) === digestJson(decision.recovery),
  code, 'The registration stop requires its original Authority-bound recovery evidence.');
  return decision.evidenceRef;
};

export const readDependencyRepairRegistrationStop = (store, state, dispatch, lease) =>
  readRegistrationStop(store, state, dispatch, lease, 'DEPENDENCY_REPAIR_COMPLETION_INVALID', ['unresolved-effect', 'trusted-state-unresolved']);

export const readInheritedRepairPathStop = (store, state, dispatch, lease) =>
  readRegistrationStop(store, state, dispatch, lease, 'FEATURE_PATH_NOT_ALLOWED', ['authorization']);

export const readHistoricalExpectationRegistrationStop = (store, state, dispatch, lease) =>
  readRegistrationStop(store, state, dispatch, lease, 'HISTORICAL_EXPECTATION_CHANGE_INVALID', ['trusted-state-unresolved']);

const matchesBatchVerificationRequest = (feature, result) => {
  const checks = feature?.metadata.deliveryBatch?.checks;
  return Boolean(result?.status === 'verification-ready' && checks?.length && Array.isArray(result.verificationRequest?.checkIds)
    && result.verificationRequest.batchDigest === feature.metadata.deliveryPlanBinding?.batchDigest
    && digestJson(result.verificationRequest.checkIds) === digestJson(checks.map(item => item.id)));
};

export function matchesDependencyRepairObservation(state, feature, result) {
  if (!Array.isArray(result?.changedFiles)) return false;
  if (result.status === 'verification-ready') {
    return result.changedFiles.length === 0 && matchesBatchVerificationRequest(feature, result);
  }
  const proposal = feature?.metadata.approvedProposal;
  const output = result.outputs?.implement;
  const value = output?.value;
  if (result.status !== 'completed' || feature?.metadata.deliveryBatch || !proposal?.verification?.length
    || !state.metadata.dependencyRepairs?.some(repair => repair.status === 'pending' && repair.inheritedOwner
      && repair.ownerFeatureId === feature.id)
    || output?.schemaId !== 'delivery-implementation-v1' || value?.proposalId !== proposal.id
    || !Array.isArray(value.changedFiles) || digestJson([...value.changedFiles].sort()) !== digestJson([...result.changedFiles].sort())
    || !Array.isArray(value.completedContracts) || !Array.isArray(proposal.contracts)
    || value.completedContracts.length !== proposal.contracts.length
    || !proposal.contracts.every(contract => value.completedContracts.some(item => digestJson(item) === digestJson(contract)))) return false;
  const received = value.verificationResults;
  return Array.isArray(received) && received.length === proposal.verification.length && proposal.verification.every(item => {
    const matches = received.filter(entry => entry?.item !== undefined && digestJson(entry.item) === digestJson(item));
    return matches.length === 1 && matches[0].status === 'completed' && Array.isArray(matches[0].evidenceRefs)
      && matches[0].evidenceRefs.length > 0;
  });
}

export const validateHistoricalExpectationObservationSource = async ({ store, state, dispatch, result, before, after, workspaceRoot }) => {
  const feature = state.features.find(item => item.id === dispatch.featureId);
  const decision = state.decisions.findLast(item => item.kind === 'historical-expectation-approved' && item.featureId === feature?.id);
  const changedFiles = diffWorkspaceSnapshots(before, after);
  assert(decision?.actor === 'harness' && decision.decision === 'verified'
    && feature?.metadata.deliveryBatch?.phase === 'development' && matchesBatchVerificationRequest(feature, result)
    && Array.isArray(result.changedFiles) && before.root === after.root && before.root === state.metadata.workspace.root
    && before.digest === dispatch.sourceDigest && digestJson(before.files) === before.digest
    && changedFiles.length > 0 && digestJson(changedFiles) === digestJson([...result.changedFiles].sort())
    && changedFiles.every(path => path !== decision.inventoryPath && path !== decision.targetPath
      && feature.allowedPaths.includes(path) && feature.metadata.deliveryBatch.writePaths.includes(path)),
  code, 'A historical source draft requires its verified decision, exact original paths and all approved check requests.');
  const proof = await store.read(decision.evidenceRef);
  const original = JSON.parse(proof.bytes);
  assert(proof.metadata.runId === state.runId && proof.metadata.projectId === state.projectId
    && proof.metadata.featureId === feature.id && proof.metadata.sourceDigest === dispatch.sourceDigest
    && original.approvalDigest === decision.approvalDigest && original.protection,
  code, 'A historical source draft must retain the original verified interpretation.');
  for (const path of changedFiles) assertFeatureFileAccess({ feature, policy: state.metadata.projectFilePolicy, path, workspaceRoot });
  return changedFiles;
};

export function validateDependencyRepairObservationSource(state, dispatch, result, before, after, workspaceRoot = null) {
  const feature = state.features.find(item => item.id === dispatch.featureId);
  const policy = state.metadata.projectFilePolicy;
  const changedFiles = diffWorkspaceSnapshots(before, after);
  assert(matchesDependencyRepairObservation(state, feature, result)
    && before.root === after.root && before.root === state.metadata.workspace.root
    && before.digest === dispatch.sourceDigest && digestJson(before.files) === before.digest
    && digestJson(changedFiles) === digestJson([...result.changedFiles].sort()),
  code, 'The observed repair must bind the original source and the precise current source delta.');
  for (const path of changedFiles) assertFeatureFileAccess({ feature, policy, path, workspaceRoot });
  if (changedFiles.length) projectPathAdjustments({ feature, policy, changedFiles, result });
  return changedFiles;
}

export function validateInheritedRepairDraft(state, dispatch, result, before, after, workspaceRoot = null) {
  const feature = state.features.find(item => item.id === dispatch.featureId);
  const policy = state.metadata.projectFilePolicy;
  const changedFiles = diffWorkspaceSnapshots(before, after);
  assert(policy?.mode === 'project-owned' && feature?.metadata?.inheritedDependencyRepair
    && !feature.metadata.deliveryBatch && result?.status === 'blocked'
    && state.metadata.dependencyRepairs?.some(repair => repair.status === 'pending' && repair.inheritedOwner
      && repair.ownerFeatureId === feature.id)
    && before.digest === dispatch.sourceDigest && digestJson(before.files) === before.digest
    && changedFiles.some(path => !withinOriginalFeatureScope(feature, path))
    && digestJson([...result.changedFiles].sort()) === digestJson(changedFiles),
  code, 'The stopped inherited repair must explain the exact tracked source delta.');
  for (const path of changedFiles) assertFeatureFileAccess({ feature, policy, path, workspaceRoot });
  projectPathAdjustments({ feature, policy, changedFiles, result });
  return changedFiles;
}

export const verifyHeldNativeHandoff = (proof, binding) => {
  const { receipt, result, timeoutEvidenceRef } = proof.nativeHandoff ?? {};
  const { receiptDigest, ...receiptBody } = receipt ?? {};
  assert(receipt?.kind === 'codex-rollout-host-receipt' && receipt.tool === 'collaboration.list_agents'
    && receiptDigest === digestJson(receiptBody) && receipt.sessionId === binding.sessionId
    && receipt.requestDigest === binding.observationRequestDigest && timeoutEvidenceRef === binding.timeoutEvidenceRef
    && result?.status === 'verification-ready' && Array.isArray(result.changedFiles)
    && proof.nativeResultDigest === digestJson(result)
    && digestJson([...result.changedFiles].sort()) === digestJson(proof.changedFiles)
    && !proof.checkpointRef && proof.checkRefs?.length === 0,
  code, 'Native handoff evidence must bind the terminal observation without claiming verification.');
};

export const loadVerifiedRegistrationHold = async (store, state, evidenceRef) => {
  const { metadata, bytes } = await store.read(evidenceRef);
  const proof = JSON.parse(bytes);
  const dispatch = state.dispatches.find(item => item.dispatchId === proof.dispatchId);
  const lease = state.leases.find(item => item.leaseId === proof.leaseId);
  assert(proof.kind === label && proof.version === '1.0' && proof.acceptanceCredit === false
    && proof.projectId === state.projectId && metadata.projectId === state.projectId
    && proof.runId === state.runId && metadata.runId === state.runId && metadata.labels.includes(label)
    && dispatch?.featureId === metadata.featureId && dispatch.dispatchId === metadata.dispatchId
    && dispatch.packetDigest === proof.packetDigest && dispatch.sourceDigest === proof.fromSourceDigest
    && dispatch.sourceSnapshotRef === proof.sourceSnapshotRef && dispatch.epoch === metadata.epoch
    && dispatch.generation === metadata.generation && metadata.sourceDigest === proof.fromSourceDigest
    && lease?.dispatchId === dispatch.dispatchId && lease.runtimeReceipt?.hostSpawnReceipt?.effectId === proof.hostEffectId
    && !state.submissions.some(item => item.dispatchId === dispatch.dispatchId)
    && proof.snapshot?.root === state.metadata.workspace.root && proof.snapshot.digest === proof.toSourceDigest
    && digestJson(proof.snapshot.files) === proof.toSourceDigest,
  code, 'Hold evidence must bind the exact abandoned registration and its verified source.');
  if (proof.inheritedPathStopRef) {
    const stopped = await readInheritedRepairPathStop(store, state, dispatch, lease);
    assert(stopped === proof.inheritedPathStopRef && proof.checkpointRef && !proof.nativeHandoff
      && !proof.precheckStopRef && proof.checkRefs?.length === 0,
    code, 'The inherited repair hold requires the exact recorded path stop and zero check credit.');
    const checkpoint = await store.read(proof.checkpointRef);
    const { version, stage, binding, value } = JSON.parse(checkpoint.bytes);
    const receipt = value?.runtimeEvidence?.hostResultReceipt;
    assert(checkpoint.metadata.runId === state.runId && checkpoint.metadata.projectId === state.projectId
      && checkpoint.metadata.featureId === dispatch.featureId && checkpoint.metadata.dispatchId === dispatch.dispatchId
      && checkpoint.metadata.sourceDigest === dispatch.sourceDigest
      && version === 'result-registration-stage/1' && stage === 'observed' && binding.projectId === state.projectId
      && binding.runId === state.runId && binding.dispatchId === dispatch.dispatchId && binding.packetDigest === dispatch.packetDigest
      && binding.commandId === proof.registrationCommandId && binding.nativeResultDigest === proof.nativeResultDigest
      && digestJson(value.result) === proof.nativeResultDigest && receipt?.effectId === proof.hostEffectId
      && receipt.resultDigest === proof.nativeResultDigest && receipt.dispatchId === dispatch.dispatchId
      && receipt.agentId === lease.agentId && /^[a-f0-9]{64}$/u.test(proof.nativeObservationRequestDigest)
      && receipt.observationRequestDigest === proof.nativeObservationRequestDigest,
    code, 'The observed result and native receipt must match the original dispatch.');
    const source = await store.read(dispatch.sourceSnapshotRef);
    const changedFiles = validateInheritedRepairDraft(state, dispatch, value.result, JSON.parse(source.bytes), proof.snapshot);
    assert(digestJson(changedFiles) === digestJson(proof.changedFiles), code, 'Preserved draft paths differ from the actual source delta.');
  } else if (proof.precheckStopRef || proof.historicalExpectationStopRef) {
    const historical = Boolean(proof.historicalExpectationStopRef);
    const stopped = historical ? await readHistoricalExpectationRegistrationStop(store, state, dispatch, lease)
      : await readDependencyRepairRegistrationStop(store, state, dispatch, lease);
    assert(stopped === (proof.historicalExpectationStopRef ?? proof.precheckStopRef)
      && !(proof.historicalExpectationStopRef && proof.precheckStopRef)
      && proof.checkpointRef && !proof.nativeHandoff && proof.checkRefs?.length === 0,
    code, 'An observed registration hold requires a recorded stop and zero acceptance credit.');
    const checkpoint = await store.read(proof.checkpointRef);
    const { version, stage, binding, value } = JSON.parse(checkpoint.bytes);
    const result = value?.result;
    const receipt = value?.runtimeEvidence?.hostResultReceipt;
    assert(checkpoint.metadata.runId === state.runId && checkpoint.metadata.projectId === state.projectId
      && checkpoint.metadata.dispatchId === dispatch.dispatchId && checkpoint.metadata.sourceDigest === dispatch.sourceDigest
      && version === 'result-registration-stage/1' && stage === 'observed' && binding.projectId === state.projectId
      && binding.runId === state.runId && binding.dispatchId === dispatch.dispatchId && binding.packetDigest === dispatch.packetDigest
      && binding.commandId === proof.registrationCommandId && binding.nativeResultDigest === proof.nativeResultDigest
      && digestJson(result) === proof.nativeResultDigest
      && receipt?.effectId === proof.hostEffectId && receipt.resultDigest === proof.nativeResultDigest
      && receipt.dispatchId === dispatch.dispatchId && receipt.agentId === lease.agentId
      && /^[a-f0-9]{64}$/u.test(proof.nativeObservationRequestDigest)
      && receipt.observationRequestDigest === proof.nativeObservationRequestDigest,
    code, 'The observed result and native receipt must match this Dispatch and every original approved check.');
    const source = await store.read(dispatch.sourceSnapshotRef);
    assert(source.metadata.projectId === state.projectId && source.metadata.runId === state.runId
      && source.metadata.sourceDigest === dispatch.sourceDigest, code, 'The observed repair needs its original source inventory.');
    const before = JSON.parse(source.bytes);
    const changedFiles = historical
      ? await validateHistoricalExpectationObservationSource({ store, state, dispatch, result, before, after: proof.snapshot })
      : validateDependencyRepairObservationSource(state, dispatch, result, before, proof.snapshot);
    assert(digestJson(changedFiles) === digestJson(proof.changedFiles), code, 'Held registration changed paths differ from the observed source delta.');
  } else if (proof.nativeHandoff) {
    const stopped = state.decisions.find(item => item.evidenceRef === proof.nativeHandoff.timeoutEvidenceRef
      && item.kind === 'execution-action-recovery' && item.recovery.code === 'CODEX_ROLLOUT_EXCHANGE_CLOSED'
      && item.recovery.operation === 'host.wait' && item.recovery.action === 'stop'
      && digestJson(item.recovery.effects) === digestJson({ dispatches: [dispatch.dispatchId], leases: [lease.leaseId] }));
    assert(stopped, code, 'Native handoff preservation requires the exact persisted Host wait interruption.');
    await store.read(stopped.evidenceRef);
    verifyHeldNativeHandoff(proof, { sessionId: lease.runtimeReceipt.hostSpawnReceipt.sessionId,
      observationRequestDigest: proof.nativeObservationRequestDigest, timeoutEvidenceRef: stopped.evidenceRef });
  } else {
    assert(proof.checkpointRef && proof.checkRefs?.length, code, 'Hold requires the original verification checkpoint.');
    const checkpoint = await store.read(proof.checkpointRef);
    const value = JSON.parse(checkpoint.bytes);
    assert(value.version === 'result-registration-stage/1' && value.stage === 'verified'
      && value.binding.projectId === state.projectId && value.binding.runId === state.runId
      && value.binding.dispatchId === dispatch.dispatchId && value.binding.packetDigest === dispatch.packetDigest
      && value.binding.commandId === proof.registrationCommandId && value.binding.nativeResultDigest === proof.nativeResultDigest
      && value.value.resultingSourceDigest === proof.toSourceDigest
      && digestJson(value.value.deliveryVerification.receipts.map(item => item.evidenceRef)) === digestJson(proof.checkRefs),
    code, 'The original registration checkpoint must identify the held checks and source.');
  }
  return { proof, claim: { evidenceRef, dispatchId: dispatch.dispatchId, featureId: dispatch.featureId,
    fromSourceDigest: proof.fromSourceDigest, toSourceDigest: proof.toSourceDigest, acceptanceCredit: false } };
};

export const readVerifiedRegistrationHold = async (state, store) => {
  const claim = state.metadata.verifiedRegistrationHold;
  if (!claim) return null;
  const loaded = await loadVerifiedRegistrationHold(store, state, claim.evidenceRef);
  const event = state.events.find(item => item.type === 'workspace.verified-registration-held' && item.evidenceRef === claim.evidenceRef);
  assert(event && digestJson(claim) === digestJson(loaded.claim)
    && Object.entries(claim).every(([key, value]) => event[key] === value)
    && state.recoveryArchives.some(item => item.authorityDigest === loaded.proof.priorAuthorityDigest
      && item.epoch === event.epoch && item.generation + 1 === event.generation && item.mode === 'ordinary-resume')
    && state.dispatches.some(item => item.dispatchId === claim.dispatchId && item.status === 'superseded')
    && state.leases.some(item => item.leaseId === loaded.proof.leaseId && item.status === 'superseded'),
  code, 'A held checkpoint requires its authoritative ordinary recovery and retired transport.');
  return { ...loaded, ...claim };
};
