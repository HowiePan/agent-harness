import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { makeFixture, startRun, feature, dispatchAndBind, recordResult, command } from './test-support.mjs';
import { digestJson, sha256 } from '../src/common/canonical.mjs';
import { validateContinuousExecution } from '../src/common/continuous-execution.mjs';
import { assertFeatureFileAccess } from '../src/common/project-file-policy.mjs';
import { inspectDependencyRepair, previewDependencyRepairs } from '../src/kernel/dependency-repair.mjs';
import { inheritedDependencySubjects, restoreInheritedRepairGraph } from '../src/kernel/inherited-dependency-repair.mjs';
import { implementationGraphDigest } from '../src/kernel/completion-carryover.mjs';
import { carryInterventions } from '../src/kernel/intervention.mjs';
import { applyPendingInterruptionReviews, preparePendingDependencyRepair } from '../src/application/interruption-review.mjs';
import { approvedImplementationValueSchema } from '../src/flows/delivery-lifecycle/contracts/index.mjs';
import { rebindAmendmentReferences } from '../src/common/amendment-references.mjs';

const fixture = async (t, { rebound = false, transitive = false, implementation = false } = {}) => {
  const f = await makeFixture({ policy: {
    continuousExecution: validateContinuousExecution({ version: 'continuous-execution/1' }),
    projectFilePolicy: { version: 'project-files/1', mode: 'project-owned', roots: ['src', 'tests'], protectedPaths: ['.git'] },
  } });
  t.after(f.cleanup);
  const path = 'src/runtime.mjs';
  const source = resolve(f.workspace, path);
  await mkdir(resolve(f.workspace, 'src'));
  await mkdir(resolve(f.workspace, 'docs'));
  await writeFile(source, 'export const supportsPrivateDeal = false;');
  const expandedBytes = JSON.stringify({ checks: [{ commands: ['node --version'] }] });
  const expandedPlan = { path: 'docs/old-plan.json', sha256: sha256(expandedBytes) };
  await writeFile(resolve(f.workspace, expandedPlan.path), expandedBytes);
  const proposal = { id: 'runtime', projectId: f.projectId, disposition: 'project-owned', dependsOn: [],
    allowedPaths: [path], contracts: ['Support private seeded distribution.'],
    verification: [{ specificationRef: 'docs/old-plan.json#/checks/0' }] };
  const bridge = { id: 'bridge', projectId: f.projectId, disposition: 'project-owned', dependsOn: [proposal.id] };
  const consumer = { id: 'consumer', projectId: f.projectId, disposition: 'project-owned',
    dependsOn: [transitive ? bridge.id : proposal.id] };
  const output = changedFiles => ({ implement: {
    schemaId: 'delivery-implementation-v1', evidenceRefs: [path],
    value: { proposalId: proposal.id, changedFiles, completedContracts: proposal.contracts,
      verificationResults: [{ item: proposal.verification[0], status: 'completed',
        evidenceRefs: [changedFiles.length ? 'fresh-invocation-receipt' : 'original-invocation-receipt'] }] },
  } });
  await startRun(f, { runId: 'original', features: [feature('runtime-owner', {
    stage: 'implementation', approvedProposal: proposal, approvedDeliveryPlan: { expandedPlan },
    outputPorts: { implement: 'delivery-implementation-v1' },
    outputValueSchemas: { implement: approvedImplementationValueSchema(proposal) },
  }, { allowedPaths: ['src'] })] });
  const original = await dispatchAndBind(f, 'original');
  const historical = (await recordResult(f, 'original', original.dispatch, {
    status: 'completed', summary: 'Original completion.', outputs: output([]),
  })).state;
  const documentBindings = rebound ? [{ source: expandedPlan,
    outputPath: 'docs/rebased-plan.json', resultSha256: '2'.repeat(64) }] : [];
  const current = rebindAmendmentReferences(proposal, documentBindings);
  const row = { proposalId: proposal.id, originRunId: historical.runId, featureId: 'runtime-owner',
    proposalDigest: digestJson(current), submissionId: historical.features[0].submissionId };
  const consumerFeature = feature('consumer', { approvedProposal: consumer,
    ...(!implementation ? { stage: 'implementation' } : {}) }, { allowedPaths: ['tests'] });
  if (implementation) await f.harness.startRun({
    projectId: f.projectId, runId: 'run', profileId: 'feature-delivery', features: [consumerFeature],
    metadata: { commandIntent: { action: 'implement', target: 'V1.0.0' } },
    executionAuthorizationEvidence: { explicitUnattended: true },
  }, command());
  else await startRun(f, { features: [consumerFeature] });
  const execute = await dispatchAndBind(f, 'run');
  const blocked = (await recordResult(f, 'run', execute.dispatch, {
    status: 'blocked', summary: 'Private distribution fails.', failureClass: 'scope-blocker',
    blocker: { kind: 'scope', summary: 'The original runtime owner needs to repair its source.', repairCandidatePaths: [path] },
  })).state;
  await f.harness.authorityStore.transact(f.projectId, 'run', { ...command(blocked), payload: {} }, state => {
    state.features[0].metadata.stage = 'implementation';
    state.metadata.approvedPlan = { projectId: f.projectId,
      typedPlan: { proposedFeatures: transitive ? [current, bridge, consumer] : [current, consumer],
      ...(rebound ? { amendment: { documentBindings } } : {}) },
      amendmentBaseline: { completedProposalIds: transitive ? [proposal.id, bridge.id] : [proposal.id], completedProposals: [row] } };
  });
  await f.harness.scheduleInterruptionReview(f.projectId, 'run', 'consumer', 'diagnose-inherited');
  const review = await dispatchAndBind(f, 'run');
  return { ...f, path, source, row, proposal, output, historical, review };
};

const diagnose = async (f, { historicalBoundary = false, compatibility = false, missingOwnerReview = false } = {}) => {
  const review = f.review.dispatch.featureSnapshot.metadata.intervention;
  const [owner] = review.subject.inheritedDependencies;
  assert.equal(owner.ownerSubmissionId, f.row.submissionId);
  const action = { id: 'repair-seeded', kind: 'dependency-repair', summary: 'Repair the original seeded operation.',
    paths: [f.path], ownerFeatureId: owner.ownerFeatureId, ownerProposalDigest: owner.ownerProposalDigest,
    ownerSubmissionId: owner.ownerSubmissionId,
    ...(compatibility ? { compatibilityRepair: { criterionIndex: 0, verificationIndex: 0,
      preservation: 'Use the existing transaction and keep its rollback and privacy rules.',
      verification: 'Cover authorized success and failed rollback through the original test route.' } } : {}) };
  return (await recordResult(f, 'run', f.review.dispatch, {
    status: 'completed', summary: 'The original owner contract covers this repair.',
    outputs: { diagnosis: { schemaId: 'execution-diagnosis-v1', evidenceRefs: [f.path], value: {
      sourceSubmissionId: review.sourceSubmissionId, contractDigest: review.contractDigest,
      conclusion: historicalBoundary ? 'contract-change' : 'in-scope',
      reason: historicalBoundary ? 'The inherited owner is outside the current graph.' : 'The inherited task already owns private seeded distribution.',
      evidence: [{ path: f.path, sha256: sha256(await readFile(f.source)) }], repairPaths: [],
      resolutionActions: [historicalBoundary ? { id: action.id, kind: 'blocked', summary: action.summary, paths: action.paths } : action],
      remainingWork: [{ work: 'Restore private distribution.', existingImplementation: 'Seed exists.',
        remainingDevelopment: 'Repair existing operation.', verification: 'Run original check.', units: 1, unknowns: [] }],
      contractReview: { version: 'contract-applicability/1',
        criteria: [{ index: 0, criterion: 'consumer accepted', interpretation: 'Reuse private seeded distribution.',
          applicability: 'applicable', evidencePaths: [f.path] }],
        alternatives: [{ actionId: action.id, state: historicalBoundary ? 'protected' : 'remaining', reason: 'Original owner has the repair scope.',
          attemptSubmissionIds: [] }],
        ...(compatibility || historicalBoundary && !missingOwnerReview ? { dependencyReviews: [{ ownerFeatureId: owner.ownerFeatureId,
          ownerDigest: owner.ownerProposalDigest, ownerSubmissionId: owner.ownerSubmissionId,
          criterion: owner.contracts[0], reason: 'The owner can maintain its original distribution behavior.',
          evidencePaths: [f.path] }] } : {}),
        ...(historicalBoundary ? { materialChange: { featureId: 'consumer', criterion: 'consumer accepted',
          change: 'Add an explicit producer obligation.', whyPreservationFails: 'Original producer does not list the combination.',
          evidencePaths: [f.path] } } : {}),
        escalation: { requiredDecision: 'Schedule the original repair.', missingInputs: [],
          nextAction: 'Reverify the original owner, then continue the consumer.' },
      },
    } } },
  })).state;
};

test('transitive inherited owner executes its unchanged proposal and reopens its consumer in the same Run', async t => {
  const f = await fixture(t, { rebound: true, transitive: true });
  const state = await diagnose(f);
  const reviewId = f.review.dispatch.featureId;
  assert.equal(inspectDependencyRepair(state, reviewId).inheritedOwner.submissionId, f.row.submissionId);
  const forged = structuredClone(state);
  forged.submissions.at(-1).result.outputs.diagnosis.value.resolutionActions[0].ownerSubmissionId = 'unrelated';
  assert.equal(inspectDependencyRepair(forged, reviewId), null);
  const protectedState = structuredClone(state);
  protectedState.submissions.at(-1).result.outputs.diagnosis.value.conclusion = 'contract-change';
  assert.equal(inspectDependencyRepair(protectedState, reviewId), null);
  const unrelated = structuredClone(state);
  unrelated.metadata.approvedPlan.typedPlan.proposedFeatures.find(item => item.id === 'bridge').dependsOn = [];
  assert.deepEqual(inheritedDependencySubjects(unrelated, unrelated.features.find(item => item.id === 'consumer')), []);
  const { state: reserved } = await f.harness.applyInterruptionReview(f.projectId, 'run', reviewId, 'return-inherited');
  const owner = reserved.features.find(item => item.id === f.row.featureId);
  assert.deepEqual(owner.metadata.approvedProposal, f.proposal);
  assert.equal(owner.state, 'pending');
  assert.deepEqual(owner.allowedPaths, [f.path]);
  assert.throws(() => assertFeatureFileAccess({ feature: owner, policy: reserved.metadata.projectFilePolicy, path: 'src/unrelated/other.mjs' }),
    { code: 'FEATURE_PATH_NOT_ALLOWED' });
  assert.equal(implementationGraphDigest(restoreInheritedRepairGraph(state.features, reserved)), implementationGraphDigest(reserved.features));
  assert.equal(reserved.features.find(item => item.id === 'consumer').state, 'blocked');
  const replay = { ...f.historical.submissions[0], submissionId: 'replayed-result', changedFiles: [f.path] };
  await assert.rejects(previewDependencyRepairs(reserved, replay, f.harness.kernel.now, f.harness.evidenceStore),
    { code: 'DEPENDENCY_REPAIR_COMPLETION_INVALID' });
  const next = await dispatchAndBind(f, 'run');
  assert.equal(next.dispatch.featureId, owner.id);
  const sibling = 'src/container.mjs';
  const changedFiles = [f.path, sibling];
  await writeFile(f.source, 'export const supportsPrivateDeal = true;');
  await writeFile(resolve(f.workspace, sibling), 'export const conservesItems = true;');
  const completion = { status: 'completed', summary: 'Restored and reverified private distribution.',
    changedFiles, outputs: f.output(changedFiles) };
  const result = await recordResult(f, 'run', next.dispatch, {
    ...completion, scopeAdjustments: [{ path: sibling, reason: 'Keep private item conservation within the Runtime module.' }],
  });
  assert.ok(result.state.events.some(event => event.type === 'feature.project-local-scope-adjusted'
    && event.adjustments[0].path === sibling));
  assert.equal(result.state.metadata.dependencyRepairs[0].status, 'completed');
  assert.notEqual(result.state.features.find(item => item.id === owner.id).submissionId, f.row.submissionId);
  assert.equal(result.state.features.find(item => item.id === 'consumer').state, 'pending');
  assert.equal((await dispatchAndBind(f, 'run')).dispatch.featureId, 'consumer');
  assert.deepEqual(await f.harness.authorityStore.read(f.projectId, 'original'), f.historical);
});

test('implement repairs a missing producer capability within approved consumer acceptance', async t => {
  const f = await fixture(t, { transitive: true, implementation: true });
  const state = await diagnose(f, { compatibility: true });
  const id = f.review.dispatch.featureId;
  const candidate = inspectDependencyRepair(state, id);
  assert.equal(candidate.compatibilityRepair.criterion, 'consumer accepted');
  assert.deepEqual(candidate.compatibilityRepair.verificationItem, f.proposal.verification[0]);
  const outsideImplement = structuredClone(state);
  outsideImplement.metadata.commandIntent.action = 'amend';
  assert.equal(inspectDependencyRepair(outsideImplement, id), null);
  const changedAcceptance = structuredClone(state);
  changedAcceptance.submissions.at(-1).result.outputs.diagnosis.value.contractReview.criteria[0].applicability = 'contract-change';
  assert.equal(inspectDependencyRepair(changedAcceptance, id), null);
  const changedVerification = structuredClone(state);
  changedVerification.submissions.at(-1).result.outputs.diagnosis.value.resolutionActions[0].compatibilityRepair.verificationIndex = 1;
  assert.equal(inspectDependencyRepair(changedVerification, id), null);
  const { state: reserved } = await f.harness.applyInterruptionReview(f.projectId, 'run', id, 'reserve-compatibility-repair');
  const owner = reserved.features.find(item => item.id === f.row.featureId);
  assert.equal(owner.state, 'pending');
  assert.deepEqual(owner.metadata.approvedProposal, f.proposal);
  assert.deepEqual(reserved.metadata.dependencyRepairs[0].compatibilityRepair, candidate.compatibilityRepair);
  const dispatched = await dispatchAndBind(f, 'run');
  assert.equal(dispatched.dispatch.featureId, owner.id);
  const sibling = 'src/unreserved.mjs';
  await writeFile(resolve(f.workspace, sibling), 'export const outsideScope = true;');
  await assert.rejects(recordResult(f, 'run', dispatched.dispatch, {
    status: 'blocked', summary: 'Unreserved write.', changedFiles: [sibling],
    failureClass: 'scope-blocker', blocker: { kind: 'scope', summary: 'Out of the reserved write set.' },
  }), { code: 'COMPATIBILITY_REPAIR_PATH_OUTSIDE_OWNER' });
});

test('an earlier contract stop is carried into a bounded compatibility review', async t => {
  const f = await fixture(t, { transitive: true, implementation: true });
  const prior = await diagnose(f, { historicalBoundary: true });
  const saved = (await f.harness.authorityStore.transact(f.projectId, 'run', { ...command(prior), payload: {} }, state => {
    const review = state.features.find(item => item.id === f.review.dispatch.featureId);
    delete review.metadata.intervention.implementationCompatibilityReview;
  })).state;
  const next = structuredClone(saved);
  next.runId = 'replacement';
  next.features = next.features.filter(item => item.kind !== 'execution-diagnostic');
  next.features[0].state = 'pending';
  next.submissions = [];
  await carryInterventions({ state: next, prior: saved, roots: new Set(['consumer']),
    evidenceStore: f.harness.evidenceStore, authorityStore: f.harness.authorityStore });
  assert.equal(next.features[0].state, 'blocked');
  const projected = await preparePendingDependencyRepair({ state: saved,
    project: await f.harness.projectRegistry.get(f.projectId), kernel: f.harness.kernel,
    evidenceStore: f.harness.evidenceStore, authorityStore: f.harness.authorityStore });
  assert.equal(projected.result.clarification, true);
  const corrected = await applyPendingInterruptionReviews(f.harness, saved, 'apply-compatibility-clarification');
  const clarification = corrected.features.find(item => item.id === projected.result.featureId);
  assert.equal(clarification.state, 'pending');
  assert.equal(clarification.metadata.intervention.implementationCompatibilityReview, true);
  assert.ok(clarification.metadata.intervention.validationFeedback.issues.some(item =>
    item.code === 'IMPLEMENTATION_COMPATIBILITY_REVIEW_REQUIRED'));
  assert.deepEqual(clarification.allowedPaths, []);
});

test('the live review loop preserves an already reserved correction when new review rules would revise the parent assessment', async t => {
  const f = await fixture(t, { transitive: true, implementation: true });
  const diagnosed = await diagnose(f, { historicalBoundary: true, missingOwnerReview: true });
  const reserved = await applyPendingInterruptionReviews(f.harness, diagnosed, 'reserve-owner-clarification');
  const parent = reserved.features.find(item => item.id === f.review.dispatch.featureId);
  const next = reserved.features.find(item => item.metadata.intervention?.correctionOf === parent.submissionId);
  assert.equal(next.state, 'pending');
  assert.deepEqual(next.metadata.intervention.validationFeedback.issues.map(item => item.code), ['DEPENDENCY_STOP_REVIEW_REQUIRED']);
  const migrated = (await f.harness.authorityStore.transact(f.projectId, 'run', { ...command(reserved), payload: {} }, state => {
    const previous = state.features.find(item => item.id === parent.id);
    delete previous.metadata.intervention.implementationCompatibilityReview;
  })).state;
  const resumed = await applyPendingInterruptionReviews(f.harness, migrated, 'resume-after-review-policy-change');
  assert.deepEqual(resumed, migrated);
  assert.equal((await dispatchAndBind(f, 'run')).dispatch.featureId, next.id);
});

test('a legacy scope escalation survives replacement as a read-only clarification', async t => {
  const f = await fixture(t);
  const prior = await diagnose(f, { historicalBoundary: true });
  const review = prior.features.find(item => item.id === f.review.dispatch.featureId);
  delete review.metadata.intervention.inheritedRepairReview;
  const next = structuredClone(prior);
  next.runId = 'replacement';
  next.features = next.features.filter(item => item.kind !== 'execution-diagnostic');
  next.features[0].state = 'pending';
  next.submissions = [];
  await carryInterventions({ state: next, prior, roots: new Set(['consumer']),
    evidenceStore: f.harness.evidenceStore, authorityStore: f.harness.authorityStore });
  assert.equal(next.features[0].state, 'blocked');
  assert.deepEqual(next.submissions.map(item => item.submissionId).sort(), prior.submissions.map(item => item.submissionId).sort());
  const saved = (await f.harness.authorityStore.transact(f.projectId, 'run', { ...command(prior), payload: {} }, state => {
    delete state.features.find(item => item.id === review.id).metadata.intervention.inheritedRepairReview;
  })).state;
  const projected = await preparePendingDependencyRepair({ state: saved,
    project: await f.harness.projectRegistry.get(f.projectId), kernel: f.harness.kernel,
    evidenceStore: f.harness.evidenceStore, authorityStore: f.harness.authorityStore });
  assert.equal(projected.result.clarification, true);
  assert.deepEqual(await f.harness.authorityStore.read(f.projectId, 'run'), saved);
  const corrected = await applyPendingInterruptionReviews(f.harness, saved, 'look-for-inherited-owner');
  assert.equal(corrected.features.find(item => item.id === 'consumer').state, 'blocked');
  const clarification = corrected.features.find(item => item.metadata.intervention?.correctionOf === review.submissionId);
  assert.equal(projected.result.featureId, clarification.id);
  assert.equal(clarification.state, 'pending');
  assert.deepEqual(clarification.allowedPaths, []);
  assert.equal(clarification.metadata.intervention.subject.inheritedDependencies[0].ownerSubmissionId, f.row.submissionId);
});
