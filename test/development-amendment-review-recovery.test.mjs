import assert from 'node:assert/strict';
import test from 'node:test';
import { resolve } from 'node:path';
import { digestJson, withoutKeys } from '../src/common/canonical.mjs';
import { amendmentReviewRecoveryIntent, capacityBlockedAmendmentDraft, createAmendmentReviewRecoveryPlan,
  interruptedAmendmentPlanningDraft, interruptedAmendmentReviewDraft, interruptedAmendmentTransportDraft,
  interruptedLeasedAmendmentDraft } from '../src/application/development-amendment-review-recovery.mjs';
import { featureContractDigest } from '../src/common/interruption-contract.mjs';
import { assertDevelopmentRunRecoveryEffects } from '../src/application/development-run-recovery.mjs';
import { verifyBlockedDraftArtifacts } from '../src/application/plan-amendment-draft-artifacts.mjs';
import { selectAmendmentRetry } from '../src/application/plan-amendment-retry.mjs';
import { assertPlanningReplacementScope } from '../src/application/development-planning-recovery.mjs';
import { planApprovalSnapshot } from '../src/flows/delivery-lifecycle/plan-approval.mjs';
import { deriveQualityTargetSnapshot } from '../src/platform/execution/quality-target.mjs';
import { feature } from './test-support.mjs';

test('identity-only retired history cannot be promoted into a recoverable read-only review', () => {
  const { state } = fixture();
  state.status = 'superseded';
  state.metadata.supersededReason = 'development-h3-recovery:' + 'a'.repeat(64);
  for (const value of [undefined, null, '']) {
    state.features.find(f => f.id === 'review').allowedPaths = value;
    assert.equal(interruptedAmendmentReviewDraft(state), null);
  }
});

const fixture = () => {
  const snapshot = { protocolVersion: '1.0', root: resolve('.tmp/project'),
    files: [{ path: 'docs/draft/amendment.json', sha256: 'a'.repeat(64), size: 10 }] };
  snapshot.digest = digestJson(snapshot.files);
  const request = { target: 'V1', amendmentScope: { artifactRoot: 'docs/draft' } };
  const revision = { parentRunId: 'base', parentPlanDigest: 'b'.repeat(64), changeRequestDigest: digestJson(request),
    amendmentScope: request.amendmentScope, implementationBaselines: [{ runId: 'implementation', retirementChain: ['earlier-draft'] }] };
  const intent = { action: 'amend', target: 'V1', selector: 'boundary', profileId: 'delivery', workflowId: 'delivery',
    preset: 'change', requestedPreset: 'change:boundary', argumentPrefix: 'change:', changeRequest: request, planRevision: revision };
  const planner = { submissionId: 'submission', featureId: 'plan', dispatchId: 'dispatch', inputSourceDigest: 'c'.repeat(64),
    outputSourceDigest: snapshot.digest, evidenceRefs: ['evidence'], changedFiles: ['docs/draft/amendment.json'],
    result: { status: 'completed', outputs: { amendment: { value: { version: 'plan-amendment/1',
      basePlanDigest: revision.parentPlanDigest, changeRequestDigest: revision.changeRequestDigest,
      deltaRef: { path: 'docs/draft/amendment.json', sha256: 'a'.repeat(64) } } } } } };
  planner.submissionDigest = digestJson(planner);
  const state = { projectId: 'project', runId: 'interrupted', status: 'running', sourceDigest: snapshot.digest,
    artifactDigest: 'd'.repeat(64), metadata: { commandIntent: intent, planRevision: revision,
      workspace: { root: snapshot.root }, logicalTaskKey: 'logical', stopCondition: { action: 'approval' } },
    features: [
      { id: 'plan', state: 'completed', submissionId: 'submission', metadata: { stage: 'version-planning' },
        allowedPaths: ['docs'], forbiddenPaths: [], dependsOn: [], logicalRoot: 'plan' },
      { id: 'review', state: 'running', metadata: { stage: 'plan-review' }, allowedPaths: [], forbiddenPaths: [],
        dependsOn: ['plan'], logicalRoot: 'review' }],
    dispatches: [{ dispatchId: 'dispatch', status: 'committed', submissionId: 'submission' },
      { dispatchId: 'review-dispatch', featureId: 'review', status: 'assigned' }],
    leases: [{ featureId: 'review', dispatchId: 'review-dispatch', status: 'active' }], submissions: [planner], findings: [], decisions: [] };
  return { state, snapshot, project: { id: 'project', descriptorDigest: 'f'.repeat(64), policy: { planChangeRequests: { boundary: request } } },
    patchReceiptDigest: 'e'.repeat(64) };
};

test('review recovery preserves committed draft and baseline ancestry without transferring approval', () => {
  const input = fixture(), saved = structuredClone(input);
  const intent = amendmentReviewRecoveryIntent(input);
  assert.equal(intent.planRevision.recoveryDraft.acceptance, 'unaccepted-requires-planning-and-review');
  assert.deepEqual(intent.planRevision.recoveryDraft.deltaRef, input.state.submissions[0].result.outputs.amendment.value.deltaRef);
  assert.deepEqual(intent.planRevision.implementationBaselines[0].retirementChain, ['earlier-draft', 'interrupted']);
  assert.deepEqual(input, saved);
  const plan = { intent, project: input.project, logicalTaskKey: 'logical', stopCondition: input.state.metadata.stopCondition,
    run: { sourceDigest: input.snapshot.digest, executionWorkspaceRoot: input.snapshot.root,
      features: input.state.features.map(row => ({ ...row, state: 'pending' })) } };
  assertPlanningReplacementScope({ retired: input.state, plan, project: input.project, before: input.snapshot, after: input.snapshot });
  const retired = structuredClone(input.state);
  retired.status = 'superseded'; retired.metadata.supersededReason = `development-h3-recovery:${input.patchReceiptDigest}`;
  retired.leases[0].status = 'superseded'; retired.dispatches[1].status = 'superseded';
  assert.deepEqual(amendmentReviewRecoveryIntent({ ...input, state: retired }), intent);
});

test('recovery carries verified rejection feedback as draft input without an Authority Finding', () => {
  const input = fixture();
  const reviewFeedback = { dispatchId: 'review-dispatch', evidenceRef: 'review-evidence',
    findings: ['PR-1'], findingDetails: [{ id: 'PR-1', summary: 'Recheck the current candidate.' }] };
  const intent = amendmentReviewRecoveryIntent({ ...input, reviewFeedback });
  assert.deepEqual(intent.planRevision.recoveryDraft.reviewFeedback, reviewFeedback);
  assert.equal(intent.planRevision.recoveryDraft.acceptance, 'unaccepted-requires-planning-and-review');
  assert.deepEqual(input.state.findings, []);
  assert.deepEqual(input.state.decisions, []);
});

test('interrupted review verifies its committed candidate without attributing carried attempts to its Run', async () => {
  const { state, snapshot } = fixture();
  const before = { ...snapshot, files: [], digest: digestJson([]) };
  const [planner] = state.submissions;
  planner.inputSourceDigest = before.digest;
  planner.submissionDigest = digestJson(withoutKeys(planner, ['submissionDigest']));
  Object.assign(state.dispatches[0], { featureId: 'plan', sourceSnapshotRef: 'source',
    featureSnapshot: { metadata: { stage: 'version-planning' } } });
  state.metadata.attemptCarryover = { submissionIds: ['prior-run-attempt'] };
  state.submissions.unshift({ submissionId: 'prior-run-attempt', dispatchId: 'prior-dispatch', featureId: 'plan',
    changedFiles: ['docs/draft/from-prior-run.json'], result: { status: 'blocked', failureClass: 'planning-incomplete' } });
  const identity = { projectId: state.projectId, runId: state.runId, sourceDigest: before.digest };
  const evidenceStore = { read: async ref => {
    if (ref === 'source') return { metadata: identity, bytes: Buffer.from(JSON.stringify(before)) };
    assert.equal(ref, 'evidence');
    return { metadata: { ...identity, dispatchId: 'dispatch', featureId: 'plan' }, bytes: Buffer.from(JSON.stringify({
      sourceSnapshotRef: 'source', result: planner.result, inputSourceDigest: before.digest, outputSourceDigest: snapshot.digest,
    })) };
  } };
  const options = { drafts: [state], snapshot, evidenceStore, artifactRoot: 'docs/draft' };
  assert.deepEqual(await verifyBlockedDraftArtifacts(options), new Set(planner.changedFiles));
  await assert.rejects(verifyBlockedDraftArtifacts({ ...options, snapshot: before }),
    { code: 'PLAN_AMENDMENT_DRAFT_ARTIFACT_CHANGED' });
});

test('unleased planning interruption seals a partial draft only after an exact native fence', () => {
  const input = fixture();
  const { state, snapshot, project } = input;
  state.metadata.continuousExecution = { version: 'continuous-execution/1' };
  state.features[0].state = 'dispatched';
  state.features[1].state = 'pending';
  const digest = 'a'.repeat(64);
  const submission = state.submissions[0];
  submission.result = { status: 'failed', failureClass: 'planning-incomplete' };
  submission.submissionDigest = digestJson(withoutKeys(submission, ['submissionDigest']));
  Object.assign(state.dispatches[0], { featureId: 'plan', packetDigest: digest });
  state.dispatches[1] = { dispatchId: 'unleased', featureId: 'plan', status: 'requested', packetDigest: digest,
    sourceDigest: snapshot.digest, sourceSnapshotRef: 'exact-source-evidence' };
  state.leases = [{ status: 'released', dispatchId: 'dispatch', leaseId: 'old-lease', agentId: '/root/old',
    runtimeReceipt: { hostSpawnReceipt: { effectId: 'old-effect', nativeTaskName: '/root/old', sessionId: 'old-session',
      requestDigest: digest }, prompt: { promptDigest: digest } } }];
  const old = { effectId: 'old-effect', state: 'settled', canonicalAgentName: '/root/old', nativeTaskName: '/root/old',
    sessionId: 'old-session', requestDigest: digest, outcome: { disposition: 'result-observed' },
    binding: { projectId: state.projectId, runId: state.runId, dispatchId: 'dispatch', packetDigest: digest, promptDigest: digest } };
  const effect = { effectId: 'new-effect', state: 'agent-observed', canonicalAgentName: '/root/new', nativeTaskName: '/root/new',
    binding: { ...old.binding, dispatchId: 'unleased' } };
  const intent = amendmentReviewRecoveryIntent(input);
  assert.equal(intent.planRevision.recoveryDraft.kind, 'interrupted-amendment-planning/1');
  assert.deepEqual(intent.planRevision.recoveryDraft.changedFiles, submission.changedFiles);
  assert.deepEqual(intent.planRevision.implementationBaselines[0].retirementChain, ['earlier-draft', 'interrupted']);
  assert.equal(interruptedAmendmentPlanningDraft(state).transport.dispatchId, 'unleased');
  assert.throws(() => assertDevelopmentRunRecoveryEffects(state, [old, effect]), { code: 'DEVELOPMENT_RUN_HOST_EFFECT_PENDING' });
  effect.state = 'contained';
  effect.outcome = { reason: 'development-run-recovery-unleased', disposition: 'absent-after-interrupt', target: '/root/new',
    observationRequestDigest: digest, interruptRequestDigest: digest, interruptResultDigest: digest, verificationRequestDigest: digest };
  assertDevelopmentRunRecoveryEffects(state, [old, effect]);
  const plan = { intent, project, logicalTaskKey: 'logical', stopCondition: state.metadata.stopCondition,
    run: { sourceDigest: snapshot.digest, executionWorkspaceRoot: snapshot.root, features: state.features } };
  assertPlanningReplacementScope({ retired: state, plan, project, before: snapshot, after: snapshot });
  const retired = structuredClone(state);
  retired.status = 'superseded';
  retired.dispatches[1].status = 'superseded';
  retired.metadata.supersededReason = `development-h3-recovery:${input.patchReceiptDigest}`;
  assert.deepEqual(amendmentReviewRecoveryIntent({ ...input, state: retired }), intent);
  const drifted = structuredClone(snapshot);
  drifted.files[0].sha256 = 'f'.repeat(64);
  drifted.digest = digestJson(drifted.files);
  assert.throws(() => amendmentReviewRecoveryIntent({ ...input, snapshot: drifted }), { code: 'DEVELOPMENT_AMENDMENT_REVIEW_RECOVERY_UNSAFE' });
});

test('partial drafts verify rewritten files and never attribute carried paths to the current Run', async () => {
  const { state, snapshot } = fixture();
  const path = snapshot.files[0].path;
  const extra = { ...snapshot.files[0], path: 'docs/draft/checkpoint.json' };
  const snap = files => ({ ...snapshot, files, digest: digestJson(files) });
  const before = snap([]), between = snap([{ ...snapshot.files[0], sha256: 'c'.repeat(64) }, extra]);
  const records = new Map();
  const evidenceStore = { read: async ref => records.get(ref) };
  const record = (ref, sourceDigest, payload, binding = {}) => records.set(ref, {
    metadata: { projectId: state.projectId, runId: state.runId, sourceDigest, ...binding },
    bytes: Buffer.from(JSON.stringify(payload)),
  });
  const commit = (id, input, output, changedFiles) => {
    const dispatchId = `dispatch-${id}`, sourceSnapshotRef = `source-${id}`, ref = `result-${id}`;
    const result = { status: 'failed', failureClass: 'planning-incomplete',
      blocker: { kind: 'verification', summary: 'Unresolved proof order' } };
    const row = { submissionId: id, featureId: 'plan', dispatchId, evidenceRefs: [ref], changedFiles, result,
      inputSourceDigest: input.digest, outputSourceDigest: output.digest };
    row.submissionDigest = digestJson(row);
    record(sourceSnapshotRef, input.digest, input);
    record(ref, input.digest, { sourceSnapshotRef, result, inputSourceDigest: input.digest, outputSourceDigest: output.digest },
      { dispatchId, featureId: 'plan' });
    state.submissions.push(row);
    state.dispatches.push({ dispatchId, featureId: 'plan', status: 'committed', submissionId: id, sourceSnapshotRef,
      featureSnapshot: { metadata: { stage: 'version-planning' } } });
  };
  state.submissions = []; state.dispatches = []; state.leases = [];
  state.metadata.continuousExecution = { version: 'continuous-execution/1' };
  state.features[0].state = 'dispatched'; state.features[1].state = 'pending';
  commit('first', before, between, [path, extra.path]);
  commit('second', between, snapshot, [path, extra.path]);
  state.dispatches.push({ dispatchId: 'unleased', featureId: 'plan', status: 'requested', sourceDigest: snapshot.digest,
    sourceSnapshotRef: 'current-source' });
  const input = { drafts: [state], snapshot, evidenceStore, artifactRoot: 'docs/draft' };
  assert.deepEqual(await verifyBlockedDraftArtifacts(input), new Set([path, extra.path]));
  await assert.rejects(verifyBlockedDraftArtifacts({ ...input, snapshot: between }), { code: 'PLAN_AMENDMENT_DRAFT_ARTIFACT_CHANGED' });

  // A later Run carries attempts for accounting but has no local transport
  // for them. Its own committed draft still needs the full source chain.
  state.status = 'ready';
  state.dispatches.pop();
  Object.assign(state.features[0], { state: 'blocked', submissionId: 'second', blocker: state.submissions.at(-1).result.blocker });
  state.metadata.attemptCarryover = { submissionIds: ['prior-run-attempt'] };
  state.submissions.unshift({ submissionId: 'prior-run-attempt', featureId: 'plan',
    changedFiles: ['docs/draft/from-prior-run.json'], result: { status: 'blocked', failureClass: 'protected-plan-blocker' } });
  assert.deepEqual(await verifyBlockedDraftArtifacts(input), new Set([path, extra.path]));
  await assert.rejects(verifyBlockedDraftArtifacts({ ...input, snapshot: between }), { code: 'PLAN_AMENDMENT_DRAFT_ARTIFACT_CHANGED' });
});

test('a committed capacity blocker recovers only the original planning bytes and matching read-only diagnosis', async () => {
  const input = fixture(), { state, snapshot, project } = input;
  const [planner, review] = state.features;
  Object.assign(planner, { state: 'blocked', acceptance: [],
    blocker: { kind: 'protected', code: 'PLAN_AMENDMENT_TOO_LARGE', summary: 'Capacity' } });
  review.state = 'pending';
  state.status = 'ready'; state.leases = []; state.dispatches = []; state.submissions = [];
  state.metadata.continuousExecution = { version: 'continuous-execution/1' };
  state.metadata.attemptCarryover = { submissionIds: ['earlier'] };
  state.submissions.push({ submissionId: 'earlier', featureId: planner.id, changedFiles: ['docs/draft/earlier.json'],
    result: { status: 'failed', failureClass: 'planning-incomplete' } });
  const spec = { sourceSubmissionId: 'submission', sourceFeatureId: planner.id, sourceDigest: snapshot.digest,
    contractDigest: featureContractDigest(planner) };
  state.metadata.interruptionLedger = [{ id: 'diagnosis', sourceSubmissionId: spec.sourceSubmissionId }];
  state.features.push({ id: 'diagnosis', kind: 'execution-diagnostic', state: 'completed',
    submissionId: 'diagnostic-result', allowedPaths: [], metadata: { intervention: spec } });
  const before = { ...snapshot, files: [], digest: digestJson([]) };
  const records = new Map();
  const commit = (submissionId, featureId, from, changedFiles, result) => {
    const dispatchId = `dispatch-${submissionId}`, sourceSnapshotRef = `source-${submissionId}`;
    const source = { projectId: state.projectId, runId: state.runId, sourceDigest: from.digest };
    const inputSourceDigest = from.digest, outputSourceDigest = snapshot.digest;
    const row = { submissionId, featureId, dispatchId, evidenceRefs: [submissionId], changedFiles,
      inputSourceDigest, outputSourceDigest, result };
    row.submissionDigest = digestJson(row);
    state.submissions.push(row);
    state.dispatches.push({ dispatchId, featureId, sourceSnapshotRef, sourceDigest: from.digest, status: 'committed',
      submissionId, featureSnapshot: { metadata: { stage: 'version-planning' } } });
    records.set(sourceSnapshotRef, { metadata: source, bytes: Buffer.from(JSON.stringify(from)) });
    records.set(submissionId, { metadata: { ...source, featureId, dispatchId },
      bytes: Buffer.from(JSON.stringify({ inputSourceDigest, outputSourceDigest, sourceSnapshotRef, result })) });
    return row;
  };
  commit('submission', planner.id, before, [snapshot.files[0].path], {
    status: 'blocked', failureClass: 'protected-plan-blocker', blocker: planner.blocker });
  const diagnostic = commit('diagnostic-result', 'diagnosis', snapshot, [], {
    status: 'completed', outputs: { diagnosis: { value: { sourceSubmissionId: spec.sourceSubmissionId,
      contractDigest: spec.contractDigest, conclusion: 'unresolved', repairPaths: [] } } } });
  assert.equal(capacityBlockedAmendmentDraft(state).diagnostic, diagnostic);
  const intent = amendmentReviewRecoveryIntent(input);
  assert.equal(intent.planRevision.recoveryDraft.diagnosticSubmissionId, diagnostic.submissionId);
  const plan = { intent, project, logicalTaskKey: 'logical', stopCondition: state.metadata.stopCondition,
    run: { sourceDigest: snapshot.digest, executionWorkspaceRoot: snapshot.root, features: [planner, review] } };
  assertPlanningReplacementScope({ retired: state, plan, project, before: snapshot, after: snapshot });
  const verification = { drafts: [state], snapshot, artifactRoot: 'docs/draft',
    evidenceStore: { read: async ref => records.get(ref) } };
  assert.deepEqual(await verifyBlockedDraftArtifacts(verification), new Set([snapshot.files[0].path]));
  await assert.rejects(verifyBlockedDraftArtifacts({ ...verification, snapshot: before }),
    { code: 'PLAN_AMENDMENT_DRAFT_ARTIFACT_CHANGED' });
  records.get(diagnostic.submissionId).metadata.sourceDigest = before.digest;
  await assert.rejects(verifyBlockedDraftArtifacts(verification), { code: 'PLAN_AMENDMENT_DRAFT_ARTIFACT_INVALID' });
  diagnostic.changedFiles = [snapshot.files[0].path];
  diagnostic.submissionDigest = digestJson(withoutKeys(diagnostic, ['submissionDigest']));
  assert.equal(capacityBlockedAmendmentDraft(state), null);
});

test('leased planning recovery keeps observed draft files unaccepted and rejects writes beyond the registered root', () => {
  const input = fixture(), { state, project, snapshot: before } = input;
  state.metadata.continuousExecution = { version: 'continuous-execution/1' };
  state.features[0].state = 'running'; state.features[1].state = 'pending';
  state.submissions = [];
  state.dispatches = [{ dispatchId: 'leased', status: 'assigned', featureId: 'plan', sourceDigest: before.digest,
    sourceSnapshotRef: 'exact-input' }];
  state.leases = [{ dispatchId: 'leased', status: 'active', featureId: 'plan', runtimeReceipt: { hostSpawnReceipt: {} } }];
  const draft = interruptedLeasedAmendmentDraft(state);
  assert.equal(draft.transport.dispatchId, 'leased');
  const verify = path => {
    const files = [...before.files, { path, sha256: 'c'.repeat(64), size: 1 }];
    const after = { ...before, files, digest: digestJson(files) };
    const intent = amendmentReviewRecoveryIntent({ ...input, snapshot: after, leased: { draft, changedFiles: [path] } });
    assert.equal(intent.planRevision.recoveryDraft.kind, 'interrupted-leased-amendment-planning/1');
    assert.equal(intent.planRevision.recoveryDraft.submissionId, undefined);
    const plan = { intent, project, logicalTaskKey: 'logical', stopCondition: state.metadata.stopCondition,
      run: { sourceDigest: after.digest, executionWorkspaceRoot: after.root, features: state.features } };
    return assertPlanningReplacementScope({ retired: state, plan, project, before, after });
  };
  assert.deepEqual(verify('docs/draft/checkpoint.json').changedPaths, ['docs/draft/checkpoint.json']);
  assert.throws(() => verify('docs/outside.json'), { code: 'DEVELOPMENT_PLANNING_RECOVERY_SCOPE_CHANGED' });
  state.submissions.push({ dispatchId: 'leased', featureId: 'plan' });
  assert.equal(interruptedLeasedAmendmentDraft(state), null);
});

test('leased review revision recovery accepts only the completed review chain and its explained findings', () => {
  const { state, snapshot } = fixture();
  state.metadata.continuousExecution = { version: 'continuous-execution/1' };
  state.metadata.planRevision.replacesAmendment = { preservedDraft: { reviewRoundsUsed: 8 } };
  const [plan, review] = state.features;
  Object.assign(review, { state: 'completed', submissionId: 'review-submission' });
  const reviewed = { submissionId: review.submissionId, featureId: review.id, dispatchId: 'review-dispatch',
    inputSourceDigest: snapshot.digest, outputSourceDigest: snapshot.digest, evidenceRefs: ['review-evidence'], changedFiles: [],
    result: { status: 'completed', outputs: { 'plan-review': { value: { approved: false, findings: ['finding'] } } } } };
  reviewed.submissionDigest = digestJson(reviewed);
  state.submissions.push(reviewed);
  for (const row of state.submissions) Object.assign(state.dispatches.find(item => item.dispatchId === row.dispatchId), {
    status: 'committed', submissionId: row.submissionId, featureId: row.featureId,
    sourceDigest: row.inputSourceDigest, sourceSnapshotRef: `${row.featureId}-input`,
  });
  const planner = { ...plan, id: 'plan-2', state: 'running', dependsOn: [review.id], metadata: { ...plan.metadata,
    planReviewRound: 2, planReviewFeedback: { priorReviewFeatureId: review.id, findings: ['finding'], findingDetails: [{ id: 'finding' }] } } };
  state.features.push(planner, { ...review, id: 'review-2', state: 'pending', dependsOn: [planner.id],
    metadata: { ...review.metadata, planReviewRound: 2 } });
  state.dispatches.push({ dispatchId: 'leased', featureId: planner.id, status: 'assigned', sourceDigest: snapshot.digest,
    sourceSnapshotRef: 'revision-input' });
  state.leases = [{ dispatchId: 'leased', status: 'active', featureId: planner.id, runtimeReceipt: { hostSpawnReceipt: {} } }];
  state.findings = [{ id: 'finding', status: 'open' }];
  const draft = interruptedLeasedAmendmentDraft(state);
  assert.equal(draft.planner.id, planner.id);
  assert.equal(draft.priorReview, reviewed);
  assert.deepEqual(draft.history, state.submissions);
  const failedRetry = { submissionId: 'failed-review-retry', featureId: review.id, dispatchId: 'review-retry-dispatch',
    inputSourceDigest: snapshot.digest, outputSourceDigest: snapshot.digest, evidenceRefs: ['retry-evidence'], changedFiles: [],
    result: { status: 'failed', failureClass: 'runtime-contract' } };
  failedRetry.submissionDigest = digestJson(failedRetry);
  const failedDispatch = { dispatchId: 'review-retry-dispatch', featureId: review.id, status: 'committed',
    submissionId: failedRetry.submissionId, sourceDigest: snapshot.digest, sourceSnapshotRef: `${review.id}-input` };
  state.dispatches.splice(1, 0, failedDispatch);
  state.submissions.splice(1, 0, failedRetry);
  assert.equal(interruptedLeasedAmendmentDraft(state).priorReview, reviewed);
  failedRetry.changedFiles.push('docs/outside.json');
  failedRetry.submissionDigest = digestJson(withoutKeys(failedRetry, ['submissionDigest']));
  assert.equal(interruptedLeasedAmendmentDraft(state), null);
  failedRetry.changedFiles.length = 0;
  failedRetry.submissionDigest = digestJson(withoutKeys(failedRetry, ['submissionDigest']));
  state.dispatches.splice(1, 1);
  state.submissions.splice(1, 1);
  assert.equal(interruptedLeasedAmendmentDraft(state).priorReview, reviewed);
  reviewed.result.outputs['plan-review'].value.approved = true;
  reviewed.submissionDigest = digestJson(withoutKeys(reviewed, ['submissionDigest']));
  assert.equal(interruptedLeasedAmendmentDraft(state), null);
  reviewed.result.outputs['plan-review'].value.approved = false;
  reviewed.submissionDigest = digestJson(withoutKeys(reviewed, ['submissionDigest']));
  state.findings.push({ id: 'unrelated', status: 'open' });
  assert.equal(interruptedLeasedAmendmentDraft(state), null);
});

test('a retired leased draft and its committed partial history need exact scoped snapshots and a sealed successor', async () => {
  const { state, snapshot: before, patchReceiptDigest } = fixture();
  const path = before.files[0].path;
  const earlierPath = 'docs/draft/earlier.json';
  before.files.push({ path: earlierPath, sha256: 'b'.repeat(64), size: 1 });
  before.digest = digestJson(before.files);
  state.sourceDigest = before.digest;
  const files = [{ ...before.files[0], sha256: 'c'.repeat(64) }];
  files.push(before.files[1]);
  const after = { ...before, files, digest: digestJson(files) };
  const initial = { ...before, files: [], digest: digestJson([]) };
  Object.assign(state, { status: 'superseded', epoch: 1, generation: 1, submissions: [] });
  Object.assign(state.metadata, { continuousExecution: { version: 'continuous-execution/1' },
    supersededByRunId: 'successor', supersedePlanDigest: 'f'.repeat(64),
    supersededReason: `development-h3-recovery:${patchReceiptDigest}` });
  state.features[0].state = 'running';
  state.features[1].state = 'pending';
  const transport = { dispatchId: 'leased', featureId: 'plan', status: 'superseded',
    sourceDigest: before.digest, sourceSnapshotRef: 'original-source', epoch: 1, generation: 1 };
  const partial = { submissionId: 'partial', dispatchId: 'first', featureId: 'plan',
    evidenceRefs: ['partial-result'], changedFiles: [path, earlierPath],
    inputSourceDigest: initial.digest, outputSourceDigest: before.digest,
    result: { status: 'blocked', failureClass: 'planning-incomplete' } };
  partial.submissionDigest = digestJson(partial);
  state.submissions = [partial];
  state.dispatches = [{ dispatchId: 'first', featureId: 'plan', status: 'committed', submissionId: 'partial',
    sourceDigest: initial.digest, sourceSnapshotRef: 'initial-source' }, transport];
  state.leases = [{ dispatchId: 'leased', featureId: 'plan', status: 'superseded',
    runtimeReceipt: { hostSpawnReceipt: {} } }];
  const successor = { runId: 'successor', submissions: [], features: [], metadata: {
    lifecyclePlanDigest: state.metadata.supersedePlanDigest, planRevision: { recoveryDraft: {
      kind: 'interrupted-leased-amendment-planning/1', priorRunId: state.runId, retiredRunId: state.runId,
      patchReceiptDigest, sourceDigest: after.digest, inputSourceDigest: before.digest, dispatchId: transport.dispatchId,
      sourceSnapshotRef: transport.sourceSnapshotRef, changedFiles: [path], acceptance: 'unaccepted-requires-planning-and-review',
    } },
  } };
  const evidenceStore = { read: async ref => {
    const identity = { projectId: state.projectId, runId: state.runId };
    if (ref === 'initial-source') return { metadata: { ...identity, sourceDigest: initial.digest },
      bytes: Buffer.from(JSON.stringify(initial)) };
    if (ref === 'partial-result') return { metadata: { ...identity, sourceDigest: initial.digest,
      featureId: 'plan', dispatchId: 'first' }, bytes: Buffer.from(JSON.stringify({
      inputSourceDigest: initial.digest, outputSourceDigest: before.digest, sourceSnapshotRef: 'initial-source',
      result: partial.result,
    })) };
    assert.equal(ref, transport.sourceSnapshotRef);
    return { metadata: { ref, projectId: state.projectId, runId: state.runId, epoch: 1, generation: 1,
      featureId: null, dispatchId: null, sourceDigest: before.digest, artifactDigest: state.artifactDigest,
      labels: ['workspace-snapshot'], mediaType: 'application/json' }, bytes: Buffer.from(JSON.stringify(before)) };
  } };
  const options = { drafts: [state, successor], snapshot: after, evidenceStore, artifactRoot: 'docs/draft' };
  assert.deepEqual(await verifyBlockedDraftArtifacts(options), new Set([path, earlierPath]));
  await assert.rejects(verifyBlockedDraftArtifacts({ ...options, drafts: [state] }),
    { code: 'PLAN_AMENDMENT_DRAFT_ARTIFACT_INVALID' });
  await assert.rejects(verifyBlockedDraftArtifacts({ ...options, snapshot: before }),
    { code: 'PLAN_AMENDMENT_DRAFT_ARTIFACT_CHANGED' });
  await assert.rejects(verifyBlockedDraftArtifacts({ ...options, snapshot: { ...after, files: [after.files[0]] } }),
    { code: 'PLAN_AMENDMENT_DRAFT_ARTIFACT_CHANGED' });
  partial.outputSourceDigest = initial.digest;
  partial.submissionDigest = digestJson(withoutKeys(partial, ['submissionDigest']));
  assert.equal(interruptedLeasedAmendmentDraft(state), null);
});

test('review recovery rejects changed source, scope, evidence, writes, approval and completed review', () => {
  const mutations = [
    x => { x.snapshot.files[0].sha256 = '0'.repeat(64); },
    x => { x.project.policy.planChangeRequests.boundary.target = 'V2'; },
    x => { x.state.submissions[0].outputSourceDigest = '0'.repeat(64); },
    x => { x.state.submissions[0].evidenceRefs = []; },
    x => { x.state.submissions[0].submissionDigest = '0'.repeat(64); },
    x => { x.state.features[1].allowedPaths = ['src']; },
    x => { x.state.features[1].state = 'completed'; },
    x => { x.state.submissions.push({ featureId: 'review', result: { status: 'completed' } }); },
    x => { x.state.decisions.push({ id: 'implementation-plan-approved', decision: 'approved' }); },
    x => { x.state.findings.push({ status: 'open' }); },
    x => { x.state.leases[0].status = 'completed'; },
    x => { x.state.dispatches[1].status = 'committed'; },
    x => { x.state.status = 'failed'; },
    x => { x.patchReceiptDigest = 'invalid'; },
  ];
  for (const mutate of mutations) {
    const input = fixture(); mutate(input);
    assert.throws(() => amendmentReviewRecoveryIntent(input), { code: 'DEVELOPMENT_AMENDMENT_REVIEW_RECOVERY_UNSAFE' });
  }
});

test('ordinary amendment retry still cannot supersede a running review', () => {
  const input = fixture();
  assert.ok(interruptedAmendmentReviewDraft(input.state));
  assert.throws(() => selectAmendmentRetry({ states: [input.state], intent: input.state.metadata.commandIntent,
    parentRunId: 'base', parentPlanDigest: 'b'.repeat(64), request: input.project.policy.planChangeRequests.boundary,
    scope: input.state.metadata.planRevision.amendmentScope, artifactDigest: 'f'.repeat(64) }), { code: 'PLAN_AMENDMENT_RETRY_UNSAFE' });
});

test('an input-only failure preserves the original draft through another patched transport', () => {
  const input = fixture(), { state } = input;
  const saved = amendmentReviewRecoveryIntent(input).planRevision.recoveryDraft;
  state.runId = 'replacement'; state.status = 'ready';
  state.features[0].state = 'blocked'; delete state.features[0].submissionId;
  state.features[1].state = 'pending'; state.leases = [];
  state.dispatches = [{ dispatchId: 'input', status: 'committed', submissionId: 'blocked-input' }];
  const blocked = { submissionId: 'blocked-input', featureId: 'plan', dispatchId: 'input',
    inputSourceDigest: state.sourceDigest, outputSourceDigest: state.sourceDigest,
    changedFiles: [], evidenceRefs: ['observed-input-failure'], result: { status: 'blocked', blocker: { kind: 'input' } } };
  blocked.submissionDigest = digestJson(blocked); state.submissions = [blocked];
  state.metadata.planRevision.recoveryDraft = saved;
  state.metadata.planRevision.implementationBaselines[0].retirementChain.push('interrupted');
  assert.ok(interruptedAmendmentTransportDraft(state));
  const intent = amendmentReviewRecoveryIntent(input);
  assert.equal(intent.planRevision.recoveryDraft.priorRunId, 'interrupted');
  assert.equal(intent.planRevision.recoveryDraft.retiredRunId, 'replacement');
  assert.deepEqual(intent.planRevision.implementationBaselines[0].retirementChain, ['earlier-draft', 'interrupted', 'replacement']);
  const before = structuredClone(input);
  state.submissions[0].changedFiles.push('src/changed.mjs');
  assert.equal(interruptedAmendmentTransportDraft(state), null);
  Object.assign(state, before.state); state.submissions[0].outputSourceDigest = '0'.repeat(64);
  assert.equal(interruptedAmendmentTransportDraft(state), null);
});

test('replacement compiles against current source and reconstructs identically after retirement', async () => {
  const input = fixture(), { state, project, snapshot } = input;
  const base = { projectId: project.id, runId: 'base', status: 'closed', revision: 1, authorityDigest: '1'.repeat(64),
    sourceDigest: 'c'.repeat(64), createdAt: '2026-01-01T00:00:00Z',
    metadata: { commandIntent: { action: 'plan', target: 'V1', workflowId: 'delivery' } },
    features: ['version-planning', 'plan-review'].map((stage, i) => ({ id: `base-${i}`, state: 'completed', metadata: { stage } })),
    submissions: [{ featureId: 'base-0', result: { status: 'completed', outputs: { plan: { value: { proposedFeatures: [] } } } } },
      { featureId: 'base-1', result: { status: 'completed', outputs: { 'plan-review': { value: { approved: true, findings: [] } } } } }], decisions: [], findings: [] };
  const approval = planApprovalSnapshot(base);
  base.decisions.push({ id: 'implementation-plan-approved', decision: 'approved', actor: 'human', projectId: project.id,
    runId: base.runId, planDigest: approval.planDigest, artifactDigest: approval.artifactDigest });
  Object.assign(state.metadata.planRevision, { parentAuthorityDigest: base.authorityDigest, parentPlanDigest: approval.planDigest });
  const scope = state.metadata.planRevision.amendmentScope;
  Object.assign(scope, { version: 'plan-amendment/1', featureIds: ['A1'], planPointers: ['/proposedFeatures/0/contracts'], documents: [] });
  state.metadata.planRevision.changeRequestDigest = digestJson(project.policy.planChangeRequests.boundary);
  const planner = state.submissions[0];
  planner.result.outputs.amendment.value.basePlanDigest = approval.planDigest;
  planner.result.outputs.amendment.value.changeRequestDigest = state.metadata.planRevision.changeRequestDigest;
  planner.submissionDigest = digestJson(withoutKeys(planner, ['submissionDigest']));
  state.metadata.commandIntent.qualityTarget = deriveQualityTargetSnapshot({ projectId: project.id,
    workflowId: 'delivery', target: 'V1', sourceDigest: base.sourceDigest, runs: [] });
  Object.assign(project, { revision: 1, policy: { ...project.policy, agentExecutionMode: 'conversation-visible',
    defaultRuntimePlugin: 'native', runtimePlugins: ['native'] } });
  const workflow = { id: 'delivery', version: '1.0.0', artifactDigest: '2'.repeat(64) };
  const extension = { id: 'delivery', version: '1.0.0', digest: '3'.repeat(64), commandManifest: { id: 'delivery' }, workflows: [workflow],
    operations: { createLifecyclePlan: ({ intent }) => ({ run: { profileId: 'delivery',
      features: [feature('plan', { stage: 'version-planning' }, { allowedPaths: ['docs'] }),
        feature('review', { stage: 'plan-review' }, { allowedPaths: [], dependsOn: ['plan'] })],
      metadata: { workflow, qualityTarget: intent.qualityTarget } } }) } };
  const context = { ...input, authorityStore: { read: async () => base, list: async () => [base, state] }, extension,
    releaseIdentity: { version: '1.0.0', artifactDigest: '4'.repeat(64), verified: true }, executionConstraintDigest: '5'.repeat(64) };
  const plan = await createAmendmentReviewRecoveryPlan(context);
  assert.equal(plan.intent.qualityTarget.sourceDigest, snapshot.digest);
  assert.deepEqual(plan.run.features.map(row => row.id), ['plan', 'review']);
  assert.ok(plan.run.features.every(row => !row.submissionId));
  state.status = 'superseded';
  Object.assign(state.metadata, { supersededReason: `development-h3-recovery:${input.patchReceiptDigest}`,
    supersededByRunId: plan.run.runId, supersedePlanDigest: plan.planDigest });
  state.leases[0].status = 'superseded'; state.dispatches[1].status = 'superseded';
  assert.deepEqual(await createAmendmentReviewRecoveryPlan(context), plan);
  context.releaseIdentity.artifactDigest = '6'.repeat(64);
  await assert.rejects(createAmendmentReviewRecoveryPlan(context), { code: 'DEVELOPMENT_AMENDMENT_REVIEW_PLAN_STALE' });
});
