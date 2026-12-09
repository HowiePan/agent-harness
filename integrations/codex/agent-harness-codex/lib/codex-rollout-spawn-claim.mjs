import { mkdir, realpath } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { digestJson } from '../../../../src/common/canonical.mjs';
import { assertHarnessWritePath } from '../../../../src/common/write-boundary.mjs';
import { atomicWriteJson, readJson, withDirectoryLock } from '../../../../src/kernel/atomic-io.mjs';
import { isVisibleCoordinatorRunning } from './visible-coordination-monitor.mjs';

const requireClaim = (condition, code, message) => {
  if (!condition) throw Object.assign(new Error(message), { code });
};

const processAlive = pid => {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    // The sandbox can see the Coordinator PID without permission to signal it.
    // Its identity is verified separately against the running-command record.
    return error.code === 'EPERM';
  }
};

export const createRolloutSpawnClaims = ({ controlRoot, dataRoot, sessionId, command, cwd = process.cwd(),
  now = Date.now, isAlive = processAlive } = {}) => {
  const root = assertHarnessWritePath(resolve(dataRoot, 'host-bridge', 'rollout-spawn-claims'),
    'Codex rollout spawn claims', controlRoot);
  const fileFor = ({ requestId, requestDigest }) => {
    requireClaim(/^host_request_[A-Za-z0-9_-]{1,100}$/.test(requestId ?? '') && /^[a-f0-9]{64}$/.test(requestDigest ?? ''),
      'CODEX_ROLLOUT_SPAWN_CLAIM_INVALID', 'Spawn claim requires the exact request ID and digest.');
    return assertHarnessWritePath(resolve(root, `${requestId}.json`), 'Codex rollout spawn claim', controlRoot);
  };
  const locked = async (request, update) => {
    const file = fileFor(request);
    await mkdir(dirname(file), { recursive: true });
    return withDirectoryLock(`${file}.lock`, async () => {
      const stored = await readJson(file, null);
      let current = null;
      if (stored) {
        const { digest, ...body } = stored;
        requireClaim(digest === digestJson(body) && body.requestId === request.requestId
          && body.requestDigest === request.requestDigest && body.sessionId === sessionId,
        'CODEX_ROLLOUT_SPAWN_CLAIM_MISMATCH', 'Spawn claim differs from the pending request or session.');
        current = body;
      }
      const next = await update(current);
      if (next !== current) await atomicWriteJson(file, { ...next, digest: digestJson(next) }, { root: controlRoot });
      return next;
    }, { root: controlRoot });
  };
  return {
    open: (request, expiresAt) => locked(request, async current => {
      requireClaim(!current && request.sessionId === sessionId && request.operation === 'spawn'
        && request.tool === 'collaboration.spawn_agent' && command?.commandId && command?.intentDigest, 'CODEX_ROLLOUT_SPAWN_CLAIM_INVALID',
      'Only a fresh, bound native spawn can open a claim.');
      return { version: '1.0', requestId: request.requestId, requestDigest: request.requestDigest,
        sessionId, command, workspaceRoot: await realpath(cwd), coordinatorPid: process.pid,
        expiresAt, claimedAt: null, closed: false };
    }),
    claim: request => locked(request, async current => {
      requireClaim(current && !current.closed && current.expiresAt > now() && isAlive(current.coordinatorPid),
        'CODEX_ROLLOUT_SPAWN_CLAIM_INACTIVE', 'The Coordinator has no live claim window for this spawn.');
      requireClaim(current.workspaceRoot === await realpath(cwd),
        'CODEX_ROLLOUT_SPAWN_CLAIM_WORKSPACE_MISMATCH', 'Spawn claim must be made in the exact Coordinator checkout.');
      requireClaim(await isVisibleCoordinatorRunning({ controlRoot, dataRoot, ...current.command,
        sessionId, pid: current.coordinatorPid }), 'CODEX_ROLLOUT_SPAWN_CLAIM_INACTIVE',
      'The native command no longer owns a live Coordinator.');
      requireClaim(current.claimedAt === null, 'CODEX_ROLLOUT_SPAWN_ALREADY_CLAIMED',
        'The native spawn was already claimed. Keep observing its original result.');
      const claimedAt = now();
      requireClaim(current.expiresAt > claimedAt, 'CODEX_ROLLOUT_SPAWN_CLAIM_INACTIVE', 'The spawn claim window expired.');
      return { ...current, claimedAt };
    }),
    extend: (request, expiresAt) => locked(request, current => {
      requireClaim(current && !current.closed && current.coordinatorPid === process.pid,
        'CODEX_ROLLOUT_SPAWN_CLAIM_INACTIVE', 'Only its live Coordinator can extend the pending window.');
      return current.claimedAt === null ? { ...current, expiresAt } : current;
    }),
    close: request => locked(request, current => {
      requireClaim(current && current.coordinatorPid === process.pid, 'CODEX_ROLLOUT_SPAWN_CLAIM_INACTIVE',
        'Only its Coordinator can close the spawn claim.');
      return current.closed ? current : { ...current, closed: true };
    }),
  };
};
