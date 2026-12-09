import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { digestJson, sha256, withoutKeys } from '../common/canonical.mjs';
import { assert } from '../common/errors.mjs';
import { assertNoLinkPath } from '../common/paths.mjs';
import { assertFeatureFileAccess } from '../common/project-file-policy.mjs';
import { captureWorkspace } from '../common/workspace-snapshot.mjs';
import { readJson } from '../kernel/atomic-io.mjs';
import { loadExtensionPack } from '../platform/extensions/contract.mjs';
import { assertDispatchSourceSnapshotEvidence } from './development-run-recovery.mjs';
import { assessInterruptedWorkspace, readInterruptedWorkspaceDraft, recoverInterruptedWorkspace } from './interrupted-workspace-recovery.mjs';

const verify = (condition, message) => assert(condition, 'DEVELOPMENT_HEARTBEAT_RECOVERY_UNVERIFIED', message);

export async function loadHeartbeatRecoveryExtensions(manifest, registry) {
  const { controlRoot, dataRoot, release } = manifest;
  const archive = assertNoLinkPath(controlRoot, resolve(dataRoot, 'development', 'generations', release.artifactDigest, 'files'));
  const generation = await readJson(assertNoLinkPath(controlRoot, resolve(archive, '..', 'generation.json')));
  verify(generation.runtimeDigest === release.artifactDigest && digestJson(generation.runtimeFiles) === release.artifactDigest,
    'The archived runtime must match the bound source generation.');
  for (const file of generation.runtimeFiles) {
    const bytes = await readFile(assertNoLinkPath(archive, resolve(archive, file.path)));
    verify(bytes.length === file.size && sha256(bytes) === file.sha256, 'The archived runtime contents changed.');
  }
  const { extensions } = await registry.list();
  return Promise.all(extensions.map(async receipt => {
    verify(receipt.artifactMode === 'source-link', 'Heartbeat maintenance requires the original source-linked Extensions.');
    const pack = await loadExtensionPack(assertNoLinkPath(archive, resolve(archive, receipt.entry)),
      { controlRoot: archive, expectedDigest: receipt.digest });
    verify(pack.id === receipt.id && pack.version === receipt.version, 'The archived Extension differs from its registered identity.');
    return pack;
  }));
}

const isClosedHostWait = ({ state, stopped }) => {
  const recovery = stopped?.recovery;
  return recovery?.operation === 'host.wait' && recovery.code === 'CODEX_ROLLOUT_EXCHANGE_CLOSED'
    && state.decisions.some(item => item.kind === 'execution-action-recovery'
      && item.recovery.problemId === recovery.problemId && item.recovery.code === 'CODEX_ROLLOUT_RESPONSE_TIMEOUT'
      && item.recovery.operation === recovery.operation && item.recovery.sourceDigest === recovery.sourceDigest
      && digestJson(item.recovery.effects) === digestJson(recovery.effects));
};

/** Fence the one interrupted transport, keeping its draft pending for the original checks. */
export async function holdInterruptedHeartbeat({ harness, manifest, plan, projectId, runId, dispatchId, expectedRevision, commandId, host, sessionId, hostWait = false }) {
  const { authorityStore, evidenceStore, kernel } = harness;
  const { controlRoot, dataRoot, projectRoot } = manifest;
  let state = await authorityStore.read(projectId, runId);
  const project = await harness.projectRegistry.get(projectId);
  const metadata = state.metadata;
  verify(plan.level === 'H4' && plan.activeRuns.length === 1 && plan.activeRuns[0].runId === runId
    && plan.activeRuns[0].projectId === projectId && plan.activeRuns[0].revision === state.revision
    && metadata.commandIntent?.action === 'implement' && metadata.approvedPlan?.typedPlan
    && !metadata.operatorStop?.requested && !state.decisions.some(d => d.action === 'freeze-execution' && d.decision === 'approved')
    && state.artifactDigest === manifest.release.artifactDigest && resolve(metadata.workspace.root) === resolve(projectRoot)
    && resolve(project.workspace.root) === resolve(projectRoot)
    && digestJson(metadata.projectFilePolicy) === digestJson(project.policy.projectFilePolicy),
  'Recovery requires one unchanged, approved implementation under its original local binding.');
  const provider = 'codex-native-user-command', reference = metadata.lifecycleUserReference;
  const commandKey = digestJson({ provider, reference });
  const ledger = await readJson(assertNoLinkPath(dataRoot, resolve(dataRoot, 'lifecycle-commands', `${commandKey}.json`)));
  verify(reference && ledger.reference === reference && ledger.provider === provider
    && ledger.commandId === metadata.lifecycleUserCommandId && ledger.activeRunId === runId && ledger.status === 'interrupted'
    && ledger.recordDigest === digestJson(withoutKeys(ledger, ['recordDigest'])),
  'The original lifecycle must be recorded as interrupted.');

  const dispatch = state.dispatches.find(d => d.dispatchId === dispatchId);
  const lease = state.leases.find(l => l.dispatchId === dispatchId);
  const spawn = lease?.runtimeReceipt?.hostSpawnReceipt;
  const feature = state.features.find(f => f.id === dispatch?.featureId);
  const stopped = state.decisions.findLast(d => d.kind === 'execution-action-recovery');
  const recovery = stopped?.recovery;
  const recoverableStop = hostWait ? isClosedHostWait({ state, stopped })
    : recovery?.operation === 'application.recordHeartbeat' && recovery.code === 'EPERM'
      && recovery.facts?.committed === false && recovery.commandId?.startsWith(`${ledger.commandId}.heartbeat.${dispatchId}.`)
      && !state.commands[recovery.commandId];
  verify(dispatch && lease && spawn?.sessionId === sessionId && feature?.metadata?.stage === 'implementation'
    && !state.submissions.some(s => s.dispatchId === dispatchId)
    && recoverableStop && recovery.action === 'stop' && recovery.sourceDigest === dispatch.sourceDigest
    && digestJson(recovery.effects) === digestJson({ dispatches: [dispatchId], leases: [lease.leaseId] }),
  'The recorded interruption must bind the original unsubmitted Dispatch and Lease in this session.');
  const stopEvidence = await evidenceStore.read(stopped.evidenceRef);
  verify(stopEvidence.metadata.projectId === projectId && stopEvidence.metadata.runId === runId
    && digestJson(JSON.parse(stopEvidence.bytes.toString('utf8'))) === digestJson(withoutKeys(recovery, ['evidenceRef'])),
  'The recovery Decision must match its preserved evidence.');

  if (state.commands[`${commandId}.draft`]) {
    const saved = await readInterruptedWorkspaceDraft({ state, evidenceStore, controlRoot, dataRoot });
    verify(saved?.dispatchId === dispatchId, 'The preserved draft must belong to the requested Dispatch.');
    return { runId, dispatchId, revision: state.revision, changedFiles: saved.changedFiles, acceptanceCredit: false, reused: true };
  }
  const resumed = state.commands[commandId];
  verify(resumed ? state.revision === expectedRevision + 1 && resumed.revision === state.revision
    && state.events.at(-1)?.type === 'run.recovered' && lease.status === 'superseded' && dispatch.status === 'superseded'
    : state.revision === expectedRevision && state.status === 'running' && dispatch.status === 'assigned' && lease.status === 'active'
    && state.dispatches.filter(d => ['requested', 'assigned'].includes(d.status)).length === 1
    && state.leases.filter(l => l.status === 'active').length === 1
    && Date.parse(kernel.now()) - Date.parse(lease.lastHeartbeatAt) >= Number(lease.heartbeatTimeoutMs ?? 120000),
  'The exact expired transport or its recorded ordinary resume is required.');

  const before = assertDispatchSourceSnapshotEvidence({ evidence: await evidenceStore.read(dispatch.sourceSnapshotRef),
    state: resumed ? { ...state, generation: dispatch.generation } : state, dispatch });
  const after = await captureWorkspace(projectRoot, { excluded: project.workspace.excluded ?? [] });
  const input = { agentId: lease.agentId, dispatchId, runtimeReceipt: lease.runtimeReceipt };
  let effect = await host.journal.read(spawn.effectId, { required: true });
  if (!resumed) {
    const containment = effect.state === 'contained' ? effect : await host.adapter.contain({ ...input, reason: 'preflight-reconciliation' });
    if (containment.outcome?.disposition === 'not-observed')
      await host.adapter.contain({ ...input, reason: 'development-run-recovery' });
    effect = await host.journal.read(spawn.effectId, { required: true });
  }
  // Exercise the same provenance checks used after ordinary resume before changing Authority.
  const idle = resumed ? state : { ...state, status: 'ready', generation: state.generation + 1,
    leases: state.leases.map(l => l === lease ? { ...l, status: 'superseded' } : l),
    dispatches: state.dispatches.map(d => d === dispatch ? { ...d, status: 'superseded' } : d),
    features: state.features.map(f => f === feature ? { ...f, state: 'pending' } : f),
    events: [{ type: 'run.recovered', mode: 'ordinary-resume', epoch: state.epoch, generation: state.generation + 1,
      previous: { epoch: state.epoch, generation: state.generation } }],
  };
  const { changedFiles } = assessInterruptedWorkspace({ state: idle, before, after, effect });
  for (const path of changedFiles) assertFeatureFileAccess({ feature, policy: metadata.projectFilePolicy, path, workspaceRoot: projectRoot });
  verify((await captureWorkspace(projectRoot, { excluded: project.workspace.excluded ?? [] })).digest === after.digest,
    'The workspace changed while verifying the quarantined draft.');
  if (!resumed) state = (await kernel.recover(projectId, runId, { mode: 'ordinary-resume' },
    { expectedRevision, commandId })).state;
  state = await recoverInterruptedWorkspace({ state, project, authorityStore, evidenceStore,
    controlRoot, dataRoot, commandId: `${commandId}.draft` });
  const saved = await readInterruptedWorkspaceDraft({ state, evidenceStore, controlRoot, dataRoot });
  verify(saved?.dispatchId === dispatchId && saved.toSourceDigest === after.digest, 'The preserved draft source must match its verified snapshot.');
  return { runId, dispatchId, revision: state.revision, changedFiles: saved.changedFiles, acceptanceCredit: false, evidenceRef: saved.evidenceRef };
}
