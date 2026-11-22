import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { createCodexUserCommandHost } from '../integrations/codex/agent-harness-codex/lib/codex-user-command.mjs';
import { createLifecycleCommandBoundary, createHarness } from '../src/index.mjs';
import { harnessProjectRoot, harnessTemporaryRoot, writeDevelopmentSourceManifest } from '../src/index.mjs';
import { digestJson } from '../src/common/canonical.mjs';
import { resolveCommandIntent } from '../src/platform/extensions/command-contract.mjs';
import { deliveryLifecycleCommandManifest } from '../src/flows/delivery-lifecycle/commands.mjs';
import { configureBindings } from '../integrations/codex/agent-harness-codex/scripts/configure-bindings.mjs';
import { handleLocalSourceHook, renderLocalSourceHooks } from '../integrations/codex/agent-harness-codex/hooks/local-source-hook.mjs';
import { resolveProbeSessionId, runLocalSourceHostProbe } from '../integrations/codex/agent-harness-codex/scripts/local-source-host-probe.mjs';
import { createLocalSourceLifecycleCommand } from '../integrations/codex/agent-harness-codex/scripts/local-source-lifecycle-intent.mjs';
import { decodeVisibleLifecycleIntent } from '../integrations/codex/agent-harness-codex/lib/visible-lifecycle-intent.mjs';
import { resolveVisibleLifecycleIntentArgument } from '../integrations/codex/agent-harness-codex/lib/visible-lifecycle-intent-reference.mjs';
import { monitorVisibleCoordination } from '../integrations/codex/agent-harness-codex/lib/visible-coordination-monitor.mjs';


test('source-linked project hooks route native tool evidence without a packaged plugin binding', async t => {
  const controlRoot = harnessProjectRoot();
  const parent = resolve(harnessTemporaryRoot(), 'local-source-hook-tests');
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(resolve(parent, 'case-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectRoot = resolve(root, 'consumer');
  const dataRoot = resolve(root, 'data');
  const pluginRoot = resolve(dataRoot, 'development', 'local-codex');
  await mkdir(resolve(projectRoot, '.git'), { recursive: true });
  await writeFile(resolve(projectRoot, 'README.md'), 'local source hook fixture\n');
  const configPath = resolve(projectRoot, 'harness.json');
  await writeFile(configPath, JSON.stringify({
    schemaVersion: '1.0', kind: 'agent-harness-project',
    extensions: [
      { id: 'delivery-lifecycle-profile', version: '1.0.0', module: 'agent-harness/consumers/delivery-lifecycle' },
      { id: 'codex-runtime', version: '1.0.0', module: 'agent-harness/extensions/codex-runtime' },
    ],
    project: { generatorExtensionId: 'delivery-lifecycle-profile', input: { gateRecipes: [] } },
    binding: { alias: 'local-debug', projectId: 'local-debug-fixture', profileId: 'delivery-lifecycle', extensionId: 'delivery-lifecycle-profile', workspaceRoot: '.' },
  }));
  const source = await writeDevelopmentSourceManifest({ bindingId: 'local-debug', sourceRoot: controlRoot, controlRoot, dataRoot, configPath, projectRoot });
  const configured = await configureBindings({ pluginRoot, controlRoot, entrypoint: 'bin/agent-harness.mjs', dataRoot, projectSpecs: [`local-debug|local-debug-fixture|delivery-lifecycle|delivery-lifecycle-profile|${projectRoot}`], workflowSpecs: [`local-debug|delivery-lifecycle|1.0.0|${'a'.repeat(64)}|delivery-lifecycle|delivery-lifecycle-profile`], developmentManifest: source.file });
  const bindingsDir = resolve(pluginRoot, '.plugin-data');
  const hooks = await renderLocalSourceHooks({ bindingsDir });
  assert.equal(hooks.hooks.PostToolUse, undefined);
  assert.match(hooks.hooks.UserPromptSubmit[0].hooks[0].command, /local-source-hook\.mjs/);
  assert.equal(hooks.hooks.UserPromptSubmit[0].hooks[0].timeout, 120);
  assert.equal(hooks.hooks.UserPromptSubmit[0].hooks[0].additionalContextLimit, 8000);
  assert.equal(hooks.hooks.Stop[0].hooks[0].command, hooks.hooks.UserPromptSubmit[0].hooks[0].command);
  const commandEvent = { hook_event_name: 'UserPromptSubmit', prompt: 'h:local local-debug implement fixture-v1',
    cwd: projectRoot, session_id: 'local-source-session', turn_id: 'implement-turn' };
  const { hookSpecificOutput } = await handleLocalSourceHook(commandEvent, { bindingsDir });
  const monitorIntent = await resolveVisibleLifecycleIntentArgument(JSON.parse(hookSpecificOutput.additionalContext.split('解析结果：').at(-1)).coordinationIntent);
  const stopEvent = { ...commandEvent, hook_event_name: 'Stop' };
  const stop = (overrides = {}) => handleLocalSourceHook({ ...stopEvent, ...overrides }, { bindingsDir });
  assert.deepEqual(await stop(), {});
  await assert.rejects(monitorVisibleCoordination(monitorIntent, async () => {
    const continuation = await stop();
    assert.equal(continuation.decision, 'block');
    assert.match(continuation.reason, new RegExp(monitorIntent.commandId));
    assert.deepEqual(await stop({ turn_id: 'unrelated-turn' }), {});
    assert.deepEqual(await stop({ session_id: 'unrelated-session' }), {});
    assert.deepEqual(await stop({ cwd: dataRoot }), {});
    assert.deepEqual(await stop({ stop_hook_active: true }), {});
    throw new Error('coordinator exit');
  }), /coordinator exit/);
  assert.deepEqual(await stop(), {});
  if (process.platform === 'win32') {
    const command = hooks.hooks.UserPromptSubmit[0].hooks[0].commandWindows;
    assert.match(command, /^& "/);
    const result = await new Promise((resolveRun, rejectRun) => {
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { cwd: projectRoot, windowsHide: true });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.stderr.on('data', chunk => { stderr += chunk; });
      child.on('error', rejectRun);
      child.on('close', code => resolveRun({ code, stdout, stderr }));
      child.stdin.end(JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt: 'h:local where local-debug', cwd: projectRoot, session_id: 'local-source-session' }));
    });
    assert.equal(result.code, 0, result.stderr);
    assert.match(JSON.parse(result.stdout).hookSpecificOutput.additionalContext, /h:where/);
  }
  assert.equal(JSON.parse(await readFile(configured.bindingFile, 'utf8')).harness.release.mode, 'source-link');
  assert.equal(resolveProbeSessionId({ environmentSessionId: 'local-source-session' }), 'local-source-session');
  assert.throws(() => resolveProbeSessionId({ explicitSessionId: 'other-session', environmentSessionId: 'local-source-session' }), { code: 'LOCAL_SOURCE_HOST_PROBE_SESSION_MISMATCH' });
  const localCommand = await createLocalSourceLifecycleCommand({ bindingsDir, alias: 'local-debug', action: 'quality', target: 'fixture-v1', sessionId: 'local-source-session' });
  const localIntent = decodeVisibleLifecycleIntent(localCommand.coordinationIntent);
  assert.equal(localIntent.command.action, 'quality');
  assert.equal(localIntent.command.target, 'fixture-v1');
  assert.equal(localIntent.codexSessionId, 'local-source-session');
  assert.equal(localIntent.project.projectId, 'local-debug-fixture');
  const repairCommand = await createLocalSourceLifecycleCommand({ bindingsDir, alias: 'local-debug', action: 'quality', target: 'fixture-v1', arguments: ['repair-known'], sessionId: 'local-source-session' });
  assert.deepEqual(decodeVisibleLifecycleIntent(repairCommand.coordinationIntent).command.arguments, ['repair-known']);
  const { stdout: cliOutput } = await promisify(execFile)(process.execPath, [resolve(controlRoot, 'integrations', 'codex', 'agent-harness-codex', 'scripts', 'local-source-lifecycle-intent.mjs'), '--bindings-dir', bindingsDir, '--alias', 'local-debug', '--action', 'quality', '--target', 'fixture-v1', '--preset', 'repair-known'], { cwd: projectRoot, env: { ...process.env, CODEX_SESSION_ID: 'local-source-session' } });
  assert.deepEqual(decodeVisibleLifecycleIntent(JSON.parse(cliOutput).coordinationIntent).command.arguments, ['repair-known']);
  await assert.rejects(() => createLocalSourceLifecycleCommand({ bindingsDir, alias: 'unknown', action: 'quality', target: 'fixture-v1', sessionId: 'local-source-session' }), { code: 'LOCAL_SOURCE_PROJECT_ALIAS_UNKNOWN' });
  const routed = await handleLocalSourceHook({ hook_event_name: 'UserPromptSubmit', prompt: 'h:local local-debug quality fixture-v1', cwd: projectRoot, session_id: 'local-source-session' }, { bindingsDir });
  assert.match(routed.hookSpecificOutput.additionalContext, /本地源码 Coordinator/);
  const pasted = await handleLocalSourceHook({ hook_event_name: 'UserPromptSubmit', prompt: '  h:local local-debug quality fixture-v1\r\n', cwd: projectRoot, session_id: 'local-source-session' }, { bindingsDir });
  assert.equal(pasted.decision, undefined);
  assert.match(pasted.hookSpecificOutput.additionalContext, /本地源码 Coordinator/);
  const multiline = await handleLocalSourceHook({ hook_event_name: 'UserPromptSubmit', prompt: 'h:local local-debug quality\nfixture-v1', cwd: projectRoot, session_id: 'local-source-session' }, { bindingsDir });
  assert.equal(multiline.decision, 'block');
  assert.match(multiline.reason, /LOCAL_SOURCE_COMMAND_INVALID/);
  const routedIntent = JSON.parse(routed.hookSpecificOutput.additionalContext.split('解析结果：').at(-1));
  assert.match(routedIntent.coordinationIntent, /^ref\./);
  assert.ok(routedIntent.coordinationIntent.length < 512);
  const routedEnvelope = await resolveVisibleLifecycleIntentArgument(routedIntent.coordinationIntent);
  assert.equal(routedEnvelope.admissionPolicy, 'native-current-command/1');
  assert.equal(routedEnvelope.expiresAt, undefined);
  // Real Hook -> reference -> native SQLite/rollout proof -> early admission ->
  // prepared Harness. No test binding callback and no business Run or Agent.
  const codexHome = resolve(root, 'native-host'), sessionId = routedEnvelope.codexSessionId;
  await mkdir(resolve(codexHome, 'sessions'), { recursive: true });
  const rollout = resolve(codexHome, 'sessions', `rollout-${sessionId}.jsonl`);
  await writeFile(rollout, JSON.stringify({ timestamp: routedEnvelope.createdAt, ordinal: 1,
    type: 'event_msg', payload: { type: 'user_message', message: 'h:local local-debug quality fixture-v1' } }) + '\n');
  const db = new DatabaseSync(resolve(codexHome, 'state_5.sqlite'));
  db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL, cwd TEXT NOT NULL, cli_version TEXT NOT NULL)');
  db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?)').run(sessionId, rollout, projectRoot, 'fixture'); db.close();
  const host = createCodexUserCommandHost({ intent: routedEnvelope, codexHome });
  const boundary = createLifecycleCommandBoundary({ root: dataRoot, host }), oldClock = Date.now;
  Date.now = () => oldClock() + 2 * 60 * 60 * 1000;
  try {
    await boundary.run({ commandId: routedEnvelope.commandId }, async () => {
      const prepared = await createHarness({ controlRoot, dataRoot, initializeStorage: false, strictProjectIdentity: false,
        releaseIdentity: { ...source.manifest.release, verified: true, development: true }, lifecycleCommandBoundary: boundary });
      await prepared.assertCurrentCommandPlan({ project: { id: routedEnvelope.project.projectId }, intent: routedEnvelope.command,
        extension: { id: routedEnvelope.project.extensionId }, workflow: { id: routedEnvelope.project.workflowId }, harness: {},
        planDigest: 'isolated-native-admission', run: { runId: 'isolated-native-admission', profileId: routedEnvelope.project.profileId,
          executionWorkspaceRoot: projectRoot, features: [] } });
      assert.deepEqual(await prepared.authorityStore.list(routedEnvelope.project.projectId), []);
    });
    await assert.rejects(boundary.run({ commandId: routedEnvelope.commandId }, async () => {}), { code: 'USER_COMMAND_ALREADY_CONSUMED' });
  } finally { Date.now = oldClock; }
  const qualityCommand = (await resolveVisibleLifecycleIntentArgument(routedIntent.coordinationIntent)).command;
  assert.equal(qualityCommand.target, 'fixture-v1');
  assert.equal(resolveCommandIntent(deliveryLifecycleCommandManifest, qualityCommand).sourcePolicy, 'review-and-repair');
  const implementation = await handleLocalSourceHook({ hook_event_name: 'UserPromptSubmit', prompt: 'h:local local-debug implement fixture-v1', cwd: projectRoot, session_id: 'local-source-session' }, { bindingsDir });
  assert.equal(implementation.decision, undefined);
  const implementationIntent = JSON.parse(implementation.hookSpecificOutput.additionalContext.split('解析结果：').at(-1));
  const implementationCommand = (await resolveVisibleLifecycleIntentArgument(implementationIntent.coordinationIntent)).command;
  assert.deepEqual(implementationCommand, { action: 'implement', target: 'fixture-v1', arguments: [] });
  assert.equal(resolveCommandIntent(deliveryLifecycleCommandManifest, implementationCommand).scope, 'implementation..quality');
  for (const [preset, expectedPolicy] of [
    ['repair-known', 'repair'],
    ['closeout', 'read-only'],
    ['release-exhaustive', 'review-and-repair'],
    ['review-only', 'read-only'],
    ['recheck', 'read-only'],
  ]) {
    const response = await handleLocalSourceHook({ hook_event_name: 'UserPromptSubmit', prompt: `h:local local-debug quality fixture-v1 ${preset}`, cwd: projectRoot, session_id: 'local-source-session' }, { bindingsDir });
    assert.equal(response.decision, undefined, `${preset} must produce a trusted intent`);
    const envelope = JSON.parse(response.hookSpecificOutput.additionalContext.split('解析结果：').at(-1));
    const command = (await resolveVisibleLifecycleIntentArgument(envelope.coordinationIntent)).command;
    assert.deepEqual(command.arguments, [preset]);
    const resolved = resolveCommandIntent(deliveryLifecycleCommandManifest, command);
    assert.equal(resolved.preset, preset);
    assert.equal(resolved.sourcePolicy, expectedPolicy);
  }
  const unknownAlias = await handleLocalSourceHook({ hook_event_name: 'UserPromptSubmit', prompt: 'h:local unknown quality fixture-v1', cwd: projectRoot, session_id: 'local-source-session' }, { bindingsDir });
  assert.equal(unknownAlias.decision, 'block');
  assert.match(unknownAlias.reason, /LOCAL_SOURCE_COMMAND_INTENT_MISSING/);
  assert.match(unknownAlias.reason, /P2/);
  assert.match(unknownAlias.reason, /restore-trusted-binding-then-retry-command/);
  const malformed = await handleLocalSourceHook({ hook_event_name: 'UserPromptSubmit', prompt: 'h:local local-debug quality', cwd: projectRoot, session_id: 'local-source-session' }, { bindingsDir });
  assert.equal(malformed.decision, 'block');
  assert.deepEqual(await handleLocalSourceHook({ hook_event_name: 'UserPromptSubmit', prompt: 'h:local-debug quality fixture-v1', cwd: projectRoot, session_id: 'local-source-session' }, { bindingsDir }), {});
  assert.deepEqual(await handleLocalSourceHook({ hook_event_name: 'UserPromptSubmit', prompt: 'ordinary request', cwd: projectRoot, session_id: 'local-source-session' }, { bindingsDir }), {});

  const output = new PassThrough();
  const probe = runLocalSourceHostProbe({ bindingsDir, sessionId: 'local-source-session', output, responseTimeoutMs: 1000, transport: 'hook' });
  const [chunk] = await once(output, 'data');
  const request = JSON.parse(chunk.toString());
  assert.equal(request.tool, 'collaboration.list_agents');
  assert.deepEqual(request.arguments, {});
  assert.deepEqual(await handleLocalSourceHook({ hook_event_name: 'PostToolUse', tool_name: 'list_agents', tool_use_id: 'native-tool-local-source', tool_input: {}, tool_response: { agents: [] }, session_id: 'local-source-session', turn_id: 'local-source-turn' }, { bindingsDir }), {});
  const result = await probe;
  assert.equal(result.ok, true);
  assert.equal(result.requestId, request.requestId);
  assert.equal(result.agentCount, 0);

  // Model Host/tool dispatch latency without a minute-long wall-clock test.
  const wallClock = Date.now();
  let elapsed = 0;
  const clock = t.mock.method(Date, 'now', () => wallClock + elapsed);
  try {
    const delayedOutput = new PassThrough();
    const delayedProbe = runLocalSourceHostProbe({ bindingsDir, sessionId: 'local-source-session', output: delayedOutput, transport: 'hook' });
    const [delayedChunk] = await once(delayedOutput, 'data');
    const delayedRequest = JSON.parse(delayedChunk.toString());
    elapsed = 120001;
    await handleLocalSourceHook({ hook_event_name: 'PostToolUse', tool_name: 'list_agents', tool_use_id: 'native-tool-delayed-probe', tool_input: {}, tool_response: { agents: [] }, session_id: 'local-source-session', turn_id: 'local-source-turn' }, { bindingsDir });
    const delayedResult = await delayedProbe;
    assert.equal(delayedResult.ok, true);
    assert.equal(delayedResult.requestId, delayedRequest.requestId);

    elapsed = 0;
    const missingOutput = new PassThrough();
    const missingProbe = runLocalSourceHostProbe({ bindingsDir, sessionId: 'local-source-session', output: missingOutput, transport: 'hook' });
    const timedOut = assert.rejects(missingProbe, { code: 'CODEX_HOST_HOOK_RESPONSE_TIMEOUT' });
    await once(missingOutput, 'data');
    elapsed = 1800001;
    await timedOut;
  } finally { clock.mock.restore(); }

  const staleManifest = JSON.parse(await readFile(source.file, 'utf8'));
  const changedPath = 'integrations/codex/agent-harness-codex/hooks/local-source-hook.mjs';
  staleManifest.files.find(item => item.path === changedPath).sha256 = '0'.repeat(64);
  staleManifest.sourceIdentity.runtimeFiles.find(item => item.path === changedPath).sha256 = '0'.repeat(64);
  staleManifest.sourceIdentity.runtimeDigest = digestJson(staleManifest.sourceIdentity.runtimeFiles);
  staleManifest.sourceIdentity.sourceDigest = digestJson(staleManifest.files);
  staleManifest.release.artifactDigest = staleManifest.sourceIdentity.runtimeDigest;
  const unsigned = { ...staleManifest };
  delete unsigned.manifestDigest;
  staleManifest.manifestDigest = digestJson(unsigned);
  await writeFile(source.file, JSON.stringify(staleManifest));
  const staleBinding = JSON.parse(await readFile(configured.bindingFile, 'utf8'));
  staleBinding.harness.release.artifactDigest = staleManifest.release.artifactDigest;
  await writeFile(configured.bindingFile, JSON.stringify(staleBinding));
  const staleResponse = await handleLocalSourceHook({ hook_event_name: 'UserPromptSubmit', prompt: 'h:local local-debug quality fixture-v1', cwd: projectRoot, session_id: 'local-source-session' }, { bindingsDir });
  assert.equal(staleResponse.decision, 'block');
  assert.match(staleResponse.reason, /LOCAL_SOURCE_HOOK_CWD_MISMATCH/);
  assert.doesNotMatch(staleResponse.reason, /coordinationIntent/);

  const previousCwd = process.cwd();
  let synced;
  try {
    process.chdir(projectRoot);
    synced = await handleLocalSourceHook({ hook_event_name: 'UserPromptSubmit', prompt: 'h:local local-debug quality fixture-v1', cwd: projectRoot, session_id: 'local-source-session' }, { bindingsDir });
  } finally { process.chdir(previousCwd); }
  assert.match(synced.hookSpecificOutput.additionalContext, /已自动同步（H3/);
  const syncedIntent = JSON.parse(synced.hookSpecificOutput.additionalContext.split('解析结果：').at(-1));
  assert.equal((await resolveVisibleLifecycleIntentArgument(syncedIntent.coordinationIntent)).command.target, 'fixture-v1');
  assert.notEqual(JSON.parse(await readFile(source.file, 'utf8')).release.artifactDigest, staleManifest.release.artifactDigest);

  const mismatchedBinding = JSON.parse(await readFile(configured.bindingFile, 'utf8'));
  mismatchedBinding.harness.release.artifactDigest = '0'.repeat(64);
  await writeFile(configured.bindingFile, JSON.stringify(mismatchedBinding));
  let rebound;
  try {
    process.chdir(projectRoot);
    rebound = await handleLocalSourceHook({ hook_event_name: 'UserPromptSubmit', prompt: 'h:local local-debug quality fixture-v1', cwd: projectRoot, session_id: 'local-source-session' }, { bindingsDir });
  } finally { process.chdir(previousCwd); }
  assert.match(rebound.hookSpecificOutput.additionalContext, /已自动同步（无源码差异/);
  assert.match(rebound.hookSpecificOutput.additionalContext, /coordinationIntent/);

  const h4Manifest = JSON.parse(await readFile(source.file, 'utf8'));
  const h4Path = 'src/kernel/kernel.mjs';
  h4Manifest.files.find(item => item.path === h4Path).sha256 = '0'.repeat(64);
  h4Manifest.sourceIdentity.runtimeFiles.find(item => item.path === h4Path).sha256 = '0'.repeat(64);
  h4Manifest.sourceIdentity.runtimeDigest = digestJson(h4Manifest.sourceIdentity.runtimeFiles);
  h4Manifest.sourceIdentity.sourceDigest = digestJson(h4Manifest.files);
  h4Manifest.release.artifactDigest = h4Manifest.sourceIdentity.runtimeDigest;
  const h4Unsigned = { ...h4Manifest };
  delete h4Unsigned.manifestDigest;
  h4Manifest.manifestDigest = digestJson(h4Unsigned);
  await writeFile(source.file, JSON.stringify(h4Manifest));
  const h4Binding = JSON.parse(await readFile(configured.bindingFile, 'utf8'));
  h4Binding.harness.release.artifactDigest = h4Manifest.release.artifactDigest;
  await writeFile(configured.bindingFile, JSON.stringify(h4Binding));
  let h4Response;
  try {
    process.chdir(projectRoot);
    h4Response = await handleLocalSourceHook({ hook_event_name: 'UserPromptSubmit', prompt: 'h:local local-debug quality fixture-v1', cwd: projectRoot, session_id: 'local-source-session' }, { bindingsDir });
  } finally { process.chdir(previousCwd); }
  assert.equal(h4Response.decision, 'block');
  assert.match(h4Response.reason, /H4，不能自动同步/);
  assert.match(h4Response.reason, /review-migration-or-release-plan/);
  assert.doesNotMatch(h4Response.reason, /coordinationIntent/);
  assert.equal(JSON.parse(await readFile(source.file, 'utf8')).manifestDigest, h4Manifest.manifestDigest);
});
