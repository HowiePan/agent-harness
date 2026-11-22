import assert from 'node:assert/strict';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import test from 'node:test';
import { sha256, digestJson } from '../src/common/canonical.mjs';
import { bindDeliverySeals, readAcceptedDeliveryCheck, readRepairOriginalDeliverySeals,
  assertDeliverySealsMatch } from '../src/application/delivery-sealed-inputs.mjs';
import { featureContractDigest } from '../src/common/interruption-contract.mjs';
import { validateAmendmentGraph } from '../src/flows/delivery-lifecycle/plan-amendment.mjs';
import { compile, completion, proposal } from './delivery-batch-support.mjs';
import { dispatchAndBind, makeFixture, recordResult, startRun } from './test-support.mjs';

const paths = ['target/prepared.json', 'target/receipt.json'];
const originalSeal = { proposalId: 'F01', batchId: 'receiver', checkId: 'receiver', paths };
const plan = () => {
  const producer = proposal(), consumer = proposal();
  consumer.id = 'F02';
  consumer.dependsOn = [producer.id];
  for (const item of [producer, consumer]) {
    item.executionStrategy = { version: 'staged-delivery/1' };
    for (const batch of item.deliveryBatches) {
      batch.writePaths = [];
      if (batch.phase === 'development') batch.phase = 'acceptance';
      for (const check of batch.checks) Object.assign(check, { cacheable: false, purpose: 'behavior',
        inputs: ['verify.mjs', ...paths], command: [process.execPath, 'verify.mjs', item.id, batch.id] });
    }
  }
  producer.deliveryBatches[0].checks[0].sealInputs = paths;
  producer.deliveryBatches[1].checks[0].sealedInputs = [originalSeal];
  consumer.deliveryBatches[0].checks[0].sealedInputs = [originalSeal];
  return { proposedFeatures: [producer, consumer] };
};

test('plan binds only exact declared files to an earlier sealing check', () => {
  assert.doesNotThrow(() => validateAmendmentGraph(plan()));
  for (const change of [
    p => { p.proposedFeatures[1].dependsOn = []; },
    p => { p.proposedFeatures[0].deliveryBatches[0].checks[0].sealInputs = [paths[0]]; },
  ]) {
    const p = plan(); change(p);
    assert.throws(() => validateAmendmentGraph(p), { code: 'DELIVERY_SEALED_INPUT_ORDER' });
  }
  const p = plan();
  p.proposedFeatures[1].deliveryBatches[0].checks[0].outputs = ['target'];
  assert.throws(() => validateAmendmentGraph(p), { code: 'DELIVERY_SEALED_INPUTS_INVALID' });
});

const writeSeal = async (workspace, label) => {
  const body = JSON.stringify({ artifact: label });
  await writeFile(resolve(workspace, paths[0]), body);
  await writeFile(resolve(workspace, paths[1]), JSON.stringify({ sha256: sha256(body) }));
};

const fixture = async t => {
  const f = await makeFixture({ profiles: ['engine-delivery'] });
  t.after(f.cleanup);
  await mkdir(resolve(f.workspace, 'target'));
  await writeSeal(f.workspace, 'original');
  await writeFile(resolve(f.workspace, 'verify.mjs'), `
    import { appendFile, readFile } from 'node:fs/promises';
    import { createHash } from 'node:crypto';
    import assert from 'node:assert/strict';
    const body = await readFile('target/prepared.json');
    const receipt = JSON.parse(await readFile('target/receipt.json'));
    assert.equal(receipt.sha256, createHash('sha256').update(body).digest('hex'));
    await appendFile('target/launched.log', process.argv.slice(2).join('/') + '\\n');
  `);
  const features = compile(plan().proposedFeatures);
  await startRun(f, { profileId: 'engine-delivery', features, profileConfig: { requireCanonicalDecision: false } });
  const advance = async () => {
    const { dispatch } = await dispatchAndBind(f, 'run');
    return (await recordResult(f, 'run', dispatch, completion(features.find(feature => feature.id === dispatch.featureId)))).state;
  };
  const receipts = async state => {
    const record = await f.harness.evidenceStore.read(state.submissions.at(-1).evidenceRefs[0]);
    return Promise.all(JSON.parse(record.bytes).runtimeEvidence.deliveryVerification.map(async row =>
      ({ ...JSON.parse((await f.harness.evidenceStore.read(row.evidenceRef)).bytes), evidenceRef: row.evidenceRef })));
  };
  return { ...f, advance, receipts, launched: async () => (await readFile(resolve(f.workspace, 'target/launched.log'), 'utf8')).trim().split(/\r?\n/) };
};

test('convergence and a second proposal use the same accepted original receipt', async t => {
  const f = await fixture(t);
  const accepted = await f.advance();
  const [seal] = await f.receipts(accepted);
  assert.equal(seal.status, 'passed');
  assert.deepEqual(seal.sealedFiles.map(file => file.path), paths);
  const altered = structuredClone(accepted);
  const producer = altered.features.find(feature => feature.id.endsWith('/F01/delivery/receiver'));
  const consumerFeature = altered.features.find(feature => feature.id.endsWith('/F01'));
  producer.metadata.deliveryPlanBinding.planDigest = '0'.repeat(64);
  await assert.rejects(bindDeliverySeals({ state: altered, feature: consumerFeature,
    check: consumerFeature.metadata.deliveryBatch.checks[0], evidenceStore: f.harness.evidenceStore }),
  { code: 'DELIVERY_SEALED_INPUT_UNAVAILABLE' });
  const convergence = await f.receipts(await f.advance());
  assert.deepEqual(convergence.map(row => row.check.id), ['receiver', 'final']);
  const [consumer] = await f.receipts(await f.advance());
  for (const receipt of [...convergence, consumer]) {
    assert.equal(receipt.status, 'passed');
    assert.equal(receipt.sealedFiles, undefined);
    assert(receipt.verifiedSealedFiles.every(file => file.evidenceRef === seal.evidenceRef));
  }
  assert.deepEqual(await f.launched(), ['F01/receiver', 'F01/receiver', 'F01/close', 'F02/receiver']);
});

test('a self-consistent same-path replacement is refused before the inherited check starts', async t => {
  const f = await fixture(t);
  await f.advance();
  await writeSeal(f.workspace, 'replacement');
  const state = await f.advance();
  assert.equal(state.submissions.at(-1).result.status, 'blocked');
  const [receipt] = await f.receipts(state);
  assert.equal(receipt.executorReceipt.payload.environmentError.code, 'DELIVERY_SEALED_INPUT_MISMATCH');
  assert.deepEqual(await f.launched(), ['F01/receiver']);
});

test('a missing sealed input blocks a downstream proposal without executing its check', async t => {
  const f = await fixture(t);
  await f.advance();
  await f.advance();
  await unlink(resolve(f.workspace, paths[1]));
  const state = await f.advance();
  assert.equal(state.submissions.at(-1).result.status, 'blocked');
  const [receipt] = await f.receipts(state);
  assert.equal(receipt.executorReceipt.payload.environmentError.code, 'DELIVERY_VERIFICATION_INPUT_MISSING');
  assert.deepEqual(await f.launched(), ['F01/receiver', 'F01/receiver', 'F01/close']);
});

const reopenForRepair = accepted => {
  const state = structuredClone(accepted);
  const producer = state.features.find(feature => feature.id.endsWith('/F01/delivery/receiver'));
  const source = state.features.find(feature => feature.id.endsWith('/F02/delivery/receiver'));
  const originalId = producer.submissionId;
  producer.state = 'running';
  producer.submissionId = 'failed-repair';
  source.state = 'blocked';
  const repair = { id: 'reserved-repair', status: 'pending', ownerFeatureId: producer.id,
    ownerSubmissionId: originalId, ownerContractDigest: featureContractDigest(producer),
    sourceFeatureId: source.id, sourceSubmissionId: 'blocked-consumer', sourceContractDigest: featureContractDigest(source),
    reviewSubmissionId: 'diagnosis', reviewFeatureId: 'diagnostic' };
  state.metadata.dependencyRepairs = [repair];
  state.submissions.push({ submissionId: 'failed-repair', featureId: producer.id, result: { status: 'blocked' } },
    { submissionId: repair.sourceSubmissionId, featureId: source.id, result: { status: 'blocked' } },
    { submissionId: repair.reviewSubmissionId, featureId: 'diagnostic', result: { status: 'completed' } });
  const dispatch = { dispatchId: 'repair-dispatch', featureId: producer.id, status: 'assigned',
    epoch: state.epoch, generation: state.generation, packetDigest: 'repair-packet' };
  state.dispatches.push(dispatch);
  state.leases.push({ ...dispatch, status: 'active' });
  return { state, producer, repair, check: producer.metadata.deliveryBatch.checks[0] };
};

test('reserved dependency repair reads original seals without accepting the reopened owner', async t => {
  const f = await fixture(t);
  const data = reopenForRepair(await f.advance());
  const read = () => readRepairOriginalDeliverySeals({ ...data, evidenceStore: f.harness.evidenceStore, repairId: data.repair.id });
  const before = structuredClone(data.state);
  const files = await read();
  assert.deepEqual(files.map(file => file.path), paths);
  assert(files.every(file => file.submissionId === data.repair.ownerSubmissionId));
  await assertDeliverySealsMatch(f.workspace, files);
  assert.deepEqual(data.state, before);
  await assert.rejects(readAcceptedDeliveryCheck({ ...data, evidenceStore: f.harness.evidenceStore }),
    { code: 'DELIVERY_SEALED_INPUT_UNAVAILABLE' });
  await writeSeal(f.workspace, 'tampered');
  await assert.rejects(assertDeliverySealsMatch(f.workspace, files), { code: 'DELIVERY_SEALED_INPUT_MISMATCH' });
});

test('repair seal admission rejects unreserved, changed, ambiguous and inactive repair identities', async t => {
  const f = await fixture(t);
  const accepted = await f.advance();
  for (const mutate of [
    data => { data.state.metadata.dependencyRepairs = []; },
    data => { data.state.metadata.dependencyRepairs.push({ ...data.repair }); },
    data => { data.repair.status = 'completed'; },
    data => { data.repair.ownerSubmissionId = 'failed-repair'; },
    data => { data.repair.ownerContractDigest = 'changed'; },
    data => { data.repair.sourceContractDigest = 'changed'; },
    data => { data.repair.reviewSubmissionId = 'missing'; },
    data => { data.producer.state = 'pending'; },
    data => { data.state.leases.at(-1).status = 'released'; },
    data => { data.state.leases.at(-1).packetDigest = 'changed'; },
    data => { data.state.metadata.operatorStop = { requested: true }; },
    data => { data.check = { ...data.check, command: ['different'] }; },
  ]) {
    const data = reopenForRepair(accepted);
    mutate(data);
    await assert.rejects(readRepairOriginalDeliverySeals({ ...data, evidenceStore: f.harness.evidenceStore, repairId: data.repair.id }),
      { code: 'DELIVERY_SEALED_INPUT_UNAVAILABLE' });
  }
});

test('repair original seals survive a verified replacement without carrying completion credit', async t => {
  const f = await fixture(t);
  const data = reopenForRepair(await f.advance());
  const parent = structuredClone(data.state);
  const current = data.state;
  current.runId = 'replacement';
  current.metadata.lifecyclePlanDigest = digestJson('replacement');
  current.metadata.logicalTaskKey = 'same-task';
  parent.metadata.logicalTaskKey = 'same-task';
  parent.status = 'superseded';
  const plan = { projectId: parent.projectId, priorRunId: parent.runId, replacementRunId: current.runId,
    replacementPlanDigest: current.metadata.lifecyclePlanDigest, completedSubmissions: [] };
  plan.carryoverDigest = digestJson(plan);
  parent.metadata.completionCarryover = { plan };
  parent.metadata.supersededByRunId = current.runId;
  parent.metadata.supersedePlanDigest = plan.replacementPlanDigest;
  parent.authorityDigest = digestJson('verified-parent');
  current.metadata.completionCarryover = { priorRunId: parent.runId, priorAuthorityDigest: parent.authorityDigest,
    carryoverDigest: plan.carryoverDigest };
  current.events.push({ type: 'feature.completion-carried-over', priorRunId: parent.runId,
    carryoverDigest: plan.carryoverDigest, completedFeatureIds: [] });
  current.dispatches = current.dispatches.filter(row => row.dispatchId === 'repair-dispatch');
  const read = () => readRepairOriginalDeliverySeals({ ...data, evidenceStore: f.harness.evidenceStore,
    repairId: data.repair.id, readPriorRun: async id => { assert.equal(id, parent.runId); return parent; } });
  const files = await read();
  assert(files.every(row => row.originalRunId === parent.runId));
  assert.equal(data.producer.state, 'running');
  await assertDeliverySealsMatch(f.workspace, files);
  parent.metadata.dependencyRepairs[0].ownerSubmissionId = 'another';
  await assert.rejects(read(), { code: 'DELIVERY_SEALED_INPUT_UNAVAILABLE' });
});
