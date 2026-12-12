import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { createCodexCollaborationHostAdapter } from '../integrations/codex/agent-harness-codex/lib/codex-collaboration-host-adapter.mjs';
import { createStdioHostExchange } from '../integrations/codex/agent-harness-codex/lib/stdio-host-exchange.mjs';
import { createVisibleLifecycleIntent, decodeVisibleLifecycleIntent, encodeVisibleLifecycleIntent, validateVisibleLifecycleIntent } from '../integrations/codex/agent-harness-codex/lib/visible-lifecycle-intent.mjs';
import { digestJson } from '../src/common/canonical.mjs';
import { harnessTemporaryRoot } from '../src/common/write-boundary.mjs';
import { assertRecoverableNativeImplementationResult } from '../src/application/development-terminal-result.mjs';
import { hasUnleasedNativeFence } from '../src/application/interrupted-workspace-recovery.mjs';

const businessResult = {
  status: 'completed',
  summary: 'Visible Agent completed the bounded review.',
  checkpoints: [{ id: 'review', status: 'passed', summary: 'Review completed.', evidence: ['src/example.mjs:1'] }],
  made: [], notMade: [], changedFiles: [], observations: [], findings: [], followUpFeatures: [], failureClass: null, blocker: null,
};

const setup = async (t, { spawnResult = undefined, interruptStops = true } = {}) => {
  const controlRoot = resolve(process.cwd());
  const parent = resolve(harnessTemporaryRoot(), 'codex-visible-host-bridge');
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(resolve(parent, 'case-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tasks = new Map();
  const requests = [];
  const exchange = async request => {
    requests.push(structuredClone(request));
    const unsigned = structuredClone(request);
    delete unsigned.requestDigest;
    assert.equal(request.requestDigest, digestJson(unsigned));
    if (request.operation === 'spawn') {
      assert.equal(request.tool, 'collaboration.spawn_agent');
      assert.equal(request.arguments.fork_turns, 'none');
      assert.equal(request.arguments.message, 'exact prompt\nwith newline');
      const result = structuredClone(spawnResult ?? { task_name: `/root/${request.arguments.task_name}` });
      tasks.set(typeof result.task_name === 'string' ? result.task_name : `/root/${request.arguments.task_name}`, 'running');
      return result;
    }
    if (request.operation === 'wait') return { message: 'Agent completed.', timed_out: false };
    if (request.operation === 'interrupt') {
      assert.equal(request.tool, 'collaboration.interrupt_agent');
      const previous_status = tasks.get(request.arguments.target) ?? 'not_found';
      if (interruptStops && tasks.has(request.arguments.target)) tasks.set(request.arguments.target, 'interrupted');
      return { previous_status };
    }
    assert.equal(request.tool, 'collaboration.list_agents');
    assert.deepEqual(request.arguments, {});
    return { agents: [...tasks].map(([agent_name, agent_status]) => ({ agent_name, agent_status })) };
  };
  const create = (sessionId = 'session-fixture', options = {}) => createCodexCollaborationHostAdapter({ exchange, controlRoot, dataRoot: resolve(root, 'data'), sessionId, now: () => '2026-09-15T00:00:00.000Z', waitTimeoutMs: 1000, ...options });
  return { root, tasks, requests, exchange, create };
};

const spawnInput = { projectId: 'engine', runId: 'run-1', dispatchId: 'dispatch-1', packetDigest: 'a'.repeat(64), promptDigest: 'b'.repeat(64), prompt: 'exact prompt\nwith newline' };

test('recovery collects a bound capacity failure after Coordinator loss, without interrupt or source claims', async t => {
  const fixture = await setup(t);
  const host = fixture.create();
  const spawned = await host.adapter.spawn(spawnInput);
  const runtimeReceipt = { visibility: spawned.visibility, hostSpawnReceipt: spawned.receipt,
    prompt: { promptDigest: spawnInput.promptDigest }, resultContractDigest: 'c'.repeat(64) };
  await host.adapter.confirm({ ...spawnInput, agentId: spawned.agentId, runtimeReceipt });
  fixture.tasks.set(spawned.agentId, { errored: 'Selected model is at capacity.' });
  // Recovery uses a new adapter instance, with the original persisted Lease.
  const recovery = fixture.create();
  const observed = await recovery.adapter.heartbeatVisibleAgent({ dispatch: spawnInput, prompt: runtimeReceipt.prompt,
    agentId: spawned.agentId, runtimeReceipt });
  assert.equal(observed.status, 'failed');
  const transported = await recovery.adapter.result({ agentId: spawned.agentId, dispatchId: spawnInput.dispatchId, runtimeReceipt });
  const effect = await recovery.journal.read(spawned.receipt.effectId, { required: true });
  assertRecoverableNativeImplementationResult({ transported, effect,
    lease: { agentId: spawned.agentId, runtimeReceipt }, dispatch: spawnInput,
    feature: { metadata: { stage: 'implementation' } } });
  assert.equal(transported.result.failureClass, 'runtime-provider');
  assert.deepEqual(transported.result.changedFiles, []);
  assert.equal(effect.state, 'settled');
  assert.equal(fixture.requests.some(request => request.operation === 'interrupt'), false);
});

test('recovery re-reads only the exact settled native observation after fresh Agent absence', async t => {
  const fixture = await setup(t);
  const host = fixture.create();
  const spawned = await host.adapter.spawn(spawnInput);
  const runtimeReceipt = { visibility: spawned.visibility, hostSpawnReceipt: spawned.receipt };
  await host.adapter.confirm({ ...spawnInput, agentId: spawned.agentId, runtimeReceipt });
  const task = { agent_name: spawned.agentId, agent_status: { completed: JSON.stringify(businessResult) } };
  fixture.tasks.set(spawned.agentId, task.agent_status);
  const first = await host.adapter.result({ agentId: spawned.agentId, dispatchId: spawnInput.dispatchId, runtimeReceipt });
  fixture.tasks.delete(spawned.agentId);
  await assert.rejects(() => host.adapter.result({ agentId: spawned.agentId, dispatchId: spawnInput.dispatchId, runtimeReceipt }),
    error => error.code === 'CODEX_COLLABORATION_AGENT_NOT_FOUND');
  let original = { task, receipt: { sessionId: 'session-fixture', requestDigest: first.receipt.observationRequestDigest, receiptDigest: 'c'.repeat(64) } };
  const recovery = fixture.create('session-fixture', { readSettledObservation: async () => structuredClone(original) });
  const observed = await recovery.adapter.heartbeatVisibleAgent({ dispatch: spawnInput, prompt: spawnInput, agentId: spawned.agentId, runtimeReceipt });
  assert.equal(observed.verified, true);
  const second = await recovery.adapter.result({ agentId: spawned.agentId, dispatchId: spawnInput.dispatchId, runtimeReceipt });
  assert.deepEqual(second.result, first.result);
  assert.deepEqual(second.receipt, first.receipt);
  assert.notEqual(second.runtimeEvidence.settledObservation.absenceRequestDigest, first.receipt.observationRequestDigest);
  original.task.agent_status.completed = JSON.stringify({ ...businessResult, changedFiles: ['src/forged'] });
  await assert.rejects(() => recovery.adapter.result({ agentId: spawned.agentId, dispatchId: spawnInput.dispatchId, runtimeReceipt }),
    error => error.code === 'CODEX_COLLABORATION_SETTLED_RESULT_MISMATCH');
});

test('Codex collaboration adapter binds the real native envelope, canonical task, Lease, wait, and result', async t => {
  const fixture = await setup(t);
  const host = fixture.create();
  const reconciled = await host.adapter.reconcile({ activeEffectIds: [] });
  assert.equal(reconciled.ready, true);
  const spawned = await host.adapter.spawn(spawnInput);
  assert.match(spawned.agentId, /^\/root\/ah_/);
  assert.equal(spawned.receipt.nativeTaskName, spawned.agentId);
  const runtimeReceipt = { visibility: spawned.visibility, hostSpawnReceipt: spawned.receipt };
  const observation = await host.adapter.verifyVisibleLease({ dispatch: { dispatchId: 'dispatch-1', packetDigest: 'a'.repeat(64) }, prompt: { promptDigest: 'b'.repeat(64) }, agentId: spawned.agentId, runtimeReceipt });
  assert.equal(observation.verified, true);
  await host.adapter.confirm({ ...spawnInput, agentId: spawned.agentId, runtimeReceipt });
  fixture.tasks.set(spawned.agentId, { completed: JSON.stringify(businessResult) });
  const waited = await host.adapter.wait({ agentId: spawned.agentId, dispatchId: 'dispatch-1', runtimeReceipt });
  assert.equal(waited.status, 'completed');
  const transported = await host.adapter.result({ agentId: spawned.agentId, dispatchId: 'dispatch-1', runtimeReceipt });
  assert.deepEqual(transported.result, businessResult);
  assert.equal(transported.runtimeEvidence.verificationReceipts.length, 1);
  assert.equal((await host.journal.read(spawned.receipt.effectId)).state, 'settled');
  assert.deepEqual(fixture.requests.map(request => request.operation), ['inspect', 'spawn', 'inspect', 'inspect', 'wait', 'inspect', 'inspect']);
  assert.deepEqual(Object.keys(fixture.requests.find(request => request.operation === 'spawn')).slice(0, 4), ['protocolVersion', 'kind', 'tool', 'arguments']);
});

test('a missing source-link spawn observation retries the read without repeating native spawn', async t => {
  const fixture = await setup(t);
  const observations = [];
  const host = fixture.create('rollout-spawn-observation', { exchange: async request => {
    if (request.operation === 'inspect') {
      observations.push(request);
      if (observations.length === 1) throw Object.assign(new Error('Reply was absent'), {
        code: 'CODEX_ROLLOUT_RESPONSE_TIMEOUT',
        details: { operation: 'inspect', tool: 'collaboration.list_agents', matchingNativeCalls: 0 },
      });
    }
    return fixture.exchange(request);
  } });
  const spawned = await host.adapter.spawn(spawnInput);
  assert.equal(fixture.requests.filter(request => request.operation === 'spawn').length, 1);
  assert.equal(observations.length, 2);
  assert.notEqual(observations[0].requestId, observations[1].requestId);
  assert.deepEqual(observations[0].binding, observations[1].binding);
  assert.equal((await host.journal.read(spawned.receipt.effectId)).state, 'agent-observed');
});

test('source-link waiting observes the exact Agent without depending on a native wait reply', async t => {
  const fixture = await setup(t);
  const host = fixture.create('rollout-poll-fixture', { observeAfterLocalWait: true });
  const spawned = await host.adapter.spawn(spawnInput);
  const runtimeReceipt = { visibility: spawned.visibility, hostSpawnReceipt: spawned.receipt };
  await host.adapter.confirm({ ...spawnInput, agentId: spawned.agentId, runtimeReceipt });
  const input = { agentId: spawned.agentId, dispatchId: spawnInput.dispatchId, runtimeReceipt };
  assert.equal((await host.adapter.wait(input)).status, 'running');
  fixture.tasks.set(spawned.agentId, { completed: JSON.stringify(businessResult) });
  const terminal = await host.adapter.wait(input);
  const observation = fixture.requests.at(-1);
  assert.equal(terminal.status, 'completed');
  assert.equal(observation.tool, 'collaboration.list_agents');
  assert.equal(observation.binding.dispatchId, spawnInput.dispatchId);
  assert.equal(terminal.receipt.inspectRequestDigest, observation.requestDigest);
  assert.equal(fixture.requests.some(request => request.tool === 'collaboration.wait_agent'), false);
  assert.deepEqual((await host.adapter.result(input)).result, businessResult);
  assert.equal((await host.journal.read(spawned.receipt.effectId)).state, 'settled');
});

test('native failed, interrupted, blocked, and output-less completed states become committable terminal results', async t => {
  for (const [nativeStatus, expected] of [
    [{ failed: 'provider failed the child task' }, { status: 'failed', failureClass: 'runtime-provider', code: 'CODEX_COLLABORATION_AGENT_FAILED' }],
    [{ errored: 'provider exhausted its usage limit' }, { status: 'failed', failureClass: 'runtime-provider', code: 'CODEX_COLLABORATION_AGENT_FAILED' }],
    ['interrupted', { status: 'failed', failureClass: 'runtime-interrupted', code: 'CODEX_COLLABORATION_AGENT_INTERRUPTED' }],
    ['blocked', { status: 'blocked', failureClass: 'runtime-blocked', code: 'CODEX_COLLABORATION_AGENT_BLOCKED' }],
    ['completed', { status: 'failed', failureClass: 'runtime-contract', code: 'CODEX_COLLABORATION_RESULT_UNAVAILABLE' }],
  ]) {
    const fixture = await setup(t);
    const host = fixture.create(`terminal-${expected.code}`);
    const spawned = await host.adapter.spawn({ ...spawnInput, dispatchId: `dispatch-${expected.code}` });
    const runtimeReceipt = { visibility: spawned.visibility, hostSpawnReceipt: spawned.receipt };
    await host.adapter.confirm({ ...spawnInput, dispatchId: `dispatch-${expected.code}`, agentId: spawned.agentId, runtimeReceipt });
    fixture.tasks.set(spawned.agentId, nativeStatus);
    const waited = await host.adapter.wait({ agentId: spawned.agentId, dispatchId: `dispatch-${expected.code}`, runtimeReceipt });
    assert.equal(waited.status, expected.status);
    const transported = await host.adapter.result({ agentId: spawned.agentId, dispatchId: `dispatch-${expected.code}`, runtimeReceipt });
    assert.equal(transported.result.status, expected.status);
    assert.equal(transported.result.failureClass, expected.failureClass);
    assert.equal(transported.result.blocker.code, expected.code);
    assert.equal(transported.runtimeEvidence.hostTerminalFailure.kind, 'host-terminal-failure-receipt');
    assert.equal(transported.runtimeEvidence.hostTerminalFailure.receiptDigest, transported.receipt.terminalFailureDigest);
    assert.equal(transported.runtimeEvidence.hostTerminalFailure.resultDigest, digestJson(transported.result));
    assert.equal((await host.journal.read(spawned.receipt.effectId)).state, 'settled');
  }
});

test('Codex adapter records invalid native output as a bound terminal failure', async t => {
  const fixture = await setup(t);
  const host = fixture.create('invalid-result-schema');
  const spawned = await host.adapter.spawn(spawnInput);
  const runtimeReceipt = { visibility: spawned.visibility, hostSpawnReceipt: spawned.receipt };
  await host.adapter.confirm({ ...spawnInput, agentId: spawned.agentId, runtimeReceipt });
  fixture.tasks.set(spawned.agentId, { completed: JSON.stringify({ status: 'completed', summary: 'missing changedFiles' }) });
  const transported = await host.adapter.result({ agentId: spawned.agentId, dispatchId: spawnInput.dispatchId, runtimeReceipt });
  assert.equal(transported.result.status, 'failed');
  assert.equal(transported.result.blocker.code, 'CODEX_COLLABORATION_RESULT_SCHEMA_INVALID');
  assert.match(transported.runtimeEvidence.resultRejection.nativeOutputDigest, /^[a-f0-9]{64}$/);
  assert.equal(transported.runtimeEvidence.resultRejection.kind, 'result-rejected-receipt');
  assert.equal(transported.runtimeEvidence.resultRejection.version, '1.0');
  assert.equal(transported.receipt.rejectionDigest, transported.runtimeEvidence.resultRejection.receiptDigest);
  assert.equal((await host.journal.read(spawned.receipt.effectId)).state, 'settled');
});

test('Codex visible adapter transports declared typed outputs without applying the CLI provider schema', async t => {
  const fixture = await setup(t);
  const host = fixture.create('typed-output');
  const spawned = await host.adapter.spawn(spawnInput);
  const runtimeReceipt = { visibility: spawned.visibility, hostSpawnReceipt: spawned.receipt };
  await host.adapter.confirm({ ...spawnInput, agentId: spawned.agentId, runtimeReceipt });
  const typed = { status: 'completed', summary: 'Question parsed.', changedFiles: [], outputs: { question: { schemaId: 'question-v1', value: { question: 'What changed?' }, evidenceRefs: [] } } };
  fixture.tasks.set(spawned.agentId, { completed: JSON.stringify(typed) });
  const transported = await host.adapter.result({ agentId: spawned.agentId, dispatchId: spawnInput.dispatchId, runtimeReceipt });
  assert.deepEqual(transported.result, typed);
});

test('malformed completed native output becomes a terminal contract failure with its raw digest', async t => {
  const fixture = await setup(t);
  const host = fixture.create('malformed-output');
  const spawned = await host.adapter.spawn(spawnInput);
  const runtimeReceipt = { visibility: spawned.visibility, hostSpawnReceipt: spawned.receipt };
  await host.adapter.confirm({ ...spawnInput, agentId: spawned.agentId, runtimeReceipt });
  fixture.tasks.set(spawned.agentId, { completed: 'not JSON' });
  const transported = await host.adapter.result({ agentId: spawned.agentId, dispatchId: spawnInput.dispatchId, runtimeReceipt });
  assert.equal(transported.result.status, 'failed');
  assert.equal(transported.runtimeEvidence.resultRejection.code, 'CODEX_COLLABORATION_RESULT_JSON_INVALID');
  assert.equal((await host.journal.read(spawned.receipt.effectId)).state, 'settled');
});

test('legacy provider identity spawn envelope fails closed and the spawned Agent is interrupted before return', async t => {
  const fixture = await setup(t, { spawnResult: { agent_id: 'provider-agent-1', nickname: 'Ada' } });
  const host = fixture.create();
  await assert.rejects(() => host.adapter.spawn(spawnInput), error => error.code === 'CODEX_COLLABORATION_SPAWN_RESULT_INVALID' && error.details?.containment?.disposition === 'interrupted');
  assert.equal(fixture.requests.filter(request => request.operation === 'interrupt').length, 1);
  assert.equal((await host.journal.list())[0].state, 'contained');
});

test('spawn task identity mismatch fails closed and contains the returned Agent', async t => {
  const fixture = await setup(t, { spawnResult: { task_name: '/root/unrelated-task' } });
  const host = fixture.create();
  await assert.rejects(() => host.adapter.spawn(spawnInput), error => error.code === 'CODEX_COLLABORATION_TASK_NAME_MISMATCH' && error.details?.containment?.disposition === 'interrupted');
  assert.equal(fixture.requests.filter(request => request.operation === 'interrupt').length, 1);
  assert.equal(fixture.tasks.get('/root/unrelated-task'), 'interrupted');
  assert.equal((await host.journal.list())[0].state, 'contained');
});

test('filtered Host journal retains exact relevant effects and still validates discarded histories',async t=>{
  const fixture=await setup(t),host=fixture.create();
  await host.adapter.spawn(spawnInput);
  const all=await host.journal.list();assert.equal(all.length,1);
  assert.deepEqual(await host.journal.list({include:e=>e.binding.runId===all[0].binding.runId}),all);
  assert.deepEqual(await host.journal.list({include:()=>false}),[]);
  assert.deepEqual(await host.journal.unresolved(),all.filter(e=>!['settled','contained'].includes(e.state)));
  await writeFile(host.journal.file(all[0].effectId),JSON.stringify({...all[0],effectDigest:'a'.repeat(64)}));
  await assert.rejects(host.journal.list({include:()=>false}),{code:'CODEX_HOST_EFFECT_DIGEST_MISMATCH'});
});

test('preflight reconciliation contains a crash-window Agent before any later spawn', async t => {
  const fixture = await setup(t);
  const first = fixture.create('crashed-session');
  const taskName = 'ah_crash_window_fixture';
  const requestBody = { protocolVersion: '1.0', kind: 'codex-visible-host-request', sessionId: 'crashed-session', requestId: 'host_request_crash', operation: 'spawn', tool: 'collaboration.spawn_agent', arguments: { task_name: taskName, fork_turns: 'none', message: 'prompt' }, binding: { projectId: 'engine', runId: 'run-1', dispatchId: 'dispatch-crash', packetDigest: 'c'.repeat(64), promptDigest: 'd'.repeat(64) }, createdAt: '2026-09-15T00:00:00.000Z' };
  const request = { ...requestBody, requestDigest: digestJson(requestBody) };
  await first.journal.prepare({ request, taskName, binding: request.binding });
  fixture.tasks.set(`/root/${taskName}`, 'running');
  const restarted = fixture.create('restarted-session');
  const reconciled = await restarted.adapter.reconcile({ activeEffectIds: [] });
  assert.equal(reconciled.ready, true);
  assert.equal(fixture.tasks.get(`/root/${taskName}`), 'interrupted');
  assert.equal((await restarted.journal.unresolved()).length, 0);
  assert.equal(fixture.requests.filter(item => item.operation === 'interrupt').length, 1);
});

test('development recovery fences a late native spawn without inventing a spawn receipt', async t => {
  const fixture = await setup(t);
  fixture.tasks.set('/root', 'running');
  for (const [status, disposition] of [['running', 'interrupted'], ['completed', 'already-terminal'], [null, 'absent-after-interrupt']]) {
    const sessionId = `late-spawn-${status}`;
    const host = fixture.create(sessionId);
    const { prompt: message, ...binding } = spawnInput;
    const taskName = `ah_${digestJson({ sessionId, ...binding }).slice(0, 20)}`;
    const nativeName = `/root/${taskName}`;
    const body = { protocolVersion: '1.0', kind: 'codex-visible-host-request', sessionId,
      requestId: `host_request_late_${status}`, operation: 'spawn', tool: 'collaboration.spawn_agent',
      arguments: { task_name: taskName, fork_turns: 'none', message }, binding, createdAt: '2026-09-15T00:00:00.000Z' };
    const { effect } = await host.journal.prepare({ request: { ...body, requestDigest: digestJson(body) }, taskName, binding });
    if (status) fixture.tasks.set(nativeName, status);
    await host.adapter.contain({ effectId: effect.effectId, reason: 'development-run-recovery-unleased' });
    const contained = await host.journal.read(effect.effectId);
    assert.equal(contained.outcome.disposition, disposition);
    assert.equal(contained.canonicalAgentName, nativeName);
    assert.equal(contained.nativeTaskName, null);
    assert.equal(contained.nativeResult, null);
    assert.equal(hasUnleasedNativeFence(contained), status !== null);
    assert.equal(hasUnleasedNativeFence(contained, { allowUnobservedAbsence: true }), true);
    assert.equal(hasUnleasedNativeFence({ ...contained, outcome: { ...contained.outcome, observationSessionId: 'other-session' } },
      { allowUnobservedAbsence: true }), false);
  }
  assert.equal(fixture.requests.some(request => request.operation === 'spawn'), false);
});

test('development recovery fences a returned spawn before any Lease was bound', async t => {
  const fixture = await setup(t);
  for (const [status, disposition] of [[null, 'absent-after-interrupt'], ['completed', 'already-terminal'], ['running', 'interrupted']]) {
    const sessionId = `spawn-response-${status}`;
    const host = fixture.create(sessionId);
    const { prompt: message, ...binding } = spawnInput;
    const taskName = `ah_${digestJson({ sessionId, ...binding }).slice(0, 20)}`;
    const agentName = `/root/${taskName}`;
    const body = { protocolVersion: '1.0', kind: 'codex-visible-host-request', sessionId,
      requestId: `host_request_response_${status}`, operation: 'spawn', tool: 'collaboration.spawn_agent',
      arguments: { task_name: taskName, fork_turns: 'none', message }, binding, createdAt: '2026-09-15T00:00:00.000Z' };
    const { effect } = await host.journal.prepare({ request: { ...body, requestDigest: digestJson(body) }, taskName, binding });
    const nativeResult = { task_name: agentName };
    await host.journal.transition(effect.effectId, { expectedRevision: effect.revision, commandId: `responded-${status}`,
      state: 'spawn-responded', patch: { nativeResult } });
    if (status) fixture.tasks.set(agentName, status);

    const firstRequest = fixture.requests.length;
    await fixture.create(sessionId).adapter.contain({ effectId: effect.effectId, reason: 'development-run-recovery-unleased' });
    const contained = await host.journal.read(effect.effectId);
    assert.equal(contained.outcome.disposition, disposition);
    assert.equal(contained.canonicalAgentName, agentName);
    assert.deepEqual(contained.nativeResult, nativeResult);
    assert.equal(hasUnleasedNativeFence(contained), true);
    const nativeCalls = fixture.requests.slice(firstRequest);
    assert.deepEqual(nativeCalls.map(request => request.operation),
      status === 'completed' ? ['inspect'] : ['inspect', 'interrupt', 'inspect']);
    if (status !== 'completed') assert.equal(nativeCalls[1].arguments.target, agentName);
  }
});

test('development recovery fences an absent bound Agent with native interrupt and fresh absence observation', async t => {
  const fixture = await setup(t);
  const host = fixture.create('old-session');
  const spawned = await host.adapter.spawn(spawnInput);
  const runtimeReceipt = { visibility: spawned.visibility, hostSpawnReceipt: spawned.receipt };
  await host.adapter.confirm({ ...spawnInput, agentId: spawned.agentId, runtimeReceipt });
  fixture.tasks.delete(spawned.agentId);
  const recovery = fixture.create('recovery-session');
  const contained = await recovery.adapter.contain({ agentId: spawned.agentId, dispatchId: spawnInput.dispatchId,
    runtimeReceipt, reason: 'development-run-recovery' });
  assert.equal(contained.outcome.disposition, 'absent-after-interrupt');
  assert.equal((await recovery.journal.read(spawned.receipt.effectId)).state, 'contained');
  assert.equal(fixture.requests.filter(request => request.operation === 'interrupt').at(-1).arguments.target, spawned.agentId);
  assert.equal(fixture.requests.slice(-3).map(request => request.operation).join(','), 'inspect,interrupt,inspect');
});

test('development recovery contains an errored bound Agent without another interrupt', async t => {
  const fixture = await setup(t);
  const host = fixture.create('old-session');
  const spawned = await host.adapter.spawn(spawnInput);
  const runtimeReceipt = { visibility: spawned.visibility, hostSpawnReceipt: spawned.receipt };
  await host.adapter.confirm({ ...spawnInput, agentId: spawned.agentId, runtimeReceipt });
  fixture.tasks.set(spawned.agentId, { errored: 'provider exhausted its usage limit' });
  const recovery = fixture.create('recovery-session');
  const contained = await recovery.adapter.contain({ agentId: spawned.agentId, dispatchId: spawnInput.dispatchId,
    runtimeReceipt, reason: 'development-run-recovery' });
  assert.equal(contained.outcome.disposition, 'already-terminal');
  assert.equal((await recovery.journal.read(spawned.receipt.effectId)).state, 'contained');
  assert.equal(fixture.requests.filter(request => request.operation === 'interrupt').length, 0);
});

test('preflight fences a missing bound Agent before ordinary source recovery', async t => {
  const f = await setup(t);
  const host = f.create();
  const spawned = await host.adapter.spawn(spawnInput);
  await host.adapter.confirm({ ...spawnInput, agentId: spawned.agentId,
    runtimeReceipt: { visibility: spawned.visibility, hostSpawnReceipt: spawned.receipt } });
  f.tasks.delete(spawned.agentId);
  const report = await host.adapter.reconcile({ activeEffectIds: [] });
  assert.equal(report.ready, true);
  const effect = await host.journal.read(spawned.receipt.effectId);
  assert.equal(effect.outcome.disposition, 'absent-after-interrupt');
  assert.equal(effect.outcome.target, spawned.agentId);
  assert.deepEqual(f.requests.slice(-3).map(r => r.operation), ['inspect', 'interrupt', 'inspect']);
});

const missingLegacyEffect = async t => {
  const f = await setup(t);
  const host = f.create();
  const spawned = await host.adapter.spawn(spawnInput);
  const runtimeReceipt = { visibility: spawned.visibility, hostSpawnReceipt: spawned.receipt };
  await host.adapter.confirm({ ...spawnInput, agentId: spawned.agentId, runtimeReceipt });
  f.tasks.delete(spawned.agentId);
  const effect = await host.journal.read(spawned.receipt.effectId);
  const legacy = (await host.journal.transition(effect.effectId, { expectedRevision: effect.revision,
    commandId: 'legacy-preflight', state: 'contained', patch: { outcome: {
      reason: 'preflight-reconciliation', disposition: 'not-observed', observedAgentName: null,
      observationRequestDigest: 'c'.repeat(64) } } })).effect;
  return { ...f, host, spawned, runtimeReceipt, legacy };
};

test('legacy not-observed containment gains a native absence fence while retaining the original proof', async t => {
  const f = await missingLegacyEffect(t);
  const recovered = await f.create('restarted').adapter.contain({ agentId: f.spawned.agentId,
    dispatchId: spawnInput.dispatchId, runtimeReceipt: f.runtimeReceipt, reason: 'development-run-recovery' });
  assert.equal(recovered.outcome.disposition, 'absent-after-interrupt');
  assert.equal(recovered.outcome.priorContainment.effectDigest, f.legacy.effectDigest);
  assert.deepEqual(recovered.outcome.priorContainment.outcome, f.legacy.outcome);
  const effect = await f.host.journal.read(f.legacy.effectId);
  assert.equal(effect.state, 'contained');
  assert.deepEqual(effect.binding, f.legacy.binding);
  assert.equal(effect.sessionId, f.legacy.sessionId);
  assert.deepEqual(f.requests.slice(-3).map(r => r.operation), ['inspect', 'interrupt', 'inspect']);
  const count = f.requests.length;
  await f.host.adapter.contain({ effectId: f.legacy.effectId, reason: 'development-run-recovery' });
  assert.equal(f.requests.length, count);
  await assert.rejects(() => f.host.journal.transition(effect.effectId, {
    expectedRevision: effect.revision, commandId: 'reopen', state: 'lease-bound' }),
  error => error.code === 'CODEX_HOST_EFFECT_TRANSITION_INVALID');
});

test('legacy absence supplementation fails closed for bad native interrupt or an Agent reappearing', async t => {
  for (const mode of ['interrupt', 'verification', 'before']) {
    const f = await missingLegacyEffect(t);
    if (mode === 'before') f.tasks.set(f.spawned.agentId, 'running');
    const host = createCodexCollaborationHostAdapter({ controlRoot: process.cwd(), dataRoot: resolve(f.root, 'data'),
      sessionId: 'recovery', exchange: async request => {
        const result = await f.exchange(request);
        if (request.operation === 'interrupt') {
          if (mode === 'interrupt') return { previous_status: 'running' };
          if (mode === 'verification') f.tasks.set(f.spawned.agentId, 'running');
        }
        return result;
      } });
    await assert.rejects(() => host.adapter.contain({ effectId: f.legacy.effectId, reason: 'development-run-recovery' }),
      error => error.code === 'CODEX_COLLABORATION_AGENT_ABSENCE_UNVERIFIED');
    assert.deepEqual(await host.journal.read(f.legacy.effectId), f.legacy);
  }
});

test('absence confirmation cannot rewrite a terminal effect with incomplete or cross-Agent proof', async t => {
  const f = await missingLegacyEffect(t);
  const outcome = { reason: 'preflight-reconciliation', disposition: 'absent-after-interrupt',
    target: f.spawned.agentId, observationRequestDigest: 'd'.repeat(64), interruptRequestDigest: 'e'.repeat(64),
    interruptResultDigest: 'f'.repeat(64), verificationRequestDigest: 'a'.repeat(64) };
  for (const patch of [{ target: '/root/other' }, { disposition: 'interrupted' },
    { verificationRequestDigest: null }, { reason: 'unrelated' }]) {
    await assert.rejects(() => f.host.journal.confirmAbsent(f.legacy.effectId, {
      expectedRevision: f.legacy.revision, commandId: 'bad-proof', outcome: { ...outcome, ...patch } }),
    error => error.code === 'CODEX_HOST_EFFECT_ABSENCE_PROOF_INVALID');
    assert.deepEqual(await f.host.journal.read(f.legacy.effectId), f.legacy);
  }
});

test('unverified containment blocks preflight and leaves the Host Effect unresolved', async t => {
  const fixture = await setup(t, { interruptStops: false });
  const host = fixture.create();
  const taskName = 'ah_uncontained_fixture';
  const requestBody = { protocolVersion: '1.0', kind: 'codex-visible-host-request', sessionId: 'session-fixture', requestId: 'host_request_uncontained', operation: 'spawn', tool: 'collaboration.spawn_agent', arguments: { task_name: taskName, fork_turns: 'none', message: 'prompt' }, binding: { projectId: 'engine', runId: 'run-1', dispatchId: 'dispatch-uncontained', packetDigest: 'e'.repeat(64), promptDigest: 'f'.repeat(64) }, createdAt: '2026-09-15T00:00:00.000Z' };
  const request = { ...requestBody, requestDigest: digestJson(requestBody) };
  await host.journal.prepare({ request, taskName, binding: request.binding });
  fixture.tasks.set(`/root/${taskName}`, 'running');
  const reconciled = await host.adapter.reconcile({ activeEffectIds: [] });
  assert.equal(reconciled.ready, false);
  assert.equal(reconciled.issues[0].code, 'CODEX_COLLABORATION_CONTAINMENT_UNVERIFIED');
  assert.equal((await host.journal.unresolved()).length, 1);
});

test('Codex collaboration adapter rejects a forged cross-Dispatch spawn Receipt before attestation', async t => {
  const fixture = await setup(t);
  const host = fixture.create();
  const spawned = await host.adapter.spawn(spawnInput);
  const forged = structuredClone(spawned.receipt);
  forged.dispatchId = 'dispatch-2';
  await assert.rejects(() => host.adapter.verifyVisibleLease({ dispatch: { dispatchId: 'dispatch-1', packetDigest: 'a'.repeat(64) }, prompt: { promptDigest: 'b'.repeat(64) }, agentId: spawned.agentId, runtimeReceipt: { visibility: spawned.visibility, hostSpawnReceipt: forged } }), error => error.code === 'CODEX_COLLABORATION_SPAWN_RECEIPT_DIGEST_MISMATCH');
});

test('stdio Host exchange accepts only the exact pending request envelope', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const transport = createStdioHostExchange({ input, output });
  const request = { protocolVersion: '1.0', kind: 'codex-visible-host-request', sessionId: 'session', requestId: 'request', requestDigest: 'a'.repeat(64), operation: 'inspect', tool: 'collaboration.list_agents', arguments: {}, binding: null, createdAt: '2026-09-15T00:00:00.000Z' };
  const pending = transport.exchange(request);
  const [bytes] = await once(output, 'data');
  assert.deepEqual(JSON.parse(bytes.toString()), request);
  input.write(`${JSON.stringify({ protocolVersion: '1.0', kind: 'codex-visible-host-response', sessionId: 'session', requestId: 'request', requestDigest: 'wrong', operation: 'inspect', tool: 'collaboration.list_agents', result: { agents: [] } })}\n`);
  await assert.rejects(pending, error => error.code === 'CODEX_HOST_RESPONSE_BINDING_MISMATCH');
  transport.close();
});

test('Hook-visible lifecycle intents are short-lived, digest-bound, and safe as one base64url argument', () => {
  const intent = createVisibleLifecycleIntent({
    harness: { controlRoot: 'F:\\agent-harness', dataRoot: 'F:\\agent-harness\\data', entrypoint: 'F:\\agent-harness\\runtime\\bin\\agent-harness.mjs', release: { version: '1.0.0', artifactDigest: 'a'.repeat(64), generationId: 'g-1', pointerDigest: 'b'.repeat(64) } },
    project: { projectId: 'engine', profileId: 'engine-delivery', extensionId: 'engine-profile' },
    command: { action: 'quality', target: 'V3.8.4', arguments: ['full'] },
    executionWorkspaceRoot: 'F:\\CardWorld',
    codexSessionId: 'thr_parent_fixture',
    coordinatorEntrypoint: 'F:\\agent-harness\\runtime\\integrations\\codex\\agent-harness-codex\\scripts\\visible-lifecycle-coordinator.mjs',
    now: () => '2026-09-15T00:00:00.000Z',
  });
  const encoded = encodeVisibleLifecycleIntent(intent);
  assert.match(encoded, /^[A-Za-z0-9_-]+$/);
  assert.deepEqual(decodeVisibleLifecycleIntent(encoded, { now: () => '2026-09-15T00:01:00.000Z' }), intent);
  const forged = structuredClone(intent);
  forged.command.target = 'V9.9.9';
  assert.throws(() => validateVisibleLifecycleIntent(forged, { now: () => '2026-09-15T00:01:00.000Z' }), error => error.code === 'VISIBLE_LIFECYCLE_INTENT_DIGEST_MISMATCH');
  assert.throws(() => validateVisibleLifecycleIntent(intent, { now: () => '2026-09-15T00:06:00.000Z' }), error => error.code === 'VISIBLE_LIFECYCLE_INTENT_EXPIRED');
  const releaseInput = { harness: intent.harness, project: intent.project, command: { action: 'release', target: 'V3.8.4', arguments: [] },
    executionWorkspaceRoot: intent.executionWorkspaceRoot, coordinatorEntrypoint: intent.harness.coordinatorEntrypoint,
    now: () => '2026-09-15T00:00:00.000Z' };
  assert.throws(() => createVisibleLifecycleIntent(releaseInput), error => error.code === 'VISIBLE_RELEASE_CANDIDATE_REQUIRED');
  const releaseIntent = createVisibleLifecycleIntent({ ...releaseInput, releaseCandidate: { candidateDigest: 'c'.repeat(64), revision: 1 } });
  assert.deepEqual(decodeVisibleLifecycleIntent(encodeVisibleLifecycleIntent(releaseIntent), { now: () => '2026-09-15T00:01:00.000Z' }).releaseCandidate,
    { candidateDigest: 'c'.repeat(64), revision: 1 });
});
