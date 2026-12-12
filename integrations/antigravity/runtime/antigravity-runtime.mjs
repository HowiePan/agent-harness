import { createCallbackRuntime } from '../../../src/platform/plugins/runtime/callback-runtime.mjs';
import { createVisibleHostAdapter, isVisibleHostAdapter } from '../../../src/platform/plugins/runtime/visible-host-adapter.mjs';

export const ANTIGRAVITY_RUNTIME_MANIFEST = Object.freeze({
  id: 'antigravity-conversation-runtime',
  kind: 'agent-runtime',
  version: '1.0.0',
  capabilities: [
    'spawn',
    'wait',
    'send',
    'heartbeat',
    'interrupt',
    'structured-result',
    'user-visible',
    'host-orchestrated',
    'workspace-shared',
  ],
  permissions: ['agent.conversation'],
});

const missingHostAdapter = () => {
  const unavailable = async () => {
    const error = new Error('Antigravity conversation Runtime requires the interactive host to create and monitor a visible subagent.');
    error.code = 'VISIBLE_AGENT_HOST_REQUIRED';
    throw error;
  };
  return { spawn: unavailable, wait: unavailable, send: unavailable, heartbeat: unavailable, interrupt: unavailable };
};

export const createAntigravityVisibleHostAdapter = host => createVisibleHostAdapter({
  ...host,
  provider: 'antigravity-host',
  adapterVersion: host?.adapterVersion ?? '1.0.0',
});

export const createAntigravityRuntime = adapter => {
  const resolved = isVisibleHostAdapter(adapter)
    ? adapter
    : adapter?.inspectVisibleAgent
      ? createAntigravityVisibleHostAdapter(adapter)
      : adapter?.verifyVisibleLease || adapter?.heartbeatVisibleAgent
        ? (() => {
            throw Object.assign(
              new Error('Antigravity conversation Runtime requires a host adapter created by createAntigravityVisibleHostAdapter().'),
              { code: 'VISIBLE_AGENT_HOST_ADAPTER_REQUIRED' },
            );
          })()
        : adapter?.spawn
          ? adapter
          : missingHostAdapter();
  return createCallbackRuntime({ manifest: ANTIGRAVITY_RUNTIME_MANIFEST, adapter: resolved });
};
