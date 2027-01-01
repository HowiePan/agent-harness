import { resolve, relative, sep, isAbsolute } from 'node:path';
import { assert } from '../common/errors.mjs';
import { assertInside } from '../common/paths.mjs';
import { AuthorityStore } from '../kernel/authority-store.mjs';
import { assertFeatureFileAccess } from '../common/project-file-policy.mjs';

const isInsideWorkspace = (candidate, root) => {
  const norm = value => (process.platform === 'win32' ? resolve(value).toLowerCase() : resolve(value));
  const rel = relative(norm(root), norm(candidate));
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
};

// Resolve privileges from immutable control-plane records, not request numbers.
export const readScriptPolicyBinding = async (request,controlRoot) => {
  if(!request.policyBinding) return null;
  const b=request.policyBinding;
  assertInside(controlRoot,resolve(b.dataRoot),'script policy data root');
  const s=await new AuthorityStore({root:b.dataRoot,controlRoot}).read(b.projectId,b.runId);
  const d=s.dispatches.find(x=>x.dispatchId===b.dispatchId);
  const f=s.features.find(x=>x.id===d?.featureId);
  const lease=s.leases.find(x=>x.dispatchId===d?.dispatchId && x.status==='active');
  assert(d?.packetDigest===b.packetDigest,
    'SCRIPT_POLICY_BINDING_INVALID','Script policy binding dispatchId/packetDigest does not match the active Dispatch.');
  assert(lease && d.status==='assigned',
    'SCRIPT_POLICY_BINDING_INVALID','Resource policy requires an active committed Lease and assigned Dispatch.');
  assert(!s.metadata.operatorStop?.requested,
    'SCRIPT_POLICY_BINDING_INVALID','Run has an active operator stop request.');
  assert(isInsideWorkspace(request.cwd,s.metadata.workspace.root),
    'SCRIPT_POLICY_BINDING_INVALID','Bounded script cwd must equal or be inside the bound workspace root.');
  assertFeatureFileAccess({feature:f,policy:s.metadata.projectFilePolicy,path:relative(s.metadata.workspace.root,request.script).replaceAll('\\','/'),
    workspaceRoot:s.metadata.workspace.root,allowReadOnly:true});
  return {policy:s.metadata.continuousExecution,binding:{projectId:s.projectId,runId:s.runId,dispatchId:d.dispatchId,packetDigest:d.packetDigest}};
};
