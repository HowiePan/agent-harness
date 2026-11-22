import { digestJson } from '../common/canonical.mjs';
import { assert } from '../common/errors.mjs';

export const verifiedRegistrationHoldCapability = Symbol('verified-registration-hold');
const label = 'verified-registration-hold';
const code = 'VERIFIED_REGISTRATION_HOLD_INVALID';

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
  if (proof.nativeHandoff) {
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
