import { assert } from './errors.mjs';
export const safeProjectFile = value => typeof value === 'string' && value.length > 0
  && !/[\\:*?\x00-\x1f]/.test(value) && !value.startsWith('/')
  && value.split('/').every(part => part && part !== '.' && part !== '..' && !/[. ]$/.test(part));

export const SERIAL_ACCESS_FALLBACK = 'execution-access-serial-fallback:';
const normalize = path => process.platform === 'win32' ? path.toLowerCase() : path;
export const accessPathContains = (root, path) => normalize(root) === normalize(path)
  || normalize(path).startsWith(`${normalize(root)}/`);
const overlaps = (a, b) => accessPathContains(a, b) || accessPathContains(b, a);

export function validateExecutionAccess(access) {
  assert(access?.version === 'execution-access/1'
    && Object.keys(access).every(key => ['version', 'readPaths', 'writePaths', 'reason'].includes(key))
    && typeof access.reason === 'string' && access.reason.trim()
    && ['readPaths', 'writePaths'].every(key => Array.isArray(access[key])
      && access[key].length <= 256 && access[key].every(safeProjectFile)
      && new Set(access[key].map(normalize)).size === access[key].length),
  'EXECUTION_ACCESS_INVALID', 'Declare complete, distinct project-relative read/write reservations and their rationale.');
  return access;
}

export function executionAccessOf(feature) {
  if (feature.reopenReason?.startsWith(SERIAL_ACCESS_FALLBACK)) return null;
  const access = feature.metadata?.deliveryBatch?.executionAccess;
  return access ? validateExecutionAccess(access) : null;
}

export function executionAccessConflict(a, b) {
  return a.writePaths.some(path => [...b.readPaths, ...b.writePaths].some(other => overlaps(path, other)))
    || b.writePaths.some(path => a.readPaths.some(other => overlaps(path, other)));
}

export const sharedWorkspaceLimit = (manifest, requested, features = []) => manifest?.capabilities?.includes('workspace-shared')
  ? Math.min(features.some(feature => executionAccessOf(feature)) ? 2 : 1, requested) : requested;

/** Attribute source only after all co-scheduled native tasks are terminal. */
export function attributeExecutionChanges({ state, dispatch, changedPaths }) {
  const feature = dispatch.featureSnapshot;
  const access = executionAccessOf(feature);
  if (!access) return null;
  assert(/^[a-f0-9]{64}$/.test(dispatch.execution?.accessGroup ?? ''), 'EXECUTION_ACCESS_UNBOUND', 'Missing packet-bound execution group.');
  const cohort = state.dispatches.filter(row => row.execution?.accessGroup === dispatch.execution.accessGroup
    && row.sourceSnapshotRef === dispatch.sourceSnapshotRef
    && row.sourceDigest === dispatch.sourceDigest && row.epoch === dispatch.epoch && row.generation === dispatch.generation);
  const claims = cohort.map(row => ({ row, access: executionAccessOf(row.featureSnapshot) }));
  assert(claims.every(item => item.access), 'EXECUTION_ACCESS_UNBOUND', 'Concurrent writers need packet-bound reservations.');
  for (let i = 0; i < claims.length; i++) for (let j = i + 1; j < claims.length; j++)
    assert(!executionAccessConflict(claims[i].access, claims[j].access), 'EXECUTION_ACCESS_CONFLICT', 'Concurrent packet reservations conflict.');
  const otherConcurrent = state.dispatches.some(row => row.dispatchId !== dispatch.dispatchId
    && row.epoch === dispatch.epoch && row.generation === dispatch.generation && row.sourceDigest === dispatch.sourceDigest
    && row.status !== 'committed' && row.status !== 'superseded');
  if (cohort.length === 1 && !otherConcurrent) return null;
  const own = [];
  for (const path of changedPaths) {
    const owners = claims.filter(item => item.access.writePaths.some(root => accessPathContains(root, path)));
    assert(owners.length === 1, 'EXECUTION_ACCESS_UNOWNED_CHANGE', `Changed path has no unique packet-bound writer: ${path}`);
    if (owners[0].row.dispatchId === dispatch.dispatchId) own.push(path);
  }
  return own;
}
