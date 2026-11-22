import test from 'node:test';
import assert from 'node:assert/strict';
import {assessContractReview} from '../src/application/diagnostic-contract-review.mjs';
const fixture=()=>({parent:{id:'owner',acceptance:['New diagnostics','Old replay compatibility']},sourceSubmissionId:'failed',required:true,blocked:true,
  submissions:[{submissionId:'failed',featureId:'owner'}],value:{conclusion:'external-prerequisite',evidence:[{path:'src/api.mjs'}],
    resolutionActions:[{id:'history'}],contractReview:{version:'contract-applicability/1',criteria:['New diagnostics','Old replay compatibility'].map((criterion,index)=>({index,criterion,
      interpretation:index?'Replay original old behavior, without demanding newly added diagnostics from the old binary.':'Assert new error classes on the current implementation.',applicability:'applicable',evidencePaths:['src/api.mjs']})),
      alternatives:[{actionId:'history',state:'attempted',reason:'Original receiver failed on the exact missing historical pack.',attemptSubmissionIds:['failed']}],
      escalation:{requiredDecision:'Identify authentic history.',missingInputs:['Original pack and expected observations.'],nextAction:'Authenticate and bind existing inputs.'}}}});
test('a genuine exhausted input path has an exact version-aware stop certificate, without acceptance credit',()=>{
 const result=assessContractReview(fixture());assert.equal(result.contractReviewVerified,true);assert.equal(result.acceptanceCredit,undefined);
});
test('missing analysis, changed criteria, unbound evidence and fake attempts cannot authorize stopping',()=>{
 for(const mutate of [f=>delete f.value.contractReview,f=>f.value.contractReview.criteria.pop(),f=>f.value.contractReview.criteria[0].criterion='weaker',
   f=>f.value.contractReview.criteria[0].evidencePaths=['not-in-source'],f=>f.value.contractReview.alternatives[0].attemptSubmissionIds=['other'],
   f=>f.value.contractReview.alternatives[0].attemptSubmissionIds=[],f=>f.value.contractReview.alternatives=[],f=>f.value.contractReview.escalation=null]){
   const f=fixture();mutate(f);assert.equal(assessContractReview(f).issue.code,'CONTRACT_APPLICABILITY_REVIEW_REQUIRED');
 }
});
test('feasible remaining action and unexplored interpretation require internal work first',()=>{
 for(const mutate of [f=>f.value.contractReview.alternatives[0].state='remaining',
   f=>f.value.contractReview.criteria[1].applicability='interpretation-required']){
   const f=fixture();mutate(f);assert.equal(assessContractReview(f).contractReviewVerified,false);
 }
});
test('material contract differences remain protected and cannot be relabelled as ordinary continuation',()=>{
 const f=fixture();f.value.contractReview.criteria[1].applicability='contract-change';f.value.conclusion='in-scope';
 assert(assessContractReview(f).issue);f.value.conclusion='contract-change';assert.equal(assessContractReview(f).contractReviewVerified,true);
});
test('legacy policy is unchanged',()=>{
 const f=fixture();delete f.value.contractReview;f.required=false;assert.deepEqual(assessContractReview(f),{});
});

test('an unbound criterion identifies its exact missing path without treating observations as evidence',()=>{
 const f=fixture();f.value.contractReview.criteria[1].evidencePaths=['docs/current-blocker.md'];
 f.value.observations=[{path:'docs/current-blocker.md'}];
 const result=assessContractReview(f);
 assert.equal(result.contractReviewVerified,false);
 assert.equal(result.issue.code,'CONTRACT_APPLICABILITY_REVIEW_REQUIRED');
 assert.match(result.issue.instruction,/Criterion 1/);
 assert.match(result.issue.instruction,/docs\/current-blocker\.md/);
 assert.match(result.issue.instruction,/diagnosis\.value\.evidence/);
 f.value.evidence.push({path:'docs/current-blocker.md'});
 assert.equal(assessContractReview(f).contractReviewVerified,true);
});
test('a review may retain additional strategies without granting executable actions or acceptance credit',()=>{
 const f=fixture();f.blocked=false;f.value.conclusion='in-scope';f.value.contractReview.escalation=null;
 f.value.contractReview.alternatives.push(
   {actionId:'prior-structural-repair',state:'attempted',reason:'Original task tried this strategy.',attemptSubmissionIds:['failed']},
   {actionId:'whole-transaction-repair',state:'remaining',reason:'New local strategy preserves every check.',attemptSubmissionIds:[]},
   {actionId:'raise-limit',state:'protected',reason:'Changes the original contract.',attemptSubmissionIds:[]});
 const result=assessContractReview(f);
 assert.equal(result.contractReviewVerified,true);assert.equal(result.acceptanceCredit,undefined);
 assert.deepEqual(f.value.resolutionActions,[{id:'history'}]);
 assert.equal(result.contractReview.alternatives.length,4);
});
test('additional strategies still require authentic attempts, unique IDs and exhausted local options before stopping',()=>{
 for(const mutate of [
   a=>a.attemptSubmissionIds=['unrelated'],a=>a.attemptSubmissionIds=[],a=>a.actionId='history',a=>a.state='remaining'
 ]){
   const f=fixture(),a={actionId:'prior-strategy',state:'attempted',reason:'Evaluate prior work.',attemptSubmissionIds:['failed']};
   mutate(a);f.value.contractReview.alternatives.push(a);
   assert.equal(assessContractReview(f).contractReviewVerified,false);
 }
});
