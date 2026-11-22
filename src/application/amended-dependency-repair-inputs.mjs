import { digestJson } from '../common/canonical.mjs';
import { assert } from '../common/errors.mjs';
import { readVerifiedRunRecord } from './authority-history-reader.mjs';

/** Replaced pending repairs remain required context, never executable old work. */
export const collectAmendedDependencyRepairInputs = async ({ state, feature, authorityStore, evidenceStore }) => {
  const values=[];
  for(const pin of state.metadata?.amendmentDependencyRepairHistory??[]){
    const prior=await readVerifiedRunRecord(authorityStore,state.projectId,pin.priorRunId);
    const repair=prior.metadata?.dependencyRepairs?.find(r=>r.id===pin.repairId);
    assert(prior.authorityDigest===pin.priorAuthorityDigest&&repair&&digestJson(repair)===pin.repairDigest,
      'DEPENDENCY_REPAIR_INPUT_MISSING','Amended repair context requires its exact original Authority and repair.');
    if(repair.status!=='pending'||![repair.sourceFeatureId,repair.ownerFeatureId,
      ...(repair.revalidation??[]).map(item=>item.featureId)].includes(feature.id))continue;
    const source=prior.submissions.find(s=>s.submissionId===repair.sourceSubmissionId);
    const review=prior.submissions.find(s=>s.submissionId===repair.reviewSubmissionId);
    for(const submission of [source,review]){
      assert(submission?.submissionDigest===digestJson(Object.fromEntries(Object.entries(submission??{}).filter(([k])=>k!=='submissionDigest'))),
        'DEPENDENCY_REPAIR_INPUT_MISSING','Amended repair context must preserve original blocker and diagnosis bytes.');
      for(const ref of submission.evidenceRefs)await evidenceStore.read(ref);
    }
    await evidenceStore.read(repair.assessmentRef);
    values.push({kind:'amended-dependency-repair-history-input',version:'1.0',projectId:state.projectId,
      originRunId:prior.runId,evidenceRef:repair.assessmentRef,completionCredit:false,status:'unaccepted',
      repair,blocker:source.result,diagnosis:review.result.outputs.diagnosis.value,
      instructions:'This pending repair belongs to superseded contracts explicitly replaced by the approved amendment. Preserve its unresolved prerequisites, prior defect, source changes and repetition history. Implement and verify the current approved task and dependency order afresh; this context grants no old completion credit, old-contract execution authority or permission to waive the outstanding work.'});
  }
  return values;
};
