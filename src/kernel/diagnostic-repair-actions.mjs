import {featureContractDigest} from '../common/interruption-contract.mjs';

const inside=(root,path)=>path===root||path.startsWith(root+'/');
export const hasMixedPrerequisiteDiagnosis=result=>Boolean(result?.outputs?.diagnosis?.value?.conclusion==='external-prerequisite'
  &&!result.outputs.diagnosis.value.resolutionActions&&result.deliveryPrerequisites?.length);
/** Explicit dependency identity is ownership; path references only select legacy owners. */
export const diagnosticRepairActions=(state,source,submission,result)=>{
  const d=result?.outputs?.diagnosis?.value;if(!d)return [];
  if(d.resolutionActions)return d.resolutionActions.filter(a=>a.kind==='dependency-repair').map(a=>({...a,explicit:true}));
  if(submission.result.failureClass==='scope-blocker'&&submission.result.blocker?.kind==='scope'&&d.repairPaths?.length)
    return [{id:'legacy-scope-return',paths:d.repairPaths,legacyScope:true}];
  return []; // Mixed legacy prose requires an accounted structured clarification.
};
export const actionOwns=(feature,action)=>action.explicit
  ? action.ownerFeatureId===feature.id&&action.ownerContractDigest===featureContractDigest(feature)
  : action.paths.every(path=>feature.allowedPaths.some(root=>inside(root,path))&&!feature.forbiddenPaths.some(root=>inside(root,path)));

/** Follow only edges already present in the current Run. */
export const repairDependencyCandidates = (state, source, { transitive = false } = {}) => {
  const byId = new Map(state.features.map(feature => [feature.id, feature]));
  const pending = [...(source.dependsOn ?? [])];
  const seen = new Set([source.id]);
  const dependencies = [];
  for (let index = 0; index < pending.length; index++) {
    const id = pending[index];
    if (seen.has(id)) continue;
    seen.add(id);
    const feature = byId.get(id);
    if (!feature) continue;
    dependencies.push(feature);
    if (transitive) pending.push(...(feature.dependsOn ?? []));
  }
  return dependencies;
};

export const hasProtectedRemainder = diagnosis => ['contract-change', 'unresolved'].includes(diagnosis.conclusion)
  || diagnosis.contractReview?.criteria.some(criterion => criterion.applicability === 'contract-change')
  || diagnosis.remainingWork.some(work => work.unknowns.some(question =>
    typeof question === 'object' && (['contract-change', 'unresolved'].includes(question.classification)
      || question.classification === 'external-prerequisite'
        && diagnosis.resolutionActions?.some(action => action.id === question.actionId && action.kind === 'blocked'))));
export const remainingPrerequisites=(diagnosis,result,action)=>{
  if(action.legacyScope)return [];
  if(action.legacyPrerequisite)return (result.deliveryPrerequisites??[]).filter(p=>p.id!==action.id).map(p=>({id:p.id,summary:p.summary}));
  const unresolved=(diagnosis.resolutionActions??[]).filter(a=>a.id!==action.id&&
    (a.kind!=='input-discovery'||a.discovery?.status!=='found')).map(a=>({id:a.id,summary:a.summary}));
  for(const work of diagnosis.remainingWork??[])for(const q of work.unknowns??[])
    if(typeof q==='object'&&!['in-scope-work','verification-pending'].includes(q.classification)&&q.actionId!==action.id
      &&!(q.classification==='external-prerequisite'&&diagnosis.resolutionActions?.some(a=>a.id===q.actionId&&a.kind==='input-discovery'&&a.discovery?.status==='found')))
      if(!unresolved.some(a=>a.id===q.actionId))unresolved.push({id:q.actionId??'unresolved-input',summary:q.question});
  if (hasProtectedRemainder(diagnosis) && !unresolved.length) {
    unresolved.push({id:'protected-contract', summary:diagnosis.contractReview?.escalation?.requiredDecision ?? diagnosis.reason});
  }
  return unresolved;
};
