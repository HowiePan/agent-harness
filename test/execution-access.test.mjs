import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeFeature, scheduleFeatures } from '../src/kernel/work-graph.mjs';
import { executionAccessOf, validateExecutionAccess, attributeExecutionChanges, sharedWorkspaceLimit, SERIAL_ACCESS_FALLBACK } from '../src/common/execution-access.mjs';

const make = (id, reads = [], writes = [`src/${id}`]) => normalizeFeature({ id, allowedPaths: ['src'],
  dependsOn: [], metadata: { deliveryBatch: { executionAccess: { version: 'execution-access/1', reason: 'Independent declared closure.', readPaths: reads, writePaths: writes } } } });
const policy = { version: 'project-files/1', mode: 'project-owned', roots: ['src'], protectedPaths: [] };

test('explicit reservations permit disjoint writers and preserve read/write, artifact and legacy conflicts', () => {
  const a = make('a'), b = make('b');
  const select = features => scheduleFeatures({ features, limit: 2, projectFilePolicy: policy }).map(feature => feature.id);
  assert.deepEqual(select([a, b]), ['a', 'b']);
  assert.deepEqual(select([a, make('b', ['src/a'])]), ['a']);
  b.artifactInputs = ['shared']; a.artifactOutputs = ['shared'];
  assert.deepEqual(select([a, b]), ['a']);
  const legacy = normalizeFeature({ id: 'legacy', allowedPaths: ['other'], dependsOn: [] });
  assert.deepEqual(select([a, legacy]), ['a']);
  assert.deepEqual(scheduleFeatures({ features: [a, legacy], limit: 2 }).map(feature => feature.id), ['a']);
  a.reopenReason = SERIAL_ACCESS_FALLBACK + 'Additional source access needed.';
  assert.equal(executionAccessOf(a), null);
  assert.deepEqual(select([a, make('b')]), ['a']);
});

test('only approved access activates at most two shared-workspace tasks', () => {
  const runtime = { capabilities: ['workspace-shared'] };
  assert.equal(sharedWorkspaceLimit(runtime, 8, []), 1);
  assert.equal(sharedWorkspaceLimit(runtime, 8, [make('a')]), 2);
  assert.equal(sharedWorkspaceLimit(runtime, 1, [make('a')]), 1);
  assert.throws(() => validateExecutionAccess({ version: 'execution-access/1', reason: 'bad', readPaths: [], writePaths: ['../other'] }),
    { code: 'EXECUTION_ACCESS_INVALID' });
});

test('cohort attribution preserves each writer and rejects missing, overlapping and unrelated changes', () => {
  const row = id => ({ dispatchId: id, featureSnapshot: make(id), execution: { accessGroup: 'a'.repeat(64) },
    sourceSnapshotRef: 'snapshot', sourceDigest: 'source', epoch: 1, generation: 1 });
  const a = row('a'), b = row('b'), state = { dispatches: [a, b] };
  assert.deepEqual(attributeExecutionChanges({ state, dispatch: a, changedPaths: ['src/a/file', 'src/b/file'] }), ['src/a/file']);
  assert.throws(() => attributeExecutionChanges({ state, dispatch: a, changedPaths: ['unknown'] }), { code: 'EXECUTION_ACCESS_UNOWNED_CHANGE' });
  const sole = row('a');
  sole.status = 'assigned';
  const committedPrior = { ...row('prior'), status: 'committed', execution: { accessGroup: 'b'.repeat(64) } };
  assert.equal(attributeExecutionChanges({ state: { dispatches: [committedPrior, sole] }, dispatch: sole, changedPaths: ['src/a/file', 'unknown'] }), null);
  b.featureSnapshot.metadata.deliveryBatch.executionAccess.writePaths = ['src/a'];
  assert.throws(() => attributeExecutionChanges({ state, dispatch: a, changedPaths: [] }), { code: 'EXECUTION_ACCESS_CONFLICT' });
});
