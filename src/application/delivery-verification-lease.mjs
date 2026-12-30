import { assert } from '../common/errors.mjs';

export const DEFAULT_VERIFICATION_HEARTBEAT_INTERVAL_MS = 180000;

/** A live deterministic verifier still owns its result Lease until commit. */
export const withVerificationLease = async ({ kernel, authorityStore, state, lease, commandId, intervalMs }, operation) => {
  const timeoutMs = Number(lease?.heartbeatTimeoutMs ?? 600000);
  const resolvedIntervalMs = intervalMs !== undefined
    ? Number(intervalMs)
    : Math.max(1000, Math.min(DEFAULT_VERIFICATION_HEARTBEAT_INTERVAL_MS, timeoutMs - 15000));
  assert(Number.isFinite(resolvedIntervalMs) && resolvedIntervalMs > 0,
    'DELIVERY_VERIFICATION_HEARTBEAT_INTERVAL_INVALID', 'Verification heartbeat interval must be a positive number of milliseconds.');
  let sequence = 0;
  let pending = Promise.resolve();
  let failure = null;
  const pulse = async () => {
    const current = await authorityStore.read(state.projectId, state.runId);
    assert(current.epoch === state.epoch && current.generation === state.generation,
      'DELIVERY_VERIFICATION_EPOCH_CHANGED', 'Verification cannot renew a superseded transport.');
    await kernel.heartbeat(state.projectId, state.runId, { leaseId: lease.leaseId, agentId: lease.agentId,
      progress: 'delivery-verification' }, { expectedRevision: current.revision, commandId: `${commandId}.verification-heartbeat.${sequence++}` });
  };
  await pulse();
  const timer = setInterval(() => { pending = pending.then(pulse).catch(error => { failure ??= error; }); }, resolvedIntervalMs);
  try { return await operation(); }
  finally { clearInterval(timer); await pending; if (failure) throw failure; }
};
