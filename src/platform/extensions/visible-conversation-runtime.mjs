import { defineExtensionPack } from './contract.mjs';
import {
  VISIBLE_CONVERSATION_RUNTIME_MANIFEST,
  createVisibleConversationRuntime,
} from '../plugins/modules/visible-conversation-runtime-plugin.mjs';

export { VISIBLE_CONVERSATION_RUNTIME_MANIFEST, createVisibleConversationRuntime };

export const extensionPack = defineExtensionPack({
  id: 'visible-runtime',
  version: '1.0.0',
  plugins: [
    {
      manifest: VISIBLE_CONVERSATION_RUNTIME_MANIFEST,
      create: ({ agentAdapter }) => createVisibleConversationRuntime(agentAdapter),
    },
  ],
});

export default extensionPack;
