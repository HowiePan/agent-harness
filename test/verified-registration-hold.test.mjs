import assert from 'node:assert/strict';
import test from 'node:test';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { captureWorkspace } from '../src/common/workspace-snapshot.mjs';
import { digestJson } from '../src/common/canonical.mjs';
import { readVerifiedRegistrationHold, verifiedRegistrationHoldCapability } from '../src/kernel/verified-registration-hold.mjs';
import { command, dispatchAndBind, makeFixture, startRun } from './test-support.mjs';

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
