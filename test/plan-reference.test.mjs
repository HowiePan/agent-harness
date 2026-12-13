import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { sha256 } from '../src/common/canonical.mjs';
import { defineNodeTaskContract } from '../src/common/task-contract.mjs';
import { deliveryValueSchemas } from '../src/flows/delivery-lifecycle/contracts/index.mjs';
import { ensurePlanApprovalArtifact, planApprovalSnapshot, reviewedPlanProposal } from '../src/flows/delivery-lifecycle/plan-approval.mjs';
import { planReference, readPlanReferenceFile, resolvePlanOutput } from '../src/flows/delivery-lifecycle/plan-reference.mjs';
import { boundPlanReviewFollowUps } from '../src/flows/delivery-lifecycle/plan-review-loop.mjs';
import { createDeliveryLifecycleProfile } from '../src/flows/delivery-lifecycle/policy/delivery-lifecycle.mjs';
import { validateBusinessResult, validateProfileResult } from '../src/platform/execution/result-contract.mjs';
import { isResultCorrection } from '../src/platform/execution/result-correction.mjs';
import { makeFixture } from './test-support.mjs';

const largePlanPayload = (projectId, suffix = 'v1') => {
  const padding = `detail-${suffix}-`.repeat(15000);
  const features = ['F-01', 'F-02'];
  const proposedFeatures = [
    {
      id: 'F-01',
      projectId,
      disposition: 'project-owned',
      allowedPaths: ['src/core.mjs'],
      dependsOn: [],
      contracts: [`Core API contract ${suffix}: ${padding}`],
      verification: ['npm test -- core'],
      sourceExits: [],
    },
    {
      id: 'F-02',
      projectId,
      disposition: 'project-owned',
      allowedPaths: ['src/feature.mjs'],
      dependsOn: ['F-01'],
      contracts: [`Feature API contract ${suffix}: ${padding}`],
      verification: ['npm test -- feature'],
      sourceExits: [],
    },
  ];
  return {
    features,
    proposedFeatures,
    acceptanceCoverage: { gate: ['F-01', 'F-02'] },
  };
};

const planningFeature = (allowedPaths = ['docs/versions']) => ({
  id: 'plan/V3.9.0',
  allowedPaths,
  forbiddenPaths: ['.git', '.agent-harness-data', '.cardworld-local'],
  metadata: {
    stage: 'version-planning',
    workflow: { nodeId: 'plan' },
    outputPorts: { plan: 'delivery-plan-v1' },
    outputValueSchemas: { plan: deliveryValueSchemas['delivery-plan-v1'] },
  },
  state: 'completed',
});

const reviewerFeature = () => ({
  id: 'plan-review/V3.9.0',
  allowedPaths: [],
  forbiddenPaths: ['.git', '.agent-harness-data', '.cardworld-local'],
  metadata: {
    stage: 'plan-review',
    workflow: { nodeId: 'plan-review' },
    outputPorts: { 'plan-review': 'delivery-plan-review-v1' },
  },
  state: 'completed',
});

const makeState = ({ projectId, workspaceRoot, planner, reviewer = reviewerFeature(), submissions = [] }) => ({
  projectId,
  runId: 'run-plan-ref',
  sourceDigest: 'a'.repeat(64),
  metadata: {
    workspace: { root: workspaceRoot },
    commandIntent: { action: 'plan', target: 'V3.9.0' },
    projectFilePolicy: {
      version: 'project-files/1',
      mode: 'project-owned',
      roots: ['src', 'docs/versions'],
      protectedPaths: ['.git', '.agent-harness-data'],
    },
  },
  profile: { config: { requireCanonicalDecision: false, requireUserCodeReview: false, requiredFinalGates: [], planReviewLimit: 4 } },
  features: [planner, reviewer],
  submissions,
  decisions: [],
  gates: [],
});

test('large delivery-plan-v1 via planRef passes business and profile validation while native 256 KiB inline cap stays strict', async t => {
  const f = await makeFixture();
  t.after(f.cleanup);

  const planObj = largePlanPayload(f.projectId);
  assert(Buffer.byteLength(JSON.stringify(planObj)) > 256 * 1024);

  const relPath = 'docs/versions/v3/v3.9.0-plan.json';
  const absPath = resolve(f.workspace, relPath);
  await mkdir(resolve(f.workspace, 'docs/versions/v3'), { recursive: true });
  const rawBytes = Buffer.from(`${JSON.stringify(planObj, null, 2)}\n`, 'utf8');
  await writeFile(absPath, rawBytes);
  const refValue = planReference({ path: relPath, sha256: sha256(rawBytes) });

  const feature = planningFeature();
  const state = makeState({ projectId: f.projectId, workspaceRoot: f.workspace, planner: feature });
  const result = {
    status: 'completed',
    summary: 'Consolidated V3.9.0 plan written to artifact file',
    changedFiles: [relPath],
    outputs: {
      plan: { schemaId: 'delivery-plan-v1', value: refValue, evidenceRefs: [relPath] },
    },
  };

  assert(Buffer.byteLength(JSON.stringify(result.outputs)) < 1024);
  validateBusinessResult(result, { conversationVisible: true, feature });
  const profile = createDeliveryLifecycleProfile();
  validateProfileResult({ profile, state, feature, result });

  assert.deepEqual(resolvePlanOutput(refValue, { state, feature, workspaceRoot: f.workspace }), planObj);

  assert.throws(() => validateBusinessResult({
    ...result,
    outputs: { plan: { schemaId: 'delivery-plan-v1', value: planObj, evidenceRefs: [relPath] } },
  }, { conversationVisible: true, feature }), { code: 'RESULT_OUTPUT_BUDGET_EXCEEDED' });
});

test('planRef rejects tampered digests, escaping/forbidden/outside paths, nested planRef, and invalid inner schemas as result corrections', async t => {
  const f = await makeFixture();
  t.after(f.cleanup);

  const feature = planningFeature();
  const state = makeState({ projectId: f.projectId, workspaceRoot: f.workspace, planner: feature });
  const profile = createDeliveryLifecycleProfile();
  const relPath = 'docs/versions/v3/v3.9.0-plan.json';
  const absPath = resolve(f.workspace, relPath);
  await mkdir(resolve(f.workspace, 'docs/versions/v3'), { recursive: true });

  const validObj = largePlanPayload(f.projectId);
  const validBytes = Buffer.from(JSON.stringify(validObj), 'utf8');
  await writeFile(absPath, validBytes);

  const checkProfileRejects = (ref, expectedReason) => {
    const res = {
      status: 'completed',
      summary: 'bad ref',
      changedFiles: [ref.planRef.path],
      outputs: { plan: { schemaId: 'delivery-plan-v1', value: ref, evidenceRefs: [ref.planRef.path] } },
    };
    validateBusinessResult(res, { conversationVisible: true, feature });
    assert.throws(() => validateProfileResult({ profile, state, feature, result: res }), err => {
      assert.equal(err.code, 'PROFILE_RESULT_REJECTED');
      assert.equal(isResultCorrection(err), true);
      if (expectedReason) assert.match(err.details.reason, expectedReason);
      return true;
    });
  };

  // SHA-256 mismatch
  checkProfileRejects(planReference({ path: relPath, sha256: '0'.repeat(64) }), /PLAN_REFERENCE_INPUT_STALE/);

  // Traversal & backslash & missing path
  checkProfileRejects(planReference({ path: 'docs/versions/../../outside.json', sha256: sha256(validBytes) }), /PLAN_REFERENCE_INVALID/);
  checkProfileRejects(planReference({ path: 'docs\\versions\\v3.9.0-plan.json', sha256: sha256(validBytes) }), /PLAN_REFERENCE_INVALID/);
  checkProfileRejects(planReference({ path: 'docs/versions/v3/missing.json', sha256: sha256(validBytes) }), /PLAN_REFERENCE_INVALID/);

  // Forbidden / protected / outside allowedPaths
  await mkdir(resolve(f.workspace, '.cardworld-local'), { recursive: true });
  await writeFile(resolve(f.workspace, '.cardworld-local/plan.json'), validBytes);
  checkProfileRejects(planReference({ path: '.cardworld-local/plan.json', sha256: sha256(validBytes) }), /PLAN_REFERENCE_SCOPE_VIOLATION/);

  await mkdir(resolve(f.workspace, 'src'), { recursive: true });
  await writeFile(resolve(f.workspace, 'src/plan.json'), validBytes);
  checkProfileRejects(planReference({ path: 'src/plan.json', sha256: sha256(validBytes) }), /ACCESS|BOUNDARY|SCOPE_VIOLATION/);

  // Nested planRef inside the target file must fail
  const nestedRefBytes = Buffer.from(JSON.stringify(planReference({ path: relPath, sha256: sha256(validBytes) })), 'utf8');
  await writeFile(absPath, nestedRefBytes);
  checkProfileRejects(planReference({ path: relPath, sha256: sha256(nestedRefBytes) }), /PLAN_REFERENCE_INVALID/);

  // Invalid inner schema (missing proposedFeatures fields)
  const badSchemaBytes = Buffer.from(JSON.stringify({ features: ['F-01'], proposedFeatures: [{ id: 'F-01' }] }), 'utf8');
  await writeFile(absPath, badSchemaBytes);
  checkProfileRejects(planReference({ path: relPath, sha256: sha256(badSchemaBytes) }), /PLAN_REFERENCE_SCHEMA_INVALID/);

  // Invalid syntax
  const badJsonBytes = Buffer.from('{not json', 'utf8');
  await writeFile(absPath, badJsonBytes);
  checkProfileRejects(planReference({ path: relPath, sha256: sha256(badJsonBytes) }), /PLAN_REFERENCE_INVALID/);

  // Symlink check (skip only if OS denies unprivileged symlink creation)
  await writeFile(absPath, validBytes);
  const linkPath = resolve(f.workspace, 'docs/versions/v3/link-plan.json');
  try {
    await symlink(absPath, linkPath);
    assert.throws(() => readPlanReferenceFile(linkPath, sha256(validBytes)), { code: 'PLAN_REFERENCE_INVALID' });
    await rm(linkPath, { force: true });
  } catch (err) {
    if (!['EPERM', 'EACCES'].includes(err.code)) throw err;
  }
});

test('plan approval, Markdown artifact, and bounded plan-review loop stay compact and verify revised planRef digests', async t => {
  const f = await makeFixture();
  t.after(f.cleanup);

  const relPath = 'docs/versions/v3/v3.9.0-plan.json';
  const absPath = resolve(f.workspace, relPath);
  await mkdir(resolve(f.workspace, 'docs/versions/v3'), { recursive: true });

  const planV1 = largePlanPayload(f.projectId, 'v1');
  const bytesV1 = Buffer.from(JSON.stringify(planV1), 'utf8');
  await writeFile(absPath, bytesV1);
  const refV1 = planReference({ path: relPath, sha256: sha256(bytesV1) });

  const planner = planningFeature();
  planner.logicalRoot = 'plan/V3.9.0';
  planner.laneId = 'plan';
  planner.task = defineNodeTaskContract({
    role: { id: 'delivery-planner', description: 'Planner' },
    objective: 'Plan V3.9.0',
    instructions: ['Plan carefully.'],
    inputs: [],
    steps: [{ id: 'decompose', instruction: 'Decompose work.' }],
    constraints: ['Stay in scope.'],
    acceptance: ['Cover all criteria.'],
    evidenceRequirements: ['Cite paths.'],
  });
  planner.steps = planner.task.steps;
  planner.acceptance = planner.task.acceptance;

  const reviewer = reviewerFeature();
  reviewer.logicalRoot = 'plan-review/V3.9.0';
  reviewer.laneId = 'plan';
  reviewer.dependsOn = [planner.id];
  reviewer.task = defineNodeTaskContract({
    role: { id: 'plan-scope-reviewer', description: 'Reviewer' },
    objective: 'Review V3.9.0 plan',
    instructions: ['Inspect carefully.'],
    inputs: [{ id: 'upstream.plan.plan', source: 'upstream', nodeId: 'plan', portId: 'plan', schemaId: 'delivery-plan-v1', required: true, description: 'Plan' }],
    steps: [{ id: 'inspect', instruction: 'Inspect work.' }],
    constraints: ['Stay read-only.'],
    acceptance: ['Approve or reject.'],
    evidenceRequirements: ['Cite findings.'],
  });
  reviewer.steps = reviewer.task.steps;
  reviewer.acceptance = reviewer.task.acceptance;

  const state = makeState({
    projectId: f.projectId,
    workspaceRoot: f.workspace,
    planner: { ...planner, submissionId: 'submission:plan/V3.9.0' },
    reviewer: { ...reviewer, submissionId: 'submission:plan-review/V3.9.0' },
    submissions: [
      { featureId: planner.id, submissionId: 'submission:plan/V3.9.0', dispatchId: 'dispatch:plan/V3.9.0', result: { status: 'completed', outputs: { plan: { schemaId: 'delivery-plan-v1', value: refV1 } } } },
      { featureId: reviewer.id, submissionId: 'submission:plan-review/V3.9.0', dispatchId: 'dispatch:plan-review/V3.9.0', result: { status: 'completed', outputs: { 'plan-review': { schemaId: 'delivery-plan-review-v1', value: { approved: false, findings: ['F-02 needs src/extra.mjs in allowedPaths'] } } } } },
    ],
  });
  state.dispatches = [
    { featureId: planner.id, submissionId: 'submission:plan/V3.9.0', dispatchId: 'dispatch:plan/V3.9.0', status: 'committed' },
    { featureId: reviewer.id, submissionId: 'submission:plan-review/V3.9.0', dispatchId: 'dispatch:plan-review/V3.9.0', status: 'committed' },
  ];
  state.events = [
    { type: 'submission.committed', featureId: reviewer.id, submissionId: 'submission:plan-review/V3.9.0', status: 'completed', sequence: 1, epoch: 1, generation: 1 },
  ];
  const roots = state.features.map(item => structuredClone(item));

  const profile = createDeliveryLifecycleProfile();
  const followUps = profile.createFollowUpFeatures({ state, feature: state.features[1], result: state.submissions[1].result, findings: [] });
  assert.equal(followUps.length, 2);
  // Prior plan stored in metadata stays compact planRef (< 1 KiB), not the 256+ KiB expanded JSON
  assert.deepEqual(followUps[0].metadata.planReviewFeedback.priorPlan, refV1);
  assert(Buffer.byteLength(JSON.stringify(followUps[0].metadata.planReviewFeedback)) < 2048);

  const followUpEvents = followUps.map((item, idx) => ({
    type: 'feature.follow-up-created',
    featureId: item.id,
    sourceFeatureId: reviewer.id,
    sequence: 1 + idx,
    epoch: 1,
    generation: 1,
  }));
  const committedEvent = {
    type: 'submission.committed',
    featureId: reviewer.id,
    submissionId: 'submission:plan-review/V3.9.0',
    status: 'completed',
    sequence: 3,
    epoch: 1,
    generation: 1,
  };
  const boundIds = boundPlanReviewFollowUps({
    ...state,
    features: [...state.features, ...followUps],
    events: [...followUpEvents, committedEvent],
  }, roots);
  assert.deepEqual([...boundIds], followUps.map(item => item.id));

  // Revised plan written to disk updates sha256 -> passes approval & renders Markdown from resolved plan
  const planV2 = largePlanPayload(f.projectId, 'v2');
  planV2.proposedFeatures[1].allowedPaths.push('src/extra.mjs');
  const bytesV2 = Buffer.from(JSON.stringify(planV2), 'utf8');
  await writeFile(absPath, bytesV2);
  const refV2 = planReference({ path: relPath, sha256: sha256(bytesV2) });

  const approvedState = {
    ...state,
    features: [...state.features, ...followUps.map(item => ({ ...item, state: 'completed' }))],
    submissions: [
      ...state.submissions,
      { featureId: followUps[0].id, result: { status: 'completed', outputs: { plan: { schemaId: 'delivery-plan-v1', value: refV2 } } } },
      { featureId: followUps[1].id, result: { status: 'completed', outputs: { 'plan-review': { schemaId: 'delivery-plan-review-v1', value: { approved: true, findings: [] } } } } },
    ],
  };

  assert.deepEqual(reviewedPlanProposal(approvedState), planV2);
  const snapshot = planApprovalSnapshot(approvedState);
  assert.equal(snapshot.reviewApproved, true);
  assert.match(snapshot.markdown, /src\/extra\.mjs/);

  const approvalDir = resolve(f.root, 'approvals');
  await mkdir(approvalDir, { recursive: true });
  const artifact = await ensurePlanApprovalArtifact(approvalDir, approvedState);
  assert.match(await readFile(artifact.path, 'utf8'), /src\/extra\.mjs/);
});
