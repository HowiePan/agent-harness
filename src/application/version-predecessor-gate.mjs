import { assert } from '../common/errors.mjs';

const planningActions = new Set(['requirements', 'plan', 'replan', 'amend']);
const versionPattern = /^V\d+\.\d+\.\d+$/;
const before = (left, right) => {
  const a = left.slice(1).split('.').map(BigInt);
  const b = right.slice(1).split('.').map(BigInt);
  for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i] < b[i];
  return false;
};

const compareDesc = (left, right) => (before(left, right) ? 1 : before(right, left) ? -1 : 0);

/** Require an explicit or automatically inferred lineage edge and independently published release evidence. */
export const verifyPlanningPredecessor = async ({ project, intent, readVersionRelease, listVersionReleases }) => {
  if (!planningActions.has(intent.action) || !versionPattern.test(intent.target ?? '')) return null;
  const predecessors = project.policy?.versionPredecessors;
  if (!predecessors) return null;
  const declared = predecessors?.[intent.target];
  if (declared !== undefined) {
    assert(typeof declared === 'string' && versionPattern.test(declared) && before(declared, intent.target),
      'PLANNING_PREDECESSOR_UNDECLARED', `Project must declare the predecessor of ${intent.target} before ${intent.action}.`);
    const release = await readVersionRelease(project.id, declared);
    assert(release?.state?.status === 'released' && release.formalReleaseStatus === 'git-published',
      'PLANNING_PREDECESSOR_NOT_RELEASED', `${intent.action} ${intent.target} requires a verified Git-published release of ${declared}.`,
      { target: intent.target, predecessor: declared, status: release?.formalReleaseStatus ?? 'unknown' });
    return { target: intent.target, predecessor: declared, publication: release.state.publication };
  }
  const candidates = ((await listVersionReleases?.(project.id)) ?? [])
    .filter(target => versionPattern.test(target) && before(target, intent.target))
    .sort(compareDesc);
  assert(candidates.length > 0,
    'PLANNING_PREDECESSOR_UNDECLARED', `Project must declare the predecessor of ${intent.target} before ${intent.action}.`);
  const releases = await Promise.all(candidates.map(async target => ({ target, release: await readVersionRelease(project.id, target) })));
  const published = releases.find(item => item.release?.state?.status === 'released' && item.release.formalReleaseStatus === 'git-published');
  assert(published,
    'PLANNING_PREDECESSOR_NOT_RELEASED', `${intent.action} ${intent.target} requires a verified Git-published release of ${releases[0].target}.`,
    { target: intent.target, predecessor: releases[0].target, status: releases[0].release?.formalReleaseStatus ?? 'unknown' });
  return { target: intent.target, predecessor: published.target, publication: published.release.state.publication };
};
