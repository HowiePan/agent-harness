import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { digestJson } from '../src/common/canonical.mjs';
import { captureWorkspace } from '../src/common/workspace-snapshot.mjs';
import { assessInterruptedWorkspace, hasUnleasedNativeFence, recoverInterruptedWorkspace, readInterruptedWorkspaceDraft, settledActiveImplementation } from '../src/application/interrupted-workspace-recovery.mjs';
import { assessRecoveredImplementationContinuation } from '../src/application/plan-source-compatibility.mjs';
import { makeFixture } from './test-support.mjs';
import { verifyInterruptedBaseline, captureAmendmentBaselines } from '../src/application/plan-amendment-baseline.mjs';

const H = 'a'.repeat(64);
const fixture = async () => {
  const f = await makeFixture();
  await mkdir(resolve(f.workspace, 'src'));
  await writeFile(resolve(f.workspace, 'src/runtime.txt'), 'baseline');
  const before = await captureWorkspace(f.workspace);
  const state = { projectId: f.projectId, runId: 'original', status: 'ready', revision: 5,
    epoch: 1, generation: 2, sourceDigest: before.digest, artifactDigest: H, policyDigest: H, pluginSetDigest: H,
    authorityDigest: H, evidenceRefs: [], submissions: [], findings: [],
    metadata: { commandIntent: { action: 'implement', target: 'V1' }, workspace: { root: f.workspace } },
    features: [{ id: 'first', state: 'completed', allowedPaths: ['src'], metadata: { stage: 'implementation' } },
      { id: 'second', state: 'pending', allowedPaths: ['src'], forbiddenPaths: ['src/private'],
        metadata: { stage: 'implementation', verificationOutputPaths: ['artifacts'] } }],
    events: [...Array.from({ length: 5 }, (_, index) => ({ sequence: index + 1, type: 'fixture-history' })),
      { sequence: 6, type: 'run.recovered', mode: 'ordinary-resume', epoch: 1, generation: 2,
      previous: { epoch: 1, generation: 1 } }], dispatches: [], leases: [] };
  const snapshot = await f.harness.evidenceStore.put(before, { projectId: f.projectId, runId: state.runId,
    epoch: 1, generation: 1, sourceDigest: before.digest, artifactDigest: H, policyDigest: H, pluginSetDigest: H,
    labels: ['workspace-snapshot'] });
  const dispatch = { dispatchId: 'dispatch', featureId: 'second', sourceDigest: before.digest,
    sourceSnapshotRef: snapshot.ref, epoch: 1, generation: 1, status: 'superseded', packetDigest: H,
    featureSnapshot: structuredClone(state.features[1]) };
  const spawn = { effectId: 'effect', agentId: 'agent', nativeTaskName: 'agent', dispatchId: 'dispatch',
    packetDigest: H, promptDigest: H, sessionId: 'session', requestDigest: H, contract: { id: 'host' } };
  const lease = { leaseId: 'lease', dispatchId: 'dispatch', agentId: 'agent', status: 'superseded',
    epoch: 1, generation: 1, packetDigest: H, runtimeReceipt: { hostSpawnReceipt: spawn, prompt: { promptDigest: H } } };
  state.dispatches.push(dispatch); state.leases.push(lease);
  const effect = { effectId: 'effect', state: 'contained', effectDigest: H, canonicalAgentName: 'agent',
    nativeTaskName: 'agent', sessionId: 'session', requestDigest: H,
    binding: { projectId: f.projectId, runId: state.runId, dispatchId: 'dispatch', packetDigest: H, promptDigest: H },
    outcome: { reason: 'preflight-reconciliation', disposition: 'interrupted', target: 'agent',
      interruptRequestDigest: H, interruptResultDigest: H, verificationRequestDigest: H } };
  await writeFile(resolve(f.workspace, 'src/runtime.txt'), 'unfinished source');
  const after = await captureWorkspace(f.workspace);
  return { ...f, state, before, after, effect, project: { workspace: { excluded: [] } } };
};

test('interrupted draft is retained with source Evidence, without a completion or reactivated Lease', async () => {
  const f = await fixture();
  try {
    const frozen = structuredClone(f.state);
    let transactionCount = 0;
    const authorityStore = { async transact(projectId, runId, command, update) {
      transactionCount++;
      assert.equal(command.expectedRevision, f.state.revision);
      const next = structuredClone(f.state);
      update(next);
      next.revision++;
      return { state: next };
    } };
    const recovered = await recoverInterruptedWorkspace({ ...f, authorityStore, evidenceStore: f.harness.evidenceStore,
      commandId: 'recover', patchReceiptDigest: H, readHostEffect: async () => f.effect });
    assert.equal(transactionCount, 1);
    assert.equal(recovered.sourceDigest, f.after.digest);
    assert.deepEqual(recovered.features, frozen.features);
    assert.deepEqual(recovered.submissions, []);
    assert.deepEqual(recovered.leases, frozen.leases);
    assert.deepEqual(f.state, frozen);
    const claim = await readInterruptedWorkspaceDraft({ state: recovered, evidenceStore: f.harness.evidenceStore,
      readHostEffect: async () => f.effect });
    assert.deepEqual(claim.changedFiles, ['src/runtime.txt']);
    assert.equal(claim.patchReceiptDigest, H);
    const replay = await recoverInterruptedWorkspace({ ...f, state: recovered, authorityStore,
      evidenceStore: f.harness.evidenceStore, commandId: 'recover', readHostEffect: async () => f.effect });
    assert.equal(replay, recovered);
    assert.equal(transactionCount, 1);
    const planRun = { projectId: f.projectId, runId: 'plan', sourceDigest: H,
      metadata: { commandIntent: { target: 'V1' }, workflow: { id: 'flow' } } };
    recovered.metadata.workflow = { id: 'flow' };
    recovered.metadata.approvedPlan = { runId: 'plan', planDigest: H, artifactDigest: H,
      originalSourceDigest: H, sourceDigest: H };
    recovered.dispatches.push({ dispatchId: 'first-dispatch', status: 'committed' });
    recovered.submissions = [{ featureId: 'first', dispatchId: 'first-dispatch', inputSourceDigest: H, outputSourceDigest: f.before.digest,
      changedFiles: ['src/first.txt'], submissionDigest: H, evidenceRefs: ['first-evidence'] }];
    const result = await assessRecoveredImplementationContinuation({ planRun,
      planArtifact: { planDigest: H, artifactDigest: H }, priorRuns: [recovered],
      currentSnapshot: f.after, workspaceRoot: f.workspace, implementationFeatures: recovered.features,
      evidenceStore: f.harness.evidenceStore, readHostEffect: async () => f.effect });
    assert.equal(result.mode, 'verified-implementation-with-interrupted-draft');
    assert.deepEqual(result.submissionDigests, [H]);
    assert.equal(result.toSourceDigest, f.after.digest);
  } finally { await f.cleanup(); }
});

test('source recovery rejects ambiguous transport, wrong scope, changed binding and incomplete native proof', async () => {
  const f = await fixture();
  try {
    const mutations = [
      value => { value.state.leases[0].status = 'active'; },
      value => { value.state.dispatches.push(structuredClone(value.state.dispatches[0])); },
      value => { value.state.events.at(-1).mode = 'hard-recovery'; },
      value => { value.state.generation++; },
      value => { value.state.features[1].allowedPaths = ['elsewhere']; },
      value => { value.state.features[1].forbiddenPaths = ['src']; value.state.dispatches[0].featureSnapshot.forbiddenPaths = ['src']; },
      value => { value.effect.binding.packetDigest = 'b'.repeat(64); },
      value => { value.effect.outcome.target = 'unrelated'; },
      value => { delete value.effect.outcome.verificationRequestDigest; },
      value => { value.effect.outcome = { reason: 'preflight-reconciliation', disposition: 'not-observed', observationRequestDigest: H }; },
      value => { value.effect.outcome = { reason: 'preflight-reconciliation', disposition: 'absent-after-interrupt', target: 'agent', interruptRequestDigest: H, interruptResultDigest: H, verificationRequestDigest: H }; },
      value => { value.effect.outcome = { reason: 'preflight-reconciliation', disposition: 'already-terminal', observedAgentName: 'unrelated', observationRequestDigest: H }; },
      value => { value.effect.state = 'lease-bound'; },
      value => { value.before.files = []; },
      value => { value.after.root = resolve(f.workspace, '..'); },
      value => { value.after.files.push({ path: '../outside', sha256: H, size: 1 }); value.after.digest = digestJson(value.after.files); },
      value => { value.after.files.push({ path: 'src/private/key', sha256: H, size: 1 }); value.after.digest = digestJson(value.after.files); },
    ];
    for (const mutate of mutations) {
      const input = structuredClone({ state: f.state, before: f.before, after: f.after, effect: f.effect });
      mutate(input);
      assert.throws(() => assessInterruptedWorkspace(input), error => error.code === 'INTERRUPTED_SOURCE_RECOVERY_UNVERIFIED');
    }
  } finally { await f.cleanup(); }
});

test('a spawned implementation can preserve an in-scope draft before its Lease is bound', async () => {
  const f = await fixture();
  try {
    const { state, before, after, effect } = f;
    state.status = 'running';
    state.generation = 1;
    state.events.pop();
    state.features[1].state = 'dispatched';
    state.dispatches[0].status = 'requested';
    state.leases = [];
    effect.outcome.reason = 'development-run-recovery-unleased';
    const input = { state, before, after, effect, unleased: true };
    const draft = assessInterruptedWorkspace(input);
    assert.deepEqual(draft.changedFiles, ['src/runtime.txt']);
    assert.equal(draft.lease, null);
    assert.throws(() => assessInterruptedWorkspace({ ...input,
      effect: { ...effect, state: 'agent-observed', outcome: null } }), { code: 'DEVELOPMENT_RUN_HOST_EFFECT_PENDING' });
    assert.throws(() => assessInterruptedWorkspace({ ...input,
      effect: { ...effect, binding: { ...effect.binding, packetDigest: 'b'.repeat(64) } } }),
    { code: 'INTERRUPTED_SOURCE_RECOVERY_UNVERIFIED' });
    const outside = { ...after, files: [...after.files, { path: '.codex/hooks.json', sha256: H, size: 1 }] };
    outside.digest = digestJson(outside.files);
    assert.throws(() => assessInterruptedWorkspace({ ...input, after: outside, effect: { ...effect, state: 'agent-observed' } }),
      { code: 'INTERRUPTED_SOURCE_RECOVERY_UNVERIFIED' });
  } finally { await f.cleanup(); }
});

test('stopped maintenance containment preserves exact preparations and maintenance without completion credit', async () => {
  const f = await fixture();
  try {
    f.state.metadata.operatorStop = { requested: true };
    f.effect.outcome.reason = 'development-run-recovery';
    await writeFile(resolve(f.workspace, 'harness.json'), '{}');
    f.after = await captureWorkspace(f.workspace);
    const paths = ['harness.json'];
    assert.throws(() => assessInterruptedWorkspace(f));
    assert.equal(assessInterruptedWorkspace({ ...f, preparationPaths: paths }).changedFiles.length, 2);
    assert.throws(() => assessInterruptedWorkspace({ ...f, preparationPaths: ['src/runtime.txt'] }));
    assert.throws(() => assessInterruptedWorkspace({ ...f, state: { ...f.state, metadata: { ...f.state.metadata, operatorStop: null } }, preparationPaths: paths }));
    f.project.policy = { planChangeRequests: { adjust: { amendmentScope: { version: 'plan-amendment/1',
      artifactRoot: 'docs/versions/adjust', featureIds: ['second'], planPointers: ['/proposedFeatures/0/deliveryBatches'],
      documents: [], baselineCompatibilityPaths: paths } } } };
    const maintenanceFiles = [{ path: 'src/runtime.txt', beforeSha256: f.before.files.find(x => x.path === 'src/runtime.txt').sha256,
      afterSha256: f.after.files.find(x => x.path === 'src/runtime.txt').sha256 }];
    const authorityStore = { async transact(p, r, c, update) { const state = structuredClone(f.state); update(state); return { state }; } };
    const options = { ...f, authorityStore, evidenceStore: f.harness.evidenceStore, commandId: 'prepare',
      patchReceiptDigest: H, readHostEffect: async () => f.effect, amendmentPreparation: 'adjust', maintenanceFiles };
    await assert.rejects(recoverInterruptedWorkspace({ ...options, maintenanceFiles: [{ ...maintenanceFiles[0], beforeSha256: 'b'.repeat(64) }] }));
    const recovered = await recoverInterruptedWorkspace(options);
    const ref = recovered.metadata.interruptedWorkspaceDraft.evidenceRef;
    const record = JSON.parse((await f.harness.evidenceStore.read(ref)).bytes.toString());
    const baseline = { snapshotEvidenceRef: ref, outputSnapshot: record.snapshot };
    const verified = await verifyInterruptedBaseline(recovered, baseline, f.harness.evidenceStore, async () => f.effect);
    assert.equal(verified.digest, f.after.digest);
    await assert.rejects(verifyInterruptedBaseline(recovered, { ...baseline, outputSnapshot: f.before }, f.harness.evidenceStore, async () => f.effect));
    assert.equal(recovered.metadata.operatorStop.requested, true);
    assert.deepEqual(recovered.features, f.state.features);
    assert.deepEqual(recovered.submissions, []);
    assert.deepEqual(record.maintenanceFiles, maintenanceFiles);
    recovered.features[0].metadata.approvedProposal = { id: 'first' };
    const captured = await captureAmendmentBaselines({ states: [recovered],
      revision: { affectedImplementationRuns: [{ runId: recovered.runId }], amendmentScope: { baselineCompatibilityPaths: paths } },
      snapshot: f.after, evidenceStore: f.harness.evidenceStore, project: f.project, readHostEffect: async () => f.effect });
    assert.equal(captured[0].snapshotKind, 'interrupted-draft-output');
    assert.equal(captured[0].sourceDigest, f.after.digest);
  } finally { await f.cleanup(); }
});

test('a fenced missing or observed terminal Agent preserves only an unsubmitted draft', async () => {
  const f = await fixture();
  try {
    for (const outcome of [
      { reason: 'preflight-reconciliation', disposition: 'absent-after-interrupt', target: 'agent',
        observationRequestDigest: H, interruptRequestDigest: H, interruptResultDigest: H, verificationRequestDigest: H },
      { reason: 'preflight-reconciliation', disposition: 'already-terminal', observedAgentName: 'agent', observationRequestDigest: H },
    ]) {
      const assessed = assessInterruptedWorkspace({ ...f, effect: { ...f.effect, outcome } });
      assert.deepEqual(assessed.changedFiles, ['src/runtime.txt']);
      assert.equal(assessed.feature.state, 'pending');
      assert.equal(assessed.lease.status, 'superseded');
      assert.deepEqual(f.state.submissions, []);
      const authorityStore = { async transact(projectId, runId, command, update) {
        const state = structuredClone(f.state);
        update(state);
        state.revision++;
        return { state };
      } };
      const effect = { ...f.effect, outcome };
      const recovered = await recoverInterruptedWorkspace({ ...f, effect, authorityStore,
        evidenceStore: f.harness.evidenceStore, commandId: 'preserve-fenced-draft', readHostEffect: async () => effect });
      const claim = await readInterruptedWorkspaceDraft({ state: recovered,
        evidenceStore: f.harness.evidenceStore, readHostEffect: async () => effect });
      assert.deepEqual(claim.changedFiles, ['src/runtime.txt']);
      assert.deepEqual(recovered.submissions, []);
      assert.equal(recovered.features[1].state, 'pending');
    }
  } finally { await f.cleanup(); }
});

test('settled active implementation preserves project-local edits across reference lists during H2/H3 recovery', async () => {
  const f = await fixture();
  try {
    const policy = { version: 'project-files/1', mode: 'project-owned', roots: ['src', 'scripts/check.ps1'], protectedPaths: ['src/private'] };
    f.state.status = 'running';
    f.state.generation = 1;
    f.state.events.pop();
    f.state.metadata.projectFilePolicy = policy;
    f.state.features[1].state = 'running';
    f.state.dispatches[0].status = 'assigned';
    f.state.leases[0].status = 'active';
    await mkdir(resolve(f.workspace, 'scripts'), { recursive: true });
    await writeFile(resolve(f.workspace, 'scripts/check.ps1'), 'Write-Output ok');
    const after = await captureWorkspace(f.workspace);
    const settledEffect = {
      ...f.effect,
      state: 'settled',
      outcome: {
        disposition: 'result-observed',
        agentId: 'agent',
        observationRequestDigest: H,
        resultDigest: H,
      },
    };
    assert.ok(settledActiveImplementation(f.state));
    const assessed = assessInterruptedWorkspace({ state: f.state, before: f.before, after, effect: settledEffect, settledActive: true });
    assert.deepEqual(assessed.changedFiles, ['scripts/check.ps1', 'src/runtime.txt']);
    assert.throws(() => assessInterruptedWorkspace({ state: f.state, before: f.before, after,
      effect: { ...settledEffect, state: 'lease-bound', outcome: null }, settledActive: true }),
    { code: 'INTERRUPTED_SOURCE_RECOVERY_UNVERIFIED' });
    const outside = { ...after, files: [...after.files, { path: 'other/outside.txt', sha256: H, size: 1 }] };
    outside.digest = digestJson(outside.files);
    assert.throws(() => assessInterruptedWorkspace({ state: f.state, before: f.before, after: outside, effect: settledEffect, settledActive: true }),
      { code: 'INTERRUPTED_SOURCE_RECOVERY_UNVERIFIED' });
    const authorityStore = { async transact(projectId, runId, command, update) {
      const next = structuredClone(f.state);
      update(next);
      next.revision++;
      return { state: next };
    } };
    const recovered = await recoverInterruptedWorkspace({ ...f, after, authorityStore, evidenceStore: f.harness.evidenceStore,
      commandId: 'recover-settled-active', patchReceiptDigest: H, readHostEffect: async () => settledEffect, settledActive: true });
    assert.equal(recovered.sourceDigest, after.digest);
    const claim = await readInterruptedWorkspaceDraft({ state: recovered, evidenceStore: f.harness.evidenceStore,
      readHostEffect: async () => settledEffect, settledActive: true });
    assert.deepEqual(claim.changedFiles, ['scripts/check.ps1', 'src/runtime.txt']);
    assert.equal(claim.patchReceiptDigest, H);
  } finally { await f.cleanup(); }
});

test('hasUnleasedNativeFence accepts observation-contained unobserved Antigravity spawn only when allowUnobservedAbsence is true', () => {
  const unobservedAntigravity = {
    state: 'contained',
    contract: { id: 'antigravity-subagent-native', version: '1.0.0' },
    canonicalAgentName: null,
    nativeTaskName: null,
    nativeResult: null,
    outcome: {
      reason: 'development-run-recovery-unleased',
      disposition: 'not-observed',
      observedAgentName: null,
      observationRequestDigest: H,
    },
  };
  assert.equal(hasUnleasedNativeFence(unobservedAntigravity, { allowUnobservedAbsence: true }), true);
  assert.equal(hasUnleasedNativeFence(unobservedAntigravity, { allowUnobservedAbsence: false }), false);
  assert.equal(hasUnleasedNativeFence({ ...unobservedAntigravity, state: 'spawn-requested' }, { allowUnobservedAbsence: true }), false);
  assert.equal(hasUnleasedNativeFence({ ...unobservedAntigravity, contract: { id: 'codex-collaboration-native' } }, { allowUnobservedAbsence: true }), false);
  assert.equal(hasUnleasedNativeFence({ ...unobservedAntigravity, outcome: { ...unobservedAntigravity.outcome, observationRequestDigest: null } }, { allowUnobservedAbsence: true }), false);
});

test('settledActive implementation preserves in-scope draft when active Lease is natively fenced during development-run-recovery', async () => {
  const f = await fixture();
  try {
    f.state.status = 'running';
    f.state.generation = 1;
    f.state.events.pop();
    f.state.features[1].state = 'running';
    f.state.dispatches[0].status = 'assigned';
    f.state.leases[0].status = 'active';
    const fencedActiveEffect = {
      ...f.effect,
      state: 'contained',
      outcome: {
        reason: 'development-run-recovery',
        disposition: 'interrupted',
        target: f.state.leases[0].agentId,
        observationRequestDigest: H,
        interruptRequestDigest: H,
        interruptResultDigest: H,
        verificationRequestDigest: H,
      },
    };
    const assessed = assessInterruptedWorkspace({ state: f.state, before: f.before, after: f.after, effect: fencedActiveEffect, settledActive: true });
    assert.deepEqual(assessed.changedFiles, ['src/runtime.txt']);
    assert.throws(() => assessInterruptedWorkspace({ state: f.state, before: f.before, after: f.after,
      effect: { ...fencedActiveEffect, outcome: { ...fencedActiveEffect.outcome, reason: 'preflight-reconciliation' } }, settledActive: true }),
    { code: 'INTERRUPTED_SOURCE_RECOVERY_UNVERIFIED' });
  } finally { await f.cleanup(); }
});
