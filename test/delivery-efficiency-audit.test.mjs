import assert from 'node:assert/strict';
import test from 'node:test';
import { auditDeliveryEfficiency, criticalPathOrder } from '../src/application/delivery-efficiency-audit.mjs';

const feature = (id, owner = 'owner', deps = [], size = 10) => ({ id, state: 'pending', dependsOn: deps,
  metadata: { deliveryOwnerProposal: { id: owner }, deliveryBatch: { phase: 'development', objective: id,
    writePaths: [`src/${id}`], checks: [], sizing: { estimatedUnits: size, capacityUnits: 36 } } } });

test('audit separates phases, identifies bounded merge reviews and never mutates the plan', () => {
  const features = [feature('a', 'owner', [], 23), feature('b', 'owner', ['a'], 9), feature('independent', 'other')];
  features.push({ ...feature('final', 'owner', ['b']), metadata: { deliveryBatch: { phase: 'convergence', checks: [{ id: 'final' }] } } });
  const before = structuredClone(features);
  const result = auditDeliveryEfficiency(features);
  assert.equal(result.advisoryOnly, true);
  assert.equal(result.acceptanceCredit, false);
  assert.equal(result.mergeReviews[0].estimatedUnits, 32);
  assert.equal(result.convergenceReviews.length, 1);
  assert.equal(result.parallelReviews.length, 1);
  assert.deepEqual(features, before);
});

test('audit rejects contraction across an externally consumed intermediate milestone', () => {
  const result = auditDeliveryEfficiency([feature('a', 'owner'), feature('external', 'other', ['a']), feature('b', 'owner', ['external'])]);
  assert.equal(result.mergeReviews.length, 0);
  assert.deepEqual(result.retainSeparate[0].intermediateIds, ['external']);
  assert.throws(() => auditDeliveryEfficiency([feature('a', 'owner', ['b']), feature('b', 'owner', ['a'])]),
    { code: 'EFFICIENCY_GRAPH_INVALID' });
});

test('critical-path order prioritizes work that unlocks a longer chain', () => {
  const features = [feature('short', 'short', [], 5), feature('first', 'owner', [], 4), feature('second', 'owner', ['first'], 8)];
  assert.equal(criticalPathOrder(features)[0], 'first');
});
