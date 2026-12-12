import { readFileSync } from 'node:fs';
import { mkdir, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { digestJson, withoutKeys } from '../common/canonical.mjs';
import { assert } from '../common/errors.mjs';
import { assertJsonSchema } from '../common/json-schema.mjs';
import { atomicWriteJson, readJson, withDirectoryLock } from '../kernel/atomic-io.mjs';
import { safeSegment } from '../common/paths.mjs';
import { assertHarnessWritePath } from '../common/write-boundary.mjs';

const defaultSchema = JSON.parse(readFileSync(new URL('../../schemas/visible-host-effect.schema.json', import.meta.url), 'utf8'));
const terminalStates = new Set(['settled', 'contained']);
const effectFilePattern = /^(?:visible|codex|antigravity)_host_effect_[a-f0-9]{24}\.json$/;
const transitions = Object.freeze({
  'spawn-requested': new Set(['spawn-responded', 'contained']),
  'spawn-responded': new Set(['agent-observed', 'contained']),
  'agent-observed': new Set(['lease-bound', 'contained']),
  'lease-bound': new Set(['settled', 'contained']),
  settled: new Set(),
  contained: new Set(),
});

export const VISIBLE_HOST_PROVIDERS = Object.freeze(['codex-host', 'antigravity-host']);
export const VISIBLE_HOST_CONVERSATION_RUNTIMES = Object.freeze([
  'codex-conversation-runtime',
  'visible-conversation-runtime',
  'antigravity-conversation-runtime',
]);
export const VISIBLE_HOST_INTERRUPTED_CODES = Object.freeze([
  'CODEX_COLLABORATION_AGENT_INTERRUPTED',
  'ANTIGRAVITY_SUBAGENT_INTERRUPTED',
  'VISIBLE_HOST_AGENT_INTERRUPTED',
]);
export const VISIBLE_HOST_FAILED_CODES = Object.freeze([
  'CODEX_COLLABORATION_AGENT_FAILED',
  'ANTIGRAVITY_SUBAGENT_FAILED',
  'VISIBLE_HOST_AGENT_FAILED',
]);
export const VISIBLE_HOST_EXCHANGE_CLOSED_CODES = Object.freeze([
  'CODEX_ROLLOUT_EXCHANGE_CLOSED',
  'ANTIGRAVITY_TRANSCRIPT_EXCHANGE_CLOSED',
]);
export const VISIBLE_HOST_RESPONSE_TIMEOUT_CODES = Object.freeze([
  'CODEX_ROLLOUT_RESPONSE_TIMEOUT',
  'ANTIGRAVITY_TRANSCRIPT_RESPONSE_TIMEOUT',
]);
export const VISIBLE_HOST_USER_COMMAND_PROVIDERS = Object.freeze([
  'codex-native-user-command',
  'antigravity-native-user-command',
]);

export const visibleHostEffectDigest = effect => digestJson(withoutKeys(effect, ['effectDigest']));

export const validateVisibleHostEffect = (effect, { schema = defaultSchema, invalidCode = 'VISIBLE_HOST_EFFECT_INVALID', digestCode = 'VISIBLE_HOST_EFFECT_DIGEST_MISMATCH', label = 'Visible Host Effect' } = {}) => {
  assertJsonSchema(effect, schema, { code: invalidCode, label });
  assert(effect.effectDigest === visibleHostEffectDigest(effect), digestCode, `${label} digest does not match its contents.`);
  return structuredClone(effect);
};

export const isTerminalVisibleHostEffect = effect => terminalStates.has(effect?.state);

/** Persist and transition visible Host Effects per host channel while validating each entry digest. */
export class VisibleHostEffectJournal {
  constructor({
    controlRoot,
    dataRoot,
    contract,
    channel = 'visible-host',
    kind = 'visible-host-effect',
    idPrefix = 'visible_host_effect',
    provider = null,
    schema = defaultSchema,
    errorCodes = {},
    label = 'Visible Host Effect',
    now = () => new Date().toISOString(),
  }) {
    const codes = {
      contractRequired: errorCodes.contractRequired ?? 'VISIBLE_HOST_CONTRACT_REQUIRED',
      invalid: errorCodes.invalid ?? 'VISIBLE_HOST_EFFECT_INVALID',
      digestMismatch: errorCodes.digestMismatch ?? 'VISIBLE_HOST_EFFECT_DIGEST_MISMATCH',
      notFound: errorCodes.notFound ?? 'VISIBLE_HOST_EFFECT_NOT_FOUND',
      conflict: errorCodes.conflict ?? 'VISIBLE_HOST_EFFECT_CONFLICT',
      revisionConflict: errorCodes.revisionConflict ?? 'VISIBLE_HOST_EFFECT_REVISION_CONFLICT',
      transitionInvalid: errorCodes.transitionInvalid ?? 'VISIBLE_HOST_EFFECT_TRANSITION_INVALID',
      absenceProofInvalid: errorCodes.absenceProofInvalid ?? 'VISIBLE_HOST_EFFECT_ABSENCE_PROOF_INVALID',
    };
    assert(contract?.id && contract?.version && /^[a-f0-9]{64}$/.test(contract?.digest ?? ''), codes.contractRequired, `${label} Journal requires a versioned native contract identity.`);
    this.controlRoot = controlRoot;
    this.dataRoot = dataRoot;
    this.channel = safeSegment(channel, 'channel');
    this.kind = kind;
    this.idPrefix = idPrefix;
    this.provider = provider;
    this.schema = schema;
    this.codes = codes;
    this.label = label;
    this.root = assertHarnessWritePath(resolve(dataRoot, 'host-effects', this.channel), `${label} Journal root`, controlRoot);
    this.contract = structuredClone(contract);
    this.now = now;
  }

  #seal(body) {
    return validateVisibleHostEffect(
      { ...body, effectDigest: visibleHostEffectDigest(body) },
      { schema: this.schema, invalidCode: this.codes.invalid, digestCode: this.codes.digestMismatch, label: this.label },
    );
  }

  file(effectId) {
    return assertHarnessWritePath(resolve(this.root, `${safeSegment(effectId, 'effectId')}.json`), `${this.label} entry`, this.controlRoot);
  }

  async read(effectId, { required = false } = {}) {
    const value = await readJson(this.file(effectId), null);
    if (!value && required) assert(false, this.codes.notFound, `${this.label} was not found: ${effectId}`);
    return value ? validateVisibleHostEffect(value, { schema: this.schema, invalidCode: this.codes.invalid, digestCode: this.codes.digestMismatch, label: this.label }) : null;
  }

  async list({ include = () => true } = {}) {
    let entries;
    try { entries = await readdir(this.root, { withFileTypes: true }); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    const effects = [];
    for (const entry of entries.filter(item => item.isFile() && effectFilePattern.test(item.name)).sort((a, b) => a.name.localeCompare(b.name))) {
      const effect = validateVisibleHostEffect(await readJson(resolve(this.root, entry.name)), { schema: this.schema, invalidCode: this.codes.invalid, digestCode: this.codes.digestMismatch, label: this.label });
      if (include(effect)) effects.push(effect);
    }
    return effects;
  }

  async unresolved() {
    return this.list({ include: effect => !terminalStates.has(effect.state) });
  }

  async prepare({ request, taskName, binding }) {
    await mkdir(this.root, { recursive: true });
    const effectId = `${this.idPrefix}_${request.requestDigest.slice(0, 24)}`;
    const file = this.file(effectId);
    const commandId = `${request.requestId}.prepare`;
    const payload = { requestDigest: request.requestDigest, taskName, binding, contract: this.contract };
    const payloadDigest = digestJson(payload);
    return withDirectoryLock(`${file}.lock`, async () => {
      const current = await this.read(effectId);
      if (current) {
        const prior = current.commands?.[commandId];
        assert(prior?.payloadDigest === payloadDigest, this.codes.conflict, `${this.label} identity was reused with different input.`);
        return { effect: current, reused: true };
      }
      const committedAt = this.now();
      const receipt = { commandId, payloadDigest, revision: 1, committedAt };
      const body = {
        protocolVersion: '1.0', kind: this.kind, ...(this.provider ? { provider: this.provider } : {}),
        effectId, revision: 1, state: 'spawn-requested',
        contract: structuredClone(this.contract), sessionId: request.sessionId, requestId: request.requestId, requestDigest: request.requestDigest,
        operation: request.operation, tool: request.tool, taskName, binding: structuredClone(binding), nativeResult: null,
        nativeTaskName: null, providerAgentId: null, nickname: null, canonicalAgentName: null, outcome: null,
        commands: { [commandId]: receipt }, createdAt: committedAt, updatedAt: committedAt,
      };
      const effect = this.#seal(body);
      await atomicWriteJson(file, effect, { root: this.root });
      return { effect, reused: false };
    }, { root: this.root });
  }

  async transition(effectId, { expectedRevision, commandId, state, patch = {} }) {
    const safeCommandId = safeSegment(commandId, 'commandId');
    const file = this.file(effectId);
    const payloadDigest = digestJson({ state, patch });
    return withDirectoryLock(`${file}.lock`, async () => {
      const current = await this.read(effectId, { required: true });
      const prior = current.commands?.[safeCommandId];
      if (prior) {
        assert(prior.payloadDigest === payloadDigest, 'COMMAND_ID_REUSED', `${this.label} command ID was reused with different input.`);
        return { effect: current, receipt: prior, reused: true };
      }
      assert(current.revision === expectedRevision, this.codes.revisionConflict, `${this.label} revision changed.`, { expected: expectedRevision, actual: current.revision, effectId });
      assert(transitions[current.state]?.has(state), this.codes.transitionInvalid, `${this.label} cannot transition from ${current.state} to ${state}.`, { effectId });
      const revision = current.revision + 1;
      const committedAt = this.now();
      const receipt = { commandId: safeCommandId, payloadDigest, revision, committedAt };
      const body = {
        ...withoutKeys(current, ['effectDigest']), ...structuredClone(patch), revision, state,
        commands: { ...current.commands, [safeCommandId]: receipt }, updatedAt: committedAt,
      };
      const effect = this.#seal(body);
      await atomicWriteJson(file, effect, { root: this.root });
      return { effect, receipt, reused: false };
    }, { root: this.root });
  }

  async confirmAbsent(effectId, { expectedRevision, commandId, outcome }) {
    const safeCommandId = safeSegment(commandId, 'commandId');
    const file = this.file(effectId);
    const payloadDigest = digestJson(outcome);
    return withDirectoryLock(`${file}.lock`, async () => {
      const current = await this.read(effectId, { required: true });
      const prior = current.commands?.[safeCommandId];
      if (prior) {
        assert(prior.payloadDigest === payloadDigest, 'COMMAND_ID_REUSED', 'Absence confirmation command changed.');
        return { effect: current, receipt: prior, reused: true };
      }
      assert(current.revision === expectedRevision, this.codes.revisionConflict, 'Host Effect changed before absence confirmation.');
      const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
      assert(current.state === 'contained' && current.outcome?.reason === 'preflight-reconciliation'
        && current.outcome.disposition === 'not-observed' && hash(current.outcome.observationRequestDigest)
        && current.canonicalAgentName && current.canonicalAgentName === current.nativeTaskName
        && outcome?.reason === current.outcome.reason && outcome.disposition === 'absent-after-interrupt'
        && outcome.target === current.canonicalAgentName
        && [outcome.observationRequestDigest, outcome.interruptRequestDigest,
          outcome.interruptResultDigest, outcome.verificationRequestDigest].every(hash),
      this.codes.absenceProofInvalid, 'Only an identity-bound, freshly fenced absence may supplement an old missing-Agent observation.');
      const revision = current.revision + 1;
      const committedAt = this.now();
      const receipt = { commandId: safeCommandId, payloadDigest, revision, committedAt };
      const effect = this.#seal({ ...withoutKeys(current, ['effectDigest']), revision, updatedAt: committedAt,
        outcome: { ...structuredClone(outcome), priorContainment: {
          effectDigest: current.effectDigest, revision: current.revision, outcome: structuredClone(current.outcome) } },
        commands: { ...current.commands, [safeCommandId]: receipt } });
      await atomicWriteJson(file, effect, { root: this.root });
      return { effect, receipt, reused: false };
    }, { root: this.root });
  }
}

/** List persisted Host Effects across every host channel under dataRoot/host-effects. */
export const listAllVisibleHostEffects = async ({ controlRoot, dataRoot, include = () => true } = {}) => {
  const hostEffectsRoot = assertHarnessWritePath(resolve(dataRoot, 'host-effects'), 'Visible Host Effects root', controlRoot);
  let channels;
  try { channels = await readdir(hostEffectsRoot, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const effects = [];
  for (const channel of channels.filter(item => item.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    const channelRoot = assertHarnessWritePath(resolve(hostEffectsRoot, channel.name), 'Visible Host Effect channel root', controlRoot);
    const entries = await readdir(channelRoot, { withFileTypes: true });
    for (const entry of entries.filter(item => item.isFile() && effectFilePattern.test(item.name)).sort((a, b) => a.name.localeCompare(b.name))) {
      const effect = validateVisibleHostEffect(await readJson(resolve(channelRoot, entry.name)));
      if (include(effect)) effects.push(effect);
    }
  }
  return effects;
};

/** Read a single persisted Host Effect across known host channels. */
export const readVisibleHostEffect = async ({ controlRoot, dataRoot, effectId, required = false } = {}) => {
  const safeId = safeSegment(effectId, 'effectId');
  const hostEffectsRoot = assertHarnessWritePath(resolve(dataRoot, 'host-effects'), 'Visible Host Effects root', controlRoot);
  let channels;
  try { channels = await readdir(hostEffectsRoot, { withFileTypes: true }); }
  catch (error) {
    if (error.code === 'ENOENT') {
      if (required) assert(false, 'VISIBLE_HOST_EFFECT_NOT_FOUND', `Visible Host Effect was not found: ${effectId}`);
      return null;
    }
    throw error;
  }
  for (const channel of channels.filter(item => item.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    const file = assertHarnessWritePath(resolve(hostEffectsRoot, channel.name, `${safeId}.json`), 'Visible Host Effect entry', controlRoot);
    const value = await readJson(file, null);
    if (value) return validateVisibleHostEffect(value);
  }
  if (required) assert(false, 'VISIBLE_HOST_EFFECT_NOT_FOUND', `Visible Host Effect was not found: ${effectId}`);
  return null;
};

export const hostEffectChannelForContract = contract => {
  if (contract?.id === 'codex-collaboration-native') return 'codex-collaboration';
  if (contract?.id === 'antigravity-subagent-native') return 'antigravity-subagent';
  return 'visible-host';
};

/** Re-read a settled native observation through the provider that originated the Host Effect. */
export const readHostNativeObservation = async ({ controlRoot, dataRoot, effect, expectedCwd, agentId }) => {
  if (effect?.contract?.id === 'antigravity-subagent-native' || effect?.provider === 'antigravity-host') {
    const { readAntigravityTranscriptObservation } = await import('../../integrations/antigravity/lib/antigravity-transcript-host-exchange.mjs');
    return readAntigravityTranscriptObservation({
      controlRoot,
      dataRoot,
      sessionId: effect.sessionId,
      expectedCwd,
      observationRequestDigest: effect.outcome?.observationRequestDigest,
      agentId,
    });
  }
  const { readCodexRolloutObservation } = await import('../../integrations/codex/agent-harness-codex/lib/codex-rollout-host-exchange.mjs');
  return readCodexRolloutObservation({
    controlRoot,
    dataRoot,
    sessionId: effect.sessionId,
    expectedCwd,
    observationRequestDigest: effect.outcome?.observationRequestDigest,
    agentId,
  });
};

