#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { syncDevelopmentSource } from '../../../src/interfaces/cli/local-development-sync.mjs';
import { classifyLocalIncident } from '../../../src/application/local-incident.mjs';
import { parsePseudoCommand, resolveGitWorkspaceIdentity } from '../../codex/agent-harness-codex/hooks/pseudo-command-router.mjs';
import { validateAntigravityReleaseBinding } from '../lib/active-release-binding.mjs';
import { createAntigravityLifecycleIntent, encodeAntigravityLifecycleIntent, storeAntigravityLifecycleIntentReference } from '../lib/antigravity-lifecycle-intent.mjs';
import { loadAntigravityTranscriptRecords, recordAntigravitySession } from '../lib/antigravity-transcript-host-exchange.mjs';
import { sha256 } from '../../../src/common/canonical.mjs';
import { selectLocalSourceBindingsDir } from './local-source-route.mjs';

const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const samePath = (left, right) => process.platform === 'win32'
  ? resolve(left).toLowerCase() === resolve(right).toLowerCase()
  : resolve(left) === resolve(right);
const inside = (parent, child) => {
  const path = relative(resolve(parent), resolve(child));
  return path === '' || (!path.startsWith('..') && !isAbsolute(path));
};
const tokenPattern = /^[a-z][a-z0-9-]{0,31}$/;
const integrationRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sourceRoot = resolve(integrationRoot, '..', '..');
const staleBindingCodes = new Set(['HARNESS_SOURCE_IDENTITY_CHANGED', 'SOURCE_LINK_RELEASE_STALE']);

const injectSystemMessage = text => ({
  injectSteps: [{ systemMessage: { systemMessage: text } }],
});

const blockInvocation = (code, detail) => {
  const incident = classifyLocalIncident({ error: code, phase: 'hook' });
  return {
    injectSteps: [{
      errorMessage: {
        userMessage: `Agent Harness 本地命令已阻断（${code}，${incident.severity}，${incident.severityStatus}）：${detail} 处置：${incident.disposition}；后续：${incident.continuation}。故障 ID：${incident.incidentId}`,
      },
    }],
    terminationBehavior: 'terminate',
  };
};

const loadAntigravityBindings = async bindingsDir => {
  if (!isAbsolute(bindingsDir ?? '')) fail('LOCAL_SOURCE_HOOK_BINDINGS_REQUIRED', 'Antigravity local source Hook requires an absolute bindings directory.');
  const file = resolve(bindingsDir, 'bindings.json');
  const input = JSON.parse(await readFile(file, 'utf8'));
  const harness = input?.harness;
  if (!harness || !isAbsolute(harness.controlRoot ?? '') || !isAbsolute(harness.entrypoint ?? '') || !isAbsolute(harness.dataRoot ?? '')) {
    fail('LOCAL_SOURCE_HOOK_BINDING_INVALID', `Antigravity bindings file requires absolute roots: ${file}`);
  }
  const active = await validateAntigravityReleaseBinding({
    controlRoot: harness.controlRoot,
    dataRoot: harness.dataRoot,
    entrypoint: harness.entrypoint,
    declaredRelease: harness.release,
  });
  if (!inside(harness.controlRoot, bindingsDir) || !samePath(active.coordinatorEntrypoint, resolve(integrationRoot, 'scripts', 'antigravity-lifecycle-coordinator.mjs'))) {
    fail('LOCAL_SOURCE_HOOK_IDENTITY_MISMATCH', 'Antigravity Hook and binding refer to different source or control roots.');
  }
  return {
    source: file,
    harness: {
      controlRoot: resolve(harness.controlRoot),
      entrypoint: resolve(harness.entrypoint),
      coordinatorEntrypoint: active.coordinatorEntrypoint,
      hostExchangeModule: active.hostExchangeModule,
      dataRoot: resolve(harness.dataRoot),
      ...(harness.memoryRoot ? { memoryRoot: resolve(harness.memoryRoot) } : {}),
      release: {
        mode: active.mode,
        version: active.version,
        artifactDigest: active.artifactDigest,
        channelArtifactDigest: active.channelArtifactDigest,
        generationId: active.generationId,
        pointerDigest: active.pointerDigest,
        developmentManifest: active.developmentManifest,
      },
    },
    projects: input.projects ?? {},
    workspaces: input.workspaces ?? {},
  };
};

const matchWorkspace = async (project, cwd) => {
  if (inside(project.workspaceRoot, cwd)) {
    return { kind: 'bound-root', executionWorkspaceRoot: project.workspaceRoot };
  }
  if (!project.workspaceIdentity) return null;
  const identity = await resolveGitWorkspaceIdentity(cwd);
  if (!identity || !samePath(identity.commonDir, project.workspaceIdentity.commonDir) || identity.subpath !== (project.workspaceIdentity.subpath ?? '')) return null;
  return { kind: 'linked-worktree', executionWorkspaceRoot: cwd };
};

const syncLocalSourceBinding = async ({ event, parsed, bindingsDir, forceRebind }) => {
  const cwd = resolve(event?.cwd ?? process.cwd());
  const declared = JSON.parse(await readFile(resolve(bindingsDir, 'bindings.json'), 'utf8'));
  const harness = declared?.harness;
  const manifestFile = harness?.release?.developmentManifest;
  const entrypoint = resolve(sourceRoot, 'bin', 'agent-harness.mjs');
  if (harness?.release?.mode !== 'source-link' || !isAbsolute(harness?.controlRoot ?? '') || !samePath(harness.controlRoot, sourceRoot)
    || !isAbsolute(harness?.dataRoot ?? '') || !inside(sourceRoot, harness.dataRoot) || !inside(harness.dataRoot, bindingsDir)
    || !isAbsolute(harness?.entrypoint ?? '') || !samePath(harness.entrypoint, entrypoint)
    || !isAbsolute(manifestFile ?? '') || !inside(harness.dataRoot, manifestFile)) {
    fail('LOCAL_SOURCE_AUTO_SYNC_BINDING_MISMATCH', 'Antigravity Hook binding does not identify this exact Harness source and control root.');
  }
  const aliases = Object.keys({ ...declared.projects, ...declared.workspaces });
  const alias = parsed.projectAlias ?? (aliases.length === 1 ? aliases[0] : null);
  const project = declared.projects?.[alias] ?? declared.workspaces?.[alias];
  if (!alias || !project || !isAbsolute(project.workspaceRoot ?? '') || !samePath(project.workspaceRoot, cwd)) {
    fail('LOCAL_SOURCE_AUTO_SYNC_PROJECT_MISMATCH', 'Automatic sync requires the selected alias in its exact registered project checkout.');
  }
  const result = await syncDevelopmentSource(manifestFile, { forceRebind, cwd });
  return { level: result.receipt?.level ?? null, receiptFile: result.receiptFile ?? null, continuation: result.continuation };
};

const checkPendingStop = async ({ event, bindingsDir }) => {
  if (event?.continuationActive || event?.fullyIdle === false || !event?.conversationId || !isAbsolute(bindingsDir ?? '')) return {};
  let bindings;
  try { bindings = await loadAntigravityBindings(bindingsDir); }
  catch { return {}; }
  const pendingRoot = resolve(bindings.harness.dataRoot, 'host-bridge', 'antigravity-pending');
  const receiptRoot = resolve(bindings.harness.dataRoot, 'host-bridge', 'antigravity-receipts');
  let names;
  try { names = await readdir(pendingRoot); }
  catch { return {}; }
  let receiptNames = [];
  try { receiptNames = await readdir(receiptRoot); }
  catch { /* ignore missing receipt directory */ }
  for (const name of names.filter(item => item.endsWith('.json'))) {
    try {
      const pending = JSON.parse(await readFile(resolve(pendingRoot, name), 'utf8'));
      const requestId = pending?.request?.requestId;
      const tool = pending?.request?.tool;
      const settled = typeof requestId === 'string' && receiptNames.some(file => file.startsWith(`${requestId}-`) && file.endsWith('.json'));
      // wait_subagent is polled internally by transcript exchange and has no native host tool to invoke.
      if (!settled && tool !== 'wait_subagent' && pending?.conversationId === event.conversationId && Date.parse(pending.expiresAt) > Date.now()) {
        return {
          decision: 'continue',
          reason: `Antigravity Agent Harness Coordinator 仍有未处理的原生宿主请求（${pending.request?.tool ?? 'tool'}，requestId=${requestId ?? 'unknown'}），请检查后台任务输出并执行对应原生工具。`,
        };
      }
    } catch { /* ignore stale or partially written files */ }
  }
  return {};
};

export const handleAntigravityLocalSourceHook = async (event, { bindingsDir } = {}) => {
  const hookEvent = event?.hookEventName;
  if (hookEvent === 'Stop') return checkPendingStop({ event, bindingsDir });
  if (hookEvent !== 'PreInvocation') return {};
  if ((event?.invocationNum ?? 0) !== 0) return {};

  const submitted = typeof event.lastUserInput === 'string' ? event.lastUserInput.trim() : '';
  if (!/^h:local(?:\s|$)/.test(submitted)) return {};

  const match = submitted.match(/^h:local[ \t]+(.+)$/);
  if (!match) return blockInvocation('LOCAL_SOURCE_COMMAND_INVALID', '命令语法为 h:local <项目别名> <动作> <目标> [预设]。');
  if (match[1].startsWith('init ')) return blockInvocation('LOCAL_SOURCE_INITIALIZATION_REQUIRED', '首次本地绑定请从项目 checkout 运行 agent-harness dev execute。');

  const prompt = `h:${match[1]}`;
  const parsed = parsePseudoCommand(prompt);
  if (!parsed || parsed.kind === 'invalid') return blockInvocation('LOCAL_SOURCE_COMMAND_INVALID', parsed?.error ?? '无法解析本地命令。');

  const defaultBindingsDir = bindingsDir;
  const cwd = resolve(event?.cwd ?? process.cwd());
  try { bindingsDir = await selectLocalSourceBindingsDir({ prompt: submitted, cwd, defaultBindingsDir }); }
  catch (error) { return blockInvocation(error?.code ?? 'LOCAL_SOURCE_ROUTE_FAILED', error.message); }

  let handledUserStepIndex = null;
  let handledUserPromptDigest = null;
  let handledUserCreatedAt = null;
  if (event?.conversationId && event?.transcriptPath) {
    try {
      const { records } = await loadAntigravityTranscriptRecords(event.transcriptPath);
      const latestUser = [...records].reverse().find(record => record?.type === 'USER_INPUT' && record?.source === 'USER_EXPLICIT');
      if (Number.isInteger(latestUser?.step_index)) {
        handledUserStepIndex = latestUser.step_index;
        handledUserPromptDigest = sha256(submitted);
        handledUserCreatedAt = typeof latestUser?.created_at === 'string' ? latestUser.created_at : null;
        if (isAbsolute(bindingsDir ?? '')) {
          try {
            const declared = JSON.parse(await readFile(resolve(bindingsDir, 'bindings.json'), 'utf8'));
            const dataRoot = declared?.harness?.dataRoot;
            if (isAbsolute(dataRoot ?? '')) {
              const existingSession = JSON.parse(await readFile(resolve(dataRoot, 'host-bridge', 'antigravity-sessions', `${event.conversationId}.json`), 'utf8'));
              const existingCreatedAt = typeof existingSession?.lastHandledUserCreatedAt === 'string' ? existingSession.lastHandledUserCreatedAt : null;
              if (existingSession?.lastHandledUserStepIndex === handledUserStepIndex
                && existingSession?.lastHandledUserPromptDigest === handledUserPromptDigest
                && existingCreatedAt === handledUserCreatedAt) {
                return {};
              }
            }
          } catch (error) {
            if (error?.code !== 'ENOENT') throw error;
          }
        }
      }
    } catch {
      /* Ignore unreadable or non-JSONL transcript during pre-hook evaluation; session binding still records path. */
    }
  }

  let bindings;
  let synchronized = null;
  try { bindings = await loadAntigravityBindings(bindingsDir); }
  catch (error) {
    if (!staleBindingCodes.has(error?.code)) return blockInvocation(error?.code ?? 'LOCAL_SOURCE_BINDING_UNAVAILABLE', error.message);
    try { synchronized = await syncLocalSourceBinding({ event, parsed, bindingsDir, forceRebind: error.code === 'SOURCE_LINK_RELEASE_STALE' }); }
    catch (syncError) { return blockInvocation(syncError?.code ?? 'LOCAL_SOURCE_AUTO_SYNC_FAILED', syncError.message); }
    try { bindings = await loadAntigravityBindings(bindingsDir); }
    catch (retryError) { return blockInvocation(retryError?.code ?? 'LOCAL_SOURCE_BINDING_UNAVAILABLE', retryError.message); }
  }

  if (event?.conversationId && event?.transcriptPath) {
    await recordAntigravitySession({
      controlRoot: bindings.harness.controlRoot,
      dataRoot: bindings.harness.dataRoot,
      conversationId: event.conversationId,
      transcriptPath: event.transcriptPath,
      artifactDirectoryPath: event.artifactDirectoryPath ?? null,
      cwd,
      ...(handledUserStepIndex !== null ? {
        lastHandledUserStepIndex: handledUserStepIndex,
        lastHandledUserPromptDigest: handledUserPromptDigest,
        lastHandledUserCreatedAt: handledUserCreatedAt,
      } : {}),
    });
  }

  if (parsed.kind === 'where') {
    const allBindings = { ...bindings.projects, ...bindings.workspaces };
    const projects = parsed.projectAlias ? { [parsed.projectAlias]: allBindings[parsed.projectAlias] } : allBindings;
    if (parsed.projectAlias && !projects[parsed.projectAlias]) {
      return injectSystemMessage(`Agent Harness 别名不存在：${parsed.projectAlias}。可用别名：${Object.keys(allBindings).join(', ')}。这是只读查询，不得启动 Harness。`);
    }
    const view = { harness: bindings.harness, projects, bindingSource: bindings.source };
    return injectSystemMessage(`这是 h:where 的只读结果，向用户清晰展示以下已配置绑定：${JSON.stringify(view)}`);
  }

  const project = bindings.projects[parsed.projectAlias] ?? bindings.workspaces[parsed.projectAlias];
  if (!project) {
    return blockInvocation('LOCAL_SOURCE_PROJECT_UNKNOWN', `项目别名不存在：${parsed.projectAlias}。可用别名：${Object.keys({ ...bindings.projects, ...bindings.workspaces }).join(', ')}`);
  }
  if (parsed.kind === 'flows') {
    return injectSystemMessage(`这是 h:flows 的只读结果：${JSON.stringify({ projectAlias: parsed.projectAlias, projectId: project.projectId, workflows: project.workflows })}`);
  }

  const workflows = project.workflows ?? [];
  const selectedWorkflow = parsed.workflowId ? workflows.find(w => w.id === parsed.workflowId) : workflows.length === 1 ? workflows[0] : null;
  if (parsed.workflowId && !selectedWorkflow) return blockInvocation('LOCAL_SOURCE_WORKFLOW_UNKNOWN', `项目 ${parsed.projectAlias} 未绑定流程 ${parsed.workflowId}。`);
  if (workflows.length > 1 && !selectedWorkflow) return blockInvocation('LOCAL_SOURCE_WORKFLOW_AMBIGUOUS', `项目 ${parsed.projectAlias} 绑定多条流程，请显式指定 Workflow ID。`);

  const workspace = await matchWorkspace(project, cwd);
  if (!workspace) return blockInvocation('LOCAL_SOURCE_WORKSPACE_MISMATCH', `当前 cwd ${cwd} 不在项目 ${parsed.projectAlias} 的注册工作区内。`);

  const selectedProject = selectedWorkflow
    ? { ...project, profileId: selectedWorkflow.profileId, extensionId: selectedWorkflow.extensionId, workflowId: selectedWorkflow.id, workflowVersion: selectedWorkflow.version, workflowDigest: selectedWorkflow.artifactDigest }
    : project;

  if (parsed.kind === 'report') {
    const report = { ...parsed, project: selectedProject, harness: bindings.harness, executionWorkspaceRoot: workspace.executionWorkspaceRoot, commandId: `report_${randomUUID()}` };
    return injectSystemMessage(`检测到 h:report。请使用绑定 entrypoint 以 stdin 调用 issue record，只写 controlRoot/issues。解析结果：${JSON.stringify(report)}`);
  }

  if (!tokenPattern.test(parsed.action)) return blockInvocation('LOCAL_SOURCE_COMMAND_INVALID', '无效的生命周期动作。');
  let releaseCandidate = null;
  if (parsed.action === 'release') {
    if (selectedProject.workspaceId || parsed.arguments.length) {
      return blockInvocation('VISIBLE_RELEASE_SCOPE_INVALID', '正式发布命令仅接受已绑定的单项目目标，不接受预设或 Workspace 范围。');
    }
    const candidates = [];
    for (const namespace of ['version-releases', 'batch-releases']) {
      try {
        const state = JSON.parse(await readFile(resolve(bindings.harness.dataRoot, namespace, selectedProject.projectId, parsed.target, 'state.json'), 'utf8'));
        if ((state.status === 'prereleased' || (namespace === 'version-releases' && state.status === 'released' && !state.publication))
          && /^[a-f0-9]{64}$/.test(state.candidateDigest ?? '') && Number.isInteger(state.revision) && state.revision >= 1) {
          candidates.push({ candidateDigest: state.candidateDigest, revision: state.revision, ...(namespace === 'batch-releases' ? { namespace } : {}) });
        }
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    if (candidates.length !== 1) return blockInvocation('VISIBLE_RELEASE_CANDIDATE_UNAVAILABLE', '没有可用的唯一冻结发布候选。');
    releaseCandidate = candidates[0];
  }
  const intent = createAntigravityLifecycleIntent({
    harness: bindings.harness,
    project: selectedProject,
    command: parsed,
    executionWorkspaceRoot: workspace.executionWorkspaceRoot,
    coordinatorEntrypoint: bindings.harness.coordinatorEntrypoint,
    conversationId: event?.conversationId ?? null,
    transcriptPath: event?.transcriptPath ?? null,
    releaseCandidate,
    admissionPolicy: event?.conversationId ? 'native-current-command/1' : null,
  });
  const encodedIntent = encodeAntigravityLifecycleIntent(intent);
  const intentRef = await storeAntigravityLifecycleIntentReference({ encodedIntent, dataRoot: bindings.harness.dataRoot });
  const syncPrefix = synchronized ? `本地 source-link 已自动同步（${synchronized.level ?? '无源码差异'}；${synchronized.continuation ?? '已更新绑定'}）。` : '';
  const payload = {
    ...parsed,
    project: selectedProject,
    harness: bindings.harness,
    executionWorkspaceRoot: workspace.executionWorkspaceRoot,
    workspaceMatch: workspace.kind,
    cwd,
    conversationId: event?.conversationId ?? null,
    transcriptPath: event?.transcriptPath ?? null,
    commandId: intent.commandId,
    coordinationIntent: intentRef,
    coordinationIntentDigest: intent.intentDigest,
  };
  return injectSystemMessage(
    `${syncPrefix}检测到 Antigravity Agent Harness 本地命令。所有面向用户的控制对话使用中文。`
    + `使用 run_command 后台启动一次已绑定 coordinatorEntrypoint（传入 --intent ${intentRef}，WaitMsBeforeAsync=1000），`
    + `并在同一轮立即启动一个常驻看门狗定时任务 schedule(CronExpression: "*/2 * * * *", MaxIterations: 180) 用于兜底唤醒检查 host-bridge/antigravity-pending/*.json 与 Coordinator 状态（Coordinator 退出后用 manage_task(Action: "kill") 取消该看门狗）。`
    + `通过 manage_task 读取 Coordinator 输出及 host-bridge/antigravity-pending/*.json 中的 antigravity-visible-host-request，并按请求原样调用原生工具（invoke_subagent / manage_subagents / send_message）。`
    + `invoke_subagent 后同轮补发一次 schedule(DurationSeconds: 5, TimerCondition: "any") 以便立刻响应随后的 Lease 绑定 list 请求；之后保持常驻看门狗运行并等待子 Agent 的 SYSTEM_MESSAGE 或 Coordinator 结束通知。`
    + `禁止绕过 Coordinator 手工修改业务源码或伪造 Host 响应。解析结果：${JSON.stringify(payload)}`,
  );
};

export const renderAntigravityLocalSourceHooks = async ({ bindingsDir } = {}) => {
  await loadAntigravityBindings(bindingsDir);
  const absBindingsDir = resolve(bindingsDir);
  const command = `"${process.execPath}" "${fileURLToPath(import.meta.url)}" --bindings-dir "${absBindingsDir}"`;
  return {
    'agent-harness-antigravity-local': {
      PreInvocation: [{ type: 'command', command, timeout: 120 }],
      Stop: [{ type: 'command', command, timeout: 10 }],
    },
  };
};

const main = async () => {
  if (process.argv.length !== 4 || !['--bindings-dir', '--print-config'].includes(process.argv[2])) {
    fail('LOCAL_SOURCE_HOOK_ARGUMENTS_INVALID', 'Usage: local-source-hook.mjs --bindings-dir|--print-config <absolute-dir>');
  }
  if (process.argv[2] === '--print-config') {
    process.stdout.write(`${JSON.stringify(await renderAntigravityLocalSourceHooks({ bindingsDir: process.argv[3] }), null, 2)}\n`);
    return;
  }
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  process.stdout.write(JSON.stringify(await handleAntigravityLocalSourceHook(JSON.parse(raw), { bindingsDir: process.argv[3] })));
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    process.stderr.write(`Agent Harness Antigravity local hook failed: ${error.code ?? 'UNEXPECTED_ERROR'} ${error.message}\n`);
    process.exitCode = 1;
  });
}
