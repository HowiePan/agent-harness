import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import test from 'node:test';
import { digestJson } from '../src/common/canonical.mjs';
import { logicalVerificationFailure } from '../src/application/delivery-output-bindings.mjs';
import { registeredVerificationOutputs } from '../src/application/registered-verification-outputs.mjs';
import { inspectVerificationOutputReadiness } from '../src/application/verification-output-readiness.mjs';
import { recordResultContinuously } from '../src/application/record-result-continuously.mjs';
import { validateAmendmentGraph } from '../src/flows/delivery-lifecycle/plan-amendment.mjs';
import { compile, completion, proposal } from './delivery-batch-support.mjs';
import { command, dispatchAndBind, makeFixture, startRun } from './test-support.mjs';

const proofPath = 'target/fixed/proof.json';
const outputGeneration = { root: 'target/fixed', directory: 'target/proof-generations', files: [proofPath] };
const generatedInputs = [{ proposalId: 'F01', batchId: 'receiver', checkId: 'receiver', paths: [proofPath] }];
const plan = () => {
  const producer = proposal(), consumer = proposal();
  consumer.id = 'F02';
  consumer.dependsOn = [producer.id];
  for (const item of [producer, consumer]) {
    item.executionStrategy = { version: 'staged-delivery/1' };
    for (const batch of item.deliveryBatches) {
      batch.writePaths = [];
      for (const check of batch.checks) {
        const produce = item === producer && batch.phase === 'development';
        Object.assign(check, { cacheable: false, purpose: batch.phase === 'development' ? 'compile' : 'behavior',
          inputs: produce ? ['verify.mjs'] : ['verify.mjs', proofPath],
          command: [process.execPath, 'verify.mjs', produce ? 'produce' : 'consume', '--proof=' + proofPath],
          ...(produce ? { outputGeneration, outputs: [proofPath] } : { generatedInputs }) });
      }
    }
  }
  return structuredClone({ proposedFeatures: [producer, consumer] });
};

test('plan checks generated dependency order, exact argv and exclusive generation directories', () => {
  assert.doesNotThrow(() => validateAmendmentGraph(plan()));
  const uncoupled = plan();
  uncoupled.proposedFeatures[1].dependsOn = [];
  assert.throws(() => validateAmendmentGraph(uncoupled), { code: 'DELIVERY_OUTPUT_BINDING_ORDER' });
  const implicitPath = plan();
  implicitPath.proposedFeatures[1].deliveryBatches[0].checks[0].command.pop();
  assert.throws(() => validateAmendmentGraph(implicitPath), { code: 'DELIVERY_OUTPUT_BINDING_ORDER' });
  const shared = plan();
  shared.proposedFeatures[1].deliveryBatches[0].checks[0].outputs = [outputGeneration.directory + '/other.json'];
  assert.throws(() => validateAmendmentGraph(shared), { code: 'DELIVERY_OUTPUT_BINDING_SCOPE' });
  const halfMigrated = plan();
  delete halfMigrated.proposedFeatures[1].deliveryBatches[0].checks[0].generatedInputs;
  assert.throws(() => validateAmendmentGraph(halfMigrated), { code: 'DELIVERY_OUTPUT_BINDING_ORDER' });
});

test('fresh directory names do not reset the same-failure streak', () => {
  const check = { outputGeneration };
  const failure = generation => logicalVerificationFailure(
    'cannot compile into ' + generation + '/proof.json',
    { generatedOutput: { generation }, verifiedInputs: [] }, check);
  assert.equal(failure('target/proof-generations/attempt-A'), failure('target/proof-generations/attempt-B'));
  assert.equal(failure('target/proof-generations/attempt-A'), 'cannot compile into ' + proofPath);
});

const fixture = async (t, directory = outputGeneration.directory, registered = false) => {
  const typed = plan();
  typed.proposedFeatures[0].deliveryBatches[0].checks[0].outputGeneration.directory = directory;
  const policyChecks = new Map();
  const routes = [];
  if (registered) for (const item of typed.proposedFeatures) {
    for (const batch of item.deliveryBatches) for (const check of batch.checks) {
      const rule = {};
      for (const key of ['outputGeneration', 'generatedInputs']) {
        if (!check[key]) continue;
        rule[key] = check[key];
        delete check[key];
      }
      if (registered === 'routes') {
        if (rule.outputGeneration) routes.push({ command: check.command, outputGeneration: rule.outputGeneration });
        continue;
      }
      if (rule.generatedInputs) {
        check.inputs = ['verify.mjs', outputGeneration.root];
        check.command.pop();
        rule.inputOptions = [{ option: '--proof', path: proofPath }];
      }
      const approvedCheckDigest = digestJson(check);
      policyChecks.set(approvedCheckDigest, { approvedCheckDigest, ...rule });
    }
  }
  const f = await makeFixture({ profiles: ['engine-delivery'], policy: {
    projectFilePolicy: { version: 'project-files/1', mode: 'project-owned', roots: ['src', 'verify.mjs'],
      artifactRoots: ['target'], protectedPaths: ['.git'] },
    qualityVerificationOutputs: ['target'],
    ...(registered === true ? { verificationOutputBindings: { version: 'verification-output-bindings/1', checks: [...policyChecks.values()] } } : {}),
    ...(registered === 'routes' ? { verificationOutputRoutes: { version: 'verification-output-routes/1', routes } } : {}),
  } });
  t.after(f.cleanup);
  await mkdir(resolve(f.workspace, 'target/fixed'), { recursive: true });
  await writeFile(resolve(f.workspace, proofPath), 'historical proof');
  await writeFile(resolve(f.workspace, 'verify.mjs'), `
    import { readFile, writeFile } from 'node:fs/promises';
    import assert from 'node:assert/strict';
    const [mode, arg] = process.argv.slice(2);
    const path = arg.slice('--proof='.length);
    assert.match(path, /^target\\/proof-generations\\/attempt-/);
    if (mode === 'produce') await writeFile(path, path, { flag: 'wx' });
    else assert.equal(await readFile(path, 'utf8'), path);
  `);
  const features = compile(typed.proposedFeatures);
  await startRun(f, { profileId: 'engine-delivery', features, profileConfig: { requireCanonicalDecision: false } });
  const next = async ({ continuous = false } = {}) => {
    const { dispatch } = await dispatchAndBind(f, 'run');
    const native = completion(features.find(feature => feature.id === dispatch.featureId));
    const { commandId } = command();
    return onVerificationProgress => {
      const options = { commandId, onVerificationProgress };
      return continuous
        ? recordResultContinuously(f.harness, f.projectId, 'run', dispatch.dispatchId, native, options)
        : f.harness.recordResult(f.projectId, 'run', dispatch.dispatchId, native, options);
    };
  };
  const advance = async () => {
    const submit = await next();
    return (await submit()).state;
  };
  const receipts = async state => {
    const record = await f.harness.evidenceStore.read(state.submissions.at(-1).evidenceRefs[0]);
    return Promise.all(JSON.parse(record.bytes).runtimeEvidence.deliveryVerification.map(async row =>
      ({ ...JSON.parse((await f.harness.evidenceStore.read(row.evidenceRef)).bytes), evidenceRef: row.evidenceRef })));
  };
  return { ...f, advance, next, receipts };
};

test('automatic registration recovery rechecks generated outputs from the registered checkout', async t => {
  const f = await fixture(t);
  const submit = await f.next({ continuous: true });
  let interrupted = false, retained = false, recoveries = 0;
  const result = await submit(event => {
    if (event.phase === 'result-registration-recovery') recoveries++;
    if (event.phase !== 'result-registration' || event.stage !== 'verified') return;
    if (!interrupted) {
      interrupted = true;
      throw Error('controlled interruption after verifying generated outputs');
    }
    retained = event.retained;
  });
  assert.equal(recoveries, 1);
  assert.equal(retained, true);
  assert.equal(result.state.submissions.length, 1);
  assert.equal(result.state.submissions[0].result.status, 'completed');
});

test('fresh producer and convergence generations preserve historical proof and pin each consumer', async t => {
  const f = await fixture(t);
  const [original] = await f.receipts(await f.advance());
  const [fresh, consumerInConvergence] = await f.receipts(await f.advance());
  assert.notEqual(fresh.generatedOutput.generation, original.generatedOutput.generation);
  assert.equal(consumerInConvergence.verifiedSealedFiles[0].evidenceRef, fresh.evidenceRef);
  const [downstream] = await f.receipts(await f.advance());
  assert.equal(downstream.verifiedSealedFiles[0].evidenceRef, original.evidenceRef);
  assert.equal(await readFile(resolve(f.workspace, proofPath), 'utf8'), 'historical proof');
  assert.equal((await readdir(resolve(f.workspace, outputGeneration.directory))).length, 2);
});

test('a modified generation is rejected before a consuming check executes', async t => {
  const f = await fixture(t);
  const [original] = await f.receipts(await f.advance());
  await f.advance();
  await writeFile(resolve(f.workspace, original.generatedOutput.files[0].path), 'replacement');
  const stopped = await f.advance();
  const [result] = await f.receipts(stopped);
  assert.equal(stopped.submissions.at(-1).result.status, 'blocked');
  assert.equal(result.executorReceipt.payload.environmentError.code, 'DELIVERY_SEALED_INPUT_MISMATCH');
});

test('project registration supplies transport for unchanged approved checks and binds the right generation on recheck', async t => {
  const f = await fixture(t, outputGeneration.directory, true);
  const [original] = await f.receipts(await f.advance());
  assert.equal(original.approvedCheck.outputGeneration, undefined);
  assert.equal(original.generatedOutput.approvedCheckDigest, digestJson(original.approvedCheck));
  assert.match(original.generatedOutput.bindingDigest, /^[a-f0-9]{64}$/u);
  const [fresh, convergence] = await f.receipts(await f.advance());
  const [downstream] = await f.receipts(await f.advance());
  assert.equal(convergence.verifiedSealedFiles[0].evidenceRef, fresh.evidenceRef);
  assert.equal(downstream.verifiedSealedFiles[0].evidenceRef, original.evidenceRef);
  assert(downstream.approvedCheck.inputs.includes(outputGeneration.root));
  assert(downstream.check.inputs.includes(original.generatedOutput.generation));
  assert(!downstream.check.inputs.includes(outputGeneration.root));
  assert.equal(await readFile(resolve(f.workspace, proofPath), 'utf8'), 'historical proof');
});

test('declared route previews and runs the original check in two fresh generations', async t => {
  const f = await fixture(t, outputGeneration.directory, 'routes');
  const { authority } = await f.harness.status(f.projectId, 'run');
  const project = await f.harness.projectRegistry.get(f.projectId);
  const preview = options => inspectVerificationOutputReadiness({ state: authority, project: options,
    workspaceRoot: f.workspace });
  const bound = await preview(project);
  assert.equal(bound.generatedChecks, 1);
  assert.equal(bound.observations.length, 0);
  assert.deepEqual(await readdir(resolve(f.workspace, 'target')), ['fixed']);

  const unbound = structuredClone(project);
  unbound.policy.verificationOutputRoutes.routes[0].command.push('--different');
  const fixed = await preview(unbound);
  assert.equal(fixed.generatedChecks, 0);
  const collision = fixed.observations.find(issue => issue.code === 'DELIVERY_FIXED_PROOF_OUTPUT_OCCUPIED');
  assert.equal(collision.root, outputGeneration.root);
  assert(collision.consumers.length > 0);

  const [original] = await f.receipts(await f.advance());
  assert.equal(original.status, 'passed', original.executorReceipt.payload.stderr);
  const [fresh, convergence] = await f.receipts(await f.advance());
  assert.equal(fresh.status, 'passed', fresh.executorReceipt.payload.stderr);
  assert.equal(convergence.status, 'passed', convergence.executorReceipt.payload.stderr);
  const [downstream] = await f.receipts(await f.advance());
  assert.equal(original.approvedCheck.outputGeneration, undefined);
  assert.notEqual(original.generatedOutput.generation, fresh.generatedOutput.generation);
  assert.equal(convergence.verifiedSealedFiles[0].evidenceRef, fresh.evidenceRef);
  assert.equal(downstream.verifiedSealedFiles[0].evidenceRef, original.evidenceRef);
  assert.equal(await readFile(resolve(f.workspace, proofPath), 'utf8'), 'historical proof');
});

test('project registration rejects unbound readers of a moved logical proof', () => {
  const typed = plan();
  const producer = typed.proposedFeatures[0].deliveryBatches[0].checks[0];
  delete producer.outputGeneration;
  for (const item of typed.proposedFeatures) for (const batch of item.deliveryBatches) {
    for (const check of batch.checks) delete check.generatedInputs;
  }
  const features = compile(typed.proposedFeatures);
  assert.throws(() => registeredVerificationOutputs({ features, metadata: {
    projectFilePolicy: { artifactRoots: ['target'] },
  } }, { policy: { verificationOutputBindings: { version: 'verification-output-bindings/1', checks: [
    { approvedCheckDigest: digestJson(producer), outputGeneration },
  ] } } }), { code: 'DELIVERY_OUTPUT_BINDING_INVALID', message: /still reads fixed outputs/ });
});

test('registration resumes the same verified output generation without running its producer twice', async t => {
  const f = await fixture(t);
  const submit = await f.next();
  await assert.rejects(submit(event => {
    if (event.phase === 'result-registration' && event.stage === 'verified') throw Error('controlled interruption');
  }), /controlled interruption/);
  const events = [];
  const { state } = await submit(event => events.push(event));
  const [receipt] = await f.receipts(state);
  assert(events.some(event => event.stage === 'verified' && event.retained));
  assert.deepEqual(await readdir(resolve(f.workspace, outputGeneration.directory)), [receipt.generatedOutput.generation.split('/').at(-1)]);
  assert.equal(await readFile(resolve(f.workspace, proofPath), 'utf8'), 'historical proof');
});

test('a scope violation is refused before creating any generation directory', async t => {
  const f = await fixture(t, 'outside/proof-generations');
  await assert.rejects(f.advance(), { code: 'DELIVERY_OUTPUT_BINDING_SCOPE' });
  await assert.rejects(readdir(resolve(f.workspace, 'outside')), { code: 'ENOENT' });
});
