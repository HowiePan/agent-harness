import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { loadExtensionPack, harnessTemporaryRoot } from '../src/index.mjs';
import { createTestHarness as createHarness } from './lifecycle-command-support.mjs';
import { createDeliveryProjectDescriptor } from '../src/flows/delivery-lifecycle/descriptor.mjs';
import { projectExecutionPolicyDecisionContext } from '../src/platform/registry/project-registry.mjs';
import { planApprovalSnapshot } from '../src/flows/delivery-lifecycle/plan-approval.mjs';
import { createMockVisibleHostAdapter } from './test-support.mjs';
import { proposal, completion } from './delivery-batch-support.mjs';
import { digestJson } from '../src/common/canonical.mjs';
import { validateContinuousExecution } from '../src/common/continuous-execution.mjs';

for (const mode of ['changed-files-mismatch', 'execution-access-sole-writer-mismatch', 'acceptance-incomplete']) {
  test(`visible lifecycle converts registration ${mode} into in-flow result-correction without crashing Coordinator`, async t => {
    const controlRoot = resolve(process.cwd());
    const root = await mkdtemp(resolve(harnessTemporaryRoot(), `result-correction-${mode}-`));
    t.after(() => rm(root, { recursive: true, force: true }));
    const workspaceRoot = resolve(root, 'project');
    await mkdir(resolve(workspaceRoot, '.git'), { recursive: true });
    await mkdir(resolve(workspaceRoot, 'src'));
    await mkdir(resolve(workspaceRoot, 'scripts'));
    await writeFile(resolve(workspaceRoot, 'src/receiver.mjs'), 'export const receive = x => x * 3;');
    await writeFile(resolve(workspaceRoot, 'scripts/engine.ps1'), 'Write-Output baseline');
    await writeFile(resolve(workspaceRoot, 'verify.mjs'), "import assert from 'node:assert/strict'; import {receive} from './src/receiver.mjs'; assert.equal(receive(4),8);");
    const approvedProposal = proposal();
    if (mode === 'execution-access-sole-writer-mismatch') {
      approvedProposal.deliveryBatches[0].writePaths = ['src/receiver.mjs'];
      approvedProposal.deliveryBatches[0].executionAccess = {
        version: 'execution-access/1',
        readPaths: ['src/receiver.mjs', 'scripts/engine.ps1'],
        writePaths: ['src/receiver.mjs'],
        reason: 'Sole-writer batch reservation.',
      };
    }
    const extension = await loadExtensionPack('./src/flows/delivery-lifecycle/index.mjs', { controlRoot });
    const runtime = await loadExtensionPack('./integrations/codex/extensions/codex-runtime.mjs', { controlRoot });
    const packets = new Map();
    const receiverPackets = [];
    const adapter = createMockVisibleHostAdapter({
      onSpawn: input => {
        packets.set(input.dispatchId, input.packet);
        if (input.packet.feature.metadata?.deliveryBatch?.id === 'receiver') receiverPackets.push(input.packet);
      },
      onResultReceipt: (input, result) => ({
        provider: 'test-host',
        operation: 'result',
        agentId: input.agentId,
        dispatchId: input.dispatchId,
        observationRequestDigest: digestJson(input.dispatchId),
        resultDigest: digestJson(result),
      }),
      onResult: async input => {
        const packet = packets.get(input.dispatchId);
        const feature = packet.feature;
        const output = (port, schemaId, value) => ({
          status: 'completed',
          summary: 'Observed fixture result.',
          changedFiles: [],
          outputs: { [port]: { schemaId, value, evidenceRefs: ['fixture:inspection'] } },
        });
        if (feature.metadata.stage === 'version-planning') {
          return output('plan', 'delivery-plan-v1', { features: ['F01'], proposedFeatures: [approvedProposal] });
        }
        if (feature.metadata.stage === 'plan-review') {
          return output('plan-review', 'delivery-plan-review-v1', { approved: true, findings: [] });
        }
        if (feature.metadata.deliveryBatch?.id === 'receiver') {
          const attempt = receiverPackets.length;
          if (attempt === 1) {
            await writeFile(resolve(workspaceRoot, 'src/receiver.mjs'), 'export const receive = x => x * 2;');
            if (mode === 'changed-files-mismatch' || mode === 'execution-access-sole-writer-mismatch') {
              await writeFile(resolve(workspaceRoot, 'scripts/engine.ps1'), 'Write-Output updated');
              // Deliberately omit scripts/engine.ps1 from changedFiles to trigger RESULT_CHANGED_FILES_MISMATCH
              return completion(feature, ['src/receiver.mjs']);
            }
            const incomplete = completion(feature, ['src/receiver.mjs']);
            incomplete.checkpoints = [];
            return incomplete;
          }
          // On result-correction retry, prior workspace edits are already committed in Authority's sourceDigest baseline
          assert.match(feature.reopenReason ?? '', /RESULT_CHANGED_FILES_MISMATCH|DELIVERY_BATCH_ACCEPTANCE_INCOMPLETE/);
          return completion(feature, []);
        }
        if (feature.metadata.deliveryBatch) return completion(feature);
        return {
          status: 'blocked',
          summary: 'Fixture stops after convergence.',
          changedFiles: [],
          failureClass: 'external',
          blocker: { kind: 'external', summary: 'Fixture scope handoff.' },
        };
      },
      onReconcile: async () => ({
        ready: true,
        provider: 'test-host',
        adapterVersion: '1.0.0',
        contract: { id: 'result-correction-native', version: '1.0.0', digest: 'd'.repeat(64) },
        assertionId: 'result-correction-fixture',
        observedAt: new Date().toISOString(),
        reconciled: [],
        issues: [],
      }),
    });
    const harness = await createHarness({
      controlRoot,
      dataRoot: resolve(root, 'data'),
      strictProjectIdentity: false,
      releaseIdentity: { version: '1.0.0', artifactDigest: 'a'.repeat(64), verified: true },
      extensions: [extension, runtime],
      agentAdapter: adapter,
    });
    const descriptor = createDeliveryProjectDescriptor({
      id: 'project',
      workspaceRoot,
      gateRecipes: [],
      actionPaths: { plan: ['docs'], implement: ['src', 'verify.mjs'], scope: ['docs'] },
    });
    descriptor.policy.deliveryBatchPolicy = 'bounded-delivery/2';
    descriptor.policy.projectFilePolicy = {
      version: 'project-files/1',
      mode: 'project-owned',
      roots: ['src', 'verify.mjs', 'scripts/engine.ps1'],
      protectedPaths: ['.git'],
    };
    descriptor.policy.continuousExecution = validateContinuousExecution({ version: 'continuous-execution/1' });
    descriptor.extensions.find(item => item.id === extension.id).digest = extension.digest;
    descriptor.extensions.find(item => item.id === runtime.id).digest = runtime.digest;
    descriptor.workflows = extension.workflows.map(item => ({
      id: item.id,
      version: item.version,
      artifactDigest: item.artifactDigest,
      extensionId: extension.id,
    }));
    await harness.projectRegistry.register(descriptor, {
      commandId: 'register-correction-fixture',
      authorityDecision: {
        actor: 'test',
        decision: 'approved',
        action: 'project-execution-policy-change',
        expiresAt: '2099-01-01T00:00:00.000Z',
        context: projectExecutionPolicyDecisionContext({ input: descriptor }),
      },
    });
    const execute = async action => {
      const plan = await harness.createLifecyclePlan({
        projectId: descriptor.id,
        action,
        target: 'V1.0.0',
        extensionId: extension.id,
        executionWorkspaceRoot: workspaceRoot,
      });
      return harness.withUserLifecycleCommand(
        { commandId: `fixture-${action}`, scope: { projectId: descriptor.id, action, target: 'V1.0.0', workspaceRoot } },
        async () => {
          const preflightReport = await harness.createExecutionReadinessReport(plan);
          assert.equal(preflightReport.executionReady, true, JSON.stringify(preflightReport));
          return harness.executeVisibleLifecyclePlan(plan, { commandId: `fixture-${action}`, preflightReport, maxConcurrency: 1 });
        },
      );
    };
    const planned = await execute('plan');
    assert.equal(planned.reason, 'implementation-plan-user-approval-required');
    const snapshot = planApprovalSnapshot(planned.state);
    const approved = await harness.kernel.recordDecision(descriptor.id, planned.state.runId, {
      id: 'implementation-plan-approved',
      actor: 'user',
      decision: 'approved',
      projectId: descriptor.id,
      runId: planned.state.runId,
      planDigest: snapshot.planDigest,
      artifactDigest: snapshot.artifactDigest,
    }, { expectedRevision: planned.state.revision, commandId: 'approve-correction-plan' });
    await harness.kernel.closeRun(descriptor.id, approved.state.runId, {}, {
      expectedRevision: approved.state.revision,
      commandId: 'close-correction-plan',
    });
    const implemented = await execute('implement');
    assert.equal(receiverPackets.length, 2, 'receiver batch should recover in-flow on the second attempt');
    const receiverFeature = implemented.state.features.find(f => f.metadata?.deliveryBatch?.id === 'receiver');
    const convergenceFeature = implemented.state.features.find(f => f.metadata?.deliveryBatch?.phase === 'convergence');
    assert.equal(receiverFeature.state, 'completed');
    assert.equal(convergenceFeature.state, 'completed');
    const rejectedSubmission = implemented.state.submissions.find(s => s.featureId === receiverFeature.id && s.result.failureClass === 'runtime-contract');
    assert.ok(rejectedSubmission, 'expected a runtime-contract rejection submission');
    if (mode === 'changed-files-mismatch' || mode === 'execution-access-sole-writer-mismatch') {
      assert.equal(rejectedSubmission.result.blocker.code, 'RESULT_CHANGED_FILES_MISMATCH');
      assert.deepEqual(rejectedSubmission.changedFiles, ['scripts/engine.ps1', 'src/receiver.mjs']);
      if (mode === 'execution-access-sole-writer-mismatch') {
        assert.match(receiverFeature.reopenReason ?? '', /^execution-access-serial-fallback:/);
      }
    } else {
      assert.equal(rejectedSubmission.result.blocker.code, 'DELIVERY_BATCH_ACCEPTANCE_INCOMPLETE');
    }
  });
}
