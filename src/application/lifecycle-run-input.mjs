/** The same immutable Plan lowering is used by commit and preparation-only inspection. */
export const lifecycleRunInput = (plan, carryoverSource = null) => ({
  projectId: plan.project.id,
  runId: plan.run.runId,
  profileId: plan.run.profileId,
  features: plan.run.features,
  ...(plan.run.metadata?.qualityRepairInventory ? { initialFindings: plan.run.metadata.qualityRepairInventory.findings }
    : plan.run.metadata?.qualityRepairInventories ? { initialFindings: Object.values(plan.run.metadata.qualityRepairInventories).flatMap(inventory => inventory.findings) } : {}),
  profileConfig: plan.run.profileConfig,
  artifactDigest: plan.run.artifactDigest,
  sourceDigest: plan.run.sourceDigest,
  executionWorkspaceRoot: plan.run.executionWorkspaceRoot,
  ...(carryoverSource ? { completionCarryover: { priorRunId: carryoverSource.runId,
    carryoverDigest: carryoverSource.metadata.completionCarryover.plan.carryoverDigest } } : {}),
  metadata: { ...(plan.run.metadata ?? {}), logicalTaskKey: plan.logicalTaskKey,
    lifecyclePlanDigest: plan.planDigest, commandIntent: plan.intent,
    lifecycleExecution: { runtimePluginId: plan.run.runtimePluginId, agentExecutionMode: plan.run.agentExecutionMode,
      executionConstraintDigest: plan.run.executionConstraintDigest, executionGrant: plan.run.executionGrant,
      authorizationSourceDigest: plan.run.sourceDigest, harnessArtifactDigest: plan.harness.artifactDigest,
      extensionDigest: plan.extension.digest }, stopCondition: plan.stopCondition },
});
