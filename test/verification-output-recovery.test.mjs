import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { digestJson, sha256 } from '../src/common/canonical.mjs';
import { featureContractDigest } from '../src/common/interruption-contract.mjs';
import { captureWorkspace } from '../src/common/workspace-snapshot.mjs';
import { fingerprintDeliveryPaths } from '../src/application/delivery-paths.mjs';
import { readHistoricalDeliverySeal } from '../src/application/delivery-sealed-inputs.mjs';
import { inspectBlockedVerificationOutput, inspectHistoricalSealRetries, applyHistoricalSealRetry } from '../src/application/verification-output-recovery.mjs';
import { prepareVerificationOutputSourceRecovery } from '../src/application/verification-output-source-recovery.mjs';
import { makeFixture } from './test-support.mjs';

async function fixture(t) {
  const f = await makeFixture();
  t.after(f.cleanup);
  const output = 'artifacts/report.json';
  await mkdir(resolve(f.workspace, 'artifacts'), { recursive: true });
  await writeFile(resolve(f.workspace, output), 'published');
  const check = { id: 'compile', outputs: [output], inputs: [] };
  const feature = { id: 'producer', state: 'blocked', metadata: { deliveryBatch: { checks: [check] } } };
  const action = { id: 'output', kind: 'blocked', paths: [output] };
  const state = { projectId: f.projectId, runId: 'current', sourceDigest: 'source', revision: 4,
    metadata: { logicalTaskKey: 'task', workspace: { root: f.workspace },
      projectFilePolicy: { mode: 'project-owned', roots: ['src'], artifactRoots: ['artifacts'], protectedPaths: [] } },
    features: [feature, { id: 'consumer', state: 'pending', metadata: { deliveryBatch: { checks: [
      { id: 'acceptance', inputs: [output], outputs: ['artifacts/acceptance.json'] },
    ] } } }],
    submissions: [{ submissionId: 'blocked', featureId: feature.id, result: { status: 'blocked' } },
      { submissionId: 'diagnostic', result: { outputs: { diagnosis: { value: { resolutionActions: [action] } } } } }],
    decisions: [{ kind: 'execution-intervention-assessment', featureId: feature.id, sourceDigest: 'source',
      sourceSubmissionId: 'blocked', reviewSubmissionId: 'diagnostic', disposition: 'blocked', evidenceRef: 'assessment',
      assessment: { issues: [], boundaries: [{ classification: 'external-prerequisite', actionId: action.id }] } }],
    events: [], leases: [], dispatches: [] };
  return { ...f, state, feature, check, action, output, evidenceStore: {} };
}

test('checks the occupied registered outputs and reports pending references without inferring historical absence', async t => {
  const f = await fixture(t);
  const result = await inspectBlockedVerificationOutput(f);
  assert.equal(result.acceptance, 'no-matching-receipt-in-inspected-runs');
  assert.deepEqual(result.references, [{ featureId: 'consumer', checkId: 'acceptance', state: 'pending', paths: [f.output] }]);
  assert.equal(result.files[0].path, f.output);
  assert.deepEqual(result.inspectedRunIds, ['current']);
});

test('recognizes an exact accepted generation from verified superseded lineage Authority', async t => {
  const f = await fixture(t);
  const meta = { projectId: f.state.projectId, runId: 'prior', featureId: f.feature.id,
    dispatchId: 'dispatch', epoch: 1, generation: 2, sourceDigest: 'old-source' };
  const result = { status: 'completed' };
  const submission = { submissionId: 'accepted', featureId: f.feature.id, dispatchId: meta.dispatchId,
    epoch: meta.epoch, generation: meta.generation, inputSourceDigest: meta.sourceDigest,
    outputSourceDigest: meta.sourceDigest, supersededAt: 'later', result, evidenceRefs: ['submission'] };
  submission.submissionDigest = digestJson(submission);
  const prior = { ...f.state, runId: 'prior', status: 'superseded', metadata: { ...f.state.metadata, lifecyclePlanDigest: 'old-plan' },
    submissions: [submission], dispatches: [{ dispatchId: meta.dispatchId, status: 'committed', submissionId: submission.submissionId }],
    features: [f.feature] };
  const path = resolve(f.workspace, 'prior.json');
  await writeFile(path, JSON.stringify({ ...prior, authorityDigest: digestJson(prior) }));
  const resultRecord = { result, outputSourceDigest: meta.sourceDigest, runtimeEvidence: { deliveryVerification: [
    { checkId: 'compile', cacheHit: false, status: 'passed', evidenceRef: 'receipt' },
  ] } };
  const receipt = { kind: 'delivery-verification-receipt', status: 'passed', cacheHit: false, sourceDrift: false,
    sourceBefore: meta.sourceDigest, sourceAfter: meta.sourceDigest, approvedCheck: f.check,
    outputDigest: await fingerprintDeliveryPaths(f.workspace, f.check.outputs) };
  const input = { ...f, authorityStore: { runFile: () => path },
    lineageStore: { read: async () => ({ activeRunId: f.state.runId, history: [{ runId: prior.runId, planDigest: 'old-plan' }] }) },
    evidenceStore: { read: async ref => ({
      metadata: { ...meta, labels: [ref === 'receipt' ? 'delivery-verification' : 'agent-result'] },
      bytes: Buffer.from(JSON.stringify(ref === 'receipt' ? receipt : resultRecord)),
    }) } };
  const accepted = await inspectBlockedVerificationOutput(input);
  assert.equal(accepted.acceptance, 'accepted');
  assert.equal(accepted.receipt, 'receipt');
  await writeFile(resolve(f.workspace, f.output), 'different');
  assert.equal((await inspectBlockedVerificationOutput(input)).acceptance, 'no-matching-receipt-in-inspected-runs');
});

test('refuses inferred paths and enforces the verification output byte limit before hashing', async t => {
  const f = await fixture(t);
  f.action.paths = ['artifacts'];
  assert.equal(await inspectBlockedVerificationOutput(f), null);
  const files = [];
  await assert.rejects(fingerprintDeliveryPaths(f.workspace, f.check.outputs, undefined, null, {
    entries: 64, bytes: 1, observe: file => files.push(file),
  }), { code: 'DELIVERY_OUTPUT_INSPECTION_LIMIT' });
  assert.deepEqual(files, []);
});

test('uses a superseded seal to retry an unchanged check and permits only diagnosed reader maintenance', async t => {
  const f = await fixture(t);
  const { feature, state } = f;
  const reader = 'src/reader.mjs';
  const config = '{"project":{"input":{}}}';
  await mkdir(resolve(f.workspace, 'src'));
  await writeFile(resolve(f.workspace, reader), 'original reader');
  await writeFile(resolve(f.workspace, 'harness.json'), config);
  const workspace = { root: f.workspace, excluded: ['artifacts'] };
  const snapshot = await captureWorkspace(f.workspace, { excluded: workspace.excluded });
  const check = { id: 'seal', command: ['node', reader], inputs: [reader, f.output],
    outputs: [], sealInputs: [f.output], cacheable: false };
  const definition = { id: 'batch', checks: [check] };
  const [oldPlan, newPlan] = ['a', 'b'].map(hex => hex.repeat(64));
  const batchDigest = digestJson(definition);
  Object.assign(feature, { logicalRoot: 'root', dependsOn: [], allowedPaths: ['src'], forbiddenPaths: [], acceptance: ['approved'],
    metadata: { ...feature.metadata, stage: 'implementation', deliveryOwnerProposal: { id: 'proposal' },
      deliveryBatch: { ...definition, planDigest: newPlan }, deliveryPlanBinding: { planDigest: newPlan, batchDigest } } });
  state.metadata.lifecyclePlanDigest = newPlan;
  Object.assign(state, { status: 'ready', sourceDigest: snapshot.digest, epoch: 1, generation: 1, authorityDigest: 'current-authority' });
  f.action.paths.push(reader);
  const [blocked, review] = state.submissions;
  Object.assign(blocked, { outputSourceDigest: snapshot.digest, evidenceRefs: ['blocked-evidence'], attemptBudgetKey: 'attempt' });
  blocked.submissionDigest = digestJson(blocked);
  state.attempts = { attempt: { exhausted: false } };
  Object.assign(review, { featureId: 'reviewer', inputSourceDigest: snapshot.digest, outputSourceDigest: snapshot.digest });
  review.result.status = 'completed';
  review.result.outputs.diagnosis.value.evidence = [{ path: reader, sha256: sha256('original reader') }];
  review.submissionDigest = digestJson(review);
  const assessment = state.decisions[0];
  Object.assign(assessment, { contractDigest: featureContractDigest(feature), sourceDigest: snapshot.digest });
  state.dispatches = [{ dispatchId: 'snapshot-dispatch', status: 'committed', epoch: 1, generation: 1,
    sourceDigest: snapshot.digest, sourceSnapshotRef: 'snapshot' }];
  state.metadata.commandIntent = { action: 'implement' };

  const publication = { runId: 'prior', dispatchId: 'old-dispatch', leaseId: 'old-lease',
    packetDigest: 'c'.repeat(64), sourceDigest: 'old-source', planDigest: oldPlan, batchDigest };
  const oldFeature = structuredClone(feature);
  oldFeature.metadata.deliveryBatch.planDigest = oldPlan;
  oldFeature.metadata.deliveryPlanBinding.planDigest = oldPlan;
  Object.assign(oldFeature, { state: 'completed', submissionId: 'accepted' });
  const result = { status: 'completed' };
  const oldSubmission = { submissionId: oldFeature.submissionId, featureId: feature.id, dispatchId: publication.dispatchId,
    leaseId: publication.leaseId, epoch: 1, generation: 1, inputSourceDigest: publication.sourceDigest,
    outputSourceDigest: publication.sourceDigest, result, evidenceRefs: ['agent'] };
  oldSubmission.submissionDigest = digestJson(oldSubmission);
  const oldDispatch = { ...publication, status: 'committed', featureId: feature.id, submissionId: oldSubmission.submissionId,
    epoch: 1, generation: 1, execution: { implementationContinuation: { verificationHandoff: { batchDigest, checkIds: [check.id] } } } };
  const prior = { ...state, runId: publication.runId, status: 'superseded',
    metadata: { ...state.metadata, lifecyclePlanDigest: oldPlan }, features: [oldFeature], submissions: [oldSubmission],
    dispatches: [oldDispatch], leases: [{ ...oldDispatch }] };
  delete prior.authorityDigest;
  const authorityPath = resolve(f.root, 'prior.json');
  await writeFile(authorityPath, JSON.stringify({ ...prior, authorityDigest: digestJson(prior) }));
  const lineage = { projectId: state.projectId, logicalTaskKey: state.metadata.logicalTaskKey, planDigest: newPlan,
    activeRunId: state.runId, history: [{ runId: prior.runId, planDigest: oldPlan }] };
  const priorMetadata = { projectId: state.projectId, runId: prior.runId, featureId: feature.id, dispatchId: publication.dispatchId,
    epoch: 1, generation: 1, sourceDigest: publication.sourceDigest };
  const currentMetadata = { projectId: state.projectId, runId: state.runId, sourceDigest: state.sourceDigest, epoch: 1, generation: 1 };
  const records = {
    agent: [{ ...priorMetadata, labels: ['agent-result'] }, { result, outputSourceDigest: publication.sourceDigest,
      runtimeEvidence: { deliveryVerification: [{ status: 'passed', checkId: check.id, cacheHit: false, evidenceRef: 'seal' }] } }],
    seal: [{ ...priorMetadata, labels: ['delivery-verification'] }, { kind: 'delivery-verification-receipt', approvedCheck: check,
      status: 'passed', cacheHit: false, sourceDrift: false, sourceBefore: publication.sourceDigest, sourceAfter: publication.sourceDigest,
      sealingPlanDigest: oldPlan, sealedFiles: [{ path: f.output, sha256: sha256('published') }] }],
    assessment: [{ ...currentMetadata, featureId: review.featureId, labels: ['interruption-assessment'] }, {
      ...assessment.assessment, reviewSubmissionId: review.submissionId, reviewSubmissionDigest: review.submissionDigest,
      sourceSubmissionId: blocked.submissionId, sourceDigest: state.sourceDigest, contractDigest: assessment.contractDigest,
    }],
    snapshot: [{ ...currentMetadata, labels: ['workspace-snapshot'] }, snapshot],
  };
  const evidenceStore = { read: async ref => {
    const [metadata, body] = records[ref];
    return { metadata, bytes: Buffer.from(JSON.stringify(body)) };
  }, put: async proof => {
    assert.equal(proof.acceptance, 'historical-seal-verified');
    return { ref: 'retry-evidence' };
  } };
  const context = { state, evidenceStore, authorityStore: { runFile: () => authorityPath }, lineageStore: { read: async () => lineage } };
  const original = { state, producer: feature, check, evidenceStore, lineage, prior, origin: publication };
  assert.deepEqual((await readHistoricalDeliverySeal(original)).publication, publication);
  assert.equal(await readHistoricalDeliverySeal({ ...original, origin: { ...publication, packetDigest: 'other' } }), null);
  oldFeature.metadata.deliveryBatch.checks[0] = { ...check, command: ['node', 'other.mjs'] };
  assert.equal(await readHistoricalDeliverySeal(original), null);
  oldFeature.metadata.deliveryBatch.checks[0] = check;
  const [retry] = await inspectHistoricalSealRetries(context);
  assert.equal(retry.inspection.acceptance, 'historical-seal-verified');
  const project = { workspace, policy: { projectFilePolicy: state.metadata.projectFilePolicy } };
  const kernel = { reopenFeature: async (projectId, runId, input, command) => {
    assert.equal(projectId, state.projectId);
    assert.equal(runId, state.runId);
    assert.equal(input.featureId, feature.id);
    assert.equal(command.expectedRevision, state.revision);
    assert.match(input.reason, /verification-ready.*retry-evidence/);
    state.events.push({ type: 'feature.reopened', ...input });
    return { state: 'pending' };
  } };
  assert.deepEqual(await applyHistoricalSealRetry({ ...context, project, kernel, featureId: feature.id, commandId: 'retry' }), { state: 'pending' });
  assert.deepEqual(await inspectHistoricalSealRetries(context), []);
  state.events.pop();
  await writeFile(resolve(f.workspace, reader), 'patched reader');
  const request = { kind: 'historical-seal-reader-source-recovery', version: '1.0', expectedRevision: state.revision,
    authorityDigest: state.authorityDigest, sourceDigest: state.sourceDigest, featureId: feature.id, checkDigest: digestJson(check),
    assessmentRef: assessment.evidenceRef, beforeConfig: config, files: [
      { path: reader, beforeSha256: sha256('original reader'), afterSha256: sha256('patched reader') },
    ] };
  const recovery = { ...context, project, request, receipt: { level: 'H2', receiptDigest: 'patch', affectedRuns: [state] } };
  const proof = await prepareVerificationOutputSourceRecovery(recovery);
  assert.equal(proof.acceptanceCredit, false);
  assert.equal(proof.historicalSeal.receipt, 'seal');
  await writeFile(resolve(f.workspace, f.output), 'substituted');
  assert.deepEqual(await inspectHistoricalSealRetries(context), []);
  await assert.rejects(prepareVerificationOutputSourceRecovery(recovery), { code: 'VERIFICATION_OUTPUT_SOURCE_RECOVERY_INVALID' });
});
