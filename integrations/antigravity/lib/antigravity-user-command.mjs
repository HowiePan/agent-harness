import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { digestJson, sha256 } from '../../../src/common/canonical.mjs';
import { assert } from '../../../src/common/errors.mjs';
import { createLifecycleCommandHost } from '../../../src/application/lifecycle-command-context.mjs';
import { verifyDevelopmentSourceManifest } from '../../../src/application/development-source.mjs';
import { validateProjectHarnessConfig } from '../../../src/application/project-initialization.mjs';
import { isLocalProcessGateHostFailure } from '../../codex/agent-harness-codex/lib/local-process-gate-readiness.mjs';
import { parsePseudoCommand } from '../../codex/agent-harness-codex/hooks/pseudo-command-router.mjs';
import { loadAntigravityTranscriptRecords, resolveAntigravitySession } from './antigravity-transcript-host-exchange.mjs';

const parse = prompt => parsePseudoCommand(prompt.replace(/^h:local\s+/, 'h:'));
const isStop = prompt => /^(?:请)?(?:先停止|停止(?:执行|实施|运行)?(?:[，。！？,!\s]|$)|先停(?:[，。,!\s]|$)|停下|取消(?:任务|执行|实施)|不要继续|stop\b|cancel\b)/i.test(prompt);
const samePath = (left, right) => typeof left === 'string' && typeof right === 'string'
  && (process.platform === 'win32' ? resolve(left).toLowerCase() === resolve(right).toLowerCase() : resolve(left) === resolve(right));

const extractUserPrompt = content => {
  const text = String(content ?? '');
  const match = text.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  return (match ? match[1] : text).trim();
};

/** Reads native Antigravity USER_INPUT frames from transcript.jsonl only. */
export const createAntigravityUserCommandHost = ({ intent, transcriptPath = null, resolveProject = null } = {}) => {
  let activeReference = null;
  let activeRecordIndex = -1;
  let activeEntry = null;
  let revoked = false;

  const observe = async () => {
    const session = await resolveAntigravitySession({
      controlRoot: intent.harness.controlRoot,
      dataRoot: intent.harness.dataRoot,
      conversationId: intent.conversationId,
      expectedCwd: intent.executionWorkspaceRoot,
      transcriptPath: transcriptPath ?? intent.transcriptPath ?? null,
    });
    const { records } = await loadAntigravityTranscriptRecords(session.transcriptPath);
    let latest = activeRecordIndex >= 0 ? activeEntry : null;
    if (activeRecordIndex >= 0) {
      const admitted = records[activeRecordIndex];
      const admittedPrompt = admitted?.type === 'USER_INPUT' && admitted?.source === 'USER_EXPLICIT'
        ? extractUserPrompt(admitted.content)
        : null;
      const admittedRef = admittedPrompt ? digestJson({
        sessionId: intent.conversationId,
        stepIndex: admitted.step_index,
        timestamp: admitted.created_at,
        prompt: sha256(admittedPrompt),
      }) : null;
      if (admittedRef !== activeReference) {
        revoked = true;
        return latest;
      }
    }
    const startIndex = activeRecordIndex >= 0 ? activeRecordIndex + 1 : 0;
    for (let index = startIndex; index < records.length; index++) {
      const record = records[index];
      if (record?.type !== 'USER_INPUT' || record?.source !== 'USER_EXPLICIT') continue;
      const prompt = extractUserPrompt(record.content);
      if (!prompt) continue;
      const promptDigest = sha256(prompt);
      // Context compaction re-emits the active turn's USER_INPUT under the same step_index with a later timestamp.
      if (latest && record.step_index === latest.stepIndex && promptDigest === latest.promptDigest) continue;
      const timestamp = record.created_at;
      const reference = digestJson({
        sessionId: intent.conversationId,
        stepIndex: record.step_index,
        timestamp,
        prompt: promptDigest,
      });
      if (activeReference && reference !== activeReference && (parse(prompt)?.kind === 'command' || isStop(prompt))) {
        revoked = true;
      }
      latest = { prompt, promptDigest, timestamp, stepIndex: record.step_index, recordIndex: index, reference };
    }
    return latest;
  };

  const binding = async parsed => {
    if (resolveProject) return resolveProject(parsed);
    const { manifest } = await verifyDevelopmentSourceManifest(intent.harness.release.developmentManifest);
    const config = validateProjectHarnessConfig(JSON.parse(await readFile(manifest.configPath, 'utf8')));
    if (config.binding.alias !== parsed.projectAlias || config.binding.projectId !== intent.project.projectId) return null;
    const bindingFile = resolve(manifest.dataRoot, 'development', 'local-antigravity', '.plugin-data', 'bindings.json');
    const bindings = JSON.parse(await readFile(bindingFile, 'utf8'));
    if (!['controlRoot', 'dataRoot', 'entrypoint'].every(key => samePath(bindings.harness[key], intent.harness[key]))
      || digestJson(bindings.harness.release) !== digestJson(intent.harness.release)) return null;
    return bindings.projects?.[parsed.projectAlias] ?? bindings.workspaces?.[parsed.projectAlias] ?? null;
  };

  return createLifecycleCommandHost({
    provider: 'antigravity-native-user-command',
    verifyPrestartRetry: error => isLocalProcessGateHostFailure(error) && error.details?.processCode === 'EPERM',
    async verifyCommand(request) {
      const observed = await observe();
      const parsed = observed && parse(observed.prompt);
      const bound = parsed?.kind === 'command' ? await binding(parsed) : null;
      const workflow = parsed?.workflowId ? bound?.workflows?.find(w => w.id === parsed.workflowId)
        : bound?.workflows?.length === 1 ? bound.workflows[0] : null;
      const project = workflow ? { ...bound, profileId: workflow.profileId, extensionId: workflow.extensionId, workflowId: workflow.id } : bound;
      const age = Date.parse(intent.createdAt) - Date.parse(observed?.timestamp);
      const admissionAge = Date.now() - Date.parse(intent.createdAt);
      assert(request.commandId === intent.commandId && parsed?.kind === 'command' && project?.projectId === intent.project.projectId
        && project.extensionId === intent.project.extensionId && project.profileId === intent.project.profileId
        && parsed.action === intent.command.action && parsed.target === intent.command.target
        && digestJson(parsed.arguments) === digestJson(intent.command.arguments)
        && digestJson(parsed.projectIds ?? []) === digestJson(intent.project.projectIds ?? [])
        && (!parsed.projectIds || bound.workspaceId && bound.workspaceId === intent.project.workspaceId)
        && (!bound.workflows?.length || Boolean(workflow) && workflow.id === intent.project.workflowId)
        && (!parsed.workflowId || parsed.workflowId === intent.project.workflowId)
        && age >= -5000 && age <= 600000 && admissionAge >= -5000
        && (intent.admissionPolicy === 'native-current-command/1' || admissionAge <= 600000),
      'CURRENT_USER_COMMAND_REQUIRED', 'The latest native Antigravity user message does not initiate this exact bound command.',
      { nativeUserObserved: Boolean(observed), commandFrameMatched: parsed?.kind === 'command', userMessageDigest: observed ? sha256(observed.prompt) : null });
      assert((await observe())?.reference === observed.reference, 'CURRENT_USER_COMMAND_REQUIRED', 'The native user command changed during admission.');
      activeReference = observed.reference;
      activeRecordIndex = observed.recordIndex;
      activeEntry = observed;
      return {
        verified: true,
        purpose: 'business',
        commandId: intent.commandId,
        reference: activeReference,
        userIssuedAt: observed.timestamp,
        dataRoot: intent.harness.dataRoot,
        command: {
          arguments: parsed.arguments,
          workflowId: intent.project.workflowId ?? null,
          projectIds: intent.project.projectIds ?? null,
          extensionId: intent.project.extensionId,
          profileId: intent.project.profileId,
        },
        scope: {
          projectId: intent.project.projectId,
          action: parsed.action,
          target: parsed.target,
          workspaceRoot: intent.executionWorkspaceRoot,
        },
      };
    },
    async verifyActive(attestation) {
      await observe();
      if (attestation.reference !== activeReference) return { active: false };
      return { active: !revoked && activeReference !== null };
    },
  });
};
