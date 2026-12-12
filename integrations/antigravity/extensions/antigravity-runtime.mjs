import { defineExtensionPack } from '../../../src/platform/extensions/contract.mjs';
import { ANTIGRAVITY_RUNTIME_MANIFEST, createAntigravityRuntime } from '../runtime/antigravity-runtime.mjs';

export { ANTIGRAVITY_RUNTIME_MANIFEST, createAntigravityRuntime, createAntigravityVisibleHostAdapter } from '../runtime/antigravity-runtime.mjs';

export const extensionPack = defineExtensionPack({
  id: 'antigravity-runtime',
  version: '1.0.0',
  plugins: [
    {
      manifest: ANTIGRAVITY_RUNTIME_MANIFEST,
      create: ({ agentAdapter }) => createAntigravityRuntime(agentAdapter),
    },
  ],
});

export default extensionPack;
