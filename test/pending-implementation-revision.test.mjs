import assert from 'node:assert/strict';
import test from 'node:test';
import { feature, makeFixture } from './test-support.mjs';
import { digestJson } from '../src/common/canonical.mjs';
import { createCompletionCarryoverPlan } from '../src/kernel/completion-carryover.mjs';
import { pendingImplementationReplacement, verifyPendingImplementationRevision } from '../src/application/pending-implementation-revision.mjs';

async function preparedFixture(t) {
  const f = await makeFixture(); t.after(f.cleanup);
  const { kernel, authorityStore, evidenceStore } = f.harness;
  const sourceDigest = 'a'.repeat(64), nextId = 'unstarted';
  const started = await kernel.startRun({ projectId: f.projectId, runId: 'prior', profileId: 'feature-delivery',
    sourceDigest, pluginSetDigest: 'c'.repeat(64), features: [feature('one', { stage: 'implementation' }),
      feature('two', { stage: 'implementation' }, { dependsOn: ['one'] })],
    metadata: { commandIntent: { action: 'implement' }, approvedPlan: { typedPlan: {} } } }, { commandId: 'start' });
  const proof = await evidenceStore.put('observed implementation', { projectId: f.projectId, runId: 'prior',
    featureId: 'one', dispatchId: 'dispatch', sourceDigest, epoch: 1, generation: 1 });
  const submission = { submissionId: 'accepted', featureId: 'one', dispatchId: 'dispatch', inputSourceDigest: sourceDigest,
    result: { status: 'completed' }, evidenceRefs: [proof.ref] };
  submission.submissionDigest = digestJson(submission);
  const prior = (await authorityStore.transact(f.projectId, 'prior', { expectedRevision: started.state.revision, commandId: 'accept' }, state => {
    state.features[0].state = 'completed'; state.features[0].submissionId = submission.submissionId;
    state.submissions.push(submission);
  })).state;
  const plan = createCompletionCarryoverPlan({ prior, replacementFeatures: prior.features, replacementRunId: nextId,
    replacementPlanDigest: 'b'.repeat(64), patchReceiptDigest: 'c'.repeat(64), sourceDigest });
  const retired = (await kernel.supersedeRun(f.projectId, 'prior', { replacementRunId: nextId, planDigest: plan.replacementPlanDigest,
    reason: `development-h3-recovery:${plan.patchReceiptDigest}`, completionCarryover: { plan,
      replacementPlan: { planDigest: plan.replacementPlanDigest, run: { runId: nextId } } } },
  { expectedRevision: prior.revision, commandId: 'retire' })).state;
  return { f, retired, kernel, authorityStore, evidenceStore, nextId };
}

test('an exact unstarted recovery can redirect to user planning without resetting source, progress or history', async t => {
  const { f, retired, kernel, authorityStore, nextId } = await preparedFixture(t);
  const identity = pendingImplementationReplacement(retired, [retired]);
  assert.equal(identity.replacementRunId, nextId);
  assert.equal(pendingImplementationReplacement(retired, [retired, { runId: nextId }]), null);
  const output = (await kernel.supersedeRun(f.projectId, retired.runId, { replacementRunId: 'user-amend',
    planDigest: 'd'.repeat(64), pendingReplacement: identity, reason: 'plan-revision-requested' },
  { expectedRevision: retired.revision, commandId: 'redirect' })).state;
  assert.equal(output.status, 'superseded');
  assert.equal(output.metadata.supersededByRunId, 'user-amend');
  assert.equal(output.metadata.completionCarryover, undefined);
  assert.equal(output.metadata.retiredPendingReplacement.completionCarryover.plan.carryoverDigest, identity.carryoverDigest);
  for (const key of ['features', 'submissions', 'sourceDigest', 'attempts']) assert.deepEqual(output[key], retired[key]);
  assert.equal(await authorityStore.read(f.projectId, nextId, { required: false }), null);
  assert.equal(await authorityStore.read(f.projectId, 'user-amend', { required: false }), null);
  assert.equal(pendingImplementationReplacement(output, [output]), null);
});

test('started, stale and invalid prepared claims cannot be redirected or treated as verified planning inputs', async t => {
  const { f, retired, kernel, authorityStore, evidenceStore, nextId } = await preparedFixture(t);
  const identity = pendingImplementationReplacement(retired, [retired]);
  await assert.rejects(verifyPendingImplementationRevision({ state: retired, identity, authorityStore, evidenceStore }));
  const redirect = pendingReplacement => kernel.supersedeRun(f.projectId, retired.runId,
    { replacementRunId: 'amend', planDigest: 'd'.repeat(64), pendingReplacement },
    { expectedRevision: retired.revision, commandId: 'reject' });
  await assert.rejects(redirect({ ...identity, carryoverDigest: '0'.repeat(64) }), { code: 'RUN_PENDING_REPLACEMENT_CHANGED' });
  await kernel.startRun({ projectId: f.projectId, runId: nextId, sourceDigest: retired.sourceDigest,
    pluginSetDigest: 'e'.repeat(64), profileId: 'feature-delivery', features: [feature('task')] }, { commandId: 'started-target' });
  await assert.rejects(redirect(identity), { code: 'RUN_PENDING_REPLACEMENT_CHANGED' });
  await assert.rejects(verifyPendingImplementationRevision({ state: retired, identity, authorityStore, evidenceStore }),
    { code: 'PLAN_REVISION_PENDING_REPLACEMENT_CHANGED' });
  assert.equal((await authorityStore.read(f.projectId, retired.runId)).authorityDigest, retired.authorityDigest);
});
