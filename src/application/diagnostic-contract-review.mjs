// Semantic conclusions belong to an independent reviewer. The Host binds their
// scope and evidence; it never infers an acceptance waiver from a failure label.
const text = {type:'string',minLength:1};
export const contractReviewSchema = {type:'object',additionalProperties:false,
  required:['version','criteria','alternatives','escalation'],properties:{
    version:{const:'contract-applicability/1'},
    criteria:{type:'array',minItems:1,maxItems:128,items:{type:'object',additionalProperties:false,
      required:['index','criterion','interpretation','applicability','evidencePaths'],properties:{
        index:{type:'integer',minimum:0},criterion:text,interpretation:text,
        applicability:{enum:['applicable','interpretation-required','contract-change']},
        evidencePaths:{type:'array',minItems:1,maxItems:32,uniqueItems:true,items:text}}}},
    alternatives:{type:'array',maxItems:32,items:{type:'object',additionalProperties:false,
      required:['actionId','state','reason','attemptSubmissionIds'],properties:{
        actionId:text,state:{enum:['remaining','attempted','unavailable','protected']},reason:text,
        attemptSubmissionIds:{type:'array',maxItems:32,uniqueItems:true,items:text}}}},
    dependencyReviews:{type:'array',maxItems:100,items:{type:'object',additionalProperties:false,
      required:['ownerFeatureId','ownerDigest','ownerSubmissionId','criterion','reason','evidencePaths'],properties:{
        ownerFeatureId:text,ownerDigest:{type:'string',pattern:'^[a-f0-9]{64}$'},ownerSubmissionId:text,
        criterion:text,reason:text,evidencePaths:{type:'array',minItems:1,maxItems:32,uniqueItems:true,items:text}}}},
    materialChange:{type:'object',additionalProperties:false,
      required:['featureId','criterion','change','whyPreservationFails','evidencePaths'],properties:{
        featureId:text,criterion:text,change:text,whyPreservationFails:text,
        evidencePaths:{type:'array',minItems:1,maxItems:32,uniqueItems:true,items:text}}},
    historicalReconciliation:{type:'object',additionalProperties:false,required:['kind','ownerFeatureId'],
      properties:{kind:{const:'privacy-noninterference'},ownerFeatureId:text}},
    escalation:{type:['object','null'],additionalProperties:false,
      required:['requiredDecision','missingInputs','nextAction'],properties:{
        requiredDecision:text,missingInputs:{type:'array',maxItems:32,items:text},nextAction:text}}
  }};

export const assessContractReview = ({value,parent,sourceSubmissionId,submissions=[],required=false,blocked=false,dependencyRepairPending=false}) => {
  if(!required)return {};
  const review=value.contractReview;
  const issue=instruction=>({contractReviewVerified:false,issue:{code:'CONTRACT_APPLICABILITY_REVIEW_REQUIRED',instruction}});
  if(!review)return issue('Review every exact approved criterion against the actual baseline, historical/current capabilities and expected evidence. Missing material alone does not prove applicability. Provide contractReview; preserve every original check.');
  const criteria=parent.acceptance??[];
  if(review.version!=='contract-applicability/1'||review.criteria.length!==criteria.length
    ||review.criteria.some((c,i)=>c.index!==i||c.criterion!==criteria[i]||!c.interpretation?.trim()
      ||!c.evidencePaths.length))
    return issue('Bind each criterion once, in original order and verbatim, with current source evidence and a version-aware interpretation. Do not combine independent obligations into stronger historical requirements.');
  for(const criterion of review.criteria){
    const missing=criterion.evidencePaths.filter(path=>!value.evidence.some(entry=>entry.path===path));
    if(missing.length)return issue(`Criterion ${criterion.index} references paths absent from diagnosis.value.evidence: ${JSON.stringify(missing)}. Bind each current source file there with its required source digest; observations alone do not bind criterion evidence. Keep non-authoritative external observations separate and preserve the original criterion.`);
  }
  const alternatives=review.alternatives??[],actions=value.resolutionActions??[];
  // A review can also explain rejected or remaining strategies. Those entries
  // carry no execution authority: only resolutionActions are prepared below.
  // Require coverage of executable actions, not equality of these two lists.
  if(blocked&&!actions.length||new Set(alternatives.map(a=>a.actionId)).size!==alternatives.length
    ||actions.some(a=>!alternatives.some(x=>x.actionId===a.id))
    ||alternatives.some(a=>a.attemptSubmissionIds.some(id=>id!==sourceSubmissionId
      &&!submissions.some(s=>s.submissionId===id&&s.featureId===parent.id))
      ||a.state==='attempted'&&!a.attemptSubmissionIds.length))
    return issue('Account for every resolution action. Actual attempts require exact original task Submission identities; proposed actions and diagnosis completion are not attempts.');
  if(review.criteria.some(c=>c.applicability==='interpretation-required'))
    return issue('Complete bounded read-only interpretation and baseline applicability analysis inside this diagnosis before escalating. If evidence cannot resolve it, identify the exact conflicting readings and necessary human contract decision as contract-change.');
  if(review.criteria.some(c=>c.applicability==='contract-change')&&value.conclusion!=='contract-change')
    return issue('A material acceptance difference requires conclusion contract-change and an exact minimal decision; it cannot become an in-scope waiver.');
  // While a verified dependency return is pending, this assessment cannot stop the workflow.
  if(blocked&&!dependencyRepairPending&&(alternatives.some(a=>a.state==='remaining')||!review.escalation?.requiredDecision?.trim()
    ||!review.escalation?.nextAction?.trim()))
    return issue('Execute or schedule feasible authorized actions before stopping. For a genuine boundary, identify the precise missing input/decision and concrete next action; do not stop on a proposed but unattempted local resolution.');
  return {contractReviewVerified:true,contractReview:structuredClone(review)};
};
