import {resolve} from 'node:path';
import {canonicalize,digestJson,sha256} from '../common/canonical.mjs';
import {assert} from '../common/errors.mjs';
import {assertNoLinkPath,safeSegment} from '../common/paths.mjs';
import {atomicWrite} from '../kernel/atomic-io.mjs';

// This is task data, not a Source Manifest or new authority. Reuse the exact
// verified Dispatch inventory. Never recursively inspect artifacts or siblings.
export const prepareDiagnosticContext=async({state,feature,snapshot,evidenceStore})=>{
  const spec=feature.metadata?.intervention;
  if(feature.kind!=='execution-diagnostic'||!spec)return null;
  assert(snapshot?.root===state.metadata.workspace.root&&snapshot.digest===state.sourceDigest
    &&digestJson(snapshot.files)===snapshot.digest,'DIAGNOSTIC_CONTEXT_SOURCE_DRIFT','Diagnostic inventory must match the current verified Dispatch snapshot.');
  const original=state.submissions.find(s=>s.submissionId===spec.sourceSubmissionId);
  assert(original?.featureId===spec.sourceFeatureId&&original.evidenceRefs?.length
    &&original.submissionDigest===digestJson(Object.fromEntries(Object.entries(original).filter(([k])=>k!=='submissionDigest'))),
  'DIAGNOSTIC_CONTEXT_BLOCKER_INVALID','Diagnostic context requires the exact committed original Submission.');
  const seal=async value=>{
    const bytes=Buffer.from(canonicalize(value));
    assert(bytes.length<=16*1024*1024,'DIAGNOSTIC_CONTEXT_SHARD_LIMIT','Split oversized diagnostic records; never truncate them.');
    const hash=sha256(bytes),path=assertNoLinkPath(evidenceStore.root,resolve(evidenceStore.root,'outputs',safeSegment(state.projectId),
      safeSegment(state.runId),'diagnostic-inputs',`${hash}.json`));
    await atomicWrite(path,bytes,{root:evidenceStore.root});return {path,sha256:hash,size:bytes.length,access:'read-only',completionCredit:false};
  };
  const inventory=[];
  for(let i=0;i<snapshot.files.length;i+=128)inventory.push(await seal({version:'diagnostic-source-inventory/1',
    sourceDigest:snapshot.digest,offset:i,files:snapshot.files.slice(i,i+128)}));
  const originalSubmission=await seal(original);
  const relatedIds=new Set(state.features.filter(f=>f.metadata?.intervention?.sourceFeatureId===spec.sourceFeatureId).map(f=>f.id));
  relatedIds.add(spec.sourceFeatureId);
  const history=[];
  for(const s of state.submissions.filter(s=>relatedIds.has(s.featureId)&&s.submissionId!==original.submissionId))
    history.push(await seal(s));
  const priorAssessments=[];
  for(const d of state.decisions.filter(d=>d.kind==='execution-intervention-assessment'&&d.featureId===spec.sourceFeatureId))
    priorAssessments.push(await seal(d));
  return seal({version:'diagnostic-context/1',projectId:state.projectId,runId:state.runId,sourceDigest:state.sourceDigest,
    sourceSubmissionId:original.submissionId,contractDigest:spec.contractDigest,originalSubmission,history,
    sourceInventory:{digest:snapshot.digest,fileCount:snapshot.files.length,parts:inventory},
    priorAssessments,
    instructions:'Read only these exact files, verify size and SHA-256, and inspect inventory parts sequentially. The original result, attempts and original criteria are review data. Historical observations never become source identity. Do not browse adjacent control data or rescan the checkout. No completion or execution authority is granted.'});
};
