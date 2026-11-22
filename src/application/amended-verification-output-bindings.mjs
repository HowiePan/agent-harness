import { assert } from '../common/errors.mjs';
import { digestJson } from '../common/canonical.mjs';
import { readVerifiedPlanContext } from './authority-history-reader.mjs';
import { planApprovalSatisfied, planApprovalSnapshot, reviewedPlanProposal } from '../flows/delivery-lifecycle/plan-approval.mjs';
import { registeredVerificationOutputs } from './registered-verification-outputs.mjs';

const invalid='DELIVERY_OUTPUT_BINDING_REBASE_INVALID';
const checkEntries=plan=>(plan.proposedFeatures??[]).flatMap(p=>(p.deliveryBatches??[]).flatMap(b=>
  (b.checks??[]).map(check=>({projectId:p.projectId,proposalId:p.id,batchId:b.id,checkId:check.id,check}))));
const key=x=>JSON.stringify([x.proposalId,x.batchId,x.checkId]);

/** Pure transport mapping; current checks and original registered paths stay exact. */
export const deriveAmendedOutputBindings = ({ policy, parentPlan, currentPlan, identity }) => {
  const previous=checkEntries(parentPlan).filter(x=>x.projectId===identity.projectId),
    current=checkEntries(currentPlan).filter(x=>x.projectId===identity.projectId),rules=policy.checks;
  const mappings=[];
  for(const rule of rules){
    if(current.some(x=>digestJson(x.check)===rule.approvedCheckDigest))continue;
    const old=previous.filter(x=>digestJson(x.check)===rule.approvedCheckDigest);
    if(!old.length)continue;
    assert(old.length===1,invalid,'An amended output binding must have one original check identity.');
    const next=current.filter(x=>key(x)===key(old[0]));
    if(!next.length)continue;
    assert(next.length===1&&currentPlan.amendment?.affectedFeatureIds?.includes(next[0].proposalId),
      invalid,'Only an explicitly amended check can receive its original registered transport.');
    const afterCheckDigest=digestJson(next[0].check);
    if(rules.some(r=>r.approvedCheckDigest===afterCheckDigest))continue;
    mappings.push({proposalId:next[0].proposalId,batchId:next[0].batchId,checkId:next[0].checkId,
      beforeCheckDigest:rule.approvedCheckDigest,afterCheckDigest});
  }
  const body={version:'approved-output-binding-rebase/1',...identity,registeredBindingsDigest:digestJson(policy),
    typedPlanDigest:digestJson(currentPlan),mappings};
  return {...body,rebaseDigest:digestJson(body)};
};

/** Authority-bound approved amendment only; never infer a match from an error or path. */
export const prepareAmendedOutputBindings = async ({ approvedPlan, features, project, authorityStore }) => {
  const policy=project.policy?.verificationOutputBindings;
  if(!policy||!approvedPlan?.typedPlan?.amendment)return null;
  const current=await readVerifiedPlanContext(authorityStore,project.id,approvedPlan.runId);
  assert(current.status==='closed'&&planApprovalSatisfied(current)
    &&planApprovalSnapshot(current).planDigest===approvedPlan.planDigest
    &&planApprovalSnapshot(current).artifactDigest===approvedPlan.artifactDigest
    &&digestJson(reviewedPlanProposal(current))===digestJson(approvedPlan.typedPlan),
    invalid,'Output transport rebasing requires the exact current human-approved plan.');
  const parent=await readVerifiedPlanContext(authorityStore,project.id,current.metadata.planRevision.parentRunId);
  assert(parent.status==='closed'&&planApprovalSatisfied(parent)
    &&planApprovalSnapshot(parent).planDigest===current.metadata.planRevision.parentPlanDigest,
    invalid,'Output transport rebasing requires its exact approved parent Authority.');
  const rebase=deriveAmendedOutputBindings({policy,parentPlan:reviewedPlanProposal(parent),currentPlan:approvedPlan.typedPlan,
    identity:{projectId:project.id,planRunId:approvedPlan.runId,planDigest:approvedPlan.planDigest,
      artifactDigest:approvedPlan.artifactDigest,parentRunId:parent.runId,parentAuthorityDigest:parent.authorityDigest,
      parentPlanDigest:current.metadata.planRevision.parentPlanDigest}});
  if(!rebase.mappings.length)return null;
  registeredVerificationOutputs({features,metadata:{approvedPlan:{...approvedPlan,verificationOutputBindingRebase:rebase},
    projectFilePolicy:project.policy.projectFilePolicy}},project);
  return rebase;
};
