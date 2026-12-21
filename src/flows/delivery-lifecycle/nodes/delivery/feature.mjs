import { assert } from '../../../../common/errors.mjs';

/** Build delivery Features from an explicitly installed business variant. */

export const createDeliveryTemplates = ({ actionPaths, forbiddenPaths = ['.git', '.agent-harness-data'], qualityRootPrefix = 'delivery' } = {}) => {
  const safeForbidden = [...new Set(['.git', '.agent-harness-data', ...(forbiddenPaths ?? []).filter(p => !p.includes(':') && !p.startsWith('/'))])];
  const makeFeature = ({ action, target, stage, dependsOn = [], allowedPaths = [], sourcePolicy = 'write', qualityFindingPolicy = 'repair-and-rereview', ownerRole = 'operator', qualityReview = false, sourceDigest, knownFindingInventory = null, verificationOutputPaths = [], repairScopePaths = [], findingScopePaths = [] }) => ({
    id: `${action}/${target}`,
    executionClass: 'agent-reasoning', kind: action, ownerRole,
    logicalRoot: `${action}:${target}`, laneId: qualityReview ? 'quality' : action,
    acceptance: qualityReview
      ? [`Perform a complete read-only review of ${target} against authoritative version documents and the current workspace source digest.`, 'Run relevant focused checks and cite non-empty evidence for every P0-P3 finding.', 'Return an exact structured result; do not modify the workspace during review.']
      : [`Complete the declared ${action} scope for ${target}.`, 'Return structured evidence and an exact changedFiles list.'],
    steps: qualityReview
      ? [{ id: 'review', title: `Review ${target} completely without workspace writes.` }, { id: 'report', title: 'Report every P0-P3 finding and supporting evidence.' }]
      : [{ id: 'execute', title: `Execute ${action} for ${target}.` }],
    dependsOn, allowedPaths: qualityReview ? [] : [...allowedPaths],
    forbiddenPaths: verificationOutputPaths.length && (sourcePolicy === 'write' || qualityFindingPolicy === 'repair-and-rereview')
      ? safeForbidden.filter(path => !verificationOutputPaths.includes(path)) : [...safeForbidden],
    conflictKeys: [`${target}-${qualityReview ? 'quality-review' : action}`], gatePlan: [],
    metadata: { stage, sourcePolicy, target, version: target, allowDynamicDecomposition: stage === 'implementation' && !qualityReview && allowedPaths.length > 0,
      ...(sourcePolicy === 'write' ? { verificationOutputPaths: structuredClone(verificationOutputPaths) } : {}),
      ...(qualityReview ? { qualityReview: true, qualityFindingPolicy, qualityRoot: `${qualityRootPrefix}:${target}`, reviewRound: 1, reviewSourceDigest: sourceDigest, ...(knownFindingInventory ? { knownFindingInventory: structuredClone(knownFindingInventory) } : {}), qualityContext: { target, version: target, verificationOutputPaths: structuredClone(verificationOutputPaths), repairScopePaths: structuredClone(repairScopePaths), findingScopePaths: structuredClone(findingScopePaths), ...(knownFindingInventory ? { knownFindingInventory: structuredClone(knownFindingInventory) } : {}) } } : {}),
    },
  });

  const stageTemplate = ({ context, node, dependsOn }) => {
    const readOnly = node.readOnly || context.intent.sourcePolicy === 'read-only' || node.qualityReview;
    const pathsSource = context.intent?.actionPaths ?? context.project?.policy?.actionPaths ?? actionPaths ?? {};
    const pathsForAction = ['requirements-intake', 'requirement-expansion', 'canonical-requirement'].includes(node.action) ? pathsSource.requirements : pathsSource[node.action];
    let resolvedPaths = Array.isArray(pathsForAction) ? pathsForAction : [];
    if (context.intent.action === 'amend' && node.stage === 'version-planning') {
      const root = context.intent.planRevision?.amendmentScope?.artifactRoot;
      const bounds = pathsSource.amend ?? pathsSource.replan ?? pathsSource.plan ?? [];
      assert(root && bounds.some(path => root === path || root.startsWith(`${path}/`)),
        'PLAN_AMENDMENT_OUTPUT_SCOPE_INVALID', 'Amendment output must fit the Descriptor planning scope.');
      resolvedPaths = [root];
    }
    const feature = makeFeature({ action: node.action, target: context.intent.target, stage: node.stage, dependsOn,
      allowedPaths: readOnly ? [] : resolvedPaths, sourcePolicy: readOnly ? 'read-only' : 'write',
      ownerRole: node.qualityReview || node.readOnly || node.action === 'review' ? 'reviewer' : 'operator', qualityReview: Boolean(node.qualityReview),
      qualityFindingPolicy: context.intent.sourcePolicy === 'read-only' ? 'record-only' : 'repair-and-rereview', sourceDigest: context.sourceDigest, knownFindingInventory: context.intent.knownFindingInventory ?? null,
      verificationOutputPaths: context.intent.sourcePolicy === 'read-only' ? [] : context.project?.policy?.qualityVerificationOutputs ?? [],
      repairScopePaths: pathsSource.implement ?? [], findingScopePaths: context.project?.policy?.qualityFindingPaths ?? [] });
    if (node.stage === 'quality-closeout') feature.metadata.qualityCloseout = structuredClone(context.intent.qualityCloseout);
    if (node.stage === 'quality-certify') feature.metadata.qualityCertify = structuredClone(context.intent.qualityCertify);
    if (node.stage === 'implementation' && !readOnly) {
      const retries = context.project?.policy?.implementationVerificationRepairRetries ?? 0;
      assert(Number.isInteger(retries) && retries >= 0 && retries <= 2, 'IMPLEMENTATION_VERIFICATION_RETRIES_INVALID', 'Implementation verification repair retries must be an integer from 0 to 2.');
      feature.metadata.verificationRepairRetries = retries;
      const progressRetries = 16;
      feature.metadata.implementationProgressRetries = progressRetries;
      feature.attemptLimit = Math.max(feature.attemptLimit ?? 3, progressRetries + 1);
    }
    return feature;
  };

  return {
    'delivery-stage': stageTemplate,
  };
};
