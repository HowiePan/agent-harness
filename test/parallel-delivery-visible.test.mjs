import assert from 'node:assert/strict';
import test from 'node:test';
import { writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { loadExtensionPack, harnessTemporaryRoot } from '../src/index.mjs';
import { createTestHarness } from './lifecycle-command-support.mjs';
import { createMockVisibleHostAdapter } from './test-support.mjs';
import { createDeliveryProjectDescriptor } from '../src/flows/delivery-lifecycle/descriptor.mjs';
import { projectExecutionPolicyDecisionContext } from '../src/platform/registry/project-registry.mjs';
import { planApprovalSnapshot } from '../src/flows/delivery-lifecycle/plan-approval.mjs';
import { proposal, batch, makeCheck, obligationId, contract, completion } from './delivery-batch-support.mjs';

for (const mode of ['parallel', 'expand', 'conflict']) test(`native visible source attribution and coordinated access: ${mode}`, async t => {
  const expand = mode === 'expand', conflict = mode === 'conflict';
  const root = await mkdtemp(resolve(harnessTemporaryRoot(), 'parallel-visible-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = resolve(root, 'project');
  await mkdir(resolve(workspace, '.git'), { recursive: true });
  await mkdir(resolve(workspace, 'src'));
  await writeFile(resolve(workspace, 'src/a.mjs'), 'old-a');
  await writeFile(resolve(workspace, 'src/b.mjs'), 'old-b');
  await writeFile(resolve(workspace, 'verify.mjs'), "import {readFileSync} from 'node:fs';import assert from 'node:assert/strict';const id=process.argv[2];assert.equal(readFileSync('src/'+id+'.mjs','utf8'),'new-'+id);");
  const p = proposal(), secondContract = 'Deliver independent second receiver.';
  const secondId = obligationId('contract', secondContract);
  p.contracts = [contract, secondContract];
  p.deliveryBatches[0].writePaths = ['src/a.mjs'];
  p.deliveryBatches[0].checks = [makeCheck('a', p.deliveryBatches[0].obligationIds, ['verify.mjs', 'src/a.mjs'], [process.execPath, 'verify.mjs', 'a'])];
  const second = batch('second', [secondId], { writePaths: ['src/b.mjs'],
    checks: [makeCheck('b', [secondId], ['verify.mjs', 'src/b.mjs'], [process.execPath, 'verify.mjs', 'b'])] });
  p.deliveryBatches.splice(1, 0, second);
  p.deliveryBatches[2].dependsOn = ['receiver', 'second'];
  p.deliveryBatches[2].checks[0].inputs = ['src/a.mjs', 'src/b.mjs', 'verify.mjs'];
  p.deliveryBatches[2].checks[0].command = [process.execPath, 'verify.mjs', 'a'];
  p.deliveryBatches[2].verificationWindow = { version: 'verification-window/1', reason: 'Sequential checks share the fresh preceding postcheck snapshot.' };
  for (const [index, id] of ['a', 'b'].entries()) p.deliveryBatches[index].executionAccess = {
    version: 'execution-access/1', readPaths: ['verify.mjs'], writePaths: [`src/${id}.mjs`], reason: 'Independent receiver source.' };
  if (conflict) second.executionAccess.readPaths.push('src/a.mjs');
  const extension = await loadExtensionPack('./src/flows/delivery-lifecycle/index.mjs', { controlRoot: process.cwd() });
  const runtime = await loadExtensionPack('./integrations/codex/extensions/codex-runtime.mjs', { controlRoot: process.cwd() });
  const packets = new Map(), started = [], results = [];
  let expanded = false;
  const adapter = createMockVisibleHostAdapter({
    observedStatus: 'completed',
    onSpawn(input) {
      packets.set(input.dispatchId, input.packet);
      const feature = input.packet.feature, b = feature.metadata.deliveryBatch;
      if (!b || b.phase !== 'development') return;
      started.push(input.packet);
      if (expand && b.id === 'receiver' && !expanded) return;
      const id = b.id === 'receiver' ? 'a' : 'b';
      writeFileSync(resolve(workspace, `src/${id}.mjs`), `new-${id}`);
    },
    async onResult(input) {
      const packet = packets.get(input.dispatchId), feature = packet.feature;
      const output = (port, schemaId, value) => ({ status: 'completed', summary: 'Fixture observation.', changedFiles: [],
        outputs: { [port]: { schemaId, value, evidenceRefs: ['fixture:observation'] } } });
      if (feature.metadata.stage === 'version-planning') return output('plan', 'delivery-plan-v1', { features: ['F01'], proposedFeatures: [p] });
      if (feature.metadata.stage === 'plan-review') return output('plan-review', 'delivery-plan-review-v1', { approved: true, findings: [] });
      const b = feature.metadata.deliveryBatch;
      if (b?.phase === 'development') {
        assert(started.length >= (conflict && b.id === 'receiver' ? 1 : 2), 'Independent native tasks must spawn together; conflicting tasks serialize.');
        results.push(b.id);
        if (expand && b.id === 'receiver' && !expanded) {
          expanded = true;
          return { status: 'blocked', failureClass: 'scope-blocker', summary: 'Need additional project-local access.', changedFiles: [],
            blocker: { kind: 'scope', code: 'EXECUTION_ACCESS_EXPANSION_REQUIRED', summary: 'Reserve sole-writer execution.', repairCandidatePaths: ['src/extra.mjs'] } };
        }
        return completion(feature, [`src/${b.id === 'receiver' ? 'a' : 'b'}.mjs`]);
      }
      if (b) return completion(feature);
      return { status: 'blocked', failureClass: 'external', summary: 'Fixture stops after convergence.', changedFiles: [],
        blocker: { kind: 'external', summary: 'Fixture handoff.' } };
    },
    onReconcile: async () => ({ ready: true, provider: 'test-host', adapterVersion: '1.0.0',
      contract: { id: 'parallel-visible-test', version: '1.0.0', digest: 'd'.repeat(64) },
      assertionId: 'parallel-visible-fixture', observedAt: new Date().toISOString(), reconciled: [], issues: [] }),
  });
  const harness = await createTestHarness({ controlRoot: process.cwd(), dataRoot: resolve(root, 'data'), strictProjectIdentity: false,
    releaseIdentity: { version: '1.0.0', artifactDigest: 'a'.repeat(64), verified: true }, extensions: [extension, runtime], agentAdapter: adapter });
  const descriptor = createDeliveryProjectDescriptor({ id: 'project', workspaceRoot: workspace, gateRecipes: [], maxConcurrency: 2,
    actionPaths: { plan: ['docs'], implement: ['src', 'verify.mjs'], scope: ['docs'] } });
  descriptor.policy.deliveryBatchPolicy = 'bounded-delivery/2';
  descriptor.policy.projectFilePolicy = { version: 'project-files/1', mode: 'project-owned', roots: ['src', 'verify.mjs'], artifactRoots: [], protectedPaths: ['.git'] };
  descriptor.extensions.find(item => item.id === extension.id).digest = extension.digest;
  descriptor.extensions.find(item => item.id === runtime.id).digest = runtime.digest;
  descriptor.workflows = extension.workflows.map(item => ({ id: item.id, version: item.version, artifactDigest: item.artifactDigest, extensionId: extension.id }));
  await harness.projectRegistry.register(descriptor, { commandId: 'register', authorityDecision: { actor: 'test', decision: 'approved',
    action: 'project-execution-policy-change', expiresAt: '2099-01-01T00:00:00.000Z', context: projectExecutionPolicyDecisionContext({ input: descriptor }) } });
  const execute = async action => {
    const plan = await harness.createLifecyclePlan({ projectId: descriptor.id, action, target: 'V1.0.0', extensionId: extension.id, executionWorkspaceRoot: workspace });
    return harness.withUserLifecycleCommand({ commandId: action, scope: { projectId: descriptor.id, action, target: 'V1.0.0', workspaceRoot: workspace } }, async () => {
      const preflightReport = await harness.createExecutionReadinessReport(plan);
      assert.equal(preflightReport.executionReady, true);
      return harness.executeVisibleLifecyclePlan(plan, { commandId: action, preflightReport, maxConcurrency: 2, onGateProgress() {} });
    });
  };
  const planned = await execute('plan'), pin = planApprovalSnapshot(planned.state);
  const approved = await harness.kernel.recordDecision('project', planned.state.runId, { id: 'implementation-plan-approved', actor: 'user',
    decision: 'approved', projectId: 'project', runId: planned.state.runId, planDigest: pin.planDigest, artifactDigest: pin.artifactDigest },
  { expectedRevision: planned.state.revision, commandId: 'approve' });
  await harness.kernel.closeRun('project', approved.state.runId, {}, { expectedRevision: approved.state.revision, commandId: 'close-plan' });
  const result = await execute('implement');
  assert(started[0].execution.accessGroup);
  if (conflict) assert.notEqual(started[0].execution.accessGroup, started[1].execution.accessGroup);
  else assert.equal(started[0].execution.accessGroup, started[1].execution.accessGroup);
  assert.equal(started.length, expand ? 3 : 2);
  const deliveries = result.state.features.filter(feature => feature.metadata.deliveryBatch);
  assert(deliveries.every(feature => feature.state === 'completed'));
  for (const id of ['receiver', 'second']) {
    const feature = deliveries.find(feature => feature.metadata.deliveryBatch.id === id);
    const submission = result.state.submissions.find(row => row.submissionId === feature.submissionId);
    assert.deepEqual(submission.changedFiles, [`src/${id === 'receiver' ? 'a' : 'b'}.mjs`]);
  }
  if (expand) assert(started[2].feature.reopenReason.startsWith('execution-access-serial-fallback:'));
});
