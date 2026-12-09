import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { digestJson, sha256 } from '../../../common/canonical.mjs';
import { assert } from '../../../common/errors.mjs';
import { assertInside } from '../../../common/paths.mjs';
import { harnessControlRoot } from '../../../common/write-boundary.mjs';
import { envelope } from '../contracts.mjs';
import { createManagedOutputSession, DEFAULT_PROCESS_OUTPUTS, prepareSandboxLaunch, replaceOutputTokens } from '../execution/managed-output.mjs';
import { hasResourceHeadroom, runResourceBounded } from '../execution/resource-guard.mjs';
import { gateFallbackLimits, gateResourceLimits } from '../execution/resource-policy.mjs';

// These are admission failures before a child starts. Wait within this Gate,
// without taking over an existing supervisor slot or retrying a failed child.
export const retryGateResourceAdmission = async (launch, onProgress, pause = delay) => {
  const intervalMs = 5000;
  const maxWaits = 6;
  for (let waits = 0; ; waits++) {
    try { return await launch(); }
    catch (error) {
      if (!['RESOURCE_HOST_HEADROOM_LOW', 'RESOURCE_SLOT_BUSY'].includes(error.code) || waits === maxWaits) throw error;
      onProgress?.({ phase: 'process-resource-wait', code: error.code, waitedMs: waits * intervalMs, limitMs: maxWaits * intervalMs });
      await pause(intervalMs);
    }
  }
};

const run = ({ executable, args, cwd, env, timeoutMs, onSpawn, onProgress = null, resourceRoot, executionPolicy }) => new Promise(resolveRun => {
  // Windows cannot launch npm-style .cmd shims through spawn without a shell.
  const windowsCommand = process.platform === 'win32' && (/\.(?:cmd|bat)$/i.test(executable) || /^(?:npm|npx|pnpm|yarn)$/i.test(executable));
  if (windowsCommand && [executable, ...args].some(value => /["&|<>^%!()\r\n]/.test(value))) {
    resolveRun({ exitCode: null, signal: null, stdout: '', stderr: '', environmentError: { code: 'GATE_WINDOWS_COMMAND_UNSAFE', message: 'Windows command shim contains a shell control character.' } });
    return;
  }
  if (process.platform === 'win32') {
    const launch = windowsCommand
      ? { executable: process.env.ComSpec, args: ['/d', '/s', '/c', `"${[executable, ...args].map(value => /\s/.test(value) || !value ? `"${value}"` : value).join(' ')}"`], cwd, environment: env }
      : { executable, args, cwd, environment: env };
    const primary = gateResourceLimits(executionPolicy, timeoutMs);
    const fallback = gateFallbackLimits(executionPolicy, primary);
    const runGuarded = limits => runResourceBounded({ launch, resourceRoot, limits, onSpawn, onProgress });
    const launchGate = async () => {
      try { return await runGuarded(primary); }
      catch (error) {
        if (error.code !== 'RESOURCE_HOST_HEADROOM_LOW' || !fallback || !hasResourceHeadroom(fallback.memoryBytes)) throw error;
        onProgress?.({ phase: 'process-resource-fallback', code: error.code, memoryBytes: fallback.memoryBytes,
          configuredMemoryBytes: primary.memoryBytes });
        return runGuarded(fallback);
      }
    };
    resolveRun((executionPolicy ? retryGateResourceAdmission(launchGate, onProgress) : launchGate()).then(result => {
      if (result.environmentError?.code === 'PROCESS_RESOURCE_TIMEOUT') {
        result.environmentError = { code: 'GATE_PROCESS_TIMEOUT', message: `Gate process exceeded its ${timeoutMs} ms timeout.`, timeoutMs };
        onProgress?.({ phase: 'process-timeout', ...result.environmentError });
      }
      onProgress?.({ phase: 'process-finished', exitCode: result.exitCode, signal: result.signal });
      return result;
    }));
    return;
  }
  const child = spawn(executable, args, { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], shell: windowsCommand });
  onSpawn(child);
  onProgress?.({ phase: 'process-started', processId: child.pid ?? null });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { const text = String(chunk); stdout += text; onProgress?.({ phase: 'output', stream: 'stdout', text }); });
  child.stderr.on('data', chunk => { const text = String(chunk); stderr += text; onProgress?.({ phase: 'output', stream: 'stderr', text }); });
  let timeoutError = null;
  const timer = timeoutMs > 0 ? setTimeout(() => {
    if (!child.kill('SIGTERM')) return;
    timeoutError = { code: 'GATE_PROCESS_TIMEOUT', message: `Gate process exceeded its ${timeoutMs} ms timeout.`, timeoutMs };
    onProgress?.({ phase: 'process-timeout', ...timeoutError });
  }, timeoutMs) : null;
  child.on('error', error => { clearTimeout(timer); onProgress?.({ phase: 'process-error', code: error.code ?? 'SPAWN_FAILED', message: error.message }); resolveRun({ exitCode: null, signal: null, stdout, stderr, environmentError: { code: error.code ?? 'SPAWN_FAILED', message: error.message } }); });
  child.on('close', (exitCode, signal) => { clearTimeout(timer); onProgress?.({ phase: 'process-finished', exitCode, signal }); resolveRun({ exitCode, signal, stdout, stderr, environmentError: timeoutError }); });
});

export const createProcessGateExecutor = ({ manifest, workspaceRoot, allowlist, baseEnvironment = {}, temporaryRoot, controlRoot, executionPolicy = null, outputDeclarations = manifest.execution?.outputs ?? DEFAULT_PROCESS_OUTPUTS, sandbox = null, resolveSandbox = null, sandboxMode = manifest.execution?.sandbox?.mode ?? 'optional', monitorIntervalMs = 100, onProgress = null }) => ({
  async execute(spec) {
    assert(typeof onProgress === 'function', 'PROCESS_PROGRESS_OBSERVER_REQUIRED', 'Process Gate execution requires a live progress observer.');
    const allowed = allowlist.find(item => item.id === spec.commandId);
    assert(allowed, 'GATE_COMMAND_DENIED', `Gate command is not allowlisted: ${spec.commandId}`);
    const cwd = assertInside(workspaceRoot, resolve(workspaceRoot, spec.cwd ?? allowed.cwd ?? '.'), 'gate cwd');
    const declarations = spec.outputs ?? allowed.outputs ?? outputDeclarations;
    // Windows PowerShell can hang before script startup when its TEMP path is
    // long. Keep the complete operation ID in the receipt, not on disk.
    const session = createManagedOutputSession({ root: temporaryRoot, controlRoot, operationId: `${spec.id}-${Date.now()}`,
      directoryName: process.platform === 'win32' ? randomBytes(10).toString('hex') : undefined, declarations });
    const startedAt = new Date().toISOString();
    let result;
    let outputReceipt;
    let sandboxReceipt = null;
    try {
      onProgress({ gateId: spec.id, phase: 'started', commandId: spec.commandId, startedAt });
      const prepared = await session.prepare();
      const requestedLaunch = { executable: allowed.executable, args: [...(allowed.args ?? []), ...(spec.args ?? [])].map(value => replaceOutputTokens(value, session.paths)), cwd, environment: { ...process.env, ...baseEnvironment, ...(allowed.environment ?? {}), ...prepared.environment } };
      const selectedSandbox = resolveSandbox ? resolveSandbox({ spec, allowed }) : sandbox;
      const sandboxed = await prepareSandboxLaunch({ sandbox: selectedSandbox, mode: spec.sandboxMode ?? allowed.sandboxMode ?? sandboxMode, launch: requestedLaunch });
      sandboxReceipt = sandboxed.receipt;
      result = await run({ executable: sandboxed.launch.executable, args: sandboxed.launch.args, cwd: sandboxed.launch.cwd, env: sandboxed.launch.environment, executionPolicy, timeoutMs: Number(spec.timeoutMs ?? allowed.timeoutMs ?? 0), resourceRoot: resolve(harnessControlRoot(controlRoot), '.tmp', 'bounded-processes'), onSpawn: child => session.monitor(child, { intervalMs: monitorIntervalMs }), onProgress: event => onProgress({ gateId: spec.id, ...event }) });
    } catch (error) {
      result = { exitCode: null, signal: null, stdout: '', stderr: '', environmentError: { code: error.code ?? 'GATE_EXECUTION_FAILED', message: error.message } };
    } finally {
      outputReceipt = await session.finish({ reason: result ? 'gate-finished' : 'gate-failed', sandboxReceipt });
    }
    const finishedAt = new Date().toISOString();
    const status = outputReceipt.status === 'budget-exceeded' ? 'budget-exceeded' : result.environmentError || result.signal ? 'environment-failed' : result.exitCode === 0 ? 'passed' : 'failed';
    const payload = { operation: 'gate', gateId: spec.id, commandId: spec.commandId, status, exitCode: result.exitCode, signal: result.signal, environmentError: result.environmentError ?? null, stdout: result.stdout, stderr: result.stderr, outputDigest: sha256(`${result.stdout}\0${result.stderr}`), specDigest: digestJson(spec), outputReceipt, sandboxReceipt, ...(result.resourceReceipt ? { resourceReceipt: result.resourceReceipt } : {}), startedAt, finishedAt };
    onProgress({ gateId: spec.id, phase: 'finished', status, exitCode: result.exitCode, signal: result.signal, finishedAt });
    return envelope(manifest, 'receipt', payload);
  },
});
