import test from 'node:test';
import assert from 'node:assert/strict';
import {readExecutionLineageHistory,readActiveLeaseHistory,readImplementationApprovalCandidates,readImplementationApprovalHistory} from '../src/application/execution-history-inputs.mjs';
import {resolveRunLineage} from '../src/application/lineage.mjs';
import {leaseHealth} from '../src/kernel/kernel.mjs';

const plan={project:{id:'project'},logicalTaskKey:'a'.repeat(64),planDigest:'b'.repeat(64),
  intent:{action:'implement',target:'V1',workflowId:'delivery',preset:'default'},
  run:{runId:'planned',profileId:'delivery',sourceDigest:'c'.repeat(64),agentExecutionMode:'conversation-visible'}};
const now='2026-11-06T00:00:00.000Z';
const state=(extra={})=>({projectId:'project',runId:'planned',revision:1,status:'ready',authorityDigest:'d'.repeat(64),
  sourceDigest:plan.run.sourceDigest,updatedAt:now,profile:{id:'delivery'},features:[],submissions:[],leases:[],dispatches:[],
  metadata:{logicalTaskKey:plan.logicalTaskKey,lifecyclePlanDigest:plan.planDigest,commandIntent:plan.intent},...extra});

test('compact execution history yields identical lineage, lease health and identity barriers',async()=>{
  for(const status of ['ready','running','failed','closed','superseded'])for(const age of [0,30,300]) {
    const rows=[state({status,leases:age?[{leaseId:'lease',dispatchId:'dispatch',status:'active',lastHeartbeatAt:new Date(Date.parse(now)-age*1000).toISOString()}]:[],
      dispatches:age?[{dispatchId:'dispatch',status:'assigned',execution:{runtime:{mode:'conversation-visible'}}}]:[]})];
    const projected=await readExecutionLineageHistory({list:async()=>structuredClone(rows)},plan);
    assert.deepEqual(resolveRunLineage({plan,states:projected,now:()=>now}),resolveRunLineage({plan,states:rows,now:()=>now}));
    assert.deepEqual(leaseHealth(projected[0],Date.parse(now)),leaseHealth(rows[0],Date.parse(now)));
  }
});

test('sealed replacement carry-over is loaded exactly and drift is rejected',async()=>{
  const prior=state({runId:'old',status:'superseded',metadata:{commandIntent:plan.intent,completionCarryover:{plan:{replacementRunId:plan.run.runId,
    replacementPlanDigest:plan.planDigest},replacementPlan:{planDigest:plan.planDigest}}}});
  const store={list:async()=>structuredClone([prior]),read:async()=>structuredClone(prior)};
  assert.deepEqual((await readExecutionLineageHistory(store,plan))[0],prior);
  store.read=async()=>({...prior,authorityDigest:'changed'});
  await assert.rejects(readExecutionLineageHistory(store,plan),{code:'AUTHORITY_HISTORY_CHANGED'});
});

test('active lease scan preserves all live ownership and excludes terminal payloads',async()=>{
  const rows=[state(),state({runId:'live',leases:[{status:'active',leaseId:'l'}]})];
  assert.deepEqual(await readActiveLeaseHistory({listAll:async()=>rows}),[rows[1]]);
});

test('execution indexes never retain embedded command revision plans',async()=>{
  const original=state();original.metadata.commandIntent={...plan.intent,planRevision:{parentPlan:{large:'payload'}}};
  const [projected]=await readExecutionLineageHistory({list:async()=>[original]},plan);
  assert.equal(projected.metadata.commandIntent.planRevision,undefined);
  assert.deepEqual(resolveRunLineage({plan,states:[projected],now:()=>now}),resolveRunLineage({plan,states:[original],now:()=>now}));
});

test('amendment lineage verifies archived records without retaining their plan bodies', async () => {
  const parent = state({ runId: 'parent', status: 'closed' });
  const intent = { ...plan.intent, action: 'amend',
    planRevision: { parentRunId: parent.runId, parentAuthorityDigest: parent.authorityDigest } };
  const amend = { ...plan, intent };
  const archive = state({ runId: 'unrelated', metadata: { ...parent.metadata, logicalTaskKey: 'other',
    planRevision: { parentRunId: 'older-base', parentPlan: { payload: 'large source inventory' } } } });
  const rows = [parent, archive];
  const loaded = [];
  const store = { list: async () => structuredClone(rows), read: async (_project, runId) => {
    loaded.push(runId);
    return structuredClone(rows.find(row => row.runId === runId));
  } };
  const projected = await readExecutionLineageHistory(store, amend);
  assert.deepEqual(loaded, []);
  assert.equal(projected.find(row => row.runId === archive.runId).metadata.planRevision.parentPlan, undefined);
  assert.deepEqual(resolveRunLineage({ plan: amend, states: projected, now }),
    resolveRunLineage({ plan: amend, states: rows, now }));

  intent.planRevision.replacesAmendment = { runId: archive.runId };
  const withRetry = await readExecutionLineageHistory(store, amend);
  assert.deepEqual(loaded, [archive.runId]);
  assert.deepEqual(withRetry.find(row => row.runId === archive.runId), archive);
});

test('quality mode switching loads only relevant unfinished runs for the decision checks', async () => {
  const intent = { ...plan.intent, action: 'quality', preset: 'closeout' };
  const run = (runId, { status = 'ready', workflowId = intent.workflowId } = {}) => state({
    runId, status, metadata: { commandIntent: { ...intent, workflowId, preset: 'repair-known' } },
    findings: [{ id: 'prior', status: 'resolved' }],
  });
  const rows = [run('previous-mode'), run('closed', { status: 'closed' }), run('other', { workflowId: 'other' })];
  const loaded = [];
  const store = { list: async () => structuredClone(rows), read: async (_project, runId) => {
    loaded.push(runId);
    return structuredClone(rows.find(row => row.runId === runId));
  } };
  const projected = await readExecutionLineageHistory(store, { ...plan, intent });
  assert.deepEqual(loaded, ['previous-mode']);
  assert.deepEqual(projected.find(row => row.runId === 'previous-mode'), rows[0]);
  assert.equal(projected.find(row => row.runId === 'closed').findings, undefined);
});

test('implementation approval selects compact candidates and keeps only its exact evidence lineage',async()=>{
  const workflow={id:plan.intent.workflowId};
  const intent=plan.intent;
  const review=[{metadata:{stage:'plan-review'}}];
  const approval=(runId,extra={})=>state({runId,status:'closed',features:review,
    metadata:{workflow,logicalTaskKey:'approval-lineage',commandIntent:{target:intent.target},payload:'large'},...extra});
  const approved=approval('approved');
  const pending=approval('pending',{status:'closure-blocked',updatedAt:'2026-11-07T00:00:00.000Z'});
  const binding={runId:approved.runId,planDigest:plan.planDigest,artifactDigest:'f'.repeat(64)};
  const parent=state({runId:'parent',status:'superseded',metadata:{approvedPlan:binding},submissions:[{submissionId:'kept'}]});
  const wrongArtifact=state({runId:'other',metadata:{approvedPlan:{...binding,artifactDigest:'e'.repeat(64)}}});
  const wrongWorkflow=approval('wrong-workflow',{metadata:{workflow:{id:'another'},commandIntent:{target:intent.target}}});
  const rows=[approved,parent,wrongArtifact,pending,wrongWorkflow];
  const store={list:async()=>structuredClone(rows)};
  const candidates=await readImplementationApprovalCandidates(store,plan.project.id,intent);
  assert.deepEqual(candidates.map(row=>row.runId),['pending','approved']);
  assert.equal(candidates[1].authorityDigest,approved.authorityDigest);
  assert.equal(candidates[1].metadata,undefined);
  assert.deepEqual(await readImplementationApprovalHistory(store,approved,binding),[parent]);
});
