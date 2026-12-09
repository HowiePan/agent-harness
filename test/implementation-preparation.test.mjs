import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createHarness } from '../src/application/harness.mjs';
import { loadExtensionPack } from '../src/platform/extensions/contract.mjs';
import { createDeliveryProjectDescriptor } from '../src/flows/delivery-lifecycle/descriptor.mjs';
import { projectExecutionPolicyDecisionContext } from '../src/platform/registry/project-registry.mjs';
import { planApprovalSnapshot } from '../src/flows/delivery-lifecycle/plan-approval.mjs';
import { captureWorkspace } from '../src/common/workspace-snapshot.mjs';
import { harnessTemporaryRoot } from '../src/common/write-boundary.mjs';
import { resolveAttemptCarryover } from '../src/kernel/attempt-carryover.mjs';
import { digestJson } from '../src/common/canonical.mjs';
import { feature } from './test-support.mjs';
import { proposal } from './delivery-batch-support.mjs';

const fixture = async (t, { batched = true } = {}) => {
  await mkdir(harnessTemporaryRoot(), { recursive: true });
  const root = await mkdtemp(resolve(harnessTemporaryRoot(), 'preparation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspaceRoot = resolve(root, 'project');
  await mkdir(resolve(workspaceRoot, 'src'), { recursive: true });
  await writeFile(resolve(workspaceRoot, 'src/receiver.mjs'), 'export const receive=x=>x;');
  await writeFile(resolve(workspaceRoot, 'verify.mjs'), 'throw Error("Preparation must never execute this check");');
  const controlRoot = process.cwd();
  const extension = await loadExtensionPack('./src/flows/delivery-lifecycle/index.mjs', { controlRoot });
  const runtime = await loadExtensionPack('./integrations/codex/extensions/codex-runtime.mjs', { controlRoot });
  const harness = await createHarness({ controlRoot, dataRoot: resolve(root, 'data'), strictProjectIdentity: false,
    releaseIdentity: { version: '1.0.0', artifactDigest: 'a'.repeat(64) }, extensions: [extension, runtime] });
  const descriptor = createDeliveryProjectDescriptor({ id: 'project', workspaceRoot, maxConcurrency: 1,
    gateRecipes: [], actionPaths: { plan: ['docs'], implement: ['src','verify.mjs'], scope: ['docs'] } });
  delete descriptor.workspace.rootSelector;
  for (const pack of [extension, runtime]) descriptor.extensions.find(x => x.id === pack.id).digest = pack.digest;
  descriptor.policy.deliveryBatchPolicy = 'bounded-delivery/2';
  await harness.projectRegistry.register(descriptor, { commandId: 'fixture-project', authorityDecision: {
    actor: 'fixture', decision: 'approved', action: 'project-execution-policy-change', expiresAt: '2099-01-01T00:00:00.000Z',
    context: projectExecutionPolicyDecisionContext({ input: descriptor }) } });
  const source = await captureWorkspace(workspaceRoot);
  const state = await harness.kernel.prepareRun({ projectId: 'project', runId: 'approved', profileId: 'delivery-lifecycle',
    sourceDigest: source.digest, pluginSetDigest: 'b'.repeat(64), features: [feature('planner', {stage:'version-planning'}), feature('reviewer', {stage:'plan-review'})],
    profileConfig: { requireCanonicalDecision: false, requireUserCodeReview: false },
    metadata: { commandIntent: { action: 'plan', target: 'V1.0.0' }, workflow: { id: extension.workflows[0].id } } });
  state.status = 'closed';
  state.features.forEach(x => {x.state='completed';});
  const { deliveryPolicy, deliveryBatchReserve, deliveryBatches, ...direct } = proposal();
  const approvedFeature = batched ? { ...direct, deliveryPolicy, deliveryBatchReserve, deliveryBatches } : direct;
  state.submissions = [
    {featureId:'planner',result:{status:'completed',outputs:{plan:{value:{proposedFeatures:[approvedFeature]}}}}},
    {featureId:'reviewer',result:{status:'completed',outputs:{'plan-review':{value:{approved:true,findings:[]}}}}},
  ];
  const approval = planApprovalSnapshot(state);
  state.decisions.push({ id:'implementation-plan-approved', actor:'user', decision:'approved', projectId:'project',
    runId:state.runId, planDigest:approval.planDigest, artifactDigest:approval.artifactDigest });
  await harness.authorityStore.create(state, {commandId:'fixture-approved'});
  const plan = await harness.createLifecyclePlan({ projectId:'project', action:'implement', target:'V1.0.0' });
  return {harness,plan,workspaceRoot};
};

test('the full preparation path compiles the first actual prompt without user admission, Authority creation or execution', async t => {
  const {harness,plan} = await fixture(t);
  const before = await readFile(harness.authorityStore.runFile('project','approved'));
  harness.authorityStore.create = async()=>{throw Error('Unexpected Authority create');};
  harness.authorityStore.transact = async()=>{throw Error('Unexpected Authority transaction');};
  const report = await harness.inspectImplementationPreparation(plan);
  assert.equal(report.preparationReady,true);
  assert.equal(report.runCreated,false);
  assert.equal(report.authorityModified,false);
  assert.equal(report.agentInvoked,false);
  assert.equal(report.gateInvoked,false);
  assert.equal(report.requiresFreshUserCommand,true);
  assert.equal(report.firstBatch.length,1);
  assert.match(report.firstBatch[0].featureId,/receiver$/);
  assert.ok(report.firstBatch[0].promptBytes>0);
  assert.equal(report.firstBatch[0].phase,'development');
  assert.deepEqual(await readFile(harness.authorityStore.runFile('project','approved')),before);
  assert.equal(await harness.authorityStore.read('project',plan.run.runId,{required:false}),null);
  await assert.rejects(harness.startLifecyclePlan(plan,{commandId:'not-a-user-event'}), {code:'CURRENT_USER_COMMAND_REQUIRED'});
});

test('preparation can seal the report for an implementation Feature without delivery batches', async t => {
  const {harness,plan} = await fixture(t,{batched:false});
  const report = await harness.inspectImplementationPreparation(plan);
  assert.equal(report.preparationReady,true);
  assert.equal(report.firstBatch[0].phase,null);
  assert.match(report.preparationDigest,/^[a-f0-9]{64}$/);
});

test('preparation rejects source drift instead of returning a stale success report', async t => {
  const {harness,plan,workspaceRoot} = await fixture(t);
  await writeFile(resolve(workspaceRoot,'src/receiver.mjs'),'export const receive=x=>x+1;');
  await assert.rejects(harness.inspectImplementationPreparation(plan),error =>
    ['IMPLEMENTATION_PLAN_SOURCE_MISMATCH','WORKSPACE_SOURCE_DRIFT'].includes(error.code));
  assert.equal(await harness.authorityStore.read('project',plan.run.runId,{required:false}),null);
});

test('counter conservation uses verified streaming history and still rejects omitted descendant keys', async()=>{
  const key='root:implementation',item={key,logicalRoot:'root',budgetKind:'implementation',failures:1,limit:3};
  const prior={runId:'prior',authorityDigest:'a',features:[{id:'owner',logicalRoot:'root'}],leases:[],dispatches:[],
    attempts:{[key]:item},submissions:[],metadata:{}};
  const descendant={runId:'child',attempts:{[key]:{...item,failures:2}},metadata:{attemptCarryover:{sources:[{runId:'prior'}]}}};
  let scanned=0;
  const store={read:async()=>prior,list:async()=>{throw Error('Unbounded list used');},async *scan(){scanned++;yield prior;yield descendant;}};
  const input={projectId:'project',runId:'replacement',attemptCarryover:{sources:[{runId:'prior',authorityDigest:'a'}],logicalRoots:['root']}};
  await assert.rejects(resolveAttemptCarryover(input,prior.features,store),{code:'ATTEMPT_CARRYOVER_STALE'});
  descendant.attempts[key].failures=1;
  const result=await resolveAttemptCarryover(input,prior.features,store);
  assert.equal(result.attempts[key].failures,1);
  assert.equal(scanned,2);
  assert.equal(digestJson(result.receipt.sources),digestJson(input.attemptCarryover.sources));
});
