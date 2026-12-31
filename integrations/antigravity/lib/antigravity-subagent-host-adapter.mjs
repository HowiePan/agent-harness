import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createAntigravityVisibleHostAdapter } from '../runtime/antigravity-runtime.mjs';
import { digestJson, sha256 } from '../../../src/common/canonical.mjs';
import { assertJsonSchema } from '../../../src/common/json-schema.mjs';
import { VisibleHostEffectJournal, listAllVisibleHostEffects } from '../../../src/application/visible-host-effect-journal.mjs';

const visibleResultSchema = JSON.parse(readFileSync(new URL('../../../schemas/visible-agent-result.schema.json', import.meta.url), 'utf8'));

const contractBody = Object.freeze({
  id: 'antigravity-subagent-native',
  version: '1.0.0',
  operations: Object.freeze({
    spawn: Object.freeze({ tool: 'invoke_subagent', result: Object.freeze(['conversationId']) }),
    list: Object.freeze({
      tool: 'manage_subagents',
      action: 'list',
      result: Object.freeze(['agents']),
      agent: Object.freeze(['conversationId', 'state']),
      statuses: Object.freeze(['running', 'working', 'idle', 'waiting', 'completed', 'failed', 'killed']),
    }),
    wait: Object.freeze({ tool: 'wait_subagent', result: Object.freeze(['message', 'timed_out']) }),
    interrupt: Object.freeze({ tool: 'manage_subagents', action: 'kill', arguments: Object.freeze(['Action', 'ConversationIds']) }),
    send: Object.freeze({ tool: 'send_message', arguments: Object.freeze(['Recipient', 'Message']) }),
  }),
});

export const ANTIGRAVITY_SUBAGENT_NATIVE_CONTRACT = Object.freeze({
  id: contractBody.id,
  version: contractBody.version,
  digest: digestJson(contractBody),
});

const nonEmpty = (value, code, message) => {
  if (typeof value !== 'string' || !value.length) throw Object.assign(new Error(message), { code });
  return value;
};

const normalizedAgentStatus = ({ agent, terminalMessage }) => {
  if (terminalMessage?.message !== undefined && terminalMessage?.message !== null) return 'completed';
  const state = String(agent?.state ?? '').toLowerCase();
  if (state === 'running' || state === 'working' || state === 'waiting') return 'running';
  if (state === 'idle' || state === 'blocked') return 'blocked';
  if (state === 'failed' || state === 'errored' || state === 'error' || state === 'killed' || state === 'interrupted') return 'failed';
  if (state === 'completed') return 'completed';
  return 'running';
};

const spawnReceiptDigest = receipt => {
  const copy = structuredClone(receipt);
  delete copy.receiptDigest;
  return digestJson(copy);
};

const hostFailureResult = ({ agentId, status, summary, failureClass, code }) => ({
  status,
  summary,
  checkpoints: [{ id: 'antigravity-subagent-terminal-status', status, summary, evidence: [`antigravity-subagent:${agentId}:${code}`] }],
  made: [],
  notMade: [],
  changedFiles: [],
  observations: [],
  findings: [],
  followUpFeatures: [],
  failureClass,
  blocker: { kind: failureClass, summary, resumeWhen: null, code },
});

export const createAntigravitySubagentHostAdapter = ({
  exchange,
  controlRoot,
  dataRoot,
  sessionId = `antigravity_subagent_${randomUUID()}`,
  now = () => new Date().toISOString(),
  waitTimeoutMs = 60000,
  readSettledObservation = null,
} = {}) => {
  if (typeof exchange !== 'function') throw Object.assign(new Error('Antigravity subagent Host Adapter requires a trusted host exchange.'), { code: 'ANTIGRAVITY_SUBAGENT_EXCHANGE_REQUIRED' });
  nonEmpty(controlRoot, 'ANTIGRAVITY_SUBAGENT_CONTROL_ROOT_REQUIRED', 'Antigravity subagent Host Adapter requires the Control Root.');
  nonEmpty(dataRoot, 'ANTIGRAVITY_SUBAGENT_DATA_ROOT_REQUIRED', 'Antigravity subagent Host Adapter requires the data root.');
  if (!Number.isInteger(waitTimeoutMs) || waitTimeoutMs < 1000 || waitTimeoutMs > 600000) {
    throw Object.assign(new Error('Antigravity subagent wait timeout must be between 1 and 600 seconds.'), { code: 'ANTIGRAVITY_SUBAGENT_WAIT_TIMEOUT_INVALID' });
  }

  const journal = new VisibleHostEffectJournal({
    controlRoot,
    dataRoot,
    contract: ANTIGRAVITY_SUBAGENT_NATIVE_CONTRACT,
    channel: 'antigravity-subagent',
    kind: 'visible-host-effect',
    idPrefix: 'antigravity_host_effect',
    provider: 'antigravity-host',
    label: 'Antigravity Host Effect',
    now,
  });

  const receipts = new Map();
  const terminalMessages = new Map();

  /** Resolves binding identifiers from either flat Harness args or nested test fixtures. */
  const resolveBindingIds = ({ dispatchId, packetDigest, promptDigest, resultContractDigest, dispatch, prompt, runtimeReceipt } = {}) => ({
    dispatchId: dispatchId ?? dispatch?.dispatchId ?? runtimeReceipt?.dispatchId ?? runtimeReceipt?.hostSpawnReceipt?.dispatchId ?? null,
    packetDigest: packetDigest ?? dispatch?.packetDigest ?? runtimeReceipt?.prompt?.packetDigest ?? runtimeReceipt?.packetDigest ?? runtimeReceipt?.hostSpawnReceipt?.packetDigest ?? null,
    promptDigest: promptDigest ?? prompt?.promptDigest ?? runtimeReceipt?.prompt?.promptDigest ?? runtimeReceipt?.hostSpawnReceipt?.promptDigest ?? null,
    resultContractDigest: resultContractDigest ?? runtimeReceipt?.resultContractDigest ?? dispatch?.execution?.result?.contractDigest ?? null,
  });

  const createRequest = ({ operation, tool, arguments: args, binding = null }) => {
    const requestId = `host_request_${randomUUID()}`;
    const body = {
      protocolVersion: '1.0',
      kind: 'antigravity-visible-host-request',
      tool,
      arguments: structuredClone(args),
      sessionId,
      requestId,
      operation,
      binding: binding ? structuredClone(binding) : null,
      createdAt: now(),
    };
    return Object.freeze({ ...body, requestDigest: digestJson(body) });
  };

  const hostRequest = async input => {
    const request = createRequest(input);
    return { request, result: await exchange(request) };
  };

  const listAll = async binding => {
    const listed = await hostRequest({ operation: 'inspect', tool: 'manage_subagents', arguments: { Action: 'list' }, binding });
    const agents = Array.isArray(listed.result?.agents) ? listed.result.agents : [];
    return { ...listed, agents };
  };

  const transition = async (effect, state, patch, suffix) => (await journal.transition(effect.effectId, {
    expectedRevision: effect.revision,
    commandId: `${effect.requestId}.${suffix}`,
    state,
    patch,
  })).effect;

  const inspect = async ({ agentId, expected = null }) => {
    const listed = await listAll(expected);
    const matches = listed.agents.filter(item => item.conversationId === agentId);
    if (matches.length > 1) {
      throw Object.assign(new Error(`Antigravity subagent is ambiguous: ${agentId}`), { code: 'ANTIGRAVITY_SUBAGENT_AMBIGUOUS' });
    }
    const agent = matches[0] ?? null;
    const terminalMessage = terminalMessages.get(agentId) ?? null;
    if (!agent && !terminalMessage && readSettledObservation && expected?.effectId) {
      const effect = await journal.read(expected.effectId, { required: true });
      if (effect.state === 'settled' && effect.outcome?.disposition === 'result-observed' && effect.canonicalAgentName === agentId) {
        const original = await readSettledObservation({ effect: structuredClone(effect), agentId });
        if (original?.task?.content) {
          terminalMessages.set(agentId, { message: original.task.content, observationRequestDigest: original.receipt?.requestDigest ?? null });
          return { agent: original.task, status: 'completed', request: listed.request };
        }
      }
    }
    if (!agent && !terminalMessage) {
      throw Object.assign(new Error(`Antigravity subagent is not observable: ${agentId}`), { code: 'ANTIGRAVITY_SUBAGENT_NOT_FOUND' });
    }
    return {
      agent: agent ?? { conversationId: agentId, state: 'completed' },
      status: normalizedAgentStatus({ agent, terminalMessage }),
      request: listed.request,
    };
  };

  const containEffect = async (effect, { reason = 'reconcile', snapshot = null } = {}) => {
    if (effect.state === 'settled' || effect.state === 'contained') return effect;
    const listed = snapshot ?? await listAll({ effectId: effect.effectId, reason });
    const agentId = effect.canonicalAgentName ?? effect.nativeTaskName ?? effect.nativeResult?.conversationId ?? null;
    const agent = agentId ? listed.agents.find(item => item.conversationId === agentId) : null;
    const observation = { observationRequestDigest: listed.request.requestDigest };
    if (!agent) {
      return transition(effect, 'contained', {
        outcome: { reason, disposition: 'not-observed', observedAgentName: null, ...observation },
      }, `contain.${effect.revision}`);
    }
    const killed = await hostRequest({
      operation: 'interrupt',
      tool: 'manage_subagents',
      arguments: { Action: 'kill', ConversationIds: [agent.conversationId] },
      binding: { effectId: effect.effectId, reason },
    });
    const verified = await listAll({ effectId: effect.effectId, reason: 'verify-containment' });
    if (verified.agents.some(item => item.conversationId === agent.conversationId)) {
      throw Object.assign(new Error(`Antigravity subagent could not verify containment of ${agent.conversationId}.`), {
        code: 'ANTIGRAVITY_SUBAGENT_CONTAINMENT_UNVERIFIED',
        details: { effectId: effect.effectId, target: agent.conversationId },
      });
    }
    return transition(effect, 'contained', {
      canonicalAgentName: agent.conversationId,
      outcome: {
        reason,
        disposition: 'interrupted',
        target: agent.conversationId,
        ...observation,
        interruptRequestDigest: killed.request.requestDigest,
        interruptResultDigest: digestJson(killed.result),
        verificationRequestDigest: verified.request.requestDigest,
      },
    }, `contain.${effect.revision}`);
  };

  const reconcile = async ({ activeEffectIds = [] } = {}) => {
    const active = new Set(activeEffectIds.filter(value => typeof value === 'string' && value.length));
    const listed = await listAll({ contract: ANTIGRAVITY_SUBAGENT_NATIVE_CONTRACT });
    const reconciled = [];
    const issues = [];
    for (let effect of await journal.unresolved()) {
      try {
        if (active.has(effect.effectId)) {
          if (effect.state === 'agent-observed') effect = await transition(effect, 'lease-bound', {}, `reconcile-bind.${effect.revision}`);
          if (effect.state !== 'lease-bound') {
            throw Object.assign(new Error(`Active Lease refers to an incompatible Host Effect state: ${effect.state}`), { code: 'ANTIGRAVITY_HOST_EFFECT_ACTIVE_STATE_INVALID' });
          }
          reconciled.push({ effectId: effect.effectId, disposition: 'active-lease-preserved' });
        } else {
          const contained = await containEffect(effect, { reason: 'preflight-reconciliation', snapshot: listed });
          reconciled.push({ effectId: contained.effectId, disposition: contained.outcome?.disposition ?? 'contained' });
        }
      } catch (error) {
        issues.push({ effectId: effect.effectId, code: error.code ?? 'ANTIGRAVITY_HOST_EFFECT_RECONCILIATION_FAILED', message: error.message });
      }
    }
    for (const effect of await listAllVisibleHostEffects({ controlRoot, dataRoot, include: item => !['settled', 'contained'].includes(item.state) && item.contract?.id !== ANTIGRAVITY_SUBAGENT_NATIVE_CONTRACT.id })) {
      if (active.has(effect.effectId)) {
        issues.push({ effectId: effect.effectId, code: 'FOREIGN_HOST_LEASE_ACTIVE', message: `Active Lease belongs to another host contract (${effect.contract?.id ?? 'unknown'}); finish or contain it in that host first.` });
      } else {
        issues.push({ effectId: effect.effectId, code: 'FOREIGN_HOST_EFFECT_UNRESOLVED', message: `Unresolved Host Effect from another host contract (${effect.contract?.id ?? 'unknown'}) must be contained in that host first.` });
      }
    }
    return {
      ready: issues.length === 0,
      provider: 'antigravity-host',
      adapterVersion: '1.0.0',
      contract: structuredClone(ANTIGRAVITY_SUBAGENT_NATIVE_CONTRACT),
      assertionId: listed.request.requestDigest,
      observedAt: now(),
      reconciled,
      issues,
    };
  };

  const adapter = createAntigravityVisibleHostAdapter({
    adapterVersion: '1.0.0',
    reconcileVisibleHostEffects: reconcile,
    spawnVisibleAgent: async input => {
      const binding = {
        projectId: nonEmpty(input?.projectId, 'ANTIGRAVITY_SUBAGENT_PROJECT_REQUIRED', 'Visible spawn requires a Project ID.'),
        runId: nonEmpty(input?.runId, 'ANTIGRAVITY_SUBAGENT_RUN_REQUIRED', 'Visible spawn requires a Run ID.'),
        dispatchId: nonEmpty(input?.dispatchId, 'ANTIGRAVITY_SUBAGENT_DISPATCH_REQUIRED', 'Visible spawn requires a Dispatch ID.'),
        packetDigest: nonEmpty(input?.packetDigest, 'ANTIGRAVITY_SUBAGENT_PACKET_REQUIRED', 'Visible spawn requires a packet digest.'),
        promptDigest: nonEmpty(input?.promptDigest, 'ANTIGRAVITY_SUBAGENT_PROMPT_REQUIRED', 'Visible spawn requires a Prompt digest.'),
      };
      const prompt = nonEmpty(input?.prompt, 'ANTIGRAVITY_SUBAGENT_PROMPT_REQUIRED', 'Visible spawn requires the generated Prompt text.');
      const unresolved = await journal.unresolved();
      if (unresolved.length) {
        throw Object.assign(new Error('Antigravity subagent host has unresolved Host Effects; reconciliation is required before another spawn.'), {
          code: 'ANTIGRAVITY_HOST_EFFECT_RECONCILIATION_REQUIRED',
          details: { effectIds: unresolved.map(effect => effect.effectId) },
        });
      }
      const taskName = `ah_${digestJson({ sessionId, ...binding }).slice(0, 20)}`;
      const deliveryNotes = [
        `Send the terminal result JSON via send_message with exact Recipient: "${sessionId}" (copy verbatim; do not alter any character).`,
        'Validate your exact JSON payload with JSON.parse before sending so no bracket or string syntax errors occur. Never retype multi-layer nested JSON from memory into send_message: print the exact JSON.stringify(result) string (or place top-level fields such as evidenceRefs at the end so trailing closing braces are not miscounted) and copy it verbatim without dropping trailing "}" braces.',
        'Host lease handshake note: right after spawn, the parent session completes two manage_subagents(Action: "list") handshakes (typically ~15-35s total) before AuthorityStore commits your active Lease. Perform read-only inspection first; if dev amendment-materialize or run-bounded-script returns PLAN_AMENDMENT_ACTIVE_DISPATCH_REQUIRED or SCRIPT_POLICY_BINDING_INVALID immediately after spawn, use schedule(DurationSeconds: 15) and retry up to twice before treating it as blocked.',
        ...(prompt.includes('delivery-plan-v1')
          ? ['Before submitting a delivery-plan-v1 artifact via planRef, verify with a read-only check that checks[].inputs exist or have upstream producers, any executionAccess.readPaths covers its batch checks[].inputs, and all dependency edges are acyclic without convergence-to-descendant inversions.']
          : []),
      ];
      const deliveryNote = [
        'Antigravity Host Delivery Requirements:',
        ...deliveryNotes.map((line, index) => `${index + 1}. ${line}`),
      ].join('\n');
      const request = createRequest({
        operation: 'spawn',
        tool: 'invoke_subagent',
        arguments: { TypeName: 'self', Role: taskName, Prompt: `${prompt}\n\n${deliveryNote}` },
        binding,
      });
      let effect = (await journal.prepare({ request, taskName, binding })).effect;
      const result = await exchange(request);
      effect = await transition(effect, 'spawn-responded', { nativeResult: structuredClone(result) }, 'spawn-responded');
      const agentId = nonEmpty(result?.conversationId, 'ANTIGRAVITY_SUBAGENT_CONVERSATION_ID_REQUIRED', 'invoke_subagent did not return a conversationId.');
      const observationBinding = { effectId: effect.effectId, ...binding };
      const listed = await listAll(observationBinding);
      effect = await transition(effect, 'agent-observed', { nativeTaskName: agentId, canonicalAgentName: agentId }, 'agent-observed');
      const receiptBody = {
        protocolVersion: '1.0',
        kind: 'antigravity-subagent-spawn-receipt',
        provider: 'antigravity-host',
        adapterVersion: '1.0.0',
        contract: structuredClone(ANTIGRAVITY_SUBAGENT_NATIVE_CONTRACT),
        sessionId,
        effectId: effect.effectId,
        requestId: request.requestId,
        requestDigest: request.requestDigest,
        nativeTaskName: agentId,
        requestedTaskName: taskName,
        agentId,
        ...binding,
        visibility: { mode: 'user-visible', surface: 'antigravity-subagent', inspectRef: agentId },
        createdAt: now(),
      };
      const hostSpawnReceipt = { ...receiptBody, receiptDigest: spawnReceiptDigest(receiptBody) };
      const transcriptUri = typeof result?.logAbsoluteUri === 'string' && result.logAbsoluteUri.length ? result.logAbsoluteUri : null;
      receipts.set(agentId, { effectId: effect.effectId, hostSpawnReceipt, transcriptUri });
      const active = listed.agents.find(item => item.conversationId === agentId);
      return {
        agentId,
        visibility: structuredClone(hostSpawnReceipt.visibility),
        receipt: hostSpawnReceipt,
        hostSpawnReceipt,
        status: normalizedAgentStatus({ agent: active, terminalMessage: terminalMessages.get(agentId) }),
        assertionId: listed.request.requestDigest,
        observedAt: now(),
      };
    },
    confirmVisibleLease: async ({ agentId, leaseId, lease, runtimeReceipt, ...rest }) => {
      const expected = resolveBindingIds({ runtimeReceipt, ...rest });
      const effectId = runtimeReceipt?.hostSpawnReceipt?.effectId;
      nonEmpty(effectId, 'ANTIGRAVITY_HOST_EFFECT_REQUIRED', 'Lease confirmation requires a bound spawn Host Effect.');
      const effect = await journal.read(effectId, { required: true });
      if (effect.canonicalAgentName !== agentId || effect.binding?.dispatchId !== expected.dispatchId
        || effect.binding?.packetDigest !== expected.packetDigest || effect.binding?.promptDigest !== expected.promptDigest) {
        throw Object.assign(new Error('Host Effect does not match the committed Lease.'), { code: 'ANTIGRAVITY_HOST_EFFECT_BINDING_MISMATCH' });
      }
      if (effect.state === 'agent-observed') {
        await transition(effect, 'lease-bound', { outcome: { leaseId: leaseId ?? lease?.leaseId ?? null } }, 'lease-bound');
      }
      return { verified: true, effectId, agentId };
    },
    inspectVisibleAgent: async expected => {
      const observed = await inspect({ agentId: expected.agentId, expected });
      return {
        verified: true,
        status: observed.status,
        agentId: expected.agentId,
        dispatchId: expected.dispatchId,
        packetDigest: expected.packetDigest,
        promptDigest: expected.promptDigest,
        visibility: { mode: 'user-visible', surface: expected.surface, inspectRef: expected.inspectRef },
        assertionId: observed.request.requestDigest,
        observedAt: now(),
      };
    },
    waitVisibleAgent: async ({ agentId, runtimeReceipt, ...rest }) => {
      const expected = resolveBindingIds({ runtimeReceipt, ...rest });
      const effectId = runtimeReceipt?.hostSpawnReceipt?.effectId ?? receipts.get(agentId)?.effectId ?? null;
      let transcriptUri = receipts.get(agentId)?.transcriptUri ?? null;
      if (!transcriptUri && effectId) {
        const effect = await journal.read(effectId, { required: false });
        if (typeof effect?.nativeResult?.logAbsoluteUri === 'string' && effect.nativeResult.logAbsoluteUri.length) {
          transcriptUri = effect.nativeResult.logAbsoluteUri;
        }
      }
      const waited = await hostRequest({
        operation: 'wait',
        tool: 'wait_subagent',
        arguments: { conversationId: agentId, timeoutMs: waitTimeoutMs, ...(transcriptUri ? { transcriptUri } : {}) },
        binding: {
          effectId,
          dispatchId: expected.dispatchId,
          packetDigest: expected.packetDigest,
          promptDigest: expected.promptDigest,
        },
      });
      if (waited.result?.timed_out === false && typeof waited.result?.message === 'string') {
        terminalMessages.set(agentId, { message: waited.result.message, observationRequestDigest: waited.request.requestDigest });
        return {
          verified: true,
          status: 'completed',
          timedOut: false,
          message: waited.result.message,
          observationRequestDigest: waited.request.requestDigest,
          receipt: {
            provider: 'antigravity-host',
            operation: 'wait',
            waitRequestDigest: waited.request.requestDigest,
            observationRequestDigest: waited.request.requestDigest,
            timedOut: false,
          },
        };
      }
      if (waited.result?.timed_out === true && waited.result?.subagentActive === true) {
        return {
          verified: true,
          status: 'running',
          timedOut: true,
          observationRequestDigest: waited.request.requestDigest,
          receipt: {
            provider: 'antigravity-host',
            operation: 'wait',
            waitRequestDigest: waited.request.requestDigest,
            timedOut: true,
            subagentActive: true,
          },
        };
      }
      const observed = await inspect({ agentId, expected: { effectId } });
      return {
        verified: true,
        status: observed.status,
        timedOut: Boolean(waited.result?.timed_out),
        observationRequestDigest: waited.request.requestDigest,
        receipt: {
          provider: 'antigravity-host',
          operation: 'wait',
          waitRequestDigest: waited.request.requestDigest,
          timedOut: Boolean(waited.result?.timed_out),
        },
      };
    },
    readVisibleResult: async ({ agentId, runtimeReceipt, ...rest }) => {
      const expected = resolveBindingIds({ runtimeReceipt, ...rest });
      const cached = terminalMessages.get(agentId) ?? null;
      let message = cached?.message ?? null;
      let observationRequestDigest = cached?.observationRequestDigest ?? null;
      if (message === null) {
        const effectIdForWait = runtimeReceipt?.hostSpawnReceipt?.effectId ?? receipts.get(agentId)?.effectId ?? null;
        let transcriptUri = receipts.get(agentId)?.transcriptUri ?? null;
        if (!transcriptUri && effectIdForWait) {
          const waitEffect = await journal.read(effectIdForWait, { required: false });
          if (typeof waitEffect?.nativeResult?.logAbsoluteUri === 'string' && waitEffect.nativeResult.logAbsoluteUri.length) {
            transcriptUri = waitEffect.nativeResult.logAbsoluteUri;
          }
        }
        const waited = await hostRequest({
          operation: 'wait',
          tool: 'wait_subagent',
          arguments: { conversationId: agentId, timeoutMs: waitTimeoutMs, ...(transcriptUri ? { transcriptUri } : {}) },
          binding: { effectId: effectIdForWait, dispatchId: expected.dispatchId },
        });
        observationRequestDigest = waited.request.requestDigest;
        if (waited.result?.timed_out === false && typeof waited.result?.message === 'string') {
          message = waited.result.message;
          terminalMessages.set(agentId, { message, observationRequestDigest });
        }
      } else if (!observationRequestDigest) {
        const listed = await listAll({ effectId: runtimeReceipt?.hostSpawnReceipt?.effectId ?? null, dispatchId: expected.dispatchId });
        observationRequestDigest = listed.request.requestDigest;
      }
      const effectId = runtimeReceipt?.hostSpawnReceipt?.effectId ?? receipts.get(agentId)?.effectId ?? null;
      const effect = effectId ? await journal.read(effectId, { required: true }) : null;

      let parsedResult = null;
      let rejection = null;
      let terminalFailure = null;

      if (message === null) {
        parsedResult = hostFailureResult({
          agentId,
          status: 'failed',
          summary: `Antigravity subagent did not produce a terminal message: ${agentId}`,
          failureClass: 'runtime-provider',
          code: 'ANTIGRAVITY_SUBAGENT_FAILED',
        });
      } else {
        try {
          parsedResult = JSON.parse(String(message).trim());
          assertJsonSchema(parsedResult, visibleResultSchema, { code: 'ANTIGRAVITY_SUBAGENT_RESULT_INVALID', label: 'Antigravity visible result' });
        } catch (error) {
          const rawMessage = String(message);
          const errorCode = error.code ?? 'ANTIGRAVITY_SUBAGENT_RESULT_INVALID';
          const rejectionBody = {
            kind: 'result-rejected-receipt',
            version: '1.0',
            agentId,
            dispatchId: expected.dispatchId,
            packetDigest: expected.packetDigest,
            promptDigest: expected.promptDigest,
            resultContractDigest: expected.resultContractDigest,
            code: errorCode,
            nativeOutputDigest: sha256(rawMessage),
            errors: structuredClone(error.details?.errors ?? []),
            observationRequestDigest,
          };
          rejection = { ...rejectionBody, receiptDigest: digestJson(rejectionBody) };
          parsedResult = hostFailureResult({
            agentId,
            status: 'failed',
            summary: `Antigravity subagent output did not conform to visible-agent-result schema: ${error.message}`,
            failureClass: 'runtime-contract',
            code: errorCode,
          });
        }
      }

      if (parsedResult.status === 'failed' && ['runtime-provider', 'runtime-interrupted'].includes(parsedResult.failureClass) && !rejection) {
        const failureBody = {
          kind: 'host-terminal-failure-receipt',
          version: '1.0',
          agentId,
          dispatchId: expected.dispatchId,
          packetDigest: expected.packetDigest,
          promptDigest: expected.promptDigest,
          resultContractDigest: runtimeReceipt?.resultContractDigest ?? null,
          code: parsedResult.blocker?.code ?? 'ANTIGRAVITY_SUBAGENT_FAILED',
          resultDigest: digestJson(parsedResult),
          nativeStatusDigest: digestJson(parsedResult.failureClass === 'runtime-interrupted' ? 'interrupted' : 'failed'),
          observationRequestDigest,
        };
        terminalFailure = { ...failureBody, receiptDigest: digestJson(failureBody) };
      }

      const resultDigest = digestJson(parsedResult);
      const rejectionDigest = rejection ? rejection.receiptDigest : null;
      const terminalFailureDigest = terminalFailure ? terminalFailure.receiptDigest : null;
      if (effect && effect.state !== 'settled' && effect.state !== 'contained') {
        await transition(effect, 'settled', {
          outcome: {
            disposition: rejection ? 'result-rejected' : 'result-observed',
            resultDigest,
            observationRequestDigest,
            ...(rejectionDigest ? { rejectionDigest } : {}),
            ...(terminalFailureDigest ? { terminalFailureDigest } : {}),
          },
        }, 'settled');
      }

      const receipt = {
        protocolVersion: '1.0',
        kind: 'antigravity-host-result-receipt',
        provider: 'antigravity-host',
        adapterVersion: '1.0.0',
        operation: 'result',
        agentId,
        dispatchId: expected.dispatchId,
        effectId,
        resultDigest,
        observationRequestDigest,
        ...(rejectionDigest ? { rejectionDigest } : {}),
        ...(terminalFailureDigest ? { terminalFailureDigest } : {}),
        observedAt: now(),
      };

      return {
        result: parsedResult,
        receipt,
        runtimeEvidence: {
          hostResultReceipt: receipt,
          ...(rejection ? { resultRejection: rejection } : {}),
          ...(terminalFailure ? { hostTerminalFailure: terminalFailure } : {}),
          verificationReceipts: Array.isArray(parsedResult?.checkpoints)
            ? parsedResult.checkpoints.map(checkpoint => ({
              provider: 'antigravity-host',
              agentId,
              dispatchId: expected.dispatchId,
              checkpointId: checkpoint?.id ?? null,
              status: checkpoint?.status ?? null,
              evidence: structuredClone(checkpoint?.evidence ?? []),
              resultDigest,
              observationRequestDigest,
            }))
            : [],
        },
      };
    },
    sendVisibleAgent: async ({ agentId, message, runtimeReceipt, ...rest }) => {
      const expected = resolveBindingIds({ runtimeReceipt, ...rest });
      const sent = await hostRequest({
        operation: 'send',
        tool: 'send_message',
        arguments: { Recipient: agentId, Message: String(message ?? '') },
        binding: { dispatchId: expected.dispatchId },
      });
      return { sent: true, requestDigest: sent.request.requestDigest };
    },
    containVisibleAgent: async ({ agentId, effectId: explicitEffectId = null, runtimeReceipt, reason = 'contain' }) => {
      const effectId = explicitEffectId ?? runtimeReceipt?.hostSpawnReceipt?.effectId ?? (agentId ? receipts.get(agentId)?.effectId : null) ?? null;
      if (effectId) {
        const effect = await journal.read(effectId, { required: false });
        if (effect) {
          const contained = await containEffect(effect, { reason });
          return { contained: true, effectId: contained.effectId, outcome: contained.outcome };
        }
      }
      const killed = await hostRequest({
        operation: 'interrupt',
        tool: 'manage_subagents',
        arguments: { Action: 'kill', ConversationIds: [agentId] },
        binding: { agentId, reason },
      });
      const verified = await listAll({ agentId, reason: 'verify-containment' });
      const stillPresent = verified.agents.some(item => item.conversationId === agentId);
      if (stillPresent) {
        throw Object.assign(new Error(`Antigravity subagent containment failed for ${agentId}.`), { code: 'ANTIGRAVITY_SUBAGENT_CONTAINMENT_UNVERIFIED' });
      }
      return {
        contained: true,
        outcome: {
          reason,
          disposition: killed.result?.killed ? 'interrupted' : 'not-observed',
          target: agentId,
          interruptRequestDigest: killed.request.requestDigest,
          verificationRequestDigest: verified.request.requestDigest,
        },
      };
    },
    interruptVisibleAgent: async ({ agentId }) => {
      const killed = await hostRequest({
        operation: 'interrupt',
        tool: 'manage_subagents',
        arguments: { Action: 'kill', ConversationIds: [agentId] },
        binding: { agentId, reason: 'interrupt' },
      });
      return { interrupted: Boolean(killed.result?.killed), requestDigest: killed.request.requestDigest };
    },
  });

  return { adapter, journal, contract: ANTIGRAVITY_SUBAGENT_NATIVE_CONTRACT };
};
