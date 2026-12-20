import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { newId } from '../../common/canonical.mjs';
import { applyDevelopmentPatchPlan, createDevelopmentPatchPlan, verifyDevelopmentPatchPlan } from '../../application/development-patch.mjs';
import { recoverDevelopmentRun, refreshPendingDevelopmentCarryover } from '../../application/development-run-recovery.mjs';
import { previewDevelopmentH4Migration } from '../../application/development-h4-preflight.mjs';
import { assert } from '../../common/errors.mjs';
import { createLocalDevelopmentInvocation } from '../../application/local-development-invocation.mjs';
import { applyProjectInitializationPlan, createProjectInitializationPlan, loadProjectHarnessConfig } from '../../application/project-initialization.mjs';
import { applyMigrationBudgetExtension, verifyMigrationBudgetExtension } from '../../application/development-budget-migration.mjs';
import { freezeDevelopmentPlanningTransition } from '../../application/development-planning-transition.mjs';
import { refreshLocalSourceRoute } from './local-source-route-refresh.mjs';
import { applyContinuousPolicyMigration } from '../../application/continuous-policy-migration.mjs';
import { createHarness } from '../../application/harness.mjs';

const LOCAL_CHANNELS = Object.freeze([
  {
    dir: 'local-codex',
    mismatchCode: 'LOCAL_CODEX_BINDING_MISMATCH',
    mismatchMessage: 'Local Codex binding does not match the development manifest.',
    configureModule: '../../../integrations/codex/agent-harness-codex/scripts/configure-bindings.mjs',
  },
  {
    dir: 'local-antigravity',
    mismatchCode: 'LOCAL_ANTIGRAVITY_BINDING_MISMATCH',
    mismatchMessage: 'Local Antigravity binding does not match the development manifest.',
    configureModule: '../../../integrations/antigravity/scripts/configure-bindings.mjs',
  },
]);

const readLocalChannelBindings = async (manifestFile, manifest, channel) => {
  const pluginRoot = resolve(manifest.dataRoot, 'development', channel.dir);
  const bindingFile = resolve(pluginRoot, '.plugin-data', 'bindings.json');
  let existing;
  try { existing = JSON.parse(await readFile(bindingFile, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return { channel, pluginRoot, bindingFile, existing: null }; throw error; }
  if (existing.harness?.release?.mode !== 'source-link'
    || resolve(existing.harness.release.developmentManifest) !== resolve(manifestFile)
    || resolve(existing.harness.controlRoot) !== resolve(manifest.controlRoot)
    || resolve(existing.harness.dataRoot) !== resolve(manifest.dataRoot)) {
    throw Object.assign(new Error(channel.mismatchMessage), { code: channel.mismatchCode });
  }
  return { channel, pluginRoot, bindingFile, existing };
};

const readAllLocalChannelBindings = async (manifestFile, manifest) =>
  Promise.all(LOCAL_CHANNELS.map(channel => readLocalChannelBindings(manifestFile, manifest, channel)));

export const refreshLocalChannelBindings = async (manifestFile, manifest, initialization = null) => {
  const states = await readAllLocalChannelBindings(manifestFile, manifest);
  const alias = initialization?.receipt?.hostBinding?.alias ?? null;
  const refreshedFiles = [];
  for (const { channel, pluginRoot, existing } of states) {
    if (alias ? !existing?.projects?.[alias] : !existing?.projects || Object.keys(existing.projects).length === 0) continue;
    const projectSpecs = Object.entries(existing.projects).map(([name, project]) => `${name}|${project.projectId}|${project.profileId}|${project.extensionId}|${project.workspaceRoot}`);
    const workspaceSpecs = Object.entries(existing.workspaces ?? {}).map(([name, workspace]) => `${name}|${workspace.workspaceId}|${workspace.executionTargetId}|${workspace.workspaceRoot}`);
    const workflowSpecs = [...Object.entries(existing.projects), ...Object.entries(existing.workspaces ?? {})].flatMap(([name, binding]) =>
      (alias && name === alias ? initialization.receipt.hostBinding.workflows : binding.workflows ?? []).map(workflow => `${name}|${workflow.id}|${workflow.version}|${workflow.artifactDigest}|${workflow.profileId}|${workflow.extensionId}`));
    const { configureBindings } = await import(channel.configureModule);
    const refreshed = await configureBindings({
      pluginRoot,
      controlRoot: manifest.controlRoot,
      entrypoint: existing.harness.entrypoint,
      dataRoot: manifest.dataRoot,
      memoryRoot: existing.harness.memoryRoot,
      projectSpecs,
      workspaceSpecs,
      workflowSpecs,
      developmentManifest: manifestFile,
    });
    if (initialization) await refreshLocalSourceRoute({ bindingsDir: resolve(pluginRoot, '.plugin-data'), controlRoot: manifest.controlRoot, initialization });
    refreshedFiles.push(refreshed.bindingFile);
  }
  return refreshedFiles[0] ?? null;
};

// Preserved export name for CLI boundary compatibility; refreshes all bound local channels.
export const refreshLocalCodexBindings = refreshLocalChannelBindings;

const rebind = async (manifest, { commandId, decision, developmentInvocation, expectedConfig = null }) => {
  const loaded = await loadProjectHarnessConfig(manifest.configPath, { projectRoot: manifest.projectRoot });
  const releaseIdentity = { version: manifest.release.version, artifactDigest: manifest.release.artifactDigest, verified: true, development: true };
  const initPlan = await createProjectInitializationPlan(manifest.configPath, { projectRoot: loaded.projectRoot, controlRoot: manifest.controlRoot, dataRoot: manifest.dataRoot, releaseIdentity, mode: 'source-link' });
  assert(!expectedConfig || initPlan.configDigest === expectedConfig.configDigest
    && initPlan.bootstrapPlan.expectedProjectRevision === expectedConfig.projectRevision,
  'VERIFICATION_OUTPUT_SOURCE_RECOVERY_INVALID', 'The project configuration or registration changed after recovery validation.');
  return applyProjectInitializationPlan(initPlan, { controlRoot: manifest.controlRoot, dataRoot: manifest.dataRoot, releaseIdentity, commandId: `${commandId}.rebind`, authorityDecision: decision, developmentInvocation });
};

export const recoverLocalDevelopmentRun = input => recoverDevelopmentRun({ ...input,
  rebindOutputConfiguration: async ({ manifest, project, configDigest }) => {
    await readAllLocalChannelBindings(input.manifestFile, manifest);
    const developmentInvocation = await createLocalDevelopmentInvocation({ projectRoot: manifest.projectRoot,
      configPath: manifest.configPath, controlRoot: manifest.controlRoot, dataRoot: manifest.dataRoot, cwd: input.cwd });
    const initialization = await rebind(manifest, { commandId: `${input.commandId}.config-${project.revision}`,
      developmentInvocation, expectedConfig: { configDigest, projectRevision: project.revision } });
    await refreshLocalChannelBindings(input.manifestFile, manifest, initialization);
  },
});

export const applySourcePatch = async (plan, { decision, commandId, cwd = process.cwd(), h4MigrationRunId = null, h4IdleRebind = false, budgetExtension = null, skipCarryoverRefresh = false }) => {
  const patchManifest = JSON.parse(await readFile(resolve(plan.manifestFile), 'utf8'));
  await readAllLocalChannelBindings(plan.manifestFile, patchManifest);
  const developmentInvocation = decision ? null : await createLocalDevelopmentInvocation({ projectRoot: patchManifest.projectRoot, configPath: patchManifest.configPath, controlRoot: plan.controlRoot, dataRoot: plan.dataRoot, cwd });
  const patched = await applyDevelopmentPatchPlan(plan, { commandId, authorityDecision: decision, developmentInvocation, h4MigrationRunId, h4IdleRebind, budgetExtension });
  const initialization = plan.disposition.requiresRebind ? await rebind(patched.manifest, { commandId, decision, developmentInvocation }) : null;
  const bindingFile = await refreshLocalChannelBindings(plan.manifestFile, patched.manifest, initialization);
  const carryoverRefresh = skipCarryoverRefresh ? null : await refreshPendingDevelopmentCarryover({ manifestFile: plan.manifestFile,
    commandId: `${commandId}.carryover`, cwd });
  return { ...patched, initialization, bindingFile, carryoverRefresh,
    continuation: plan.disposition.requiresNewRun ? 'internal-recovery-required' : 'continue-same-run' };
};

/** Explicit H4 new-Run migration; ordinary dev sync never enters this route. */
export const migrateDevelopmentSource = async (manifestFile, { runId, decision = null,
  noActiveRun = false, commandId, budgetExtension = null, forAmendment = null, verificationOutputRepair = null,
  continuousPolicyMigration = null, cwd = process.cwd() } = {}) => {
  assert(commandId && Boolean(runId) !== noActiveRun, 'DEVELOPMENT_H4_MIGRATION_INPUT_REQUIRED', 'H4 migration requires a stable command ID and exactly one of an exact Run ID or --no-active-run.');
  let plan = await createDevelopmentPatchPlan(manifestFile);
  assert(plan.level === 'H4' && plan.changes.length > 0, 'DEVELOPMENT_H4_MIGRATION_NOT_REQUIRED', 'The current source has no pending H4 migration.');
  const manifest = JSON.parse(await readFile(resolve(manifestFile), 'utf8'));
  assert(!forAmendment || runId && !noActiveRun && !budgetExtension,
    'DEVELOPMENT_H4_AMENDMENT_SCOPE', 'Planning transition requires one exact idle Run and a registered change; no budget is added.');
  assert(!budgetExtension || !noActiveRun, 'DEVELOPMENT_BUDGET_MIGRATION_SCOPE_MISMATCH', 'Budget migration requires an exact Run.');
  assert(!verificationOutputRepair || runId && !forAmendment && !budgetExtension,
    'DEVELOPMENT_H4_OUTPUT_REPAIR_SCOPE', 'Verification output recovery requires one exact idle Run and no amendment or budget change.');
  assert(!continuousPolicyMigration || runId && !forAmendment && !budgetExtension && !verificationOutputRepair
    && typeof continuousPolicyMigration.baselineRef === 'string'
    && typeof continuousPolicyMigration.firstPendingFeatureId === 'string', 'DEVELOPMENT_H4_POLICY_MIGRATION_SCOPE',
  'Policy migration requires its sealed baseline and its own single idle Run transition.');
  await verifyMigrationBudgetExtension({ manifest, runId, budgetExtension });
  if (noActiveRun) assert(plan.activeRuns.length === 0, 'DEVELOPMENT_H4_MIGRATION_RUN_CHANGED', 'Idle H4 rebind requires no active Runs.');
  const preview = noActiveRun
    ? { bindingId: plan.bindingId, activeRuns: 0, sourceDigest: plan.after.sourceDigest }
    : await previewDevelopmentH4Migration({ plan, manifest, runId, forAmendment, verificationOutputRepair,
      continuousPolicyBaselineRef: continuousPolicyMigration?.baselineRef });
  if (forAmendment) {
    const freeze = await freezeDevelopmentPlanningTransition({ plan, manifest, preview, commandId, cwd });
    const frozenPlan = await createDevelopmentPatchPlan(manifestFile);
    assert(frozenPlan.level === 'H4' && frozenPlan.after.runtimeDigest === plan.after.runtimeDigest
      && frozenPlan.activeRuns.length === 1 && frozenPlan.activeRuns[0].authorityDigest === freeze.authorityDigest,
    'DEVELOPMENT_PLANNING_TRANSITION_STALE', 'Source or Authority changed while freezing the old Run.');
    const patched = await applySourcePatch(frozenPlan, { decision, commandId, cwd, h4MigrationRunId: runId, skipCarryoverRefresh: true });
    return { plan: frozenPlan, preview, freeze, ...patched, continuation: 'amend-command-ready',
      runCreated: false, implementationStarted: false };
  }
  if (continuousPolicyMigration) {
    assert(preview.firstPendingFeatureId === continuousPolicyMigration.firstPendingFeatureId,
      'DEVELOPMENT_H4_POLICY_MIGRATION_SCOPE', 'The verified first pending Feature changed.');
    const { projectRoot, configPath, controlRoot, dataRoot } = manifest;
    await createLocalDevelopmentInvocation({ projectRoot, configPath, controlRoot, dataRoot, cwd });
    const releaseIdentity = { version: manifest.release.version, artifactDigest: manifest.release.artifactDigest,
      verified: true, development: true };
    const harness = await createHarness({ controlRoot, dataRoot, releaseIdentity,
      strictProjectIdentity: false, initializeStorage: false });
    const state = await harness.authorityStore.read(preview.projectId, runId);
    assert(state.authorityDigest === preview.priorAuthorityDigest,
      'DEVELOPMENT_H4_MIGRATION_RUN_CHANGED', 'Authority changed after the execution policy preview.');
    const { state: rebased } = await applyContinuousPolicyMigration({ state,
      project: await harness.projectRegistry.get(preview.projectId), evidenceStore: harness.evidenceStore,
      kernel: harness.kernel, baselineRef: continuousPolicyMigration.baselineRef,
      approval: continuousPolicyMigration.approval, commandId: `${commandId}.continuous-policy`,
      expectedSourceDigest: preview.replacementSourceDigest });
    const currentPlan = await createDevelopmentPatchPlan(manifestFile);
    assert(currentPlan.level === 'H4' && currentPlan.after.sourceDigest === plan.after.sourceDigest
      && currentPlan.manifestDigest === plan.manifestDigest && currentPlan.activeRuns.length === 1
      && currentPlan.activeRuns[0].authorityDigest === rebased.authorityDigest,
    'DEVELOPMENT_H4_MIGRATION_RUN_CHANGED', 'Harness binding or Authority changed after the policy rebase.');
    plan = currentPlan;
  }
  const patched = await applySourcePatch(plan, { decision, commandId, cwd, h4MigrationRunId: runId, h4IdleRebind: noActiveRun, budgetExtension });
  if (noActiveRun) return { plan, preview, ...patched, continuation: 'new-lifecycle-command-ready' };
  const budgetAddition = await applyMigrationBudgetExtension({ manifestFile, patchReceipt: patched.receipt, commandId: `${commandId}.budget` });
  const recovery = await recoverDevelopmentRun({ manifestFile, runId, commandId: `${commandId}.recover`, cwd, verificationOutputRepair });
  return { plan, preview, ...patched, ...(budgetAddition ? { budgetAddition } : {}), recovery,
    continuation: recovery.continuation === 'new-quality-command-ready'
      ? 'new-quality-command-ready' : 'replacement-lifecycle-command-ready' };
};

export const syncDevelopmentSource = async (manifestFile, { decision = null, commandId = newId('dev-sync'), forceRebind = false, cwd = process.cwd() } = {}) => {
  const plan = await createDevelopmentPatchPlan(manifestFile);
  if (plan.changes.length) return { plan, ...await applySourcePatch(plan, { decision, commandId, cwd }) };
  const { manifest } = await verifyDevelopmentPatchPlan(plan);
  const channelStates = await readAllLocalChannelBindings(plan.manifestFile, manifest);
  const staleBinding = channelStates.some(item => item.existing?.harness?.release?.pointerDigest && item.existing.harness.release.pointerDigest !== manifest.manifestDigest);
  if (!forceRebind) {
    const bindingFile = staleBinding ? await refreshLocalChannelBindings(plan.manifestFile, manifest, null) : null;
    return { unchanged: true, planDigest: plan.planDigest,
      ...(bindingFile ? { bindingFile } : {}),
      carryoverRefresh: await refreshPendingDevelopmentCarryover({ manifestFile, commandId: `${commandId}.carryover`, cwd }),
      continuation: 'continue-same-run' };
  }
  const developmentInvocation = decision ? null : await createLocalDevelopmentInvocation({ projectRoot: manifest.projectRoot, configPath: manifest.configPath, controlRoot: manifest.controlRoot, dataRoot: manifest.dataRoot, cwd });
  const initialization = await rebind(manifest, { commandId, decision, developmentInvocation });
  const bindingFile = await refreshLocalChannelBindings(plan.manifestFile, manifest, initialization);
  return { unchanged: true, planDigest: plan.planDigest, initialization, bindingFile, continuation: 'internal-recovery-required' };
};
