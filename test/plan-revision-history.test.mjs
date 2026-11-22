import assert from 'node:assert/strict';
import test from 'node:test';
import { makeFixture } from './test-support.mjs';
import { readPlanRevisionHistory } from '../src/application/plan-revision-history.mjs';

test('revision history retains the actual pending implementation instead of loading a redundant failed fallback', async t => {
  const f = await makeFixture(); t.after(f.cleanup);
  const store = f.harness.authorityStore;
  const base = { projectId: f.projectId, sourceDigest: 'a'.repeat(64), findings: [], leases: [], dispatches: [],
    decisions: [], submissions: [], features: [{ id: 'implementation', state: 'pending', metadata: { stage: 'implementation' } }],
    metadata: { commandIntent: { action: 'implement', target: 'V1', workflowId: 'delivery' } } };
  await store.create({ ...base, runId: 'failed', status: 'failed', payload: 'fallback' }, { commandId: 'failed' });
  await store.create({ ...base, runId: 'pending', status: 'superseded', payload: 'actual', metadata: { ...base.metadata,
    supersededReason: `development-h3-recovery:${'b'.repeat(64)}`, supersededByRunId: 'unstarted', supersedePlanDigest: 'c'.repeat(64) } }, { commandId: 'pending' });
  await store.create({ ...base, runId: 'approved', status: 'closed', payload: 'base', metadata: { commandIntent: {
    action: 'plan', target: 'V1', workflowId: 'delivery' } }, features: [{ id: 'plan', state: 'completed', metadata: { stage: 'version-planning' } },
    { id: 'review', state: 'completed', metadata: { stage: 'plan-review' } }], submissions: [
    { featureId: 'plan', result: { status: 'completed', outputs: { plan: { value: {} } } } },
    { featureId: 'review', result: { status: 'completed', outputs: { 'plan-review': { value: {} } } } }],
  }, { commandId: 'approved' });
  const reads = [];
  const history = await readPlanRevisionHistory({ root: store.root, runFile(projectId, runId) {
    reads.push(runId); return store.runFile(projectId, runId);
  } }, f.projectId, { target: 'V1', workflowId: 'delivery' });
  assert.equal(reads.filter(id => id === 'failed').length, 1);
  assert.equal(reads.filter(id => id === 'pending').length, 2);
  assert.equal(history.find(row => row.runId === 'failed').payload, undefined);
  assert.equal(history.find(row => row.runId === 'pending').payload, 'actual');
  assert.equal(history.find(row => row.runId === 'approved').payload, 'base');
});

test('selected retry ancestry preserves exact contracts without sharing mutable records', async t => {
  const f = await makeFixture(); t.after(f.cleanup);
  const store = f.harness.authorityStore, text = '原始合同与证据🙂'.repeat(1200);
  const base = { projectId: f.projectId, sourceDigest: 'a'.repeat(64), findings: [], leases: [], dispatches: [],
    decisions: [], submissions: [], features: [{ id: 'review', state: 'pending', metadata: { stage: 'plan-review' } }],
    payload: { text, nested: { count: Number.MAX_SAFE_INTEGER } } };
  for (const [runId, status, previous] of [['old', 'superseded', null], ['middle', 'superseded', 'old'], ['live', 'ready', 'middle']]) {
    await store.create({ ...base, runId, status, metadata: { commandIntent: {
      action: 'amend', target: 'V1', workflowId: 'delivery' }, planRevision: {
      ...(previous ? { replacesAmendment: { runId: previous } } : {}) } } }, { commandId: runId });
  }
  const history = await readPlanRevisionHistory(store, f.projectId, { target: 'V1', workflowId: 'delivery' });
  for (const run of history) assert.deepEqual(run.payload, base.payload);
  const old = history.find(row => row.runId === 'old'), live = history.find(row => row.runId === 'live');
  assert.notEqual(old.payload, live.payload);
  assert.notEqual(old.payload.nested, live.payload.nested);
  live.payload.nested.count = 0;
  assert.equal(old.payload.nested.count, Number.MAX_SAFE_INTEGER);
  assert.equal((await store.read(f.projectId, 'live')).payload.nested.count, Number.MAX_SAFE_INTEGER);
});
