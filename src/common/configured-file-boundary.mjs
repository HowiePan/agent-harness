import { assert } from './errors.mjs';
import { safeProjectFile } from './project-file-policy.mjs';
import { cloneJson } from './clone-json.mjs';
import { validateContinuousExecution } from './continuous-execution.mjs';
export const validateFileBoundary = boundary => {
  assert(boundary?.version === 'project-boundary/1', 'PROJECT_BOUNDARY_REQUIRED', 'Declare project.fileBoundary explicitly.');
  for (const key of ['sourceRoots', 'sharedPaths', 'artifactRoots', 'protectedPaths']) {
    assert(Array.isArray(boundary[key]) && boundary[key].every(safeProjectFile)
      && new Set(boundary[key]).size === boundary[key].length, 'PROJECT_BOUNDARY_INVALID', `Invalid ${key}; use exact project-relative paths.`);
  }
  if (boundary.referencePaths !== undefined) {
    assert(Array.isArray(boundary.referencePaths) && boundary.referencePaths.every(safeProjectFile)
      && new Set(boundary.referencePaths).size === boundary.referencePaths.length, 'PROJECT_BOUNDARY_INVALID', 'Invalid referencePaths; use exact project-relative paths.');
  }
  assert(boundary.sourceRoots.length > 0, 'PROJECT_BOUNDARY_INVALID', 'At least one owned source root is required.');
  const overlaps = (a,b) => { a=a.toLowerCase(); b=b.toLowerCase(); return a===b||a.startsWith(b+'/')||b.startsWith(a+'/'); };
  assert(!boundary.artifactRoots.some(a => [...boundary.sourceRoots,...boundary.sharedPaths,...boundary.protectedPaths,...(boundary.referencePaths??[])].some(b=>overlaps(a,b))),
    'PROJECT_BOUNDARY_OVERLAP', 'Artifact roots cannot overlap source, shared, reference or protected paths.');
  return cloneJson(boundary);
};
export const applyConfiguredFileBoundary = (descriptor, boundary, executionPolicy) => {
  const continuousExecution=validateContinuousExecution(executionPolicy);
  if (continuousExecution) descriptor={...descriptor,policy:{...descriptor.policy,continuousExecution}};
  if (!boundary) return descriptor; // Legacy configuration retains its original strict contract.
  const value=validateFileBoundary(boundary);
  const referencePaths = value.referencePaths?.length ? value.referencePaths : undefined;
  return {...descriptor, policy:{...descriptor.policy,
    projectFilePolicy:{version:'project-files/1',mode:'project-owned',roots:[...value.sourceRoots,...value.sharedPaths],protectedPaths:value.protectedPaths,artifactRoots:value.artifactRoots,...(referencePaths?{referencePaths}:{})},
    qualityVerificationOutputs:value.artifactRoots, configuredFileBoundary:value}};
};
