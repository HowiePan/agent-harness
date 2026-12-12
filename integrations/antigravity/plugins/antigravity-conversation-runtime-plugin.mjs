import { ANTIGRAVITY_RUNTIME_MANIFEST as manifest, createAntigravityRuntime } from '../runtime/antigravity-runtime.mjs';

export { manifest };
export const createPlugin = (_config, context) => createAntigravityRuntime(context?.adapter);
