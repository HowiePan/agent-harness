import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { digestJson, sha256, withoutKeys } from '../common/canonical.mjs';
import { assert } from '../common/errors.mjs';
import { assertNoLinkPath } from '../common/paths.mjs';
import { captureWorkspace, diffWorkspaceSnapshots } from '../common/workspace-snapshot.mjs';
import { pathWithin } from '../common/verification-output-contract.mjs';
import { projectInputPathPermitted } from './diagnostic-input-discovery.mjs';
import { registeredVerificationOutputs } from './registered-verification-outputs.mjs';
import { inspectHistoricalSealRetries } from './verification-output-recovery.mjs';
import { assessDiagnosis } from './interruption-diagnosis.mjs';
import { inspectDependencyRepair, reserveDependencyRepair } from '../kernel/dependency-repair.mjs';
import { submissionAttempt } from '../kernel/attempt-budget.mjs';
import { readVerifiedRunRecord } from './authority-history-reader.mjs';

const kind = 'verification-output-source-recovery';
const readerKind = 'verification-reader-source-recovery';
const historicalReaderKind = 'historical-seal-reader-source-recovery';
export const outputBindingRecoveryPrefix = 'development-output-binding-recovery:';
const invalid = 'VERIFICATION_OUTPUT_SOURCE_RECOVERY_INVALID';
const require = (condition, message) => assert(condition, invalid, message);
const fileHash = (snapshot, path) => snapshot.files.find(file => file.path === path)?.sha256;
const validSnapshot = (snapshot, root, digest) => snapshot?.root === root && snapshot.digest === digest
  && Array.isArray(snapshot.files) && digestJson(snapshot.files) === digest;

function verifyDelta({ state, before, after, files, beforeConfig, afterConfig, check, feature, repairMode }) {
  const changedPaths = diffWorkspaceSnapshots(before, after);
  const policy = state.metadata.projectFilePolicy;
  const readerRepair = [readerKind, historicalReaderKind].includes(repairMode);
  require(Array.isArray(files) && files.length >= 1 && files.length <= 32
    && digestJson(files.map(file => file.path)) === digestJson(changedPaths)
    && (readerRepair ? !changedPaths.includes('harness.json') : changedPaths.includes('harness.json')),
  'Supply the complete, sorted list of exact maintenance changes.');
  for (const file of files) {
    const { path, beforeSha256, afterSha256 } = file;
    require(/^[a-f0-9]{64}$/.test(beforeSha256) && /^[a-f0-9]{64}$/.test(afterSha256)
      && fileHash(before, path) === beforeSha256 && fileHash(after, path) === afterSha256,
    `Source hashes changed for ${path}.`);
    if (path === 'harness.json') continue;
    require(projectInputPathPermitted(path, policy) && !policy.artifactRoots.some(root => pathWithin(path, root))
      && /\.(?:py|js|mjs|cjs|ps1|sh)$/.test(path) && feature.allowedPaths.some(root => pathWithin(path, root))
      && !feature.forbiddenPaths.some(root => pathWithin(path, root))
      && check.inputs.some(root => pathWithin(path, root)), `Outside the approved verification adapter inputs: ${path}.`);
  }
  require(sha256(beforeConfig) === fileHash(before, 'harness.json') && sha256(afterConfig) === fileHash(after, 'harness.json'),
    'Project configuration bytes must match both sealed source inventories.');
  if (readerRepair) {
    require(beforeConfig === afterConfig, 'Reader repair cannot change project configuration or permissions.');
    return null;
  }
  const previous = JSON.parse(beforeConfig), current = JSON.parse(afterConfig);
  const { verificationOutputBindings, ...input } = current.project.input;
  const { verificationOutputBindings: priorBindings, ...priorInput } = previous.project.input;
  require(verificationOutputBindings && digestJson({ ...previous, project: { ...previous.project, input: priorInput } })
    === digestJson({ ...current, project: { ...current.project, input } }),
  'Only verification output binding registration may change project configuration.');
  if (priorBindings) {
    const { checks, ...options } = verificationOutputBindings;
    const { checks: oldChecks, ...oldOptions } = priorBindings;
    const addition = Array.isArray(checks) && checks.at(-1);
    require(Array.isArray(oldChecks) && Array.isArray(checks) && checks.length === oldChecks.length + 1
      && digestJson(options) === digestJson(oldOptions) && digestJson(checks.slice(0, -1)) === digestJson(oldChecks)
      && addition?.approvedCheckDigest === digestJson(check) && addition.outputGeneration
      && Object.keys(addition).sort().join(',') === 'approvedCheckDigest,outputGeneration',
    'Append only an output generation for the exact blocked verification check.');
  } else require(files.length >= 2, 'Initial registration requires its verification adapter source change.');
  return { verificationOutputBindings, priorBindings };
}

function resolveRecoveredCheck({ state, project, check, bindings }) {
  const rebase = state.metadata.approvedPlan?.verificationOutputBindingRebase;
  if (!bindings?.priorBindings) return registeredVerificationOutputs(state, project)(check);
  const priorProject = { ...project, policy: { ...project.policy, verificationOutputBindings: bindings.priorBindings } };
  const previous = registeredVerificationOutputs(state, priorProject)(check);
  require(!previous.outputGeneration, 'Maintenance cannot replace existing output transport.');
  if (!rebase) return registeredVerificationOutputs(state, project)(check);
  // Validate the original approval's rebase against the old table before projecting
  // the exact addition. The replacement Run will derive its own trusted rebase.
  const nextRebase = { ...withoutKeys(rebase, ['rebaseDigest']), registeredBindingsDigest: digestJson(bindings.verificationOutputBindings) };
  const approvedPlan = { ...state.metadata.approvedPlan,
    verificationOutputBindingRebase: { ...nextRebase, rebaseDigest: digestJson(nextRebase) } };
  return registeredVerificationOutputs({ ...state, metadata: { ...state.metadata, approvedPlan } }, project)(check);
}

export async function prepareVerificationOutputSourceRecovery({ state, project, receipt, patchPlan, configurationBinding,
  request, evidenceStore, authorityStore, lineageStore }) {
  const level = receipt?.level ?? patchPlan?.level;
  const patch = receipt ?? patchPlan;
  const configurationOnly = !patch && configurationBinding?.artifactDigest === state.artifactDigest
    && configurationBinding?.projectId === state.projectId && configurationBinding.workspaceRoot === state.metadata.workspace.root
    && request?.kind === kind && request.files?.length === 1 && request.files[0].path === 'harness.json';
  const patchCoversRun = (receipt && ['H2', 'H3'].includes(level) || level === 'H4' && request?.kind === kind
      && (receipt ? receipt.migrationRunId === state.runId : patchPlan.activeRuns.length === 1))
    && (patch?.affectedRuns ?? patch?.activeRuns)?.some(row => row.runId === state.runId
      && row.authorityDigest === state.authorityDigest && row.sourceDigest === state.sourceDigest);
  require([kind, readerKind, historicalReaderKind].includes(request?.kind) && request.version === '1.0' && request.expectedRevision === state.revision
    && request.authorityDigest === state.authorityDigest && request.sourceDigest === state.sourceDigest
    && (configurationOnly || patchCoversRun),
  'Recovery requires the matching idle Run and either its patch receipt or an exact configuration-only binding.');
  require(state.status === 'ready' && state.metadata.commandIntent.action === 'implement'
    && !state.metadata.operatorStop?.requested && !state.metadata.verificationOutputSourceRecovery
    && !state.leases.some(row => row.status === 'active')
    && !state.dispatches.some(row => ['requested', 'assigned', 'bound'].includes(row.status)),
  'This maintenance route requires an idle implementation Run.');
  const feature = state.features.find(row => row.id === request.featureId);
  const check = feature?.metadata?.deliveryBatch?.checks.find(row => digestJson(row) === request.checkDigest);
  const submission = state.submissions.findLast(row => row.featureId === feature?.id && !row.supersededAt);
  const assessment = state.decisions.find(row => row.kind === 'execution-intervention-assessment'
    && row.evidenceRef === request.assessmentRef && row.sourceDigest === state.sourceDigest
    && row.featureId === feature?.id && row.sourceSubmissionId === submission?.submissionId);
  require(feature?.state === 'blocked' && check && !check.outputGeneration && check.cacheable === false
    && feature.dependsOn.every(id => state.features.some(row => row.id === id && row.state === 'completed'))
    && submission?.result.status === 'blocked' && submission.submissionDigest === digestJson(withoutKeys(submission, ['submissionDigest']))
    && assessment
    && assessment.assessment.boundaries.some(row => row.classification === 'contract-change' || row.classification === 'external-prerequisite'),
  'The original verification check and its assessed blocker must still be present.');
  const diagnosis = await evidenceStore.read(request.assessmentRef);
  require(diagnosis.metadata.projectId === state.projectId && diagnosis.metadata.runId === state.runId
    && diagnosis.metadata.sourceDigest === state.sourceDigest && diagnosis.metadata.labels.includes('interruption-assessment'),
  'The diagnostic evidence belongs to a different source or Run.');
  const readerRepair = request.kind !== kind;
  let historicalSeal;
  if (request.kind === readerKind) assertReaderRepair(state, feature, assessment, request.files);
  if (request.kind === historicalReaderKind) {
    const [retry] = await inspectHistoricalSealRetries({ state, featureId: feature.id, evidenceStore, authorityStore, lineageStore });
    historicalSeal = retry?.inspection;
    assertHistoricalReaderRepair(state, check, assessment, request.files, historicalSeal);
  }
  const root = state.metadata.workspace.root;
  const dispatch = state.dispatches.findLast(row => row.sourceDigest === state.sourceDigest && row.sourceSnapshotRef);
  require(dispatch, 'The idle Run has no authenticated source snapshot.');
  const record = await evidenceStore.read(dispatch.sourceSnapshotRef);
  const before = JSON.parse(record.bytes);
  require(record.metadata.projectId === state.projectId && record.metadata.runId === state.runId
    && record.metadata.sourceDigest === state.sourceDigest && record.metadata.labels.includes('workspace-snapshot')
    && record.metadata.epoch === dispatch.epoch && record.metadata.generation === dispatch.generation
    && validSnapshot(before, root, state.sourceDigest), 'The source snapshot differs from the original Dispatch.');
  const after = await captureWorkspace(root, { excluded: project.workspace.excluded ?? [] });
  const configPath = assertNoLinkPath(root, resolve(root, 'harness.json'), 'verification output binding configuration');
  const afterConfig = await readFile(configPath, 'utf8');
  const files = request.files;
  if (configurationOnly) require(sha256(afterConfig) === configurationBinding.configDigest,
    'Configuration changed after its binding was verified.');
  const bindings = verifyDelta({ state, before, after, files, beforeConfig: request.beforeConfig, afterConfig, check, feature,
    repairMode: readerRepair ? readerKind : undefined });
  require((readerRepair || digestJson(bindings.verificationOutputBindings) === digestJson(project.policy.verificationOutputBindings))
    && digestJson(project.policy.projectFilePolicy) === digestJson(state.metadata.projectFilePolicy),
  'Maintenance cannot change the project file policy.');
  const effective = resolveRecoveredCheck({ state, project, check, bindings });
  require(readerRepair || (effective.outputGeneration && check.outputs.every(path => pathWithin(path, effective.outputGeneration.root))),
    'The trusted Project Descriptor must resolve the original fixed outputs.');
  const blocked = assessment.disposition === 'blocked' && assessment.assessment.issues.length === 0;
  if (configurationOnly) require(blocked, 'Configuration-only recovery requires an independently verified blocker.');
  const dependencyReturn = blocked ? null : await prepareOutputDependencyReturn({ state, feature, assessment, submission,
    evidenceStore, before, files, level, readerRepair });
  const proof = { kind, version: '1.0', projectId: state.projectId, runId: state.runId, authorityDigest: state.authorityDigest,
    priorRevision: state.revision, patchReceiptDigest: receipt?.receiptDigest ?? null, featureId: feature.id,
    checkDigest: request.checkDigest, effectiveCheckDigest: digestJson(effective), assessmentRef: request.assessmentRef,
    sourceSnapshotRef: dispatch.sourceSnapshotRef, fromSourceDigest: state.sourceDigest, toSourceDigest: after.digest,
    files, snapshot: after, beforeConfig: request.beforeConfig, afterConfig, acceptanceCredit: false,
    ...(readerRepair ? { repairMode: request.kind } : {}), ...(historicalSeal ? { historicalSeal } : {}),
    ...(dependencyReturn ? { dependencyReturn } : {}), ...(configurationOnly ? { configurationBinding } : {}) };
  return configurationOnly ? { ...proof, configurationReceiptDigest: digestJson(proof) } : proof;
}

async function prepareOutputDependencyReturn({ state, feature, assessment, submission, evidenceStore, before, files, level, readerRepair }) {
  require(!readerRepair && level === 'H4' && files.length === 1 && files[0].path === 'harness.json'
    && assessment.disposition === 'correction-required' && assessment.assessment.issues.length === 1
    && assessment.assessment.issues[0].code === 'CONTRACT_APPLICABILITY_REVIEW_REQUIRED',
  'Only a verified blocked diagnosis or a newly admissible dependency return can prepare output recovery.');
  const review = state.submissions.find(item => item.submissionId === assessment.reviewSubmissionId);
  const candidate = inspectDependencyRepair(state, review?.featureId);
  require(candidate?.protectedRemainder && candidate.reviewSubmissionId === assessment.reviewSubmissionId
    && candidate.sourceFeatureId === feature.id && candidate.sourceSubmissionId === submission.submissionId,
  'A corrected diagnosis must yield the verified pending dependency return.');
  const context = { projectId: state.projectId, runId: state.runId, featureId: review.featureId,
    epoch: state.epoch, generation: state.generation, sourceDigest: state.sourceDigest };
  const assessed = await assessDiagnosis({ value: review.result.outputs.diagnosis.value, parent: feature,
    snapshot: before, workspaceRoot: before.root, evidenceStore, evidenceContext: context,
    projectFilePolicy: state.metadata.projectFilePolicy, requireContractReview: true, dependencyRepairPending: true,
    sourceSubmissionId: submission.submissionId, submissions: state.submissions });
  require(assessed.disposition === 'blocked' && assessed.contractReviewVerified && !assessed.issues.length,
    'Pending dependency return must pass the full independent assessment.');
  assessed.dependencyRepairActionId = candidate.actionId;
  const entry = await evidenceStore.put({ ...assessed, reviewSubmissionId: review.submissionId,
    reviewSubmissionDigest: review.submissionDigest, sourceSubmissionId: submission.submissionId,
    sourceDigest: state.sourceDigest, contractDigest: candidate.sourceContractDigest },
  { ...context, mediaType: 'application/json', labels: ['interruption-assessment'] });
  const decision = { id: `intervention-dependency-assessed/${review.submissionId}`, actor: 'harness', decision: 'verified',
    kind: 'execution-intervention-assessment', featureId: feature.id, reviewSubmissionId: review.submissionId,
    sourceSubmissionId: submission.submissionId, sourceDigest: state.sourceDigest, contractDigest: candidate.sourceContractDigest,
    disposition: 'blocked', assessment: assessed, evidenceRef: entry.ref, evidenceRefs: [entry.ref, ...review.evidenceRefs] };
  return { candidate, decision };
}

function assertHistoricalReaderRepair(state, check, assessment, files, seal) {
  const diagnosis = state.submissions.find(row => row.submissionId === assessment.reviewSubmissionId)
    ?.result.outputs?.diagnosis?.value;
  require(seal?.binding === 'historical-seal' && seal.acceptance === 'historical-seal-verified'
    && seal.assessmentRef === assessment.evidenceRef && seal.checkDigest === digestJson(check)
    && seal.sourceDigest === assessment.sourceDigest && seal.submissionId === assessment.sourceSubmissionId
    && seal.featureId === assessment.featureId && digestJson(seal.paths) === digestJson(check.sealInputs)
    && Array.isArray(files) && files.length > 0 && files.every(file =>
      diagnosis?.evidence?.some(row => row.path === file.path && row.sha256 === file.beforeSha256)
      && diagnosis.resolutionActions?.some(action => action.kind === 'blocked' && action.paths.includes(file.path)
        && action.paths.some(path => check.sealInputs.includes(path))
        && assessment.assessment.boundaries.some(boundary => boundary.classification === 'external-prerequisite'
          && boundary.actionId === action.id))),
  'Historical reader maintenance requires verified original seals and exact diagnosed reader inputs.');
}

function assertReaderRepair(state, feature, assessment, files) {
  const repairs = (state.metadata.dependencyRepairs ?? []).filter(row => row.status === 'pending' && row.ownerFeatureId === feature.id);
  const review = state.submissions.find(row => row.submissionId === assessment.reviewSubmissionId);
  const diagnosis = review?.result.outputs?.diagnosis?.value;
  require(repairs.length === 1 && diagnosis?.sourceSubmissionId === assessment.sourceSubmissionId
    && review.result.status === 'completed' && !review.changedFiles?.length
    && Array.isArray(files) && files.length > 0 && files.every(file =>
      diagnosis.repairPaths?.includes(file.path) && diagnosis.evidence?.some(row => row.path === file.path && row.sha256 === file.beforeSha256))
    && files.every(file => diagnosis.resolutionActions?.some(action => action.paths?.includes(file.path)
      && feature.dependsOn.some(id => state.features.some(owner => owner.id === id
        && owner.state === 'completed' && owner.id === action.ownerFeatureId)))),
  'Reader maintenance requires the recorded pending repair and its exact diagnosed verification adapter inputs.');
}

export async function recordVerificationOutputSourceRecovery({ proof, state, authorityStore, evidenceStore, commandId }) {
  require(proof.patchReceiptDigest || validConfigurationReceipt(proof, state),
    'Recording requires an applied development patch receipt or a verified configuration receipt.');
  const evidence = await evidenceStore.put(proof, { mediaType: 'application/json', labels: [kind], projectId: state.projectId,
    runId: state.runId, epoch: state.epoch, generation: state.generation, featureId: proof.featureId,
    sourceDigest: proof.fromSourceDigest, artifactDigest: state.artifactDigest, policyDigest: state.policyDigest });
  const claim = { kind, evidenceRef: evidence.ref, fromSourceDigest: proof.fromSourceDigest, toSourceDigest: proof.toSourceDigest,
    patchReceiptDigest: proof.patchReceiptDigest, authorityDigest: proof.authorityDigest, acceptanceCredit: false,
    ...(proof.configurationReceiptDigest ? { configurationReceiptDigest: proof.configurationReceiptDigest } : {}) };
  return (await authorityStore.transact(state.projectId, state.runId, { expectedRevision: state.revision, commandId, payload: claim }, async current => {
    require(current.authorityDigest === proof.authorityDigest, 'Authority changed before recording source maintenance.');
    if (proof.dependencyReturn) {
      const { candidate, decision } = proof.dependencyReturn;
      require(!current.decisions.some(item => item.id === decision.id), 'Dependency assessment is already registered.');
      const recordedAt = new Date().toISOString();
      current.decisions.push({ ...decision, recordedAt, digest: digestJson(decision) });
      current.evidenceRefs.push(decision.evidenceRef);
      current.events.push({ sequence: current.events.length + 1, type: 'decision.recorded',
        epoch: state.epoch, generation: state.generation, at: recordedAt, id: decision.id, decision: decision.decision });
      const repair = await reserveDependencyRepair(current, { reviewFeatureId: candidate.reviewFeatureId, candidate }, evidenceStore,
        () => recordedAt, authorityStore);
      current.events.push({ sequence: current.events.length + 1, type: 'execution.dependency-repair-requested',
        epoch: state.epoch, generation: state.generation, at: repair.reservedAt, repairId: repair.id,
        sourceFeatureId: repair.sourceFeatureId, ownerFeatureId: repair.ownerFeatureId, reviewSubmissionId: repair.reviewSubmissionId });
    }
    current.sourceDigest = proof.toSourceDigest;
    current.metadata.verificationOutputSourceRecovery = claim;
    current.evidenceRefs.push(evidence.ref);
    current.events.push({ sequence: current.events.length + 1, type: 'workspace.verification-output-source-recovered',
      epoch: state.epoch, generation: state.generation, at: new Date().toISOString(), ...claim });
    return claim;
  })).state;
}

const validConfigurationReceipt = (proof, state) => {
  const binding = proof.configurationBinding;
  return proof.patchReceiptDigest === null && !proof.repairMode && !proof.dependencyReturn
    && proof.files.length === 1 && proof.files[0].path === 'harness.json'
    && binding?.artifactDigest === state.artifactDigest && binding.projectId === state.projectId
    && binding.workspaceRoot === state.metadata.workspace.root && binding.configDigest === sha256(proof.afterConfig)
    && proof.configurationReceiptDigest === digestJson(withoutKeys(proof, ['configurationReceiptDigest']));
};

export async function readVerificationOutputSourceRecovery(state, evidenceStore) {
  const claim = state.metadata.verificationOutputSourceRecovery;
  if (!claim) return null;
  const event = state.events.find(row => row.type === 'workspace.verification-output-source-recovered' && row.evidenceRef === claim.evidenceRef);
  const evidence = await evidenceStore.read(claim.evidenceRef);
  const proof = JSON.parse(evidence.bytes);
  require(event && proof.kind === kind && proof.version === '1.0'
    && ['kind', 'fromSourceDigest', 'toSourceDigest', 'patchReceiptDigest', 'authorityDigest', 'acceptanceCredit', 'configurationReceiptDigest']
      .every(key => proof[key] === claim[key] && event[key] === claim[key]) && claim.acceptanceCredit === false
    && (proof.configurationReceiptDigest ? validConfigurationReceipt(proof, state) : !proof.configurationBinding && proof.patchReceiptDigest)
    && proof.projectId === state.projectId && proof.runId === state.runId && evidence.metadata.projectId === state.projectId
    && evidence.metadata.runId === state.runId && evidence.metadata.sourceDigest === proof.fromSourceDigest
    && evidence.metadata.epoch === event.epoch && evidence.metadata.generation === event.generation
    && evidence.metadata.featureId === proof.featureId && evidence.metadata.labels.includes(kind)
    && validSnapshot(proof.snapshot, state.metadata.workspace.root, proof.toSourceDigest),
  'Source maintenance evidence changed after registration.');
  const record = await evidenceStore.read(proof.sourceSnapshotRef);
  const before = JSON.parse(record.bytes);
  require(record.metadata.projectId === state.projectId && record.metadata.runId === state.runId
    && state.dispatches.some(row => row.sourceSnapshotRef === proof.sourceSnapshotRef && row.sourceDigest === proof.fromSourceDigest)
    && record.metadata.sourceDigest === proof.fromSourceDigest && validSnapshot(before, proof.snapshot.root, proof.fromSourceDigest),
  'The original maintenance snapshot cannot be verified.');
  const feature = state.features.find(row => row.id === proof.featureId);
  const check = feature?.metadata?.deliveryBatch?.checks.find(row => digestJson(row) === proof.checkDigest);
  require(check, 'The approved verification check is missing from its original Run.');
  if (proof.dependencyReturn) {
    const { candidate, decision } = proof.dependencyReturn;
    const repair = state.metadata.dependencyRepairs.find(row => row.id === candidate.id);
    require(repair && Object.entries(candidate).every(([key, value]) => digestJson(repair[key]) === digestJson(value))
      && repair.assessmentRef === decision.evidenceRef && state.decisions.some(row => row.id === decision.id
        && digestJson(withoutKeys(row, ['digest', 'recordedAt'])) === digestJson(decision)),
    'Recovery requires the exact reserved dependency return and its verified assessment.');
  }
  if (proof.repairMode === readerKind) {
    const assessment = state.decisions.find(row => row.evidenceRef === proof.assessmentRef);
    require(assessment, 'The original reader diagnosis is missing.');
    assertReaderRepair(state, feature, assessment, proof.files);
  } else if (proof.repairMode === historicalReaderKind) {
    const assessment = state.decisions.find(row => row.evidenceRef === proof.assessmentRef);
    require(assessment, 'The original historical reader diagnosis is missing.');
    assertHistoricalReaderRepair(state, check, assessment, proof.files, proof.historicalSeal);
  } else require(proof.repairMode === undefined, 'Unknown verification source repair mode.');
  verifyDelta({ state, before, after: proof.snapshot, files: proof.files, beforeConfig: proof.beforeConfig,
    afterConfig: proof.afterConfig, feature, check, repairMode: proof.repairMode });
  return claim;
}

/** Reopen only the exact inherited frontier repaired by this replacement's source receipt. */
export async function inspectRecoveredOutputBindingRetry({ state, project, authorityStore, evidenceStore }) {
  const carryover = state.metadata.completionCarryover;
  if (!carryover?.priorRunId || state.metadata.operatorStop?.requested || state.metadata.commandIntent?.action !== 'implement'
    || state.leases.some(row => row.status === 'active')
    || state.dispatches.some(row => ['requested', 'assigned', 'bound'].includes(row.status))) return null;
  const prior = await readVerifiedRunRecord(authorityStore, state.projectId, carryover.priorRunId);
  if (!prior.metadata.verificationOutputSourceRecovery || prior.status !== 'superseded'
    || prior.authorityDigest !== carryover.priorAuthorityDigest || prior.metadata.supersededByRunId !== state.runId
    || prior.metadata.completionCarryover?.plan?.carryoverDigest !== carryover.carryoverDigest
    || prior.metadata.supersedePlanDigest !== state.metadata.lifecyclePlanDigest
    || prior.sourceDigest !== state.sourceDigest) return null;
  const claim = await readVerificationOutputSourceRecovery(prior, evidenceStore);
  const { bytes } = await evidenceStore.read(claim.evidenceRef);
  const proof = JSON.parse(bytes);
  if (proof.repairMode || proof.dependencyReturn || claim.toSourceDigest !== state.sourceDigest) return null;
  const feature = state.features.find(row => row.id === proof.featureId);
  const original = prior.features.find(row => row.id === proof.featureId);
  const submission = prior.submissions.findLast(row => row.featureId === proof.featureId && !row.supersededAt);
  const assessment = prior.decisions.find(row => row.evidenceRef === proof.assessmentRef);
  if (feature?.state !== 'blocked' || original?.state !== 'blocked' || !feature.submissionId
    || original.submissionId !== feature.submissionId || feature.submissionId !== submission?.submissionId
    || submission.result.status !== 'blocked' || assessment?.sourceSubmissionId !== submission.submissionId
    || state.events.some(event => event.type === 'feature.reopened' && event.featureId === feature.id
      && event.reason?.includes(claim.evidenceRef))
    || !feature.dependsOn.every(id => state.features.some(row => row.id === id && row.state === 'completed'))) return null;
  const attempt = submissionAttempt(state, feature, submission);
  if (!attempt || attempt.exhausted) return null;
  const check = feature.metadata.deliveryBatch?.checks.find(row => digestJson(row) === proof.checkDigest);
  const effective = check && registeredVerificationOutputs(state, project)(check);
  if (!effective?.outputGeneration || digestJson(effective) !== proof.effectiveCheckDigest) return null;
  return { featureId: feature.id, reason: `verification-output-binding-recovered: ${claim.evidenceRef}. Rerun the original ${check.id} check with the verified output generation.` };
}
