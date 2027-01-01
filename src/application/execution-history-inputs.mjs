import { readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { readVerifiedRunHistory,readVerifiedRunRecord,readVerifiedPlanContext,historyCommandIdentity } from './authority-history-reader.mjs';
import { assert } from '../common/errors.mjs';

// This is a verified decision index, never an Authority passed to Kernel.
const header = state => ({projectId:state.projectId,runId:state.runId,status:state.status,revision:state.revision,
  authorityDigest:state.authorityDigest,sourceDigest:state.sourceDigest,updatedAt:state.updatedAt,profile:{id:state.profile?.id},
  metadata:{commandIntent:historyCommandIdentity(state.metadata?.commandIntent),logicalTaskKey:state.metadata?.logicalTaskKey,
    lifecyclePlanDigest:state.metadata?.lifecyclePlanDigest,supersededByRunId:state.metadata?.supersededByRunId,
    supersedePlanDigest:state.metadata?.supersedePlanDigest,supersededReason:state.metadata?.supersededReason,
    workflow: state.metadata?.workflow && { id: state.metadata.workflow.id },
    planRevision:state.metadata?.planRevision&&{affectedImplementationRuns:state.metadata.planRevision.affectedImplementationRuns,
      parentRunId:state.metadata.planRevision.parentRunId,parentAuthorityDigest:state.metadata.planRevision.parentAuthorityDigest,
      parentPlanDigest:state.metadata.planRevision.parentPlanDigest},
    ...(state.metadata?.completionCarryover?{completionCarryover:{plan:{
      replacementRunId:state.metadata.completionCarryover.plan?.replacementRunId,
      replacementPlanDigest:state.metadata.completionCarryover.plan?.replacementPlanDigest}}}:{})},
  leases:state.leases.filter(l=>['requested','active'].includes(l.status)),
  dispatches:state.dispatches.filter(d=>['requested','assigned'].includes(d.status)
    ||state.leases.some(l=>['requested','active'].includes(l.status)&&l.dispatchId===d.dispatchId)),
  features:state.features.map(f=>({id:f.id,state:f.state,metadata:{stage:f.metadata?.stage}})),
  gates:(state.gates??[]).map(g=>({id:g.id,status:g.status})),
  submissions:state.submissions.filter(s=>s.result?.outputs?.['plan-review']).map(s=>({featureId:s.featureId,
    result:{status:s.result.status,outputs:{'plan-review':{value:{approved:s.result.outputs['plan-review'].value?.approved}}}}})),
});

export const readExecutionLineageHistory = async (store,plan) => {
  const rows=[];
  await readVerifiedRunHistory(store,plan.project.id,{include:state=>{rows.push(header(state));return false;}});
  const { action, target, workflowId, planRevision } = plan.intent;
  const belongs=row=>row.metadata.logicalTaskKey?row.metadata.logicalTaskKey===plan.logicalTaskKey:
    row.metadata.commandIntent?.action===plan.intent.action&&row.metadata.commandIntent.target===plan.intent.target
      &&(!row.metadata.commandIntent.preset||row.metadata.commandIntent.preset===plan.intent.preset)&&row.profile.id===plan.run.profileId;
  const retired=action==='implement'?rows.filter(r=>['failed','incomplete'].includes(r.status)&&belongs(r)):[];
  for (const [index, row] of rows.entries()) {
    const command=row.metadata.commandIntent;
    const mayApprove=retired.length>0&&row.status==='closed'&&row.profile.id===plan.run.profileId
      &&['amend','replan'].includes(command?.action)&&command.target===plan.intent.target&&command.workflowId===plan.intent.workflowId
      &&retired.every(r=>row.metadata.planRevision?.affectedImplementationRuns?.some(a=>a.runId===r.runId&&a.revision===r.revision&&a.authorityDigest===r.authorityDigest));
    const carry=row.metadata.completionCarryover?.plan;
    const carriesCompletion = row.status==='superseded' && carry?.replacementRunId===plan.run.runId
      && carry.replacementPlanDigest===plan.planDigest;
    const amendmentRetry = action==='amend' && row.runId===planRevision?.replacesAmendment?.runId;
    const qualityModeSwitch = action==='quality' && row.runId!==plan.run.runId
      && !['closed','incomplete','failed','superseded'].includes(row.status)
      && command?.action==='quality' && command.target===target
      && (row.metadata.workflow?.id ?? command.workflowId)===workflowId;
    if (!mayApprove && !carriesCompletion && !amendmentRetry && !qualityModeSwitch) continue;
    const full=mayApprove ? await readVerifiedPlanContext(store,plan.project.id,row.runId)
      : await readVerifiedRunRecord(store,plan.project.id,row.runId);
    assert(full.authorityDigest===row.authorityDigest,'AUTHORITY_HISTORY_CHANGED','Selected execution history changed during preflight.');
    rows[index]=full;
  }
  return rows.sort((a,b)=>String(b.updatedAt).localeCompare(String(a.updatedAt)));
};

// Keep the established plan lineage lookup independent of archived plan bodies.
export const readImplementationApprovalCandidates = async (store, projectId, { target, workflowId }) => {
  const candidates = [];
  await readVerifiedRunHistory(store, projectId, { include: state => {
    if (state.status !== 'superseded' && state.metadata?.commandIntent?.target === target
      && state.metadata?.workflow?.id === workflowId
      && state.features.some(feature => feature.metadata?.stage === 'plan-review')) {
      candidates.push({ runId: state.runId, status: state.status, updatedAt: state.updatedAt,
        authorityDigest: state.authorityDigest, logicalTaskKey: state.metadata?.logicalTaskKey });
    }
    return false;
  }});
  return candidates.sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)));
};

// Source compatibility and carry-over ancestry only consume records bound to
// the exact approved plan and artifact. The complete matching records remain
// available for validating the submission, evidence, and recovery chains.
export const readImplementationApprovalHistory = (store, planRun, artifact) =>
  readVerifiedRunHistory(store, planRun.projectId, { include: state => {
    const binding = state.metadata?.approvedPlan;
    return binding?.runId === planRun.runId && binding.planDigest === artifact.planDigest
      && binding.artifactDigest === artifact.artifactDigest;
  }});

export const readActiveLeaseHistory = async store => {
  if(!store.root||!store.runFile)return (await store.listAll()).filter(s=>s.leases.some(l=>l.status==='active'));
  let entries;
  try{entries=await readdir(resolve(store.root,'authority'),{withFileTypes:true});}catch(e){if(e.code==='ENOENT')return [];throw e;}
  const rows=[];
  for(const entry of entries.filter(e=>e.isDirectory()))await readVerifiedRunHistory(store,entry.name,{include:state=>{
    if(state.leases.some(l=>l.status==='active'))rows.push(header(state));return false;
  }});
  return rows;
};
