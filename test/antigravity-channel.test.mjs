import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { digestJson, sha256 } from '../src/common/canonical.mjs';
import { createHarness } from '../src/application/harness.mjs';
import { createTestHarness } from './lifecycle-command-support.mjs';
import { feature } from './test-support.mjs';
import { createDeliveryProjectDescriptor } from '../src/flows/delivery-lifecycle/descriptor.mjs';
import deliveryLifecycleExtension from '../src/flows/delivery-lifecycle/index.mjs';
import visibleRuntimeExtension from '../src/platform/extensions/visible-conversation-runtime.mjs';
import { createVisibleHostAdapter } from '../src/platform/plugins/runtime/visible-host-adapter.mjs';
import { assertVisibleHostReceiptOwner } from '../src/platform/plugins/runtime/visible-host-bindings.mjs';
import { writeDevelopmentSourceManifest } from '../src/application/development-source.mjs';
import { VisibleHostEffectJournal, listAllVisibleHostEffects } from '../src/application/visible-host-effect-journal.mjs';
import { CodexHostEffectJournal } from '../src/application/codex-host-effect-journal.mjs';
import { createAntigravityTranscriptHostExchange, extractTranscriptTimeline, parseAntigravitySystemMessage, readAntigravityTranscriptObservation, recordAntigravitySession, resolveAntigravityToolOutput } from '../integrations/antigravity/lib/antigravity-transcript-host-exchange.mjs';
import { createAntigravityUserCommandHost } from '../integrations/antigravity/lib/antigravity-user-command.mjs';
import { createAntigravitySubagentHostAdapter } from '../integrations/antigravity/lib/antigravity-subagent-host-adapter.mjs';
import { handleAntigravityLocalSourceHook } from '../integrations/antigravity/hooks/local-source-hook.mjs';
import { configureBindings as configureAntigravityBindings } from '../integrations/antigravity/scripts/configure-bindings.mjs';
import { installAntigravityLocalPlugin } from '../integrations/antigravity/scripts/install-local-plugin.mjs';
import { configureBindings as configureCodexBindings } from '../integrations/codex/agent-harness-codex/scripts/configure-bindings.mjs';
import { syncDevelopmentSource } from '../src/interfaces/cli/local-development-sync.mjs';
import { createDevelopmentPatchPlan } from '../src/application/development-patch.mjs';
import { createLocalDevelopmentInvocation } from '../src/application/local-development-invocation.mjs';
import { applyProjectInitializationPlan, createProjectInitializationPlan } from '../src/application/project-initialization.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tmpBase = resolve(repoRoot, '.tmp');

const makeTempRoot = async prefix => {
  await mkdir(tmpBase, { recursive: true });
  return mkdtemp(resolve(tmpBase, `${prefix}-`));
};

const makeGitRepo = async root => {
  await mkdir(root, { recursive: true });
  execFileSync('git', ['init'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: root, stdio: 'ignore' });
  await writeFile(resolve(root, 'README.md'), 'hello\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: root, stdio: 'ignore' });
};

const makeMockAdapter = (provider, onCall) => createVisibleHostAdapter({
  provider,
  adapterVersion: '1.0.0',
  reconcileVisibleHostEffects: async () => ({
    ready: true,
    provider,
    adapterVersion: '1.0.0',
    assertionId: `reconcile_${provider}`,
    observedAt: new Date().toISOString(),
    reconciled: [],
    issues: [],
  }),
  spawnVisibleAgent: async input => {
    const agentId = `${provider}_agent_${input.dispatchId}`;
    onCall?.('spawn', input);
    return {
      agentId,
      visibility: { mode: 'user-visible', surface: `${provider}-surface`, inspectRef: agentId },
      hostSpawnReceipt: { provider, dispatchId: input.dispatchId, agentId },
      status: 'running',
      assertionId: `spawn_${agentId}`,
      observedAt: new Date().toISOString(),
    };
  },
  inspectVisibleAgent: async expected => ({
    verified: true,
    status: 'completed',
    agentId: expected.agentId,
    dispatchId: expected.dispatchId,
    packetDigest: expected.packetDigest,
    promptDigest: expected.promptDigest,
    visibility: { mode: 'user-visible', surface: expected.surface, inspectRef: expected.inspectRef },
    assertionId: `inspect_${expected.agentId}`,
    observedAt: new Date().toISOString(),
  }),
  waitVisibleAgent: async ({ agentId }) => ({ verified: true, status: 'completed', timedOut: false, agentId }),
  readVisibleResult: async ({ agentId, dispatch }) => ({
    result: {
      status: 'completed',
      summary: `Done by ${provider}`,
      checkpoints: [{ id: 'done', status: 'completed', summary: 'ok', evidence: [`${provider}:${agentId}`] }],
      made: [],
      notMade: [],
      changedFiles: [],
      observations: [],
      findings: [],
      followUpFeatures: [],
    },
    receipt: { provider, operation: 'result', agentId, dispatchId: dispatch.dispatchId },
    runtimeEvidence: { checkpoints: [] },
  }),
  confirmVisibleLease: async () => ({ verified: true }),
  containVisibleAgent: async () => ({ contained: true }),
});

test('Option B: visible-conversation-runtime binds codex-host and antigravity-host while blocking active-lease takeover', async () => {
  const project = createDeliveryProjectDescriptor({
    id: 'demo-proj',
    workspaceRoot: repoRoot,
    runtimePluginId: 'visible-conversation-runtime',
  });
  assert.equal(project.policy.defaultRuntimePlugin, 'visible-conversation-runtime');
  assert.equal(project.policy.agentExecutionMode, 'conversation-visible');
  assert.deepEqual(project.extensions.map(item => item.id), ['delivery-lifecycle-profile', 'visible-runtime']);

  const codexAdapter = makeMockAdapter('codex-host');
  const agyAdapter = makeMockAdapter('antigravity-host');

  assert.doesNotThrow(() => assertVisibleHostReceiptOwner(codexAdapter, {
    hostAttestation: { provider: 'codex-host', adapterVersion: '1.0.0' },
  }));
  assert.throws(
    () => assertVisibleHostReceiptOwner(agyAdapter, { hostAttestation: { provider: 'codex-host', adapterVersion: '1.0.0' } }),
    error => error.code === 'VISIBLE_HOST_RECEIPT_OWNER_MISMATCH',
  );

  const dataRoot = await makeTempRoot('optb-harness');
  try {
    const releaseIdentity = { version: '1.0.0', artifactDigest: 'a'.repeat(64), verified: true, development: true };
    const extensions = [deliveryLifecycleExtension, visibleRuntimeExtension];
    const h1 = await createHarness({
      controlRoot: repoRoot,
      dataRoot,
      releaseIdentity,
      extensions,
      strictProjectIdentity: false,
      agentAdapters: { 'visible-conversation-runtime': codexAdapter },
    });
    assert.equal(h1.getRuntimeManifest('visible-conversation-runtime').id, 'visible-conversation-runtime');

    // Second harness instance in Antigravity resolves the exact same runtimePluginId to antigravity-host.
    const h2 = await createHarness({
      controlRoot: repoRoot,
      dataRoot,
      releaseIdentity,
      extensions,
      strictProjectIdentity: false,
      agentAdapters: { 'visible-conversation-runtime': agyAdapter },
    });
    assert.equal(h2.getRuntimeManifest('visible-conversation-runtime').id, 'visible-conversation-runtime');
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('Antigravity transcript host exchange and subagent adapter handle truncated transcript, spawn, list, wait, result, and cross-channel fence', async () => {
  const workRoot = await makeTempRoot('agy-exchange');
  const dataRoot = resolve(workRoot, 'data');
  const transcriptDir = resolve(workRoot, 'transcript');
  await mkdir(dataRoot, { recursive: true });
  await mkdir(transcriptDir, { recursive: true });

  const conversationId = 'conv-1234-5678';
  const transcriptPath = resolve(transcriptDir, 'transcript.jsonl');
  const transcriptFullPath = resolve(transcriptDir, 'transcript_full.jsonl');
  const promptText = '{"task":"demo","prompt":"Execute cleanly"}';

  await writeFile(transcriptPath, `${JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-12T08:00:00Z', content: '<USER_REQUEST>\nh:local demo quality V1.0.0\n</USER_REQUEST>' })}\n`, 'utf8');
  await writeFile(transcriptFullPath, `${JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-12T08:00:00Z', content: '<USER_REQUEST>\nh:local demo quality V1.0.0\n</USER_REQUEST>' })}\n`, 'utf8');

  try {
    await recordAntigravitySession({
      controlRoot: repoRoot,
      dataRoot: resolve(repoRoot, '.tmp', 'agy-session-test'),
      conversationId,
      transcriptPath,
      cwd: repoRoot,
    });
  } finally {
    await rm(resolve(repoRoot, '.tmp', 'agy-session-test'), { recursive: true, force: true });
  }

  // Use a repoRoot-contained dataRoot so assertHarnessWritePath accepts it.
  const harnessDataRoot = await makeTempRoot('agy-data');
  try {
    await recordAntigravitySession({
      controlRoot: repoRoot,
      dataRoot: harnessDataRoot,
      conversationId,
      transcriptPath,
      cwd: repoRoot,
    });

    const emitted = [];
    const exchange = createAntigravityTranscriptHostExchange({
      controlRoot: repoRoot,
      dataRoot: harnessDataRoot,
      conversationId,
      expectedCwd: repoRoot,
      output: { write: line => emitted.push(JSON.parse(line)) },
      responseTimeoutMs: 5000,
      pollMs: 25,
      requestReminderMs: 5000,
    });

    const { adapter } = createAntigravitySubagentHostAdapter({
      exchange: exchange.exchange,
      controlRoot: repoRoot,
      dataRoot: harnessDataRoot,
      sessionId: conversationId,
      waitTimeoutMs: 5000,
    });

    const binding = {
      projectId: 'demo',
      runId: 'run-1',
      dispatchId: 'dispatch-1',
      packetDigest: 'b'.repeat(64),
      promptDigest: 'c'.repeat(64),
      prompt: promptText,
    };

    const subagentConvId = 'sub-agent-9999';
    let step = 1;

    // Simulate the Antigravity host fulfilling emitted requests into transcript.jsonl / transcript_full.jsonl.
    const pumpTranscript = (async () => {
      const seen = new Set();
      while (true) {
        const req = emitted.find(item => !seen.has(item.requestId));
        if (req) {
          seen.add(req.requestId);
          if (req.tool === 'invoke_subagent') {
            const s1 = step++;
            const s2 = step++;
            const fullLine = {
              step_index: s1,
              source: 'MODEL',
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              tool_calls: [{ name: 'invoke_subagent', args: { TypeName: JSON.stringify(req.arguments.TypeName), Role: JSON.stringify(req.arguments.Role), Prompt: JSON.stringify(req.arguments.Prompt) } }],
            };
            const truncLine = { ...fullLine, tool_calls: [{ name: 'invoke_subagent', args: { TypeName: '"self"' } }], truncated_fields: ['tool_calls'] };
            const genLine = {
              step_index: s2,
              source: 'MODEL',
              type: 'GENERIC',
              status: 'DONE',
              content: `Created At: 2026-12-12T16:00:01+08:00\nCompleted At: 2026-12-12T16:00:02+08:00\nCreated the following subagent:\n${JSON.stringify({ conversationId: subagentConvId, logAbsoluteUri: 'file:///tmp/t.jsonl', workspaceUris: [] }, null, 2)}\nThe subagent will send you a message when it has completed its task.`,
            };
            await writeFile(transcriptFullPath, `${JSON.stringify(fullLine)}\n${JSON.stringify(genLine)}\n`, { flag: 'a', encoding: 'utf8' });
            await writeFile(transcriptPath, `${JSON.stringify(truncLine)}\n${JSON.stringify(genLine)}\n`, { flag: 'a', encoding: 'utf8' });
          } else if (req.tool === 'manage_subagents' && req.arguments?.Action === 'list') {
            const s1 = step++;
            const s2 = step++;
            const callLine = {
              step_index: s1,
              source: 'MODEL',
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              tool_calls: [{ name: 'manage_subagents', args: { Action: '"list"' } }],
            };
            const genLine = {
              step_index: s2,
              source: 'MODEL',
              type: 'GENERIC',
              status: 'DONE',
              content: `Created At: 2026-12-12T16:00:03+08:00\nCompleted At: 2026-12-12T16:00:04+08:00\nYou have 1 active subagent(s):\n${JSON.stringify([{ role: req.binding?.effectId ?? 'ah', type: 'self', conversationId: subagentConvId, state: 'running', lastStepTime: '2026-12-12T08:00:04Z' }])}`,
            };
            await writeFile(transcriptFullPath, `${JSON.stringify(callLine)}\n${JSON.stringify(genLine)}\n`, { flag: 'a', encoding: 'utf8' });
            await writeFile(transcriptPath, `${JSON.stringify(callLine)}\n${JSON.stringify(genLine)}\n`, { flag: 'a', encoding: 'utf8' });
          }
        }
        await new Promise(r => setTimeout(r, 20));
        if (seen.size >= 2) break;
      }
    })();

    const spawned = await adapter.spawn(binding);
    await pumpTranscript;
    const spawnRequest = emitted.find(item => item.tool === 'invoke_subagent');
    assert.ok(spawnRequest?.arguments?.Prompt?.includes(`Recipient: "${conversationId}"`));
    assert.ok(spawnRequest?.arguments?.Prompt?.includes('JSON.parse'));
    assert.equal(spawned.agentId, subagentConvId);
    assert.equal(spawned.visibility.surface, 'antigravity-subagent');
    assert.ok(spawned.receipt?.effectId);
    assert.equal(spawned.receipt.effectId, spawned.hostSpawnReceipt.effectId);

    await adapter.confirm({
      agentId: spawned.agentId,
      dispatch: binding,
      prompt: { promptDigest: binding.promptDigest },
      runtimeReceipt: { hostSpawnReceipt: spawned.receipt },
      lease: { leaseId: 'lease-1' },
    });

    // Write subagent completion SYSTEM_MESSAGE into transcript.
    const msgLine = {
      step_index: step++,
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: '2026-12-12T08:00:05Z',
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-12T08:00:05Z sender=${subagentConvId} priority=MESSAGE_PRIORITY_HIGH content=${JSON.stringify({ status: 'completed', summary: 'All good', checkpoints: [{ id: 'c1', status: 'completed', summary: 'ok', evidence: ['e1'] }], made: [], notMade: [], changedFiles: [], observations: [], findings: [], followUpFeatures: [] })}\n</SYSTEM_MESSAGE>`,
    };
    await writeFile(transcriptFullPath, `${JSON.stringify(msgLine)}\n`, { flag: 'a', encoding: 'utf8' });
    await writeFile(transcriptPath, `${JSON.stringify(msgLine)}\n`, { flag: 'a', encoding: 'utf8' });

    const waited = await adapter.wait({
      agentId: spawned.agentId,
      dispatch: binding,
      prompt: { promptDigest: binding.promptDigest },
      runtimeReceipt: { hostSpawnReceipt: spawned.receipt },
    });
    assert.equal(waited.status, 'completed');
    assert.equal(waited.receipt?.operation, 'wait');

    const res = await adapter.result({
      agentId: spawned.agentId,
      dispatch: binding,
      prompt: { promptDigest: binding.promptDigest },
      runtimeReceipt: { hostSpawnReceipt: spawned.receipt, resultContractDigest: 'd'.repeat(64) },
    });
    assert.equal(res.result.status, 'completed');
    assert.equal(res.receipt.provider, 'antigravity-host');
    assert.equal(res.runtimeEvidence.verificationReceipts[0]?.provider, 'antigravity-host');
    assert.equal(res.runtimeEvidence.verificationReceipts[0]?.checkpointId, 'c1');

    const allEffects = await listAllVisibleHostEffects({ controlRoot: repoRoot, dataRoot: harnessDataRoot });
    assert.equal(allEffects.length, 1);
    assert.equal(allEffects[0].state, 'settled');
    assert.equal(allEffects[0].provider, 'antigravity-host');

    // Now simulate an unresolved foreign Codex Host Effect and verify Antigravity reconcile blocks it!
    const codexJournal = new CodexHostEffectJournal({
      controlRoot: repoRoot,
      dataRoot: harnessDataRoot,
      contract: { id: 'codex-collaboration-native', version: '1.3.0', digest: 'e'.repeat(64) },
    });
    await codexJournal.prepare({
      request: { sessionId: 'codex-1', requestId: 'host_request_codex_1', requestDigest: 'f'.repeat(64), operation: 'spawn', tool: 'collaboration.spawn_agent' },
      taskName: 'ah_codex',
      binding: { projectId: 'demo', runId: 'run-1', dispatchId: 'd-2', packetDigest: 'b'.repeat(64), promptDigest: 'c'.repeat(64) },
    });

    // Next manage_subagents list call for reconcile
    const sList1 = step++;
    const sList2 = step++;
    const listCall = { step_index: sList1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'manage_subagents', args: { Action: '"list"' } }] };
    const listGen = { step_index: sList2, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Created At: ...\nCompleted At: ...\nYou have 0 active subagent(s).' };
    await writeFile(transcriptFullPath, `${JSON.stringify(listCall)}\n${JSON.stringify(listGen)}\n`, { flag: 'a', encoding: 'utf8' });
    await writeFile(transcriptPath, `${JSON.stringify(listCall)}\n${JSON.stringify(listGen)}\n`, { flag: 'a', encoding: 'utf8' });

    const reconciled = await adapter.reconcile({ activeEffectIds: [] });
    assert.equal(reconciled.ready, false);
    assert.equal(reconciled.issues[0].code, 'FOREIGN_HOST_EFFECT_UNRESOLVED');
    exchange.close();
  } finally {
    await rm(workRoot, { recursive: true, force: true });
    await rm(harnessDataRoot, { recursive: true, force: true });
  }
});

test('Antigravity PreInvocation hook + multi-channel local-development sync work together cleanly', async () => {
  const projectRoot = await makeTempRoot('agy-proj');
  const dataRoot = await makeTempRoot('agy-sync-data');
  const transcriptDir = resolve(projectRoot, '.tmp-transcript');
  await mkdir(transcriptDir, { recursive: true });
  const transcriptPath = resolve(transcriptDir, 'transcript.jsonl');
  await writeFile(transcriptPath, `${JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: new Date().toISOString(), content: '<USER_REQUEST>\nh:local demo quality V1.0.0\n</USER_REQUEST>' })}\n`, 'utf8');

  try {
    await makeGitRepo(projectRoot);
    const configPath = resolve(projectRoot, 'harness.json');
    const harnessConfig = {
      $schema: 'https://agent-harness.local/schemas/project-harness-config.schema.json',
      schemaVersion: '1.0',
      kind: 'agent-harness-project',
      extensions: [
        { id: 'delivery-lifecycle-profile', version: '1.0.0', module: 'agent-harness/consumers/delivery-lifecycle' },
        { id: 'visible-runtime', version: '1.0.0', module: 'agent-harness/extensions/visible-runtime' },
      ],
      project: {
        generatorExtensionId: 'delivery-lifecycle-profile',
        input: {
          id: 'demo',
          runtimePluginId: 'visible-conversation-runtime',
          maxConcurrency: 1,
        },
      },
      binding: {
        alias: 'demo',
        projectId: 'demo',
        profileId: 'delivery-lifecycle',
        extensionId: 'delivery-lifecycle-profile',
        workspaceRoot: '.',
      },
    };
    await writeFile(configPath, `${JSON.stringify(harnessConfig, null, 2)}\n`, 'utf8');
    execFileSync('git', ['add', 'harness.json'], { cwd: projectRoot, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'add harness'], { cwd: projectRoot, stdio: 'ignore' });

    const devManifest = await writeDevelopmentSourceManifest({
      bindingId: 'demo',
      sourceRoot: repoRoot,
      controlRoot: repoRoot,
      dataRoot,
      configPath,
      projectRoot,
    });
    assert.ok(devManifest.manifest.channels.antigravity.coordinatorEntrypoint.endsWith('antigravity-lifecycle-coordinator.mjs'));

    const initPlan = await createProjectInitializationPlan(configPath, {
      projectRoot,
      controlRoot: repoRoot,
      dataRoot,
      releaseIdentity: { version: devManifest.manifest.release.version, artifactDigest: devManifest.manifest.release.artifactDigest, verified: true, development: true },
      mode: 'source-link',
    });
    const developmentInvocation = await createLocalDevelopmentInvocation({
      projectRoot,
      configPath,
      controlRoot: repoRoot,
      dataRoot,
      cwd: projectRoot,
    });
    const init = await applyProjectInitializationPlan(initPlan, {
      controlRoot: repoRoot,
      dataRoot,
      releaseIdentity: { version: devManifest.manifest.release.version, artifactDigest: devManifest.manifest.release.artifactDigest, verified: true, development: true },
      commandId: 'init-demo',
      developmentInvocation,
    });

    const wf = init.receipt.hostBinding.workflows[0];
    const commonBindingArgs = {
      controlRoot: repoRoot,
      entrypoint: 'bin/agent-harness.mjs',
      dataRoot,
      developmentManifest: devManifest.file,
      projectSpecs: [`demo|demo|delivery-lifecycle|delivery-lifecycle-profile|${projectRoot}`],
      workflowSpecs: [`demo|${wf.id}|${wf.version}|${wf.artifactDigest}|${wf.profileId}|${wf.extensionId}`],
    };
    const codexBind = await configureCodexBindings({ ...commonBindingArgs, pluginRoot: resolve(dataRoot, 'development', 'local-codex') });
    const agyBind = await configureAntigravityBindings({ ...commonBindingArgs, pluginRoot: resolve(dataRoot, 'development', 'local-antigravity') });
    assert.ok(codexBind.ok && agyBind.ok);

    // PreInvocation invocationNum=1 must return {} (debounce).
    const debounced = await handleAntigravityLocalSourceHook({
      hookEventName: 'PreInvocation',
      invocationNum: 1,
      lastUserInput: 'h:local demo quality V1.0.0',
      conversationId: 'conv-hook-1',
      transcriptPath,
      cwd: projectRoot,
    }, { bindingsDir: resolve(dataRoot, 'development', 'local-antigravity', '.plugin-data') });
    assert.deepEqual(debounced, {});

    // PreInvocation invocationNum=0 injects systemMessage with ref. intent.
    const hookOut = await handleAntigravityLocalSourceHook({
      hookEventName: 'PreInvocation',
      invocationNum: 0,
      lastUserInput: 'h:local demo quality V1.0.0',
      conversationId: 'conv-hook-1',
      transcriptPath,
      cwd: projectRoot,
    }, { bindingsDir: resolve(dataRoot, 'development', 'local-antigravity', '.plugin-data') });
    const msg = hookOut?.injectSteps?.[0]?.systemMessage?.systemMessage ?? '';
    assert.match(msg, /coordinationIntent/);
    assert.match(msg, /"ref\./);
    assert.match(msg, /\*\/2 \* \* \* \*/);
    assert.match(msg, /antigravity-pending/);

    // Non-h:local prompt returns {}.
    const passthrough = await handleAntigravityLocalSourceHook({
      hookEventName: 'PreInvocation',
      invocationNum: 0,
      lastUserInput: 'explain architecture',
      conversationId: 'conv-hook-1',
      transcriptPath,
      cwd: projectRoot,
    }, { bindingsDir: resolve(dataRoot, 'development', 'local-antigravity', '.plugin-data') });
    assert.deepEqual(passthrough, {});

    // Invalid h:local command terminates cleanly with errorMessage.
    const blocked = await handleAntigravityLocalSourceHook({
      hookEventName: 'PreInvocation',
      invocationNum: 0,
      lastUserInput: 'h:local',
      conversationId: 'conv-hook-1',
      transcriptPath,
      cwd: projectRoot,
    }, { bindingsDir: resolve(dataRoot, 'development', 'local-antigravity', '.plugin-data') });
    assert.equal(blocked.terminationBehavior, 'terminate');
    assert.ok(blocked.injectSteps?.[0]?.errorMessage?.userMessage);

    // dev sync forceRebind refreshes BOTH local-codex and local-antigravity bindings!
    const syncResult = await syncDevelopmentSource(devManifest.file, { forceRebind: true, cwd: projectRoot });
    assert.ok(syncResult.bindingFile);
    const updatedAgy = JSON.parse(await readFile(agyBind.bindingFile, 'utf8'));
    assert.equal(updatedAgy.projects.demo.projectId, 'demo');
    const patchPlan = await createDevelopmentPatchPlan(devManifest.file);
    assert.equal(patchPlan.changes.length, 0);

    // Install plugin bundle to a temp directory and invoke bootstrap-local-hook.mjs via Node subprocess.
    const installedPluginDir = resolve(projectRoot, '.tmp-plugin-install', 'agent-harness-antigravity');
    const installed = await installAntigravityLocalPlugin({
      bindingsDir: resolve(dataRoot, 'development', 'local-antigravity', '.plugin-data'),
      destination: installedPluginDir,
    });
    assert.ok(installed.ok && installed.targetFile);
    const bootstrapOut = JSON.parse(execFileSync(process.execPath, [resolve(installedPluginDir, 'hooks', 'bootstrap-local-hook.mjs')], {
      cwd: installedPluginDir,
      input: JSON.stringify({
        hookEventName: 'PreInvocation',
        invocationNum: 0,
        lastUserInput: 'h:local demo plan V1.0.0',
        conversationId: 'conv-boot-1',
        transcriptPath,
        cwd: projectRoot,
      }),
      encoding: 'utf8',
    }));
    assert.match(bootstrapOut?.injectSteps?.[0]?.systemMessage?.systemMessage ?? '', /coordinationIntent/);
  } finally {
    await rm(projectRoot, { recursive: true, force: true });
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('Option B cross-host handoff: same visible-conversation-runtime Run advances feature-1 on codex-host and feature-2 on antigravity-host', async () => {
  const projectRoot = await makeTempRoot('optb-handoff-proj');
  const dataRoot = await makeTempRoot('optb-handoff-data');
  try {
    await makeGitRepo(projectRoot);
    const releaseIdentity = { version: '1.0.0', artifactDigest: 'a'.repeat(64), verified: true, development: true };
    const extensions = [deliveryLifecycleExtension, visibleRuntimeExtension];
    const descriptor = {
      ...createDeliveryProjectDescriptor({
        id: 'handoff-proj',
        workspaceRoot: projectRoot,
        runtimePluginId: 'visible-conversation-runtime',
      }),
      profiles: ['feature-delivery'],
      harness: { version: '1.0.0', artifactDigest: 'a'.repeat(64) },
      extensions: [
        { id: 'visible-runtime', version: '1.0.0' },
      ],
    };

    const makeLeaseReceipt = async (harness, runId, dispatch, provider) => {
      const read = await harness.readDispatchPacket('handoff-proj', runId, dispatch.dispatchId);
      const agentId = `${provider}_agent_${dispatch.dispatchId}`;
      return {
        agentId,
        runtimeReceipt: {
          runtimePluginId: 'visible-conversation-runtime',
          agentId,
          dispatchId: dispatch.dispatchId,
          packetDigest: dispatch.packetDigest,
          resultContractDigest: dispatch.execution.result.contractDigest,
          prompt: {
            contractVersion: read.prompt.contractVersion,
            codecPluginId: read.prompt.codecPluginId,
            codecPluginVersion: read.prompt.codecPluginVersion,
            packetDigest: read.prompt.packetDigest,
            promptDigest: read.prompt.promptDigest,
          },
          visibility: { mode: 'user-visible', surface: `${provider}-surface`, inspectRef: agentId },
        },
      };
    };

    const codexAdapter = makeMockAdapter('codex-host');
    const agyAdapter = makeMockAdapter('antigravity-host');

    const hCodex = await createTestHarness({
      controlRoot: repoRoot,
      dataRoot,
      releaseIdentity,
      extensions: [visibleRuntimeExtension],
      strictProjectIdentity: false,
      agentAdapters: { 'visible-conversation-runtime': codexAdapter },
    });
    await hCodex.projectRegistry.register(descriptor, { expectedRevision: 0, commandId: 'reg-1' });
    const runId = 'run-handoff-1';
    const created = await hCodex.startRun({
      projectId: 'handoff-proj',
      runId,
      profileId: 'feature-delivery',
      features: [
        feature('f1', {}, { allowedPaths: ['docs'] }),
        feature('f2', {}, { dependsOn: ['f1'], allowedPaths: ['docs'] }),
      ],
    }, { commandId: 'create-handoff-run' });

    // Phase 1: Codex schedules and binds f1 (provider: codex-host).
    const s1 = await hCodex.dispatch('handoff-proj', runId, { maxConcurrency: 1, runtimePluginId: 'visible-conversation-runtime' }, { expectedRevision: created.state.revision, commandId: 'sched-1' });
    const d1 = s1.result.dispatches[0];
    const r1 = await makeLeaseReceipt(hCodex, runId, d1, 'codex-host');
    const b1 = await hCodex.bindDispatch('handoff-proj', runId, { dispatchId: d1.dispatchId, ...r1 }, { expectedRevision: s1.state.revision, commandId: 'bind-1' });
    assert.equal(b1.result.lease.runtimeReceipt.hostAttestation.provider, 'codex-host');

    // Antigravity CANNOT hijack an active Codex Lease!
    const hAgyActive = await createTestHarness({
      controlRoot: repoRoot,
      dataRoot,
      releaseIdentity,
      extensions: [visibleRuntimeExtension],
      strictProjectIdentity: false,
      agentAdapters: { 'visible-conversation-runtime': agyAdapter },
    });
    await assert.rejects(
      () => hAgyActive.recordHeartbeat('handoff-proj', runId, { dispatchId: d1.dispatchId, leaseId: b1.result.lease.leaseId, agentId: r1.agentId }, { expectedRevision: b1.state.revision, commandId: 'hb-hijack' }),
      error => error.code === 'VISIBLE_HOST_RECEIPT_OWNER_MISMATCH',
    );

    // Finish f1 cleanly on Codex (heartbeat -> recordResult).
    const hb1 = await hCodex.recordHeartbeat('handoff-proj', runId, { dispatchId: d1.dispatchId, leaseId: b1.result.lease.leaseId, agentId: r1.agentId }, { expectedRevision: b1.state.revision, commandId: 'hb-1' });
    const donePayload = provider => ({
      status: 'completed',
      summary: `Done by ${provider}`,
      checkpoints: [{ id: 'done', status: 'passed', summary: 'ok', evidence: [`${provider}:ok`] }],
      made: [],
      notMade: [],
      changedFiles: [],
      observations: [],
      findings: [],
      followUpFeatures: [],
      failureClass: null,
      blocker: null,
    });
    const sub1 = await hCodex.recordResult('handoff-proj', runId, d1.dispatchId, donePayload('codex-host'), { expectedRevision: hb1.state.revision, commandId: 'sub-1' });

    // Phase 2: At idle boundary, Antigravity picks up the exact same Run and completes f2!
    const s2 = await hAgyActive.dispatch('handoff-proj', runId, { maxConcurrency: 1, runtimePluginId: 'visible-conversation-runtime' }, { expectedRevision: sub1.state.revision, commandId: 'sched-2' });
    const d2 = s2.result.dispatches[0];
    assert.equal(d2.featureId, 'f2');
    const r2 = await makeLeaseReceipt(hAgyActive, runId, d2, 'antigravity-host');
    const b2 = await hAgyActive.bindDispatch('handoff-proj', runId, { dispatchId: d2.dispatchId, ...r2 }, { expectedRevision: s2.state.revision, commandId: 'bind-2' });
    assert.equal(b2.result.lease.runtimeReceipt.hostAttestation.provider, 'antigravity-host');
    const hb2 = await hAgyActive.recordHeartbeat('handoff-proj', runId, { dispatchId: d2.dispatchId, leaseId: b2.result.lease.leaseId, agentId: r2.agentId }, { expectedRevision: b2.state.revision, commandId: 'hb-2' });
    const sub2 = await hAgyActive.recordResult('handoff-proj', runId, d2.dispatchId, donePayload('antigravity-host'), { expectedRevision: hb2.state.revision, commandId: 'sub-2' });
    assert.equal(sub2.state.features.every(f => f.state === 'completed'), true);
    assert.deepEqual(sub2.state.leases.map(l => l.runtimeReceipt.hostAttestation.provider), ['codex-host', 'antigravity-host']);
  } finally {
    await rm(projectRoot, { recursive: true, force: true });
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('Antigravity user command host ignores earlier h:local commands in the same transcript', async () => {
  const workRoot = await makeTempRoot('agy-cmd-history');
  const dataRoot = await makeTempRoot('agy-cmd-data');
  try {
    const transcriptFullPath = resolve(workRoot, 'transcript_full.jsonl');
    const transcriptPath = resolve(workRoot, 'transcript.jsonl');
    const now = new Date().toISOString();
    const lines = [
      JSON.stringify({ step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: now, content: '<USER_REQUEST>\nh:local demo plan V1.0.0\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: now, content: '<USER_REQUEST>\nh:local demo plan V1.0.0\n</USER_REQUEST>' }),
    ].join('\n') + '\n';
    await writeFile(transcriptFullPath, lines, 'utf8');
    await writeFile(transcriptPath, lines, 'utf8');

    const intent = {
      commandId: 'cmd-second',
      conversationId: 'conv-multi-cmd',
      executionWorkspaceRoot: workRoot,
      createdAt: now,
      admissionPolicy: 'native-current-command/1',
      command: { action: 'plan', target: 'V1.0.0', arguments: [] },
      project: { projectId: 'demo', profileId: 'feature-delivery', extensionId: 'demo-ext', workflowId: 'demo-wf' },
      harness: { controlRoot: repoRoot, dataRoot },
    };
    const host = createAntigravityUserCommandHost({
      intent,
      transcriptPath: transcriptFullPath,
      resolveProject: async () => ({
        projectId: 'demo',
        workflows: [{ id: 'demo-wf', profileId: 'feature-delivery', extensionId: 'demo-ext' }],
      }),
    });
    const attestation = await host.verifyCommand({ commandId: 'cmd-second' });
    assert.equal(attestation.verified, true);
    const active = await host.verifyActive(attestation);
    assert.equal(active.active, true);

    await writeFile(
      transcriptFullPath,
      `${JSON.stringify({ step_index: 3, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: now, content: '<USER_REQUEST>\nstop\n</USER_REQUEST>' })}\n`,
      { flag: 'a', encoding: 'utf8' },
    );
    const afterStop = await host.verifyActive(attestation);
    assert.equal(afterStop.active, false);
  } finally {
    await rm(workRoot, { recursive: true, force: true });
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('Antigravity user command host ignores same-step context-compaction duplicate USER_INPUT timestamps', async () => {
  const workRoot = await makeTempRoot('agy-cmd-compact');
  const dataRoot = await makeTempRoot('agy-cmd-compact-data');
  try {
    const transcriptFullPath = resolve(workRoot, 'transcript_full.jsonl');
    const transcriptPath = resolve(workRoot, 'transcript.jsonl');
    const baseMs = Date.now();
    const initialUserAt = new Date(baseMs - 2000).toISOString();
    const intentCreatedAt = new Date(baseMs - 1000).toISOString();
    const compactedUserAt = new Date(baseMs + 26000).toISOString();
    const lines = [
      JSON.stringify({ step_index: 6504, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: initialUserAt, content: '<USER_REQUEST>\nh:local demo plan V1.0.0   \n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 6504, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: compactedUserAt, content: '<USER_REQUEST>\nh:local demo plan V1.0.0\n</USER_REQUEST>' }),
    ].join('\n') + '\n';
    await writeFile(transcriptFullPath, lines, 'utf8');
    await writeFile(transcriptPath, lines, 'utf8');

    const intent = {
      commandId: 'cmd-compacted',
      conversationId: 'conv-compacted-cmd',
      executionWorkspaceRoot: workRoot,
      createdAt: intentCreatedAt,
      admissionPolicy: 'native-current-command/1',
      command: { action: 'plan', target: 'V1.0.0', arguments: [] },
      project: { projectId: 'demo', profileId: 'feature-delivery', extensionId: 'demo-ext', workflowId: 'demo-wf' },
      harness: { controlRoot: repoRoot, dataRoot },
    };
    const host = createAntigravityUserCommandHost({
      intent,
      transcriptPath: transcriptFullPath,
      resolveProject: async () => ({
        projectId: 'demo',
        workflows: [{ id: 'demo-wf', profileId: 'feature-delivery', extensionId: 'demo-ext' }],
      }),
    });
    const attestation = await host.verifyCommand({ commandId: 'cmd-compacted' });
    assert.equal(attestation.verified, true);
    assert.equal(attestation.userIssuedAt, initialUserAt);

    // A compaction re-emission after admission must not revoke the active turn either.
    await writeFile(
      transcriptFullPath,
      `${JSON.stringify({ step_index: 6504, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: new Date(baseMs + 40000).toISOString(), content: '<USER_REQUEST>\nh:local demo plan V1.0.0\n</USER_REQUEST>' })}\n`,
      { flag: 'a', encoding: 'utf8' },
    );
    const activeAfterEcho = await host.verifyActive(attestation);
    assert.equal(activeAfterEcho.active, true);

    // An explicit stop under a new step_index still revokes immediately.
    await writeFile(
      transcriptFullPath,
      `${JSON.stringify({ step_index: 6505, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: new Date(baseMs + 45000).toISOString(), content: '<USER_REQUEST>\nstop\n</USER_REQUEST>' })}\n`,
      { flag: 'a', encoding: 'utf8' },
    );
    const afterStop = await host.verifyActive(attestation);
    assert.equal(afterStop.active, false);
  } finally {
    await rm(workRoot, { recursive: true, force: true });
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('Antigravity subagent host adapter accepts flat Harness confirm/wait/result arguments', async () => {
  const workRoot = await makeTempRoot('agy-flat-work');
  const harnessDataRoot = await makeTempRoot('agy-flat-data');
  try {
    const transcriptDir = resolve(workRoot, 'transcript');
    await mkdir(transcriptDir, { recursive: true });
    const transcriptFullPath = resolve(transcriptDir, 'transcript_full.jsonl');
    const transcriptPath = resolve(transcriptDir, 'transcript.jsonl');
    const sessionId = 'conv-flat-session';
    await writeFile(transcriptFullPath, `${JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'hi' })}\n`, 'utf8');
    await writeFile(transcriptPath, `${JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'hi' })}\n`, 'utf8');
    await recordAntigravitySession({
      controlRoot: repoRoot,
      dataRoot: harnessDataRoot,
      conversationId: sessionId,
      transcriptPath: transcriptFullPath,
      cwd: workRoot,
    });

    const emitted = [];
    const exchange = createAntigravityTranscriptHostExchange({
      controlRoot: repoRoot,
      dataRoot: harnessDataRoot,
      conversationId: sessionId,
      transcriptPath: transcriptFullPath,
      expectedCwd: workRoot,
      output: { write: line => emitted.push(JSON.parse(line)) },
      pollMs: 10,
      responseTimeoutMs: 5000,
    });
    const { adapter } = createAntigravitySubagentHostAdapter({
      exchange: req => exchange.exchange(req),
      controlRoot: repoRoot,
      dataRoot: harnessDataRoot,
      sessionId,
      waitTimeoutMs: 5000,
    });

    const binding = {
      projectId: 'demo',
      runId: 'run-flat',
      dispatchId: 'dispatch-flat-1',
      packetDigest: 'b'.repeat(64),
      promptDigest: 'c'.repeat(64),
      prompt: '# Prompt\n',
    };
    const subagentConvId = 'sub-flat-1';
    let step = 1;
    const pump = (async () => {
      const seen = new Set();
      while (seen.size < 2) {
        const req = emitted.find(item => !seen.has(item.requestId));
        if (req) {
          seen.add(req.requestId);
          const s1 = step++;
          const s2 = step++;
          if (req.tool === 'invoke_subagent') {
            await writeFile(transcriptFullPath, `${JSON.stringify({ step_index: s1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'invoke_subagent', args: { TypeName: JSON.stringify(req.arguments.TypeName), Role: JSON.stringify(req.arguments.Role), Prompt: JSON.stringify(req.arguments.Prompt) } }] })}\n${JSON.stringify({ step_index: s2, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: `Created the following subagent:\n${JSON.stringify({ conversationId: subagentConvId, logAbsoluteUri: 'file:///tmp/f.jsonl', workspaceUris: [] })}` })}\n`, { flag: 'a', encoding: 'utf8' });
          } else if (req.tool === 'manage_subagents') {
            await writeFile(transcriptFullPath, `${JSON.stringify({ step_index: s1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'manage_subagents', args: { Action: '"list"' } }] })}\n${JSON.stringify({ step_index: s2, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: `You have 1 active subagent(s):\n${JSON.stringify([{ role: req.binding?.effectId ?? 'ah', type: 'self', conversationId: subagentConvId, state: 'running', lastStepTime: '2026-12-12T08:00:04Z' }])}` })}\n`, { flag: 'a', encoding: 'utf8' });
          }
        }
        await new Promise(r => setTimeout(r, 10));
      }
    })();

    const spawned = await adapter.spawn(binding);
    await pump;

    const flatRuntimeReceipt = {
      hostSpawnReceipt: spawned.hostSpawnReceipt,
      prompt: { packetDigest: binding.packetDigest, promptDigest: binding.promptDigest },
      visibility: spawned.visibility,
      resultContractDigest: 'd'.repeat(64),
    };
    const confirmed = await adapter.confirm({
      projectId: binding.projectId,
      runId: binding.runId,
      dispatchId: binding.dispatchId,
      packetDigest: binding.packetDigest,
      promptDigest: binding.promptDigest,
      agentId: spawned.agentId,
      runtimeReceipt: flatRuntimeReceipt,
    });
    assert.equal(confirmed.verified, true);

    await writeFile(transcriptFullPath, `${JSON.stringify({
      step_index: step++,
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: '2026-12-12T08:00:05Z',
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-12T08:00:05Z sender=${subagentConvId} priority=MESSAGE_PRIORITY_HIGH content=${JSON.stringify({ status: 'completed', summary: 'Flat ok', checkpoints: [{ id: 'c1', status: 'completed', summary: 'ok', evidence: ['e1'] }], made: [], notMade: [], changedFiles: [], observations: [], findings: [], followUpFeatures: [] })}\n</SYSTEM_MESSAGE>`,
    })}\n`, { flag: 'a', encoding: 'utf8' });

    const waited = await adapter.wait({
      agentId: spawned.agentId,
      dispatchId: binding.dispatchId,
      visibility: flatRuntimeReceipt.visibility,
      runtimeReceipt: flatRuntimeReceipt,
    });
    assert.equal(waited.status, 'completed');

    const res = await adapter.result({
      agentId: spawned.agentId,
      dispatchId: binding.dispatchId,
      visibility: flatRuntimeReceipt.visibility,
      runtimeReceipt: flatRuntimeReceipt,
    });
    assert.equal(res.receipt.dispatchId, binding.dispatchId);
    assert.equal(res.runtimeEvidence.verificationReceipts[0]?.dispatchId, binding.dispatchId);
    exchange.close();
  } finally {
    await rm(workRoot, { recursive: true, force: true });
    await rm(harnessDataRoot, { recursive: true, force: true });
  }
});

test('Antigravity Stop hook ignores internal wait_subagent pending requests', async () => {
  const projectRoot = await makeTempRoot('agy-stop-proj');
  const dataRoot = await makeTempRoot('agy-stop-data');
  try {
    await makeGitRepo(projectRoot);
    const configPath = resolve(projectRoot, 'harness.json');
    await writeFile(configPath, `${JSON.stringify({
      $schema: 'https://agent-harness.local/schemas/project-harness-config.schema.json',
      schemaVersion: '1.0',
      kind: 'agent-harness-project',
      extensions: [
        { id: 'delivery-lifecycle-profile', version: '1.0.0', module: 'agent-harness/consumers/delivery-lifecycle' },
        { id: 'visible-runtime', version: '1.0.0', module: 'agent-harness/extensions/visible-runtime' },
      ],
      project: { generatorExtensionId: 'delivery-lifecycle-profile', input: { id: 'stop-demo', runtimePluginId: 'visible-conversation-runtime', maxConcurrency: 1 } },
      binding: { alias: 'stop-demo', projectId: 'stop-demo', profileId: 'delivery-lifecycle', extensionId: 'delivery-lifecycle-profile', workspaceRoot: '.' },
    }, null, 2)}\n`, 'utf8');
    execFileSync('git', ['add', 'harness.json'], { cwd: projectRoot, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'add harness'], { cwd: projectRoot, stdio: 'ignore' });

    const devManifest = await writeDevelopmentSourceManifest({
      bindingId: 'stop-demo',
      sourceRoot: repoRoot,
      controlRoot: repoRoot,
      dataRoot,
      configPath,
      projectRoot,
    });
    const initPlan = await createProjectInitializationPlan(configPath, {
      projectRoot,
      controlRoot: repoRoot,
      dataRoot,
      releaseIdentity: { version: devManifest.manifest.release.version, artifactDigest: devManifest.manifest.release.artifactDigest, verified: true, development: true },
      mode: 'source-link',
    });
    const init = await applyProjectInitializationPlan(initPlan, {
      controlRoot: repoRoot,
      dataRoot,
      releaseIdentity: { version: devManifest.manifest.release.version, artifactDigest: devManifest.manifest.release.artifactDigest, verified: true, development: true },
      commandId: 'init-stop-demo',
      developmentInvocation: await createLocalDevelopmentInvocation({ configPath, projectRoot, controlRoot: repoRoot, dataRoot, cwd: projectRoot }),
    });
    const wf = init.receipt.hostBinding.workflows[0];
    const bindingsDir = resolve(dataRoot, 'development', 'local-antigravity', '.plugin-data');
    await configureAntigravityBindings({
      controlRoot: repoRoot,
      entrypoint: 'bin/agent-harness.mjs',
      dataRoot,
      developmentManifest: devManifest.file,
      projectSpecs: [`stop-demo|stop-demo|delivery-lifecycle|delivery-lifecycle-profile|${projectRoot}`],
      workflowSpecs: [`stop-demo|${wf.id}|${wf.version}|${wf.artifactDigest}|${wf.profileId}|${wf.extensionId}`],
      pluginRoot: resolve(dataRoot, 'development', 'local-antigravity'),
    });

    const pendingRoot = resolve(dataRoot, 'host-bridge', 'antigravity-pending');
    await mkdir(pendingRoot, { recursive: true });
    await writeFile(resolve(pendingRoot, 'host_request_wait_1.json'), `${JSON.stringify({
      conversationId: 'conv-stop-1',
      expiresAt: new Date(Date.now() + 60000).toISOString(),
      request: { requestId: 'host_request_wait_1', tool: 'wait_subagent', sessionId: 'conv-stop-1' },
    })}\n`, 'utf8');

    const allowStop = await handleAntigravityLocalSourceHook({
      hookEventName: 'Stop',
      conversationId: 'conv-stop-1',
      cwd: projectRoot,
    }, { bindingsDir });
    assert.deepEqual(allowStop, {});

    await writeFile(resolve(pendingRoot, 'host_request_list_1.json'), `${JSON.stringify({
      conversationId: 'conv-stop-1',
      expiresAt: new Date(Date.now() + 60000).toISOString(),
      request: { requestId: 'host_request_list_1', tool: 'manage_subagents', sessionId: 'conv-stop-1' },
    })}\n`, 'utf8');
    const blockStop = await handleAntigravityLocalSourceHook({
      hookEventName: 'Stop',
      conversationId: 'conv-stop-1',
      cwd: projectRoot,
    }, { bindingsDir });
    assert.equal(blockStop.decision, 'continue');
  } finally {
    await rm(projectRoot, { recursive: true, force: true });
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('Antigravity SYSTEM_MESSAGE parser skips prose prefix mentioning <SYSTEM_MESSAGE>', () => {
  const payload = { status: 'completed', summary: 'Plan ready' };
  const prefixed = [
    'The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.',
    '',
    '<SYSTEM_MESSAGE>',
    `[Message] timestamp=2026-12-13T01:58:30Z sender=3efd89ab-81b4-45ae-bf2d-52ab12436c20 priority=MESSAGE_PRIORITY_HIGH content=${JSON.stringify(payload)}`,
    '</SYSTEM_MESSAGE>',
  ].join('\n');

  const parsed = parseAntigravitySystemMessage(prefixed);
  assert.deepEqual(parsed, {
    timestamp: '2026-12-13T01:58:30Z',
    sender: '3efd89ab-81b4-45ae-bf2d-52ab12436c20',
    priority: 'MESSAGE_PRIORITY_HIGH',
    content: JSON.stringify(payload),
  });

  const timeline = extractTranscriptTimeline([
    { step_index: 1984, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: '2026-12-13T01:58:31Z', content: prefixed },
  ]);
  assert.equal(timeline.systemMessages.length, 1);
  assert.equal(timeline.systemMessages[0].sender, '3efd89ab-81b4-45ae-bf2d-52ab12436c20');
  assert.deepEqual(JSON.parse(timeline.systemMessages[0].content), payload);

  assert.equal(parseAntigravitySystemMessage('[Message] timestamp=t1 sender=a1 priority=P0 content={"ok":true}')?.sender, 'a1');
});

test('Antigravity SYSTEM_MESSAGE parser unwraps sender=system idle response wrapper', () => {
  const agentId = '4d2cab30-e46a-4687-baa8-d1a685ed067e';
  const payload = JSON.stringify({ status: 'completed', summary: 'Finished', changedFiles: [] });
  const idleMsg = [
    'The following is a <SYSTEM_MESSAGE> not actually sent by the user.',
    '',
    '<SYSTEM_MESSAGE>',
    `[Message] timestamp=2026-12-13T04:07:40Z sender=system priority=MESSAGE_PRIORITY_HIGH content=Subagent ${agentId} has gone idle. This was the subagent's most recent response: ${payload}`,
    '</SYSTEM_MESSAGE>',
  ].join('\n');

  assert.deepEqual(parseAntigravitySystemMessage(idleMsg), {
    timestamp: '2026-12-13T04:07:40Z',
    sender: agentId,
    priority: 'MESSAGE_PRIORITY_HIGH',
    content: payload,
  });

  const otherSystemMsg = '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-13T04:17:41Z sender=system priority=MESSAGE_PRIORITY_HIGH content=Task finished\n</SYSTEM_MESSAGE>';
  assert.deepEqual(parseAntigravitySystemMessage(otherSystemMsg), {
    timestamp: '2026-12-13T04:17:41Z',
    sender: 'system',
    priority: 'MESSAGE_PRIORITY_HIGH',
    content: 'Task finished',
  });
});

test('Antigravity host adapter emits Harness-compliant result-rejected-receipt v1.0 for malformed JSON output', async () => {
  const workRoot = await makeTempRoot('agy-rej-work');
  const harnessDataRoot = await makeTempRoot('agy-rej-data');
  try {
    const subagentConvId = 'sub-agent-bad-json';
    const resultContractDigest = 'd'.repeat(64);
    const binding = {
      projectId: 'demo',
      runId: 'run-1',
      dispatchId: 'dispatch-rej-1',
      packetDigest: 'b'.repeat(64),
      promptDigest: 'c'.repeat(64),
      prompt: 'return valid JSON',
    };
    const fakeExchange = async request => {
      if (request.tool === 'invoke_subagent') {
        return { conversationId: subagentConvId, logAbsoluteUri: 'file:///tmp/bad.jsonl', workspaceUris: [] };
      }
      if (request.tool === 'manage_subagents' && request.arguments?.Action === 'list') {
        return { agents: [{ conversationId: subagentConvId, state: 'idle', role: request.binding?.effectId ?? 'ah', type: 'self' }] };
      }
      if (request.tool === 'wait_subagent') {
        return { timed_out: false, message: '{"status":"completed","summary":"truncated"' };
      }
      throw new Error(`Unexpected tool ${request.tool}`);
    };

    const { adapter } = createAntigravitySubagentHostAdapter({
      exchange: fakeExchange,
      controlRoot: repoRoot,
      dataRoot: harnessDataRoot,
      sessionId: 'agy-rej-session',
      waitTimeoutMs: 5000,
    });

    const spawned = await adapter.spawn(binding);
    await adapter.confirm({
      agentId: spawned.agentId,
      dispatch: { dispatchId: binding.dispatchId, packetDigest: binding.packetDigest },
      prompt: { promptDigest: binding.promptDigest },
      runtimeReceipt: { hostSpawnReceipt: spawned.receipt },
      lease: { leaseId: 'lease-rej-1' },
    });
    const waited = await adapter.wait({
      agentId: spawned.agentId,
      dispatch: { dispatchId: binding.dispatchId, packetDigest: binding.packetDigest, execution: { result: { contractDigest: resultContractDigest } } },
      prompt: { promptDigest: binding.promptDigest },
      runtimeReceipt: { hostSpawnReceipt: spawned.receipt, prompt: { packetDigest: binding.packetDigest, promptDigest: binding.promptDigest }, resultContractDigest },
    });
    assert.equal(waited.status, 'completed');

    const res = await adapter.result({
      agentId: spawned.agentId,
      dispatch: { dispatchId: binding.dispatchId, packetDigest: binding.packetDigest, execution: { result: { contractDigest: resultContractDigest } } },
      prompt: { promptDigest: binding.promptDigest },
      runtimeReceipt: {
        dispatchId: binding.dispatchId,
        packetDigest: binding.packetDigest,
        resultContractDigest,
        prompt: { packetDigest: binding.packetDigest, promptDigest: binding.promptDigest },
        hostSpawnReceipt: spawned.receipt,
      },
    });

    assert.equal(res.result.status, 'failed');
    assert.equal(res.result.failureClass, 'runtime-contract');
    assert.equal(res.result.blocker?.code, 'ANTIGRAVITY_SUBAGENT_RESULT_INVALID');

    const rejection = res.runtimeEvidence?.resultRejection;
    assert.ok(rejection);
    const { receiptDigest, ...rejectionBody } = rejection;
    assert.equal(rejection.kind, 'result-rejected-receipt');
    assert.equal(rejection.version, '1.0');
    assert.equal(receiptDigest, digestJson(rejectionBody));
    assert.equal(rejection.agentId, spawned.agentId);
    assert.equal(rejection.dispatchId, binding.dispatchId);
    assert.equal(rejection.packetDigest, binding.packetDigest);
    assert.equal(rejection.promptDigest, binding.promptDigest);
    assert.equal(rejection.resultContractDigest, resultContractDigest);
    assert.equal(rejection.code, 'ANTIGRAVITY_SUBAGENT_RESULT_INVALID');
    assert.equal(res.receipt.rejectionDigest, receiptDigest);
    assert.equal(res.runtimeEvidence.hostResultReceipt.rejectionDigest, receiptDigest);

    const effects = await listAllVisibleHostEffects({ controlRoot: repoRoot, dataRoot: harnessDataRoot });
    assert.equal(effects.length, 1);
    assert.equal(effects[0].state, 'settled');
    assert.equal(effects[0].outcome.disposition, 'result-rejected');
    assert.equal(effects[0].outcome.rejectionDigest, receiptDigest);
  } finally {
    await rm(workRoot, { recursive: true, force: true });
    await rm(harnessDataRoot, { recursive: true, force: true });
  }
});

test('Antigravity transcript host exchange reads full steps/<n>/output.txt when manage_subagents output is truncated >10KB', async () => {
  const workRoot = await makeTempRoot('agy-trunc-work');
  const harnessDataRoot = await makeTempRoot('agy-trunc-data');
  try {
    const conversationId = 'agy-trunc-conv';
    const systemDir = resolve(workRoot, conversationId, '.system_generated');
    const logsDir = resolve(systemDir, 'logs');
    const stepDir = resolve(systemDir, 'steps', '5422');
    await mkdir(logsDir, { recursive: true });
    await mkdir(stepDir, { recursive: true });

    const transcriptPath = resolve(logsDir, 'transcript.jsonl');
    const transcriptFullPath = resolve(logsDir, 'transcript_full.jsonl');
    const fullOutputPath = resolve(stepDir, 'output.txt');

    const agents = Array.from({ length: 35 }, (_, i) => ({
      role: `ah_role_${i}`,
      type: 'self',
      conversationId: `sub-${i}`,
      transcript: `file:///C:/logs/sub-${i}.jsonl`,
      state: 'idle',
      lastStepTime: '2026-12-13T12:00:00Z',
    }));
    const fullBody = `You have ${agents.length} active subagent(s):\n${JSON.stringify(agents)}`;
    await writeFile(fullOutputPath, fullBody, 'utf8');

    const fileUri = `file:///${fullOutputPath.replace(/\\/g, '/').replace(/^\/+/, '')}`;
    const preview = [
      'Created At: 2026-12-13T21:02:00+08:00',
      'Completed At: 2026-12-13T21:02:00+08:00',
      `The tool's output was truncated due to being too long. You can find the full output in a file at ${fileUri}.`,
      '',
      'Here is a preview with the middle of the output truncated:',
      `You have ${agents.length} active subagent(s):`,
      '[{"role":"ah_role_0"',
      '<truncated 416 of 10308 bytes from the middle of the output>',
      '{"role":"ah_role_34"}]',
    ].join('\n');

    const resolvedDirect = await resolveAntigravityToolOutput(preview, transcriptPath);
    assert.equal(resolvedDirect, fullBody);

    const emitted = [];
    const exchange = createAntigravityTranscriptHostExchange({
      controlRoot: repoRoot,
      dataRoot: harnessDataRoot,
      conversationId,
      transcriptPath,
      expectedCwd: workRoot,
      output: { write: chunk => emitted.push(JSON.parse(chunk)) },
      responseTimeoutMs: 5000,
      pollMs: 25,
      requestReminderMs: 5000,
    });

    await writeFile(transcriptPath, '', 'utf8');
    await writeFile(transcriptFullPath, '', 'utf8');

    const callLine = {
      step_index: 10,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      tool_calls: [{ name: 'manage_subagents', args: { Action: '"list"' } }],
    };
    const genLine = {
      step_index: 11,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      content: preview,
      truncated_fields: ['content'],
    };
    const genFullLine = {
      step_index: 11,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      content: preview,
    };

    const request = {
      protocolVersion: '1.0',
      kind: 'antigravity-visible-host-request',
      tool: 'manage_subagents',
      arguments: { Action: 'list' },
      sessionId: conversationId,
      requestId: 'host_req_trunc_list_1',
      operation: 'inspect',
    };
    const bodyForDigest = { ...request };
    const reqWithDigest = { ...request, requestDigest: digestJson(bodyForDigest) };

    const pendingExchange = exchange.exchange(reqWithDigest);
    await new Promise(r => setTimeout(r, 40));
    await writeFile(transcriptFullPath, `${JSON.stringify(callLine)}\n${JSON.stringify(genFullLine)}\n`, { flag: 'a', encoding: 'utf8' });
    await writeFile(transcriptPath, `${JSON.stringify(callLine)}\n${JSON.stringify(genLine)}\n`, { flag: 'a', encoding: 'utf8' });

    const res = await pendingExchange;
    assert.equal(res.agents.length, 35);
    assert.equal(res.agents[34].conversationId, 'sub-34');

    // Reject path escaping the conversation's .system_generated/steps directory.
    const outsideFile = resolve(workRoot, 'secret.txt');
    await writeFile(outsideFile, 'secret', 'utf8');
    const outsideUri = `file:///${outsideFile.replace(/\\/g, '/').replace(/^\/+/, '')}`;
    const escapePreview = `The tool's output was truncated due to being too long. You can find the full output in a file at ${outsideUri}.\n`;
    await assert.rejects(() => resolveAntigravityToolOutput(escapePreview, transcriptPath), err => err.code === 'ANTIGRAVITY_TRANSCRIPT_PATH_INVALID');
  } finally {
    await rm(workRoot, { recursive: true, force: true });
    await rm(harnessDataRoot, { recursive: true, force: true });
  }
});

test('ANTIGRAVITY_TRANSCRIPT_RESPONSE_TIMEOUT keeps exchange open while ambiguous calls still close it', async () => {
  const workRoot = await makeTempRoot('ag-timeout-work');
  const harnessDataRoot = await makeTempRoot('ag-timeout-data');
  try {
    const conversationId = 'conv-timeout-open-test';
    const logsDir = resolve(workRoot, 'brain', conversationId, '.system_generated', 'logs');
    await mkdir(logsDir, { recursive: true });
    const transcriptPath = resolve(logsDir, 'transcript.jsonl');
    const transcriptFullPath = resolve(logsDir, 'transcript_full.jsonl');
    await writeFile(transcriptPath, '', 'utf8');
    await writeFile(transcriptFullPath, '', 'utf8');

    const exchange = createAntigravityTranscriptHostExchange({
      controlRoot: repoRoot,
      dataRoot: harnessDataRoot,
      conversationId,
      transcriptPath,
      expectedCwd: workRoot,
      output: { write: () => {} },
      responseTimeoutMs: 60,
      pollMs: 15,
      requestReminderMs: 60,
    });

    const makeListReq = requestId => {
      const body = {
        protocolVersion: '1.0',
        kind: 'antigravity-visible-host-request',
        tool: 'manage_subagents',
        arguments: { Action: 'list' },
        sessionId: conversationId,
        requestId,
        operation: 'inspect',
      };
      return { ...body, requestDigest: digestJson(body) };
    };

    // 1. First request times out cleanly WITHOUT permanently closing exchange.
    await assert.rejects(() => exchange.exchange(makeListReq('host_req_timeout_1')), err => err.code === 'ANTIGRAVITY_TRANSCRIPT_RESPONSE_TIMEOUT');

    // 2. Subsequent request on the same exchange still succeeds once answered.
    const secondPromise = exchange.exchange(makeListReq('host_req_timeout_2'));
    await new Promise(r => setTimeout(r, 20));
    const callLine = { step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'manage_subagents', args: { Action: '"list"' } }] };
    const genLine = { step_index: 6, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'You have 0 active subagent(s): []' };
    await writeFile(transcriptPath, `${JSON.stringify(callLine)}\n${JSON.stringify(genLine)}\n`, { flag: 'a', encoding: 'utf8' });
    const res = await secondPromise;
    assert.deepEqual(res.agents, []);

    // 3. Ambiguous duplicate native calls still permanently close the exchange.
    const thirdPromise = exchange.exchange(makeListReq('host_req_timeout_3'));
    await new Promise(r => setTimeout(r, 20));
    const dupA = { step_index: 10, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'manage_subagents', args: { Action: '"list"' } }] };
    const dupB = { step_index: 12, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'manage_subagents', args: { Action: '"list"' } }] };
    const dupResA = { step_index: 11, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'You have 0 active subagent(s): []' };
    const dupResB = { step_index: 13, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'You have 0 active subagent(s): []' };
    await writeFile(transcriptPath, `${JSON.stringify(dupA)}\n${JSON.stringify(dupResA)}\n${JSON.stringify(dupB)}\n${JSON.stringify(dupResB)}\n`, { flag: 'a', encoding: 'utf8' });
    await assert.rejects(() => thirdPromise, err => err.code === 'ANTIGRAVITY_TRANSCRIPT_CALL_AMBIGUOUS');
    await assert.rejects(() => exchange.exchange(makeListReq('host_req_timeout_4')), err => err.code === 'ANTIGRAVITY_TRANSCRIPT_EXCHANGE_CLOSED');
  } finally {
    await rm(workRoot, { recursive: true, force: true });
    await rm(harnessDataRoot, { recursive: true, force: true });
  }
});

test('wait_subagent skips manage_subagents list when subagent transcript advances inside brain root', async () => {
  const workRoot = await makeTempRoot('ag-wait-active-work');
  const harnessDataRoot = await makeTempRoot('ag-wait-active-data');
  try {
    const parentId = 'conv-parent-active-wait';
    const childId = 'conv-child-active-wait';
    const parentLogs = resolve(workRoot, 'brain', parentId, '.system_generated', 'logs');
    const childLogs = resolve(workRoot, 'brain', childId, '.system_generated', 'logs');
    await mkdir(parentLogs, { recursive: true });
    await mkdir(childLogs, { recursive: true });
    const parentTranscript = resolve(parentLogs, 'transcript.jsonl');
    const childTranscript = resolve(childLogs, 'transcript.jsonl');
    await writeFile(parentTranscript, '', 'utf8');
    await writeFile(childTranscript, '{"step_index":0}\n', 'utf8');
    const childUri = `file:///${childTranscript.replace(/\\/g, '/').replace(/^\/+/, '')}`;

    const emitted = [];
    const exchange = createAntigravityTranscriptHostExchange({
      controlRoot: repoRoot,
      dataRoot: harnessDataRoot,
      conversationId: parentId,
      transcriptPath: parentTranscript,
      expectedCwd: workRoot,
      output: { write: chunk => emitted.push(JSON.parse(chunk)) },
      responseTimeoutMs: 5000,
      pollMs: 20,
      requestReminderMs: 5000,
    });

    const host = createAntigravitySubagentHostAdapter({
      exchange: exchange.exchange,
      controlRoot: repoRoot,
      dataRoot: harnessDataRoot,
      sessionId: parentId,
      waitTimeoutMs: 1000,
    });

    const binding = {
      projectId: 'proj-wait',
      runId: 'run-wait',
      dispatchId: 'disp-wait',
      packetDigest: 'a'.repeat(64),
      promptDigest: 'b'.repeat(64),
      prompt: 'Execute work',
    };

    // Spawn subagent with logAbsoluteUri pointing to child transcript inside brain root.
    const spawnPromise = host.adapter.spawn(binding);
    await new Promise(r => setTimeout(r, 30));
    const spawnReq = emitted.find(r => r.tool === 'invoke_subagent');
    assert.ok(spawnReq);
    const spawnCall = {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      tool_calls: [{ name: 'invoke_subagent', args: Object.fromEntries(Object.entries(spawnReq.arguments).map(([k, v]) => [k, JSON.stringify(v)])) }],
    };
    const spawnOut = {
      step_index: 2,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      content: `Created the following subagent:\n${JSON.stringify({ conversationId: childId, logAbsoluteUri: childUri })}`,
    };
    await writeFile(parentTranscript, `${JSON.stringify(spawnCall)}\n${JSON.stringify(spawnOut)}\n`, { flag: 'a', encoding: 'utf8' });
    await new Promise(r => setTimeout(r, 40));
    const listCall = { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'manage_subagents', args: { Action: '"list"' } }] };
    const listOut = { step_index: 4, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: `You have 1 active subagent(s): ${JSON.stringify([{ conversationId: childId, state: 'running' }])}` };
    await writeFile(parentTranscript, `${JSON.stringify(listCall)}\n${JSON.stringify(listOut)}\n`, { flag: 'a', encoding: 'utf8' });
    const spawned = await spawnPromise;
    assert.equal(spawned.agentId, childId);

    const listCountBeforeWait = emitted.filter(r => r.tool === 'manage_subagents').length;

    // 1. Active subagent writes to its transcript during wait -> NO manage_subagents(list) emitted!
    const activeWaitPromise = host.adapter.wait({ agentId: childId, runtimeReceipt: { hostSpawnReceipt: spawned.hostSpawnReceipt } });
    await new Promise(r => setTimeout(r, 30));
    await writeFile(childTranscript, '{"step_index":1,"activity":"compiling"}\n', { flag: 'a', encoding: 'utf8' });
    const activeWait = await activeWaitPromise;
    assert.equal(activeWait.status, 'running');
    assert.equal(activeWait.timedOut, true);
    assert.equal(activeWait.receipt.subagentActive, true);
    assert.equal(emitted.filter(r => r.tool === 'manage_subagents').length, listCountBeforeWait);

    // 2. Silent subagent (no transcript growth during wait) -> falls back to manage_subagents(list)!
    const silentWaitPromise = host.adapter.wait({ agentId: childId, runtimeReceipt: { hostSpawnReceipt: spawned.hostSpawnReceipt } });
    await new Promise(r => setTimeout(r, 1100));
    assert.equal(emitted.filter(r => r.tool === 'manage_subagents').length, listCountBeforeWait + 1);
    const listCall2 = { step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'manage_subagents', args: { Action: '"list"' } }] };
    const listOut2 = { step_index: 6, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: `You have 1 active subagent(s): ${JSON.stringify([{ conversationId: childId, state: 'running' }])}` };
    await writeFile(parentTranscript, `${JSON.stringify(listCall2)}\n${JSON.stringify(listOut2)}\n`, { flag: 'a', encoding: 'utf8' });
    const silentWait = await silentWaitPromise;
    assert.equal(silentWait.status, 'running');
    assert.equal(silentWait.receipt.subagentActive, undefined);

    // 3. Outside brain root transcriptUri is ignored (safe boundary).
    const outsideTranscript = resolve(workRoot, 'outside-transcript.jsonl');
    await writeFile(outsideTranscript, '{"step_index":0}\n', 'utf8');
    const outsideUri = `file:///${outsideTranscript.replace(/\\/g, '/').replace(/^\/+/, '')}`;
    const waitReqBody = {
      protocolVersion: '1.0',
      kind: 'antigravity-visible-host-request',
      tool: 'wait_subagent',
      arguments: { conversationId: childId, timeoutMs: 80, transcriptUri: outsideUri },
      sessionId: parentId,
      requestId: 'host_req_wait_outside',
      operation: 'wait',
    };
    const outsideWaitPromise = exchange.exchange({ ...waitReqBody, requestDigest: digestJson(waitReqBody) });
    await new Promise(r => setTimeout(r, 25));
    await writeFile(outsideTranscript, '{"step_index":1}\n', { flag: 'a', encoding: 'utf8' });
    const outsideRes = await outsideWaitPromise;
    assert.equal(outsideRes.timed_out, true);
    assert.equal(outsideRes.subagentActive, undefined);

    // 4. Native state "errored" (e.g. HTTP 429 RESOURCE_EXHAUSTED) normalizes to failed instead of running.
    const erroredInspectPromise = host.adapter.heartbeatVisibleAgent({
      agentId: childId,
      dispatch: { dispatchId: binding.dispatchId, packetDigest: binding.packetDigest },
      prompt: { promptDigest: binding.promptDigest },
      runtimeReceipt: { visibility: { surface: 'antigravity-subagent', inspectRef: childId }, hostSpawnReceipt: spawned.hostSpawnReceipt },
    });
    await new Promise(r => setTimeout(r, 30));
    const listCallErr = { step_index: 7, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'manage_subagents', args: { Action: '"list"' } }] };
    const listOutErr = { step_index: 8, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: `You have 1 active subagent(s): ${JSON.stringify([{ conversationId: childId, state: 'errored', stateDetail: 'RESOURCE_EXHAUSTED (code 429)' }])}` };
    await writeFile(parentTranscript, `${JSON.stringify(listCallErr)}\n${JSON.stringify(listOutErr)}\n`, { flag: 'a', encoding: 'utf8' });
    const erroredObserved = await erroredInspectPromise;
    assert.equal(erroredObserved.status, 'failed');
  } finally {
    await rm(workRoot, { recursive: true, force: true });
    await rm(harnessDataRoot, { recursive: true, force: true });
  }
});

test('pre-request duplicate list calls are ignored and wait_subagent tracks tasks/*.log activity', async () => {
  const workRoot = await makeTempRoot('ag-prereq-tasks-work');
  const harnessDataRoot = await makeTempRoot('ag-prereq-tasks-data');
  try {
    const parentId = 'conv-prereq-parent';
    const childId = 'conv-prereq-child';
    const parentLogs = resolve(workRoot, 'brain', parentId, '.system_generated', 'logs');
    const childBrain = resolve(workRoot, 'brain', childId, '.system_generated');
    await mkdir(parentLogs, { recursive: true });
    await mkdir(resolve(childBrain, 'logs'), { recursive: true });
    await mkdir(resolve(childBrain, 'tasks'), { recursive: true });
    const parentTranscript = resolve(parentLogs, 'transcript.jsonl');
    const childTranscript = resolve(childBrain, 'logs', 'transcript.jsonl');
    await writeFile(parentTranscript, '', 'utf8');
    await writeFile(childTranscript, '{"step_index":0}\n', 'utf8');
    const childUri = `file:///${childTranscript.replace(/\\/g, '/').replace(/^\/+/, '')}`;
    const makeReq = (id, tool, args, op, createdAt = '2026-12-20T13:23:41.711Z') => {
      const body = { protocolVersion: '1.0', kind: 'antigravity-visible-host-request', tool, arguments: args, sessionId: parentId, requestId: id, operation: op, createdAt };
      return { ...body, requestDigest: digestJson(body) };
    };
    const emitted = [];
    const exchange = createAntigravityTranscriptHostExchange({ controlRoot: repoRoot, dataRoot: harnessDataRoot, conversationId: parentId, transcriptPath: parentTranscript, expectedCwd: workRoot, output: { write: c => emitted.push(JSON.parse(c)) }, responseTimeoutMs: 5000, pollMs: 15, requestReminderMs: 5000 });
    // Two unsolicited pre-request manage_subagents(list) calls happen before the Host request exists.
    await writeFile(parentTranscript, [
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-20T13:20:37Z', tool_calls: [{ name: 'manage_subagents', args: { Action: '"list"' } }] },
      { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: '2026-12-20T13:20:41Z', content: 'You have 0 active subagent(s): []' },
      { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-20T13:22:30Z', tool_calls: [{ name: 'manage_subagents', args: { Action: '"list"' } }] },
      { step_index: 4, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: '2026-12-20T13:22:33Z', content: 'You have 0 active subagent(s): []' },
    ].map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');
    const listPromise = exchange.exchange(makeReq('host_req_after_unsolicited', 'manage_subagents', { Action: 'list' }, 'inspect', '2026-12-20T13:23:41.711Z'));
    await new Promise(r => setTimeout(r, 30));
    await writeFile(parentTranscript, [
      { step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-20T13:23:41Z', tool_calls: [{ name: 'manage_subagents', args: { Action: '"list"' } }] },
      { step_index: 6, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: '2026-12-20T13:23:42Z', content: `You have 1 active subagent(s): ${JSON.stringify([{ conversationId: childId, state: 'waiting_for_dependents' }])}` },
    ].map(r => JSON.stringify(r)).join('\n') + '\n', { flag: 'a', encoding: 'utf8' });
    const listRes = await listPromise;
    assert.equal(listRes.agents[0].conversationId, childId);

    // Silent child transcript + growing tasks/*.log -> wait_subagent reports subagentActive: true.
    const waitPromise = exchange.exchange(makeReq('host_req_wait_tasklog', 'wait_subagent', { conversationId: childId, timeoutMs: 80, transcriptUri: childUri }, 'wait'));
    await new Promise(r => setTimeout(r, 20));
    await writeFile(resolve(childBrain, 'tasks', 'task-1.log'), 'cargo test progress...\n', 'utf8');
    const waitRes = await waitPromise;
    assert.equal(waitRes.timed_out, true);
    assert.equal(waitRes.subagentActive, true);

    // Oversized >48KB send_message truncated in parent <SYSTEM_MESSAGE> recovers full payload from child transcript_full.jsonl (real single-encoded raw JSON string in args.Message).
    const bigJson = JSON.stringify({ status: 'completed', summary: 'S'.repeat(50000), changedFiles: [] });
    await writeFile(resolve(childBrain, 'logs', 'transcript_full.jsonl'), [
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'send_message', args: { Recipient: JSON.stringify(parentId), Message: bigJson } }] },
      { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: `Message sent to "${parentId}".` },
    ].map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');
    await writeFile(childTranscript, JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', truncated_fields: ['tool_calls'] }) + '\n' + JSON.stringify({ step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'sent' }) + '\n', 'utf8');
    const truncatedSys = `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-21T13:19:55Z sender=${childId} priority=MESSAGE_PRIORITY_HIGH content=${bigJson.slice(0, 48000)}\n<truncated 2055 bytes>\n\nNOTE: The output was truncated because it was too long.`;
    await writeFile(parentTranscript, JSON.stringify({ step_index: 7, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: truncatedSys }) + '\n', { flag: 'a', encoding: 'utf8' });
    const bigReq = makeReq('host_request_wait_big', 'wait_subagent', { conversationId: childId, timeoutMs: 200, transcriptUri: childUri }, 'wait');
    const bigRes = await exchange.exchange(bigReq);
    assert.equal(bigRes.timed_out, false);
    assert.equal(bigRes.message, bigJson);
    const hist = await readAntigravityTranscriptObservation({ controlRoot: repoRoot, dataRoot: harnessDataRoot, sessionId: parentId, expectedCwd: workRoot, observationRequestDigest: bigReq.requestDigest, agentId: childId, transcriptPath: parentTranscript });
    assert.equal(hist.result.summary.length, 50000);
  } finally {
    await rm(workRoot, { recursive: true, force: true });
    await rm(harnessDataRoot, { recursive: true, force: true });
  }
});

test('Antigravity PreInvocation deduplicates handled user step before checking stale H4 development bindings', async () => {
  const workRoot = await makeTempRoot('ag-hook-dedup-work');
  const dataRoot = await makeTempRoot('ag-hook-dedup-data');
  try {
    const projectRoot = resolve(workRoot, 'proj');
    const transcriptPath = resolve(workRoot, 'transcript.jsonl');
    const bindingsDir = resolve(dataRoot, '.plugin-data');
    const sessionDir = resolve(dataRoot, 'host-bridge', 'antigravity-sessions');
    await mkdir(projectRoot, { recursive: true });
    await mkdir(bindingsDir, { recursive: true });
    await mkdir(sessionDir, { recursive: true });
    const commandText = 'h:local demo implement V1.0.0';
    await writeFile(transcriptPath, `${JSON.stringify({ step_index: 42, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: commandText })}\n`, 'utf8');
    // Write an intentionally stale/invalid binding release digest to simulate H4/stale drift after the step was handled.
    await writeFile(resolve(bindingsDir, 'bindings.json'), JSON.stringify({
      harness: {
        controlRoot: repoRoot,
        entrypoint: resolve(repoRoot, 'bin', 'agent-harness.mjs'),
        dataRoot,
        release: { mode: 'source-link', version: '1.0.0', artifactDigest: '0'.repeat(64), developmentManifest: resolve(dataRoot, 'missing-manifest.json') },
      },
      projects: { demo: { projectId: 'demo', workspaceRoot: projectRoot } },
    }), 'utf8');
    await writeFile(resolve(sessionDir, 'conv-dedup-1.json'), JSON.stringify({
      conversationId: 'conv-dedup-1',
      lastHandledUserStepIndex: 42,
      lastHandledUserPromptDigest: sha256(commandText),
    }), 'utf8');

    const hookResult = await handleAntigravityLocalSourceHook({
      hookEventName: 'PreInvocation',
      invocationNum: 0,
      lastUserInput: commandText,
      cwd: projectRoot,
      conversationId: 'conv-dedup-1',
      transcriptPath,
    }, { bindingsDir });
    assert.deepEqual(hookResult, {});
  } finally {
    await rm(workRoot, { recursive: true, force: true });
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('Antigravity PreInvocation re-handles retried USER_INPUT with same step_index when created_at differs', async () => {
  const workRoot = await makeTempRoot('ag-hook-retry-work');
  const dataRoot = await makeTempRoot('ag-hook-retry-data');
  try {
    const projectRoot = resolve(workRoot, 'proj');
    const transcriptPath = resolve(workRoot, 'transcript.jsonl');
    const bindingsDir = resolve(dataRoot, '.plugin-data');
    const sessionDir = resolve(dataRoot, 'host-bridge', 'antigravity-sessions');
    await mkdir(projectRoot, { recursive: true });
    await mkdir(bindingsDir, { recursive: true });
    await mkdir(sessionDir, { recursive: true });
    const commandText = 'h:local demo plan V1.0.0';
    // Same step_index and prompt text, newer created_at (model switch / retried turn).
    await writeFile(transcriptPath, `${JSON.stringify({ step_index: 174, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-12-31T13:29:36Z', content: commandText })}\n`, 'utf8');
    await writeFile(resolve(bindingsDir, 'bindings.json'), JSON.stringify({
      harness: {
        controlRoot: repoRoot,
        entrypoint: resolve(repoRoot, 'bin', 'agent-harness.mjs'),
        dataRoot,
        release: { mode: 'source-link', version: '1.0.0', artifactDigest: '0'.repeat(64), developmentManifest: resolve(dataRoot, 'missing-manifest.json') },
      },
      projects: { demo: { projectId: 'demo', workspaceRoot: projectRoot } },
    }), 'utf8');
    await writeFile(resolve(sessionDir, 'conv-retry-1.json'), JSON.stringify({
      conversationId: 'conv-retry-1',
      lastHandledUserStepIndex: 174,
      lastHandledUserPromptDigest: sha256(commandText),
      lastHandledUserCreatedAt: '2026-12-31T13:29:22Z',
    }), 'utf8');

    const hookResult = await handleAntigravityLocalSourceHook({
      hookEventName: 'PreInvocation',
      invocationNum: 0,
      lastUserInput: commandText,
      cwd: projectRoot,
      conversationId: 'conv-retry-1',
      transcriptPath,
    }, { bindingsDir });
    // Because created_at differs, dedup must NOT silently return {}.
    assert.notDeepEqual(hookResult, {});
  } finally {
    await rm(workRoot, { recursive: true, force: true });
    await rm(dataRoot, { recursive: true, force: true });
  }
});
