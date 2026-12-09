import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {assert} from '../common/errors.mjs';
import {digestJson,sha256} from '../common/canonical.mjs';
import {continuousPolicy,continuousConfigurationDelta,assertContinuousConfigurationApproval} from '../common/continuous-execution.mjs';
import {captureWorkspace,diffWorkspaceSnapshots} from '../common/workspace-snapshot.mjs';
import {readContinuousConfigurationTransition} from '../kernel/continuous-configuration-bridge.mjs';

const configurationPath = 'harness.json';
const fail = 'CONTINUOUS_MIGRATION_INVALID';
const isIdle = state => ['ready', 'all-remaining-blocked'].includes(state.status)
  && !state.leases.some(lease => ['requested', 'active'].includes(lease.status))
  && !state.dispatches.some(dispatch => ['requested', 'assigned', 'bound'].includes(dispatch.status))
  && !state.metadata?.operatorStop?.requested && !state.metadata?.continuousConfigurationRebase;
const configurationEvidence = state => ({ projectId: state.projectId, runId: state.runId,
  epoch: state.epoch, generation: state.generation, sourceDigest: state.sourceDigest, mediaType:'application/json' });

export const sealContinuousPolicyMigrationBaseline = async ({state,project,evidenceStore}) => {
 const workspaceRoot = project.workspace.root;
 assert(isIdle(state) && state.projectId === project.id
   && resolve(state.metadata.workspace.root) === resolve(workspaceRoot), fail,
 'Seal policy configuration only for the exact idle registered Run.');
 const configText = await readFile(resolve(workspaceRoot,configurationPath),'utf8');
 const snapshot = await captureWorkspace(workspaceRoot,{excluded:project.workspace.excluded??[]});
 assert(snapshot.digest === state.sourceDigest
   && sha256(configText) === snapshot.files.find(file => file.path === configurationPath)?.sha256, fail,
 'Configuration bytes and source inventory must match the idle Run before editing.');
 return evidenceStore.put({snapshot,config:JSON.parse(configText),configText,priorAuthorityDigest:state.authorityDigest},
   {...configurationEvidence(state),labels:['continuous-policy-migration-baseline']});
};

export const inspectContinuousPolicyMigration = async ({state,project,evidenceStore,baselineRef}) => {
 const record=await evidenceStore.read(baselineRef),b=JSON.parse(record.bytes.toString('utf8'));
 assert(isIdle(state) && state.projectId === project.id
   && record.metadata.projectId===state.projectId && record.metadata.runId===state.runId
   && record.metadata.sourceDigest===state.sourceDigest
   && b.priorAuthorityDigest===state.authorityDigest && b.snapshot.digest===state.sourceDigest
   && digestJson(b.snapshot.files)===state.sourceDigest,fail,'Policy migration needs the exact idle Authority and sealed source inventory.');
 const snapshot=await captureWorkspace(project.workspace.root,{excluded:project.workspace.excluded??[]});
 const configurationText=await readFile(resolve(project.workspace.root,configurationPath),'utf8');
 assert(sha256(b.configText??'')===b.snapshot.files.find(f=>f.path===configurationPath)?.sha256
   && sha256(configurationText)===snapshot.files.find(f=>f.path===configurationPath)?.sha256
   && digestJson(diffWorkspaceSnapshots(b.snapshot,snapshot))===digestJson([configurationPath]),fail,
 'Configuration bytes must match both sealed inventories and be their only source change.');
 const {policy,previousPolicyDigest}=continuousConfigurationDelta(b.configText,configurationText);
 assert(!previousPolicyDigest || previousPolicyDigest === digestJson(continuousPolicy(state))
   && previousPolicyDigest === digestJson(project.policy?.continuousExecution ?? null),fail,
 'Resource adjustment must start from the original Run and Project policy.');
 return {kind:'continuous-policy-configuration-migration',baselineRef,priorAuthorityDigest:state.authorityDigest,
   fromSourceDigest:state.sourceDigest,toSourceDigest:snapshot.digest,snapshot,policy,configurationPath,configurationText,
   changedFiles:[configurationPath],acceptanceCredit:false};
};

export const applyContinuousPolicyMigration = async ({kernel,state,project,evidenceStore,baselineRef,commandId,approval,expectedSourceDigest}) => {
 const proof=await inspectContinuousPolicyMigration({state,project,evidenceStore,baselineRef});
 assert(!expectedSourceDigest || proof.toSourceDigest===expectedSourceDigest,fail,'Source changed after the H4 policy preview.');
 const baseline=JSON.parse((await evidenceStore.read(baselineRef)).bytes.toString('utf8'));
 assertContinuousConfigurationApproval(approval,continuousConfigurationDelta(baseline.configText,proof.configurationText));
 const stored=await evidenceStore.put(proof,{...configurationEvidence(state),labels:['continuous-policy-migration']});
 return kernel.rebaseControlConfiguration(state.projectId,state.runId,{evidenceRef:stored.ref,approval},
   {expectedRevision:state.revision,commandId});
};

export const readContinuousConfigurationBridge = async ({origin,evidenceStore,currentSnapshot,workspaceRoot,configurationText}) => {
 const transition=await readContinuousConfigurationTransition(origin,evidenceStore);
 if(!transition)return null;
 const text=configurationText??await readFile(resolve(workspaceRoot,configurationPath),'utf8');
 const {fromSourceDigest,toSourceDigest,evidenceRef,configurationDigest}=transition;
 assert(origin.sourceDigest===toSourceDigest && currentSnapshot.digest===toSourceDigest && sha256(text)===configurationDigest,
 'CONTINUOUS_MIGRATION_INVALID','The current checkout must match the configuration transition.');
 return {kind:'configuration-only',fromSourceDigest,toSourceDigest,evidenceRef};
};
