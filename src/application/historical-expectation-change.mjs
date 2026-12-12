import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { digestJson, sha256, withoutKeys } from '../common/canonical.mjs';
import { continuousPolicy } from '../common/continuous-execution.mjs';
import { assert } from '../common/errors.mjs';
import { featureContractDigest } from '../common/interruption-contract.mjs';
import { assertNoLinkPath } from '../common/paths.mjs';
import { atomicWriteJson, readJson } from '../kernel/atomic-io.mjs';
import { submissionAttempt } from '../kernel/attempt-budget.mjs';
import { readVerifiedRegistrationHold } from '../kernel/verified-registration-hold.mjs';
import { readVerifiedRunRecord } from './authority-history-reader.mjs';

export const historicalExpectationSelector = args => args?.length === 1
  ? /^expectation:([a-f0-9]{64})$/.exec(args[0])?.[1] ?? null : null;

const must = (condition, message) => assert(condition, 'HISTORICAL_EXPECTATION_CHANGE_INVALID', message);
const idle = state => !state.metadata?.operatorStop?.requested
  && !state.decisions.some(item => item.action === 'freeze-execution' && item.decision === 'approved')
  && !state.leases.some(item => ['requested', 'active'].includes(item.status))
  && !state.dispatches.some(item => ['requested', 'assigned', 'bound'].includes(item.status));
const testFile = path => typeof path === 'string' && /(?:^|\/)tests\//.test(path);
const validationSource = (batch, path) => {
  const [check] = batch?.checks ?? [];
  return batch?.phase === 'development' && batch.checks.length === 1 && check.id === 'verify-source-handoff'
    && /(?:^|\/)scripts\/[^/]+\.py$/.test(path) && check.inputs?.includes(path)
    && check.command?.[1] === '-B' && check.command[2] === '-c' && check.command.slice(4).includes(path);
};
const originalInventory = (root, path) => assertNoLinkPath(root, resolve(root, path), 'historical assertion inventory');
const draftPath = (root, digest) => {
  must(/^[a-f0-9]{64}$/.test(digest), 'A complete expectation approval digest is required.');
  return assertNoLinkPath(root, resolve(root, 'operator-input', 'historical-expectations', `${digest}.json`));
};

/** Changes a test expectation on the existing public interface. The Plan and
 * executable check definitions stay immutable, and the original suite is retained. */
export const buildHistoricalExpectationChange = async ({ state, evidenceStore, input }) => {
  const feature = state.features.find(item => item.id === input.featureId);
  const original = state.submissions.findLast(item => item.featureId === input.featureId && !item.supersededAt);
  const review = state.decisions.findLast(item => item.kind === 'execution-intervention-assessment' && item.featureId === input.featureId);
  const diagnostic = state.submissions.find(item => item.submissionId === review?.reviewSubmissionId && !item.supersededAt);
  const diagnosticFeature = diagnostic && state.features.find(item => item.id === diagnostic.featureId);
  const value = diagnostic?.result?.outputs?.diagnosis?.value;
  const change = value?.contractReview?.materialChange;
  const batch = feature?.metadata?.deliveryBatch;
  must(continuousPolicy(state) && state.metadata?.commandIntent?.action === 'implement'
    && state.metadata.approvedPlan?.planDigest && state.metadata.approvedPlan.artifactDigest
    && idle(state) && feature?.state === 'blocked' && feature.metadata.stage === 'implementation'
    && batch?.phase === 'development' && batch.checks?.length === 1
    && batch.checks[0].id === 'verify-source-handoff'
    && original?.result?.status === 'blocked' && original.result.failureClass === 'scope-blocker'
    && original.submissionId === feature.submissionId,
  'The candidate requires an idle, blocked implementation batch with the original source handoff.');
  must(review?.decision === 'verified' && review.disposition === 'blocked'
    && review.sourceDigest === state.sourceDigest && review.sourceSubmissionId === original.submissionId
    && review.reviewSubmissionId === input.reviewSubmissionId && review.contractDigest === featureContractDigest(feature)
    && review.assessment?.contractReviewVerified === true && review.assessment.issues.length === 0
    && diagnosticFeature?.kind === 'execution-diagnostic' && diagnosticFeature.state === 'completed'
    && diagnostic.result.status === 'completed' && diagnostic.changedFiles.length === 0
    && diagnostic.inputSourceDigest === state.sourceDigest && diagnostic.outputSourceDigest === state.sourceDigest,
  'Only the latest, independently verified read-only diagnosis may supply an expectation change.');
  const recorded = await evidenceStore.read(review.evidenceRef);
  const proof = JSON.parse(recorded.bytes.toString('utf8'));
  must(recorded.metadata.projectId === state.projectId && recorded.metadata.runId === state.runId
    && recorded.metadata.featureId === diagnosticFeature.id && recorded.metadata.sourceDigest === state.sourceDigest
    && proof.reviewSubmissionId === diagnostic.submissionId && proof.reviewSubmissionDigest === diagnostic.submissionDigest
    && proof.sourceSubmissionId === original.submissionId && proof.sourceDigest === state.sourceDigest
    && proof.contractDigest === review.contractDigest
    && digestJson(withoutKeys(proof, ['reviewSubmissionId', 'reviewSubmissionDigest', 'sourceSubmissionId', 'sourceDigest', 'contractDigest'])) === digestJson(review.assessment),
  'The verified assessment record and its evidence bytes disagree.');
  const criteria = value?.contractReview?.criteria?.filter(item => item.applicability === 'contract-change');
  const actions = value?.resolutionActions ?? [];
  const questions = value?.remainingWork?.flatMap(item => item.unknowns) ?? [];
  must(value?.conclusion === 'contract-change' && change?.featureId === feature.id
    && criteria?.length === 1 && change.criterion === criteria[0].criterion
    && criteria[0].criterion === feature.acceptance[criteria[0].index]
    && actions.length >= 1 && actions.length <= 2 && actions.every(item => item.kind === 'blocked')
    && questions.length === actions.length && questions.every(item => item.classification === 'contract-change')
    && input.cases?.length === actions.length && new Set(input.cases.map(item => item.actionId)).size === actions.length
    && !review.assessment.boundaries.some(item => !['blocked', 'contract-change'].includes(item.classification)),
  'Only one acceptance criterion and up to two inventoried assertions may be reviewed by this route.');
  const own = path => feature.allowedPaths.includes(path) && batch.writePaths.includes(path)
    && !feature.forbiddenPaths.some(prefix => path === prefix || path.startsWith(`${prefix}/`));
  must(typeof input.inventoryPath === 'string' && input.inventoryPath.endsWith('.json')
    && own(input.inventoryPath) && change.evidencePaths.includes(input.inventoryPath),
  'The unchanged assertion inventory must be an exact approved path in the diagnostic evidence.');
  const root = state.metadata.workspace.root;
  const inventoryBytes = await readFile(originalInventory(root, input.inventoryPath));
  const inventoryDigest = sha256(inventoryBytes);
  must(value.evidence.some(item => item.path === input.inventoryPath && item.sha256 === inventoryDigest),
    'The historical assertion inventory changed after review.');
  const inventory = JSON.parse(inventoryBytes.toString('utf8'));
  must(inventory.status === 'original-baseline' && Array.isArray(inventory.files)
    && testFile(inventory.target?.path) && typeof inventory.target?.name === 'string'
    && criteria[0].evidencePaths.includes(inventory.target.path),
  'The original historical suite and Cargo target must be explicitly inventoried.');
  const suiteDigest = sha256(await readFile(originalInventory(root, inventory.target.path)));
  must(value.evidence.some(item => item.path === inventory.target.path && item.sha256 === suiteDigest),
    'The original historical suite registration changed after review.');
  const cases = [];
  for (const row of input.cases) {
    const action = actions.find(item => item.id === row.actionId);
    const question = questions.find(item => item.actionId === row.actionId);
    const file = inventory.files.find(item => item.path === row.path);
    const test = file?.functions?.find(item => item.name === row.test);
    const assertion = test?.assertions?.find(item => item.line === row.line);
    must(action && question && row.actionId.endsWith(`-line-${row.line}`)
      && assertion?.sourceLineSha256 === row.sourceLineSha256
      && testFile(row.path) && own(row.path) && change.evidencePaths.includes(row.path)
      && criteria[0].evidencePaths.includes(row.path)
      && /^[a-f0-9]{64}$/.test(row.sourceLineSha256),
    'Each change must match a unique diagnosed assertion in an owned original test file.');
    const bytes = await readFile(originalInventory(root, row.path));
    must(value.evidence.some(item => item.path === row.path && item.sha256 === sha256(bytes)),
      'The receiving test changed after review.');
    cases.push({ actionId: row.actionId, path: row.path, test: row.test, line: row.line,
      sourceLineSha256: row.sourceLineSha256, conflict: action.summary,
      expected: question.action, verify: question.verification });
  }
  must(new Set(cases.map(item => JSON.stringify([item.path, item.test, item.line]))).size === cases.length,
    'A historical assertion cannot be approved twice.');
  const candidate = {
    version: 'historical-expectation-change/1', projectId: state.projectId, originRunId: state.runId,
    target: state.metadata.commandIntent.target, workspaceRoot: root, planDigest: state.metadata.approvedPlan.planDigest,
    planArtifactDigest: state.metadata.approvedPlan.artifactDigest, sourceDigest: state.sourceDigest,
    featureId: feature.id, contractDigest: review.contractDigest, sourceSubmissionId: original.submissionId,
    reviewSubmissionId: diagnostic.submissionId, assessmentRef: review.evidenceRef, blockerDigest: digestJson(feature.blocker ?? null),
    criterionIndex: criteria[0].index, originalCriterion: change.criterion, revisedExpectation: change.change,
    inventoryPath: input.inventoryPath, inventoryDigest, targetTest: inventory.target, cases,
  };
  return { ...candidate, approvalDigest: digestJson(candidate) };
};

export const stageHistoricalExpectationChange = async ({ dataRoot, state, evidenceStore, input }) => {
  const candidate = await buildHistoricalExpectationChange({ state, evidenceStore, input });
  await atomicWriteJson(draftPath(dataRoot, candidate.approvalDigest), { input, candidate }, { root: dataRoot });
  return candidate;
};

export const readHistoricalExpectationChange = async ({ dataRoot, authorityStore, evidenceStore, state, approvalDigest }) => {
  const draft = await readJson(draftPath(dataRoot, approvalDigest), null);
  must(draft?.candidate?.approvalDigest === approvalDigest, 'No prepared expectation change matches this approval digest.');
  const origin = state.runId === draft.candidate.originRunId ? state
    : await readVerifiedRunRecord(authorityStore, state.projectId, draft.candidate.originRunId);
  const candidate = await buildHistoricalExpectationChange({ state: origin, evidenceStore, input: draft.input });
  must(digestJson(candidate) === digestJson(draft.candidate) && candidate.approvalDigest === approvalDigest
    && matchesCandidate(state, origin, candidate),
  'Expectation approval must match the unchanged original Run or its exact sealed successor.');
  return candidate;
};

const matchesCandidate = (state, origin, candidate) => {
  const feature = state.features.find(item => item.id === candidate.featureId);
  return idle(state) && state.projectId === candidate.projectId && state.metadata?.commandIntent?.action === 'implement'
    && state.metadata.commandIntent.target === candidate.target && state.metadata.workspace.root === candidate.workspaceRoot
    && state.metadata.approvedPlan?.planDigest === candidate.planDigest
    && state.metadata.approvedPlan?.artifactDigest === candidate.planArtifactDigest
    && state.sourceDigest === candidate.sourceDigest && feature?.state === 'blocked'
    && digestJson(feature.blocker ?? null) === candidate.blockerDigest
    && featureContractDigest(feature) === candidate.contractDigest
    && (state.runId === origin.runId || (origin.status === 'superseded'
      && origin.metadata.completionCarryover?.plan?.replacementRunId === state.runId
      && origin.metadata.completionCarryover.plan.carryoverDigest === state.metadata.completionCarryover?.carryoverDigest));
};

const ownerProtection = (state, feature, value) => {
  // Older assessments predate the typed field. Admit their already verified
  // private-supersession cases only under the specific approved protection.
  const review = value.contractReview;
  const typed = review.historicalReconciliation;
  const legacy = !typed && value.resolutionActions.every(action => /^private-supersession-line-\d+$/.test(action.id));
  if (typed?.kind !== 'privacy-noninterference' && !legacy) return null;
  const owners = (review.dependencyReviews ?? []).filter(row =>
    (!typed || row.ownerFeatureId === typed.ownerFeatureId)
    && /\b(?:prevent|must not)\b[^.]*\bprivate\b[^.]*\bleak(?:ing|age|s)?\b/i.test(row.criterion));
  if (owners.length !== 1) return null;
  const [row] = owners;
  const owner = state.features.find(item => item.id === row.ownerFeatureId);
  const submission = state.submissions.find(item => item.submissionId === row.ownerSubmissionId && !item.supersededAt);
  if (!feature.dependsOn.includes(row.ownerFeatureId) || owner?.state !== 'completed'
    || owner.submissionId !== row.ownerSubmissionId || !owner.acceptance.includes(row.criterion)
    || row.ownerDigest !== featureContractDigest(owner) || submission?.featureId !== owner.id
    || submission.result.status !== 'completed'
    || !value.resolutionActions.every(action => action.paths?.some(path => row.evidencePaths.includes(path)
      && owner.allowedPaths.includes(path) && value.evidence.some(item => item.path === path)))) return null;
  return { kind: 'privacy-noninterference', ownerFeatureId: owner.id, ownerSubmissionId: owner.submissionId,
    ownerContractDigest: row.ownerDigest, ownerSubmissionDigest: submission.submissionDigest, criterion: row.criterion };
};

const discoverCandidate = async ({ state, origin, evidenceStore, feature, review }) => {
  const original = origin.features.find(item => item.id === feature.id);
  const submission = origin.submissions.find(item => item.submissionId === review.reviewSubmissionId);
  const value = submission?.result?.outputs?.diagnosis?.value;
  const change = value?.contractReview?.materialChange;
  const actions = value?.resolutionActions;
  if (!change || !actions?.length || actions.length > 2 || !original || original.state !== 'blocked'
    || digestJson(feature.blocker ?? null) !== digestJson(original.blocker ?? null)
    || featureContractDigest(feature) !== review.contractDigest) return null;
  const protection = ownerProtection(origin, original, value);
  if (!protection) return null;
  const owner = state.features.find(item => item.id === protection.ownerFeatureId);
  if (owner?.state !== 'completed' || owner.submissionId !== protection.ownerSubmissionId
    || featureContractDigest(owner) !== protection.ownerContractDigest
    || !state.submissions.some(item => item.submissionId === owner.submissionId
      && item.submissionDigest === protection.ownerSubmissionDigest && !item.supersededAt)) return null;
  const inventoryPaths = change.evidencePaths.filter(path => path.endsWith('.json')
    && original.allowedPaths.includes(path) && original.metadata.deliveryBatch?.writePaths.includes(path));
  const candidates = [];
  for (const inventoryPath of inventoryPaths) {
    try {
      const inventory = await readJson(originalInventory(origin.metadata.workspace.root, inventoryPath), null);
      if (inventory?.status !== 'original-baseline' || !Array.isArray(inventory.files)) continue;
      const cases = actions.flatMap(action => {
        const line = Number(/-line-(\d+)$/.exec(action.id)?.[1]);
        const rows = inventory.files.filter(file => testFile(file.path) && change.evidencePaths.includes(file.path))
          .flatMap(file => (file.functions ?? []).flatMap(test => (test.assertions ?? [])
            .filter(assertion => assertion.line === line)
            .map(assertion => ({ actionId: action.id, path: file.path, test: test.name, line,
              sourceLineSha256: assertion.sourceLineSha256 }))));
        return rows.length === 1 ? rows : [];
      });
      if (cases.length !== actions.length) continue;
      const candidate = await buildHistoricalExpectationChange({ state: origin, evidenceStore,
        input: { featureId: feature.id, reviewSubmissionId: review.reviewSubmissionId, inventoryPath, cases } });
      if (!matchesCandidate(state, origin, candidate)) continue;
      const body = { ...withoutKeys(candidate, ['approvalDigest']), protection };
      candidates.push({ ...body, approvalDigest: digestJson(body) });
    } catch (error) {
      if (!['HISTORICAL_EXPECTATION_CHANGE_INVALID', 'ENOENT'].includes(error.code) && !(error instanceof SyntaxError)) throw error;
    }
  }
  return candidates.length === 1 ? candidates[0] : null;
};

export const findAutomaticHistoricalExpectation = async ({ state, authorityStore, evidenceStore }) => {
  if (!continuousPolicy(state) || state.metadata?.commandIntent?.action !== 'implement' || !idle(state)) return null;
  const blocked = state.features.filter(feature => feature.state === 'blocked'
    && feature.metadata?.deliveryBatch?.checks?.length === 1
    && feature.metadata.deliveryBatch.checks[0].id === 'verify-source-handoff'
    && !historicalExpectationApproval(state, feature.id)
    && !submissionAttempt(state, feature, state.submissions.findLast(item => item.featureId === feature.id))?.exhausted);
  if (!blocked.length) return null;
  const from = async origin => {
    for (const feature of blocked) {
      const review = origin.decisions.findLast(item => item.kind === 'execution-intervention-assessment' && item.featureId === feature.id);
      if (review?.actor !== 'harness' || review.decision !== 'verified' || review.disposition !== 'blocked'
        || review.sourceDigest !== state.sourceDigest || !review.assessment?.contractReviewVerified) continue;
      const candidate = await discoverCandidate({ state, origin, evidenceStore, feature, review });
      if (candidate) return candidate;
    }
    return null;
  };
  const current = await from(state);
  const carryover = state.metadata.completionCarryover;
  if (current || !carryover?.priorRunId || !carryover.carryoverDigest) return current;
  const origin = await readVerifiedRunRecord(authorityStore, state.projectId, carryover.priorRunId);
  return origin.sourceDigest === state.sourceDigest ? from(origin) : null;
};

export const historicalExpectationApproval = (state, featureId) => state.decisions.findLast(item =>
  item.kind === 'historical-expectation-approved' && item.featureId === featureId);

const loadAcceptedExpectation = async (state, feature, approval, evidenceStore) => {
  const proof = await evidenceStore.read(approval.evidenceRef);
  const candidate = JSON.parse(proof.bytes.toString('utf8'));
  must(proof.metadata.projectId === state.projectId && proof.metadata.runId === state.runId
    && proof.metadata.featureId === feature.id
    && (approval.decision === 'approved' || (approval.actor === 'harness' && approval.decision === 'verified' && candidate.protection))
    && candidate.approvalDigest === approval.approvalDigest
    && candidate.approvalDigest === digestJson(withoutKeys(candidate, ['approvalDigest']))
    && candidate.contractDigest === featureContractDigest(feature),
  'The approved expectation must bind its exact original Feature and sealed evidence.');
  return candidate;
};

const reopenReason = candidate => candidate.protection
  ? 'Reconcile the original historical test observations with the already approved privacy guarantee. Preserve the original suite, scope, production behavior and verification commands.'
  : `Approved historical assertion expectations: ${candidate.approvalDigest}. Preserve the original suite, scope and all original verification commands.`;

const reopenApprovedExpectation = async (state, kernel, commandId, candidate) =>
  (await kernel.reopenFeature(state.projectId, state.runId, {
    featureId: candidate.featureId, reason: reopenReason(candidate),
  }, { expectedRevision: state.revision, commandId: `${commandId}.expectation.reopen` })).state;

export const pendingHistoricalExpectation = state => state.decisions.findLast(item => item.kind === 'historical-expectation-approved'
  && state.features.some(feature => feature.id === item.featureId && feature.state === 'blocked'
    && feature.submissionId === item.sourceSubmissionId));

export const resumeRecordedHistoricalExpectation = async ({ state, evidenceStore, kernel, commandId, sourceSnapshot }) => {
  const record = pendingHistoricalExpectation(state);
  if (!record) return state;
  const feature = state.features.find(item => item.id === record.featureId);
  const candidate = await loadAcceptedExpectation(state, feature, record, evidenceStore);
  must(idle(state) && state.sourceDigest === candidate.sourceDigest && sourceSnapshot.digest === state.sourceDigest
    && digestJson(feature.blocker ?? null) === candidate.blockerDigest,
  'Recorded expectation approval may only resume its unchanged original blocker.');
  return reopenApprovedExpectation(state, kernel, commandId, candidate);
};

export const applyAutomaticHistoricalExpectation = async ({
  state, candidate, evidenceStore, kernel, commandId, sourceSnapshot, preview = false,
}) => {
  const { featureId, approvalDigest, inventoryPath } = candidate;
  const feature = state.features.find(item => item.id === featureId);
  must(candidate.protection && idle(state) && sourceSnapshot.digest === state.sourceDigest && state.sourceDigest === candidate.sourceDigest
    && feature?.state === 'blocked' && !historicalExpectationApproval(state, featureId)
    && digestJson(feature.blocker ?? null) === candidate.blockerDigest && featureContractDigest(feature) === candidate.contractDigest,
  'Historical test reconciliation requires its exact idle blocker and source.');
  const evidence = await evidenceStore.put(candidate, {
    projectId: state.projectId, runId: state.runId, featureId, sourceDigest: state.sourceDigest,
    epoch: state.epoch, generation: state.generation, mediaType: 'application/json', labels: ['historical-expectation-approved'],
  });
  const decision = { id: `historical-expectation/${approvalDigest}`, kind: 'historical-expectation-approved',
    actor: 'harness', decision: 'verified', featureId, approvalDigest, inventoryPath, targetPath: candidate.targetTest.path,
    sourceSubmissionId: feature.submissionId ?? candidate.sourceSubmissionId, evidenceRef: evidence.ref,
    evidenceRefs: [evidence.ref, candidate.assessmentRef], commandId };
  if (preview) {
    feature.state = 'pending';
    feature.reopenReason = reopenReason(candidate);
    delete feature.blocker;
    state.decisions.push(decision);
    return state;
  }
  const committed = await kernel.recordDecision(state.projectId, state.runId, decision,
    { expectedRevision: state.revision, commandId: `${commandId}.expectation.${approvalDigest}` });
  return reopenApprovedExpectation(committed.state, kernel, `${commandId}.${approvalDigest}`, candidate);
};

export const carryHistoricalExpectationDraft = async ({
  state, authorityStore, evidenceStore, kernel, commandId, preview = false,
}) => {
  const carryover = state.metadata?.completionCarryover;
  if (state.metadata?.commandIntent?.action !== 'implement' || !carryover?.priorRunId
    || state.decisions.some(item => item.kind === 'historical-expectation-approved')) return state;
  const origin = await readVerifiedRunRecord(authorityStore, state.projectId, carryover.priorRunId);
  const pin = origin.metadata?.completionCarryover?.plan;
  const claim = origin.metadata?.verifiedRegistrationHold;
  if (!claim || origin.status !== 'superseded' || pin?.replacementRunId !== state.runId
    || pin.carryoverDigest !== carryover.carryoverDigest || claim.toSourceDigest !== state.sourceDigest
    || origin.sourceDigest !== state.sourceDigest || !historicalExpectationApproval(origin, claim.featureId)) return state;
  const held = await readVerifiedRegistrationHold(origin, evidenceStore);
  if (!held.proof.historicalExpectationStopRef) return state;
  const feature = state.features.find(item => item.id === held.featureId && item.state === 'pending');
  const prior = origin.features.find(item => item.id === held.featureId);
  const approval = historicalExpectationApproval(origin, held.featureId);
  must(feature && prior && approval && featureContractDigest(feature) === featureContractDigest(prior),
    'The held historical draft must retain its entire original Feature contract.');
  const candidate = await loadAcceptedExpectation(origin, prior, approval, evidenceStore);
  must(candidate.protection && candidate.planDigest === state.metadata.approvedPlan?.planDigest
    && candidate.planArtifactDigest === state.metadata.approvedPlan.artifactDigest,
  'The verified interpretation must retain the same approved Plan.');
  const evidence = await evidenceStore.put(candidate, { projectId: state.projectId, runId: state.runId,
    featureId: feature.id, sourceDigest: state.sourceDigest, epoch: state.epoch, generation: state.generation,
    mediaType: 'application/json', labels: ['historical-expectation-approved'] });
  const decision = { id: approval.id, kind: approval.kind, actor: 'harness', decision: 'verified', featureId: feature.id,
    approvalDigest: candidate.approvalDigest, inventoryPath: candidate.inventoryPath, targetPath: candidate.targetTest.path,
    sourceSubmissionId: candidate.sourceSubmissionId, evidenceRef: evidence.ref,
    evidenceRefs: [evidence.ref, held.evidenceRef, candidate.assessmentRef], heldDraftRef: held.evidenceRef, commandId };
  if (preview) {
    state.decisions.push(decision);
    return state;
  }
  return (await kernel.recordDecision(state.projectId, state.runId, decision,
    { expectedRevision: state.revision, commandId: `${commandId}.expectation.carry-draft` })).state;
};

export const acceptHistoricalExpectationForCommand = async ({
  state, approval, dataRoot, authorityStore, evidenceStore, kernel, sourceSnapshot,
}) => {
  if (!approval) return state;
  must(sourceSnapshot.digest === state.sourceDigest, 'Workspace source changed before expectation approval.');
  const existing = state.decisions.find(item => item.id === `historical-expectation/${approval.approvalDigest}`);
  if (existing && state.features.find(item => item.id === existing.featureId)?.state !== 'blocked') return state;
  const candidate = await readHistoricalExpectationChange({
    dataRoot, authorityStore, evidenceStore, state, approvalDigest: approval.approvalDigest,
  });
  const { featureId, approvalDigest, inventoryPath } = candidate;
  must(!historicalExpectationApproval(state, featureId) || existing,
    'This Feature already has a distinct historical expectation approval.');
  if (!existing) {
    const evidence = await evidenceStore.put(candidate, {
      projectId: state.projectId, runId: state.runId, featureId, sourceDigest: state.sourceDigest,
      epoch: state.epoch, generation: state.generation, mediaType: 'application/json', labels: ['historical-expectation-approved'],
    });
    ({ state } = await kernel.recordDecision(state.projectId, state.runId, {
      id: `historical-expectation/${approvalDigest}`, kind: 'historical-expectation-approved',
      actor: 'human-user', decision: 'approved', featureId, approvalDigest, inventoryPath, targetPath: candidate.targetTest.path,
      sourceSubmissionId: candidate.sourceSubmissionId, evidenceRef: evidence.ref,
      evidenceRefs: [evidence.ref, candidate.assessmentRef], commandId: approval.commandId,
      userReference: approval.userReference,
    }, { expectedRevision: state.revision, commandId: `${approval.commandId}.expectation.approve` }));
  }
  return reopenApprovedExpectation(state, kernel, approval.commandId, candidate);
};

export const assertHistoricalExpectationPaths = (state, feature, changedFiles) => {
  const approval = historicalExpectationApproval(state, feature.id);
  if (!approval) return;
  const batch = feature.metadata.deliveryBatch;
  must(changedFiles.every(path => path !== approval.inventoryPath && path !== approval.targetPath
    && batch.writePaths.includes(path) && (testFile(path) || approval.actor === 'harness' && validationSource(batch, path))),
    'Historical reconciliation may change the approved test sources and declared source-handoff validation inputs. Preserve production source, the historical inventory, the suite entry and the original checks.');
};

export const historicalExpectationInputs = async ({ state, feature, evidenceStore }) => {
  if (!state.decisions.some(item => item.kind === 'historical-expectation-approved')) return [];
  const features = new Map(state.features.map(item => [item.id, item]));
  const ids = new Set([feature.id]);
  for (const id of ids) for (const parent of features.get(id)?.dependsOn ?? []) ids.add(parent);
  const result = [];
  for (const id of ids) {
    const approval = historicalExpectationApproval(state, id);
    if (!approval) continue;
    const candidate = await loadAcceptedExpectation(state, features.get(id), approval, evidenceStore);
    let draft;
    if (approval.heldDraftRef && feature.id === id) {
      const held = await evidenceStore.read(approval.heldDraftRef);
      const proof = JSON.parse(held.bytes);
      const checkpoint = await evidenceStore.read(proof.checkpointRef);
      draft = { changedFiles: proof.changedFiles, sourceDigest: proof.toSourceDigest, evidenceRef: approval.heldDraftRef,
        originalResult: JSON.parse(checkpoint.bytes).value.result };
    }
    result.push({ kind: 'approved-historical-expectation', evidenceRef: approval.evidenceRef, originRunId: state.runId,
      candidate, ...(draft ? { draft } : {}), completionCredit: false,
      instructions: 'Reconcile only these historical observations in the original public test suite. Test helpers and a validation source explicitly owned by this source-handoff batch may be adapted to preserve the new receiving map. Keep all assertion identities and historical evidence, every other criterion, the original checks and the production behavior.' });
  }
  return result;
};
