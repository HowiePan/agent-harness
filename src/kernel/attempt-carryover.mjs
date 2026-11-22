import { assert } from '../common/errors.mjs';
import { digestJson, withoutKeys } from '../common/canonical.mjs';

const used = item => item.budgetKind === 'progress' ? item.used : item.failures;

/** Transfer counters from pinned Authority, never from caller-supplied numbers. */
export const resolveAttemptCarryover = async (input, features, store) => {
  const spec = input.attemptCarryover;
  if (!spec) return null;
  assert(Array.isArray(spec.sources) && spec.sources.length && Array.isArray(spec.logicalRoots) && spec.logicalRoots.length
    && new Set(spec.logicalRoots).size === spec.logicalRoots.length
    && new Set(spec.sources.map(item => item.runId)).size === spec.sources.length,
  'ATTEMPT_CARRYOVER_INVALID', 'Counter transfer requires distinct pinned sources and stable roots.');
  const roots = new Set(spec.logicalRoots);
  assert([...roots].every(root => features.some(item => item.logicalRoot === root)),
    'ATTEMPT_CARRYOVER_ROOT_MISMATCH', 'Every transferred root must exist in the new graph.');
  const sources = [];
  const attempts = {};
  const submissions = new Map();
  const interventions = new Map();
  const operatorStops = [];
  const exhausted = new Set();
  for (const pin of spec.sources) {
    assert(pin.runId !== input.runId, 'ATTEMPT_CARRYOVER_INVALID', 'A Run cannot inherit itself.');
    const prior = await store.read(input.projectId, pin.runId);
    assert(prior.authorityDigest === pin.authorityDigest
      && !prior.leases.some(item => ['requested', 'active'].includes(item.status))
      && !prior.dispatches.some(item => ['requested', 'assigned'].includes(item.status)),
    'ATTEMPT_CARRYOVER_SOURCE_CHANGED', 'Counter transfer requires the exact idle prior Authority.');
    sources.push({ runId: prior.runId,
      submissions: prior.submissions.map(item => ({ featureId: item.featureId, attemptBudgetKey: item.attemptBudgetKey })),
      metadata: { attemptBudgetExtensions: structuredClone(prior.metadata?.attemptBudgetExtensions ?? []) } });
    if (prior.metadata?.operatorStop) operatorStops.push(prior.metadata.operatorStop);
    for (const item of prior.metadata?.interruptionLedger ?? []) if (roots.has(item.logicalRoot)) {
      const existing = interventions.get(item.id);
      assert(!existing || digestJson(existing) === digestJson(item), 'INTERVENTION_CARRYOVER_CONFLICT', 'Intervention history cannot change across Runs.');
      interventions.set(item.id, structuredClone(item));
    }
    const owned = new Set(prior.features.filter(item => roots.has(item.logicalRoot)).map(item => item.id));
    for (const [key, item] of Object.entries(prior.attempts).filter(([, value]) => roots.has(value.logicalRoot))) {
      assert(item.key === key && Number.isSafeInteger(used(item)) && used(item) >= 0,
        'ATTEMPT_CARRYOVER_INVALID', 'Historical counters must retain their original identity and kind.');
      const selected = attempts[key];
      if (!selected || used(item) > used(selected) || used(item) === used(selected)
        && ((item.cycleGeneration??0)>(selected.cycleGeneration??0) || item.limit > selected.limit)) attempts[key] = structuredClone(item);
    }
    for (const item of prior.submissions.filter(row => owned.has(row.featureId) && row.result.status !== 'completed'
      && features.some(feature => feature.id === row.featureId))) {
      assert(item.submissionDigest === digestJson(withoutKeys(item, ['submissionDigest'])),
        'ATTEMPT_CARRYOVER_HISTORY_INVALID', 'Historical Submissions must retain their original digest.');
      submissions.set(item.submissionId, structuredClone(item));
    }
  }
  // Follow the actual transfer lineage. A different explicit task may reuse a
  // root name; its unrelated historical allowance is not this ledger's budget.
  const index = run => ({ runId: run.runId,
      attempts: Object.fromEntries(Object.entries(run.attempts ?? {}).filter(([, item]) => roots.has(item.logicalRoot))),
      metadata: { attemptCarryover: run.metadata?.attemptCarryover,
        completionCarryover: { priorRunId: run.metadata?.completionCarryover?.priorRunId },
        interruptionLedger: (run.metadata?.interruptionLedger ?? []).filter(item => roots.has(item.logicalRoot)) } });
  const all = [];
  for await (const run of store.scan ? store.scan(input.projectId, { select: index }) : await store.list(input.projectId)) {
    all.push(index(run));
  }
  const family = new Set(sources.map(item => item.runId));
  let changed;
  do {
    changed = false;
    for (const run of all) {
      const parents = [...(run.metadata?.attemptCarryover?.sources ?? []).map(item => item.runId),
        run.metadata?.completionCarryover?.priorRunId].filter(Boolean);
      if (!family.has(run.runId) && parents.some(id => family.has(id))) { family.add(run.runId); changed = true; }
    }
  } while (changed);
  for (const prior of all.filter(item => family.has(item.runId) && item.runId !== input.runId)) for (const [key, item] of Object.entries(prior.attempts)
    .filter(([, value]) => roots.has(value.logicalRoot))) {
    assert(attempts[key] && used(attempts[key]) >= used(item) && attempts[key].limit >= item.limit
      && (attempts[key].cycleGeneration??0)>=(item.cycleGeneration??0),
      'ATTEMPT_CARRYOVER_STALE', 'A newer counter or approved allowance exists for this stable root.');
  }
  for (const prior of all.filter(item => family.has(item.runId) && item.runId !== input.runId)) {
    for (const item of prior.metadata?.interruptionLedger ?? []) if (roots.has(item.logicalRoot)) {
      assert(interventions.has(item.id) && digestJson(interventions.get(item.id)) === digestJson(item),
        'INTERVENTION_CARRYOVER_STALE', 'A later intervention reservation cannot be discarded during recovery.');
    }
  }
  for (const [key, item] of Object.entries(attempts)) {
    item.exhausted = item.limit !== null && (item.cycleFailures??used(item)) >= item.limit;
    if (!item.exhausted) continue;
    const anchor = features.find(feature => feature.logicalRoot === item.logicalRoot
      && sources.some(source => source.submissions.some(submission => submission.featureId === feature.id && submission.attemptBudgetKey === key)));
    assert(anchor, 'ATTEMPT_CARRYOVER_ANCHOR_REQUIRED', 'An exhausted counter needs its stable original Feature for explicit budget approval.');
    exhausted.add(anchor.id);
  }
  return { attempts, submissions: [...submissions.values()], exhausted: [...exhausted], interruptions: [...interventions.values()],
    operatorStop: operatorStops.sort((left, right) => String(right.at).localeCompare(String(left.at)))[0] ?? null,
    receipt: { sources: spec.sources, logicalRoots: spec.logicalRoots, submissionIds: [...submissions.keys()] },
    extensions: sources.flatMap(source => source.metadata?.attemptBudgetExtensions ?? []) };
};
