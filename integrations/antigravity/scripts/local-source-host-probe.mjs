#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { digestJson } from '../../../src/common/canonical.mjs';
import { validateAntigravityReleaseBinding } from '../lib/active-release-binding.mjs';
import { createAntigravityTranscriptHostExchange } from '../lib/antigravity-transcript-host-exchange.mjs';

const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };

const parseArguments = input => {
  const args = [...input];
  const take = flag => {
    const index = args.indexOf(flag);
    if (index < 0 || index + 1 >= args.length) fail('LOCAL_SOURCE_PROBE_ARGS_INVALID', `Missing ${flag}`);
    return args.splice(index, 2)[1];
  };
  const takeOptional = flag => {
    const index = args.indexOf(flag);
    if (index < 0) return null;
    if (index + 1 >= args.length) fail('LOCAL_SOURCE_PROBE_ARGS_INVALID', `Missing ${flag}`);
    return args.splice(index, 2)[1];
  };
  const bindingsDir = resolve(take('--bindings-dir'));
  const conversationId = takeOptional('--conversation-id') ?? process.env.ANTIGRAVITY_CONVERSATION_ID ?? null;
  const transcriptPath = takeOptional('--transcript-path') ?? process.env.ANTIGRAVITY_TRANSCRIPT_PATH ?? null;
  const timeoutMs = Number(takeOptional('--timeout-ms') ?? 120000);
  if (args.length) fail('LOCAL_SOURCE_PROBE_ARGS_INVALID', `Unknown arguments: ${args.join(' ')}`);
  return { bindingsDir, conversationId, transcriptPath, timeoutMs };
};

export const runAntigravityHostProbe = async ({ bindingsDir, conversationId, transcriptPath = null, timeoutMs = 120000, expectedCwd = process.cwd() } = {}) => {
  const bindings = JSON.parse(await readFile(resolve(bindingsDir, 'bindings.json'), 'utf8'));
  const active = await validateAntigravityReleaseBinding({
    controlRoot: bindings.harness.controlRoot,
    dataRoot: bindings.harness.dataRoot,
    entrypoint: bindings.harness.entrypoint,
    declaredRelease: bindings.harness.release,
  });
  const exchange = createAntigravityTranscriptHostExchange({
    controlRoot: bindings.harness.controlRoot,
    dataRoot: bindings.harness.dataRoot,
    conversationId,
    transcriptPath,
    expectedCwd,
    responseTimeoutMs: timeoutMs,
  });
  try {
    const body = {
      protocolVersion: '1.0',
      kind: 'antigravity-visible-host-request',
      tool: 'manage_subagents',
      arguments: { Action: 'list' },
      sessionId: conversationId,
      requestId: `host_request_probe_${Date.now()}`,
      operation: 'inspect',
      binding: { probe: 'antigravity-local-source-host-probe' },
      createdAt: new Date().toISOString(),
    };
    const request = { ...body, requestDigest: digestJson(body) };
    const result = await exchange.exchange(request);
    return { ok: true, mode: active.mode, conversationId, agents: Array.isArray(result?.agents) ? result.agents : [] };
  } finally {
    exchange.close();
  }
};

const main = async () => {
  const args = parseArguments(process.argv.slice(2));
  const result = await runAntigravityHostProbe(args);
  process.stdout.write(`${JSON.stringify(result)}\n`);
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    process.stderr.write(`${JSON.stringify({ ok: false, code: error.code ?? 'LOCAL_SOURCE_PROBE_FAILED', message: error.message })}\n`);
    process.exitCode = 1;
  });
}
