#!/usr/bin/env node
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHarness } from '../../../src/application/harness.mjs';
import { recoverLocalDevelopmentRun } from '../../../src/interfaces/cli/local-development-sync.mjs';
import { verifyDevelopmentSourceManifest } from '../../../src/application/development-source.mjs';
import { createLocalDevelopmentInvocation } from '../../../src/application/local-development-invocation.mjs';
import { loadProjectHarnessConfig } from '../../../src/application/project-initialization.mjs';
import { ExtensionRegistry } from '../../../src/platform/extensions/registry.mjs';
import { readHostNativeObservation } from '../../../src/application/visible-host-effect-journal.mjs';
import { createHostExchangeDiagnosticWriter } from '../../codex/agent-harness-codex/lib/host-exchange-diagnostics.mjs';
import { createAntigravityTranscriptHostExchange } from '../lib/antigravity-transcript-host-exchange.mjs';
import { createAntigravitySubagentHostAdapter } from '../lib/antigravity-subagent-host-adapter.mjs';

const emit = value => process.stdout.write(`${JSON.stringify({ protocolVersion: '1.0', ...value })}\n`);
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };

const parseArguments = input => {
  const args = [...input];
  const take = flag => {
    const index = args.indexOf(flag);
    if (index < 0 || index + 1 >= args.length) fail('ANTIGRAVITY_DEVELOPMENT_RECOVERY_ARGS_INVALID', `Missing ${flag}`);
    return args.splice(index, 2)[1];
  };
  const takeOptional = flag => {
    const index = args.indexOf(flag);
    if (index < 0) return null;
    if (index + 1 >= args.length) fail('ANTIGRAVITY_DEVELOPMENT_RECOVERY_ARGS_INVALID', `Missing ${flag}`);
    return args.splice(index, 2)[1];
  };
  const manifestFile = resolve(take('--manifest'));
  const runId = take('--run');
  const conversationId = takeOptional('--conversation-id') ?? process.env.ANTIGRAVITY_CONVERSATION_ID ?? null;
  const transcriptPath = takeOptional('--transcript-path') ?? process.env.ANTIGRAVITY_TRANSCRIPT_PATH ?? null;
  const prepareOnly = args.includes('--prepare-only');
  if (prepareOnly) args.splice(args.indexOf('--prepare-only'), 1);
  if (args.length) fail('ANTIGRAVITY_DEVELOPMENT_RECOVERY_ARGS_INVALID', `Unknown arguments: ${args.join(' ')}`);
  if (!prepareOnly) fail('CURRENT_USER_COMMAND_REQUIRED', 'Independent recovery cannot initiate a lifecycle. Use --prepare-only, then await a user-issued command.');
  return { manifestFile, runId, conversationId, transcriptPath };
};

export const runAntigravityDevelopmentRecovery = async ({ manifestFile, runId, conversationId, transcriptPath = null, cwd = process.cwd() } = {}) => {
  if (!conversationId) fail('ANTIGRAVITY_SESSION_INVALID', 'Recovery requires the current Antigravity conversationId.');
  const { manifest, releaseIdentity } = await verifyDevelopmentSourceManifest(manifestFile);
  await createLocalDevelopmentInvocation({
    projectRoot: manifest.projectRoot,
    configPath: manifest.configPath,
    controlRoot: manifest.controlRoot,
    dataRoot: manifest.dataRoot,
    cwd,
  });
  const config = await loadProjectHarnessConfig(manifest.configPath, { projectRoot: manifest.projectRoot });
  const projectId = config.request.binding.projectId;
  const registry = new ExtensionRegistry({ dataRoot: manifest.dataRoot, controlRoot: manifest.controlRoot, developmentMode: true });
  const extensions = await registry.loadInstalled();
  const hostExchange = createAntigravityTranscriptHostExchange({
    controlRoot: manifest.controlRoot,
    dataRoot: manifest.dataRoot,
    conversationId,
    transcriptPath,
    expectedCwd: manifest.projectRoot,
    responseTimeoutMs: 7200000,
    onRejected: createHostExchangeDiagnosticWriter({ controlRoot: manifest.controlRoot, dataRoot: manifest.dataRoot }),
  });
  try {
    const host = createAntigravitySubagentHostAdapter({
      exchange: hostExchange.exchange,
      controlRoot: manifest.controlRoot,
      dataRoot: manifest.dataRoot,
      sessionId: conversationId,
      waitTimeoutMs: 300000,
      readSettledObservation: ({ effect, agentId }) => readHostNativeObservation({
        controlRoot: manifest.controlRoot,
        dataRoot: manifest.dataRoot,
        effect,
        expectedCwd: manifest.projectRoot,
        agentId,
      }),
    });
    const harness = await createHarness({
      controlRoot: manifest.controlRoot,
      dataRoot: manifest.dataRoot,
      releaseIdentity,
      extensions,
      strictProjectIdentity: false,
      initializeStorage: false,
    });
    const old = await harness.authorityStore.read(projectId, runId);
    if (!['plan', 'replan', 'amend', 'implement', 'produce', 'quality'].includes(old.metadata?.commandIntent?.action) || !old.metadata?.lifecycleInvocationId) {
      fail('ANTIGRAVITY_DEVELOPMENT_RECOVERY_SCOPE_INVALID', 'Recovery only prepares an existing authorized lifecycle Run.');
    }
    const commandId = `${old.metadata.lifecycleInvocationId}.development-recover.${runId}`;
    const recover = () => recoverLocalDevelopmentRun({ manifestFile, runId, commandId, cwd });
    let recovery;
    if (old.status === 'superseded') {
      recovery = {
        projectId,
        priorRunId: runId,
        replacementRunId: old.metadata.supersededByRunId,
        replacementPlanDigest: old.metadata.supersedePlanDigest,
        status: old.status,
        continuation: 'new-lifecycle-command-ready',
      };
    } else {
      try {
        recovery = await recover();
      } catch (error) {
        const needsHostFence = ['DEVELOPMENT_RUN_HOST_EFFECT_UNSETTLED', 'DEVELOPMENT_RUN_HOST_EFFECT_PENDING'].includes(error.code)
          || (error.code === 'INTERRUPTED_SOURCE_RECOVERY_UNVERIFIED' && error.details?.reason === 'native-containment');
        if (!needsHostFence) throw error;
        for (const lease of old.leases.filter(item => item.status === 'active')) {
          const effectId = lease.runtimeReceipt?.hostSpawnReceipt?.effectId;
          const effect = effectId ? await host.journal.read(effectId, { required: false }) : null;
          if (effect && ['lease-bound', 'agent-observed'].includes(effect.state)) {
            const fenced = await host.adapter.contain({
              agentId: lease.agentId,
              effectId,
              dispatchId: lease.dispatchId,
              runtimeReceipt: lease.runtimeReceipt,
              reason: 'development-run-recovery',
            });
            emit({ kind: 'antigravity-development-recovery', phase: 'host-fenced', projectId, runId, effectId, disposition: fenced.outcome?.disposition });
          }
        }
        const unleasedEffects = await host.journal.list({
          include: effect => effect.binding?.projectId === projectId
            && effect.binding?.runId === runId
            && !['settled', 'contained'].includes(effect.state),
        });
        for (const effect of unleasedEffects) {
          const dispatch = old.dispatches.find(item => item.dispatchId === effect.binding.dispatchId);
          if (!dispatch || dispatch.packetDigest !== effect.binding.packetDigest) {
            fail('ANTIGRAVITY_DEVELOPMENT_RECOVERY_EFFECT_MISMATCH', 'An unresolved Host Effect does not match the original Run dispatch.');
          }
          if (old.leases.some(item => item.dispatchId === dispatch.dispatchId)) {
            fail('ANTIGRAVITY_DEVELOPMENT_RECOVERY_LEASE_UNSETTLED', 'An existing Lease still has an unresolved Host Effect.');
          }
          const fenced = await host.adapter.contain({ effectId: effect.effectId, reason: 'development-run-recovery-unleased' });
          emit({ kind: 'antigravity-development-recovery', phase: 'host-fenced', projectId, runId, effectId: effect.effectId, disposition: fenced.outcome?.disposition });
        }
        recovery = await recover();
      }
    }
    emit({ kind: 'antigravity-development-recovery', phase: 'prepared', ...recovery });
    return recovery;
  } finally {
    hostExchange.close();
  }
};

const main = async () => {
  await runAntigravityDevelopmentRecovery(parseArguments(process.argv.slice(2)));
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    emit({ kind: 'antigravity-development-recovery', phase: 'error', code: error.code ?? 'UNEXPECTED_ERROR', message: error.message, details: error.details ?? null });
    process.exitCode = 1;
  });
}
