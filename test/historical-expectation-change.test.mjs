import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import test from 'node:test';
import { sha256 } from '../src/common/canonical.mjs';
import { validateContinuousExecution } from '../src/common/continuous-execution.mjs';
import { featureContractDigest } from '../src/common/interruption-contract.mjs';
import { createLifecycleCommandBoundary, createLifecycleCommandHost } from '../src/application/lifecycle-command-context.mjs';
import { acceptHistoricalExpectationForCommand, applyAutomaticHistoricalExpectation, assertHistoricalExpectationPaths, buildHistoricalExpectationChange,
  findAutomaticHistoricalExpectation, historicalExpectationInputs, historicalExpectationSelector, resumeRecordedHistoricalExpectation,
  stageHistoricalExpectationChange } from '../src/application/historical-expectation-change.mjs';
import { advanceIdleInterruption } from '../src/application/lifecycle-execution-service.mjs';
import { prepareImplementationEvidenceInputs } from '../src/application/implementation-evidence-inputs.mjs';
import { scheduleFeatures } from '../src/kernel/work-graph.mjs';
import { makeFixture } from './test-support.mjs';

const files = { inventory: 'docs/history.json', receiver: 'tests/receiver.rs',
  suite: 'tests/suites/original.rs', support: 'tests/support.rs', runner: 'scripts/verify.py', producer: 'src/producer.rs' };

const setup = async t => {
  const f = await makeFixture();
  t.after(f.cleanup);
  const testBody = 'fn example() { assert!(query()); }\n';
  const rows = [{ actionId: 'private-correction-line-1', path: files.receiver, test: 'example', line: 1,
    sourceLineSha256: sha256(testBody.trimEnd()) }];
  const contents = {
    [files.receiver]: testBody, [files.suite]: 'mod receiver;\n', [files.producer]: 'fn prepare() {}\n',
    [files.inventory]: JSON.stringify({ status: 'original-baseline', target: { name: 'original', path: files.suite },
      files: [{ path: files.receiver, functions: [{ name: 'example', assertions: [{ line: 1, sourceLineSha256: rows[0].sourceLineSha256 }] }] }] }),
  };
  for (const [path, text] of Object.entries(contents)) {
    await mkdir(resolve(f.workspace, path, '..'), { recursive: true });
    await writeFile(resolve(f.workspace, path), text);
  }
  const guard = { id: 'producer', logicalRoot: 'producer', state: 'completed', submissionId: 'producer-completed',
    allowedPaths: [files.producer], forbiddenPaths: [], acceptance: ['Prevent private record history from leaking through counts or failure.'] };
  const owner = { id: 'receiving', logicalRoot: 'receiving', state: 'blocked', submissionId: 'blocked', dependsOn: [guard.id],
    allowedPaths: [files.receiver, files.inventory, files.suite, files.support, files.runner], forbiddenPaths: ['src'],
    acceptance: ['Retain all historical queries through the production API.'],
    metadata: { stage: 'implementation', deliveryBatch: { phase: 'development',
      writePaths: [files.receiver, files.inventory, files.suite, files.support, files.runner],
      checks: [{ id: 'verify-source-handoff', inputs: [files.runner],
        command: ['python', '-B', '-c', 'validate source inputs', files.runner] }] } } };
  const criterion = owner.acceptance[0];
  const contractDigest = featureContractDigest(owner);
  const sourceDigest = sha256('current-source');
  const diagnosis = { conclusion: 'contract-change',
    contractReview: {
      criteria: [{ index: 0, criterion, applicability: 'contract-change', evidencePaths: Object.keys(contents) }],
      materialChange: { featureId: owner.id, criterion, change: 'Reject cross-audience correction on the native route.',
        evidencePaths: Object.keys(contents) },
      historicalReconciliation: { kind: 'privacy-noninterference', ownerFeatureId: guard.id },
      dependencyReviews: [{ ownerFeatureId: guard.id, ownerSubmissionId: guard.submissionId,
        ownerDigest: featureContractDigest(guard), criterion: guard.acceptance[0], evidencePaths: [files.producer] }],
    },
    evidence: Object.entries(contents).map(([path, text]) => ({path, sha256: sha256(text)})),
    resolutionActions: [{ id: rows[0].actionId, kind: 'blocked', paths: [files.producer],
      summary: 'The old private operation changed the public count.' }],
    remainingWork: [{ unknowns: [{ actionId: rows[0].actionId, classification: 'contract-change',
      action: 'Keep the public count.', verification: 'Compare the same public query before and after rejection.' }] }],
  };
  const review = { featureId: 'diagnostic', submissionId: 'review', submissionDigest: sha256('diagnostic'),
    changedFiles: [], inputSourceDigest: sourceDigest, outputSourceDigest: sourceDigest,
    result: { status: 'completed', outputs: { diagnosis: { value: diagnosis } } } };
  const assessment = { disposition: 'blocked', contractReviewVerified: true,
    issues: [], boundaries: [{ classification: 'contract-change' }] };
  const proof = await f.harness.evidenceStore.put({ ...assessment, reviewSubmissionId: review.submissionId,
    reviewSubmissionDigest: review.submissionDigest, sourceSubmissionId: 'blocked', sourceDigest, contractDigest },
  { projectId: f.projectId, runId: 'run', epoch: 1, generation: 1, sourceDigest, featureId: 'diagnostic' });
  const state = {
    projectId: f.projectId, runId: 'run', status: 'ready', sourceDigest, revision: 1, epoch: 1, generation: 1,
    features: [guard, owner, {id:'diagnostic', kind:'execution-diagnostic', state:'completed', metadata: {intervention:{sourceFeatureId:owner.id}}},
      { id: 'convergence', logicalRoot: 'convergence', state: 'pending', allowedPaths: ['report.md'], dependsOn: [owner.id] }],
    metadata: { workspace: {root:f.workspace}, commandIntent: {action:'implement', target:'v1'},
      continuousExecution: validateContinuousExecution({version:'continuous-execution/1'}),
      approvedPlan: { planDigest: sha256('plan'), artifactDigest: sha256('typed plan') } },
    decisions: [{ kind: 'execution-intervention-assessment', actor: 'harness', featureId: owner.id, decision: 'verified', disposition: 'blocked',
      sourceSubmissionId: 'blocked', reviewSubmissionId: review.submissionId, sourceDigest, contractDigest,
      assessment, evidenceRef: proof.ref }],
    submissions: [{ featureId: owner.id, submissionId: 'blocked', result: {status:'blocked', failureClass:'scope-blocker'} }, review,
      { featureId: guard.id, submissionId: guard.submissionId, submissionDigest: sha256('producer'), result: {status:'completed'} }],
    dispatches: [], leases: [],
  };
  const input = { featureId: owner.id, reviewSubmissionId: review.submissionId, inventoryPath: files.inventory, cases: rows };
  return { f, state, owner, guard, input, evidenceStore: f.harness.evidenceStore };
};

test('an exact native approval reopens the original batch and hands the evidence to convergence', async t => {
  const { f, state, owner, input, evidenceStore } = await setup(t);
  const dataRoot = evidenceStore.root;
  const candidate = await stageHistoricalExpectationChange({ dataRoot, state, evidenceStore, input });
  const cmd = `expectation:${candidate.approvalDigest}`;
  assert.equal(historicalExpectationSelector([cmd]), candidate.approvalDigest);
  const plan = { project: {id:state.projectId}, intent: state.metadata.commandIntent, run: {executionWorkspaceRoot:f.workspace} };
  const host = createLifecycleCommandHost({ provider: 'native-test', verifyActive: () => ({active:true}),
    verifyCommand: req => ({purpose:'business',verified:true,reference:`native-event-${req.commandId}`,commandId:req.commandId,
      scope:{projectId:state.projectId,action:'implement',target:'v1',workspaceRoot:f.workspace},
      command:{arguments: req.commandId === 'approve' ? [cmd] : []} }) });
  const boundary = createLifecycleCommandBoundary({root:dataRoot, host});
  const seen = [];
  const before = featureContractDigest(owner);
  const kernel = {
    async recordDecision(projectId, runId, decision, {expectedRevision}) {
      assert.deepEqual([projectId, runId, expectedRevision], [state.projectId,state.runId,state.revision]);
      state.decisions.push(decision);
      state.revision++;
      seen.push('record');
      return {state};
    },
    async reopenFeature(projectId, runId, record, {expectedRevision}) {
      assert.deepEqual([projectId, runId, expectedRevision, record.featureId], [state.projectId,state.runId,state.revision,owner.id]);
      assert.equal(state.decisions.at(-1).kind,'historical-expectation-approved');
      state.revision++;
      owner.state = 'pending';
      seen.push('reopen');
      return {state};
    },
  };
  const apply = approval => acceptHistoricalExpectationForCommand({ approval, state, dataRoot, kernel, evidenceStore,
    sourceSnapshot: {digest:state.sourceDigest} });
  await boundary.run({commandId:'ordinary'}, async () => apply(await boundary.historicalExpectationProof(plan)));
  assert.deepEqual(seen, []);
  assert.equal(await boundary.historicalExpectationProof(plan, {inspect:true}), null);
  await assert.rejects(() => boundary.historicalExpectationProof(plan), {code:'CURRENT_USER_COMMAND_REQUIRED'});
  await boundary.run({commandId:'approve'}, async () => apply(await boundary.historicalExpectationProof(plan)));
  assert.deepEqual(seen, ['record', 'reopen']);
  assert.equal(featureContractDigest(owner), before);
  assert.equal(state.submissions.length, 3);
  assert.equal(state.decisions.at(-1).userReference, 'native-event-approve');
  const forwarded = await historicalExpectationInputs({state, feature:state.features.at(-1), evidenceStore});
  assert.equal(forwarded[0].candidate.approvalDigest, candidate.approvalDigest);
  assert.equal(forwarded[0].completionCredit, false);
  assertHistoricalExpectationPaths(state, owner, [files.receiver,files.support]);
  assert.throws(() => assertHistoricalExpectationPaths(state, owner, [files.runner]), {code:'HISTORICAL_EXPECTATION_CHANGE_INVALID'});
  assert.throws(() => assertHistoricalExpectationPaths(state, owner, [files.inventory]), {code:'HISTORICAL_EXPECTATION_CHANGE_INVALID'});
  assert.throws(() => assertHistoricalExpectationPaths(state, owner, [files.suite]), {code:'HISTORICAL_EXPECTATION_CHANGE_INVALID'});
});

test('plain implement reconciles the protected observation at idle and schedules the original downstream next', async t => {
  const { f, state, owner, guard, evidenceStore } = await setup(t);
  const before = featureContractDigest(owner);
  const apply = candidate => applyAutomaticHistoricalExpectation({ state, candidate, evidenceStore, kernel,
    commandId: 'implement', sourceSnapshot: {digest:state.sourceDigest} });
  const inspect = () => findAutomaticHistoricalExpectation({state, evidenceStore});
  guard.state = 'pending';
  assert.equal(await inspect(), null);
  guard.state = 'completed';
  const kernel = {
    async recordDecision(projectId, runId, decision) {
      state.decisions.push(decision);
      state.revision++;
      return { state };
    },
    async reopenFeature(projectId, runId, {featureId}) {
      assert.equal(featureId, owner.id);
      owner.state = 'pending';
      state.revision++;
      return { state };
    },
  };
  const reconciled = await advanceIdleInterruption({ context: {}, state, commandId: 'implement',
    api: { async reconcileHistoricalExpectation() { return apply(await inspect()); } } });
  assert.equal(reconciled.decisions.at(-1).actor, 'harness');
  assert.equal(reconciled.decisions.at(-1).decision, 'verified');
  assert.equal(featureContractDigest(owner), before);
  const schedulable = () => scheduleFeatures({ features: state.features, limit: 1 }).map(item => item.id);
  assert.deepEqual(schedulable(), [owner.id]);
  const downstream = state.features.at(-1);
  const evidence = await historicalExpectationInputs({ state, feature: downstream, evidenceStore });
  assert.equal(evidence[0].completionCredit, false);
  assert.equal(evidence[0].candidate.protection.ownerFeatureId, guard.id);
  assertHistoricalExpectationPaths(state, owner, [files.receiver, files.runner]);
  assert.throws(() => assertHistoricalExpectationPaths(state, owner, [files.producer]), {code:'HISTORICAL_EXPECTATION_CHANGE_INVALID'});
  assert.throws(() => assertHistoricalExpectationPaths(state, owner, [files.inventory]), {code:'HISTORICAL_EXPECTATION_CHANGE_INVALID'});
  const [packetInput] = await prepareImplementationEvidenceInputs({
    state, feature: owner, evidenceStore, authorityStore: f.harness.authorityStore,
  });
  assert.equal(packetInput.kind, 'approved-historical-expectation');
  assert.equal(packetInput.originRunId, state.runId);
  assert.equal(packetInput.evidenceRef, state.decisions.at(-1).evidenceRef);
  owner.state = 'completed';
  assert.deepEqual(schedulable(), [downstream.id]);
  assert.equal(await inspect(), null);
});

test('recorded automatic reconciliation resumes after a failed reopen without a new decision', async t => {
  const { state, owner, evidenceStore } = await setup(t);
  const candidate = await findAutomaticHistoricalExpectation({state, evidenceStore});
  const options = {state, evidenceStore, commandId: 'implement', sourceSnapshot: {digest:state.sourceDigest}};
  await assert.rejects(() => applyAutomaticHistoricalExpectation({ ...options, candidate, kernel: {
    async recordDecision(projectId, runId, decision) { state.decisions.push(decision); return {state}; },
    async reopenFeature() { throw new Error('interrupted after record'); },
  } }), /interrupted after record/);
  const resumed = await resumeRecordedHistoricalExpectation({ ...options, kernel: {
    async reopenFeature(projectId, runId, {featureId}) { assert.equal(featureId, owner.id); owner.state = 'pending'; return {state}; },
  } });
  assert.equal(resumed.decisions.length, 2);
  assert.equal(owner.state, 'pending');
});

test('scope, inventory drift, and another protected boundary fail closed', async t => {
  const { f, state, owner, input, evidenceStore } = await setup(t);
  const build = (data = input) => buildHistoricalExpectationChange({state, evidenceStore, input:data});
  const prepared = await build();
  assert.equal(prepared.contractDigest, featureContractDigest(owner));
  assert(await build());
  const invalid = {code:'HISTORICAL_EXPECTATION_CHANGE_INVALID'};
  await assert.rejects(() => build({...input,cases:input.cases.map(row=>({...row,line:2}))}), invalid);
  owner.metadata.deliveryBatch.checks.push({id:'skip-original-check'});
  await assert.rejects(() => build(), invalid);
  owner.metadata.deliveryBatch.checks.pop();
  await writeFile(resolve(f.workspace, files.suite), 'mod other;\n');
  await assert.rejects(() => build(), invalid);
});
