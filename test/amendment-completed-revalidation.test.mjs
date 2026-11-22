import test from 'node:test';
import assert from 'node:assert/strict';
import { digestJson } from '../src/common/canonical.mjs';
import { featureContractDigest } from '../src/common/interruption-contract.mjs';
import { selectAmendmentRetry, matchesAmendmentRetry } from '../src/application/plan-amendment-retry.mjs';
import { applyPlanAmendment, validateAmendmentScope } from '../src/flows/delivery-lifecycle/plan-amendment.mjs';
import { amendmentFixture } from './fixtures/plan-amendment.mjs';

const fixture = () => {
  const { revision } = amendmentFixture();
  const original = revision.parentPlan.proposedFeatures[0];
  original.deliveryBatches = [{ id: 'route' }];
  revision.amendmentScope.baselineCompatibilityPaths = ['docs/scope.json'];
  revision.implementationBaselines = [{ completed: [{ proposalId: original.id,
    proposalDigest: digestJson(original), submissionId: 'original-completion' }] }];
  const intent = { action: 'amend', selector: 'scope', workflowId: 'delivery', target: 'V1' };
  const request = { target: 'V1', amendmentScope: revision.amendmentScope };
  revision.changeRequestDigest = digestJson(request);
  const planner = { id: 'planner', logicalRoot: 'amend:planner', state: 'blocked', allowedPaths: ['docs/amend'],
    acceptance: ['Registered delta'], forbiddenPaths: [], metadata: { stage: 'version-planning' },
    blocker: { kind: 'scope', code: 'MISSING_OWNER' } };
  const spec = { sourceFeatureId: 'planner', sourceSubmissionId: 'blocked', sourceDigest: 'b'.repeat(64),
    contractDigest: featureContractDigest(planner) };
  const state = { projectId: 'sample', runId: 'draft', status: 'ready', revision: 7,
    sourceDigest: spec.sourceDigest, authorityDigest: 'a'.repeat(64), leases: [], dispatches: [], findings: [],
    decisions: [], metadata: { commandIntent: intent, lifecyclePlanDigest: 'c'.repeat(64), planRevision: revision,
      interruptionLedger: [{ id: 'diagnosis', sourceSubmissionId: 'blocked' }] },
    features: [planner, { id: 'diagnosis', kind: 'execution-diagnostic', state: 'completed', allowedPaths: [],
      metadata: { intervention: spec } }], submissions: [] };
  const commit = (id, featureId, result, changedFiles = []) => {
    const row = { submissionId: id, featureId, dispatchId: `dispatch-${id}`, result, changedFiles,
      evidenceRefs: [`evidence:${id}`], inputSourceDigest: state.sourceDigest, outputSourceDigest: state.sourceDigest };
    row.submissionDigest = digestJson(row); state.submissions.push(row);
    state.dispatches.push({ dispatchId: row.dispatchId, featureId, status: 'committed', submissionId: id });
  };
  commit('blocked', 'planner', { status: 'blocked', failureClass: 'scope-blocker', blocker: planner.blocker }, ['docs/amend/audit.json']);
  commit('diagnostic', 'diagnosis', { status: 'completed', outputs: { diagnosis: { value: {
    sourceSubmissionId: 'blocked', contractDigest: spec.contractDigest, conclusion: 'contract-change', repairPaths: ['docs/scope.json'],
  } } } });
  const scope = structuredClone(revision.amendmentScope);
  scope.featureIds.push('A0'); scope.planPointers.push('/proposedFeatures/0/deliveryBatches');
  scope.completedFeatureRevalidations = [{ featureId: 'A0', proposalDigest: digestJson(original), submissionId: 'original-completion' }];
  const input = { states: [state], intent, parentRunId: revision.parentRunId, parentPlanDigest: revision.parentPlanDigest,
    request: { ...request, amendmentScope: scope }, scope };
  return { state, input };
};

const strategyFixture = () => {
  const row = fixture(), revision = row.state.metadata.planRevision;
  revision.amendmentScope = structuredClone(row.input.scope);
  revision.amendmentScope.documents = [{ id: 'expanded', source: { path: 'docs/base.json', sha256: 'd'.repeat(64) },
    outputPath: 'docs/amend/expanded.json', allowedPointers: [...revision.amendmentScope.planPointers] }];
  revision.changeRequestDigest = digestJson({ target: 'V1', amendmentScope: revision.amendmentScope });
  row.input.scope = structuredClone(revision.amendmentScope);
  row.input.scope.planPointers.push('/proposedFeatures/0/executionStrategy');
  row.input.scope.documents[0].allowedPointers.push('/proposedFeatures/0/executionStrategy');
  row.input.request.amendmentScope = row.input.scope;
  return row;
};

test('an already registered completed owner may append only its absent strategy with unchanged completion bindings', () => {
  const { state, input } = strategyFixture(), before = digestJson(state);
  const ref = selectAmendmentRetry(input);
  assert.equal(ref.runId, state.runId);
  assert(matchesAmendmentRetry(state, { intent: { ...input.intent, planRevision: { ...state.metadata.planRevision,
    amendmentScope: input.scope, changeRequestDigest: digestJson(input.request), replacesAmendment: ref } } }));
  assert.equal(digestJson(state), before);
});

test('existing-owner strategy registration rejects missing diagnosis, unbound completion and expanded writes', () => {
  for (const change of [
    row => { row.state.submissions.pop(); },
    row => { row.state.metadata.planRevision.amendmentScope.completedFeatureRevalidations = []; row.input.scope.completedFeatureRevalidations = []; },
    row => { row.state.metadata.planRevision.implementationBaselines[0].completed[0].submissionId = 'forged'; },
    row => { row.state.metadata.planRevision.parentPlan.proposedFeatures[0].executionStrategy = { existing: true }; },
    row => { row.state.metadata.planRevision.amendmentScope.planPointers.pop(); },
    row => { row.state.metadata.planRevision.amendmentScope.documents[0].allowedPointers.pop(); },
    row => { row.input.scope.documents[0].allowedPointers.pop(); },
    row => { row.input.scope.planPointers.push('/proposedFeatures/0/allowedPaths'); },
    row => { row.input.scope.documents[0].allowedPointers.push('/proposedFeatures/0/allowedPaths'); },
    row => { row.input.scope.completedFeatureRevalidations[0].proposalDigest = 'f'.repeat(64); },
    row => { row.input.scope.batchPolicy = { maxBatchesPerFeature: 20 }; },
    row => { row.input.scope.featureIds.reverse(); },
    row => { row.state.metadata.operatorStop = { requested: true }; },
    row => { row.state.leases.push({ status: 'active' }); },
  ]) {
    const row = strategyFixture(); change(row);
    assert.throws(() => selectAmendmentRetry(row.input), { code: 'PLAN_AMENDMENT_RETRY_UNSAFE' });
  }
});

test('generic same-owner retry cannot bypass completion protection by adding only expanded pointers', () => {
  const row = strategyFixture(); row.input.scope.planPointers.pop();
  assert.throws(() => selectAmendmentRetry(row.input), { code: 'PLAN_AMENDMENT_RETRY_UNSAFE' });
});

test('a diagnosed correction explicitly binds the completed original owner without mutating history', () => {
  const { state, input } = fixture(), before = digestJson(state);
  validateAmendmentScope(input.scope);
  const ref = selectAmendmentRetry(input);
  const plan = { intent: { ...input.intent, planRevision: { ...state.metadata.planRevision,
    amendmentScope: input.scope, changeRequestDigest: digestJson(input.request), replacesAmendment: ref } } };
  assert(matchesAmendmentRetry(state, plan));
  assert.equal(ref.runId, state.runId);
  assert.equal(digestJson(state), before);
  assert.equal(ref.preservedDraft, undefined);
});

test('completed owner registration rejects missing diagnosis, forged completion and broader scope', () => {
  for (const change of [
    row => { delete row.input.scope.completedFeatureRevalidations; },
    row => { row.input.scope.completedFeatureRevalidations[0].submissionId = 'other'; },
    row => { row.input.scope.completedFeatureRevalidations[0].proposalDigest = 'f'.repeat(64); },
    row => { row.state.metadata.planRevision.parentPlan.proposedFeatures[0].projectId = 'other'; },
    row => { row.state.submissions.pop(); },
    row => { row.state.submissions.at(-1).outputSourceDigest = 'stale'; },
    row => { row.state.metadata.interruptionLedger = []; },
    row => { row.state.metadata.operatorStop = { requested: true }; },
    row => { row.state.leases.push({ status: 'active' }); },
    row => { row.state.findings.push({ status: 'open' }); },
    row => { row.input.scope.planPointers.push('/proposedFeatures/0/allowedPaths'); },
    row => { row.input.scope.documents.push({ id: 'other' }); },
    row => { row.input.scope.batchPolicy = { maxBatchesPerFeature: 20 }; },
    row => { row.input.scope.featureIds.reverse(); },
    row => { row.state.submissions.push({ result: { status: 'completed' } }); },
  ]) {
    const row = fixture(); change(row);
    assert.throws(() => selectAmendmentRetry(row.input), { code: 'PLAN_AMENDMENT_RETRY_UNSAFE' });
  }
});

test('revalidation entries require exact membership and original completion identity at materialization', () => {
  const { state, input } = fixture();
  const revision = { ...state.metadata.planRevision, amendmentScope: input.scope };
  const patch = { version: 'plan-amendment/1', basePlanDigest: revision.parentPlanDigest,
    changeRequestDigest: revision.changeRequestDigest, documents: [], changes: [{
      path: '/proposedFeatures/0/deliveryBatches', expectedDigest: digestJson([{ id: 'route' }]), value: [{ id: 'revised-route' }],
    }] };
  const candidate = applyPlanAmendment(revision, patch);
  assert(candidate.amendment.affectedFeatureIds.includes('A0'));
  assert.equal(candidate.proposedFeatures[0].deliveryBatches[0].id, 'revised-route');
  revision.implementationBaselines[0].completed[0].submissionId = 'tampered';
  assert.throws(() => applyPlanAmendment(revision, patch), { code: 'PLAN_AMENDMENT_REVALIDATION_INVALID' });
  const invalid = structuredClone(input.scope); invalid.completedFeatureRevalidations[0].featureId = 'absent';
  assert.throws(() => validateAmendmentScope(invalid), { code: 'PLAN_AMENDMENT_REVALIDATION_INVALID' });
});
