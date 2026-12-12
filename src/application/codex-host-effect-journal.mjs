import { readFileSync } from 'node:fs';
import {
  VisibleHostEffectJournal,
  isTerminalVisibleHostEffect,
  validateVisibleHostEffect,
  visibleHostEffectDigest,
} from './visible-host-effect-journal.mjs';

const schema = JSON.parse(readFileSync(new URL('../../schemas/codex-host-effect.schema.json', import.meta.url), 'utf8'));

export const codexHostEffectDigest = visibleHostEffectDigest;

export const validateCodexHostEffect = effect => validateVisibleHostEffect(effect, {
  schema,
  invalidCode: 'CODEX_HOST_EFFECT_INVALID',
  digestCode: 'CODEX_HOST_EFFECT_DIGEST_MISMATCH',
  label: 'Codex Host Effect',
});

export class CodexHostEffectJournal extends VisibleHostEffectJournal {
  constructor({ controlRoot, dataRoot, contract, now = () => new Date().toISOString() }) {
    super({
      controlRoot,
      dataRoot,
      contract,
      channel: 'codex-collaboration',
      kind: 'codex-collaboration-host-effect',
      idPrefix: 'codex_host_effect',
      schema,
      label: 'Codex Host Effect',
      errorCodes: {
        contractRequired: 'CODEX_HOST_CONTRACT_REQUIRED',
        invalid: 'CODEX_HOST_EFFECT_INVALID',
        digestMismatch: 'CODEX_HOST_EFFECT_DIGEST_MISMATCH',
        notFound: 'CODEX_HOST_EFFECT_NOT_FOUND',
        conflict: 'CODEX_HOST_EFFECT_CONFLICT',
        revisionConflict: 'CODEX_HOST_EFFECT_REVISION_CONFLICT',
        transitionInvalid: 'CODEX_HOST_EFFECT_TRANSITION_INVALID',
        absenceProofInvalid: 'CODEX_HOST_EFFECT_ABSENCE_PROOF_INVALID',
      },
      now,
    });
  }
}

export const isTerminalCodexHostEffect = isTerminalVisibleHostEffect;
