import { assert } from '../../common/errors.mjs';
import { defineNodeTaskContract, taskFeatureProjection } from '../../common/task-contract.mjs';
import { reviewedPlanProposal } from './plan-approval.mjs';
import { compactPlanReference, isPlanReference } from './plan-reference.mjs';
import {continuousPolicy} from '../../common/continuous-execution.mjs';
import {digestJson} from '../../common/canonical.mjs';
import { normalizeFeature } from '../../kernel/work-graph.mjs';

export const DEFAULT_PLAN_REVIEW_LIMIT = 6;

const reviewFindings = (result, knownFindings = []) => {
  const review = result.outputs?.['plan-review']?.value;
  const reported = result.findings ?? [];
  const detailsById = new Map([...knownFindings, ...reported].map(item => [item.id, item]));
  const findings = (review.findings ?? []).map(item => {
    if (typeof item !== 'string') return item;
    const id = /^([A-Za-z0-9][A-Za-z0-9._/-]*)\s+\[P[0-3]\]/.exec(item)?.[1] ?? item;
    return detailsById.get(id) ?? { summary: item, affectedPaths: [] };
  });
  const referenced = new Set(findings.map(item => item.id));
  return [...findings, ...reported.filter(item => !referenced.has(item.id))];
};

const findingSignature = findings => digestJson([...new Set(findings.map(item =>
  digestJson({ summary: item.summary ?? item.id, paths: [...(item.affectedPaths ?? [])].sort() })))].sort());

const withTaskFeedback = (task, { id, path, description, instruction }) => {
  const { taskDigest: _digest, ...body } = task;
  return taskFeatureProjection(defineNodeTaskContract({
    ...body,
    instructions: [...body.instructions, instruction],
    inputs: [...body.inputs, { id, source: 'feature', path, required: true, description }],
  }));
};

// A negative independent review is evidence for another planning attempt in
// the same Run. No review result is promoted to approval by this continuation.
export const createPlanReviewFollowUps = ({ state, feature, result }) => {
  if (feature.metadata?.stage !== 'plan-review' || result.status !== 'completed') return [];
  const review = result.outputs?.['plan-review']?.value;
  if (review?.approved !== false) return [];
  const priorRounds = state.metadata?.planRevision?.replacesAmendment?.preservedDraft?.reviewRoundsUsed ?? 0;
  const round = (feature.metadata.planReviewRound ?? 1) + priorRounds;
  const policy = continuousPolicy(state);
  if (!policy && round >= state.profile.config.planReviewLimit) return [];
  const knownFindings = state.findings ?? [];
  const details = reviewFindings(result, knownFindings);
  if (policy) {
    const wanted = findingSignature(details);
    let repeated = 1;
    for (const submission of [...state.submissions].reverse()) {
      if (submission.supersededAt || submission.featureId === feature.id || submission.result.status !== 'completed'
        || !state.features.some(item => item.id === submission.featureId && item.metadata?.stage === 'plan-review')) continue;
      const earlier = submission.result.outputs?.['plan-review']?.value;
      if (earlier?.approved !== false || findingSignature(reviewFindings(submission.result, knownFindings)) !== wanted) break;
      repeated++;
    }
    if (repeated >= policy.recovery.sameStrategyFailures) return [];
  }
  const plan = reviewedPlanProposal(state);
  const amendment = state.metadata?.commandIntent?.action === 'amend';
  assert(plan && details.length > 0,
    'PLAN_REVIEW_FEEDBACK_INCOMPLETE', 'A rejected plan review requires the current plan and actionable findings.');
  const planner = state.features.find(item => item.metadata?.stage === 'version-planning' && !item.metadata.planReviewRound);
  const reviewer = state.features.find(item => item.metadata?.stage === 'plan-review' && !item.metadata.planReviewRound);
  assert(planner?.task && reviewer?.task, 'PLAN_REVIEW_ROOT_FEATURE_MISSING', 'Plan review continuation requires the original planner and reviewer Features.');
  const next = (feature.metadata.planReviewRound ?? 1) + 1;
  const plannerId = `${planner.id}--review-revision-${next}`;
  const reviewerId = `${reviewer.id}--review-revision-${next}`;
  assert(!state.features.some(item => item.id === plannerId || item.id === reviewerId),
    'PLAN_REVIEW_ROUND_DUPLICATE', `Plan review round ${next} already exists.`);
  const rawPlan = [...(state.submissions ?? [])].reverse().find(submission => !submission.supersededAt
    && submission.result?.status === 'completed'
    && state.features.some(item => item.id === submission.featureId && item.metadata?.stage === 'version-planning')
    && submission.result.outputs?.plan?.value !== undefined)?.result.outputs.plan.value ?? null;
  const priorPlan = amendment && plan.amendment
    ? { amendment: plan.amendment, readablePlan: plan.readablePlan }
    : isPlanReference(rawPlan) ? compactPlanReference(rawPlan) : plan;
  const feedback = { priorPlan, findings: review.findings ?? [],
    findingDetails: details, priorReviewFeatureId: feature.id };
  return buildPlanReviewPair({ planner, reviewer, next, sourceReviewId: feature.id, feedback, amendment });
};

const buildPlanReviewPair = ({ planner, reviewer, next, sourceReviewId, feedback, amendment }) => {
  const plannerId = `${planner.id}--review-revision-${next}`;
  const reviewerId = `${reviewer.id}--review-revision-${next}`;
  const plannerTask = withTaskFeedback(planner.task, {
    id: 'review-feedback', path: 'planReviewFeedback',
    description: 'The preceding plan or immutable amendment artifact references and the exact independent review findings in findingDetails.',
    instruction: amendment
      ? 'Read the prior amendment delta from priorPlan.amendment.deltaRef. Resolve every finding with a corrected bounded delta against the same original approved base. Preserve all other content, scope and acceptance; materialize a new content-addressed revision. Never regenerate the full plan.'
      : 'Resolve every independent review finding in a complete replacement plan. Preserve all prior acceptance coverage and project boundaries, and cite the finding or source evidence for each change.',
  });
  const reviewerTask = withTaskFeedback(reviewer.task, {
    id: 'previous-review', path: 'planReviewFeedback',
    description: 'The preceding independent review findings that the revised plan must address.',
    instruction: `${amendment ? 'Review the corrected exact delta and all affected producer/consumer boundaries against the same immutable base.' : 'Check every preceding review finding against the revised complete plan, then independently inspect the full scope for remaining blockers.'} Report each fixed Finding ID in outputs["plan-review"].value.resolvedFindings and add a checkpoint with that exact ID, status resolved, a specific summary and non-empty evidence. Keep unresolved original IDs in the typed plan-review findings; add every newly discovered blocker to the top-level findings array with its ID, severity, summary, affectedPaths and evidence. Do not reopen an existing Authority Finding by duplicating it as a new top-level Finding. An approved result alone never closes a Finding.`,
  });
  return [{
    ...structuredClone(planner), ...plannerTask,
    id: plannerId, logicalRoot: `${planner.logicalRoot}:review-revision:${next}`,
    dependsOn: [sourceReviewId], state: 'pending',
    metadata: { ...structuredClone(planner.metadata), planReviewRound: next, planReviewFeedback: feedback },
  }, {
    ...structuredClone(reviewer), ...reviewerTask,
    id: reviewerId, logicalRoot: `${reviewer.logicalRoot}:review-revision:${next}`,
    dependsOn: [plannerId], state: 'pending',
    metadata: { ...structuredClone(reviewer.metadata), planReviewRound: next, planReviewFeedback: feedback },
  }];
};

// Reconstruct only pairs appended by a committed rejected review. Runtime
// status and bookkeeping are excluded, but the original Feature contract is not.
export const boundPlanReviewFollowUps = (state, plannedFeatures) => {
  const action = state.metadata?.commandIntent?.action;
  if (!['plan', 'replan', 'amend'].includes(action)) return new Set();
  const planner = plannedFeatures.find(item => item.metadata?.stage === 'version-planning');
  const reviewer = plannedFeatures.find(item => item.metadata?.stage === 'plan-review');
  if (!planner?.task || !reviewer?.task) return new Set();
  const features = new Map(state.features.map(item => [item.id, item]));
  const submissions = new Map(state.submissions.map(item => [item.submissionId, item]));
  const dispatches = new Map(state.dispatches.map(item => [item.dispatchId, item]));
  const committed = new Map(state.events.filter(item => item.type === 'submission.committed')
    .map(item => [item.submissionId, item]));
  const allowed = new Set();
  let source = features.get(reviewer.id);
  for (let next = 2; source?.state === 'completed'; next++) {
    const submission = submissions.get(source.submissionId);
    const dispatch = dispatches.get(submission?.dispatchId);
    const event = committed.get(source.submissionId);
    const review = submission?.result?.outputs?.['plan-review']?.value;
    if (submission?.featureId !== source.id || submission.supersededAt || submission.result.status !== 'completed'
      || review?.approved !== false || dispatch?.status !== 'committed' || dispatch.featureId !== source.id
      || dispatch.submissionId !== submission.submissionId || event?.featureId !== source.id
      || event.status !== 'completed') break;
    const pending = features.get(`${planner.id}--review-revision-${next}`);
    const feedback = pending?.metadata?.planReviewFeedback;
    if (feedback?.priorReviewFeatureId !== source.id
      || digestJson(feedback.findings ?? null) !== digestJson(review.findings ?? [])) break;
    const sourcePlanner = features.get(source.dependsOn[0]);
    const candidate = submissions.get(sourcePlanner?.submissionId);
    const outputs = candidate?.result?.outputs;
    if (candidate?.featureId !== sourcePlanner?.id || candidate?.supersededAt || candidate?.result?.status !== 'completed') break;
    const amendment = outputs?.amendment?.value;
    if (action === 'amend' ? !amendment || (amendment.deltaRef
      ? digestJson(amendment.deltaRef) !== digestJson(feedback.priorPlan?.amendment?.deltaRef ?? null)
      : digestJson(amendment) !== feedback.priorPlan?.amendment?.deltaDigest)
      : !outputs?.plan?.value || digestJson(outputs.plan.value) !== digestJson(feedback.priorPlan ?? null)) break;
    const pair = buildPlanReviewPair({ planner, reviewer, next, sourceReviewId: source.id, feedback, amendment: action === 'amend' });
    const events = state.events.slice(event.sequence - 3, event.sequence - 1);
    if (!pair.every((expected, index) => {
      const actual = features.get(expected.id);
      const created = events[index];
      return actual && created?.type === 'feature.follow-up-created' && created.featureId === expected.id
        && created.sourceFeatureId === source.id && created.epoch === event.epoch && created.generation === event.generation
        && digestJson(normalizeFeature({ ...actual, state: 'pending' })) === digestJson(normalizeFeature(expected));
    })) break;
    for (const feature of pair) allowed.add(feature.id);
    source = features.get(pair[1].id);
  }
  return allowed;
};
