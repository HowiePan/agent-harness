import { verifyDevelopmentSourceManifest } from './development-source.mjs';
import { createLocalDevelopmentInvocation } from './local-development-invocation.mjs';
import { loadProjectHarnessConfig } from './project-initialization.mjs';
import { ExtensionRegistry } from '../platform/extensions/registry.mjs';
import { createHarness } from './harness.mjs';
import { resolve } from 'node:path';
import { assert } from '../common/errors.mjs';
import { resolveLocalSourceProjectBindingsDir } from '../../integrations/codex/agent-harness-codex/hooks/local-source-route.mjs';

/** Inspection has no command admission, native adapter, or execution grant. */
export const inspectDevelopmentImplementationPreparation = async ({ manifestFile, target, workflowId, historicalExpectationDigest, cwd = process.cwd() }) => {
  const verified = await verifyDevelopmentSourceManifest(manifestFile);
  const { manifest } = verified;
  await createLocalDevelopmentInvocation({ projectRoot: manifest.projectRoot, configPath: manifest.configPath,
    controlRoot: manifest.controlRoot, dataRoot: manifest.dataRoot, cwd });
  const loaded = await loadProjectHarnessConfig(manifest.configPath, { projectRoot: manifest.projectRoot });
  const bindingsDir = resolve(manifest.dataRoot, 'development', 'local-codex', '.plugin-data');
  const route = await resolveLocalSourceProjectBindingsDir({ cwd: manifest.projectRoot,
    projectAlias: loaded.request.binding.alias, defaultBindingsDir: bindingsDir });
  assert(resolve(route) === bindingsDir, 'IMPLEMENTATION_PREPARATION_ROUTE_MISMATCH',
    'The actual local Hook route must select this development binding.');
  const extensions = await new ExtensionRegistry({ dataRoot: manifest.dataRoot,
    controlRoot: manifest.controlRoot, developmentMode: true }).loadInstalled();
  const harness = await createHarness({ controlRoot: manifest.controlRoot, dataRoot: manifest.dataRoot,
    // Source-link Extensions are verified by their registered source digests,
    // exactly as in the local visible Coordinator, rather than packaged brands.
    releaseIdentity: verified.releaseIdentity, extensions, strictProjectIdentity: false, initializeStorage: false });
  const plan = await harness.createLifecyclePlan({ projectId: loaded.request.binding.projectId,
    action: 'implement', target, ...(workflowId ? { workflowId } : {}), executionWorkspaceRoot: manifest.projectRoot });
  const preparation = await harness.inspectImplementationPreparation(plan, { historicalExpectationDigest });
  // Preparation can be lengthy; reject a changed runtime binding as well as source drift.
  const current = await verifyDevelopmentSourceManifest(manifestFile);
  if (current.manifest.manifestDigest !== manifest.manifestDigest) throw Object.assign(
    new Error('Development binding changed during implementation preparation.'), { code: 'IMPLEMENTATION_PREPARATION_STALE' });
  return { bindingGeneration: manifest.generation, localRouteVerified: true, ...preparation };
};
