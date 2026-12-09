import { digestJson,sha256 } from '../common/canonical.mjs';
import {readFile} from 'node:fs/promises';
import { assert } from '../common/errors.mjs';
import { diffWorkspaceSnapshots } from '../common/workspace-snapshot.mjs';
import { resolve } from 'node:path';
import { planApprovalSnapshot, reviewedPlanProposal } from '../flows/delivery-lifecycle/plan-approval.mjs';
import { CodexHostEffectJournal } from './codex-host-effect-journal.mjs';
import { readInterruptedWorkspaceDraft } from './interrupted-workspace-recovery.mjs';
import { readVerifiedRegistrationHold } from '../kernel/verified-registration-hold.mjs';
import { completionCarryoverDigest, implementationGraphDigest } from '../kernel/completion-carryover.mjs';
import { restoreInheritedRepairGraph } from '../kernel/inherited-dependency-repair.mjs';
import {readConfigurationSourceBridge} from './development-configuration-rebase.mjs';
import { readVerificationOutputSourceRecovery } from './verification-output-source-recovery.mjs';

const excludedPath = (path, excluded) => excluded.some(entry => {
  const normalized = String(entry).replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/$/, '');
  return normalized && (path === normalized || path.startsWith(`${normalized}/`)
    || (!normalized.includes('/') && path.split('/').includes(normalized)));
});

export const assessPlanSourceCompatibility = ({ planRun, baselineSnapshot, currentSnapshot, excluded = [] }) => {
  assert(baselineSnapshot?.digest === planRun.sourceDigest, 'PLAN_SOURCE_BASELINE_MISMATCH', 'Plan source evidence does not match its Authority snapshot.');
  const plan = planApprovalSnapshot(planRun);
  assert(plan?.reviewApproved, 'PLAN_SOURCE_REVIEW_REQUIRED', 'Source compatibility requires an independently reviewed plan.');
  const baseline = { ...baselineSnapshot, files: baselineSnapshot.files.filter(file => !excludedPath(file.path, excluded)) };
  const changedFiles = diffWorkspaceSnapshots(baseline, currentSnapshot);
  return {
    projectId: plan.projectId, runId: plan.runId, planDigest: plan.planDigest, artifactDigest: plan.artifactDigest,
    fromSourceDigest: planRun.sourceDigest, toSourceDigest: currentSnapshot.digest,
    changedFilesDigest: digestJson(changedFiles), changedFiles,
  };
};

export const planSourceCompatibilityDecisionId = assessment => `implementation-plan-source-compatible/${assessment.toSourceDigest}`;

export const matchingPlanSourceCompatibilityDecision = (planRun, assessment) => (planRun.decisions ?? []).find(decision =>
  (decision.id === 'implementation-plan-source-compatible' || decision.id === planSourceCompatibilityDecisionId(assessment))
  && decision.decision === 'approved' && decision.actor
  && decision.projectId === assessment.projectId && decision.runId === assessment.runId
  && decision.planDigest === assessment.planDigest && decision.artifactDigest === assessment.artifactDigest
  && decision.fromSourceDigest === assessment.fromSourceDigest && decision.toSourceDigest === assessment.toSourceDigest
  && decision.changedFilesDigest === assessment.changedFilesDigest) ?? null;

export const planSourceCompatibilitySatisfied = (planRun, assessment) =>
  Boolean(matchingPlanSourceCompatibilityDecision(planRun, assessment));

const safePath = value => typeof value === 'string' && value.length > 0
  && !value.includes('\\') && !value.includes(':') && !value.startsWith('/')
  && value.split('/').every(segment => segment && segment !== '.' && segment !== '..' && !segment.includes('*'));
const containsPath = (scope, path) => path === scope || path.startsWith(`${scope}/`);

export const assessAutomaticPlanSourceCompatibility = ({ planRun, assessment, implementationFeatures, policyPaths }) => {
  assert(Array.isArray(policyPaths) && policyPaths.every(safePath), 'PLAN_SOURCE_AUTO_PATH_INVALID', 'Automatic plan source paths must be safe project-relative paths.');
  const proposal = reviewedPlanProposal(planRun);
  const approvedPaths = (proposal?.proposedFeatures ?? [])
    .filter(feature => feature.projectId === planRun.projectId && feature.disposition === 'project-owned')
    .flatMap(feature => feature.allowedPaths ?? []).filter(safePath);
  const implementationPaths = (implementationFeatures ?? [])
    .filter(feature => feature.metadata?.stage === 'implementation' && feature.metadata?.sourcePolicy !== 'read-only')
    .flatMap(feature => feature.allowedPaths ?? []).filter(safePath);
  if (!assessment.changedFiles.length || !policyPaths.length || !approvedPaths.length || !implementationPaths.length) return null;
  if (!assessment.changedFiles.every(path => safePath(path)
    && policyPaths.some(scope => containsPath(scope, path))
    && approvedPaths.some(scope => containsPath(scope, path))
    && implementationPaths.some(scope => containsPath(scope, path)))) return null;
  return {
    mode: 'approved-plan-policy-paths',
    fromSourceDigest: assessment.fromSourceDigest,
    toSourceDigest: assessment.toSourceDigest,
    changedFilesDigest: assessment.changedFilesDigest,
    changedFiles: [...assessment.changedFiles],
    policyPathsDigest: digestJson(policyPaths),
  };
};

// Historical interventions and attempts can carry a Submission without its
// Dispatch. Only this Run's committed Dispatches advance its source chain.
const localSourceSubmissions = run => {
  const committed = new Set((run.dispatches ?? []).filter(dispatch => dispatch.status === 'committed')
    .map(dispatch => dispatch.dispatchId));
  return (run.submissions ?? []).filter(item => !item.supersededAt && committed.has(item.dispatchId));
};

const matchesCarriedGraph = (parent, current, link, graphDigest) => {
  if (graphDigest === implementationGraphDigest(current.features)) return true;
  const parentIds = new Set(parent.features.map(item => item.id));
  const additions = (current.metadata.dependencyRepairs ?? []).filter(item =>
    item.inheritedOwner && !parentIds.has(item.ownerFeatureId));
  if (!additions.length || !additions.every(repair => repair.originRunId === current.runId
    && current.events.some(event => event.type === 'execution.dependency-repair-requested'
      && event.sequence > link.sequence && event.repairId === repair.id && event.ownerFeatureId === repair.ownerFeatureId
      && event.sourceFeatureId === repair.sourceFeatureId && event.reviewSubmissionId === repair.reviewSubmissionId))) return false;
  const projected = restoreInheritedRepairGraph(parent.features,
    { ...current, metadata: { dependencyRepairs: additions } });
  return implementationGraphDigest(projected) === implementationGraphDigest(current.features);
};

// A replacement keeps the original approval start. Reconstruct its source
// prefix through sealed inbound carry-over, never through arbitrary counters.
const sourceSubmissionLineage = (run, priorRuns, sameRoot) => {
  const lineage = []; const visited = new Set();
  let current = run;
  while (current) {
    if (visited.has(current.runId)) return null;
    visited.add(current.runId); lineage.unshift(current);
    const link = (current.events ?? []).findLast(item => item.type === 'feature.completion-carried-over');
    if (!link) break;
    const parents = priorRuns.filter(item => item.runId === link.priorRunId && item.projectId === run.projectId);
    if (parents.length !== 1) return null;
    const parent = parents[0]; const claim = parent.metadata?.completionCarryover?.plan;
    const sameApproval = ['runId', 'planDigest', 'artifactDigest', 'originalSourceDigest', 'sourceDigest']
      .every(key => parent.metadata?.approvedPlan?.[key] === run.metadata.approvedPlan[key]);
    if (!sameApproval || !sameRoot(parent.metadata?.workspace?.root)
      || parent.metadata?.commandIntent?.action !== 'implement'
      || parent.metadata.commandIntent.target !== run.metadata.commandIntent.target
      || parent.metadata?.workflow?.id !== run.metadata?.workflow?.id || parent.status !== 'superseded'
      || parent.leases?.some(item => ['requested', 'active'].includes(item.status))
      || parent.dispatches?.some(item => ['requested', 'assigned', 'bound'].includes(item.status))
      || parent.metadata.supersededByRunId !== current.runId
      || parent.metadata.supersedePlanDigest !== current.metadata?.lifecyclePlanDigest
      || claim?.priorRunId !== parent.runId || claim.replacementRunId !== current.runId
      || claim.replacementPlanDigest !== current.metadata?.lifecyclePlanDigest
      || claim.sourceDigest !== parent.sourceDigest || claim.carryoverDigest !== link.carryoverDigest
      || claim.carryoverDigest !== completionCarryoverDigest(claim)
      || !parent.features?.some(item => item.metadata?.stage === 'implementation')
      || claim.implementationGraphDigest !== implementationGraphDigest(parent.features)
      || !matchesCarriedGraph(parent, current, link, claim.implementationGraphDigest)) return null;
    current = parent;
  }
  return lineage.flatMap(origin => localSourceSubmissions(origin).map(item => ({ item, origin })));
};

/** Preserve source progress already committed by an implementation Run for this exact approved plan. */
export const assessVerifiedImplementationContinuation = ({ planRun, planArtifact, priorRuns, currentSourceDigest, workspaceRoot, implementationFeatures, verifiedSourceRecoveries = [], projectFilePolicy = null }) => {
  const currentPaths = projectFilePolicy?.roots ?? (implementationFeatures ?? [])
    .filter(feature => feature.metadata?.stage === 'implementation' && feature.metadata?.sourcePolicy !== 'read-only')
    .flatMap(feature => feature.allowedPaths ?? []).filter(safePath);
  if (!currentPaths.length) return null;
  const sameRoot = value => typeof value === 'string' && (process.platform === 'win32'
    ? resolve(value).toLowerCase() === resolve(workspaceRoot).toLowerCase()
    : resolve(value) === resolve(workspaceRoot));
  const recoveryTargets = new Map();
  for (const { fromSourceDigest: from, toSourceDigest: to } of verifiedSourceRecoveries) {
    if (from === to) continue; // A zero-edit hold retires transport without advancing source.
    if (!recoveryTargets.has(from)) recoveryTargets.set(from, new Set());
    recoveryTargets.get(from).add(to);
  }
  for (const run of priorRuns ?? []) {
    const binding = run.metadata?.approvedPlan;
    if (run.projectId !== planRun.projectId || run.metadata?.commandIntent?.action !== 'implement'
      || run.metadata.commandIntent.target !== planRun.metadata?.commandIntent?.target
      || run.metadata?.workflow?.id !== planRun.metadata?.workflow?.id
      || !sameRoot(run.metadata?.workspace?.root) || run.sourceDigest !== currentSourceDigest
      || run.leases?.some(lease => lease.status === 'active')
      || run.dispatches?.some(dispatch => ['requested', 'bound'].includes(dispatch.status))
      || binding?.runId !== planRun.runId || binding.planDigest !== planArtifact.planDigest
      || binding.artifactDigest !== planArtifact.artifactDigest
      || binding.originalSourceDigest !== planRun.sourceDigest || !binding.sourceDigest) continue;
    const submitted = sourceSubmissionLineage(run, priorRuns, sameRoot);
    if (!submitted?.length || !submitted.some(({ item }) => item.changedFiles?.length)) continue;
    let digest = binding.sourceDigest;
    const bridge = expected => {
      const seen = new Set();
      while (digest !== expected && !seen.has(digest)) {
        seen.add(digest);
        const targets = recoveryTargets.get(digest);
        if (targets?.size !== 1) break;
        [digest] = targets;
      }
    };
    let valid = true;
    for (const { item, origin } of submitted) {
      if (item.inputSourceDigest !== digest) bridge(item.inputSourceDigest);
      const feature = origin.features?.find(candidate => candidate.id === item.featureId);
      const paths = item.changedFiles ?? [];
      if (item.inputSourceDigest !== digest || !item.outputSourceDigest || !item.submissionDigest
        || !item.evidenceRefs?.length || !feature
        || !paths.every(path => safePath(path)
          && (origin.metadata?.projectFilePolicy?.roots ?? feature.allowedPaths)?.some(scope => safePath(scope) && containsPath(scope, path))
          && !(origin.metadata?.projectFilePolicy?.protectedPaths ?? feature.forbiddenPaths ?? []).some(scope=>safePath(scope)&&containsPath(scope,path))
          && currentPaths.some(scope => containsPath(scope, path)))) { valid = false; break; }
      digest = item.outputSourceDigest;
    }
    if (digest !== currentSourceDigest) bridge(currentSourceDigest);
    if (valid && digest === currentSourceDigest && digest !== binding.sourceDigest) return {
      mode: 'verified-prior-implementation', priorRunId: run.runId,
      fromSourceDigest: binding.sourceDigest, toSourceDigest: currentSourceDigest,
      submissionDigests: submitted.map(({ item }) => item.submissionDigest),
    };
  }
  return null;
};

/** Carry an abandoned Dispatch's in-scope source delta as unverified work for a new Run. */
export const assessRecoveredImplementationContinuation = async ({ planRun, planArtifact, priorRuns, currentSnapshot,
  workspaceRoot, implementationFeatures, evidenceStore, controlRoot, dataRoot, readHostEffect = null, projectFilePolicy = null }) => {
  const implementationPaths = (implementationFeatures ?? [])
    .filter(feature => feature.metadata?.stage === 'implementation' && feature.metadata?.sourcePolicy !== 'read-only')
    .flatMap(feature => feature.allowedPaths ?? []).filter(safePath);
  const verifiedSourceRecoveries = [];
  // Configuration may change more than once across a sealed implementation
  // lineage. Later baselines preserve the exact earlier configuration bytes.
  const configurationOrigins=(priorRuns??[]).filter(origin=>
    (origin.metadata?.configurationRebase||origin.metadata?.continuousConfigurationRebase)
    &&origin.projectId===planRun.projectId&&origin.metadata.approvedPlan?.runId===planRun.runId
    &&origin.metadata.approvedPlan.planDigest===planArtifact.planDigest
    &&origin.metadata.approvedPlan.artifactDigest===planArtifact.artifactDigest
    &&resolve(origin.metadata?.workspace?.root??'')===resolve(workspaceRoot));
  const texts=new Map(),proofs=new Map();
  if(configurationOrigins.length){
    const currentText=await readFile(resolve(workspaceRoot,'harness.json'),'utf8');texts.set(sha256(currentText),currentText);
    for(const origin of configurationOrigins){
      const claim=origin.metadata.continuousConfigurationRebase??origin.metadata.configurationRebase;
      const record=await evidenceStore.read(claim.evidenceRef),proof=JSON.parse(record.bytes.toString('utf8'));
      const baselineRecord=await evidenceStore.read(proof.baselineRef),baseline=JSON.parse(baselineRecord.bytes.toString('utf8'));
      assert(record.metadata.projectId===origin.projectId&&record.metadata.runId===origin.runId
        &&baselineRecord.metadata.projectId===origin.projectId&&baselineRecord.metadata.runId===origin.runId,
      'CONFIGURATION_REBASE_INVALID','Configuration inventory belongs to another Authority.');
      for(const [text,snapshot] of [[proof.configurationText,proof.snapshot],[baseline.configText,baseline.snapshot]])
        if(typeof text==='string'&&sha256(text)===snapshot?.files.find(f=>f.path==='harness.json')?.sha256)texts.set(sha256(text),text);
      proofs.set(origin.runId,proof);
    }
    const seen=new Set();
    for(const origin of configurationOrigins){
      const proof=proofs.get(origin.runId),claim=origin.metadata.continuousConfigurationRebase??origin.metadata.configurationRebase;
      if(seen.has(claim.evidenceRef))continue;seen.add(claim.evidenceRef);
      const configurationText=texts.get(proof.snapshot?.files.find(f=>f.path==='harness.json')?.sha256);
      if(configurationText===undefined)continue; // no historical bytes, no bridge
      verifiedSourceRecoveries.push(await readConfigurationSourceBridge({origin,evidenceStore,
        currentSnapshot:proof.snapshot,workspaceRoot,projectFilePolicy,configurationText}));
    }
  }
  for (const origin of priorRuns ?? []) {
    const binding = origin.metadata?.approvedPlan;
    if (origin.projectId !== planRun.projectId
      || binding?.runId !== planRun.runId || binding.planDigest !== planArtifact.planDigest
      || binding.artifactDigest !== planArtifact.artifactDigest
      || resolve(origin.metadata?.workspace?.root ?? '') !== resolve(workspaceRoot)) continue;
    if (origin.metadata.verificationOutputSourceRecovery)
      verifiedSourceRecoveries.push(await readVerificationOutputSourceRecovery(origin, evidenceStore));
    if (origin.metadata.interruptedWorkspaceDraft)
      verifiedSourceRecoveries.push(await readInterruptedWorkspaceDraft({ state: origin, evidenceStore,
        controlRoot, dataRoot, readHostEffect }));
    if (origin.metadata.verifiedRegistrationHold)
      verifiedSourceRecoveries.push((await readVerifiedRegistrationHold(origin, evidenceStore)).claim);
  }
  if (verifiedSourceRecoveries.length) {
    const verified = assessVerifiedImplementationContinuation({ planRun, planArtifact, priorRuns,
      currentSourceDigest: currentSnapshot.digest, workspaceRoot, implementationFeatures, verifiedSourceRecoveries, projectFilePolicy });
    if (verified) return { ...verified, mode: verifiedSourceRecoveries.some(item => item.kind === 'verification-output-source-recovery')
      ? 'verified-implementation-with-verification-output-recovery'
      : verifiedSourceRecoveries.some(item => item.kind === 'configuration-only')
        ? 'verified-implementation-with-configuration-rebase' : 'verified-implementation-with-interrupted-draft',
      draftEvidenceRefs: verifiedSourceRecoveries.map(item => item.evidenceRef) };
  }
  for (const run of priorRuns ?? []) {
    if (run.status !== 'superseded' || !/^development-h[234]-recovery:[a-f0-9]{64}$/.test(run.metadata?.supersededReason ?? '')) continue;
    const verified = assessVerifiedImplementationContinuation({ planRun, planArtifact, priorRuns: [run],
      currentSourceDigest: run.sourceDigest, workspaceRoot, implementationFeatures });
    if (!verified) continue;
    const abandoned = run.dispatches.filter(dispatch => dispatch.status === 'superseded'
      && dispatch.sourceDigest === run.sourceDigest && dispatch.sourceSnapshotRef
      && !run.submissions.some(submission => submission.dispatchId === dispatch.dispatchId));
    if (abandoned.length !== 1) continue;
    const dispatch = abandoned[0];
    const lease = run.leases.find(item => item.dispatchId === dispatch.dispatchId && item.status === 'superseded');
    const feature = run.features.find(item => item.id === dispatch.featureId && item.metadata?.stage === 'implementation');
    const spawn = lease?.runtimeReceipt?.hostSpawnReceipt;
    if (!lease || !feature || !spawn?.effectId || !spawn.contract) continue;
    const effect = readHostEffect
      ? await readHostEffect(spawn.effectId, spawn.contract)
      : await new CodexHostEffectJournal({ controlRoot, dataRoot, contract: spawn.contract }).read(spawn.effectId, { required: true });
    if (effect.state !== 'contained' || effect.outcome?.reason !== 'development-run-recovery'
      || !['absent-after-interrupt', 'interrupted', 'already-terminal'].includes(effect.outcome.disposition)
      || effect.canonicalAgentName !== lease.agentId || effect.binding?.projectId !== run.projectId
      || effect.binding.runId !== run.runId || effect.binding.dispatchId !== dispatch.dispatchId
      || effect.binding.packetDigest !== dispatch.packetDigest
      || effect.binding.promptDigest !== lease.runtimeReceipt?.prompt?.promptDigest) continue;
    const evidence = await evidenceStore.read(dispatch.sourceSnapshotRef);
    if (evidence.metadata?.projectId !== run.projectId || evidence.metadata?.runId !== run.runId) continue;
    const baseline = JSON.parse(evidence.bytes.toString('utf8'));
    if (baseline.digest !== dispatch.sourceDigest) continue;
    const changedFiles = diffWorkspaceSnapshots(baseline, currentSnapshot);
    if (!changedFiles.length || !changedFiles.every(path => safePath(path)
      && feature.allowedPaths?.some(scope => safePath(scope) && containsPath(scope, path))
      && implementationPaths.some(scope => containsPath(scope, path)))) continue;
    return { mode: 'verified-prior-implementation-with-abandoned-dispatch', priorRunId: run.runId,
      fromSourceDigest: verified.fromSourceDigest, toSourceDigest: currentSnapshot.digest,
      submissionDigests: verified.submissionDigests, abandonedDispatchId: dispatch.dispatchId,
      hostEffectDigest: effect.effectDigest, changedFilesDigest: digestJson(changedFiles), changedFiles };
  }
  return null;
};
