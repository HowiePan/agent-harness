import { resolve } from 'node:path';
import { assert } from '../common/errors.mjs';
import { digestJson } from '../common/canonical.mjs';
import { captureWorkspace, diffWorkspaceSnapshots } from '../common/workspace-snapshot.mjs';
import { assertFeatureFileAccess } from '../common/project-file-policy.mjs';
import { listAllVisibleHostEffects, readVisibleHostEffect } from './visible-host-effect-journal.mjs';

const code = 'INTERRUPTED_SOURCE_RECOVERY_UNVERIFIED';
const safe = path => typeof path === 'string' && path.length > 0 && !/[\\:*]/.test(path)
  && !path.startsWith('/') && path.split('/').every(part => part && part !== '.' && part !== '..');
const within = (scope, path) => safe(scope) && (path === scope || path.startsWith(`${scope}/`));
const hash = value => /^[a-f0-9]{64}$/.test(value ?? '');
const activeDispatch = item => ['requested', 'assigned'].includes(item.status);

export const latestOrdinaryResumeEvent = state => {
  const events = Array.isArray(state?.events) ? state.events : [];
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type === 'decision.recorded'
      && event.epoch === state.epoch && event.generation === state.generation
      && typeof event.id === 'string' && event.id.startsWith('action-recovery/')) continue;
    return event?.type === 'run.recovered' && event.mode === 'ordinary-resume' ? event : null;
  }
  return null;
};

export const requestedUnleasedImplementation = state => {
  const active = state.dispatches.filter(activeDispatch);
  const dispatch = active[0];
  return state.metadata?.commandIntent?.action === 'implement' && state.status === 'running'
    && active.length === 1 && dispatch.status === 'requested'
    && dispatch.epoch === state.epoch && dispatch.generation === state.generation
    && dispatch.sourceDigest === state.sourceDigest && dispatch.sourceSnapshotRef
    && !state.leases.some(item => item.status === 'active' || item.dispatchId === dispatch.dispatchId)
    && !state.submissions.some(item => item.dispatchId === dispatch.dispatchId)
    && state.features.some(item => item.id === dispatch.featureId && item.state === 'dispatched'
      && item.metadata?.stage === 'implementation') ? dispatch : null;
};

export const settledActiveImplementation = state => {
  const active = state.dispatches.filter(activeDispatch);
  const activeLeases = state.leases.filter(item => item.status === 'active');
  const dispatch = active[0];
  const lease = activeLeases[0];
  return state.metadata?.commandIntent?.action === 'implement' && state.status === 'running'
    && active.length === 1 && activeLeases.length === 1
    && dispatch.status === 'assigned' && lease.dispatchId === dispatch.dispatchId
    && dispatch.epoch === state.epoch && dispatch.generation === state.generation
    && lease.epoch === state.epoch && lease.generation === state.generation
    && dispatch.sourceDigest === state.sourceDigest && dispatch.sourceSnapshotRef
    && !state.submissions.some(item => item.dispatchId === dispatch.dispatchId)
    && state.features.some(item => item.id === dispatch.featureId && item.state === 'running'
      && item.metadata?.stage === 'implementation') ? dispatch : null;
};

export const hasUnleasedNativeFence = (effect, { allowUnobservedAbsence = false } = {}) => {
  const agent = effect?.canonicalAgentName, outcome = effect?.outcome;
  if (effect?.state !== 'contained') return false;
  if (!agent) {
    return Boolean(allowUnobservedAbsence
      && effect.contract?.id === 'antigravity-subagent-native'
      && effect.nativeTaskName === null && effect.nativeResult === null
      && ['development-run-recovery-unleased', 'preflight-reconciliation'].includes(outcome?.reason)
      && outcome?.disposition === 'not-observed' && outcome?.observedAgentName === null
      && hash(outcome?.observationRequestDigest));
  }
  const observedWithoutSpawnReceipt = effect.nativeTaskName === null && effect.nativeResult === null
    && typeof effect.sessionId === 'string'
    && effect.taskName === `ah_${digestJson({ sessionId: effect.sessionId, ...effect.binding }).slice(0, 20)}`
    && agent.endsWith(`/${effect.taskName}`)
    && outcome?.observationSessionId === effect.sessionId && hash(outcome.observationRequestDigest)
    && (outcome.disposition !== 'absent-after-interrupt' || allowUnobservedAbsence);
  const observedAntigravitySpawn = effect.nativeTaskName === null
    && effect.contract?.id === 'antigravity-subagent-native'
    && effect.nativeResult?.conversationId === agent
    && hash(outcome?.observationRequestDigest);
  return Boolean((effect.nativeTaskName === agent || observedWithoutSpawnReceipt || observedAntigravitySpawn)
    && ['development-run-recovery-unleased', 'preflight-reconciliation', 'CODEX_ROLLOUT_RESPONSE_TIMEOUT'].includes(outcome?.reason)
    && (outcome.disposition === 'already-terminal' && outcome.observedAgentName === agent
      && hash(outcome.observationRequestDigest)
    || ['interrupted', 'absent-after-interrupt'].includes(outcome.disposition) && outcome.target === agent
      && [outcome.interruptRequestDigest, outcome.interruptResultDigest, outcome.verificationRequestDigest].every(hash)
      && (outcome.disposition !== 'absent-after-interrupt' || hash(outcome.observationRequestDigest))));
};

const assessDraftSource = ({ state, before, after, dispatch, feature, preparationPaths = [] }) => {
  assert(feature?.metadata?.stage === 'implementation' && feature.metadata.sourcePolicy !== 'read-only'
    && digestJson(feature.allowedPaths) === digestJson(dispatch.featureSnapshot.allowedPaths)
    && digestJson(feature.forbiddenPaths) === digestJson(dispatch.featureSnapshot.forbiddenPaths), code,
  'The abandoned Feature must retain its original source scope.');
  assert(before?.protocolVersion === '1.0' && before.root === resolve(state.metadata.workspace.root)
    && before.digest === digestJson(before.files) && before.digest === dispatch.sourceDigest
    && after?.root === before.root && after.digest === digestJson(after.files), code,
  'Source snapshots must bind the Dispatch baseline and the actual workspace.');
  const changedFiles = diffWorkspaceSnapshots(before, after);
  const policy = state.metadata?.projectFilePolicy ?? null;
  assert(changedFiles.length > 0 && changedFiles.every(path => {
    if (!safe(path) || (feature.metadata?.verificationOutputPaths ?? []).some(scope => within(scope, path))) return false;
    if (preparationPaths.includes(path)) return true;
    if (policy) {
      try { assertFeatureFileAccess({ feature, policy, path }); return true; }
      catch { return false; }
    }
    return feature.allowedPaths.some(scope => within(scope, path))
      && !(feature.forbiddenPaths ?? []).some(scope => within(scope, path));
  }), code, 'Every preserved draft change must be inside the original source scope.', { changedFiles });
  return changedFiles;
};

/** A contained, abandoned Dispatch may leave a draft, never a completion. */
export const assessInterruptedWorkspace = ({ state, before, after, effect, preparationPaths = [], unleased = false, settledActive = false }) => {
  if (unleased) {
    const dispatch = requestedUnleasedImplementation(state);
    assert(dispatch && !preparationPaths.length, code, 'An unleased draft requires one requested implementation Dispatch.');
    const feature = state.features.find(item => item.id === dispatch.featureId);
    const changedFiles = assessDraftSource({ state, before, after, dispatch, feature });
    assert(effect?.binding?.projectId === state.projectId && effect.binding.runId === state.runId
      && effect.binding.dispatchId === dispatch.dispatchId && effect.binding.packetDigest === dispatch.packetDigest, code,
    'Unleased draft recovery requires the exact original packet-bound Host Effect.');
    assert(hasUnleasedNativeFence(effect), 'DEVELOPMENT_RUN_HOST_EFFECT_PENDING',
      'The unleased draft requires a verified native fence.', { effectId: effect.effectId });
    return { dispatch, lease: null, feature, changedFiles };
  }
  if (settledActive) {
    const dispatch = settledActiveImplementation(state);
    assert(dispatch && !preparationPaths.length, code, 'A settled active draft requires one assigned implementation Dispatch.');
    const lease = state.leases.find(item => item.dispatchId === dispatch.dispatchId && item.status === 'active');
    const feature = state.features.find(item => item.id === dispatch.featureId);
    const spawn = lease?.runtimeReceipt?.hostSpawnReceipt;
    assert(lease && spawn?.effectId === effect?.effectId && spawn.agentId === lease.agentId
      && spawn.dispatchId === dispatch.dispatchId && spawn.packetDigest === dispatch.packetDigest
      && spawn.promptDigest === lease.runtimeReceipt?.prompt?.promptDigest, code,
    'The settled active Lease and Feature must retain their original Dispatch identity and paths.');
    const settled = effect.state === 'settled' && ['result-observed', 'result-rejected'].includes(effect.outcome?.disposition);
    const fencedActive = effect.state === 'contained' && effect.outcome?.reason === 'development-run-recovery' && (
      ['interrupted', 'absent-after-interrupt'].includes(effect.outcome?.disposition)
        && effect.outcome.target === lease.agentId
        && [effect.outcome.interruptRequestDigest, effect.outcome.interruptResultDigest, effect.outcome.verificationRequestDigest].every(hash)
        && (effect.outcome.disposition !== 'absent-after-interrupt' || hash(effect.outcome.observationRequestDigest))
      || effect.outcome?.disposition === 'already-terminal'
        && effect.outcome.observedAgentName === lease.agentId && hash(effect.outcome.observationRequestDigest));
    assert((settled || fencedActive)
      && effect.canonicalAgentName === lease.agentId && effect.nativeTaskName === spawn.nativeTaskName
      && effect.sessionId === spawn.sessionId && effect.requestDigest === spawn.requestDigest
      && effect.binding?.projectId === state.projectId && effect.binding.runId === state.runId
      && effect.binding.dispatchId === dispatch.dispatchId && effect.binding.packetDigest === dispatch.packetDigest
      && effect.binding.promptDigest === spawn.promptDigest, code,
    'Settled active source recovery requires a settled or natively fenced Host Effect bound to this Lease.', { reason: 'native-containment' });
    const changedFiles = assessDraftSource({ state, before, after, dispatch, feature });
    return { dispatch, lease, feature, changedFiles };
  }
  assert(Array.isArray(preparationPaths) && new Set(preparationPaths).size === preparationPaths.length
    && preparationPaths.every(path => safe(path) && (path === 'harness.json' || path.startsWith('docs/versions/')))
    && (!preparationPaths.length || state.metadata?.operatorStop?.requested === true), code,
  'Only exact planning preparations of a user-stopped Run may accompany a draft.');
  assert(state.metadata?.commandIntent?.action === 'implement'
    && !['closed', 'failed', 'incomplete', 'superseded'].includes(state.status)
    && !state.leases.some(item => item.status === 'active')
    && !state.dispatches.some(item => ['requested', 'assigned'].includes(item.status)), code,
  'Interrupted source recovery requires an idle implementation Run.');
  const recovered = latestOrdinaryResumeEvent(state);
  assert(recovered?.type === 'run.recovered' && recovered.mode === 'ordinary-resume'
    && recovered.epoch === state.epoch && recovered.generation === state.generation
    && recovered.previous?.epoch === state.epoch
    && recovered.previous.generation === state.generation - 1, code,
  'Only the immediately preceding ordinary resume can preserve abandoned source.');
  const dispatches = state.dispatches.filter(item => item.status === 'superseded'
    && item.epoch === state.epoch && item.generation === state.generation - 1
    && item.sourceDigest === state.sourceDigest && item.sourceSnapshotRef
    && !state.submissions.some(submission => submission.dispatchId === item.dispatchId));
  assert(dispatches.length === 1, code, 'Recovery requires one exact abandoned Dispatch.');
  const dispatch = dispatches[0];
  const leases = state.leases.filter(item => item.dispatchId === dispatch.dispatchId && item.status === 'superseded');
  const lease = leases[0];
  const feature = state.features.find(item => item.id === dispatch.featureId);
  const spawn = lease?.runtimeReceipt?.hostSpawnReceipt;
  assert(leases.length === 1 && lease.epoch === dispatch.epoch && lease.generation === dispatch.generation
    && lease.packetDigest === dispatch.packetDigest && feature?.state === 'pending'
    && spawn?.effectId === effect?.effectId && spawn.agentId === lease.agentId
    && spawn.dispatchId === dispatch.dispatchId && spawn.packetDigest === dispatch.packetDigest
    && spawn.promptDigest === lease.runtimeReceipt?.prompt?.promptDigest, code,
  'The abandoned Lease and Feature must retain their original Dispatch identity and paths.');
  const outcome = effect?.outcome;
  const settled = effect.state === 'settled' && ['result-observed', 'result-rejected'].includes(outcome?.disposition);
  const interrupted = ['interrupted', 'absent-after-interrupt'].includes(outcome?.disposition)
    && outcome.target === lease.agentId
    && [outcome.interruptRequestDigest, outcome.interruptResultDigest, outcome.verificationRequestDigest].every(hash)
    && (outcome.disposition !== 'absent-after-interrupt' || hash(outcome.observationRequestDigest));
  const terminal = outcome?.disposition === 'already-terminal'
    && outcome.observedAgentName === lease.agentId && hash(outcome.observationRequestDigest);
  const contained = effect.state === 'contained' && (outcome?.reason === 'preflight-reconciliation'
    || outcome?.reason === 'development-run-recovery' && state.metadata?.operatorStop?.requested === true) && (interrupted || terminal);
  assert((settled || contained)
    && effect.canonicalAgentName === lease.agentId && effect.nativeTaskName === spawn.nativeTaskName
    && effect.sessionId === spawn.sessionId && effect.requestDigest === spawn.requestDigest
    && effect.binding?.projectId === state.projectId && effect.binding.runId === state.runId
    && effect.binding.dispatchId === dispatch.dispatchId && effect.binding.packetDigest === dispatch.packetDigest
    && effect.binding.promptDigest === spawn.promptDigest, code,
  'Source recovery requires the exact native interruption and containment proof.', { reason: 'native-containment' });
  const changedFiles = assessDraftSource({ state, before, after, dispatch, feature, preparationPaths });
  return { dispatch, lease, feature, changedFiles };
};

const assertSnapshotEvidence = (record, state, dispatch) => {
  const meta = record.metadata;
  assert(meta.ref === dispatch.sourceSnapshotRef && meta.projectId === state.projectId && meta.runId === state.runId
    && meta.epoch === dispatch.epoch && meta.generation === dispatch.generation
    && meta.sourceDigest === dispatch.sourceDigest && meta.artifactDigest === state.artifactDigest
    && meta.policyDigest === state.policyDigest && meta.pluginSetDigest === state.pluginSetDigest
    && meta.featureId === null && meta.dispatchId === null && meta.labels.includes('workspace-snapshot'), code,
  'Draft baseline Evidence does not bind the abandoned Dispatch.');
};

/** Application maintenance transaction: source provenance only; no Submission is invented. */
export const recoverInterruptedWorkspace = async ({ state, project, authorityStore, evidenceStore,
  controlRoot, dataRoot, commandId, patchReceiptDigest = null, readHostEffect = null,
  amendmentPreparation = null, maintenanceFiles = [], unleased = false, settledActive = false }) => {
  let preparationPaths = [];
  if (amendmentPreparation) {
    const { readPlanAmendmentScope } = await import('./plan-amendment-artifacts.mjs');
    const request = project.policy?.planChangeRequests?.[amendmentPreparation];
    const scope = await readPlanAmendmentScope(request, state.metadata.workspace.root);
    preparationPaths = scope.baselineCompatibilityPaths ?? [];
    assert(hash(patchReceiptDigest) && state.metadata?.operatorStop?.requested === true, code,
      'Amendment draft preservation requires a bound maintenance patch and a user stop.');
  }
  const after = await captureWorkspace(state.metadata.workspace.root, { excluded: project.workspace.excluded ?? [] });
  if (after.digest === state.sourceDigest) return state;
  const requested = unleased ? requestedUnleasedImplementation(state) : null;
  const active = settledActive ? settledActiveImplementation(state) : null;
  const candidates = unleased ? [requested].filter(Boolean)
    : settledActive ? [active].filter(Boolean)
      : state.dispatches.filter(item => item.status === 'superseded'
        && item.sourceDigest === state.sourceDigest && item.generation === state.generation - 1
        && !state.submissions.some(submission => submission.dispatchId === item.dispatchId));
  assert(candidates.length === 1, code, 'Source drift has no unique interrupted Dispatch.');
  const dispatch = candidates[0];
  const lease = state.leases.find(item => item.dispatchId === dispatch.dispatchId);
  const spawn = lease?.runtimeReceipt?.hostSpawnReceipt;
  let effect;
  if (unleased) {
    assert(hash(patchReceiptDigest) && !amendmentPreparation && !maintenanceFiles.length, code,
      'Unleased draft preservation requires a verified maintenance patch and the original source scope.');
    const effects = await listAllVisibleHostEffects({ controlRoot, dataRoot, include: item => item.binding?.projectId === state.projectId
      && item.binding.runId === state.runId && item.binding.dispatchId === dispatch.dispatchId });
    assert(effects.length === 1, code, 'Source drift has no unique unleased Host binding.');
    [effect] = effects;
  } else {
    if (settledActive) assert(hash(patchReceiptDigest) && !amendmentPreparation && !maintenanceFiles.length, code,
      'Settled active draft preservation requires a verified maintenance patch and the original source scope.');
    assert(spawn?.effectId && spawn.contract, code, 'Source drift has no native Host binding.');
    effect = readHostEffect ? await readHostEffect(spawn.effectId, spawn.contract)
      : await readVisibleHostEffect({ controlRoot, dataRoot, effectId: spawn.effectId, required: true });
  }
  const record = await evidenceStore.read(dispatch.sourceSnapshotRef);
  assertSnapshotEvidence(record, state, dispatch);
  const before = JSON.parse(record.bytes.toString('utf8'));
  const { feature, changedFiles } = assessInterruptedWorkspace({ state, before, after, effect, preparationPaths, unleased, settledActive });
  assert(Array.isArray(maintenanceFiles) && new Set(maintenanceFiles.map(f => f.path)).size === maintenanceFiles.length
    && (!maintenanceFiles.length || hash(patchReceiptDigest) && state.metadata?.operatorStop?.requested === true)
    && maintenanceFiles.every(f => changedFiles.includes(f.path) && !preparationPaths.includes(f.path)
      && hash(f.beforeSha256) && hash(f.afterSha256)
      && before.files.find(x => x.path === f.path)?.sha256 === f.beforeSha256
      && after.files.find(x => x.path === f.path)?.sha256 === f.afterSha256), code,
  'Maintenance attribution requires distinct exact before/after bytes inside the original write scope.');
  const body = { kind: 'interrupted-workspace-draft', version: '1.0', projectId: state.projectId,
    runId: state.runId, epoch: state.epoch, generation: state.generation,
    priorAuthorityDigest: state.authorityDigest, priorRevision: state.revision,
    dispatchId: dispatch.dispatchId, leaseId: lease?.leaseId ?? null, featureId: feature.id,
    ...(unleased ? { hostEffectId: effect.effectId } : {}),
    ...(settledActive ? { settledActive: true } : {}),
    packetDigest: dispatch.packetDigest, hostEffectDigest: effect.effectDigest,
    sourceSnapshotRef: dispatch.sourceSnapshotRef, fromSourceDigest: before.digest, toSourceDigest: after.digest,
    changedFiles, changedFilesDigest: digestJson(changedFiles), snapshot: after,
    attribution: 'unsubmitted-interrupted-dispatch-draft', patchReceiptDigest,
    ...(amendmentPreparation ? { amendmentPreparation, preparationPaths } : {}),
    ...(maintenanceFiles.length ? { maintenanceFiles } : {}) };
  const evidence = await evidenceStore.put(body, { mediaType: 'application/json', projectId: state.projectId,
    runId: state.runId, epoch: state.epoch, generation: state.generation,
    featureId: feature.id, dispatchId: dispatch.dispatchId, sourceDigest: before.digest,
    artifactDigest: state.artifactDigest, policyDigest: state.policyDigest, pluginSetDigest: state.pluginSetDigest,
    labels: ['interrupted-workspace-draft'] });
  const current = await captureWorkspace(state.metadata.workspace.root, { excluded: project.workspace.excluded ?? [] });
  assert(current.digest === after.digest, code, 'Workspace changed during draft preservation.');
  const claim = { evidenceRef: evidence.ref, dispatchId: dispatch.dispatchId,
    fromSourceDigest: before.digest, toSourceDigest: after.digest, changedFilesDigest: body.changedFilesDigest };
  return (await authorityStore.transact(state.projectId, state.runId,
    { expectedRevision: state.revision, commandId, payload: { ...claim, patchReceiptDigest } }, currentState => {
      assert(currentState.authorityDigest === state.authorityDigest, code, 'Run changed before draft preservation.');
      currentState.sourceDigest = after.digest;
      currentState.metadata.interruptedWorkspaceDraft = claim;
      currentState.evidenceRefs = [...new Set([...currentState.evidenceRefs, evidence.ref])];
      currentState.events.push({ sequence: currentState.events.length + 1,
        type: 'workspace.interrupted-draft-preserved', at: new Date().toISOString(),
        epoch: state.epoch, generation: state.generation, priorAuthorityDigest: state.authorityDigest,
        priorRevision: state.revision, ...claim, patchReceiptDigest });
      return claim;
    })).state;
};

/** Re-check persisted provenance before using it as an approval-source bridge. */
export const readInterruptedWorkspaceDraft = async ({ state, evidenceStore, controlRoot, dataRoot, readHostEffect = null }) => {
  const claim = state.metadata?.interruptedWorkspaceDraft;
  if (!claim) return null;
  const evidence = await evidenceStore.read(claim.evidenceRef);
  const body = JSON.parse(evidence.bytes.toString('utf8'));
  const event = state.events.find(item => item.type === 'workspace.interrupted-draft-preserved'
    && item.evidenceRef === claim.evidenceRef);
  assert(event && body.kind === 'interrupted-workspace-draft' && body.version === '1.0'
    && body.projectId === state.projectId && body.runId === state.runId
    && body.epoch === event.epoch && body.generation === event.generation
    && body.priorAuthorityDigest === event.priorAuthorityDigest && body.priorRevision === event.priorRevision
    && body.patchReceiptDigest === event.patchReceiptDigest
    && evidence.metadata.projectId === state.projectId && evidence.metadata.runId === state.runId
    && evidence.metadata.sourceDigest === body.fromSourceDigest
    && evidence.metadata.epoch === body.epoch && evidence.metadata.generation === body.generation
    && evidence.metadata.featureId === body.featureId && evidence.metadata.dispatchId === body.dispatchId
    && evidence.metadata.labels.includes('interrupted-workspace-draft')
    && ['dispatchId', 'fromSourceDigest', 'toSourceDigest', 'changedFilesDigest'].every(key =>
      claim[key] === body[key] && event[key] === body[key])
    && body.snapshot.digest === body.toSourceDigest && digestJson(body.snapshot.files) === body.toSourceDigest, code,
  'Draft provenance does not match its Authority event and Evidence.');
  const dispatch = state.dispatches.find(item => item.dispatchId === body.dispatchId);
  const lease = state.leases.find(item => item.leaseId === body.leaseId);
  const unleased = body.leaseId === null;
  const settledActive = body.settledActive === true;
  assert(dispatch && (unleased ? typeof body.hostEffectId === 'string' && !state.leases.some(item => item.dispatchId === dispatch.dispatchId)
    && ['requested', 'superseded'].includes(dispatch.status)
    : settledActive ? lease?.dispatchId === dispatch.dispatchId && ['active', 'superseded'].includes(lease.status)
      && ['assigned', 'superseded'].includes(dispatch.status)
    : lease?.dispatchId === dispatch.dispatchId && lease.status === 'superseded')
    && dispatch.packetDigest === body.packetDigest && dispatch.sourceSnapshotRef === body.sourceSnapshotRef, code,
  'Draft provenance lost its original Dispatch.');
  const spawn = lease?.runtimeReceipt?.hostSpawnReceipt;
  const effectId = unleased ? body.hostEffectId : spawn.effectId;
  const contract = unleased ? state.leases.find(item => item.runtimeReceipt?.hostSpawnReceipt)?.runtimeReceipt.hostSpawnReceipt.contract : spawn.contract;
  const effect = readHostEffect ? await readHostEffect(effectId, contract)
    : await readVisibleHostEffect({ controlRoot, dataRoot, effectId, required: true });
  assert(effect.effectDigest === body.hostEffectDigest, code, 'Draft containment proof changed.');
  const baselineRecord = await evidenceStore.read(body.sourceSnapshotRef);
  assertSnapshotEvidence(baselineRecord, state, dispatch);
  // Reconstruct only the pre-preservation view; the immutable event binds that view.
  const prior = { ...state, status: (unleased || settledActive) ? 'running' : 'ready', generation: body.generation, sourceDigest: body.fromSourceDigest,
    features: state.features.map(item => item.id === body.featureId ? { ...item, state: settledActive ? 'running' : unleased ? 'dispatched' : 'pending' } : item),
    leases: settledActive ? state.leases.map(item => item.leaseId === body.leaseId ? { ...item, status: 'active' } : item)
      : state.leases.filter(item => unleased || item.generation < body.generation),
    dispatches: settledActive ? state.dispatches.map(item => item.dispatchId === body.dispatchId ? { ...item, status: 'assigned' } : item)
      : unleased ? state.dispatches.map(item => item.dispatchId === body.dispatchId ? { ...item, status: 'requested' } : item)
        : state.dispatches.filter(item => item.generation < body.generation),
    submissions: state.submissions.filter(item => unleased || settledActive || item.generation < body.generation),
    events: state.events.filter(item => item.sequence < event.sequence) };
  const assessed = assessInterruptedWorkspace({ state: prior,
    before: JSON.parse(baselineRecord.bytes.toString('utf8')), after: body.snapshot, effect,
    preparationPaths: body.preparationPaths ?? [], unleased, settledActive });
  const original = JSON.parse(baselineRecord.bytes.toString('utf8'));
  assert((body.maintenanceFiles ?? []).every(f => body.changedFiles.includes(f.path)
    && !(body.preparationPaths ?? []).includes(f.path)
    && original.files.find(x => x.path === f.path)?.sha256 === f.beforeSha256
    && body.snapshot.files.find(x => x.path === f.path)?.sha256 === f.afterSha256), code,
  'Maintenance attribution changed after sealing.');
  assert(digestJson(assessed.changedFiles) === body.changedFilesDigest
    && digestJson(body.changedFiles) === body.changedFilesDigest, code, 'Draft source delta changed.');
  return { ...claim, changedFiles: body.changedFiles, featureId: body.featureId, patchReceiptDigest: body.patchReceiptDigest };
};
