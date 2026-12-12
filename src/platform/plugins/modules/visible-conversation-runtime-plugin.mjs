import { createCallbackRuntime } from '../runtime/callback-runtime.mjs';
import { createVisibleHostAdapter, isVisibleHostAdapter } from '../runtime/visible-host-adapter.mjs';

export const VISIBLE_CONVERSATION_RUNTIME_MANIFEST = Object.freeze({
  id: 'visible-conversation-runtime',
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
    const error = new Error('Visible conversation Runtime requires an interactive host to create and monitor a visible child Agent.');
    error.code = 'VISIBLE_AGENT_HOST_REQUIRED';
    throw error;
  };
  return { spawn: unavailable, wait: unavailable, send: unavailable, heartbeat: unavailable, interrupt: unavailable };
};

export const createVisibleConversationRuntime = adapter => {
  const resolved = isVisibleHostAdapter(adapter)
    ? adapter
    : adapter?.inspectVisibleAgent
      ? createVisibleHostAdapter(adapter)
      : adapter?.verifyVisibleLease || adapter?.heartbeatVisibleAgent
        ? (() => {
            throw Object.assign(
              new Error('Visible conversation Runtime requires a host adapter created by createVisibleHostAdapter().'),
              { code: 'VISIBLE_AGENT_HOST_ADAPTER_REQUIRED' },
            );
          })()
        : adapter?.spawn
          ? adapter
          : missingHostAdapter();
  return createCallbackRuntime({ manifest: VISIBLE_CONVERSATION_RUNTIME_MANIFEST, adapter: resolved });
};

export const manifest = VISIBLE_CONVERSATION_RUNTIME_MANIFEST;
export const createPlugin = (_config, context) => createVisibleConversationRuntime(context?.adapter);
