import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { digestJson, sha256 } from '../common/canonical.mjs';
import { assert } from '../common/errors.mjs';
import { assertNoLinkPath } from '../common/paths.mjs';
import { captureWorkspace } from '../common/workspace-snapshot.mjs';
import { GateCache } from '../kernel/gate-cache.mjs';
import { createProcessGateExecutor } from '../platform/plugins/gate/process-gate.mjs';
import { DEFAULT_PROCESS_OUTPUTS } from '../platform/plugins/execution/managed-output.mjs';
import { executableAvailable, toolchainInputs } from '../platform/workflow/gates/project-gate-runner.mjs';
import { classifyFragmentedDeliveryHandoff } from '../flows/delivery-lifecycle/delivery-feedback.mjs';
import { assertVerificationReady, completeVerifiedDelivery } from '../platform/execution/delivery-verification-ready.mjs';
import { envelope } from '../platform/plugins/contracts.mjs';
import { fingerprintDeliveryPaths, fingerprintSealedFiles, inspectDeliveryPaths } from './delivery-paths.mjs';
import { assertDeliverySealsMatch, bindDeliverySeals, isDeliverySealFailure } from './delivery-sealed-inputs.mjs';
import { resolveVerificationInputs, assertVerificationBindingStable } from './verification-input-bindings.mjs';
import {processFailureRecovery} from './execution-fault.mjs';
import { bindDeliveryOutputPaths, logicalVerificationFailure, orderGeneratedChecks, outputCheckKey } from './delivery-output-bindings.mjs';
import { registeredVerificationOutputs } from './registered-verification-outputs.mjs';
import { createVerificationSnapshotWindow } from './verification-snapshot-window.mjs';
export { fingerprintDeliveryPaths } from './delivery-paths.mjs';

const manifest = { id: 'delivery-process-verification', kind: 'gate-executor', version: '1.0.0',
  capabilities: ['process', 'managed-outputs'], permissions: ['gate.execute'],
  execution: { outputs: DEFAULT_PROCESS_OUTPUTS, sandbox: { mode: 'optional' } } };

const checkRecipe = check => ({ id: `delivery-check-${digestJson(check)}`, command: check.command,
  cwd: check.cwd ?? '.', timeoutMs: check.timeoutMs ?? 0 });

/** Deterministic checks only. This runner cannot dispatch an Agent or implement code. */
export const executeDeliveryCheck = async ({ check: approvedCheck, workspaceRoot, excluded = [], dataRoot, controlRoot,
  evidenceStore, sourceContext = {}, forceFresh = false, onProgress = () => {},
  inputScope = null, pinnedInputBinding = null, executionPolicy = null,
  expectedSealedFiles = [], sealingPlanDigest = null, sealError = null, outputBinding = null, snapshotWindow = null }) => {
  const timingStarted = performance.now();
  assert(sealError || outputBinding || !(approvedCheck.outputGeneration || approvedCheck.generatedInputs),
    'DELIVERY_OUTPUT_BINDING_INVALID', 'The Host must resolve approved generation bindings before executing a check.');
  const inputBinding = await resolveVerificationInputs({ check: outputBinding?.check ?? approvedCheck, approvedCheck, workspaceRoot,
    deferGeneratedInputs: Boolean(sealError && !outputBinding),
    allowedPaths: inputScope?.allowedPaths ?? [], forbiddenPaths: inputScope?.forbiddenPaths ?? [], excluded,
    projectFilePolicy:inputScope?.projectFilePolicy,continuousExecution:executionPolicy });
  let bindingError = null;
  try { assertVerificationBindingStable(pinnedInputBinding, inputBinding); }
  catch (error) {
    if (error.code !== 'DELIVERY_INPUT_BINDING_DRIFT') throw error;
    bindingError = { code: error.code, message: error.message };
  }
  const check = inputBinding.effectiveCheck;
  expectedSealedFiles = [...expectedSealedFiles, ...(outputBinding?.verifiedInputs ?? [])];
  const recipe = checkRecipe(check);
  await inspectDeliveryPaths(workspaceRoot, check.outputs, onProgress);
  const before = snapshotWindow ? await snapshotWindow.before(workspaceRoot) : await captureWorkspace(workspaceRoot, { excluded });
  const rejectInput = async error => {
    const body = { kind: 'delivery-verification-receipt', version: '1.0', check: structuredClone(check),
      approvedCheck: structuredClone(approvedCheck), inputBinding, status: 'environment-failed', sourceDrift: false,
      sourceBefore: before.digest, sourceAfter: before.digest, cacheHit: false,
      executorReceipt: envelope(manifest, 'receipt', { operation: 'gate', gateId: recipe.id,
        status: 'environment-failed', exitCode: null, stdout: '', stderr: error.message, environmentError: error }) };
    onProgress({ phase: 'verification-input-missing', checkId: check.id, paths: inputBinding.missingInputs });
    const evidence = await evidenceStore.put(body, { ...sourceContext, sourceDigest: before.digest,
      mediaType: 'application/json', labels: ['delivery-verification'] });
    return { ...body, evidenceRef: evidence.ref };
  };
  if (sealError || bindingError || inputBinding.missingInputs.length) {
    return rejectInput(sealError ?? bindingError ?? { code: 'DELIVERY_VERIFICATION_INPUT_MISSING',
      message: `Required verification inputs are missing: ${inputBinding.missingInputs.join(', ')}` });
  }
  const newSealPaths = /^[a-f0-9]{64}$/.test(sealingPlanDigest ?? '') ? check.sealInputs ?? [] : [];
  const pinnedPaths = [...new Set([...newSealPaths, ...expectedSealedFiles.map(file => file.path)])];
  if (![...(approvedCheck.sealedInputs ?? []).flatMap(ref => ref.paths), ...(approvedCheck.sealInputs ?? [])]
    .every(path => check.inputs.includes(path) && pinnedPaths.includes(path))) {
    return rejectInput({ code: 'DELIVERY_SEALED_INPUT_UNAVAILABLE', message: 'A sealed verification input lacks its exact Host binding.' });
  }
  const inputPins = new Map(pinnedPaths.map(path => [path, null]));
  let inputDigest;
  try { inputDigest = await fingerprintDeliveryPaths(workspaceRoot, check.inputs, onProgress, inputPins); }
  catch (error) {
    if (!isDeliverySealFailure(error)) throw error;
    return rejectInput({ code: error.code, message: error.message });
  }
  if (pinnedPaths.some(path => !inputPins.get(path))) return rejectInput({ code: 'DELIVERY_SEALED_INPUT_UNAVAILABLE',
    message: 'Every sealed verification input must be an existing regular file.' });
  const substituted = expectedSealedFiles.find(file => inputPins.get(file.path) !== file.sha256);
  if (substituted) return rejectInput({ code: 'DELIVERY_SEALED_INPUT_MISMATCH',
    message: `Verification input differs from its accepted original seal: ${substituted.path}.` });
  const sealedFiles = newSealPaths.map(path => ({ path, sha256: inputPins.get(path) }));
  const outputDigest = await fingerprintDeliveryPaths(workspaceRoot, check.outputs, onProgress);
  const commandRoot = assertNoLinkPath(workspaceRoot, resolve(workspaceRoot, recipe.cwd), 'delivery check cwd');
  const executable = await executableAvailable(check.command[0], commandRoot);
  const tools = [];
  let toolError = null;
  for (const path of [...new Set([executable, ...(check.toolchainFiles ?? [])])].filter(Boolean)) {
    const absolute = resolve(workspaceRoot, path);
    try { tools.push([absolute, sha256(await readFile(absolute))]); }
    catch (error) { toolError = { code: error.code ?? 'TOOLCHAIN_UNAVAILABLE', message: `Required toolchain file is unavailable: ${absolute}` }; tools.push([absolute, null]); }
  }
  const toolchainDigest = digestJson({ tools, scripts: await toolchainInputs(recipe, commandRoot) });
  const environmentDigest = digestJson({ platform: process.platform, arch: process.arch, env: process.env });
  const key = { gateId: recipe.id, specDigest: digestJson({ check, approvedCheckDigest: inputBinding.approvedCheckDigest,
    bindings: inputBinding.bindings }), sourceDigest: inputDigest,
    artifactDigest: sourceContext.artifactDigest ?? null,
    policyDigest: digestJson({ projectId: sourceContext.projectId, workspaceRoot, declared: sourceContext.policyDigest ?? null }),
    toolchainDigest, environmentDigest, pluginDigest: digestJson(manifest) };
  const cache = new GateCache({ root: dataRoot, controlRoot });
  const reuse = check.cacheable && !sealedFiles.length && !expectedSealedFiles.length;
  const candidate = await cache.get(key, { forceFresh: forceFresh || !reuse || Boolean(toolError) });
  let receipt = null;
  let cacheOriginRef = null;
  let processStarted, processFinished;
  if (candidate.hit) {
    const origin = await evidenceStore.read(candidate.value.result.evidenceRefs[0]);
    const body = JSON.parse(origin.bytes.toString('utf8'));
    assert(body.kind === 'delivery-verification-receipt' && body.status === 'passed'
      && digestJson(body.key) === digestJson(key), 'DELIVERY_VERIFICATION_CACHE_INVALID', 'Verification reuse requires genuine matching Host evidence.');
    if (body.outputDigest === outputDigest) { receipt = body.executorReceipt; cacheOriginRef = origin.metadata.ref; }
  }
  if (toolError) receipt = envelope(manifest, 'receipt', { operation: 'gate', gateId: recipe.id,
    status: 'environment-failed', exitCode: null, stdout: '', stderr: toolError.message, environmentError: toolError });
  if (!receipt) {
    try { await assertDeliverySealsMatch(workspaceRoot, [...sealedFiles, ...expectedSealedFiles], onProgress); }
    catch (error) {
      if (!isDeliverySealFailure(error)) throw error;
      return rejectInput({ code: error.code, message: error.message });
    }
    const executor = createProcessGateExecutor({ manifest, workspaceRoot, temporaryRoot: `${dataRoot}/tmp/delivery-checks`, controlRoot, executionPolicy,
      allowlist: [{ ...recipe, executable: recipe.command[0], args: recipe.command.slice(1) }], onProgress });
    processStarted = performance.now();
    receipt = await executor.execute({ id: recipe.id, commandId: recipe.id, args: [], recipe, ...sourceContext });
    processFinished = performance.now();
  }
  const after = snapshotWindow ? await snapshotWindow.after(workspaceRoot) : await captureWorkspace(workspaceRoot, { excluded });
  const stable = before.digest === after.digest && inputDigest === await fingerprintDeliveryPaths(workspaceRoot, check.inputs, onProgress);
  const generated = outputBinding?.generatedOutput;
  const generatedDigests = generated ? new Map(generated.files.map(file => [file.path, null])) : null;
  const currentOutputDigest = await fingerprintDeliveryPaths(workspaceRoot, check.outputs, onProgress, generatedDigests);
  if (generated && receipt.payload.status === 'passed' && generated.files.some(file => !generatedDigests.get(file.path))) {
    receipt = envelope(manifest, 'receipt', { ...receipt.payload, status: 'failed',
      stderr: 'The approved producer did not publish every required proof file to its generated directory.' });
  }
  const body = { kind: 'delivery-verification-receipt', version: '1.0', check: structuredClone(check),
    approvedCheck: structuredClone(approvedCheck), inputBinding, key,
    status: stable ? receipt.payload.status : 'failed', sourceDrift: !stable,
    inputDigest, outputDigest: currentOutputDigest,
    ...(generated && receipt.payload.status === 'passed' && stable ? { generatedOutput: { ...generated,
      files: generated.files.map(file => ({ ...file, sha256: generatedDigests.get(file.path) })) } } : {}),
    ...(sealedFiles.length ? { sealedFiles, sealingPlanDigest } : {}),
    ...(expectedSealedFiles.length ? { verifiedSealedFiles: expectedSealedFiles } : {}),
    executorReceipt: receipt, cacheHit: Boolean(cacheOriginRef), cacheOriginRef,
    sourceBefore: before.digest, sourceAfter: after.digest,
    timing: { totalMs: Math.round(performance.now() - timingStarted),
      preflightMs: Math.round((processStarted ?? performance.now()) - timingStarted),
      processMs: Math.round((processFinished ?? 0) - (processStarted ?? 0)),
      postflightMs: Math.round(processFinished === undefined ? 0 : performance.now() - processFinished) } };
  if(body.status!=='passed')body.recovery={version:'verification-recovery/1',operation:processFailureRecovery(body)};
  const evidence = await evidenceStore.put(body, { ...sourceContext, sourceDigest: before.digest,
    mediaType: 'application/json', labels: ['delivery-verification'] });
  if (body.status === 'passed' && !body.cacheHit && reuse) await cache.put(key, { status: 'passed', evidenceRefs: [evidence.ref] });
  return { ...body, evidenceRef: evidence.ref };
};

export const verifyDeliveryBatchResult = async ({ state, feature, dispatch, result, workspaceRoot,
  project, evidenceStore, dataRoot, controlRoot, onProgress = () => {}, executeCheck = executeDeliveryCheck }) => {
  const batch = feature.metadata?.deliveryBatch;
  if (!batch) return { result, receipts: [] };
  const ready = result.status === 'verification-ready';
  if (ready) assertVerificationReady(result, feature);
  if (result.status !== 'completed' && !ready) {
    const classified = classifyFragmentedDeliveryHandoff(state, feature, result);
    return { result: classified, receipts: [], ...(classified !== result ? { nativeResult: result } : {}) };
  }
  assert(ready || digestJson([...(result.outputs?.implement?.value?.changedFiles ?? [])].sort()) === digestJson([...result.changedFiles].sort()),
    'DELIVERY_BATCH_OUTPUT_SOURCE_MISMATCH', 'Typed delivery output must report the same actual source delta as the managed result.');
  const context = dispatch.execution.implementationContinuation;
  const claims = new Map((result.checkpoints ?? []).map(item => [item.id, item]));
  assert(batch.obligationIds.every(id => claims.get(id)?.status === (ready ? 'implemented' : 'completed') && claims.get(id).evidence?.length),
    'DELIVERY_BATCH_ACCEPTANCE_INCOMPLETE', 'A completed batch requires evidence checkpoints for every assigned obligation.');
  const checks = [...batch.checks];
  const originalOwners = new Map(checks.map(check => [check, feature]));
  const sealOwners = new Map();
  if (batch.phase === 'convergence') {
    const owner = feature.metadata.deliveryOwnerProposal;
    const scopeIds = new Set(context.originalObligationIds);
    // Revalidate upstream proof at the current source. Unchanged, attested
    // inputs can reuse Host receipts; an actual repair invalidates dependents.
    const producers = state.features.filter(item => item.logicalRoot === feature.logicalRoot
      && item.metadata?.deliveryBatch && item.id !== feature.id && item.state === 'completed');
    for (const producer of producers) {
      for (const check of producer.metadata.deliveryBatch.checks) originalOwners.set(check, producer);
      for (const check of producer.metadata.deliveryBatch.checks.filter(check => check.sealInputs?.length)) {
        const digest = digestJson(check);
        assert(!sealOwners.has(digest), 'DELIVERY_SEALED_INPUT_UNAVAILABLE', 'An inherited sealing check must have one original producer.');
        sealOwners.set(digest, producer);
      }
      checks.unshift(...producer.metadata.deliveryBatch.checks);
    }
    const covered = new Set(checks.flatMap(check => check.covers));
    assert([...scopeIds].every(id => covered.has(id)), 'DELIVERY_BATCH_CONVERGENCE_COVERAGE',
      `Original proposal ${owner.id} still has obligations without current verification.`);
    assert([...scopeIds].every(id => covered.has(id)), 'DELIVERY_BATCH_CONVERGENCE_COVERAGE', 'Original acceptance cannot be replaced by child completion.');
  }
  const receipts = [];
  const uniqueChecks = [...new Map(checks.map(item => [digestJson(item), item])).values()];
  const effectiveCheck = registeredVerificationOutputs(state, project);
  const snapshotWindow = batch.verificationWindow?.version === 'verification-window/1'
    ? createVerificationSnapshotWindow({ workspaceRoot, excluded: project.workspace.excluded }) : null;
  const approvedByEffective = new Map(uniqueChecks.map(check => [effectiveCheck(check), check]));
  const byKey = new Map(uniqueChecks.map(check => [outputCheckKey(originalOwners.get(check), check), effectiveCheck(check)]));
  const approvedChecks = orderGeneratedChecks([...approvedByEffective.keys()], byKey).map(check => approvedByEffective.get(check));
  const generatedReceipts = new Map();
  for (const check of approvedChecks) {
    const outputs = [...feature.allowedPaths, ...(feature.metadata.verificationOutputPaths ?? []), ...(project.policy?.qualityVerificationOutputs ?? [])];
    assert(check.outputs.every(path => outputs.some(root => path === root || path.startsWith(`${root}/`))),
      'DELIVERY_CHECK_OUTPUT_SCOPE', 'Verification outputs require the current Feature or declared transient-output authority.');
    const inheritedFrom = sealOwners.get(digestJson(check));
    const effective = effectiveCheck(check);
    const pinnedInputBinding = context.workBatch?.verificationInputBindings?.find(item => item.approvedCheckDigest === digestJson(check));
    assert(pinnedInputBinding?.registeredOutputBindingDigest === (effective === check ? undefined : digestJson(effective)),
      'DELIVERY_OUTPUT_BINDING_DRIFT', 'Project output bindings changed after Dispatch; obtain a fresh binding.');
    let expectedSealedFiles = [], sealError = null, outputBinding = null;
    try {
      expectedSealedFiles = await bindDeliverySeals({ state, feature, check, inheritedFrom, evidenceStore });
      outputBinding = await bindDeliveryOutputPaths({ state, feature: originalOwners.get(check), check: effective,
        approvedCheck: check, effectiveCheck, project, workspaceRoot, evidenceStore, verified: generatedReceipts });
    }
    catch (error) {
      if (!isDeliverySealFailure(error) && error.code !== 'DELIVERY_GENERATED_INPUT_UNAVAILABLE') throw error;
      sealError = { code: error.code, message: error.message };
    }
    const receipt = await executeCheck({ check, workspaceRoot, excluded: project.workspace.excluded, snapshotWindow,
      expectedSealedFiles, sealError, outputBinding,
      sealingPlanDigest: check.sealInputs?.length && !inheritedFrom ? feature.metadata.deliveryPlanBinding?.planDigest : null,
      inputScope: { allowedPaths: feature.allowedPaths, forbiddenPaths: feature.forbiddenPaths,projectFilePolicy:state.metadata?.projectFilePolicy },
      pinnedInputBinding,
      evidenceStore, dataRoot, controlRoot, executionPolicy:state.metadata?.continuousExecution, forceFresh: batch.checks.includes(check) && batch.phase === 'convergence'
        ||Boolean(state.metadata?.dependencyRepairs?.some(r=>r.status==='pending'&&r.ownerFeatureId===feature.id
          &&(state.metadata.pendingDependencyRepairDrafts?.[r.id] || r.sourceDigest===dispatch.sourceDigest&&!result.changedFiles.length)
          ||r.revalidation?.some(x=>x.featureId===feature.id&&!x.verifiedSubmissionId))),
      onProgress: event => onProgress?.({ ...event, deliveryBatchId: batch.id, checkId: check.id }),
      sourceContext: { projectId: state.projectId, runId: state.runId, featureId: feature.id, dispatchId: dispatch.dispatchId,
        epoch: state.epoch, generation: state.generation, artifactDigest: state.artifactDigest, policyDigest: state.policyDigest } });
    receipts.push(receipt);
    if (receipt.status === 'passed' && receipt.generatedOutput)
      generatedReceipts.set(outputCheckKey(originalOwners.get(check), check), receipt);
    if (receipt.status !== 'passed') {
      const external = receipt.status === 'environment-failed' || receipt.status === 'budget-exceeded';
      const failedIds = new Set(receipt.check.covers);
      const failure = logicalVerificationFailure(receipt.executorReceipt.payload.stderr ?? '', outputBinding, check);
      const { verificationRequest: _request, ...failedResult } = result;
      return { receipts, nativeResult: result, result: { ...failedResult, status: 'blocked', outputs: {},
        summary: `Delivery ${batch.id} verification failed: ${check.id}. ${result.summary}`,
        failureClass: external ? 'environment' : 'implementation-incomplete',
        blocker: { kind: external ? 'environment' : 'implementation', summary: `Host check ${check.id}: ${receipt.status}. ${failure.slice(-1500)}`,
          resumeWhen: `Repair the observed check failure and complete batch ${batch.id}; proof: ${receipt.evidenceRef}` },
        checkpoints: (result.checkpoints ?? []).filter(item => !failedIds.has(item.id)),
        observations: [...(result.observations ?? []), `Host verification evidence: ${receipt.evidenceRef}`] } };
    }
  }
  return ready ? { result: completeVerifiedDelivery(result, feature, receipts, approvedChecks), receipts, nativeResult: result } : { result, receipts };
};
