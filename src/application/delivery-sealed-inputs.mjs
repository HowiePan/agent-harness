import { digestJson, withoutKeys } from '../common/canonical.mjs';
import { assert } from '../common/errors.mjs';
import { fingerprintSealedFiles } from './delivery-paths.mjs';
import { featureContractDigest } from '../common/interruption-contract.mjs';

const missing = 'DELIVERY_SEALED_INPUT_UNAVAILABLE';
const mismatch = 'DELIVERY_SEALED_INPUT_MISMATCH';
const sha256 = /^[a-f0-9]{64}$/;
const proposalId = feature => feature.metadata?.deliveryOwnerProposal?.id;
const readEvidence = async (store, ref) => store.read(ref).catch(error => {
  assert(error.code !== 'ENOENT', missing, 'The accepted original sealing evidence is missing.');
  throw error;
});

export const deliveryDependenciesOf = (state, feature) => {
  const byId = new Map(state.features.map(item => [item.id, item]));
  const dependencies = new Set();
  const pending = [...feature.dependsOn];
  while (pending.length) {
    const id = pending.pop();
    if (dependencies.has(id)) continue;
    dependencies.add(id);
    pending.push(...(byId.get(id)?.dependsOn ?? []));
  }
  return state.features.filter(item => dependencies.has(item.id));
};

const repairOriginalSubmission = (state, producer, repairId) => {
  const repairs = (state.metadata?.dependencyRepairs ?? []).filter(row => row.status === 'pending' && row.ownerFeatureId === producer.id);
  const repair = repairs[0];
  const source = state.features.find(row => row.id === repair?.sourceFeatureId);
  assert(repairs.length === 1 && repair.id === repairId && producer.state === 'running'
    && state.features.includes(producer) && !state.metadata?.operatorStop?.requested
    && repair.ownerContractDigest === featureContractDigest(producer)
    && source?.state === 'blocked' && repair.sourceContractDigest === featureContractDigest(source)
    && state.submissions.some(row => row.submissionId === repair.sourceSubmissionId
      && row.featureId === source.id && ['blocked', 'failed'].includes(row.result.status) && !row.supersededAt)
    && state.submissions.some(row => row.submissionId === repair.reviewSubmissionId
      && row.featureId === repair.reviewFeatureId && row.result.status === 'completed' && !row.supersededAt)
    && state.dispatches.some(row => row.featureId === producer.id && row.status === 'assigned'
      && row.epoch === state.epoch && row.generation === state.generation
      && state.leases.some(lease => lease.dispatchId === row.dispatchId && lease.featureId === producer.id
        && lease.status === 'active' && lease.epoch === row.epoch && lease.generation === row.generation
        && lease.packetDigest === row.packetDigest)),
  missing, 'Original repair seals require the active, unchanged, formally reserved dependency repair.');
  return repair.ownerSubmissionId;
};

const readOriginalDeliveryCheck = async ({ state, producer, check, evidenceStore, originalId, requireLocal = false }) => {
  const label = `${proposalId(producer)}/${producer.metadata.deliveryBatch.id}/${check.id}`;
  const submission = state.submissions.find(item => item.submissionId === originalId && item.featureId === producer.id);
  assert(submission?.result.status === 'completed' && !submission.supersededAt
    && submission.evidenceRefs?.length && submission.submissionDigest === digestJson(withoutKeys(submission, ['submissionDigest'])),
  missing, `No accepted original sealing Submission for ${label}.`);
  const matching = [];
  for (const ref of submission.evidenceRefs) {
    const { metadata, bytes } = await readEvidence(evidenceStore, ref);
    if (!metadata.labels.includes('agent-result')) continue;
    const local = metadata.runId === state.runId && state.dispatches.some(row => row.dispatchId === submission.dispatchId
      && row.featureId === producer.id && row.status === 'committed' && row.submissionId === submission.submissionId);
    const carried = metadata.runId !== state.runId && state.events?.some(event => event.type === 'feature.completion-carried-over'
      && event.completedFeatureIds?.includes(producer.id));
    assert((local || (!requireLocal && carried)) && metadata.projectId === state.projectId
      && metadata.featureId === producer.id && metadata.dispatchId === submission.dispatchId
      && metadata.epoch === submission.epoch && metadata.generation === submission.generation
      && metadata.sourceDigest === submission.inputSourceDigest,
    missing, `The sealing Submission evidence does not match ${label}.`);
    const body = JSON.parse(bytes.toString('utf8'));
    assert(body.outputSourceDigest === submission.outputSourceDigest && digestJson(body.result) === digestJson(submission.result),
      missing, `The evidence differs from the accepted sealing Submission for ${label}.`);
    for (const row of body.runtimeEvidence?.deliveryVerification ?? []) {
      if (row.checkId !== check.id || row.status !== 'passed' || row.cacheHit) continue;
      const receipt = await readEvidence(evidenceStore, row.evidenceRef);
      const proof = JSON.parse(receipt.bytes.toString('utf8'));
      if (digestJson(proof.approvedCheck ?? null) !== digestJson(check)) continue;
      const context = receipt.metadata;
      assert(context.labels.includes('delivery-verification') && context.projectId === metadata.projectId
        && context.runId === metadata.runId && context.featureId === metadata.featureId && context.dispatchId === metadata.dispatchId
        && context.epoch === metadata.epoch && context.generation === metadata.generation
        && context.sourceDigest === submission.outputSourceDigest
        && context.artifactDigest === metadata.artifactDigest && context.policyDigest === metadata.policyDigest
        && proof.kind === 'delivery-verification-receipt' && proof.status === 'passed' && !proof.cacheHit && !proof.sourceDrift
        && proof.sourceBefore === submission.outputSourceDigest && proof.sourceAfter === submission.outputSourceDigest,
      missing, `The original Host receipt cannot authenticate the verification check for ${label}.`);
      matching.push({ proof, evidenceRef: row.evidenceRef });
    }
  }
  assert(matching.length === 1, missing, `Expected one accepted Host sealing receipt for ${label}.`);
  return { ...matching[0], producerFeatureId: producer.id, submissionId: submission.submissionId };
};

export const readAcceptedDeliveryCheck = async ({ state, producer, check, evidenceStore, requireLocal }) => {
  assert(producer.state === 'completed', missing, 'The delivery producer is not completed.');
  return readOriginalDeliveryCheck({ state, producer, check, evidenceStore, originalId: producer.submissionId, requireLocal });
};

const sealFiles = (producer, check, { proof, ...source }) => {
  assert(sha256.test(proof.sealingPlanDigest ?? '') && proof.sealingPlanDigest === producer.metadata.deliveryPlanBinding?.planDigest
    && Array.isArray(proof.sealedFiles) && proof.sealedFiles.length === check.sealInputs.length
    && proof.sealedFiles.every((file, index) => file.path === check.sealInputs[index] && sha256.test(file.sha256)),
  missing, `The original Host receipt cannot authenticate the sealed files for ${check.id}.`);
  return { ...source, files: proof.sealedFiles };
};
const readAcceptedSeal = async args => sealFiles(args.producer, args.check, await readAcceptedDeliveryCheck(args));

// Omit only the enclosing plan identity when authenticating historical bytes.
// Completion, diagnosis and dependency repair still use the full contract.
const historicalSealContract = feature => featureContractDigest({
  ...feature, metadata: { ...feature.metadata,
    deliveryBatch: withoutKeys(feature.metadata.deliveryBatch, ['planDigest']) },
});

export const readHistoricalDeliverySeal = async ({ state, producer, check, lineage, prior, evidenceStore, origin }) => {
  const entry = lineage?.history.find(row => row.runId === prior.runId);
  const previous = prior.features.find(row => row.id === producer.id);
  const currentBatch = producer.metadata?.deliveryBatch;
  const previousBatch = previous?.metadata?.deliveryBatch;
  if (!state.features.includes(producer) || state.metadata.operatorStop?.requested
    || lineage?.activeRunId !== state.runId || lineage.planDigest !== state.metadata.lifecyclePlanDigest
    || lineage.projectId !== state.projectId || lineage.logicalTaskKey !== state.metadata.logicalTaskKey
    || prior.status !== 'superseded' || prior.projectId !== state.projectId
    || prior.metadata.logicalTaskKey !== state.metadata.logicalTaskKey
    || !entry || entry.planDigest !== prior.metadata.lifecyclePlanDigest
    || digestJson(prior.metadata.workspace) !== digestJson(state.metadata.workspace)
    || !currentBatch || !previousBatch || previous.state !== 'completed'
    || proposalId(previous) !== proposalId(producer)
    || !check.sealInputs?.length || check.outputs.length || check.cacheable !== false
    || !currentBatch.checks.some(row => digestJson(row) === digestJson(check))
    || historicalSealContract(previous) !== historicalSealContract(producer)) return null;

  const binding = previous.metadata.deliveryPlanBinding;
  const { planDigest, policy: _policy, ...definition } = previousBatch;
  const submission = prior.submissions.find(row => row.submissionId === previous.submissionId && row.featureId === previous.id);
  const dispatch = prior.dispatches.find(row => row.status === 'committed' && row.dispatchId === submission?.dispatchId
    && row.submissionId === previous.submissionId && row.featureId === previous.id
    && row.epoch === submission.epoch && row.generation === submission.generation
    && row.sourceDigest === submission.inputSourceDigest);
  const lease = prior.leases.find(row => row.status === 'committed' && row.leaseId === submission?.leaseId
    && row.dispatchId === dispatch?.dispatchId && row.featureId === previous.id
    && row.epoch === dispatch.epoch && row.generation === dispatch.generation && row.packetDigest === dispatch.packetDigest);
  if (!dispatch || !lease || !sha256.test(dispatch.packetDigest ?? '')
    || !sha256.test(planDigest ?? '') || planDigest !== binding?.planDigest || binding.batchDigest !== digestJson(definition)) return null;
  const handoff = dispatch.execution?.implementationContinuation?.verificationHandoff;
  if (handoff?.batchDigest !== binding.batchDigest
    || digestJson(handoff?.checkIds ?? null) !== digestJson(definition.checks.map(row => row.id))) return null;

  const publication = { runId: prior.runId, dispatchId: dispatch.dispatchId, leaseId: lease.leaseId,
    sourceDigest: dispatch.sourceDigest, packetDigest: dispatch.packetDigest,
    planDigest: binding.planDigest, batchDigest: binding.batchDigest };
  if (origin && !Object.entries(publication).every(([key, value]) => origin[key] === value)) return null;
  const accepted = await readAcceptedDeliveryCheck({ state: prior, producer: previous, check, evidenceStore, requireLocal: true });
  assert(accepted.proof.cacheHit === false && accepted.proof.sourceDrift === false,
    missing, 'Historical protection requires a fresh, source-stable Host seal.');
  return { ...sealFiles(previous, check, accepted), publication };
};

const repairOriginalAuthority = async (state, producer, originalId, readPriorRun) => {
  const submission = state.submissions.find(row => row.submissionId === originalId);
  const visited = new Set();
  let origin = state;
  while (!origin.dispatches.some(row => row.status === 'committed' && row.dispatchId === submission?.dispatchId
    && row.submissionId === originalId && row.featureId === producer.id)) {
    const link = origin.events.findLast(row => row.type === 'feature.completion-carried-over');
    assert(typeof readPriorRun === 'function' && link?.priorRunId && !visited.has(origin.runId),
      missing, 'Repair history has no verified original Authority.');
    visited.add(origin.runId);
    const parent = await readPriorRun(link.priorRunId);
    const plan = parent.metadata?.completionCarryover?.plan;
    const priorProducer = parent.features.find(row => row.id === producer.id);
    const currentRepair = state.metadata.dependencyRepairs.find(row => row.status === 'pending' && row.ownerFeatureId === producer.id);
    const repairCarried = parent.metadata?.dependencyRepairs?.some(row => digestJson(row) === digestJson(currentRepair));
    const completionCarried = plan?.completedSubmissions?.some(row => row.featureId === producer.id
      && row.submissionId === originalId && row.submissionDigest === submission?.submissionDigest);
    const pin = state.metadata.completionCarryover;
    assert(parent.projectId === state.projectId && parent.runId === link.priorRunId && parent.status === 'superseded'
      && parent.metadata.supersededByRunId === origin.runId
      && parent.metadata.supersedePlanDigest === origin.metadata.lifecyclePlanDigest
      && parent.metadata.logicalTaskKey === state.metadata.logicalTaskKey
      && digestJson(parent.metadata.workspace) === digestJson(state.metadata.workspace)
      && plan?.projectId === state.projectId && plan.priorRunId === parent.runId
      && plan.replacementRunId === origin.runId && plan.replacementPlanDigest === origin.metadata.lifecyclePlanDigest
      && plan.carryoverDigest === link.carryoverDigest && plan.carryoverDigest === digestJson(withoutKeys(plan, ['carryoverDigest']))
      && (origin !== state || pin?.priorRunId === parent.runId && pin.priorAuthorityDigest === parent.authorityDigest
        && pin.carryoverDigest === plan.carryoverDigest)
      && (repairCarried || completionCarried) && priorProducer
      && featureContractDigest(priorProducer) === featureContractDigest(producer)
      && digestJson(parent.submissions.find(row => row.submissionId === originalId) ?? null) === digestJson(submission),
    missing, 'Repair original receipt lineage changed.');
    origin = parent;
  }
  return origin;
};

// Historical input authentication only. It neither completes the reopened owner
// nor grants its consumers acceptance; all original current checks still run.
export const readRepairOriginalDeliverySeals = async ({ state, producer, check, evidenceStore, repairId, readPriorRun }) => {
  assert(typeof repairId === 'string' && producer.metadata?.deliveryBatch?.checks.some(row => digestJson(row) === digestJson(check)),
    missing, 'Repair seal authentication must use the unchanged original check.');
  const originalId = repairOriginalSubmission(state, producer, repairId);
  const origin = await repairOriginalAuthority(state, producer, originalId, readPriorRun);
  const { files, ...source } = sealFiles(producer, check,
    await readOriginalDeliveryCheck({ state: origin, producer, check, evidenceStore, originalId }));
  const original = origin.submissions.find(row => row.submissionId === originalId);
  const dispatch = origin.dispatches.find(row => row.dispatchId === original.dispatchId && row.status === 'committed');
  return files.map(file => ({ ...file, ...source, originalRunId: origin.runId, originalPacketDigest: dispatch.packetDigest }));
};

export const bindDeliverySeals = async ({ state, feature, check, inheritedFrom, evidenceStore }) => {
  const refs = [...(check.sealedInputs ?? [])];
  if (inheritedFrom && check.sealInputs?.length) refs.push({ proposalId: proposalId(inheritedFrom),
    batchId: inheritedFrom.metadata.deliveryBatch.id, checkId: check.id, paths: check.sealInputs });
  if (!refs.length) return [];
  const dependencies = deliveryDependenciesOf(state, feature);
  const files = [];
  for (const ref of refs) {
    const candidates = dependencies.filter(item => proposalId(item) === ref.proposalId && item.metadata.deliveryBatch?.id === ref.batchId);
    const producer = candidates[0];
    const sourceCheck = producer?.metadata.deliveryBatch.checks.find(item => item.id === ref.checkId);
    assert(candidates.length === 1 && sourceCheck?.sealInputs?.length
      && ref.paths.every(path => check.inputs.includes(path) && sourceCheck.sealInputs.includes(path)),
    missing, `Check ${check.id} cannot resolve its original sealing dependency ${ref.proposalId}/${ref.batchId}/${ref.checkId}.`);
    const { files: sealedFiles, ...source } = await readAcceptedSeal({ state, producer, check: sourceCheck, evidenceStore });
    files.push(...sealedFiles.filter(file => ref.paths.includes(file.path)).map(file => ({ ...file, ...source })));
  }
  return files;
};

export const assertDeliverySealsMatch = async (workspaceRoot, expected, onProgress) => {
  const paths = [...new Set(expected.map(file => file.path))];
  const files = new Map((await fingerprintSealedFiles(workspaceRoot, paths, onProgress)).map(file => [file.path, file.sha256]));
  for (const file of expected) assert(file.sha256 === files.get(file.path), mismatch,
    `Verification input differs from its accepted original seal: ${file.path}.`);
};

export const isDeliverySealFailure = error => [missing, mismatch].includes(error?.code);
