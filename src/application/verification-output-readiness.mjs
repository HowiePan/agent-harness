import { lstat, opendir } from 'node:fs/promises';
import { posix, resolve } from 'node:path';
import { digestJson } from '../common/canonical.mjs';
import { assertNoLinkPath } from '../common/paths.mjs';
import { safeProjectFile } from '../common/project-file-policy.mjs';
import { pathWithin, verificationPathArgument, verificationPathsOverlap } from '../common/verification-output-contract.mjs';
import { registeredVerificationOutputs } from './registered-verification-outputs.mjs';
import { authorizedOutputDirectory } from './delivery-output-bindings.mjs';

const historical = new Set(['closed', 'failed', 'incomplete', 'superseded']);

async function occupied(workspaceRoot, root) {
  const path = assertNoLinkPath(workspaceRoot, resolve(workspaceRoot, root), 'verification output path');
  const file = await lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (!file || !file.isDirectory()) return Boolean(file);
  const directory = await opendir(path);
  try { return Boolean(await directory.read()); }
  finally { await directory.close(); }
}

// Preview the current delivery graph without writing, reserving directories or
// checking future inputs that their producers have not created yet.
export async function inspectVerificationOutputReadiness({ state, project, workspaceRoot }) {
  if (historical.has(state.status)) return { checksInspected: 0, generatedChecks: 0, observations: [] };
  const routeIssues = new Map();
  const effective = registeredVerificationOutputs(state, project, { onUnresolved: (key, issue) => routeIssues.set(key, issue) });
  const openRoots = new Set(state.features.filter(feature => feature.state !== 'completed').map(feature => feature.logicalRoot));
  const all = state.features.flatMap(feature => (feature.metadata?.deliveryBatch?.checks ?? []).map(check => ({ feature, check })));
  const remaining = all.filter(({ feature }) => feature.state !== 'completed' || openRoots.has(feature.logicalRoot));
  const observations = [];
  const seen = new Map();
  let generatedChecks = 0;
  for (const { feature, check } of remaining) {
    const identity = { featureId: feature.id, checkId: check.id, approvedCheckDigest: digestJson(check) };
    const resolved = effective(check);
    if (resolved.outputGeneration) {
      authorizedOutputDirectory({ directory: resolved.outputGeneration.directory, feature, project, state, workspaceRoot });
      generatedChecks += 1;
      continue;
    }
    const issue = routeIssues.get(identity.approvedCheckDigest);
    if (issue) observations.push({ ...identity, ...issue });
    if (check.cacheable !== false) continue;
    const proof = check.command.slice(1).map(verificationPathArgument)
      .find(path => safeProjectFile(path) && posix.basename(path) === 'proof.json'
        && check.outputs.some(output => pathWithin(path, output)));
    if (!proof) continue;
    const root = posix.dirname(proof);
    if (!safeProjectFile(root)) continue;
    if (!seen.has(root)) seen.set(root, await occupied(workspaceRoot, root));
    if (seen.get(root)) {
      const consumers = all.filter(row => row.check !== check && row.check.inputs.some(input =>
        check.outputs.some(output => verificationPathsOverlap(input, output))))
        .map(row => ({ featureId: row.feature.id, checkId: row.check.id }));
      observations.push({ ...identity, code: 'DELIVERY_FIXED_PROOF_OUTPUT_OCCUPIED', root, consumers });
    }
  }
  return { checksInspected: remaining.length, generatedChecks, observations };
}
