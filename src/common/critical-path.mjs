import { assert } from './errors.mjs';

/** Dependency-path work estimate, not a wall-clock prediction or completion claim. */
export function criticalPathOrder(features) {
  const children = new Map(features.map(feature => [feature.id, []]));
  for (const feature of features) for (const parent of feature.dependsOn ?? []) children.get(parent)?.push(feature);
  const memo = new Map(), visiting = new Set();
  const score = feature => {
    if (memo.has(feature.id)) return memo.get(feature.id);
    assert(!visiting.has(feature.id), 'EFFICIENCY_GRAPH_INVALID', 'Cyclic execution graph.');
    visiting.add(feature.id);
    const next = (children.get(feature.id) ?? []).filter(child => child.state !== 'completed');
    const work = feature.state === 'completed' ? 0 : Math.max(1, Number(feature.metadata?.deliveryBatch?.sizing?.estimatedUnits) || 1);
    const result = work + Math.max(0, ...next.map(score));
    visiting.delete(feature.id); memo.set(feature.id, result); return result;
  };
  return [...features].sort((a, b) => score(b) - score(a)
    || children.get(b.id).length - children.get(a.id).length || a.id.localeCompare(b.id)).map(feature => feature.id);
}
