import test from 'node:test';
import assert from 'node:assert/strict';
import { proposal, compile } from './delivery-batch-support.mjs';
import { validateDeliveryBatches } from '../src/flows/delivery-lifecycle/delivery-batches.mjs';
import { createDeliveryMilestoneGraph, STAGED_DELIVERY, deliveryPhaseProgress } from '../src/flows/delivery-lifecycle/staged-delivery.mjs';
import { validateAmendmentGraph } from '../src/flows/delivery-lifecycle/plan-amendment.mjs';
import { dependencySatisfied } from '../src/kernel/work-graph.mjs';
import { createDeliveryLifecycleProfile } from '../src/flows/delivery-lifecycle/policy/delivery-lifecycle.mjs';
import { verifyDeliveryBatchResult } from '../src/application/delivery-verification.mjs';
import { digestJson } from '../src/common/canonical.mjs';
import { validateBusinessResult } from '../src/platform/execution/result-contract.mjs';

const staged = id => {
  const p = proposal(); p.id = id; p.executionStrategy = { version: STAGED_DELIVERY };
  for (const b of p.deliveryBatches) {
    b.allowedPaths = [`src/${id}`]; b.writePaths = b.phase === 'development' ? [`src/${id}`] : [];
    for (const c of b.checks) { c.inputs = [`src/${id}`]; c.purpose = b.phase === 'development' ? 'compile' : 'final'; }
  }
  return p;
};

test('development milestone unblocks downstream work while upstream full acceptance stays pending', () => {
  const a=staged('A'),b=staged('B'); b.dependsOn=['A'];
  b.deliveryBatches[0].dependencyMilestones=[{proposalId:'A',batchId:'receiver'}];
  b.deliveryBatches[0].checks[0].requiresMilestones=[{proposalId:'A',batchId:'receiver'}];
  // A final acceptance can follow B development without a false proposal-level cycle.
  a.deliveryBatches[1].dependencyMilestones=[{proposalId:'B',batchId:'receiver'}];
  a.deliveryBatches[1].checks[0].inputs.push('src/B');
  validateAmendmentGraph({proposedFeatures:[a,b]});
  const features=compile([a,b]);
  const devA=features.find(f=>f.id.endsWith('A/delivery/receiver'));
  const devB=features.find(f=>f.id.endsWith('B/delivery/receiver'));
  const finalA=features.find(f=>f.id.endsWith('/A'));
  assert.deepEqual(devB.dependsOn,[devA.id]);
  assert(finalA.dependsOn.includes(devB.id));
  devA.state='completed';finalA.state='blocked';
  assert.equal(dependencySatisfied(devB,features),true);
  const finalB=features.find(f=>f.id.endsWith('/B'));
  assert(finalB.dependsOn.includes(finalA.id));
  assert.equal(dependencySatisfied(finalB,features),false);
  assert.equal(deliveryPhaseProgress(features)[0].status,'development-complete-awaiting-verification');
  const projected=createDeliveryLifecycleProfile().project({features,findings:[]});
  assert.equal(projected.deliveries[0].status,'development-complete-awaiting-verification');
  finalA.state='completed';
  assert.equal(deliveryPhaseProgress(features)[0].status,'accepted');
});

test('unapproved, missing, foreign and cyclic milestone dependencies fail before execution', () => {
  const a=staged('A'),b=staged('B');
  const refs=[{proposalId:'A',batchId:'receiver'}];
  const legacy=proposal();legacy.deliveryBatches[0].dependencyMilestones=refs;
  assert.throws(()=>validateDeliveryBatches(legacy),{code:'DELIVERY_MILESTONE_OPT_IN_REQUIRED'});
  b.deliveryBatches[0].dependencyMilestones=[{proposalId:'A',batchId:'missing'}];
  assert.throws(()=>createDeliveryMilestoneGraph([a,b]),{code:'DELIVERY_MILESTONE_NOT_FOUND'});
  b.deliveryBatches[0].dependencyMilestones=refs;a.projectId='another';
  assert.throws(()=>createDeliveryMilestoneGraph([a,b]),{code:'DELIVERY_MILESTONE_NOT_FOUND'});
  a.projectId='project';a.deliveryBatches[0].dependencyMilestones=[{proposalId:'B',batchId:'receiver'}];
  assert.throws(()=>createDeliveryMilestoneGraph([a,b]),{code:'DELIVERY_MILESTONE_GRAPH_INVALID'});
});

test('amended split ancestry accepts exact staged convergence order and preserves its logical root', () => {
  const owner=staged('owner'),child=staged('producer');child.splitFrom=owner.id;
  owner.deliveryBatches[0].dependencyMilestones=[{proposalId:child.id,batchId:'receiver'}];
  child.deliveryBatches[1].dependencyMilestones=[{proposalId:owner.id,batchId:'receiver'}];
  owner.deliveryBatches[1].dependencyMilestones=[{proposalId:child.id,batchId:'close'}];
  const features=compile([owner,child],{amendment:{}});
  assert(features.every(f=>f.logicalRoot.startsWith('implement:V1:owner')));
  const ownerFinal=features.find(f=>f.id==='implement/V1/owner');
  const childFinal=features.find(f=>f.id==='implement/V1/producer');
  assert(ownerFinal.dependsOn.includes(childFinal.id));
  assert(childFinal.dependsOn.includes('implement/V1/owner/delivery/receiver'));
  assert.throws(()=>compile([owner,child]),{code:'IMPLEMENTATION_SPLIT_LINEAGE_INVALID'});
});

test('split ancestry rejects a staged owner waiting only for child development', () => {
  const owner=staged('owner'),child=staged('producer');child.splitFrom=owner.id;
  owner.deliveryBatches[0].dependencyMilestones=[{proposalId:child.id,batchId:'receiver'}];
  assert.throws(()=>compile([owner,child],{amendment:{}}),{code:'IMPLEMENTATION_SPLIT_LINEAGE_INVALID'});
  child.splitFrom='absent';
  assert.throws(()=>compile([owner,child],{amendment:{}}),{code:'IMPLEMENTATION_SPLIT_LINEAGE_INVALID'});
});

test('milestones replace only explicitly named prerequisites and do not erase other convergence dependencies', () => {
  const a=staged('A'),b=staged('B'),c=staged('C');b.dependsOn=['A','C'];
  b.deliveryBatches[0].dependencyMilestones=[{proposalId:'A',batchId:'receiver'}];
  const features=compile([a,b,c]),devB=features.find(f=>f.id.endsWith('B/delivery/receiver'));
  assert(devB.dependsOn.includes('implement/V1/A/delivery/receiver'));
  assert(devB.dependsOn.includes('implement/V1/C'));
  assert(!devB.dependsOn.includes('implement/V1/A'));
});

test('broad tests cannot be planned as development checks; stable proof follows actual writers', () => {
  const a=staged('A');a.deliveryBatches[0].checks[0].purpose='compatibility';
  assert.throws(()=>validateDeliveryBatches(a),{code:'DELIVERY_DEVELOPMENT_CHECK_TOO_BROAD'});
  const b=staged('B');a.deliveryBatches[0].checks[0].purpose='compile';
  a.deliveryBatches[1].checks[0].inputs=['src/B'];
  assert.throws(()=>createDeliveryMilestoneGraph([a,b]),{code:'DELIVERY_STABLE_PROOF_ORDER'});
});

test('check prerequisites do not silently add scheduling edges or substitute development for full acceptance', () => {
  const a=staged('A'),b=staged('B');
  b.deliveryBatches[0].checks[0].requiresMilestones=[{proposalId:'A',batchId:'receiver'}];
  assert.throws(()=>validateAmendmentGraph({proposedFeatures:[a,b]}),{code:'PLAN_CHECK_MILESTONE_ORDER'});
  b.deliveryBatches[0].dependencyMilestones=[{proposalId:'A',batchId:'receiver'}];
  assert.doesNotThrow(()=>validateAmendmentGraph({proposedFeatures:[a,b]}));
  b.deliveryBatches[0].checks[0].requiresProposals=['A'];
  assert.throws(()=>validateAmendmentGraph({proposedFeatures:[a,b]}),{code:'PLAN_CHECK_PREREQUISITE_ORDER'});
});

test('source retirement checks follow exact executable milestones, never merely proposal ancestry', () => {
  const a=staged('A'),b=staged('B');b.dependsOn=['A'];
  const exit=b.deliveryBatches[0];exit.phase='source-exit';
  exit.dependencyMilestones=[{proposalId:'A',batchId:'receiver'}];
  exit.writePaths=['src/B'];exit.sourceExits=[{path:'src/B',inventoryRef:'inventory#/B',
    beforeChecks:[{proposalId:'A',batchId:'close',checkId:'final'}],
    afterChecks:[{proposalId:'B',batchId:'close',checkId:'final'}]}];
  assert.throws(()=>validateAmendmentGraph({proposedFeatures:[a,b]}),{code:'PLAN_SOURCE_EXIT_ORDER'});
  exit.sourceExits[0].beforeChecks[0]={proposalId:'A',batchId:'receiver',checkId:'receiver'};
  assert.doesNotThrow(()=>validateAmendmentGraph({proposedFeatures:[a,b]}));
});

test('legacy plans retain convergence dependencies and reject late writers as before', () => {
  const a=proposal(),b=proposal();b.id='B';b.dependsOn=[a.id];
  const features=compile([a,b]);const child=features.find(f=>f.id.endsWith('B/delivery/receiver'));
  assert(child.dependsOn.includes(`implement/V1/${a.id}`));
  a.deliveryBatches[1].writePaths=['src'];
  assert.throws(()=>validateDeliveryBatches(a),{code:'DELIVERY_BATCH_PROOF_ORDER'});
});

test('Host verifies development using only approved focused checks, and fresh convergence retains all original checks', async () => {
  const [development,final]=compile(staged('A'));
  const readiness=feature=>({status:'verification-ready',summary:'Current phase implemented.',changedFiles:[],
    verificationRequest:{version:'delivery-verification-ready/1',batchDigest:feature.metadata.deliveryPlanBinding.batchDigest,
      checkIds:feature.metadata.deliveryBatch.checks.map(c=>c.id)},
    checkpoints:feature.metadata.deliveryBatch.obligationIds.map(id=>({id,status:'implemented',summary:'Implemented.',evidence:['src/A']}))});
  const calls=[];
  const verify=feature=>verifyDeliveryBatchResult({state:{features:[development,final]},feature,
    result:readiness(feature),project:{workspace:{excluded:[]}},
    dispatch:{execution:{implementationContinuation:{originalObligationIds:[...development.metadata.deliveryBatch.obligationIds,...final.metadata.deliveryBatch.obligationIds]}}},
    executeCheck:async({check,forceFresh})=>{
      calls.push({purpose:check.purpose,forceFresh});
      return {check,approvedCheck:check,status:'passed',sourceDrift:false,evidenceRef:`evidence:${digestJson(check)}`};
    }});
  const devResult=await verify(development);validateBusinessResult(devResult.result,{conversationVisible:true,feature:development});
  assert.deepEqual(calls,[{purpose:'compile',forceFresh:false}]);
  development.state='completed';calls.length=0;
  const finalResult=await verify(final);validateBusinessResult(finalResult.result,{conversationVisible:true,feature:final});
  assert.deepEqual(calls,[{purpose:'compile',forceFresh:false},{purpose:'final',forceFresh:true}]);
});
