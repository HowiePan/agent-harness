import { lstatSync, readFileSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { matchesPinnedTextDigest } from '../../common/canonical.mjs';
import { assert } from '../../common/errors.mjs';
import { assertJsonSchema } from '../../common/json-schema.mjs';
import { assertFeatureFileAccess, withinOriginalFeatureScope } from '../../common/project-file-policy.mjs';
import { inlineDeliveryPlanSchema, planReferenceSchema } from './contracts/index.mjs';

export const PLAN_REFERENCE_VERSION = 'delivery-plan/1';
const MAX_PLAN_FILE_BYTES = 16 * 1024 * 1024;

const safeRelativePath = value => typeof value === 'string' && value.length > 0
  && !/[:\\\u0000-\u001f*?]/.test(value)
  && !value.startsWith('/') && !value.endsWith('/')
  && value.split('/').every(part => part && !['.', '..'].includes(part));

const matchesPrefix = (filePath, prefix) => typeof prefix === 'string' && prefix.length > 0
  && (filePath === prefix || filePath.startsWith(`${prefix.replace(/\/+$/, '')}/`));

export const isPlanReference = value => Boolean(
  value && typeof value === 'object' && !Array.isArray(value)
  && (value.planRef !== undefined || value.version === PLAN_REFERENCE_VERSION),
);

export const planReference = ({ path, sha256: digest }) => ({
  version: PLAN_REFERENCE_VERSION,
  planRef: { path, sha256: digest },
});

export const compactPlanReference = value => (
  isPlanReference(value) ? planReference(value.planRef) : value
);

/**
 * Read, integrity-verify, and schema-validate an external delivery-plan-v1 JSON file.
 */
export const readPlanReferenceFile = (path, expectedDigest) => {
  let stat;
  try { stat = lstatSync(path); } catch (error) {
    assert(false, 'PLAN_REFERENCE_INVALID', `Plan reference file cannot be read (${error.code ?? 'READ_ERROR'}): ${path}`);
  }
  assert(!stat.isSymbolicLink() && stat.isFile(), 'PLAN_REFERENCE_INVALID', 'Plan reference must resolve to a regular file.');
  assert(stat.size <= MAX_PLAN_FILE_BYTES, 'PLAN_REFERENCE_TOO_LARGE', 'Plan reference file exceeds the 16 MiB limit.');
  const bytes = readFileSync(path);
  assert(bytes.length === stat.size && matchesPinnedTextDigest(bytes, expectedDigest),
    'PLAN_REFERENCE_INPUT_STALE', 'Plan reference file does not match its pinned SHA-256 digest.');
  let parsed;
  try { parsed = JSON.parse(bytes.toString('utf8')); } catch (error) {
    assert(false, 'PLAN_REFERENCE_INVALID', `Plan reference file is not valid UTF-8 JSON: ${error.message}`);
  }
  assert(!isPlanReference(parsed), 'PLAN_REFERENCE_INVALID', 'Plan reference target must contain inline delivery-plan-v1 JSON.');
  assertJsonSchema(parsed, inlineDeliveryPlanSchema, { code: 'PLAN_REFERENCE_SCHEMA_INVALID', label: 'delivery-plan-v1' });
  return parsed;
};

/**
 * Validate containment and permissions for a planRef and return the verified inline plan object.
 */
export const readPlanReference = ({ state = null, feature = null, value, workspaceRoot = state?.metadata?.workspace?.root } = {}) => {
  assertJsonSchema(value, planReferenceSchema, { code: 'PLAN_REFERENCE_INVALID', label: 'planReference' });
  const refPath = value.planRef.path;
  assert(safeRelativePath(refPath), 'PLAN_REFERENCE_INVALID', `Plan reference path escapes workspace rules: ${refPath}`);
  assert(typeof workspaceRoot === 'string' && workspaceRoot.length > 0,
    'PLAN_REFERENCE_ROOT_REQUIRED', 'Plan reference resolution requires a workspace root.');
  const root = resolve(workspaceRoot);
  const rootPrefix = root.endsWith(sep) ? root : `${root}${sep}`;
  const resolvedPath = resolve(root, refPath);
  assert(resolvedPath.startsWith(rootPrefix), 'PLAN_REFERENCE_INVALID', `Plan reference path escapes workspace root: ${refPath}`);

  const protectedPaths = state?.metadata?.projectFilePolicy?.protectedPaths ?? [];
  assert(!protectedPaths.some(prefix => matchesPrefix(refPath, prefix)),
    'PLAN_REFERENCE_SCOPE_VIOLATION', `Plan reference points into a protected path: ${refPath}`);
  if (feature) {
    const forbidden = feature.forbiddenPaths ?? [];
    assert(!forbidden.some(prefix => matchesPrefix(refPath, prefix)),
      'PLAN_REFERENCE_SCOPE_VIOLATION', `Plan reference points into a forbidden path: ${refPath}`);
    if (state?.metadata?.projectFilePolicy && Array.isArray(feature.allowedPaths)) {
      assertFeatureFileAccess({ feature, policy: state.metadata.projectFilePolicy, path: refPath, workspaceRoot: root });
    }
    if (Array.isArray(feature.allowedPaths)) {
      assert(withinOriginalFeatureScope(feature, refPath),
        'PLAN_REFERENCE_SCOPE_VIOLATION', `Plan reference is outside allowedPaths: ${refPath}`);
    }
  }
  return readPlanReferenceFile(resolvedPath, value.planRef.sha256);
};

/**
 * Return the inline plan directly or resolve a compact planRef against the workspace.
 */
export const resolvePlanOutput = (value, options = {}) => (
  isPlanReference(value) ? readPlanReference({ ...options, value }) : value
);
