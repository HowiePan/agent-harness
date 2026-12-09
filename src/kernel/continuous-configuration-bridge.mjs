import { digestJson, sha256 } from '../common/canonical.mjs';
import { assertContinuousConfigurationApproval, continuousConfigurationDelta, continuousPolicy } from '../common/continuous-execution.mjs';
import { assert } from '../common/errors.mjs';
import { diffWorkspaceSnapshots } from '../common/workspace-snapshot.mjs';

/** Verify a recorded transition with sealed inventories, without consulting the live checkout. */
export async function readContinuousConfigurationTransition(origin, evidenceStore) {
  const claim = origin.metadata?.continuousConfigurationRebase;
  if (!claim) return null;
  const record = await evidenceStore.read(claim.evidenceRef);
  const proof = JSON.parse(record.bytes);
  const baselineRecord = await evidenceStore.read(proof.baselineRef);
  const baseline = JSON.parse(baselineRecord.bytes);
  const path = 'harness.json';
  const change = continuousConfigurationDelta(baseline.configText, proof.configurationText);
  const event = origin.events.find(item => item.type === 'control.configuration-rebased' && item.evidenceRef === claim.evidenceRef);
  assert(record.metadata.projectId === origin.projectId && record.metadata.runId === origin.runId
    && baselineRecord.metadata.projectId === origin.projectId && baselineRecord.metadata.runId === origin.runId
    && record.metadata.sourceDigest === claim.fromSourceDigest && baselineRecord.metadata.sourceDigest === claim.fromSourceDigest
    && proof.kind === 'continuous-policy-configuration-migration' && proof.configurationPath === path
    && claim.acceptanceCredit === false && proof.acceptanceCredit === false
    && proof.priorAuthorityDigest === baseline.priorAuthorityDigest
    && proof.fromSourceDigest === claim.fromSourceDigest && proof.toSourceDigest === claim.toSourceDigest
    && baseline.snapshot.root === proof.snapshot.root && proof.snapshot.root === origin.metadata.workspace.root
    && baseline.snapshot.digest === proof.fromSourceDigest && digestJson(baseline.snapshot.files) === proof.fromSourceDigest
    && proof.snapshot.digest === proof.toSourceDigest && digestJson(proof.snapshot.files) === proof.toSourceDigest
    && sha256(baseline.configText) === baseline.snapshot.files.find(file => file.path === path)?.sha256
    && sha256(proof.configurationText) === proof.snapshot.files.find(file => file.path === path)?.sha256
    && digestJson(diffWorkspaceSnapshots(baseline.snapshot, proof.snapshot)) === digestJson([path])
    && digestJson(change.policy) === digestJson(proof.policy)
    && (!change.previousPolicyDigest || change.previousPolicyDigest === digestJson(continuousPolicy(origin)))
    && event && Object.entries(claim).every(([key, value]) => event[key] === value),
  'CONTINUOUS_MIGRATION_INVALID', 'Configuration source bridge must preserve exact source, approval and ownership.');
  assertContinuousConfigurationApproval(origin.decisions.find(item => item.kind === 'continuous-policy-migration'
    && item.evidenceRef === claim.evidenceRef), change);
  return { ...claim, path, configurationDigest: sha256(proof.configurationText) };
}
