import test from 'node:test';
import assert from 'node:assert/strict';
import { digestJson } from '../src/common/canonical.mjs';
import { deriveAmendedOutputBindings,prepareAmendedOutputBindings } from '../src/application/amended-verification-output-bindings.mjs';
import { registeredVerificationOutputs } from '../src/application/registered-verification-outputs.mjs';
import { compile,proposal } from './delivery-batch-support.mjs';

const fixture=()=>{
 const producer=proposal(),consumer=proposal();consumer.id='F02';consumer.dependsOn=[producer.id];
 const root='target/fixed',leaf=root+'/proof.json';
 const refs=[{proposalId:producer.id,batchId:'receiver',checkId:'receiver',paths:[leaf]}];
 const checks=[];
 for(const p of [producer,consumer]){
  p.executionStrategy={version:'staged-delivery/1'};
  for(const b of p.deliveryBatches){b.writePaths=[];for(const c of b.checks){
   const produces=p===producer&&b.phase==='development';
   Object.assign(c,{cacheable:false,purpose:b.phase==='development'?'compile':'behavior',
    inputs:produces?['verify.mjs']:['verify.mjs',root],outputs:produces?[leaf]:[],
    command:['node','verify.mjs','--proof='+leaf]});
   checks.push({approvedCheckDigest:digestJson(c),...(produces?{outputGeneration:{root,directory:'target/generations',files:[leaf]}}:{generatedInputs:refs})});
  }}
 }
 const parentPlan={proposedFeatures:[producer,consumer]},currentPlan=structuredClone(parentPlan);
 currentPlan.amendment={affectedFeatureIds:['F02']};
 currentPlan.proposedFeatures[1].deliveryBatches[0].checks[0].command.push('--cache=target/cache');
 const policy={version:'verification-output-bindings/1',checks:[...new Map(checks.map(c=>[c.approvedCheckDigest,c])).values()]};
 const identity={projectId:'project',planRunId:'approved',planDigest:'a'.repeat(64),artifactDigest:'b'.repeat(64),
  parentRunId:'parent',parentAuthorityDigest:'c'.repeat(64),parentPlanDigest:'d'.repeat(64)};
 const rebase=deriveAmendedOutputBindings({policy,parentPlan,currentPlan,identity});
 const features=compile(currentPlan.proposedFeatures,{amendment:currentPlan.amendment});
 const state={features,metadata:{projectFilePolicy:{artifactRoots:['target']},approvedPlan:{runId:identity.planRunId,
  planDigest:identity.planDigest,artifactDigest:identity.artifactDigest,typedPlan:currentPlan,verificationOutputBindingRebase:rebase}}};
 const project={id:'project',policy:{verificationOutputBindings:policy}};
 return {parentPlan,currentPlan,policy,identity,rebase,state,project};
};

test('approved amendment rebinds only exact same-identity checks and preserves transport and logical commands',()=>{
 const f=fixture(),before=digestJson({state:f.state,project:f.project});
 assert.equal(f.rebase.mappings.length,1);
 const original=f.state.features.find(x=>x.id==='implement/V1/F02/delivery/receiver').metadata.deliveryBatch.checks[0];
 const effective=registeredVerificationOutputs(f.state,f.project)(original);
 assert.deepEqual(effective.generatedInputs,f.policy.checks[1].generatedInputs);
 assert.deepEqual(effective.command,original.command);
 assert.equal(digestJson({state:f.state,project:f.project}),before);
 const unbound=structuredClone(f.state);delete unbound.metadata.approvedPlan.verificationOutputBindingRebase;
 assert.throws(()=>registeredVerificationOutputs(unbound,f.project),{code:'DELIVERY_OUTPUT_BINDING_INVALID'});
});

test('rebase cannot infer identity, amend unrelated checks, override registration or lose generated input order',()=>{
 const f=fixture(),unapproved=structuredClone(f.currentPlan);unapproved.amendment.affectedFeatureIds=[];
 assert.throws(()=>deriveAmendedOutputBindings({...f,currentPlan:unapproved}),{code:'DELIVERY_OUTPUT_BINDING_REBASE_INVALID'});
 const renamed=structuredClone(f.currentPlan);renamed.proposedFeatures[1].deliveryBatches[0].checks[0].id='other';
 assert.equal(deriveAmendedOutputBindings({...f,currentPlan:renamed}).mappings.length,0);
 const stale=structuredClone(f.state);stale.metadata.approvedPlan.verificationOutputBindingRebase.mappings[0].afterCheckDigest='e'.repeat(64);
 assert.throws(()=>registeredVerificationOutputs(stale,f.project),{code:'DELIVERY_OUTPUT_BINDING_INVALID'});
 const changed=structuredClone(f.project);changed.policy.verificationOutputBindings.checks[0].outputGeneration.directory='target/elsewhere';
 assert.throws(()=>registeredVerificationOutputs(f.state,changed),{code:'DELIVERY_OUTPUT_BINDING_INVALID'});
 const unordered=structuredClone(f.state);unordered.features.find(x=>x.id==='implement/V1/F02/delivery/receiver').dependsOn=[];
 assert.throws(()=>registeredVerificationOutputs(unordered,f.project),{code:'DELIVERY_OUTPUT_BINDING_INVALID'});
});

test('amendment transport preparation requires current human approval, never a caller label',async()=>{
 const f=fixture();
 await assert.rejects(prepareAmendedOutputBindings({approvedPlan:{typedPlan:f.currentPlan,runId:'unapproved'},
  features:f.state.features,project:f.project,authorityStore:{read:async()=>({status:'ready'})}}),
  {code:'DELIVERY_OUTPUT_BINDING_REBASE_INVALID'});
});
