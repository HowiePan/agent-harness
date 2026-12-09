#!/usr/bin/env node
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRolloutSpawnClaims } from '../lib/codex-rollout-spawn-claim.mjs';

const main = async () => {
  const [dataFlag, dataRoot, idFlag, requestId, digestFlag, requestDigest, extra] = process.argv.slice(2);
  if (dataFlag !== '--data-root' || !isAbsolute(dataRoot ?? '') || idFlag !== '--request-id'
    || digestFlag !== '--request-digest' || !requestDigest || extra !== undefined || !process.env.CODEX_SESSION_ID) {
    throw Object.assign(new Error('Use the emitted data root, request ID and digest in the active Codex session.'),
      { code: 'LOCAL_SOURCE_HOST_CLAIM_ARGUMENTS_INVALID' });
  }
  const controlRoot = fileURLToPath(new URL('../../../../', import.meta.url));
  const sessionId = process.env.CODEX_SESSION_ID;
  await createRolloutSpawnClaims({ controlRoot, dataRoot, sessionId }).claim({ requestId, requestDigest });
  return { ok: true, sessionId, requestId, requestDigest };
};

main().then(result => process.stdout.write(`${JSON.stringify(result)}\n`)).catch(error => {
  process.stderr.write(`${JSON.stringify({ ok: false, code: error.code ?? 'UNEXPECTED_ERROR', message: error.message })}\n`);
  process.exitCode = 1;
});
