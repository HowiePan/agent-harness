import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { digestJson, sha256 } from '../src/common/canonical.mjs';
import { buildImplementationContinuation } from '../src/application/implementation-continuation.mjs';
import { mergeImplementationObligations } from '../src/application/implementation-obligations.mjs';
import { validateDeliveryBatches } from '../src/flows/delivery-lifecycle/delivery-batches.mjs';
import { deliveryLifecycleProfile } from '../src/flows/delivery-lifecycle/policy/delivery-lifecycle.mjs';
import { makeFixture } from './test-support.mjs';
import { proposal, compile, receiverId, finalId, obligationId } from './delivery-batch-support.mjs';

test('bounded pinned duplicate contracts and verification share one owner while every declaration and old plan remain intact', async t => {
  const f = await makeFixture(); t.after(f.cleanup);
  await mkdir(resolve(f.workspace, 'src'), { recursive: true });
  const p = proposal(); const originalContracts = [...p.contracts, ...p.contracts];
  const originalVerification = [...p.verification, ...p.verification];
  const bytes = JSON.stringify({ proposedFeatures: [{ contracts: originalContracts, verification: originalVerification }] });
  await writeFile(resolve(f.workspace, 'expanded.json'), bytes);
  p.contracts = ['expanded.json#/proposedFeatures/0/contracts'];
  p.verification = originalVerification.map((_, index) => ({ specificationRef: `expanded.json#/proposedFeatures/0/verification/${index}` }));
  const pinned = { expandedPlan: { path: 'expanded.json', sha256: sha256(bytes) } };
  const features = compile(p, pinned); const state = { features, submissions: [], attempts: {} };
  const before = digestJson({ p, state });
  for (const feature of features) {
    const context = await buildImplementationContinuation(state, feature, f.workspace);
    assert.equal(context.obligations.length, 1);
    assert.equal(context.obligations[0].sourceOccurrences.length, 2);
    assert.deepEqual(context.obligations[0].sourceOccurrences.map(item => item.resolvedIndex), [0, 1]);
    assert.equal(context.obligations[0].sourceOccurrences[0].proposalId, p.id);
    if (context.obligations[0].id === receiverId) assert.deepEqual(context.obligations[0].sourceOccurrences[0].declarationRefs, p.contracts);
    assert.equal(context.obligations[0].id, feature.metadata.deliveryBatch.phase === 'convergence' ? finalId : receiverId);
  }
  const original = { ...p }; delete original.deliveryPolicy; delete original.deliveryBatches;
  const legacy = await buildImplementationContinuation({ submissions: [], attempts: {} }, {
    id: 'legacy', logicalRoot: 'legacy', allowedPaths: p.allowedPaths,
    metadata: { stage: 'implementation', approvedProposal: original, approvedDeliveryPlan: pinned },
  }, f.workspace);
  assert.equal(legacy.obligations.length, 4);
  assert(legacy.obligations.every(item => !Object.hasOwn(item, 'sourceOccurrences')));
  assert.equal(digestJson({ p, state }), before);
  const missing = structuredClone(p); missing.deliveryBatches[0].obligationIds = [obligationId('contract', 'wrong')];
  missing.deliveryBatches[0].checks[0].covers = [...missing.deliveryBatches[0].obligationIds];
  assert.throws(() => validateDeliveryBatches(missing, { obligations: [{ id: receiverId }, { id: finalId }] }),
    { code: 'DELIVERY_BATCH_OBLIGATION_COVERAGE' });
  const duplicate = structuredClone(p); duplicate.deliveryBatches[1].obligationIds.push(receiverId);
  duplicate.deliveryBatches[1].checks[0].covers.push(receiverId);
  assert.throws(() => validateDeliveryBatches(duplicate), { code: 'DELIVERY_BATCH_DUPLICATE_OWNER' });
});

test('coalescing rejects conflicting certificate/source-exit payloads instead of hiding requirements behind the same ID', () => {
  for (const kind of ['aggregate-certificate', 'source-exit']) {
    const item = { id: obligationId(kind, 'same-source'), kind, key: 'same-source', finalPaths: ['src/receiver.mjs'],
      sourceOccurrences: [{ proposalId: 'owner', collection: kind, resolvedIndex: 0 }] };
    const duplicate = { ...item, sourceOccurrences: [{ proposalId: 'child', collection: kind, resolvedIndex: 1 }] };
    const merged = mergeImplementationObligations([item, duplicate]);
    assert.equal(merged.length, 1); assert.equal(merged[0].sourceOccurrences.length, 2);
    merged[0].finalPaths.push('src/local-only.mjs'); assert.equal(item.finalPaths.length, 1);
    assert.throws(() => mergeImplementationObligations([item, { ...duplicate, finalPaths: ['src/different.mjs'] }]),
      { code: 'IMPLEMENTATION_OBLIGATION_ID_CONFLICT' });
  }
});

test('version-planning submission rejects stale inline bounded-delivery obligationIds before approval', () => {
  const valid = proposal();
  const stale = structuredClone(valid);
  stale.contracts = ['Updated contract text without rehashing obligationIds.'];
  const state = { projectId: valid.projectId, metadata: { commandIntent: { action: 'replan' } }, profile: { config: {} } };
  const feature = { id: 'plan/V1', metadata: { stage: 'version-planning' } };
  const submit = p => deliveryLifecycleProfile.validateResult({
    state,
    feature,
    result: { status: 'completed', outputs: { plan: { value: { proposedFeatures: [p] } } } },
  });
  assert.equal(submit(valid).ok, true);
  const rejected = submit(stale);
  assert.equal(rejected.ok, false);
  assert.match(rejected.reason, /^DELIVERY_BATCH_OBLIGATION_COVERAGE:/);
});

test('approved compiled inline runs reconcile unambiguous 1:1 stale SHA-256 obligation IDs while rejecting ambiguous or invented IDs', async t => {
  const f = await makeFixture(); t.after(f.cleanup);
  await mkdir(resolve(f.workspace, 'src'), { recursive: true });
  const stale = proposal();
  stale.contracts = ['Updated receiver contract wording after review revision.'];
  stale.verification = ['Updated verification wording after review revision.'];
  const features = compile(stale);
  const approvedState = { features, submissions: [], attempts: {}, metadata: { approvedPlan: { runId: 'plan-run-1' } } };
  for (const feature of features) {
    const context = await buildImplementationContinuation(approvedState, feature, f.workspace);
    assert.deepEqual(context.obligations.map(item => item.id), feature.metadata.deliveryBatch.obligationIds);
    if (feature.metadata.deliveryBatch.phase === 'convergence') {
      assert.deepEqual(context.originalObligationIds, [receiverId, finalId]);
      assert.equal(context.obligations[0].specification, stale.verification[0]);
    } else {
      assert.equal(context.obligations[0].description, stale.contracts[0]);
    }
  }
  await assert.rejects(buildImplementationContinuation({ features, submissions: [], attempts: {} }, features[0], f.workspace),
    { code: 'DELIVERY_BATCH_OBLIGATION_COVERAGE' });
  const invented = proposal();
  invented.deliveryBatches[1].obligationIds = ['invented'];
  invented.deliveryBatches[1].checks[0].covers = ['invented'];
  const inventedFeatures = compile(invented);
  await assert.rejects(buildImplementationContinuation({ ...approvedState, features: inventedFeatures }, inventedFeatures[0], f.workspace),
    { code: 'DELIVERY_BATCH_OBLIGATION_COVERAGE' });
  const ambiguous = proposal();
  ambiguous.contracts = ['First updated contract', 'Second updated contract'];
  const staleC2 = obligationId('contract', 'Old second contract');
  ambiguous.deliveryBatches[0].obligationIds = [receiverId, staleC2];
  ambiguous.deliveryBatches[0].checks[0].covers = [receiverId, staleC2];
  const ambiguousFeatures = compile(ambiguous);
  await assert.rejects(buildImplementationContinuation({ ...approvedState, features: ambiguousFeatures }, ambiguousFeatures[0], f.workspace),
    { code: 'DELIVERY_BATCH_OBLIGATION_COVERAGE' });
});
