import test from 'node:test';
import assert from 'node:assert/strict';
import { digestJson } from '../src/common/canonical.mjs';
import { featureContractDigest } from '../src/common/interruption-contract.mjs';
import { selectAmendmentRetry, matchesAmendmentRetry } from '../src/application/plan-amendment-retry.mjs';
import { amendmentFixture } from './fixtures/plan-amendment.mjs';

const fixture = () => {
  const { revision } = amendmentFixture();
  const intent = { action: 'amend', selector: 'boundary', workflowId: 'delivery', target: 'V1.0.0' };
  const request = { target: intent.target, summary: 'Original scope', amendmentScope: revision.amendmentScope };
  const state = { runId: 'draft', revision: 10, authorityDigest: 'a'.repeat(64), sourceDigest: 'b'.repeat(64),
    status: 'ready', leases: [], dispatches: [], findings: [],
    metadata: { commandIntent: intent, lifecyclePlanDigest: 'c'.repeat(64),
      planRevision: { ...revision, changeRequestDigest: digestJson(request) } },
    features: [{ state: 'blocked', metadata: { stage: 'version-planning' }, blocker: { kind: 'scope' } }],
    submissions: [{ result: { status: 'blocked', failureClass: 'scope-blocker' } }] };
  const scope = structuredClone(revision.amendmentScope);
  scope.planPointers.push('/proposedFeatures/2/dependsOn');
  const nextRequest = { ...request, amendmentScope: scope };
  const input = { states: [state], intent, parentRunId: revision.parentRunId,
    parentPlanDigest: revision.parentPlanDigest, request: nextRequest, scope };
  return { state, input };
};

test('runtime repair can prepare an idle incomplete planning draft without accepting it', () => {
  const make = () => {
    const { state, input } = fixture();
    state.artifactDigest = '1'.repeat(64);
    state.metadata.continuousExecution = { version: 'continuous-execution/1' };
    const planner = state.features[0]; planner.id = 'planner';
    planner.blocker = { kind: 'planning', summary: 'Whole graph unfinished' };
    const submission = { submissionId: 'partial', featureId: 'planner', dispatchId: 'dispatch',
      outputSourceDigest: state.sourceDigest, evidenceRefs: ['evidence:partial'],
      result: { status: 'failed', failureClass: 'planning-incomplete', blocker: planner.blocker } };
    submission.submissionDigest = digestJson(submission);
    state.submissions = [submission];
    state.dispatches = [{ dispatchId: 'dispatch', status: 'committed', submissionId: 'partial' }];
    input.scope = structuredClone(state.metadata.planRevision.amendmentScope);
    input.request = { target: input.intent.target, summary: 'Original scope', amendmentScope: input.scope };
    input.artifactDigest = '2'.repeat(64);
    return { state, input };
  };
  const { state, input } = make();
  const before = digestJson(state);
  const ref = selectAmendmentRetry(input);
  assert.equal(ref.runId, state.runId);
  assert.equal(ref.replacementArtifactDigest, input.artifactDigest);
  assert.equal(digestJson(state), before);
  const plan = { harness: { artifactDigest: input.artifactDigest }, intent: { ...input.intent,
    planRevision: { ...state.metadata.planRevision, replacesAmendment: ref } } };
  assert.equal(matchesAmendmentRetry(state, plan), true);
  assert.equal(selectAmendmentRetry({ ...input, artifactDigest: state.artifactDigest }), null);
  for (const mutate of [
    row => { row.state.metadata.operatorStop = { requested: true }; },
    row => { row.state.leases.push({ status: 'active' }); },
    row => { row.state.submissions[0].submissionDigest = 'corrupt'; },
    row => { row.state.features[0].blocker = { kind: 'scope' }; },
    row => { row.input.scope.planPointers.push('/new-scope'); },
  ]) {
    const row = make(); mutate(row);
    assert.throws(() => selectAmendmentRetry(row.input), { code: 'PLAN_AMENDMENT_RETRY_UNSAFE' });
  }
});

test('a registered scope correction pins the exact unaccepted idle draft', () => {
  const { state, input } = fixture();
  const replacesAmendment = selectAmendmentRetry(input);
  const plan = { intent: { ...input.intent, planRevision: { ...state.metadata.planRevision,
    amendmentScope: input.scope, changeRequestDigest: digestJson(input.request), replacesAmendment } } };
  assert.equal(matchesAmendmentRetry(state, plan), true);
  assert.equal(matchesAmendmentRetry({ ...state, revision: state.revision + 1 }, plan), false);
  assert.equal(selectAmendmentRetry({ ...input, request: { target: input.intent.target,
    summary: 'Original scope', amendmentScope: state.metadata.planRevision.amendmentScope } }), null);
});

test('an output-free scope blocker can append only unfinished Features in the same approved project', () => {
  const extended = () => {
    const { state, input } = fixture();
    state.projectId = 'project';
    state.metadata.planRevision.parentPlan.proposedFeatures.push({ id: 'producer', projectId: 'project', disposition: 'project-owned' });
    input.scope.featureIds.push('producer');
    return { state, input };
  };
  const { state, input } = extended();
  const ref = selectAmendmentRetry(input);
  const plan = { intent: { ...input.intent, planRevision: { ...state.metadata.planRevision,
    amendmentScope: input.scope, changeRequestDigest: digestJson(input.request), replacesAmendment: ref } } };
  assert(matchesAmendmentRetry(state, plan));
  for (const change of [
    row => { row.state.metadata.planRevision.parentPlan.proposedFeatures.at(-1).projectId = 'other'; },
    row => { row.state.submissions[0].changedFiles = ['docs/amendment/draft.json']; },
    row => { row.state.metadata.planRevision.implementationBaselines = [{ completed: [{ proposalId: 'producer' }] }]; },
    row => { row.input.scope.featureIds.reverse(); },
  ]) {
    const row = extended(); change(row);
    assert.throws(() => selectAmendmentRetry(row.input), { code: 'PLAN_AMENDMENT_RETRY_UNSAFE' });
  }
});

test('scope retry rejects live work, accepted output, different bases and broader identities', () => {
  for (const mutate of [
    row => row.state.leases.push({ status: 'active' }),
    row => row.state.submissions.push({ result: { status: 'completed', outputs: { amendment: {} } } }),
    row => row.state.findings.push({ status: 'open' }),
    row => { row.input.parentPlanDigest = 'd'.repeat(64); },
    row => { row.input.scope.featureIds.push('unrelated'); },
    row => { row.input.scope.artifactRoot = 'src'; },
    row => { row.input.scope.planPointers.shift(); },
    row => { row.input.intent = { ...row.input.intent, selector: 'different' }; },
  ]) {
    const row = fixture(); mutate(row);
    assert.throws(() => selectAmendmentRetry(row.input), { code: 'PLAN_AMENDMENT_RETRY_UNSAFE' });
  }
  const row = fixture();
  row.input.states.push(structuredClone(row.state));
  assert.throws(() => selectAmendmentRetry(row.input), { code: 'PLAN_AMENDMENT_RETRY_AMBIGUOUS' });
});

test('a repaired registered runtime replaces an idle unaccepted draft with the exact same request and scope', () => {
  const { state, input } = fixture();
  state.artifactDigest = '1'.repeat(64);
  input.request = { target: input.intent.target, summary: 'Original scope', amendmentScope: state.metadata.planRevision.amendmentScope };
  input.scope = structuredClone(state.metadata.planRevision.amendmentScope);
  input.artifactDigest = '2'.repeat(64);
  const ref = selectAmendmentRetry(input);
  assert.equal(ref.replacementArtifactDigest, input.artifactDigest);
  const plan = { harness: { artifactDigest: input.artifactDigest }, intent: { ...input.intent,
    planRevision: { ...state.metadata.planRevision, replacesAmendment: ref } } };
  assert.equal(matchesAmendmentRetry(state, plan), true);
  assert.equal(matchesAmendmentRetry(state, { ...plan, harness: { artifactDigest: '3'.repeat(64) } }), false);
  assert.equal(matchesAmendmentRetry({ ...state, revision: state.revision + 1 }, plan), false);
  assert.equal(selectAmendmentRetry({ ...input, artifactDigest: state.artifactDigest }), null);
  for (const change of [row => row.leases.push({ status: 'active' }),
    row => row.submissions.push({ result: { status: 'completed' } }), row => { row.status = 'closed'; }]) {
    const changed = structuredClone(state); change(changed);
    if (changed.status === 'closed') assert.equal(selectAmendmentRetry({ ...input, states: [changed] }), null);
    else assert.throws(() => selectAmendmentRetry({ ...input, states: [changed] }), { code: 'PLAN_AMENDMENT_RETRY_UNSAFE' });
  }
  input.scope.planPointers.push('/proposedFeatures/2/dependsOn');
  assert.throws(() => selectAmendmentRetry(input), { code: 'PLAN_AMENDMENT_RETRY_UNSAFE' });
});

test('external prerequisite diagnosis carries a rejected draft across one patched retry without approving it', () => {
  const { state, input } = fixture();
  const revision = state.metadata.planRevision;
  state.artifactDigest = '1'.repeat(64);
  state.metadata.continuousExecution = { version: 'continuous-execution/1' };
  state.profile = { config: { planReviewLimit: 6 } };
  revision.replacesAmendment = { preservedDraft: { reviewRoundsUsed: 6 } };
  input.scope = structuredClone(revision.amendmentScope);
  input.request = { target: input.intent.target, summary: 'Original scope', amendmentScope: input.scope };
  input.artifactDigest = '2'.repeat(64);
  const feature = { id: 'revision-2', logicalRoot: 'amend:revision-2', state: 'blocked', acceptance: [], forbiddenPaths: [],
    allowedPaths: [revision.amendmentScope.artifactRoot],
    metadata: { stage: 'version-planning', planReviewRound: 2 },
    blocker: { kind: 'scope', code: 'ORIGINAL_INPUT_REQUIRED' } };
  const intervention = { sourceFeatureId: feature.id, sourceSubmissionId: 'blocked', sourceDigest: state.sourceDigest,
    contractDigest: featureContractDigest(feature) };
  state.metadata.interruptionLedger = [{ id: 'diagnosis', sourceSubmissionId: 'blocked' }];
  state.features = [{ id: 'planner', metadata: { stage: 'version-planning' } },
    { id: 'review', metadata: { stage: 'plan-review' } }, feature,
    { id: 'diagnosis', kind: 'execution-diagnostic', submissionId: 'diagnostic', state: 'completed', allowedPaths: [],
      metadata: { intervention } }];
  state.submissions = []; state.dispatches = [];
  const commit = (submissionId, featureId, result) => {
    const row = { submissionId, featureId, dispatchId: `dispatch-${submissionId}`, result, changedFiles: [],
      evidenceRefs: [`evidence:${submissionId}`], inputSourceDigest: state.sourceDigest, outputSourceDigest: state.sourceDigest };
    row.submissionDigest = digestJson(row);
    state.submissions.push(row);
    state.dispatches.push({ dispatchId: row.dispatchId, status: 'committed', submissionId });
  };
  const deltaRef = { path: `${revision.amendmentScope.artifactRoot}/candidate/amendment.json`, sha256: 'd'.repeat(64) };
  commit('candidate', 'planner', { status: 'completed', outputs: { amendment: { value: { version: 'plan-amendment/1', deltaRef,
    basePlanDigest: revision.parentPlanDigest, changeRequestDigest: revision.changeRequestDigest } } } });
  commit('rejected', 'review', { status: 'completed', outputs: { 'plan-review': { value: { approved: false, findings: ['original-seal'],
    reviewedFeatureIds: revision.amendmentScope.featureIds, basePlanDigest: revision.parentPlanDigest, deltaDigest: 'e'.repeat(64) } } } });
  commit('blocked', feature.id, { status: 'blocked', failureClass: 'scope-blocker', blocker: feature.blocker });
  commit('diagnostic', 'diagnosis', { status: 'completed', outputs: { diagnosis: { value: {
    sourceSubmissionId: 'blocked', contractDigest: intervention.contractDigest, conclusion: 'external-prerequisite', repairPaths: [],
    resolutionActions: [{ id: 'producer-seal', kind: 'blocked' }],
    contractReview: { alternatives: [{ actionId: 'producer-seal', state: 'protected', attemptSubmissionIds: ['blocked'] }] },
  } } } });
  const ref = selectAmendmentRetry(input);
  assert.deepEqual(ref.preservedDraft.deltaRef, deltaRef);
  assert.equal(ref.preservedDraft.rejectedReview.value.approved, false);
  assert.equal(ref.preservedDraft.reviewRoundsUsed, 7);
  assert.equal(ref.preservedDraft.retriedPrerequisites.length, 1);
  assert(matchesAmendmentRetry(state, { harness: { artifactDigest: input.artifactDigest },
    intent: { ...input.intent, planRevision: { ...revision, replacesAmendment: ref } } }));
  assert.equal(selectAmendmentRetry({ ...input, artifactDigest: state.artifactDigest }), null);
  revision.replacesAmendment.preservedDraft.retriedPrerequisites = ref.preservedDraft.retriedPrerequisites;
  assert.throws(() => selectAmendmentRetry(input), { code: 'PLAN_AMENDMENT_RETRY_UNSAFE' });
});
