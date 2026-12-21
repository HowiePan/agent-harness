import { defineCommandManifest } from '../../platform/extensions/command-contract.mjs';

export const createDeliveryCommandManifest = ({ id = 'delivery-lifecycle-commands', profileId = 'delivery-lifecycle', workflowId = 'delivery-lifecycle' } = {}) => defineCommandManifest({
  protocolVersion: '1.0',
  id,
  profileId,
  workflowId,
  actions: {
    full: { targetKind: 'version', presets: { default: { scope: 'requirement-intake..delivery-receipt', stateChanging: true } } },
    requirements: {
      aliases: ['req'], targetKind: 'version', defaultPreset: 'full', presets: {
        full: { scope: 'requirement-intake..canonical-requirement', stateChanging: true },
        'expand-to-plan': { scope: 'requirement-expansion..version-plan', stateChanging: true },
        direct: { scope: 'requirement-intake..version-plan', stateChanging: true },
        'plan-only': { scope: 'version-planning', stateChanging: true },
      },
    },
    plan: { targetKind: 'version', presets: { default: { scope: 'version-planning', stateChanging: true } } },
    replan: { targetKind: 'version', presets: {
      default: { scope: 'version-planning-revision', stateChanging: true },
      change: { scope: 'version-planning-revision', stateChanging: true, argumentPrefix: 'change:' },
    } },
    amend: { targetKind: 'version', presets: {
      change: { scope: 'version-planning-amendment', stateChanging: true, argumentPrefix: 'change:' },
    }, defaultPreset: 'change' },
    implement: { aliases: ['impl'], targetKind: 'version', presets: { default: { scope: 'implementation..quality', stateChanging: true, sourcePolicy: 'review-and-repair' } } },
    scope: { targetKind: 'version', presets: { default: { scope: 'scope-resolution', stateChanging: true } } },
    quality: {
      aliases: ['qa'], targetKind: 'version', defaultPreset: 'full', presets: {
        full: { scope: 'quality', stateChanging: true, sourcePolicy: 'review-and-repair' },
        'review-only': { scope: 'quality', stateChanging: true, sourcePolicy: 'read-only' },
        recheck: { scope: 'quality-recheck', stateChanging: true, sourcePolicy: 'read-only' },
        closeout: { scope: 'quality-closeout', stateChanging: true, sourcePolicy: 'read-only' },
        certify: { scope: 'quality-certify', stateChanging: true, sourcePolicy: 'read-only' },
        'repair-known': { scope: 'quality-repair', stateChanging: true, sourcePolicy: 'repair' },
        'release-exhaustive': { scope: 'quality', stateChanging: true, sourcePolicy: 'review-and-repair' },
      },
    },
    docs: { targetKind: 'version', presets: { default: { scope: 'docs-closeout', stateChanging: true } } },
    prerelease: { targetKind: 'version', presets: { default: { scope: 'release-preparation..release-candidate', stateChanging: true } } },
    release: { targetKind: 'version', presets: { default: { scope: 'version-release-promotion', stateChanging: true, effectClasses: ['formal-version-release'] } } },
    review: { targetKind: 'version', presets: { default: { scope: 'user-code-review', stateChanging: true, sourcePolicy: 'read-only' } } },
    deliver: { targetKind: 'version', presets: { default: { scope: 'delivery-receipt', stateChanging: true } } },
    status: { targetKind: 'version-or-run-id', presets: { default: { scope: 'status', stateChanging: false } } },
    recover: {
      targetKind: 'run-id', defaultPreset: 'assess', presets: {
        assess: { scope: 'recovery-assessment', stateChanging: false },
        hard: { scope: 'hard-recovery', stateChanging: true, replayability: 'authority-only', effectClasses: ['authority-epoch-transition', 'transport-invalidation', 'completion-revalidation', 'rollback-snapshot'] },
      },
    },
  },
});

export const deliveryLifecycleCommandManifest = createDeliveryCommandManifest();
