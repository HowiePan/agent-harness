import { assert } from '../../../common/errors.mjs';
import { digestJson } from '../../../common/canonical.mjs';
import { defineNodeTaskContract, taskFeatureProjection } from '../../../common/task-contract.mjs';
import { approvalSatisfied } from '../../../flow-kit/primitives.mjs';
import { createQualityFollowUpFeatures, createQualityGateDiagnosticReview, hasCurrentCleanQualityReview, qualityReviewNoProgress, validateQualityReviewPolicies } from '../../../flow-kit/profiles/quality-loop.mjs';
import { normalizeQualityReviewLimit, qualityReviewBudgetExhausted } from '../../../flow-kit/profiles/quality-budget.mjs';
import { planApprovalSatisfied, reviewedPlanProposal } from '../plan-approval.mjs';
import { resolvePlanOutput } from '../plan-reference.mjs';
import { resolvedPlanAmendment, validateAmendmentGraph } from '../plan-amendment.mjs';
import { createPlanReviewFollowUps, DEFAULT_PLAN_REVIEW_LIMIT } from '../plan-review-loop.mjs';
import { uniqueProposalIds } from '../proposal-id.mjs';
import { implementationAttemptBudget } from './implementation-progress.mjs';
import { validateDeliveryBatches, DELIVERY_BATCH_POLICY } from '../delivery-batches.mjs';
import { assertInheritedBudgetAvailable } from '../compile-delivery-batches.mjs';
import {executionBudgetBlocked} from '../../../common/continuous-execution.mjs';
import { deliveryPhaseProgress } from '../staged-delivery.mjs';

export const DELIVERY_STAGES = Object.freeze([
  'requirement-intake', 'requirement-expansion', 'canonical-requirement', 'version-planning', 'plan-review', 'implementation',
  'scope-resolution', 'docs-closeout', 'quality-repair', 'quality', 'quality-recheck', 'quality-closeout', 'quality-certify', 'release-preparation', 'release-documentation', 'user-code-review', 'delivery-receipt',
]);

const stageIndex = stage => DELIVERY_STAGES.indexOf(stage);
const sameVerificationItem = (left, right) => left !== undefined && right !== undefined
  && digestJson(left) === digestJson(right);
const inlineObligationsFor = (proposal, planValue) => {
  if (proposal.splitFrom || planValue?.expandedPlan || planValue?.sourceInventory) return null;
  const contracts = proposal.contracts ?? [];
  const verification = proposal.verification ?? [];
  if (contracts.some(item => typeof item === 'string' && item.includes('#/'))) return null;
  if (verification.some(item => Boolean(item?.specificationRef))) return null;
  const raw = [
    ...contracts.map(item => ({ id: `obligation:${digestJson({ kind: 'contract', key: item })}`, kind: 'contract' })),
    ...verification.map(item => ({ id: `obligation:${digestJson({ kind: 'verification', key: item })}`, kind: 'verification' })),
  ];
  return [...new Map(raw.map(item => [item.id, item])).values()];
};
const planReviewApproved = state => {
  const reviews = state.submissions?.filter(submission =>
    state.features.some(feature => feature.id === submission.featureId && feature.metadata?.stage === 'plan-review')
    && submission.result?.status === 'completed') ?? [];
  return reviews.length > 0 && reviews.at(-1).result.outputs?.['plan-review']?.value?.approved === true;
};

export const createDeliveryLifecycleProfile = (id = 'delivery-lifecycle') => Object.freeze({
  id,
  version: '1.0.0',
  attemptBudget: implementationAttemptBudget,

  validateConfig(config) {
    assert(config.priorQualityReviews === undefined || (Number.isInteger(config.priorQualityReviews) && config.priorQualityReviews >= 0), 'QUALITY_REVIEW_HISTORY_INVALID', 'Prior quality review count must be a non-negative integer.');
    assert(config.planReviewLimit === undefined || (Number.isInteger(config.planReviewLimit) && config.planReviewLimit >= 1 && config.planReviewLimit <= 20),
      'PLAN_REVIEW_LIMIT_INVALID', 'Plan review limit must be an integer from 1 to 20.');
    return {
      planReviewLimit: config.planReviewLimit ?? DEFAULT_PLAN_REVIEW_LIMIT,
      requireCanonicalDecision: config.requireCanonicalDecision !== false,
      requireDeliveryBatches: config.requireDeliveryBatches === true,
      requireUserCodeReview: config.requireUserCodeReview !== false,
      requiredFinalGates: [...new Set(config.requiredFinalGates ?? [])],
      requireFinalQualityReview: config.requireFinalQualityReview === true,
      qualityReviewLimit: normalizeQualityReviewLimit(config.qualityReviewLimit),
      qualityBudgetScope: config.qualityBudgetScope === 'run' ? 'run' : 'target',
      priorQualityReviews: config.priorQualityReviews ?? 0,
      repairOnly: config.repairOnly === true,
      repairKnownBeforeReview: config.repairKnownBeforeReview === true,
      closeoutOnly: config.closeoutOnly === true,
      certifyOnly: config.certifyOnly === true,
      requireRoutineExitDecision: config.requireRoutineExitDecision === true,
    };
  },

  validateRun(state) {
    validateQualityReviewPolicies(state.features);
    for (const feature of state.features) {
      const stage = feature.metadata.stage;
      assert(DELIVERY_STAGES.includes(stage), 'DELIVERY_STAGE_INVALID', `Delivery Feature ${feature.id} has an invalid stage: ${stage}`);
    }
    return state;
  },

  validateResult({ state, feature, result }) {
    if (state.metadata?.commandIntent?.action === 'amend' && result.status === 'completed') {
      try {
        const returned = state.metadata.planRevision?.replacesAmendment?.preservedDraft?.returnedReview;
        if (feature.metadata?.stage === 'version-planning') {
          assert(!result.outputs?.plan, 'PLAN_AMENDMENT_FULL_REWRITE_DENIED', 'Amend accepts a delta, not an Agent-authored full plan.');
          const plan = resolvedPlanAmendment(state.metadata.planRevision, result.outputs?.amendment?.value, { workspaceRoot: state.metadata.workspace?.root });
          assert(!returned || plan.amendment.deltaDigest !== returned.deltaDigest,
            'PLAN_AMENDMENT_RETURN_UNCHANGED', 'A returned amendment must materialize a changed delta.');
        } else if (feature.metadata?.stage === 'plan-review') {
          const plan = reviewedPlanProposal(state);
          const review = result.outputs?.['plan-review']?.value;
          assert(review?.basePlanDigest === plan.amendment.basePlanDigest
            && review.deltaDigest === plan.amendment.deltaDigest
            && Array.isArray(review.reviewedFeatureIds)
            && plan.amendment.affectedFeatureIds.every(id => review.reviewedFeatureIds.includes(id)),
          'PLAN_AMENDMENT_REVIEW_BINDING_MISMATCH', 'Independent review must bind the base, exact delta and full affected Feature set.');
          assert(!returned || !review.approved || returned.issues.every(issue => result.checkpoints?.some(checkpoint =>
            checkpoint.id === issue.id && checkpoint.status === 'resolved' && checkpoint.summary?.trim() && checkpoint.evidence?.length)),
          'PLAN_AMENDMENT_RETURN_ISSUE_UNVERIFIED', 'Independent approval requires an evidence-backed resolution for each returned issue.');
        }
      } catch (error) { return { ok: false, reason: `${error.code}: ${error.message}` }; }
    }
    if (feature.metadata?.qualityReview === true && result.status === 'completed') {
      try {
        createQualityFollowUpFeatures({ state, feature, findings: result.findings ?? [], result });
      } catch (error) {
        if (!error.code?.startsWith('QUALITY_')) throw error;
        return { ok: false, reason: `${error.code}: ${error.message}` };
      }
    }
    if (feature.metadata?.approvedProposal && result.status === 'completed') {
      const proposal = feature.metadata.approvedProposal;
      const output = result.outputs?.implement?.value;
      const contracts = proposal.contracts ?? [];
      const verification = proposal.verification ?? [];
      const reported = output?.verificationResults;
      if (Array.isArray(reported) && reported.some(entry => verification.some(item => sameVerificationItem(entry?.item, item))
        && !['completed', 'deferred'].includes(entry.status))) {
        return { ok: false, reason: 'approved-proposal-verification-status-must-be-completed-or-deferred: successful entries require status completed and non-empty evidenceRefs' };
      }
      const verified = Array.isArray(reported) && reported.length === verification.length
        && verification.every(item => {
          const matches = reported.filter(entry => sameVerificationItem(entry?.item, item));
          return matches.length === 1 && (matches[0].status === 'completed'
            ? Array.isArray(matches[0].evidenceRefs) && matches[0].evidenceRefs.length > 0
            : matches[0].status === 'deferred' && (proposal.externalPrerequisites ?? []).includes(matches[0].externalPrerequisite)
              && typeof matches[0].reason === 'string' && matches[0].reason.trim().length > 0);
        });
      const completedContracts = output?.completedContracts;
      return { ok: output?.proposalId === proposal.id
        && Array.isArray(completedContracts) && completedContracts.length === contracts.length
        && contracts.every(item => completedContracts.some(value => sameVerificationItem(value, item)))
        && verified, reason: 'approved-proposal-completion-evidence-mismatch' };
    }
    if (feature.metadata?.stage === 'version-planning' && result.status === 'completed' && Array.isArray(result.followUpFeatures) && result.followUpFeatures.length > 0) {
      return { ok: false, reason: 'planning-proposals-must-use-typed-plan-output' };
    }
    if (feature.metadata?.stage === 'version-planning' && result.status === 'completed') {
      const isAmendment = state.metadata?.commandIntent?.action === 'amend';
      let planValue = null;
      let proposals = [];
      if (isAmendment) {
        planValue = resolvedPlanAmendment(state.metadata.planRevision, result.outputs?.amendment?.value, { workspaceRoot: state.metadata.workspace?.root });
        proposals = planValue.proposedFeatures;
      } else {
        try {
          planValue = resolvePlanOutput(result.outputs?.plan?.value, { state, feature, workspaceRoot: state.metadata?.workspace?.root });
        } catch (error) {
          return { ok: false, reason: `${error.code ?? 'PLAN_REFERENCE_INVALID'}: ${error.message}` };
        }
        proposals = planValue?.proposedFeatures ?? [];
      }
      if (proposals.some(item => (item.projectId === state.projectId) !== (item.disposition === 'project-owned'))) {
        return { ok: false, reason: 'planning-proposal-project-disposition-mismatch' };
      }
      if (!uniqueProposalIds(proposals.filter(item => item.projectId === state.projectId))) {
        return { ok: false, reason: 'planning-proposal-id-invalid' };
      }
      const bounded = proposals.filter(item => item.projectId === state.projectId
        && (item.deliveryPolicy === DELIVERY_BATCH_POLICY || !isAmendment && state.profile?.config?.requireDeliveryBatches));
      try {
        for (const proposal of bounded) validateDeliveryBatches(proposal, { obligations: inlineObligationsFor(proposal, planValue) });
        if (!isAmendment && bounded.length) {
          validateAmendmentGraph({ proposedFeatures: proposals.filter(item => item.projectId === state.projectId) },
            { requireDeclarations: () => true });
        }
      } catch (error) { return { ok: false, reason: `${error.code}: ${error.message}` }; }
    }
    // A negative review is a valid decision. Preserve its findings instead of
    // rejecting the result and retrying the same unchanged plan.
    if (feature.metadata?.stage === 'plan-review' && result.status === 'completed') return { ok: true };
    if (feature.metadata?.stage === 'release-preparation' && result.status === 'completed') {
      const prepared = result.outputs?.['release-prepare']?.value;
      return { ok: prepared?.version === state.metadata?.commandIntent?.target, reason: 'release-version-identity-mismatch' };
    }
    if (feature.metadata?.stage === 'release-documentation' && result.status === 'completed') {
      const audit = result.outputs?.['release-docs']?.value;
      const audited = audit?.auditedFiles;
      const updated = audit?.updatedFiles;
      const removed = audit?.removedFiles ?? [];
      if (!Array.isArray(audited) || new Set(audited).size !== audited.length
        || !Array.isArray(updated) || !Array.isArray(removed) || new Set(removed).size !== removed.length
        || !Array.isArray(audit?.unresolved) || audit.unresolved.length !== 0) {
        return { ok: false, reason: 'release-documentation-audit-incomplete' };
      }
      const expectedFiles = state.metadata?.commandIntent?.releaseDocumentation?.files;
      if (Array.isArray(expectedFiles)) {
        const expected = new Set(expectedFiles.map(file => file.path));
        const auditedSet = new Set(audited);
        const removedSet = new Set(removed);
        const allowedDelta = new Set([
          ...(result.changedFiles ?? []),
          ...(state.metadata?.commandIntent?.authorizedPreReleaseDelta ?? []),
        ]);
        const overlap = removed.filter(file => auditedSet.has(file));
        const missing = [...expected].filter(file => !auditedSet.has(file) && !removedSet.has(file));
        const unexpected = audited.filter(file => !expected.has(file) && !allowedDelta.has(file));
        const invalidRemoved = removed.filter(file => !allowedDelta.has(file));
        if (overlap.length > 0 || missing.length > 0 || unexpected.length > 0 || invalidRemoved.length > 0) {
          return {
            ok: false,
            reason: `release-documentation-audit-incomplete: missing=[${missing.slice(0, 5).join(', ')}] unexpected=[${unexpected.slice(0, 5).join(', ')}] overlap=[${overlap.slice(0, 5).join(', ')}] invalidRemoved=[${invalidRemoved.slice(0, 5).join(', ')}]`,
          };
        }
      }
      return { ok: true };
    }
    if (feature.metadata?.stage === 'quality-certify' && result.status === 'completed') {
      const pinned = state.metadata?.qualityCertify;
      const reported = result.outputs?.certify?.value;
      return { ok: reported?.ready === true && reported.priorRunId === pinned?.priorRunId && reported.sourceDigest === state.sourceDigest && state.sourceDigest === pinned?.sourceDigest, reason: 'quality-certify-evidence-mismatch' };
    }
    if (feature.metadata?.stage !== 'quality-closeout' || result.status !== 'completed') return { ok: true };
    const pinned = state.metadata?.qualityCloseout;
    const reported = result.outputs?.closeout?.value;
    return { ok: reported?.ready === true && reported.priorRunId === pinned?.priorRunId && reported.sourceDigest === state.sourceDigest && state.sourceDigest === pinned?.sourceDigest, reason: 'quality-closeout-evidence-mismatch' };
  },

  canDispatch(feature, state) {
    if (feature.metadata?.deliveryBatch) assertInheritedBudgetAvailable(state, feature);
    if (feature.metadata?.deliveryBatch && executionBudgetBlocked(state,feature)) {
      return { ok: false, reason: 'shared-attempt-budget-exhausted' };
    }
    const stage = feature.metadata.stage;
    const config = state.profile.config;
    if (stageIndex(stage) > stageIndex('plan-review') && state.features.some(item => item.metadata?.stage === 'plan-review') && !planReviewApproved(state)) {
      return { ok: false, reason: 'plan-scope-review-not-approved' };
    }
    if (stageIndex(stage) > stageIndex('plan-review') && state.features.some(item => item.metadata?.stage === 'plan-review') && !planApprovalSatisfied(state)) {
      return { ok: false, reason: 'implementation-plan-user-approval-required' };
    }
    if (stage === 'implementation' && state.metadata?.commandIntent?.action === 'implement' && !state.features.some(item => item.metadata?.stage === 'plan-review') && !state.metadata?.approvedPlan) {
      return { ok: false, reason: 'implementation-plan-user-approval-required' };
    }
    if (config.requireCanonicalDecision && stageIndex(stage) > stageIndex('canonical-requirement')) {
      const approved = approvalSatisfied(state, 'canonical-requirement-approved');
      if (!approved) return { ok: false, reason: 'canonical-requirement-decision-required' };
    }
    const earlier = state.features.filter(candidate => stageIndex(candidate.metadata.stage) < stageIndex(stage));
    const incompleteEarlier = earlier.filter(candidate => candidate.state !== 'completed' && !candidate.metadata.nonBlockingStage);
    return incompleteEarlier.length ? { ok: false, reason: 'earlier-stage-incomplete', blockers: incompleteEarlier.map(item => item.id) } : { ok: true };
  },

  createFollowUpFeatures(input) {
    const { feature, result } = input;
    const planRevisions = createPlanReviewFollowUps(input);
    const qualityRepairs = createQualityFollowUpFeatures(input);
    if (feature.metadata?.stage !== 'implementation' || !feature.metadata?.allowDynamicDecomposition || !Array.isArray(result?.followUpFeatures)) return [...planRevisions, ...qualityRepairs];
    const planned = result.followUpFeatures.map(item => {
      assert(item && typeof item === 'object' && !Array.isArray(item), 'FOLLOW_UP_FEATURE_INVALID', 'Every follow-up Feature must be an object.');
      assert(typeof item.id === 'string' && item.id.length > 0, 'FOLLOW_UP_FEATURE_INVALID', 'Every follow-up Feature requires an ID.');
      const id = `${feature.id}/${item.id}`;
      const parentPaths = feature.allowedPaths;
      const childPaths = Array.isArray(item.allowedPaths) && item.allowedPaths.length ? item.allowedPaths : parentPaths;
      const withinParent = path => parentPaths.some(root => path === root || path.startsWith(`${root.replace(/\/$/, '')}/`));
      assert(childPaths.every(withinParent), 'FOLLOW_UP_PATH_OUTSIDE_PARENT', `Follow-up Feature ${id} exceeds its parent Feature paths.`);
      assert(item.projectId === undefined || item.projectId === input.state.projectId, 'FOLLOW_UP_PROJECT_OUTSIDE_PARENT', `Follow-up Feature ${id} belongs to a different project.`);
      const dependencies = [...new Set([feature.id, ...(item.dependsOn ?? []).map(dependency => `${feature.id}/${dependency}`)])];
      const taskProjection = taskFeatureProjection(defineNodeTaskContract({
        role: { id: 'implementation-engineer', description: 'Executes one explicitly proposed and path-bounded delivery follow-up.' },
        objective: `Complete approved follow-up ${item.id} for parent Feature ${feature.id}.`,
        instructions: ['Use the parent Feature result and current source as context.', 'Complete only the declared follow-up acceptance criteria.', 'Run focused verification and report exact changed files.'],
        inputs: [{ id: 'parent-feature', source: 'feature', path: 'dynamicParentId', required: true, description: 'The exact parent Feature that authorized this decomposition.' }],
        steps: item.steps?.length ? item.steps.map((step, index) => ({ id: step.id ?? `step-${index + 1}`, instruction: step.title ?? step.id ?? `Complete follow-up step ${index + 1}.` })) : [{ id: 'execute', instruction: `Execute follow-up ${item.id}.` }, { id: 'verify', instruction: `Verify follow-up ${item.id}.` }],
        constraints: ['Stay inside the parent Feature path authority.', 'Do not expand the follow-up beyond its declared acceptance criteria.'],
        acceptance: item.acceptance,
        evidenceRequirements: ['Cite the parent result, exact changed paths, and focused verification evidence.'],
      }));
      return {
        id,
        executionClass: 'agent-reasoning',
        kind: 'development-follow-up',
        ownerRole: item.ownerRole ?? feature.ownerRole,
        logicalRoot: `${feature.logicalRoot}:${item.id}`,
        laneId: item.laneId ?? feature.laneId,
        ...taskProjection,
        dependsOn: dependencies,
        allowedPaths: childPaths,
        forbiddenPaths: [...new Set([...feature.forbiddenPaths, ...(item.forbiddenPaths ?? [])])],
        symbols: item.symbols ?? [],
        contracts: item.contracts ?? [],
        generatedOutputs: item.generatedOutputs ?? [],
        conflictKeys: item.conflictKeys ?? [],
        gatePlan: feature.gatePlan,
        metadata: {
          stage: feature.metadata.stage,
          sourcePolicy: feature.metadata.sourcePolicy,
          dynamicParentId: feature.id,
          decompositionId: item.id,
          allowDynamicDecomposition: false,
        },
      };
    });
    return [...planRevisions, ...qualityRepairs, ...planned];
  },

  createGateDiagnosticReview(input) {
    return createQualityGateDiagnosticReview(input);
  },

  canClose(state) {
    const config = state.profile.config;
    if (state.features.some(feature => feature.metadata?.stage === 'plan-review') && !planReviewApproved(state)) return { ok: false, reason: 'plan-scope-review-not-approved' };
    if (state.features.some(feature => feature.metadata?.stage === 'plan-review') && !planApprovalSatisfied(state)) return { ok: false, reason: 'implementation-plan-user-approval-required' };
    if (state.metadata?.commandIntent && state.features.some(feature => feature.metadata?.stage === 'implementation') && !(
      state.features.some(feature => feature.metadata?.stage === 'plan-review') ? planApprovalSatisfied(state) : state.metadata?.approvedPlan
    )) return { ok: false, reason: 'implementation-plan-user-approval-required' };
    if (config.closeoutOnly && state.sourceDigest !== state.metadata?.qualityCloseout?.sourceDigest) return { ok: false, reason: 'quality-closeout-source-drift' };
    if (config.closeoutOnly && state.metadata?.qualityCloseout?.targetDigest !== state.metadata?.qualityTarget?.targetDigest) return { ok: false, reason: 'quality-closeout-evidence-mismatch' };
    if (config.certifyOnly && state.sourceDigest !== state.metadata?.qualityCertify?.sourceDigest) return { ok: false, reason: 'quality-certify-source-drift' };
    if (config.certifyOnly && state.metadata?.qualityCertify?.targetDigest !== state.metadata?.qualityTarget?.targetDigest) return { ok: false, reason: 'quality-certify-evidence-mismatch' };
    if (config.requireFinalQualityReview && !hasCurrentCleanQualityReview(state)) {
      const qualityRoot = state.features.find(feature => feature.metadata?.qualityReview === true)?.metadata.qualityRoot ?? null;
      return { ok: false, reason: qualityReviewBudgetExhausted(state, qualityRoot) ? 'quality-review-limit-reached' : qualityReviewNoProgress(state, qualityRoot) ? 'quality-review-no-progress' : 'current-source-clean-quality-review-required' };
    }
    const missingGate = config.requiredFinalGates.find(id => !state.gates.some(gate => gate.id === id && gate.status === 'passed' && gate.forcedFresh));
    if (missingGate) return { ok: false, reason: `required-final-gate-missing:${missingGate}` };
    if (config.requireUserCodeReview && !approvalSatisfied(state, 'user-code-review')) return { ok: false, reason: 'user-code-review-required' };
    if (config.requireRoutineExitDecision && !approvalSatisfied(state, 'routine-version-exit')) return { ok: false, reason: 'routine-version-exit-decision-required' };
    return { ok: true };
  },

  project(state) {
    const byStage = Object.fromEntries(DELIVERY_STAGES.map(stage => [stage, state.features.filter(feature => feature.metadata.stage === stage).map(feature => ({ id: feature.id, state: feature.state }))]));
    const deliveries = deliveryPhaseProgress(state.features);
    return { profile: this.id, status: state.status, epoch: state.epoch, generation: state.generation, stages: byStage,
      ...(deliveries.length ? { deliveries } : {}), openFindings: state.findings.filter(finding => finding.status !== 'resolved') };
  },
});

export const deliveryLifecycleProfile = createDeliveryLifecycleProfile();
