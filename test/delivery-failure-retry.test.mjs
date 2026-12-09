import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { delimiter, resolve } from 'node:path';
import test from 'node:test';
import { digestJson } from '../src/common/canonical.mjs';
import {deliveryOwnerRetryReason,inspectDeliveryFailureRetries} from '../src/application/delivery-failure-retry.mjs';
import {inspectDeliveryToolchain, resolveWindowsPython} from '../src/application/delivery-toolchain.mjs';
import {selectBlockedResumeFeature} from '../src/application/lifecycle-resume.mjs';
import {advanceIdleInterruption} from '../src/application/lifecycle-execution-service.mjs';
import {retryGateResourceAdmission} from '../src/platform/plugins/gate/process-gate.mjs';
import {gateFallbackLimits, gateResourceLimits} from '../src/platform/plugins/execution/resource-policy.mjs';
import {validateContinuousExecution} from '../src/common/continuous-execution.mjs';

test('Windows Python resolution skips alias and shim, and does not pick an ambiguous fallback', async t => {
  const parent = resolve('.tmp');
  await mkdir(parent, { recursive: true });
  const home = await mkdtemp(resolve(parent, 'delivery-python-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const alias = resolve(home, 'WindowsApps'), shim = resolve(home, 'bin');
  await mkdir(alias);
  await mkdir(shim);
  await writeFile(resolve(alias, 'python.exe'), '');
  await writeFile(resolve(shim, 'python.exe'), 'launcher');
  const install = async (version) => {
    const directory = resolve(home, 'AppData/Local/Python', version);
    await mkdir(resolve(directory, 'Lib'), { recursive: true });
    const executable = resolve(directory, 'python.exe'), stdlib = resolve(directory, 'Lib/os.py');
    await writeFile(executable, 'interpreter');
    await writeFile(stdlib, 'stdlib');
    return { executable, stdlib };
  };
  const path = [alias, shim].join(delimiter);
  assert.equal(await resolveWindowsPython({ path, home }), null);
  const current = await install('pythoncore-3.14-64');
  assert.deepEqual(await resolveWindowsPython({ path, home }), current);
  await install('pythoncore-3.13-64');
  assert.equal(await resolveWindowsPython({ path, home }), null);
  assert.deepEqual(await resolveWindowsPython({ path: [path, resolve(current.executable, '..')].join(delimiter), home }), current);
});

test('an audited pre-launch failure retries the original owner only after resolving the toolchain', async () => {
  const ref = 'evidence:' + 'a'.repeat(64) + ':' + 'b'.repeat(64);
  const check = { id: 'static', command: [process.execPath, '-e', ''], executionClass: 'deterministic-process' };
  const feature = { id: 'owner', state: 'blocked', dependsOn: [], logicalRoot: 'owner',
    metadata: { stage: 'implementation', deliveryBatch: { checks: [check] } } };
  const submission = { featureId: feature.id, submissionId: 'sub', dispatchId: 'dispatch', submissionDigest: 'sub-digest',
    outputSourceDigest: 'source', evidenceRefs: [ref], result: { status: 'blocked', failureClass: 'environment',
      blocker: { kind: 'environment', resumeWhen: 'proof: ' + ref } } };
  const state = { projectId: 'p', runId: 'run', revision: 7, status: 'ready', sourceDigest: 'source',
    features: [feature], submissions: [submission], events: [], leases: [], dispatches: [], decisions: [],
    metadata: { commandIntent: { action: 'implement' }, workspace: { root: process.cwd() }, projectFilePolicy: { mode: 'project-owned' } },
    attempts: { 'owner:environment': { failures: 1, limit: 3, exhausted: false } } };
  const gateId = 'delivery-check-' + digestJson(check);
  const payload = { operation: 'gate', gateId, status: 'environment-failed', exitCode: null,
    environmentError: { code: 'EACCES', message: 'Required toolchain file is unavailable: prior-path' } };
  const old = { kind: 'delivery-verification-receipt', status: 'environment-failed', check, approvedCheck: check,
    cacheHit: false, sourceDrift: false, sourceBefore: 'source', sourceAfter: 'source', timing: { processMs: 0 },
    key: { gateId, toolchainDigest: '0'.repeat(64) }, executorReceipt: { pluginId: 'delivery-process-verification', type: 'receipt', payload } };
  const metadata = { projectId: 'p', featureId: feature.id, dispatchId: submission.dispatchId, sourceDigest: 'source',
    labels: ['delivery-verification'] };
  let receipt = old;
  const evidenceStore = { read: async () => ({ metadata, bytes: Buffer.from(JSON.stringify(receipt)) }) };
  const current = await inspectDeliveryToolchain(check, process.cwd());
  assert.equal(current.error, null);
  for (const invalid of [
    { ...old, key: { ...old.key, toolchainDigest: current.digest } },
    { ...old, timing: { processMs: 1 } },
    { ...old, approvedCheck: { ...check, command: [process.execPath, '-v'] } },
    { ...old, executorReceipt: { ...old.executorReceipt, payload: { ...payload, startedAt: 'started' } } },
  ]) {
    receipt = invalid;
    assert.deepEqual(await inspectDeliveryFailureRetries(state, evidenceStore), []);
  }
  receipt = old;
  const reviews = await inspectDeliveryFailureRetries(state, evidenceStore);
  assert.equal(reviews[0].toolchainResolved, true);
  assert.equal(selectBlockedResumeFeature(state, { hostCheckReviews: reviews }), feature.id);
  const api = { evidenceStore, assertCurrentCommandState: async () => {},
    kernel: { reopenFeature: async (projectId, runId, input, command) => {
      assert.equal(command.expectedRevision, 7);
      assert.match(input.reason, /newly resolved toolchain/);
      state.events.push({ type: 'feature.reopened', ...input });
      return { state: { ...state, revision: 8 } };
    } } };
  assert.equal((await advanceIdleInterruption({ context: {}, api, state, project: { workspace: {} }, commandId: 'implement' })).revision, 8);
  assert.deepEqual(await inspectDeliveryFailureRetries(state, evidenceStore), []);
});
test('observed Host timeout can reopen its owner under the original remaining attempt budget',async()=>{
 const ref='evidence:'+ 'a'.repeat(64)+':'+ 'b'.repeat(64);
 const check={id:'original',command:['node','check.mjs']};
 const feature={id:'owner',state:'blocked',logicalRoot:'owner',dependsOn:[],metadata:{stage:'implementation',deliveryBatch:{checks:[check]}}};
 const submission={featureId:'owner',submissionId:'sub',dispatchId:'dispatch',submissionDigest:'sub-digest',outputSourceDigest:'source',evidenceRefs:[ref],
 result:{status:'blocked',failureClass:'environment',blocker:{kind:'environment',resumeWhen:'proof: '+ref}}};
 const state={projectId:'p',sourceDigest:'source',features:[feature],submissions:[submission],metadata:{projectFilePolicy:{mode:'project-owned'}},
 attempts:{'owner:environment':{key:'owner:environment',logicalRoot:'owner',failureClass:'environment',failures:1,limit:3,exhausted:false}}};
 const body={kind:'delivery-verification-receipt',status:'environment-failed',cacheHit:false,sourceDrift:false,sourceBefore:'source',sourceAfter:'source',approvedCheck:check,
 executorReceipt:{payload:{environmentError:{code:'GATE_PROCESS_TIMEOUT'},resourceReceipt:{supervised:true}}}};
 const record={metadata:{projectId:'p',featureId:'owner',dispatchId:'dispatch',sourceDigest:'source'},bytes:Buffer.from(JSON.stringify(body))};
 const store={read:async()=>record};
 const reviews=await inspectDeliveryFailureRetries(state,store);
 assert.equal(reviews.length,1);assert.equal(selectBlockedResumeFeature(state,{hostCheckReviews:reviews}),'owner');
 state.attempts['owner:environment'].exhausted=true;assert.deepEqual(await inspectDeliveryFailureRetries(state,store),[]);
 state.attempts['owner:environment'].exhausted=false;
 for(const changed of [{...body,sourceDrift:true},{...body,approvedCheck:{id:'substituted'}},{...body,executorReceipt:{payload:{environmentError:{code:'RESOURCE_SUPERVISOR_UNAVAILABLE'}}}}]){
 record.bytes=Buffer.from(JSON.stringify(changed));assert.deepEqual(await inspectDeliveryFailureRetries(state,store),[]);
 }
});

test('temporary memory pressure waits before the same supervised Gate and has a finite bound', async () => {
  const low = Object.assign(new Error('below reserve'), { code: 'RESOURCE_HOST_HEADROOM_LOW' });
  const busy = Object.assign(new Error('another supervised process owns the slot'), { code: 'RESOURCE_SLOT_BUSY' });
  const denied = Object.assign(new Error('no supervisor'), { code: 'RESOURCE_SUPERVISOR_UNAVAILABLE' });
  let samples = 0;
  const waits = [];
  const pause = async ms => { assert.equal(ms, 5000); };
  const result = await retryGateResourceAdmission(async () => {
    if (++samples === 1) throw low;
    if (samples === 2) throw busy;
    return { exitCode: 0 };
  }, event => waits.push(event), pause);
  assert.deepEqual(result, { exitCode: 0 });
  assert.deepEqual(waits.map(event => [event.phase, event.code, event.waitedMs]), [
    ['process-resource-wait', low.code, 0], ['process-resource-wait', busy.code, 5000],
  ]);
  samples = 0;
  await assert.rejects(retryGateResourceAdmission(async () => { samples++; throw low; }, null, pause), low);
  assert.equal(samples, 7);
  await assert.rejects(retryGateResourceAdmission(async () => { throw denied; }, null, () => assert.fail('must not wait')), denied);
});

test('a configured lower memory ceiling preserves every other supervised Gate limit', () => {
  const policy = { version: 'continuous-execution/1', resources: { testMemoryMiB: 4096, buildMemoryMiB: 2048 } };
  const primary = gateResourceLimits(policy, 20000);
  assert.equal(primary.memoryBytes, 4 * 1024 ** 3);
  assert.deepEqual(gateFallbackLimits(policy, primary), { ...primary, memoryBytes: 2 * 1024 ** 3 });
  assert.equal(gateFallbackLimits(null, primary), null);
  assert.equal(gateFallbackLimits({ ...policy, resources: { buildMemoryMiB: 4096, testMemoryMiB: 4096 } }, primary), null);
});

test('only the exact pre-launch headroom receipt can reopen its owner when the original reserve fits', async () => {
  const ref = 'evidence:' + 'a'.repeat(64) + ':' + 'b'.repeat(64);
  const check = { id: 'compile', command: ['node', 'verify.mjs'], executionClass: 'deterministic-process' };
  const feature = { id: 'owner', state: 'blocked', logicalRoot: 'owner', dependsOn: [],
    metadata: { stage: 'implementation', deliveryBatch: { checks: [check] } } };
  const submission = { featureId: feature.id, submissionId: 'sub', dispatchId: 'dispatch', submissionDigest: 'sub-digest',
    outputSourceDigest: 'source', evidenceRefs: [ref], result: { status: 'blocked', failureClass: 'environment',
      blocker: { kind: 'environment', resumeWhen: 'proof: ' + ref } } };
  const state = { projectId: 'p', runId: 'run', sourceDigest: 'source', features: [feature], submissions: [submission],
    metadata: { commandIntent: { action: 'implement' }, projectFilePolicy: { mode: 'project-owned' } },
    attempts: { 'owner:environment': { failures: 1, limit: 3, exhausted: false } }, events: [] };
  const gateId = 'delivery-check-' + digestJson(check);
  const payload = { gateId, operation: 'gate', status: 'environment-failed', exitCode: null, signal: null,
    stdout: '', stderr: '', environmentError: { code: 'RESOURCE_HOST_HEADROOM_LOW' } };
  const envelope = { type: 'receipt', pluginId: 'delivery-process-verification', payload };
  const receipt = { kind: 'delivery-verification-receipt', status: 'environment-failed', cacheHit: false, sourceDrift: false,
    sourceBefore: 'source', sourceAfter: 'source', key: { gateId }, check, approvedCheck: check, executorReceipt: envelope };
  const metadata = { projectId: 'p', runId: 'run', featureId: feature.id, dispatchId: submission.dispatchId,
    sourceDigest: 'source', labels: ['delivery-verification'] };
  const getReviews = (runtime = state, body = receipt, record = metadata, available = true) =>
    inspectDeliveryFailureRetries(runtime, { read: async () => ({ metadata: record, bytes: Buffer.from(JSON.stringify(body)) }) },
      undefined, { headroom: bytes => { assert.equal(bytes, 2 * 1024 ** 3); return available; } });
  assert.deepEqual(await getReviews(state, receipt, metadata, false), []);
  const reviews = await getReviews();
  assert.equal(reviews[0].headroomRestored, true);
  assert.equal(selectBlockedResumeFeature(state, { hostCheckReviews: reviews }), feature.id);
  const replacement = { ...state, runId: 'replacement',
    submissions: [{ ...submission, attemptBudgetKey: 'owner:environment' }], metadata: { ...state.metadata,
    completionCarryover: { priorRunId: 'run' }, continuousExecution: validateContinuousExecution({
      version: 'continuous-execution/1', resources: { testMemoryMiB: 4096, buildMemoryMiB: 2048 },
    }) } };
  assert.equal((await getReviews(replacement))[0].headroomRestored, true);
  assert.deepEqual(await getReviews({ ...state, sourceDigest: 'changed' }), []);
  assert.deepEqual(await getReviews(state, receipt, { ...metadata, runId: 'foreign' }), []);
  for (const invalid of [{ exitCode: 1 }, { stderr: 'child output' }, { resourceReceipt: { supervised: true } }]) {
    assert.deepEqual(await getReviews(state, { ...receipt, executorReceipt: { ...envelope, payload: { ...payload, ...invalid } } }), []);
  }
  assert.deepEqual(await getReviews({ ...state, events: [{ type: 'feature.reopened', featureId: feature.id, reason: ref }] }), []);
  state.attempts['owner:environment'].exhausted = true;
  assert.deepEqual(await getReviews(), []);
});

test('the current command retries a verified output conflict when its dependency is ready', async () => {
  const ref = 'evidence:' + 'a'.repeat(64) + ':' + 'b'.repeat(64);
  const check = { id: 'proof', command: ['node', 'verify.mjs', '--proof=target/fixed/proof.json'],
    inputs: ['verify.mjs'], outputs: ['target/fixed/proof.json'], cacheable: false };
  const dependency = { id: 'dependency', dependsOn: [], state: 'completed' };
  const feature = { id: 'owner', state: 'blocked', logicalRoot: 'owner', dependsOn: [dependency.id],
    allowedPaths: ['target'], metadata: { stage: 'implementation', deliveryBatch: { checks: [check] } } };
  const submission = { featureId: feature.id, submissionDigest: 'sub-digest', dispatchId: 'dispatch',
    outputSourceDigest: 'source', evidenceRefs: [ref], result: { status: 'blocked',
      failureClass: 'implementation-incomplete', blocker: { kind: 'implementation', resumeWhen: 'proof: ' + ref } } };
  const state = { projectId: 'p', runId: 'run', revision: 7, status: 'ready', sourceDigest: 'source',
    features: [dependency, feature], submissions: [submission], events: [], leases: [], dispatches: [], decisions: [],
    metadata: { commandIntent: { action: 'implement' }, workspace: { root: '.' },
      projectFilePolicy: { mode: 'project-owned', artifactRoots: ['target'], protectedPaths: [] } },
    attempts: { 'owner:implementation-incomplete': { failures: 1, limit: 3, exhausted: false } } };
  const project = { workspace: { root: '.' }, policy: { verificationOutputRoutes: {
    version: 'verification-output-routes/1', routes: [{ command: check.command,
      outputGeneration: { root: 'target/fixed', directory: 'target/generations', files: check.outputs } }] } } };
  const record = { metadata: { projectId: 'p', featureId: feature.id, dispatchId: 'dispatch', sourceDigest: 'source',
    labels: ['delivery-verification'] }, bytes: Buffer.from(JSON.stringify({
    kind: 'delivery-verification-receipt', status: 'failed', check, approvedCheck: check,
    cacheHit: false, sourceDrift: false, sourceBefore: 'source', sourceAfter: 'source',
    executorReceipt: { payload: { stderr: 'receiver requires fresh proof outputs',
      resourceReceipt: { supervised: true } } },
  })) };
  const evidenceStore = { read: async () => record };
  const actions = [];
  const api = { evidenceStore, assertCurrentCommandState: async () => actions.push('checked'),
    kernel: { reopenFeature: async (projectId, runId, input, command) => {
      actions.push({ projectId, runId, input, command });
      return { state: { ...state, revision: 8 } };
    } } };
  const advanced = await advanceIdleInterruption({ context: {}, api, state, project, commandId: 'implement' });
  assert.equal(advanced.revision, 8);
  assert.equal(actions[0], 'checked');
  assert.equal(actions[1].input.featureId, feature.id);
  assert.match(actions[1].input.reason, /verified fresh output binding/u);
  assert.equal(actions[1].command.expectedRevision, 7);
  assert.equal(state.attempts['owner:implementation-incomplete'].failures, 1);
  state.events.push({ type: 'feature.reopened', featureId: feature.id, reason: actions[1].input.reason });
  assert.deepEqual(await inspectDeliveryFailureRetries(state, evidenceStore, project), []);
  state.events.length = 0;
  state.metadata.operatorStop = { requested: true };
  assert.equal(await advanceIdleInterruption({ context: {}, api, state, project, commandId: 'implement' }), null);
});

test('a failed Gate retries its owner only with a verified child exit and new source or check', async () => {
  const ref = 'evidence:' + 'a'.repeat(64) + ':' + 'b'.repeat(64);
  const check = { id: 'behavior', command: ['node', 'verify.mjs'], executionClass: 'deterministic-process' };
  const feature = { id: 'owner', state: 'blocked', logicalRoot: 'owner', dependsOn: [],
    metadata: { stage: 'implementation', deliveryBatch: { checks: [check] } } };
  const submission = { featureId: feature.id, dispatchId: 'dispatch', submissionDigest: 'sub', outputSourceDigest: 'source',
    evidenceRefs: [ref], result: { status: 'blocked', failureClass: 'implementation-incomplete',
      blocker: { kind: 'implementation', resumeWhen: 'proof: ' + ref } } };
  const state = { runId: 'run', projectId: 'p', sourceDigest: 'source', features: [feature], submissions: [submission], events: [],
    metadata: { projectFilePolicy: { mode: 'project-owned' } },
    attempts: { 'owner:implementation-incomplete': { failures: 1, limit: 3 } } };
  const metadata = { runId: 'run', projectId: 'p', featureId: feature.id, dispatchId: 'dispatch', sourceDigest: 'source',
    labels: ['delivery-verification'] };
  const gateId = 'delivery-check-' + digestJson(check);
  const payload = { gateId, operation: 'gate', status: 'failed', exitCode: 1, outputReceipt: { status: 'cleaned' },
    resourceReceipt: { supervised: true }, stderr: 'assertion failed' };
  const reviews = (child = payload, record = metadata) => inspectDeliveryFailureRetries(state, { read: async () => ({
    metadata: record,
    bytes: Buffer.from(JSON.stringify({ kind: 'delivery-verification-receipt', status: 'failed', check, approvedCheck: check,
      key: { gateId }, sourceBefore: 'source', sourceAfter: 'source', cacheHit: false, sourceDrift: false,
      executorReceipt: { type: 'receipt', pluginId: 'delivery-process-verification', payload: child } })),
  }) });
  const [first] = await reviews();
  assert.equal(first.ownerRepair, true);
  assert.deepEqual(await reviews({ ...payload, exitCode: 0 }), []);
  assert.deepEqual(await reviews({ ...payload, environmentError: { code: 'RESOURCE_SUPERVISOR_UNAVAILABLE' } }), []);
  assert.deepEqual(await reviews(payload, { ...metadata, runId: 'unrelated' }), []);
  state.events.push({ type: 'feature.reopened', featureId: feature.id,
    reason: deliveryOwnerRetryReason({ ...first, evidenceRef: ref.replaceAll('a', 'c') }) });
  assert.deepEqual(await reviews({ ...payload, stderr: 'assertion failed with a different log path' }), []);
});
