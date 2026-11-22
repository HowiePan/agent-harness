import { assert } from '../common/errors.mjs';
import { readVerifiedRunHistory } from './authority-history-reader.mjs';

/** Keep later accounting views from the same approved task lineage. The Kernel
 * still reads every pinned original and rejects stale or decreasing counters. */
export const prepareAmendmentAttemptSources = async ({ projectId, runId, approvedPlan, features, spec, authorityStore }) => {
  const rows=[];
  await readVerifiedRunHistory(authorityStore,projectId,{include:state=>{
    rows.push({runId:state.runId,authorityDigest:state.authorityDigest,status:state.status,
      parents:[...(state.metadata?.attemptCarryover?.sources??[]).map(x=>x.runId),state.metadata?.completionCarryover?.priorRunId].filter(Boolean),
      binding:state.metadata?.approvedPlan&&{runId:state.metadata.approvedPlan.runId,planDigest:state.metadata.approvedPlan.planDigest,
        artifactDigest:state.metadata.approvedPlan.artifactDigest},
      roots:[...new Set(Object.values(state.attempts??{}).map(x=>x.logicalRoot))],
      active:state.leases.some(x=>['requested','active'].includes(x.status))
        ||state.dispatches.some(x=>['requested','assigned'].includes(x.status))});
    return false;
  }});
  for(const pin of spec.sources)assert(rows.some(x=>x.runId===pin.runId&&x.authorityDigest===pin.authorityDigest),
    'ATTEMPT_CARRYOVER_SOURCE_CHANGED','The original amendment accounting source changed.');
  const family=new Set(spec.sources.map(x=>x.runId));
  let changed;do{changed=false;for(const row of rows)if(!family.has(row.runId)&&row.parents.some(id=>family.has(id))){
    family.add(row.runId);changed=true;}}while(changed);
  const currentRoots=new Set(features.map(f=>f.logicalRoot)),roots=new Set(spec.logicalRoots),sources=[...spec.sources];
  for(const row of rows){
    const same=row.binding?.runId===approvedPlan.runId&&row.binding.planDigest===approvedPlan.planDigest
      &&row.binding.artifactDigest===approvedPlan.artifactDigest;
    if(row.runId===runId||!family.has(row.runId)||!same||!['superseded','failed','incomplete'].includes(row.status))continue;
    const related=row.roots.filter(root=>currentRoots.has(root));if(!related.length)continue;
    assert(!row.active,'ATTEMPT_CARRYOVER_SOURCE_CHANGED','A descendant accounting source still has active effects.');
    for(const root of related)roots.add(root);
    if(!sources.some(x=>x.runId===row.runId))sources.push({runId:row.runId,authorityDigest:row.authorityDigest});
  }
  return {logicalRoots:[...roots],sources};
};
