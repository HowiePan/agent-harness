import { digestJson, withoutKeys } from '../common/canonical.mjs';
import { assert } from '../common/errors.mjs';
import { fingerprintSealedFiles } from './delivery-paths.mjs';

const missing = 'DELIVERY_SEALED_INPUT_UNAVAILABLE';
const mismatch = 'DELIVERY_SEALED_INPUT_MISMATCH';
const sha256 = /^[a-f0-9]{64}$/;
const proposalId = feature => feature.metadata?.deliveryOwnerProposal?.id;
const readEvidence = async (store, ref) => store.read(ref).catch(error => {
  assert(error.code !== 'ENOENT', missing, 'The accepted original sealing evidence is missing.');
  throw error;
});

const dependenciesOf = (state, feature) => {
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

const readAcceptedSeal = async ({ state, producer, check, evidenceStore }) => {
  const label = `${proposalId(producer)}/${producer.metadata.deliveryBatch.id}/${check.id}`;
  const submission = state.submissions.find(item => item.submissionId === producer.submissionId && item.featureId === producer.id);
  assert(producer.state === 'completed' && submission?.result.status === 'completed' && !submission.supersededAt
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
    assert((local || carried) && metadata.projectId === state.projectId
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
        && proof.sourceBefore === submission.outputSourceDigest && proof.sourceAfter === submission.outputSourceDigest
        && sha256.test(proof.sealingPlanDigest ?? '') && proof.sealingPlanDigest === producer.metadata.deliveryPlanBinding?.planDigest
        && Array.isArray(proof.sealedFiles) && proof.sealedFiles.length === check.sealInputs.length
        && proof.sealedFiles.every((file, index) => file.path === check.sealInputs[index] && sha256.test(file.sha256)),
      missing, `The original Host receipt cannot authenticate the sealed files for ${label}.`);
      matching.push({ files: proof.sealedFiles, evidenceRef: row.evidenceRef });
    }
  }
  assert(matching.length === 1, missing, `Expected one accepted Host sealing receipt for ${label}.`);
  return { ...matching[0], producerFeatureId: producer.id, submissionId: submission.submissionId };
};

export const bindDeliverySeals = async ({ state, feature, check, inheritedFrom, evidenceStore }) => {
  const refs = [...(check.sealedInputs ?? [])];
  if (inheritedFrom && check.sealInputs?.length) refs.push({ proposalId: proposalId(inheritedFrom),
    batchId: inheritedFrom.metadata.deliveryBatch.id, checkId: check.id, paths: check.sealInputs });
  if (!refs.length) return [];
  const dependencies = dependenciesOf(state, feature);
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
