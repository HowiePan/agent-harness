import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareAmendmentAttemptSources } from '../src/application/amendment-attempt-sources.mjs';
import { resolveAttemptCarryover } from '../src/kernel/attempt-carryover.mjs';

const fixture=()=>{
 const binding={runId:'approved',planDigest:'a'.repeat(64),artifactDigest:'b'.repeat(64)};
 const feature={id:'owner',logicalRoot:'owner'};
 const key='owner:failure',taskKey='owner:task:current:failure';
 const original={projectId:'p',runId:'original',authorityDigest:'c'.repeat(64),status:'superseded',
  features:[feature],leases:[],dispatches:[],submissions:[],metadata:{},
  attempts:{[key]:{key,logicalRoot:'owner',budgetKind:'failure',failures:1,limit:3,exhausted:false,records:[{submissionId:'old'}]}}};
 const later={...structuredClone(original),runId:'later',authorityDigest:'d'.repeat(64),metadata:{approvedPlan:binding,
  attemptCarryover:{sources:[{runId:original.runId,authorityDigest:original.authorityDigest}]}},
  attempts:{...structuredClone(original.attempts),[taskKey]:{key:taskKey,logicalRoot:'owner',budgetKind:'failure',failures:1,
   cycleGeneration:0,cycleFailures:1,limit:null,exhausted:false,accounting:'task-repetition/1',records:[{submissionId:'old'}],migratedSubmissionIds:['old']}}};
 const unrelated={...structuredClone(later),runId:'unrelated',metadata:{approvedPlan:binding}};
 const states=[original,later,unrelated];
 const store={list:async()=>states,read:async(p,id)=>states.find(s=>s.runId===id)};
 const spec={logicalRoots:['owner'],sources:[{runId:original.runId,authorityDigest:original.authorityDigest}]};
 return {binding,feature,original,later,unrelated,states,store,spec};
};

test('amended accounting retains a retired descendant view, original records and null quota without relaxing stale checks',async()=>{
 const f=fixture(),input={projectId:'p',runId:'next',attemptCarryover:f.spec};
 await assert.rejects(resolveAttemptCarryover(input,[f.feature],f.store),{code:'ATTEMPT_CARRYOVER_STALE'});
 const spec=await prepareAmendmentAttemptSources({projectId:'p',runId:'next',approvedPlan:f.binding,features:[f.feature],spec:f.spec,authorityStore:f.store});
 assert.deepEqual(spec.sources.map(x=>x.runId),['original','later']);
 const result=await resolveAttemptCarryover({...input,attemptCarryover:spec},[f.feature],f.store);
 assert.deepEqual(result.attempts,f.later.attempts);assert.equal(result.exhausted.length,0);
 f.later.attempts['owner:task:current:failure'].failures=2;
 await assert.rejects(resolveAttemptCarryover(input,[f.feature],f.store),{code:'ATTEMPT_CARRYOVER_STALE'});
});

test('unrelated approval, changed pins and live effects cannot supply an amendment accounting source',async()=>{
 const f=fixture();
 const prepare=()=>prepareAmendmentAttemptSources({projectId:'p',runId:'next',approvedPlan:f.binding,features:[f.feature],spec:f.spec,authorityStore:f.store});
 f.later.metadata.approvedPlan={...f.binding,planDigest:'e'.repeat(64)};
 assert.deepEqual((await prepare()).sources,f.spec.sources);
 f.later.metadata.approvedPlan=f.binding;f.later.leases=[{status:'active'}];
 await assert.rejects(prepare(),{code:'ATTEMPT_CARRYOVER_SOURCE_CHANGED'});
 f.later.leases=[];f.spec.sources[0].authorityDigest='wrong';
 await assert.rejects(prepare(),{code:'ATTEMPT_CARRYOVER_SOURCE_CHANGED'});
});
