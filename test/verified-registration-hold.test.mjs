import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { captureWorkspace } from '../src/common/workspace-snapshot.mjs';
import { digestJson } from '../src/common/canonical.mjs';
import { completionCarryoverDigest } from '../src/kernel/completion-carryover.mjs';
import { dependencyRepairSourceBridges, findRetainedInheritedRepairDraft } from '../src/kernel/dependency-repair.mjs';
import { readVerifiedRegistrationHold, validateInheritedRepairDraft, verifiedRegistrationHoldCapability } from '../src/kernel/verified-registration-hold.mjs';
import { command, dispatchAndBind, feature, makeFixture, startRun } from './test-support.mjs';

test('a path-stopped inherited repair can preserve only the exact owned draft', () => {
  const owner = feature('original-owner', { inheritedDependencyRepair: true },
    { allowedPaths: ['src/engine/original.mjs'], forbiddenPaths: [] });
  const state = { features: [owner], metadata: {
    projectFilePolicy: { version: 'project-files/1', mode: 'project-owned', roots: ['src'], protectedPaths: ['src/engine/protected.mjs'] },
    dependencyRepairs: [{ status: 'pending', inheritedOwner: {}, ownerFeatureId: owner.id }],
  } };
  const before = { files: [], digest: digestJson([]) };
  const dispatch = { featureId: owner.id, sourceDigest: before.digest };
  const sibling = 'src/engine/sibling.mjs';
  const after = { files: [{ path: sibling, size: 1, sha256: 'a'.repeat(64) }] };
  const draft = { status: 'blocked', summary: 'Preserve the container change for fresh verification.', changedFiles: [sibling] };
  assert.deepEqual(validateInheritedRepairDraft(state, dispatch, draft, before, after), [sibling]);
  assert.throws(() => validateInheritedRepairDraft(state, dispatch, { ...draft, changedFiles: [] }, before, after),
    { code: 'VERIFIED_REGISTRATION_HOLD_INVALID' });
  const protectedPath = 'src/engine/protected.mjs';
  assert.throws(() => validateInheritedRepairDraft(state, dispatch, { ...draft, changedFiles: [protectedPath] }, before,
    { files: [{ ...after.files[0], path: protectedPath }] }), { code: 'PROJECT_FILE_PROTECTED' });
});

test('scoped maintenance retires only the verified transport and preserves the source without a Submission', async t => {
  const f = await makeFixture();
  t.after(f.cleanup);
  await writeFile(resolve(f.workspace, 'source.txt'), 'before');
  await startRun(f);
  const { dispatch } = await dispatchAndBind(f, 'run');
  const { authorityStore, evidenceStore, kernel } = f.harness;
  const original = await authorityStore.read(f.projectId, 'run');
  const { state } = await authorityStore.transact(f.projectId, 'run', { ...command(original), payload: {} }, run => {
    run.leases[0].runtimeReceipt.hostSpawnReceipt = { effectId: 'settled-effect' };
  });
  await writeFile(resolve(f.workspace, 'source.txt'), 'after');
  const snapshot = await captureWorkspace(f.workspace);
  const metadata = { projectId: f.projectId, runId: state.runId, featureId: dispatch.featureId,
    dispatchId: dispatch.dispatchId, epoch: state.epoch, generation: state.generation, sourceDigest: state.sourceDigest };
  const binding = { ...metadata, packetDigest: dispatch.packetDigest, commandId: 'original-submit', nativeResultDigest: 'native' };
  const checkpoint = await evidenceStore.put({ version: 'result-registration-stage/1', stage: 'verified', binding,
    value: { resultingSourceDigest: snapshot.digest, deliveryVerification: { receipts: [{ evidenceRef: 'check' }] } } }, metadata);
  const hold = await evidenceStore.put({ kind: 'verified-registration-hold', version: '1.0', acceptanceCredit: false,
    projectId: f.projectId, runId: state.runId, dispatchId: dispatch.dispatchId, leaseId: state.leases[0].leaseId,
    priorAuthorityDigest: state.authorityDigest, priorRevision: state.revision, packetDigest: dispatch.packetDigest,
    sourceSnapshotRef: dispatch.sourceSnapshotRef, fromSourceDigest: state.sourceDigest, toSourceDigest: snapshot.digest, snapshot,
    hostEffectId: 'settled-effect', checkpointRef: checkpoint.ref, checkRefs: ['check'],
    registrationCommandId: binding.commandId, nativeResultDigest: binding.nativeResultDigest },
  { ...metadata, labels: ['verified-registration-hold'] });
  const input = { mode: 'ordinary-resume', verifiedRegistrationHoldRef: hold.ref };
  const operation = command(state);
  await assert.rejects(kernel.recover(f.projectId, state.runId, input, operation), { code: 'VERIFIED_REGISTRATION_HOLD_REQUIRED' });
  const first = await kernel.recover(f.projectId, state.runId, input, operation, verifiedRegistrationHoldCapability);
  const replay = await kernel.recover(f.projectId, state.runId, input, operation, verifiedRegistrationHoldCapability);
  assert.equal(replay.reused, true);
  assert.equal(first.state.sourceDigest, snapshot.digest);
  assert.equal(first.state.generation, state.generation + 1);
  assert.equal(first.state.leases[0].status, 'superseded');
  assert.equal(first.state.dispatches[0].status, 'superseded');
  assert.equal(first.state.features.find(item => item.id === dispatch.featureId).state, 'pending');
  assert.deepEqual(first.state.submissions, state.submissions);
  assert.deepEqual(first.state.gates, state.gates);
  assert.deepEqual(first.state.attempts, state.attempts);
  assert.equal((await readVerifiedRegistrationHold(first.state, evidenceStore)).proof.checkpointRef, checkpoint.ref);
  const invalid = structuredClone(first.state);
  invalid.recoveryArchives = [];
  await assert.rejects(readVerifiedRegistrationHold(invalid, evidenceStore), { code: 'VERIFIED_REGISTRATION_HOLD_INVALID' });
});

test('Host wait interruption preserves only a terminal draft and does not grant check credit', async t => {
  const f = await makeFixture();
  t.after(f.cleanup);
  await writeFile(resolve(f.workspace, 'source.txt'), 'before');
  await startRun(f);
  const { dispatch } = await dispatchAndBind(f, 'run');
  const { authorityStore, evidenceStore, kernel } = f.harness;
  const original = await authorityStore.read(f.projectId, 'run');
  const lease = original.leases[0];
  const metadata = { projectId: f.projectId, runId: original.runId, featureId: dispatch.featureId,
    dispatchId: dispatch.dispatchId, epoch: original.epoch, generation: original.generation, sourceDigest: original.sourceDigest };
  const recovery = { operation: 'host.wait', action: 'stop', code: 'CODEX_ROLLOUT_EXCHANGE_CLOSED',
    effects: { dispatches: [dispatch.dispatchId], leases: [lease.leaseId] } };
  const stopped = await evidenceStore.put(recovery, metadata);
  const { state } = await authorityStore.transact(f.projectId, 'run', { ...command(original), payload: {} }, run => {
    run.leases[0].runtimeReceipt.hostSpawnReceipt = { effectId: 'settled-effect', sessionId: 'original-session' };
    run.decisions.push({ kind: 'execution-action-recovery', evidenceRef: stopped.ref, recovery });
  });
  await writeFile(resolve(f.workspace, 'source.txt'), 'after');
  const snapshot = await captureWorkspace(f.workspace);
  const result = { status: 'verification-ready', changedFiles: ['source.txt'] };
  const receipt = { kind: 'codex-rollout-host-receipt', tool: 'collaboration.list_agents',
    sessionId: 'original-session', requestDigest: 'f'.repeat(64) };
  const seal = async observation => evidenceStore.put({ kind: 'verified-registration-hold', version: '1.0', acceptanceCredit: false,
    projectId: f.projectId, runId: state.runId, dispatchId: dispatch.dispatchId, leaseId: lease.leaseId,
    priorAuthorityDigest: state.authorityDigest, priorRevision: state.revision, packetDigest: dispatch.packetDigest,
    sourceSnapshotRef: dispatch.sourceSnapshotRef, fromSourceDigest: state.sourceDigest, toSourceDigest: snapshot.digest,
    snapshot, hostEffectId: 'settled-effect', nativeResultDigest: digestJson(result), changedFiles: ['source.txt'], checkRefs: [],
    nativeObservationRequestDigest: receipt.requestDigest,
    nativeHandoff: { result, receipt: { ...observation, receiptDigest: digestJson(observation) }, timeoutEvidenceRef: stopped.ref },
  }, { ...metadata, labels: ['verified-registration-hold'] });
  const forged = await seal({ ...receipt, sessionId: 'other-session' });
  const recover = ref => kernel.recover(f.projectId, state.runId, { mode: 'ordinary-resume', verifiedRegistrationHoldRef: ref },
    command(state), verifiedRegistrationHoldCapability);
  await assert.rejects(recover(forged.ref), { code: 'VERIFIED_REGISTRATION_HOLD_INVALID' });
  const record = await seal(receipt);
  const { state: held } = await recover(record.ref);
  assert.equal(held.sourceDigest, snapshot.digest);
  assert.equal(held.leases[0].status, 'superseded');
  assert.deepEqual(held.submissions, state.submissions);
  assert.deepEqual(held.gates, state.gates);
  assert.equal(held.metadata.verifiedRegistrationHold.acceptanceCredit, false);
  assert.deepEqual((await readVerifiedRegistrationHold(held, evidenceStore)).proof.checkRefs, []);
});

for (const [inherited, edits, pathStop = false] of [[false, false], [true, false], [true, true], [true, true, true]]) test(
  `a stopped registration preserves the observation without credit, inherited=${inherited}, edits=${edits}, pathStop=${pathStop}`, async t => {
  const f = await makeFixture(pathStop ? { policy: { projectFilePolicy: {
    version: 'project-files/1', mode: 'project-owned', roots: ['src'], protectedPaths: [],
  } } } : {});
  t.after(f.cleanup);
  const verificationRequest = { batchDigest: 'approved', checkIds: ['compile'] };
  const proposal = { id: 'owner', contracts: ['original contract'], verification: ['original check'] };
  const ownerPath = pathStop ? 'src/source.txt' : 'source.txt';
  const sibling = 'src/fixture.txt';
  if (pathStop) await mkdir(resolve(f.workspace, 'src'));
  if (edits) await writeFile(resolve(f.workspace, ownerPath), 'before');
  await startRun(f, { features: [feature('owner', { stage: 'implementation',
    ...(pathStop ? { inheritedDependencyRepair: true } : {}),
    ...(inherited ? { approvedProposal: proposal } : { deliveryPlanBinding: { batchDigest: verificationRequest.batchDigest },
      deliveryBatch: { checks: [{ id: 'compile' }] } }) }, { allowedPaths: [ownerPath] })] });
  const { dispatch } = await dispatchAndBind(f, 'run');
  const { authorityStore, evidenceStore, kernel } = f.harness;
  const original = await authorityStore.read(f.projectId, 'run');
  const [lease] = original.leases;
  const metadata = { projectId: f.projectId, runId: original.runId, featureId: dispatch.featureId,
    dispatchId: dispatch.dispatchId, epoch: original.epoch, generation: original.generation, sourceDigest: original.sourceDigest };
  const recovery = { version: 'action-recovery/1', operation: 'lifecycle-boundary', action: 'stop',
    code: pathStop ? 'FEATURE_PATH_NOT_ALLOWED' : 'DEPENDENCY_REPAIR_COMPLETION_INVALID',
    reason: pathStop ? 'authorization' : edits ? 'trusted-state-unresolved' : 'unresolved-effect', facts: { committed: false },
    originProjectId: f.projectId, originRunId: original.runId, sourceDigest: original.sourceDigest,
    effects: { dispatches: [dispatch.dispatchId], leases: [lease.leaseId] } };
  const stop = await evidenceStore.put(recovery, { ...metadata, labels: ['action-recovery'] });
  const { state } = await authorityStore.transact(f.projectId, 'run', { ...command(original), payload: {} }, run => {
    run.leases[0].runtimeReceipt.hostSpawnReceipt = { effectId: 'settled-effect' };
    run.decisions.push({ kind: 'execution-action-recovery', evidenceRef: stop.ref, recovery });
    if (inherited) run.metadata.dependencyRepairs = [{ id: 'repair', originRunId: original.runId, sourceDigest: original.sourceDigest,
      repairPaths: [ownerPath], ownerFeatureId: dispatch.featureId, status: 'pending', inheritedOwner: {} }];
  });
  const changedFiles = pathStop ? [sibling, ownerPath] : edits ? [ownerPath] : [];
  const result = pathStop ? { status: 'blocked', summary: 'Preserve the repair and companion fixture.', changedFiles }
    : inherited ? { status: 'completed', changedFiles, outputs: { implement: { schemaId: 'delivery-implementation-v1',
    value: { proposalId: proposal.id, changedFiles, completedContracts: proposal.contracts,
      verificationResults: [{ item: proposal.verification[0], status: 'completed', evidenceRefs: ['checked.log'] }] } } } }
    : { status: 'verification-ready', changedFiles: [], verificationRequest };
  const binding = { ...metadata, packetDigest: dispatch.packetDigest, commandId: 'original-submit' };
  const observationRequestDigest = 'f'.repeat(64);
  const observe = async result => {
    const nativeResultDigest = digestJson(result);
    const checkpoint = await evidenceStore.put({ version: 'result-registration-stage/1', stage: 'observed',
      binding: { ...binding, nativeResultDigest }, value: { result, runtimeEvidence: { hostResultReceipt: {
        effectId: 'settled-effect', agentId: lease.agentId, dispatchId: dispatch.dispatchId,
        resultDigest: nativeResultDigest, observationRequestDigest } } } }, metadata);
    return { checkpointRef: checkpoint.ref, nativeResultDigest };
  };
  if (edits) await writeFile(resolve(f.workspace, ownerPath), 'after');
  if (pathStop) await writeFile(resolve(f.workspace, sibling), 'original fixture');
  const snapshot = await captureWorkspace(f.workspace);
  const proof = { kind: 'verified-registration-hold', version: '1.0', acceptanceCredit: false,
    projectId: f.projectId, runId: state.runId, dispatchId: dispatch.dispatchId, leaseId: lease.leaseId,
    priorAuthorityDigest: state.authorityDigest, priorRevision: state.revision, packetDigest: dispatch.packetDigest,
    sourceSnapshotRef: dispatch.sourceSnapshotRef, fromSourceDigest: state.sourceDigest, toSourceDigest: snapshot.digest, snapshot,
    hostEffectId: 'settled-effect', nativeObservationRequestDigest: observationRequestDigest,
    ...(pathStop ? { inheritedPathStopRef: stop.ref } : { precheckStopRef: stop.ref }),
    changedFiles, checkRefs: [], registrationCommandId: binding.commandId, ...await observe(result) };
  const recover = async proof => {
    const record = await evidenceStore.put(proof, { ...metadata, labels: ['verified-registration-hold'] });
    return kernel.recover(f.projectId, state.runId, { mode: 'ordinary-resume', verifiedRegistrationHoldRef: record.ref },
      command(state), verifiedRegistrationHoldCapability);
  };
  await assert.rejects(recover({ ...proof, precheckStopRef: proof.checkpointRef }), { code: 'VERIFIED_REGISTRATION_HOLD_INVALID' });
  if (edits) await assert.rejects(recover({ ...proof, changedFiles: [] }), { code: 'VERIFIED_REGISTRATION_HOLD_INVALID' });
  if (inherited && !pathStop) {
    const incomplete = structuredClone(result);
    incomplete.outputs.implement.value.verificationResults.length = 0;
    await assert.rejects(recover({ ...proof, ...await observe(incomplete) }), { code: 'VERIFIED_REGISTRATION_HOLD_INVALID' });
  }
  const { state: held } = await recover(proof);
  assert.equal(held.leases[0].status, 'superseded');
  assert.equal(held.features.find(item => item.id === dispatch.featureId).state, 'pending');
  assert.deepEqual(held.submissions, state.submissions);
  assert.deepEqual(held.gates, state.gates);
  assert.deepEqual(held.attempts, state.attempts);
  assert.deepEqual((await readVerifiedRegistrationHold(held, evidenceStore)).proof.checkRefs, []);
  assert.deepEqual(await dependencyRepairSourceBridges(held, evidenceStore), edits && !pathStop ? [{
    evidenceRef: held.metadata.verifiedRegistrationHold.evidenceRef,
    from: state.sourceDigest, to: snapshot.digest, paths: changedFiles,
  }] : []);
  if (!pathStop) return;
  const [repair] = held.metadata.dependencyRepairs;
  const hold = held.metadata.verifiedRegistrationHold;
  const draft = { originRunId: held.runId, sourceDigest: snapshot.digest, evidenceRef: hold.evidenceRef };
  const replacement = (parent, runId, sourceDigest, pinDraft = false) => {
    const lifecyclePlanDigest = digestJson(runId);
    const plan = { replacementRunId: runId, replacementPlanDigest: lifecyclePlanDigest, sourceDigest };
    plan.carryoverDigest = completionCarryoverDigest(plan);
    parent.status = 'superseded';
    Object.assign(parent.metadata, { supersededByRunId: runId, supersedePlanDigest: lifecyclePlanDigest, completionCarryover: { plan } });
    return { runId, projectId: parent.projectId, sourceDigest, metadata: { lifecyclePlanDigest, workspace: parent.metadata.workspace,
      dependencyRepairs: [repair], ...(pinDraft ? { pendingDependencyRepairDrafts: { [repair.id]: draft } } : {}) },
      events: [{ type: 'feature.completion-carried-over', priorRunId: parent.runId, carryoverDigest: plan.carryoverDigest }] };
  };
  const first = replacement(held, 'first', snapshot.digest, true);
  await writeFile(resolve(f.workspace, sibling), 'revised fixture');
  const current = await captureWorkspace(f.workspace);
  const latest = replacement(first, 'latest', current.digest);
  const owner = held.features.find(item => item.id === repair.ownerFeatureId);
  const runs = new Map([[held.runId, held], [first.runId, first]]);
  const options = { state: latest, repair, owner, evidenceStore,
    authorityStore: { read: async (_projectId, runId) => runs.get(runId) } };
  assert.deepEqual(await findRetainedInheritedRepairDraft({ ...options, snapshot: current }), draft);
  await writeFile(resolve(f.workspace, ownerPath), 'before');
  const reverted = await captureWorkspace(f.workspace);
  assert.equal(await findRetainedInheritedRepairDraft({ ...options, snapshot: reverted, sourceDigest: reverted.digest }), null);
  const tampered = structuredClone(latest);
  tampered.events[0].carryoverDigest = '0'.repeat(64);
  await assert.rejects(findRetainedInheritedRepairDraft({ ...options, state: tampered, snapshot: current }),
    { code: 'DEPENDENCY_REPAIR_CARRYOVER_INVALID' });
});
