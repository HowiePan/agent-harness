import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { atomicWriteJson } from '../src/kernel/atomic-io.mjs';
import { harnessProjectRoot, harnessTemporaryRoot } from '../src/common/write-boundary.mjs';
import { createProjectInitializationPlan, applyProjectInitializationPlan } from '../src/application/project-initialization.mjs';
import { createLocalDevelopmentInvocation } from '../src/application/local-development-invocation.mjs';
import { createDevelopmentPatchPlan, applyDevelopmentPatchPlan, diffDevelopmentFiles } from '../src/application/development-patch.mjs';
import { AuthorityStore } from '../src/kernel/authority-store.mjs';
import { developmentSourceManifestDigest, writeDevelopmentSourceManifest } from '../src/application/development-source.mjs';
import { syncDevelopmentSource } from '../src/interfaces/cli/local-development-sync.mjs';
import { assertDevelopmentRunRecoveryEffects, assertH4QualityRestartable, hasRejectedPlanReview, selectDevelopmentRecoveryExtension } from '../src/application/development-run-recovery.mjs';

const record = (path, sha256 = 'a'.repeat(64)) => ({ path, sha256, size: 1 });

test('patch preview verifies histories serially and retains only deterministic active summaries', async t => {
  const controlRoot = harnessProjectRoot();
  const dataRoot = resolve(controlRoot, '.tmp', 'development-patch-tests', `catalog-${process.pid}-${Date.now()}`);
  await mkdir(dataRoot, { recursive: true });
  t.after(() => rm(dataRoot, { recursive: true, force: true }));
  const created = await writeDevelopmentSourceManifest({ bindingId: 'catalog-test', sourceRoot: controlRoot,
    controlRoot, dataRoot, configPath: resolve(controlRoot, 'examples', 'project-harness.json'), projectRoot: controlRoot });
  const store = new AuthorityStore({ root: dataRoot, controlRoot });
  for (const [projectId, runId, status] of [['z', 'live', 'ready'], ['a', 'live', 'running'],
    ['a', 'closed', 'closed'], ['z', 'retired', 'superseded']]) {
    await store.create({ projectId, runId, status, epoch: 1, generation: 1,
      leases: [{ status: 'active', leaseId: 'lease' }], dispatches: [{ status: 'requested', dispatchId: 'dispatch' }] },
    { commandId: `create-${projectId}-${runId}` });
  }
  await mkdir(resolve(dataRoot, 'authority/a/missing-state'), { recursive: true });
  const plan = await createDevelopmentPatchPlan(created.file);
  assert.deepEqual(plan.activeRuns.map(row => `${row.projectId}/${row.runId}`), ['a/live', 'z/live']);
  assert(plan.activeRuns.every(row => row.activeLeaseIds[0] === 'lease' && row.activeDispatchIds[0] === 'dispatch'));
  const closed = await store.read('a', 'closed');
  await atomicWriteJson(store.runFile('a', 'closed'), { ...closed, status: 'tampered' }, { root: dataRoot });
  await assert.rejects(createDevelopmentPatchPlan(created.file), { code: 'AUTHORITY_DIGEST_MISMATCH' });
});

test('H4 quality restart requires a reviewed, blocked, idle Run', () => {
  const state = { status: 'all-remaining-blocked', metadata: { commandIntent: { action: 'quality' } },
    features: [{ metadata: { stage: 'quality' }, state: 'completed' },
      { metadata: { stage: 'quality-repair' }, state: 'blocked' }], leases: [], dispatches: [] };
  assert.doesNotThrow(() => assertH4QualityRestartable(state));
  for (const invalid of [
    { ...state, status: 'running' },
    { ...state, metadata: { commandIntent: { action: 'implement' } } },
    { ...state, leases: [{ status: 'active' }] },
    { ...state, features: [...state.features, { metadata: { stage: 'quality-recheck' }, state: 'pending' }] },
  ]) assert.throws(() => assertH4QualityRestartable(invalid), error => error.code === 'DEVELOPMENT_H4_QUALITY_NOT_RESTARTABLE');
});

test('rejected Plan review permits H1 recovery only for the latest completed negative decision', () => {
  const state = { status: 'closure-blocked', features: [{ id: 'review', state: 'completed', metadata: { stage: 'plan-review' } }],
    submissions: [{ featureId: 'review', result: { status: 'completed', outputs: { 'plan-review': { value: { approved: false } } } } }] };
  assert.equal(hasRejectedPlanReview(state), true);
  assert.equal(hasRejectedPlanReview({ ...state, status: 'running' }), false);
  assert.equal(hasRejectedPlanReview({ ...state, submissions: [...state.submissions,
    { featureId: 'review', result: { status: 'completed', outputs: { 'plan-review': { value: { approved: true } } } } }] }), false);
});

test('development Run recovery requires terminal, identity-bound Host effects for active Leases', () => {
  const state = { projectId: 'project', runId: 'run', leases: [{ leaseId: 'lease', dispatchId: 'dispatch',
    status: 'active', agentId: 'agent', runtimeReceipt: { prompt: { promptDigest: 'prompt' },
      hostSpawnReceipt: { effectId: 'effect', sessionId: 'session', requestDigest: 'request', nativeTaskName: 'agent' } } }],
  dispatches: [{ dispatchId: 'dispatch', packetDigest: 'packet' }] };
  const effect = { effectId: 'effect', state: 'settled', outcome: { disposition: 'result-observed' }, canonicalAgentName: 'agent', nativeTaskName: 'agent',
    sessionId: 'session', requestDigest: 'request', binding: { projectId: 'project', runId: 'run', dispatchId: 'dispatch',
      packetDigest: 'packet', promptDigest: 'prompt' } };
  assert.doesNotThrow(() => assertDevelopmentRunRecoveryEffects(state, [effect]));
  const fenced = { ...effect, state: 'contained', outcome: { reason: 'development-run-recovery', disposition: 'absent-after-interrupt',
    target: 'agent', observationRequestDigest: 'a'.repeat(64), interruptRequestDigest: 'b'.repeat(64),
    interruptResultDigest: 'c'.repeat(64), verificationRequestDigest: 'd'.repeat(64) } };
  assert.doesNotThrow(() => assertDevelopmentRunRecoveryEffects(state, [fenced]));
  assert.doesNotThrow(() => assertDevelopmentRunRecoveryEffects(state, [{ ...fenced, outcome: {
    reason: 'development-run-recovery', disposition: 'already-terminal', observedAgentName: 'agent', observationRequestDigest: 'a'.repeat(64),
  } }]));
  assert.throws(() => assertDevelopmentRunRecoveryEffects(state, [{ ...fenced, outcome: { ...fenced.outcome, interruptResultDigest: null } }]),
    error => error.code === 'DEVELOPMENT_RUN_HOST_EFFECT_UNSETTLED');
  assert.throws(() => assertDevelopmentRunRecoveryEffects(state, [{ ...fenced, outcome: { ...fenced.outcome, reason: 'preflight-reconciliation' } }]),
    error => error.code === 'DEVELOPMENT_RUN_HOST_EFFECT_UNSETTLED');
  const historical = { ...state, epoch: 1, generation: 3, leases: [{ ...state.leases[0],
    status: 'superseded', epoch: 1, generation: 1 }], events: [{ type: 'run.recovered', mode: 'ordinary-resume',
    epoch: 1, generation: 2, previous: { epoch: 1, generation: 1 } }] };
  const historicalFence = { ...fenced, outcome: { ...fenced.outcome, reason: 'preflight-reconciliation' } };
  assert.doesNotThrow(() => assertDevelopmentRunRecoveryEffects(historical, [historicalFence]));
  historical.events[0].previous.generation = 2;
  assert.throws(() => assertDevelopmentRunRecoveryEffects(historical, [historicalFence]),
    error => error.code === 'DEVELOPMENT_RUN_HOST_EFFECT_UNSETTLED');
  assert.throws(() => assertDevelopmentRunRecoveryEffects(state, [{ ...effect, state: 'lease-bound' }]),
    error => error.code === 'DEVELOPMENT_RUN_HOST_EFFECT_UNSETTLED');
  assert.throws(() => assertDevelopmentRunRecoveryEffects(state, [{ ...effect, canonicalAgentName: 'other' }]),
    error => error.code === 'DEVELOPMENT_RUN_HOST_EFFECT_UNSETTLED');
  assert.throws(() => assertDevelopmentRunRecoveryEffects(state, [effect, { ...effect, effectId: 'pending', state: 'spawn-requested' }]),
    error => error.code === 'DEVELOPMENT_RUN_HOST_EFFECT_PENDING');
  assert.doesNotThrow(() => assertDevelopmentRunRecoveryEffects({ ...state, leases: [{ ...state.leases[0], status: 'committed' }] }, [effect]));
  assert.throws(() => assertDevelopmentRunRecoveryEffects({ ...state, leases: [] }, [effect]),
    error => error.code === 'DEVELOPMENT_RUN_HOST_LEASE_REQUIRED');

  const requested = { dispatchId: 'unleased', packetDigest: 'new-packet', status: 'requested' };
  const interrupted = { ...state, dispatches: [...state.dispatches, requested] };
  const observed = { ...effect, effectId: 'unleased-effect', state: 'agent-observed', outcome: null,
    binding: { ...effect.binding, dispatchId: requested.dispatchId, packetDigest: requested.packetDigest } };
  const requireFence = (effects, code = 'DEVELOPMENT_RUN_HOST_EFFECT_PENDING') =>
    assert.throws(() => assertDevelopmentRunRecoveryEffects(interrupted, [effect, ...effects]), { code });
  requireFence([observed]);
  requireFence([{ ...observed, binding: { ...observed.binding, packetDigest: 'different' } }], 'DEVELOPMENT_RUN_HOST_EFFECT_REQUIRED');
  requireFence([observed, { ...observed, effectId: 'duplicate' }], 'DEVELOPMENT_RUN_HOST_EFFECT_REQUIRED');
  requireFence([{ ...observed, state: 'contained', outcome: { reason: 'preflight-reconciliation', disposition: 'not-observed' } }]);
  const contained = { ...observed, state: 'contained', outcome: { ...fenced.outcome, reason: 'development-run-recovery-unleased' } };
  requireFence([{ ...contained, outcome: { ...contained.outcome, target: 'another-agent' } }]);
  assert.doesNotThrow(() => assertDevelopmentRunRecoveryEffects(interrupted, [effect, contained]));
});

test('development Run recovery selects the newly bound Workflow after an H2 graph change', () => {
  const state = { profile: { id: 'engine-delivery' }, metadata: { workflow: { id: 'engine-delivery', version: '1.0.0', artifactDigest: 'old' }, workspace: { root: 'F:/CardWorld' } } };
  const intent = { workflowId: 'engine-delivery', profileId: 'engine-delivery' };
  const project = { extensions: [{ id: 'engine', digest: 'new-extension' }] };
  const installedExtensions = [{ id: 'engine', digest: 'new-extension', workflows: [{ id: 'engine-delivery', profileId: 'engine-delivery', version: '1.0.0', artifactDigest: 'new' }] }];
  assert.equal(selectDevelopmentRecoveryExtension({ state, intent, project, installedExtensions }), installedExtensions[0]);
  assert.throws(() => selectDevelopmentRecoveryExtension({ state, intent: { ...intent, workflowId: 'collection' }, project, installedExtensions }), error => error.code === 'DEVELOPMENT_RUN_SCOPE_MISMATCH');
  assert.throws(() => selectDevelopmentRecoveryExtension({ state, intent, project: { extensions: [{ id: 'engine', digest: 'other' }] }, installedExtensions }), error => error.code === 'DEVELOPMENT_RUN_SCOPE_MISMATCH');
});

test('development changes are classified by active-run compatibility', () => {
  const cases = [
    ['docs/reference/configuration-api.md', 'H0'],
    ['src/flows/delivery-lifecycle/nodes/node.mjs', 'H1'],
    ['src/flows/delivery-lifecycle/policy/delivery-lifecycle.mjs', 'H2'],
    ['src/application/harness.mjs', 'H3'],
    ['src/kernel/kernel.mjs', 'H4'],
  ];
  for (const [path, level] of cases) {
    const [change] = diffDevelopmentFiles([record(path)], [record(path, 'b'.repeat(64))]);
    assert.equal(change.level, level, path);
  }
});

test('explicit H4 migration accepts only the exact idle Run; ordinary patch apply remains blocked', async () => {
  const controlRoot = harnessProjectRoot();
  const dataRoot = resolve(controlRoot, '.tmp', 'development-patch-tests', `h4-${process.pid}-${Date.now()}`);
  await mkdir(dataRoot, { recursive: true });
  try {
    const created = await writeDevelopmentSourceManifest({ bindingId: 'h4-test', sourceRoot: controlRoot,
      controlRoot, dataRoot, configPath: resolve(controlRoot, 'examples', 'project-harness.json'),
      projectRoot: controlRoot });
    const store = new AuthorityStore({ root: dataRoot, controlRoot });
    await store.create({ projectId: 'project', runId: 'implementation', status: 'ready', epoch: 1,
      generation: 1, leases: [], dispatches: [] }, { commandId: 'h4-run-start' });
    const manifest = structuredClone(created.manifest);
    const altered = files => files.map(item => item.path === 'src/kernel/kernel.mjs'
      ? { ...item, sha256: '0'.repeat(64) } : item);
    manifest.files = altered(manifest.files);
    manifest.sourceIdentity.runtimeFiles = altered(manifest.sourceIdentity.runtimeFiles);
    manifest.release.artifactDigest = '1'.repeat(64);
    manifest.sourceIdentity.runtimeDigest = '1'.repeat(64);
    manifest.sourceIdentity.sourceDigest = '2'.repeat(64);
    delete manifest.manifestDigest;
    manifest.manifestDigest = developmentSourceManifestDigest(manifest);
    await atomicWriteJson(created.file, manifest, { root: dataRoot });
    const plan = await createDevelopmentPatchPlan(created.file);
    assert.equal(plan.level, 'H4');
    await assert.rejects(() => applyDevelopmentPatchPlan(plan, { commandId: 'h4-denied',
      authorityDecision: { actor: 'test', decision: 'approved' } }), error => error.code === 'DEVELOPMENT_PATCH_INCOMPATIBLE');
    await assert.rejects(() => applyDevelopmentPatchPlan(plan, { commandId: 'h4-wrong-run',
      authorityDecision: { actor: 'test', decision: 'approved' }, h4MigrationRunId: 'unrelated' }),
    error => error.code === 'DEVELOPMENT_H4_MIGRATION_RUN_CHANGED');
    await assert.rejects(() => applyDevelopmentPatchPlan(plan, { commandId: 'h4-not-idle',
      authorityDecision: { actor: 'test', decision: 'approved' }, h4IdleRebind: true }),
    error => error.code === 'DEVELOPMENT_H4_MIGRATION_RUN_CHANGED');
    const result = await applyDevelopmentPatchPlan(plan, { commandId: 'h4-exact-run',
      authorityDecision: { actor: 'test', decision: 'approved' }, h4MigrationRunId: 'implementation' });
    assert.equal(result.receipt.level, 'H4');
    assert.equal(result.receipt.migrationRunId, 'implementation');
  } finally { await rm(dataRoot, { recursive: true, force: true }); }
});

test('explicit H4 idle rebind advances a binding only when no Run is active', async () => {
  const controlRoot = harnessProjectRoot();
  const dataRoot = resolve(controlRoot, '.tmp', 'development-patch-tests', `h4-idle-${process.pid}-${Date.now()}`);
  await mkdir(dataRoot, { recursive: true });
  try {
    const created = await writeDevelopmentSourceManifest({ bindingId: 'h4-idle-test', sourceRoot: controlRoot,
      controlRoot, dataRoot, configPath: resolve(controlRoot, 'examples', 'project-harness.json'), projectRoot: controlRoot });
    const manifest = structuredClone(created.manifest);
    const altered = files => files.map(item => item.path === 'src/kernel/kernel.mjs'
      ? { ...item, sha256: '0'.repeat(64) } : item);
    manifest.files = altered(manifest.files);
    manifest.sourceIdentity.runtimeFiles = altered(manifest.sourceIdentity.runtimeFiles);
    manifest.release.artifactDigest = '1'.repeat(64);
    manifest.sourceIdentity.runtimeDigest = '1'.repeat(64);
    manifest.sourceIdentity.sourceDigest = '2'.repeat(64);
    delete manifest.manifestDigest;
    manifest.manifestDigest = developmentSourceManifestDigest(manifest);
    await atomicWriteJson(created.file, manifest, { root: dataRoot });
    const plan = await createDevelopmentPatchPlan(created.file);
    assert.equal(plan.level, 'H4');
    assert.deepEqual(plan.activeRuns, []);
    const result = await applyDevelopmentPatchPlan(plan, { commandId: 'h4-idle-rebind',
      authorityDecision: { actor: 'test', decision: 'approved' }, h4IdleRebind: true });
    assert.equal(result.receipt.level, 'H4');
    assert.equal(result.receipt.idleRebind, true);
    assert.equal(result.receipt.migrationRunId, undefined);
  } finally { await rm(dataRoot, { recursive: true, force: true }); }
});

test('H1 source patch records a new generation and preserves same-run continuation', async () => {
  const controlRoot = harnessProjectRoot();
  const dataRoot = resolve(controlRoot, '.tmp', 'development-patch-tests', `case-${process.pid}-${Date.now()}`);
  await mkdir(dataRoot, { recursive: true });
  try {
    const created = await writeDevelopmentSourceManifest({
      bindingId: 'patch-test', sourceRoot: controlRoot, controlRoot, dataRoot,
      configPath: resolve(controlRoot, 'examples', 'project-harness.json'), projectRoot: controlRoot,
      now: () => '2026-09-22T00:00:00.000Z',
    });
    const manifest = JSON.parse(await readFile(created.file, 'utf8'));
    const target = 'src/flows/delivery-lifecycle/nodes/node.mjs';
    const replace = files => files.map(item => item.path === target ? { ...item, sha256: '0'.repeat(64) } : item);
    manifest.files = replace(manifest.files);
    manifest.sourceIdentity.runtimeFiles = replace(manifest.sourceIdentity.runtimeFiles);
    manifest.release.artifactDigest = '1'.repeat(64);
    manifest.sourceIdentity.runtimeDigest = '1'.repeat(64);
    manifest.sourceIdentity.sourceDigest = '2'.repeat(64);
    delete manifest.manifestDigest;
    manifest.manifestDigest = developmentSourceManifestDigest(manifest);
    await atomicWriteJson(created.file, manifest, { root: dataRoot });

    const plan = await createDevelopmentPatchPlan(created.file);
    assert.equal(plan.level, 'H1');
    assert.deepEqual(plan.disposition, { sameRun: true, requiresRebind: true, requiresCoordinatorRestart: false, requiresNewRun: false });
    const output = await applyDevelopmentPatchPlan(plan, {
      commandId: 'patch-test-001',
      authorityDecision: { actor: 'test-authority', decision: 'approved' },
      now: () => '2026-09-22T00:01:00.000Z',
    });
    assert.equal(output.receipt.sameRun, true);
    assert.equal(output.receipt.level, 'H1');
    assert.equal(output.manifest.generation, 2);
    assert.equal(output.manifest.release.artifactDigest, plan.after.runtimeDigest);
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('dev sync rejects a mismatched local Codex manifest before changing the source binding', async () => {
  const controlRoot = harnessProjectRoot();
  const dataRoot = resolve(controlRoot, '.tmp', 'development-patch-tests', `binding-${process.pid}-${Date.now()}`);
  await mkdir(dataRoot, { recursive: true });
  try {
    const created = await writeDevelopmentSourceManifest({
      bindingId: 'binding-test', sourceRoot: controlRoot, controlRoot, dataRoot,
      configPath: resolve(controlRoot, 'examples', 'project-harness.json'), projectRoot: controlRoot,
    });
    const manifest = JSON.parse(await readFile(created.file, 'utf8'));
    const changed = manifest.files.find(item => item.path === 'docs/guides/local-debugging.md');
    changed.sha256 = '0'.repeat(64);
    manifest.sourceIdentity.supportFiles.find(item => item.path === changed.path).sha256 = changed.sha256;
    delete manifest.manifestDigest;
    manifest.manifestDigest = developmentSourceManifestDigest(manifest);
    await atomicWriteJson(created.file, manifest, { root: dataRoot });
    const bindingFile = resolve(dataRoot, 'development', 'local-codex', '.plugin-data', 'bindings.json');
    await atomicWriteJson(bindingFile, { harness: { release: { mode: 'source-link', developmentManifest: resolve(dataRoot, 'old-generation.json') }, controlRoot, dataRoot } }, { root: dataRoot });
    const before = await readFile(created.file, 'utf8');
    await assert.rejects(() => syncDevelopmentSource(created.file, { commandId: 'mismatched-binding', cwd: controlRoot }), error => error.code === 'LOCAL_CODEX_BINDING_MISMATCH');
    assert.equal(await readFile(created.file, 'utf8'), before);
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('syncDevelopmentSource refreshes local channel bindings pointerDigest on H0 support patches and stale unchanged syncs', async t => {
  const controlRoot = harnessProjectRoot();
  await mkdir(harnessTemporaryRoot(), { recursive: true });
  const root = await mkdtemp(resolve(harnessTemporaryRoot(), 'h0-sync-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectRoot = resolve(root, 'project');
  const dataRoot = resolve(root, 'data');
  await mkdir(resolve(projectRoot, '.git'), { recursive: true });
  const configPath = resolve(projectRoot, 'harness.json');
  const config = {
    schemaVersion: '1.0',
    kind: 'agent-harness-project',
    extensions: [
      { id: 'delivery-lifecycle-profile', version: '1.0.0', module: 'agent-harness/consumers/delivery-lifecycle' },
      { id: 'codex-runtime', version: '1.0.0', module: 'agent-harness/extensions/codex-runtime' },
    ],
    project: { generatorExtensionId: 'delivery-lifecycle-profile', input: { gateRecipes: [], maxConcurrency: 1 } },
    binding: { alias: 'demo', projectId: 'demo-proj', profileId: 'delivery-lifecycle', extensionId: 'delivery-lifecycle-profile', workspaceRoot: '.' },
  };
  await writeFile(configPath, JSON.stringify(config));
  const created = await writeDevelopmentSourceManifest({
    bindingId: 'h0-sync-test', sourceRoot: controlRoot, controlRoot, dataRoot, configPath, projectRoot,
  });
  const releaseIdentity = { ...created.manifest.release, verified: true, development: true };
  const initPlan = await createProjectInitializationPlan(configPath, { projectRoot, controlRoot, dataRoot, releaseIdentity, mode: 'source-link' });
  const developmentInvocation = await createLocalDevelopmentInvocation({ projectRoot, configPath, controlRoot, dataRoot, cwd: projectRoot });
  await applyProjectInitializationPlan(initPlan, { controlRoot, dataRoot, releaseIdentity, developmentInvocation, commandId: 'h0-sync-init' });

  const agyBindingFile = resolve(dataRoot, 'development', 'local-antigravity', '.plugin-data', 'bindings.json');
  await atomicWriteJson(agyBindingFile, {
    schemaVersion: '1.0',
    kind: 'local-antigravity-bindings',
    harness: {
      controlRoot,
      dataRoot,
      entrypoint: resolve(controlRoot, 'bin', 'agent-harness.mjs'),
      memoryRoot: resolve(dataRoot, 'memory'),
      release: {
        mode: 'source-link', version: '1.0.0', artifactDigest: created.manifest.release.artifactDigest,
        channelArtifactDigest: created.manifest.release.artifactDigest, generationId: 'dev-h0-sync-test',
        pointerDigest: '0'.repeat(64), developmentManifest: created.file,
      },
    },
    projects: {
      demo: {
        projectId: 'demo-proj', profileId: 'delivery-lifecycle', extensionId: 'delivery-lifecycle-profile',
        workspaceRoot: projectRoot, workflows: [],
      },
    },
    workspaces: {},
  }, { root: dataRoot });

  const unchangedSynced = await syncDevelopmentSource(created.file, { commandId: 'h0-stale-pointer-sync', cwd: projectRoot });
  assert.equal(unchangedSynced.unchanged, true);
  assert.ok(unchangedSynced.bindingFile);
  const syncedBindings = JSON.parse(await readFile(agyBindingFile, 'utf8'));
  assert.equal(syncedBindings.harness.release.pointerDigest, created.manifest.manifestDigest);

  const manifest = JSON.parse(await readFile(created.file, 'utf8'));
  const supportDoc = manifest.files.find(item => item.path === 'docs/guides/local-debugging.md');
  supportDoc.sha256 = '0'.repeat(64);
  manifest.sourceIdentity.supportFiles.find(item => item.path === supportDoc.path).sha256 = supportDoc.sha256;
  delete manifest.manifestDigest;
  manifest.manifestDigest = developmentSourceManifestDigest(manifest);
  await atomicWriteJson(created.file, manifest, { root: dataRoot });

  const h0Patched = await syncDevelopmentSource(created.file, { commandId: 'h0-patch-sync', cwd: projectRoot });
  assert.equal(h0Patched.plan.level, 'H0');
  assert.ok(h0Patched.bindingFile);
  const postH0Bindings = JSON.parse(await readFile(agyBindingFile, 'utf8'));
  assert.equal(postH0Bindings.harness.release.pointerDigest, h0Patched.manifest.manifestDigest);
});
