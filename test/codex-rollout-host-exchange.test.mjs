import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { digestJson, sha256 } from '../src/common/canonical.mjs';
import { harnessTemporaryRoot } from '../src/common/write-boundary.mjs';
import { createCodexRolloutHostExchange, locateCodexRollout } from '../integrations/codex/agent-harness-codex/lib/codex-rollout-host-exchange.mjs';
import { createRolloutSpawnClaims } from '../integrations/codex/agent-harness-codex/lib/codex-rollout-spawn-claim.mjs';
import { monitorVisibleCoordination } from '../integrations/codex/agent-harness-codex/lib/visible-coordination-monitor.mjs';

const sessionId = 'fixture-session';
const makeRequest = () => {
  const body = { protocolVersion: '1.0', kind: 'codex-visible-host-request', tool: 'collaboration.list_agents', arguments: {}, sessionId, requestId: `rollout_${crypto.randomUUID()}`, operation: 'inspect', binding: null, createdAt: new Date().toISOString() };
  return { ...body, requestDigest: digestJson(body) };
};
const line = (payload, time = Date.now()) => `${JSON.stringify({ timestamp: new Date(time).toISOString(), ordinal: 1, type: 'response_item', payload })}\n`;

const claimFixture = ({ controlRoot, dataRoot, now }) => {
  const intent = { commandId: 'fixture-command', intentDigest: 'c'.repeat(64), codexSessionId: sessionId,
    harness: { controlRoot, dataRoot } };
  const options = { controlRoot, dataRoot, sessionId, cwd: controlRoot, now };
  const claims = createRolloutSpawnClaims({ ...options, command: { commandId: intent.commandId, intentDigest: intent.intentDigest } });
  return { intent, claims, options };
};

const makeSpawn = () => {
  const binding = { projectId: 'fixture', runId: 'run-1', dispatchId: 'dispatch-1',
    packetDigest: 'a'.repeat(64), promptDigest: 'b'.repeat(64) };
  const taskName = `ah_${digestJson({ sessionId, ...binding }).slice(0, 20)}`;
  const { requestDigest: _digest, ...body } = makeRequest();
  const request = { ...body, requestId: `host_request_${crypto.randomUUID()}`,
    tool: 'collaboration.spawn_agent', operation: 'spawn', binding,
    arguments: { task_name: taskName, fork_turns: 'none', message: 'exact prompt' } };
  return { ...request, requestDigest: digestJson(request) };
};

const fixture = async t => {
  const controlRoot = resolve(process.cwd());
  const parent = resolve(harnessTemporaryRoot(), 'codex-rollout-host-tests');
  await mkdir(parent, { recursive: true });
  const dataRoot = await mkdtemp(resolve(parent, 'case-'));
  t.after(() => rm(dataRoot, { recursive: true, force: true }));
  const codexHome = resolve(dataRoot, '.codex');
  const sessions = resolve(codexHome, 'sessions', '2026', '09', '24');
  await mkdir(sessions, { recursive: true });
  const rollout = resolve(sessions, `rollout-${sessionId}.jsonl`);
  await writeFile(rollout, line({ type: 'function_call_output', call_id: 'old-call', output: '{"agents":[]}' }));
  const database = new DatabaseSync(resolve(codexHome, 'state_5.sqlite'));
  database.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL, cwd TEXT NOT NULL, cli_version TEXT NOT NULL)');
  database.prepare('INSERT INTO threads (id, rollout_path, cwd, cli_version) VALUES (?, ?, ?, ?)').run(sessionId, rollout, controlRoot, 'fixture-codex');
  database.close();
  return { controlRoot, dataRoot, codexHome, rollout };
};

test('rollout Host exchange binds one native function output to a fresh request and records its receipt', async t => {
  const { controlRoot, dataRoot, codexHome, rollout } = await fixture(t);
  const output = new PassThrough();
  const exchange = createCodexRolloutHostExchange({ controlRoot, dataRoot, codexHome, codexSessionId: sessionId, expectedCwd: controlRoot, output, responseTimeoutMs: 1000, pollMs: 5 });
  const request = makeRequest();
  const pending = exchange.exchange(request);
  const [chunk] = await once(output, 'data');
  assert.deepEqual(JSON.parse(chunk.toString()), request);
  await appendFile(rollout, line({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '{"agents":[{"agent_name":"forged"}]}' }] }));
  await appendFile(rollout, line({ type: 'function_call', namespace: 'collaboration', name: 'list_agents', call_id: 'call-wrong', arguments: '{"target":"other"}', internal_chat_message_metadata_passthrough: { turn_id: 'turn-1' } }));
  await appendFile(rollout, line({ type: 'function_call_output', id: 'fco-wrong', call_id: 'call-wrong', output: '{"agents":[]}', internal_chat_message_metadata_passthrough: { turn_id: 'turn-1' } }));
  await appendFile(rollout, line({ type: 'function_call', namespace: 'collaboration', name: 'list_agents', call_id: 'call-correct', arguments: '{}', internal_chat_message_metadata_passthrough: { turn_id: 'turn-1' } }));
  await appendFile(rollout, line({ type: 'function_call_output', id: 'fco-correct', call_id: 'call-correct', output: '{"agents":[{"agent_name":"/root","agent_status":"running"}]}', internal_chat_message_metadata_passthrough: { turn_id: 'turn-1', executed_tool_calls: [{ name: 'collaboration__list_agents', arguments: {} }] } }));
  assert.deepEqual(await pending, { agents: [{ agent_name: '/root', agent_status: 'running' }] });
  const files = await readdir(resolve(dataRoot, 'host-bridge', 'rollout-receipts'));
  assert.equal(files.length, 1);
  const receipt = JSON.parse(await readFile(resolve(dataRoot, 'host-bridge', 'rollout-receipts', files[0]), 'utf8'));
  assert.equal(receipt.callId, 'call-correct');
  assert.equal(receipt.requestDigest, request.requestDigest);
  exchange.close();
});

test('rollout Host exchange opens a fresh observation after an unanswered inspection', async t => {
  const { controlRoot, dataRoot, codexHome, rollout } = await fixture(t);
  const output = new PassThrough();
  const exchange = createCodexRolloutHostExchange({ controlRoot, dataRoot, codexHome, codexSessionId: sessionId, expectedCwd: controlRoot, output, responseTimeoutMs: 200, pollMs: 5 });
  const first = exchange.exchange(makeRequest());
  const [firstChunk] = await once(output, 'data');
  await assert.rejects(first, error => error.code === 'CODEX_ROLLOUT_RESPONSE_TIMEOUT' && error.details.matchingNativeCalls === 0);
  const call = id => line({ type: 'function_call', namespace: 'collaboration', name: 'list_agents', call_id: id, arguments: '{}', internal_chat_message_metadata_passthrough: { turn_id: 'turn-1' } });
  const result = (id, agents) => line({ type: 'function_call_output', id: `output-${id}`, call_id: id, output: JSON.stringify({ agents }), internal_chat_message_metadata_passthrough: { turn_id: 'turn-1' } });
  await appendFile(rollout, call('expired') + result('expired', []));
  const request = makeRequest();
  const retry = exchange.exchange(request);
  const [retryChunk] = await once(output, 'data');
  assert.notEqual(JSON.parse(firstChunk.toString()).requestId, request.requestId);
  assert.deepEqual(JSON.parse(retryChunk.toString()), request);
  const agents = [{ agent_name: '/root', agent_status: 'running' }];
  await appendFile(rollout, call('fresh') + result('fresh', agents));
  assert.deepEqual(await retry, { agents });

  const uncertain = exchange.exchange(makeRequest());
  await once(output, 'data');
  await appendFile(rollout, call('pending'));
  await assert.rejects(uncertain, error => error.code === 'CODEX_ROLLOUT_RESPONSE_TIMEOUT' && error.details.matchingNativeCalls === 1);
  await assert.rejects(exchange.exchange(makeRequest()), { code: 'CODEX_ROLLOUT_EXCHANGE_CLOSED' });
});

test('a claimed spawn timeout keeps only its containment exchange available', async t => {
  const { controlRoot, dataRoot, codexHome, rollout } = await fixture(t);
  const output = new PassThrough();
  output.resume();
  const request = makeSpawn();
  const claim = { claimedAt: 1 };
  const spawnClaims = { open: async () => {}, extend: async () => claim, close: async () => claim };
  const exchange = createCodexRolloutHostExchange({ controlRoot, dataRoot, codexHome, codexSessionId: sessionId,
    expectedCwd: controlRoot, output, responseTimeoutMs: 250, requestReminderMs: 25, pollMs: 5, spawnClaims });
  await assert.rejects(exchange.exchange(request), { code: 'CODEX_ROLLOUT_RESPONSE_TIMEOUT' });
  await assert.rejects(exchange.exchange(makeSpawn()), { code: 'CODEX_ROLLOUT_EXCHANGE_CLOSED' });
  await assert.rejects(exchange.exchange(makeRequest()), { code: 'CODEX_ROLLOUT_EXCHANGE_CLOSED' });
  const { requestDigest: _digest, ...body } = makeRequest();
  body.binding = { effectId: `codex_host_effect_${request.requestDigest.slice(0, 24)}`, reason: 'CODEX_ROLLOUT_RESPONSE_TIMEOUT' };
  const sent = once(output, 'data');
  const response = exchange.exchange({ ...body, requestDigest: digestJson(body) });
  await Promise.race([sent, response]);
  const metadata = { turn_id: 'turn-1' };
  await appendFile(rollout, line({ type: 'function_call', namespace: 'collaboration', name: 'list_agents',
    call_id: 'containment', arguments: '{}', internal_chat_message_metadata_passthrough: metadata })
    + line({ type: 'function_call_output', call_id: 'containment', id: 'containment-result',
      output: '{"agents":[]}', internal_chat_message_metadata_passthrough: metadata }));
  assert.deepEqual(await response, { agents: [] });
  exchange.close();
});

test('rollout Host exchange rejects an ambiguous native call and an unbound session', async t => {
  const { controlRoot, dataRoot, codexHome, rollout } = await fixture(t);
  const output = new PassThrough();
  const exchange = createCodexRolloutHostExchange({ controlRoot, dataRoot, codexHome, codexSessionId: sessionId, expectedCwd: controlRoot, output, responseTimeoutMs: 1000, pollMs: 5 });
  const pending = exchange.exchange(makeRequest());
  await once(output, 'data');
  await appendFile(rollout, line({ type: 'function_call', namespace: 'collaboration', name: 'list_agents', call_id: 'call-one', arguments: '{}', internal_chat_message_metadata_passthrough: { turn_id: 'turn-1' } }));
  await appendFile(rollout, line({ type: 'function_call', namespace: 'collaboration', name: 'list_agents', call_id: 'call-two', arguments: '{}', internal_chat_message_metadata_passthrough: { turn_id: 'turn-1' } }));
  await assert.rejects(() => pending, { code: 'CODEX_ROLLOUT_CALL_AMBIGUOUS' });
  exchange.close();
  await assert.rejects(() => locateCodexRollout({ codexHome, codexSessionId: 'other-session', expectedCwd: controlRoot }), { code: 'CODEX_ROLLOUT_SESSION_NOT_BOUND' });
});

test('native interrupt absence text is evidence only for the exact call target', async t => {
  const { controlRoot, dataRoot, codexHome, rollout } = await fixture(t);
  const output = new PassThrough();
  const exchange = createCodexRolloutHostExchange({ controlRoot, dataRoot, codexHome, codexSessionId: sessionId,
    expectedCwd: controlRoot, output, responseTimeoutMs: 1000, pollMs: 5 });
  const target = '/root/ah_missing';
  const sendInterrupt = async (id, reportedTarget) => {
    const { requestDigest: _digest, ...body } = makeRequest();
    Object.assign(body, { tool: 'collaboration.interrupt_agent', operation: 'interrupt', arguments: { target } });
    const request = { ...body, requestDigest: digestJson(body) };
    const sent = once(output, 'data');
    const pending = exchange.exchange(request);
    await Promise.race([sent, pending]);
    const metadata = { turn_id: 'turn-1' };
    await appendFile(rollout, line({ type: 'function_call', namespace: 'collaboration', name: 'interrupt_agent',
      call_id: id, arguments: JSON.stringify({ target }), internal_chat_message_metadata_passthrough: metadata })
      + line({ type: 'function_call_output', call_id: id, id: `output-${id}`,
        output: `live agent path \`${reportedTarget}\` not found`, internal_chat_message_metadata_passthrough: metadata }));
    return pending;
  };
  assert.deepEqual(await sendInterrupt('absent', target), { previous_status: 'not_found' });
  const receipts = resolve(dataRoot, 'host-bridge', 'rollout-receipts');
  const [receiptFile] = await readdir(receipts);
  const receipt = JSON.parse(await readFile(resolve(receipts, receiptFile), 'utf8'));
  assert.equal(receipt.nativeErrorOutputDigest, sha256(`live agent path \`${target}\` not found`));
  await assert.rejects(sendInterrupt('other', '/root/other'), { code: 'CODEX_ROLLOUT_RESULT_JSON_INVALID' });
  assert.deepEqual(await readdir(receipts), [receiptFile]);
  exchange.close();
});

test('rollout Host exchange restores one observation window after a full polling gap', { timeout: 3000 }, async t => {
  const { controlRoot, dataRoot, rollout } = await fixture(t);
  const output = new PassThrough();
  const frames = [];
  output.on('data', chunk => frames.push(JSON.parse(chunk.toString())));
  let elapsedMs = 0;
  const binding = { projectId: 'fixture', runId: 'run-1', dispatchId: 'dispatch-1', packetDigest: 'a'.repeat(64), promptDigest: 'b'.repeat(64) };
  const taskName = `ah_${digestJson({ sessionId, ...binding }).slice(0, 20)}`;
  const args = { task_name: taskName, fork_turns: 'none', message: 'ready' };
  const { requestDigest: _digest, ...inspectBody } = makeRequest();
  const requestBody = { ...inspectBody, operation: 'spawn', tool: 'collaboration.spawn_agent', arguments: args, binding };
  const request = { ...requestBody, requestDigest: digestJson(requestBody) };
  const result = { task_name: `/root/${taskName}` };
  const metadata = { turn_id: 'turn-1' };
  let polls = 0;
  const exchange = createCodexRolloutHostExchange({ controlRoot, dataRoot, codexSessionId: sessionId,
    output, responseTimeoutMs: 100, pollMs: 1, requestReminderMs: 10, now: () => elapsedMs,
    locate: async () => {
      polls += 1;
      if (polls === 2) elapsedMs = 150;
      if (polls === 3) {
        elapsedMs = 155;
        await appendFile(rollout, line({ type: 'function_call', namespace: 'collaboration', name: 'spawn_agent', call_id: 'spawn-once', arguments: JSON.stringify(args), internal_chat_message_metadata_passthrough: metadata }));
      }
      if (polls === 4) elapsedMs = 161;
      if (polls === 5) {
        elapsedMs = 162;
        await appendFile(rollout, line({ type: 'function_call_output', id: 'spawn-output', call_id: 'spawn-once', output: JSON.stringify(result), internal_chat_message_metadata_passthrough: metadata }));
      }
      return { path: rollout, cliVersion: 'fixture-codex' };
    } });
  assert.deepEqual(await exchange.exchange(request), result);
  assert.deepEqual(frames, [request, request]);
  const files = await readdir(resolve(dataRoot, 'host-bridge', 'rollout-receipts'));
  assert.equal(files.length, 1);
  const receipt = JSON.parse(await readFile(resolve(dataRoot, 'host-bridge', 'rollout-receipts', files[0]), 'utf8'));
  assert.equal(receipt.requestDigest, request.requestDigest);
});

test('local spawn claims are single-use and bound to the live command, checkout and deadline', async t => {
  const { controlRoot, dataRoot } = await fixture(t);
  let time = 1000;
  const { intent, claims, options } = claimFixture({ controlRoot, dataRoot, now: () => time });
  const request = makeSpawn();
  const neverClaimed = makeSpawn();
  await monitorVisibleCoordination(intent, async () => {
    await claims.open(request, 1100);
    await assert.rejects(claims.claim({ ...request, requestDigest: 'f'.repeat(64) }),
      { code: 'CODEX_ROLLOUT_SPAWN_CLAIM_MISMATCH' });
    await assert.rejects(createRolloutSpawnClaims({ ...options, cwd: dataRoot }).claim(request),
      { code: 'CODEX_ROLLOUT_SPAWN_CLAIM_WORKSPACE_MISMATCH' });
    await assert.rejects(createRolloutSpawnClaims({ ...options, isAlive: () => false }).claim(request),
      { code: 'CODEX_ROLLOUT_SPAWN_CLAIM_INACTIVE' });
    const outcomes = await Promise.allSettled([claims.claim(request), claims.claim(request)]);
    assert.equal(outcomes.filter(item => item.status === 'fulfilled').length, 1);
    assert.equal(outcomes.find(item => item.status === 'rejected').reason.code, 'CODEX_ROLLOUT_SPAWN_ALREADY_CLAIMED');
    await claims.close(request);
    await assert.rejects(claims.claim(request), { code: 'CODEX_ROLLOUT_SPAWN_CLAIM_INACTIVE' });
    await claims.open(neverClaimed, 1100);
    time = 1100;
    await assert.rejects(claims.claim(neverClaimed), { code: 'CODEX_ROLLOUT_SPAWN_CLAIM_INACTIVE' });
  });
  time = 1001;
  await assert.rejects(claims.claim(neverClaimed), { code: 'CODEX_ROLLOUT_SPAWN_CLAIM_INACTIVE' });
});

test('guarded source-link spawn reconciles a delayed result on the original request', { timeout: 3000 }, async t => {
  const { controlRoot, dataRoot, rollout } = await fixture(t);
  const output = new PassThrough();
  const requests = [];
  output.on('data', bytes => requests.push(JSON.parse(bytes.toString())));
  const start = Date.now();
  let time = start;
  const { intent, claims } = claimFixture({ controlRoot, dataRoot, now: () => time });
  const request = makeSpawn();
  const metadata = { turn_id: 'turn-1' };
  const result = { task_name: `/root/${request.arguments.task_name}` };
  let polls = 0;
  const exchange = createCodexRolloutHostExchange({ controlRoot, dataRoot, codexSessionId: sessionId, output,
    responseTimeoutMs: 100, requestReminderMs: 30, pollMs: 1, now: () => time, spawnClaims: claims,
    locate: async () => {
      polls += 1;
      if (polls === 2) {
        time = start + 90;
        await claims.claim(request);
        await appendFile(rollout, line({ type: 'function_call', namespace: 'collaboration', name: 'spawn_agent',
          call_id: 'claimed-call', arguments: JSON.stringify(request.arguments), internal_chat_message_metadata_passthrough: metadata }, time + 1));
      }
      if (polls === 3) time = start + 101;
      if (polls === 4) {
        time = start + 140;
        await appendFile(rollout, line({ type: 'function_call_output', id: 'claimed-output', call_id: 'claimed-call',
          output: JSON.stringify(result), internal_chat_message_metadata_passthrough: metadata }, time));
      }
      return { path: rollout, cliVersion: 'fixture-codex' };
    } });
  assert.deepEqual(await monitorVisibleCoordination(intent, () => exchange.exchange(request)), result);
  assert.equal(requests[0].kind, 'codex-visible-host-spawn-claim');
  assert.equal(requests[0].requestDigest, request.requestDigest);
  assert.deepEqual(requests.slice(1), [request]);
  await assert.rejects(claims.claim(request), { code: 'CODEX_ROLLOUT_SPAWN_CLAIM_INACTIVE' });
});

test('guarded source-link spawn rejects an unclaimed native call before sealing a receipt', async t => {
  const { controlRoot, dataRoot, codexHome, rollout } = await fixture(t);
  const output = new PassThrough();
  const { intent, claims } = claimFixture({ controlRoot, dataRoot });
  const request = makeSpawn();
  const exchange = createCodexRolloutHostExchange({ controlRoot, dataRoot, codexHome, codexSessionId: sessionId,
    expectedCwd: controlRoot, output, responseTimeoutMs: 1000, pollMs: 5, spawnClaims: claims });
  await monitorVisibleCoordination(intent, async () => {
    const pending = exchange.exchange(request);
    await once(output, 'data');
    const metadata = { turn_id: 'turn-1' };
    await appendFile(rollout, line({ type: 'function_call', namespace: 'collaboration', name: 'spawn_agent',
      call_id: 'unclaimed-call', arguments: JSON.stringify(request.arguments), internal_chat_message_metadata_passthrough: metadata })
      + line({ type: 'function_call_output', id: 'unclaimed-output', call_id: 'unclaimed-call',
        output: JSON.stringify({ task_name: `/root/${request.arguments.task_name}` }), internal_chat_message_metadata_passthrough: metadata }));
    await assert.rejects(pending, { code: 'CODEX_ROLLOUT_SPAWN_WITHOUT_LIVE_CLAIM' });
  });
  await assert.rejects(readdir(resolve(dataRoot, 'host-bridge', 'rollout-receipts')), { code: 'ENOENT' });
});

test('rollout Host exchange records the limited attestation of a redacted native spawn', async t => {
  const { controlRoot, dataRoot, codexHome, rollout } = await fixture(t);
  const binding = { projectId: 'fixture', runId: 'run-1', dispatchId: 'dispatch-1', packetDigest: 'a'.repeat(64), promptDigest: 'b'.repeat(64) };
  const argumentsForSpawn = { task_name: `ah_${digestJson({ sessionId, ...binding }).slice(0, 20)}`, fork_turns: 'none', message: 'exact generated Prompt text' };
  const body = { protocolVersion: '1.0', kind: 'codex-visible-host-request', tool: 'collaboration.spawn_agent', arguments: argumentsForSpawn, sessionId, requestId: `rollout_${crypto.randomUUID()}`, operation: 'spawn', binding, createdAt: new Date().toISOString() };
  const request = { ...body, requestDigest: digestJson(body) };
  const output = new PassThrough();
  const exchange = createCodexRolloutHostExchange({ controlRoot, dataRoot, codexHome, codexSessionId: sessionId, expectedCwd: controlRoot, output, responseTimeoutMs: 1000, pollMs: 5 });
  const pending = exchange.exchange(request);
  await once(output, 'data');
  await appendFile(rollout, line({ type: 'function_call', namespace: 'collaboration', name: 'spawn_agent', call_id: 'spawn-call', arguments: JSON.stringify({ ...argumentsForSpawn, message: `gAAAA${'a'.repeat(80)}` }), internal_chat_message_metadata_passthrough: { turn_id: 'turn-spawn' } }));
  await appendFile(rollout, line({ type: 'function_call_output', id: 'spawn-output', call_id: 'spawn-call', output: JSON.stringify({ task_name: `/root/${argumentsForSpawn.task_name}` }), internal_chat_message_metadata_passthrough: { turn_id: 'turn-spawn', executed_tool_calls: [{ name: 'collaboration__spawn_agent', arguments: { _codex_executed_tool_call_truncated: { original_bytes: 9000, max_bytes: 8192 } } }] } }));
  assert.deepEqual(await pending, { task_name: `/root/${argumentsForSpawn.task_name}` });
  const files = await readdir(resolve(dataRoot, 'host-bridge', 'rollout-receipts'));
  const receipt = JSON.parse(await readFile(resolve(dataRoot, 'host-bridge', 'rollout-receipts', files[0]), 'utf8'));
  assert.equal(receipt.argumentAttestation, 'host-redacted-message');
  assert.equal(receipt.executedToolMetadata, 'present');
  assert.equal(receipt.callId, 'spawn-call');
  exchange.close();
});

test('rollout Host exchange binds a redacted spawn when Codex omits executed tool metadata', async t => {
  const { controlRoot, dataRoot, codexHome, rollout } = await fixture(t);
  const binding = { projectId: 'fixture', runId: 'run-1', dispatchId: 'dispatch-1', packetDigest: 'a'.repeat(64), promptDigest: 'b'.repeat(64) };
  const taskName = `ah_${digestJson({ sessionId, ...binding }).slice(0, 20)}`;
  const argumentsForSpawn = { task_name: taskName, fork_turns: 'none', message: 'exact generated Prompt text' };
  const body = { protocolVersion: '1.0', kind: 'codex-visible-host-request', tool: 'collaboration.spawn_agent', arguments: argumentsForSpawn, sessionId, requestId: `rollout_${crypto.randomUUID()}`, operation: 'spawn', binding, createdAt: new Date().toISOString() };
  const request = { ...body, requestDigest: digestJson(body) };
  const output = new PassThrough();
  const exchange = createCodexRolloutHostExchange({ controlRoot, dataRoot, codexHome, codexSessionId: sessionId, expectedCwd: controlRoot, output, responseTimeoutMs: 1000, pollMs: 5 });
  const pending = exchange.exchange(request);
  await once(output, 'data');
  await appendFile(rollout, line({ type: 'function_call', namespace: 'collaboration', name: 'spawn_agent', call_id: 'spawn-call', arguments: JSON.stringify({ ...argumentsForSpawn, message: `gAAAA${'a'.repeat(80)}` }), internal_chat_message_metadata_passthrough: { turn_id: 'turn-spawn' } }));
  await appendFile(rollout, line({ type: 'function_call_output', id: 'spawn-output', call_id: 'spawn-call', output: JSON.stringify({ task_name: `/root/${taskName}` }), internal_chat_message_metadata_passthrough: { turn_id: 'turn-spawn', create_time: 1790242151 } }));
  assert.deepEqual(await pending, { task_name: `/root/${taskName}` });
  const files = await readdir(resolve(dataRoot, 'host-bridge', 'rollout-receipts'));
  const receipt = JSON.parse(await readFile(resolve(dataRoot, 'host-bridge', 'rollout-receipts', files[0]), 'utf8'));
  assert.equal(receipt.argumentAttestation, 'host-redacted-message');
  assert.equal(receipt.executedToolMetadata, 'absent');
  assert.equal(receipt.callId, 'spawn-call');
  exchange.close();
});

test('rollout Host exchange rejects a redacted spawn result for another task', async t => {
  const { controlRoot, dataRoot, codexHome, rollout } = await fixture(t);
  const binding = { projectId: 'fixture', runId: 'run-1', dispatchId: 'dispatch-1', packetDigest: 'a'.repeat(64), promptDigest: 'b'.repeat(64) };
  const argumentsForSpawn = { task_name: `ah_${digestJson({ sessionId, ...binding }).slice(0, 20)}`, fork_turns: 'none', message: 'exact generated Prompt text' };
  const body = { protocolVersion: '1.0', kind: 'codex-visible-host-request', tool: 'collaboration.spawn_agent', arguments: argumentsForSpawn, sessionId, requestId: `rollout_${crypto.randomUUID()}`, operation: 'spawn', binding, createdAt: new Date().toISOString() };
  const output = new PassThrough();
  const exchange = createCodexRolloutHostExchange({ controlRoot, dataRoot, codexHome, codexSessionId: sessionId, expectedCwd: controlRoot, output, responseTimeoutMs: 1000, pollMs: 5 });
  const pending = exchange.exchange({ ...body, requestDigest: digestJson(body) });
  await once(output, 'data');
  await appendFile(rollout, line({ type: 'function_call', namespace: 'collaboration', name: 'spawn_agent', call_id: 'spawn-call', arguments: JSON.stringify({ ...argumentsForSpawn, message: `gAAAA${'a'.repeat(80)}` }), internal_chat_message_metadata_passthrough: { turn_id: 'turn-spawn' } }));
  await appendFile(rollout, line({ type: 'function_call_output', id: 'spawn-output', call_id: 'spawn-call', output: JSON.stringify({ task_name: '/root/unrelated' }), internal_chat_message_metadata_passthrough: { turn_id: 'turn-spawn' } }));
  await assert.rejects(() => pending, { code: 'CODEX_ROLLOUT_SPAWN_RESULT_MISMATCH' });
  exchange.close();
});
