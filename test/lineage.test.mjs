import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { digestJson } from '../src/common/canonical.mjs';
import { RunLineageStore, resolveRunLineage, resolveRunLineageForStart, verifyRunLineageResolution } from '../src/application/lineage.mjs';
import { leaseHealth } from '../src/kernel/kernel.mjs';
import { harnessTemporaryRoot } from '../src/common/write-boundary.mjs';

const now = '2026-09-15T12:00:00.000Z';
const plan = {
  project: { id: 'project' },
  logicalTaskKey: 'a'.repeat(64),
  planDigest: 'b'.repeat(64),
  intent: { profileId: 'feature-delivery', action: 'quality', target: 'v1', preset: 'full' },
  run: { runId: 'planned', profileId: 'feature-delivery', sourceDigest: 'c'.repeat(64), agentExecutionMode: 'conversation-visible' },
};

const state = ({ runId = 'planned', planDigest = plan.planDigest, status = 'ready', leases = [], dispatches = [], revision = 1, updatedAt = now } = {}) => {
  const body = {
    projectId: 'project', runId, revision, status, sourceDigest: plan.run.sourceDigest, updatedAt,
    profile: { id: 'feature-delivery' }, leases, dispatches,
    metadata: { logicalTaskKey: plan.logicalTaskKey, lifecyclePlanDigest: planDigest, commandIntent: plan.intent },
  };
  return { ...body, authorityDigest: digestJson(body) };
};

test('lineage resolver selects every safe lifecycle continuation without user choice', () => {
  assert.equal(resolveRunLineage({ plan, states: [], now: () => now }).action, 'start');
  assert.equal(resolveRunLineage({ plan, states: [state()], now: () => now }).action, 'continue');
  assert.equal(resolveRunLineage({ plan, states: [state({ status: 'closed' })], now: () => now }).action, 'return-closed');
  const healthyLease = { leaseId: 'lease', featureId: 'feature', status: 'active', lastHeartbeatAt: '2026-09-15T11:59:30.000Z', heartbeatTimeoutMs: 120000 };
  assert.equal(resolveRunLineage({ plan, states: [state({ status: 'running', leases: [healthyLease] })], now: () => now }).action, 'reattach');
  assert.equal(resolveRunLineage({ plan: { ...plan, run: { ...plan.run, agentExecutionMode: 'headless' } }, states: [state({ status: 'running', leases: [healthyLease] })], now: () => now }).action, 'ordinary-resume');
  const expiredLease = { ...healthyLease, lastHeartbeatAt: '2026-09-15T11:55:00.000Z' };
  assert.equal(resolveRunLineage({ plan, states: [state({ status: 'running', leases: [expiredLease] })], now: () => now }).action, 'ordinary-resume');
  const incompatible = state({ runId: 'old', planDigest: 'd'.repeat(64) });
  assert.equal(resolveRunLineage({ plan, states: [incompatible], now: () => now }).reasonCode, 'EXISTING_RUN_REQUIRES_INTERNAL_CONTINUATION');
  const blockedProduce = state({ runId: 'blocked-produce', planDigest: 'd'.repeat(64), status: 'all-remaining-blocked' });
  const changedProducePlan = { ...plan, intent: { ...plan.intent, action: 'produce' }, run: { ...plan.run, sourceDigest: 'e'.repeat(64) } };
  const sourceReplan = resolveRunLineage({ plan: changedProducePlan, states: [blockedProduce], policy: { automaticBlockedRunReplacement: true }, now: () => now });
  assert.equal(sourceReplan.action, 'supersede-and-start');
  assert.equal(sourceReplan.reasonCode, 'BLOCKED_RUN_SOURCE_REPLANNED');
  const transitivelyBlockedBody = {
    ...state({ runId: 'transitively-blocked-produce', planDigest: 'd'.repeat(64), status: 'ready' }),
    features: [
      { id: 'shared/B1/collection-shared/0', state: 'blocked', dependsOn: [] },
      { id: 'game/B1/doudizhu/0', state: 'pending', dependsOn: ['shared/B1/collection-shared/0'] },
      { id: 'diagnostic/1', state: 'completed', dependsOn: [] },
    ],
  };
  const transitivelyBlockedProduce = { ...transitivelyBlockedBody, authorityDigest: digestJson(Object.fromEntries(Object.entries(transitivelyBlockedBody).filter(([k]) => k !== 'authorityDigest'))) };
  const transitiveReplan = resolveRunLineage({ plan: changedProducePlan, states: [transitivelyBlockedProduce], policy: { automaticBlockedRunReplacement: true }, now: () => now });
  assert.equal(transitiveReplan.action, 'supersede-and-start');
  assert.equal(transitiveReplan.reasonCode, 'BLOCKED_RUN_SOURCE_REPLANNED');
  const runnableBody = {
    ...state({ runId: 'partially-blocked-produce', planDigest: 'd'.repeat(64), status: 'ready' }),
    features: [
      { id: 'shared/B1/collection-shared/0', state: 'blocked', dependsOn: [] },
      { id: 'game/B1/independent/0', state: 'pending', dependsOn: [] },
    ],
  };
  const partiallyBlockedProduce = { ...runnableBody, authorityDigest: digestJson(Object.fromEntries(Object.entries(runnableBody).filter(([k]) => k !== 'authorityDigest'))) };
  assert.equal(resolveRunLineage({ plan: changedProducePlan, states: [partiallyBlockedProduce], policy: { automaticBlockedRunReplacement: true }, now: () => now }).action, 'block');
  assert.equal(resolveRunLineage({ plan: changedProducePlan, states: [blockedProduce], now: () => now }).action, 'block');
  assert.equal(resolveRunLineage({ plan: { ...changedProducePlan, run: { ...changedProducePlan.run, sourceDigest: plan.run.sourceDigest } }, states: [blockedProduce], policy: { automaticBlockedRunReplacement: true }, now: () => now }).action, 'block');
  const gateFailedBody = {
    ...state({ runId: 'gate-failed-produce', planDigest: 'd'.repeat(64), status: 'ready' }),
    gates: [{ id: 'collection-shared-verify', status: 'failed' }],
  };
  const gateFailedProduce = { ...gateFailedBody, authorityDigest: digestJson(Object.fromEntries(Object.entries(gateFailedBody).filter(([k]) => k !== 'authorityDigest'))) };
  const gateFailedReplan = resolveRunLineage({ plan: changedProducePlan, states: [gateFailedProduce], now: () => now });
  assert.equal(gateFailedReplan.action, 'supersede-and-start');
  assert.equal(gateFailedReplan.reasonCode, 'GATE_FAILED_RUN_SOURCE_REPLANNED');
  assert.equal(resolveRunLineage({ plan: { ...changedProducePlan, run: { ...changedProducePlan.run, sourceDigest: plan.run.sourceDigest } }, states: [gateFailedProduce], now: () => now }).action, 'block');
  assert.equal(resolveRunLineage({ plan: changedProducePlan, states: [state({ runId: 'healthy-idle-produce', planDigest: 'd'.repeat(64), status: 'ready' })], now: () => now }).action, 'block');
  assert.equal(resolveRunLineage({ plan: changedProducePlan, states: [gateFailedProduce], policy: { automaticLineageResolution: false }, now: () => now }).action, 'block');
  const baseBlocked = state({ runId: 'blocked-prerelease', planDigest: 'd'.repeat(64), status: 'all-remaining-blocked' });
  const blockedPrerelease = { ...baseBlocked, metadata: { ...baseBlocked.metadata, projectDescriptorDigest: '1'.repeat(64) } };
  const changedPrereleasePlan = { ...plan, project: { ...plan.project, descriptorDigest: '2'.repeat(64) }, intent: { ...plan.intent, action: 'prerelease' } };
  const prereleaseReplan = resolveRunLineage({ plan: changedPrereleasePlan, states: [blockedPrerelease], now: () => now });
  assert.equal(prereleaseReplan.action, 'supersede-and-start');
  assert.equal(prereleaseReplan.reasonCode, 'BLOCKED_RUN_SOURCE_REPLANNED');
  assert.equal(resolveRunLineage({ plan: { ...changedPrereleasePlan, project: { ...plan.project, descriptorDigest: '1'.repeat(64) } }, states: [blockedPrerelease], now: () => now }).action, 'block');
  const incompatibleLive = state({ runId: 'old-live', planDigest: 'd'.repeat(64), status: 'running', leases: [healthyLease] });
  const blocked = resolveRunLineage({ plan, states: [incompatibleLive], now: () => now });
  assert.equal(blocked.action, 'block');
  assert.equal(blocked.reasonCode, 'INCOMPATIBLE_LIVE_LEASE');
});

test('legacy visible Leases without a stored timeout expire under the visible heartbeat default', () => {
  const oldLease = { leaseId: 'legacy-visible', dispatchId: 'dispatch-visible', featureId: 'feature', status: 'active', lastHeartbeatAt: '2026-09-15T11:55:00.000Z' };
  const oldRun = state({ runId: 'old-visible', planDigest: 'd'.repeat(64), status: 'running', leases: [oldLease], dispatches: [{ dispatchId: 'dispatch-visible', status: 'assigned', execution: { runtime: { mode: 'conversation-visible' } } }] });
  assert.equal(leaseHealth(oldRun, Date.parse(now))[0].hardExpired, true);
  assert.equal(resolveRunLineage({ plan, states: [oldRun], now: () => now }).reasonCode, 'EXISTING_RUN_REQUIRES_INTERNAL_CONTINUATION');
});

test('lineage resolution is short-lived and invalidated by any candidate-set or Authority change', () => {
  const original = state();
  const resolution = resolveRunLineage({ plan, states: [original], now: () => now });
  assert.equal(verifyRunLineageResolution(resolution, { plan, states: [original], now: () => now }).action, 'continue');
  assert.throws(() => verifyRunLineageResolution(resolution, { plan, states: [{ ...original, revision: 2 }], now: () => now }), error => error.code === 'RUN_LINEAGE_RESOLUTION_STALE');
  assert.throws(() => verifyRunLineageResolution(resolution, { plan, states: [original, state({ runId: 'new-candidate', planDigest: 'd'.repeat(64) })], now: () => now }), error => error.code === 'RUN_LINEAGE_RESOLUTION_STALE');
  assert.throws(() => verifyRunLineageResolution(resolution, { plan, states: [original], now: () => '2026-09-15T12:02:00.000Z' }), error => error.code === 'RUN_LINEAGE_RESOLUTION_EXPIRED');
  const alternate = state({ runId: 'alternate', planDigest: 'd'.repeat(64) });
  const forward = resolveRunLineage({ plan, states: [original, alternate], now: () => now });
  const reversed = resolveRunLineage({ plan, states: [alternate, original], now: () => now });
  assert.equal(forward.resolutionDigest, reversed.resolutionDigest);
});

test('startup reissues lineage after a slow verified read only if the admission and decision are still valid', () => {
  const original = state();
  const resolution = resolveRunLineage({ plan, states: [original], now });
  const later = '2026-09-15T12:02:00.000Z';
  const observed = { plan, states: [original], readinessAcceptedAt: now, now: later };
  const refreshed = resolveRunLineageForStart(resolution, observed);
  assert.equal(refreshed.createdAt, later);
  assert.equal(refreshed.selectedRunId, original.runId);
  assert.equal(verifyRunLineageResolution(refreshed, observed).action, 'continue');
  assert.notEqual(refreshed.resolutionDigest, resolution.resolutionDigest);
  assert.throws(() => resolveRunLineageForStart(resolution, { ...observed, readinessAcceptedAt: later }),
    { code: 'RUN_LINEAGE_RESOLUTION_EXPIRED' });
  assert.throws(() => resolveRunLineageForStart(resolution, { ...observed, states: [state({ revision: 2 })] }),
    { code: 'RUN_LINEAGE_RESOLUTION_STALE' });
  assert.throws(() => resolveRunLineageForStart({ ...resolution, action: 'start' }, observed),
    { code: 'RUN_LINEAGE_RESOLUTION_DIGEST_MISMATCH' });
  const running = state({ status: 'running', leases: [{ leaseId: 'lease', featureId: 'feature',
    status: 'active', lastHeartbeatAt: now, heartbeatTimeoutMs: 90000 }] });
  const reattach = resolveRunLineage({ plan, states: [running], now });
  assert.equal(reattach.action, 'reattach');
  assert.throws(() => resolveRunLineageForStart(reattach, { ...observed, states: [running] }),
    { code: 'EXECUTION_READINESS_AUTHORITY_CHANGED' });
});

test('lineage Authority has one active Run and idempotent expected-revision updates', async t => {
  const parent = resolve(harnessTemporaryRoot(), 'lineage-tests');
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(resolve(parent, 'case-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new RunLineageStore({ root, controlRoot: process.cwd(), now: () => now });
  const input = { projectId: 'project', logicalTaskKey: plan.logicalTaskKey, activeRunId: 'run-1', planDigest: plan.planDigest, resolutionDigest: 'e'.repeat(64) };
  const first = await store.activate(input, { expectedRevision: 0, commandId: 'activate-1' });
  const repeated = await store.activate(input, { expectedRevision: 0, commandId: 'activate-1' });
  assert.equal(repeated.reused, true);
  assert.equal(repeated.lineage.authorityDigest, first.lineage.authorityDigest);
  await assert.rejects(() => store.assertActive('project', plan.logicalTaskKey, 'run-2'), error => error.code === 'RUN_LINEAGE_NOT_ACTIVE');
  const second = await store.activate({ ...input, activeRunId: 'run-2', resolutionDigest: 'f'.repeat(64) }, { expectedRevision: 1, commandId: 'activate-2' });
  assert.equal(second.lineage.activeRunId, 'run-2');
  assert.equal(second.lineage.history[0].runId, 'run-1');
});
