import test from 'node:test';
import assert from 'node:assert/strict';
import {writeFile,mkdir,unlink} from 'node:fs/promises';
import {resolve} from 'node:path';
import {makeFixture} from './test-support.mjs';
import {captureWorkspace} from '../src/common/workspace-snapshot.mjs';
import {applyConfiguredFileBoundary} from '../src/common/configured-file-boundary.mjs';
import {inspectPendingConfigurationRebase,readConfigurationSourceBridge} from '../src/application/development-configuration-rebase.mjs';
import { digestJson, sha256 } from '../src/common/canonical.mjs';
import { inspectRecoveredOutputBindingRetry, prepareVerificationOutputSourceRecovery, readVerificationOutputSourceRecovery,
  recordVerificationOutputSourceRecovery } from '../src/application/verification-output-source-recovery.mjs';
import { captureAmendmentBaselines, verifyAmendmentBaselines } from '../src/application/plan-amendment-baseline.mjs';
test('configuration-only rebase preserves scope and rejects source or authority expansion',async t=>{
 const f=await makeFixture();t.after(f.cleanup);
 const boundary={version:'project-boundary/1',sourceRoots:['engine'],sharedPaths:[],artifactRoots:['.local'],protectedPaths:[]};
 const old={schemaVersion:'1.0',project:{input:{id:'project'}}};
 const file=resolve(f.workspace,'harness.json');await writeFile(file,JSON.stringify(old));
 const snapshot=await captureWorkspace(f.workspace);
 const project={workspace:{root:f.workspace},policy:applyConfiguredFileBoundary({policy:{}},boundary).policy};
 const prior={status:'superseded',features:[],projectId:f.projectId,runId:'config',epoch:1,generation:1,sourceDigest:snapshot.digest,authorityDigest:'pinned'};
 const record=await f.harness.evidenceStore.put({snapshot,config:old,policy:project.policy.projectFilePolicy,artifactRoots:['.local'],priorAuthorityDigest:'pinned'},
 {projectId:f.projectId,runId:'config',epoch:1,generation:1,sourceDigest:snapshot.digest,mediaType:'application/json'});
 const current={...old,schemaVersion:'1.1',project:{...old.project,fileBoundary:boundary}};
 await writeFile(file,JSON.stringify(current));
 const input={prior,project,evidenceStore:f.harness.evidenceStore,baselineRef:record.ref};
 const claim=await inspectPendingConfigurationRebase(input);
 assert.equal(claim.acceptanceCredit,false);
 const origin={...prior,sourceDigest:claim.toSourceDigest,metadata:{configurationRebase:claim}};
 const bridgeInput={origin,evidenceStore:f.harness.evidenceStore,currentSnapshot:await captureWorkspace(f.workspace),workspaceRoot:f.workspace,projectFilePolicy:project.policy.projectFilePolicy};
 assert.equal((await readConfigurationSourceBridge(bridgeInput)).fromSourceDigest,snapshot.digest);
 await assert.rejects(readConfigurationSourceBridge({...bridgeInput,currentSnapshot:{digest:'forged'}}),{code:'CONFIGURATION_REBASE_INVALID'});
 await writeFile(resolve(f.workspace,'unrelated.rs'),'changed');
 await assert.rejects(inspectPendingConfigurationRebase(input),{code:'CONFIGURATION_REBASE_INVALID'});
 await unlink(resolve(f.workspace,'unrelated.rs'));
 await writeFile(file,JSON.stringify({...current,project:{...current.project,fileBoundary:{...boundary,sourceRoots:['engine','other']}}}));
 await assert.rejects(inspectPendingConfigurationRebase(input),{code:'CONFIGURATION_REBASE_INVALID'});
});

for (const mode of ['initial', 'append', 'configuration-only']) test(`verification output recovery validates the exact ${mode} delta`, async t => {
  const append = mode !== 'initial';
  const configurationOnly = mode === 'configuration-only';
  const f = await makeFixture();
  t.after(f.cleanup);
  const configPath = resolve(f.workspace, 'harness.json');
  const adapterPath = resolve(f.workspace, 'verify.mjs');
  const check = { id: 'compile', cacheable: false, inputs: ['verify.mjs'], outputs: ['target/old/proof.json'],
    command: ['node', 'verify.mjs', '--proof=target/old/proof.json'] };
  const checkDigest = digestJson(check);
  const priorBindings = { version: 'verification-output-bindings/1', checks: append ? [{ approvedCheckDigest: 'b'.repeat(64),
    outputGeneration: { root: 'target/earlier', directory: 'target/earlier-generations', files: ['target/earlier/proof.json'] } }] : [] };
  const verificationOutputBindings = { ...priorBindings, checks: [...priorBindings.checks, { approvedCheckDigest: checkDigest,
    outputGeneration: { root: 'target/old', directory: 'target/generations', files: check.outputs } }] };
  const projectFilePolicy = { mode: 'project-owned', roots: ['verify.mjs'], artifactRoots: ['target'], protectedPaths: [] };
  const project = { id: f.projectId, workspace: { root: f.workspace }, policy: { verificationOutputBindings, projectFilePolicy } };
  const beforeConfig = JSON.stringify({ project: { input: append ? { verificationOutputBindings: priorBindings } : {} } });
  const afterConfig = JSON.stringify({ project: { input: { verificationOutputBindings } } });
  await writeFile(configPath, beforeConfig);
  await writeFile(adapterPath, 'old');
  const before = await captureWorkspace(f.workspace);
  const { evidenceStore } = f.harness;
  const identity = { projectId: f.projectId, runId: 'run', epoch: 1, generation: 1, sourceDigest: before.digest };
  const original = await evidenceStore.put(before, { ...identity, labels: ['workspace-snapshot'] });
  const diagnostic = await evidenceStore.put({}, { ...identity, labels: ['interruption-assessment'] });
  const state = { ...identity, status: 'ready', authorityDigest: 'pinned', artifactDigest: 'a'.repeat(64), revision: 1, leases: [], evidenceRefs: [], events: [],
    metadata: { workspace: { root: f.workspace }, commandIntent: { action: 'implement' }, projectFilePolicy },
    dispatches: [{ status: 'committed', epoch: 1, generation: 1, sourceDigest: before.digest, sourceSnapshotRef: original.ref }],
    features: [{ id: 'compile', logicalRoot: 'compile', state: 'blocked', submissionId: 'submission', dependsOn: [], allowedPaths: ['verify.mjs'], forbiddenPaths: [],
      metadata: { deliveryBatch: { checks: [check] } } }],
    decisions: [{ kind: 'execution-intervention-assessment', evidenceRef: diagnostic.ref, sourceDigest: before.digest,
      featureId: 'compile', sourceSubmissionId: 'submission', disposition: 'blocked',
      assessment: { issues: [], boundaries: [{ classification: 'contract-change' }] } }] };
  const submission = { featureId: 'compile', submissionId: 'submission', result: { status: 'blocked' } };
  state.submissions = [{ ...submission, submissionDigest: digestJson(submission) }];
  if (append) {
    const typedPlan = { proposedFeatures: [] };
    const approval = { runId: 'plan', planDigest: 'c'.repeat(64), artifactDigest: 'd'.repeat(64), typedPlan };
    const rebase = { version: 'approved-output-binding-rebase/1', projectId: project.id, planRunId: approval.runId,
      planDigest: approval.planDigest, artifactDigest: approval.artifactDigest, typedPlanDigest: digestJson(typedPlan),
      registeredBindingsDigest: digestJson(priorBindings), mappings: [] };
    state.metadata.approvedPlan = { ...approval, verificationOutputBindingRebase: { ...rebase, rebaseDigest: digestJson(rebase) } };
  }
  await writeFile(configPath, afterConfig);
  if (!append) await writeFile(adapterPath, 'new');
  const request = { kind: 'verification-output-source-recovery', version: '1.0', expectedRevision: state.revision,
    authorityDigest: state.authorityDigest, sourceDigest: state.sourceDigest, featureId: 'compile', checkDigest,
    assessmentRef: diagnostic.ref, beforeConfig, files: [
      { path: 'harness.json', beforeSha256: sha256(beforeConfig), afterSha256: sha256(afterConfig) },
      ...(append ? [] : [{ path: 'verify.mjs', beforeSha256: sha256('old'), afterSha256: sha256('new') }]),
    ] };
  const authorization = configurationOnly ? { configurationBinding: { projectId: state.projectId,
    artifactDigest: state.artifactDigest, workspaceRoot: f.workspace, configDigest: sha256(afterConfig) } }
    : { receipt: { level: 'H3', receiptDigest: 'patch', affectedRuns: [identityWithDigest(state)] } };
  const context = { state, project, ...authorization, request, evidenceStore };
  const proof = await prepareVerificationOutputSourceRecovery(context);
  assert.equal(proof.acceptanceCredit, false);
  const advanced = await recordVerificationOutputSourceRecovery({ proof, state, evidenceStore, commandId: 'maintain',
    authorityStore: { transact: async (_project, _run, command, apply) => {
      assert.equal(command.expectedRevision, state.revision);
      const next = structuredClone(state);
      apply(next);
      return { state: next };
    } } });
  const bridge = await readVerificationOutputSourceRecovery(advanced, evidenceStore);
  if (configurationOnly) {
    assert.equal(proof.patchReceiptDigest, null);
    assert.match(bridge.configurationReceiptDigest, /^[a-f0-9]{64}$/u);
    await assert.rejects(prepareVerificationOutputSourceRecovery({ ...context, configurationBinding: undefined }),
      { code: 'VERIFICATION_OUTPUT_SOURCE_RECOVERY_INVALID' });
    await assert.rejects(prepareVerificationOutputSourceRecovery({ ...context,
      configurationBinding: { ...context.configurationBinding, artifactDigest: 'b'.repeat(64) } }),
    { code: 'VERIFICATION_OUTPUT_SOURCE_RECOVERY_INVALID' });
  }
  assert.equal(bridge.fromSourceDigest, before.digest);
  assert.equal(bridge.toSourceDigest, (await captureWorkspace(f.workspace)).digest);
  assert.deepEqual(advanced.features, state.features);
  assert.deepEqual(advanced.submissions, state.submissions);
  const rejected = { code: 'VERIFICATION_OUTPUT_SOURCE_RECOVERY_INVALID' };
  const prior = structuredClone(advanced);
  prior.status = 'superseded';
  Object.assign(prior.metadata, { supersededByRunId: 'replacement', supersedePlanDigest: 'replacement-plan',
    completionCarryover: { plan: { carryoverDigest: 'carryover' } } });
  const replacement = structuredClone(advanced);
  Object.assign(replacement, { runId: 'replacement', dispatches: [], events: [], attempts: { 'compile:blocked': { exhausted: false } } });
  Object.assign(replacement.metadata, { lifecyclePlanDigest: 'replacement-plan', completionCarryover: {
    priorRunId: prior.runId, priorAuthorityDigest: prior.authorityDigest, carryoverDigest: 'carryover' } });
  if (append) {
    const { rebaseDigest: _old, ...rebase } = replacement.metadata.approvedPlan.verificationOutputBindingRebase;
    rebase.registeredBindingsDigest = digestJson(verificationOutputBindings);
    replacement.metadata.approvedPlan.verificationOutputBindingRebase = { ...rebase, rebaseDigest: digestJson(rebase) };
  }
  const retryInput = { state: replacement, project, evidenceStore, authorityStore: { read: async () => prior } };
  const retry = await inspectRecoveredOutputBindingRetry(retryInput);
  assert.equal(retry.featureId, 'compile');
  assert.equal(replacement.features[0].state, 'blocked');
  assert.equal(await inspectRecoveredOutputBindingRetry({ ...retryInput, state: { ...replacement,
    events: [{ type: 'feature.reopened', ...retry }] } }), null);
  assert.equal(await inspectRecoveredOutputBindingRetry({ ...retryInput, state: { ...replacement,
    attempts: { 'compile:blocked': { exhausted: true } } } }), null);
  assert.equal(await inspectRecoveredOutputBindingRetry({ ...retryInput, state: { ...replacement,
    sourceDigest: 'changed' } }), null);
  if (append) {
    assert.deepEqual(advanced.metadata.approvedPlan, state.metadata.approvedPlan);
    for (const mutate of [
      bindings => { bindings.checks[0].outputGeneration.directory = 'target/moved'; },
      bindings => { bindings.checks.reverse(); },
      bindings => { bindings.checks.at(-1).approvedCheckDigest = 'e'.repeat(64); },
      bindings => { bindings.checks.at(-1).inputOptions = []; },
    ]) {
      const changedBindings = structuredClone(verificationOutputBindings);
      mutate(changedBindings);
      const changedConfig = JSON.stringify({ project: { input: { verificationOutputBindings: changedBindings } } });
      await writeFile(configPath, changedConfig);
      await assert.rejects(prepareVerificationOutputSourceRecovery({ ...context,
        project: { ...project, policy: { ...project.policy, verificationOutputBindings: changedBindings } },
        request: { ...request, files: [{ ...request.files[0], afterSha256: sha256(changedConfig) }] } }), rejected);
    }
    await writeFile(configPath, afterConfig);
  }
  await assert.rejects(readVerificationOutputSourceRecovery({ ...advanced, events: [] }, evidenceStore), rejected);
  await assert.rejects(prepareVerificationOutputSourceRecovery({ ...context, request: { ...request, expectedRevision: 2 } }), rejected);
  await writeFile(resolve(f.workspace, 'unrelated.rs'), 'changed');
  await assert.rejects(prepareVerificationOutputSourceRecovery(context), rejected);
});

function identityWithDigest({ runId, authorityDigest, sourceDigest }) {
  return { runId, authorityDigest, sourceDigest };
}

test('reader repair recovery preserves configuration and authenticates only diagnosed check inputs', async t => {
  const f = await makeFixture(); t.after(f.cleanup);
  const beforeConfig = JSON.stringify({ project: { input: {} } });
  await writeFile(resolve(f.workspace, 'harness.json'), beforeConfig);
  await writeFile(resolve(f.workspace, 'reader.mjs'), 'old');
  const before = await captureWorkspace(f.workspace);
  const evidenceStore = f.harness.evidenceStore;
  const identity = { projectId: f.projectId, runId: 'run', epoch: 1, generation: 1, sourceDigest: before.digest };
  const snapshot = await evidenceStore.put(before, { ...identity, labels: ['workspace-snapshot'] });
  const diagnostic = await evidenceStore.put({}, { ...identity, labels: ['interruption-assessment'] });
  const check = { id: 'compile', cacheable: false, inputs: ['reader.mjs'], outputs: ['target/proof.json'], command: ['node', 'reader.mjs'] };
  const projectFilePolicy = { mode: 'project-owned', roots: ['reader.mjs'], artifactRoots: ['target'], protectedPaths: [] };
  const feature = { id: 'producer', state: 'blocked', dependsOn: ['reader-owner'], allowedPaths: ['reader.mjs'], forbiddenPaths: [],
    metadata: { deliveryBatch: { checks: [check] } } };
  const blocked = { featureId: feature.id, submissionId: 'blocked', result: { status: 'blocked' } };
  const review = { featureId: 'diagnostic', submissionId: 'review', changedFiles: [], result: { status: 'completed', outputs: {
    diagnosis: { value: { sourceSubmissionId: blocked.submissionId, repairPaths: ['reader.mjs'],
      evidence: [{ path: 'reader.mjs', sha256: sha256('old') }],
      resolutionActions: [{ paths: ['reader.mjs'], ownerFeatureId: 'reader-owner' }] } },
  } } };
  const assessment = { kind: 'execution-intervention-assessment', evidenceRef: diagnostic.ref, sourceDigest: before.digest,
    featureId: feature.id, sourceSubmissionId: blocked.submissionId, reviewSubmissionId: review.submissionId,
    disposition: 'blocked', assessment: { issues: [], boundaries: [{ classification: 'contract-change' }] } };
  const state = { ...identity, status: 'ready', authorityDigest: 'pinned', revision: 1, leases: [], events: [], evidenceRefs: [],
    metadata: { workspace: { root: f.workspace }, commandIntent: { action: 'implement' }, projectFilePolicy,
      dependencyRepairs: [{ id: 'repair', status: 'pending', ownerFeatureId: feature.id }] },
    dispatches: [{ epoch: 1, generation: 1, sourceDigest: before.digest, sourceSnapshotRef: snapshot.ref }],
    features: [feature, { id: 'reader-owner', state: 'completed' }], decisions: [assessment],
    submissions: [{ ...blocked, submissionDigest: digestJson(blocked) }, review] };
  await writeFile(resolve(f.workspace, 'reader.mjs'), 'new');
  const request = { kind: 'verification-reader-source-recovery', version: '1.0', expectedRevision: 1,
    authorityDigest: state.authorityDigest, sourceDigest: state.sourceDigest, featureId: feature.id,
    checkDigest: digestJson(check), assessmentRef: diagnostic.ref, beforeConfig,
    files: [{ path: 'reader.mjs', beforeSha256: sha256('old'), afterSha256: sha256('new') }] };
  const context = { state, project: { workspace: { root: f.workspace }, policy: { projectFilePolicy } },
    receipt: { level: 'H3', receiptDigest: 'patch', affectedRuns: [identityWithDigest(state)] }, request, evidenceStore };
  const proof = await prepareVerificationOutputSourceRecovery(context);
  assert.equal(proof.acceptanceCredit, false);
  assert.equal(proof.repairMode, request.kind);
  const advanced = await recordVerificationOutputSourceRecovery({ proof, state, evidenceStore, commandId: 'repair',
    authorityStore: { transact: async (_p, _r, command, apply) => {
      assert.equal(command.expectedRevision, state.revision);
      const next = structuredClone(state); apply(next); return { state: next };
    } } });
  assert.equal((await readVerificationOutputSourceRecovery(advanced, evidenceStore)).toSourceDigest, proof.toSourceDigest);
  assert.deepEqual(advanced.features, state.features);
  const current = await captureWorkspace(f.workspace);
  const revision = { affectedImplementationRuns: [{ runId: advanced.runId }], amendmentScope: {
    artifactRoot: 'docs/amend', baselineCompatibilityPaths: [] } };
  const baselines = await captureAmendmentBaselines({ states: [advanced], revision, snapshot: current, evidenceStore, project: {} });
  assert.equal(baselines[0].snapshotKind, 'verification-source-recovery');
  revision.implementationBaselines = baselines;
  const retired = { ...advanced, status: 'superseded', metadata: { ...advanced.metadata,
    supersededByRunId: 'amend', supersedePlanDigest: 'new-plan' } };
  const inherited = await verifyAmendmentBaselines({ planRun: { projectId: advanced.projectId, runId: 'amend',
    metadata: { planRevision: revision, lifecyclePlanDigest: 'new-plan' } },
  typedPlan: { amendment: { documentBindings: [] } }, snapshot: current, evidenceStore,
  authorityStore: { read: async () => retired } });
  assert.deepEqual(inherited.completedProposalIds, []);
  const rejected = { code: 'VERIFICATION_OUTPUT_SOURCE_RECOVERY_INVALID' };
  for (const mutate of [
    copy => { copy.state.metadata.dependencyRepairs = []; },
    copy => { copy.state.features[0].dependsOn = []; },
    copy => { copy.state.submissions[1].result.outputs.diagnosis.value.evidence[0].sha256 = 'forged'; },
    copy => { copy.request.files[0].afterSha256 = sha256('forged'); },
  ]) {
    const copy = structuredClone({ state, request }); mutate(copy);
    await assert.rejects(prepareVerificationOutputSourceRecovery({ ...context, ...copy }), rejected);
  }
  await writeFile(resolve(f.workspace, 'harness.json'), beforeConfig + '\n');
  await assert.rejects(prepareVerificationOutputSourceRecovery(context), rejected);
});
