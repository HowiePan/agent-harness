import { digestJson } from '../common/canonical.mjs';
import { assert } from '../common/errors.mjs';
export { criticalPathOrder } from '../common/critical-path.mjs';

const batch = feature => feature.metadata?.deliveryBatch;
const owner = feature => feature.metadata?.deliveryOwnerProposal?.id ?? feature.logicalRoot;
const units = feature => Math.max(1, Number(batch(feature)?.sizing?.estimatedUnits) || 1);
const overlap = (a, b) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);

/** Advisory planning data only: never changes a graph, grants paths or accepts work. */
export function auditDeliveryEfficiency(features, { projectId = null, runId = null, sourceDigest = null, authorityDigest = null } = {}) {
  const byId = new Map(features.map(feature => [feature.id, feature]));
  assert(byId.size === features.length, 'EFFICIENCY_GRAPH_INVALID', 'Duplicate execution node.');
  const ancestors = new Map();
  function visit(id, visiting = new Set()) {
    if (ancestors.has(id)) return ancestors.get(id);
    assert(byId.has(id) && !visiting.has(id), 'EFFICIENCY_GRAPH_INVALID', 'Unknown dependency or cyclic execution graph.');
    visiting.add(id);
    const result = new Set();
    for (const dep of byId.get(id).dependsOn ?? []) {
      result.add(dep);
      for (const parent of visit(dep, visiting)) result.add(parent);
    }
    visiting.delete(id); ancestors.set(id, result); return result;
  }
  for (const id of byId.keys()) visit(id);
  const pending = features.filter(feature => feature.state !== 'completed');
  const development = pending.filter(feature => batch(feature)?.phase === 'development');
  const counts = {};
  for (const feature of features) {
    const phase = batch(feature)?.phase ?? feature.kind ?? 'other';
    const row = counts[phase] ??= { total: 0, completed: 0, remaining: 0 };
    row.total++; row[feature.state === 'completed' ? 'completed' : 'remaining']++;
  }
  const mergeReviews = [], retainSeparate = [];
  for (let i = 0; i < development.length; i++) for (let j = i + 1; j < development.length; j++) {
    const a = development[i], b = development[j];
    if (owner(a) !== owner(b)) continue;
    const size = units(a) + units(b);
    const capacity = Math.min(batch(a).sizing?.capacityUnits ?? 0, batch(b).sizing?.capacityUnits ?? 0);
    if (!capacity || size > capacity) continue;
    const middle = features.filter(feature => ![a.id, b.id].includes(feature.id)
      && (ancestors.get(feature.id).has(a.id) && ancestors.get(b.id).has(feature.id)
        || ancestors.get(feature.id).has(b.id) && ancestors.get(a.id).has(feature.id)));
    const row = { owner: owner(a), featureIds: [a.id, b.id], estimatedUnits: size, capacityUnits: capacity,
      remainingCapacityUnits: capacity - size, acceptanceCredit: false };
    if (middle.length) retainSeparate.push({ ...row, reason: 'contraction-would-create-cycle', intermediateIds: middle.map(f => f.id) });
    else mergeReviews.push({ ...row, reason: 'same-owner-and-combined-size-fits',
      requiredReview: ['current-source remaining work', 'cohesion and repair reserve', 'external milestone consumers', 'all original obligations and checks'] });
  }
  const ready = pending.filter(feature => ['pending', 'ready'].includes(feature.state)
    && (feature.dependsOn ?? []).every(id => byId.get(id).state === 'completed'));
  const parallelReviews = [];
  for (let i = 0; i < ready.length; i++) for (let j = i + 1; j < ready.length; j++) {
    const a = ready[i], b = ready[j];
    const writesA = batch(a)?.writePaths ?? [], writesB = batch(b)?.writePaths ?? [];
    if (ancestors.get(a.id).has(b.id) || ancestors.get(b.id).has(a.id)) continue;
    const commonWrites = writesA.filter(path => writesB.some(other => overlap(path, other)));
    parallelReviews.push({ featureIds: [a.id, b.id], disposition: commonWrites.length ? 'shared-write-serialization' : 'access-review-required',
      commonWrites, reason: commonWrites.length ? 'declared write footprints overlap' : 'independent dependencies; explicit read/write and artifact claims still required' });
  }
  const preparationReviews = development.filter(feature => !(batch(feature).writePaths ?? []).some(path => /(?:^|\/)src(?:\/|$)/u.test(path)))
    .map(feature => ({ featureId: feature.id, objective: batch(feature).objective,
      reason: 'No planned production-source write; inspect whether receiving preparation blocks architecture unnecessarily.' }));
  const convergenceReviews = pending.filter(feature => batch(feature)?.phase === 'convergence')
    .map(feature => ({ featureId: feature.id, checkIds: (batch(feature).checks ?? []).map(check => check.id),
      reason: 'Review mechanical aggregation separately from independent reasoning; preserve final acceptance.' }));
  const body = { version: 'delivery-efficiency-audit/1', projectId, runId, sourceDigest, authorityDigest,
    advisoryOnly: true, acceptanceCredit: false, counts, remainingDevelopment: development.length,
    readyFeatureIds: ready.map(feature => feature.id), mergeReviews, retainSeparate,
    parallelReviews, preparationReviews, convergenceReviews };
  return { ...body, auditDigest: digestJson(body) };
}

