import { assert } from '../common/errors.mjs';
import { digestJson, withoutKeys } from '../common/canonical.mjs';
import { rejectedAmendmentDraftEvidence, diagnosedAmendmentScopeEvidence, incompleteAmendmentDraft, returnedAmendmentDraft } from './plan-amendment-retry.mjs';
import { capacityBlockedAmendmentDraft, interruptedAmendmentPlanningDraft, interruptedAmendmentReviewDraft,
  interruptedLeasedAmendmentDraft } from './development-amendment-review-recovery.mjs';
import { diffWorkspaceSnapshots } from '../common/workspace-snapshot.mjs';
import { assessPlanArchiveSourceCompatibility, planArchivePath } from './plan-archive.mjs';
import { VISIBLE_HOST_PROVIDERS } from './visible-host-effect-journal.mjs';

const within = (root, path) => path === root || path.startsWith(`${root}/`);

const invalidDraft = 'PLAN_AMENDMENT_DRAFT_ARTIFACT_INVALID';

const verifyNativeDiagnosticFailure = (draft, dispatch, value) => {
  const receipt = value.runtimeEvidence?.hostTerminalFailure;
  const observed = value.runtimeEvidence?.hostResultReceipt;
  const lease = draft.leases.find(row => row.dispatchId === dispatch.dispatchId && row.status === 'committed');
  return Boolean(lease && receipt?.kind === 'host-terminal-failure-receipt' && receipt.version === '1.0'
    && receipt.receiptDigest === digestJson(withoutKeys(receipt, ['receiptDigest']))
    && receipt.agentId === lease.agentId && receipt.dispatchId === dispatch.dispatchId
    && receipt.packetDigest === dispatch.packetDigest && receipt.promptDigest === lease.runtimeReceipt?.prompt?.promptDigest
    && receipt.resultContractDigest === dispatch.execution?.result?.contractDigest
    && receipt.code === value.result.blocker.code && receipt.resultDigest === digestJson(value.result)
    && VISIBLE_HOST_PROVIDERS.includes(observed?.provider) && observed.operation === 'result'
    && observed.agentId === receipt.agentId && observed.dispatchId === receipt.dispatchId
    && observed.terminalFailureDigest === receipt.receiptDigest && observed.resultDigest === receipt.resultDigest
    && observed.observationRequestDigest === receipt.observationRequestDigest);
};

const verifySubmissionArtifacts = async ({ draft, submission, dispatch, snapshot, output, evidenceStore }) => {
  const records = await Promise.all(submission.evidenceRefs.map(ref => evidenceStore.read(ref)));
  assert(records.some(record => {
    const payload = JSON.parse(record.bytes.toString('utf8'));
    return record.metadata.projectId === draft.projectId && record.metadata.runId === draft.runId
      && record.metadata.dispatchId === submission.dispatchId && record.metadata.featureId === submission.featureId
      && record.metadata.sourceDigest === submission.inputSourceDigest
      && payload.inputSourceDigest === submission.inputSourceDigest && payload.outputSourceDigest === submission.outputSourceDigest
      && payload.sourceSnapshotRef === dispatch.sourceSnapshotRef && digestJson(payload.result) === digestJson(submission.result);
  }), invalidDraft, 'Draft artifact requires the original Submission Evidence and source commitment.');
  const source = await evidenceStore.read(dispatch.sourceSnapshotRef);
  const before = JSON.parse(source.bytes.toString('utf8'));
  assert(source.metadata.projectId === draft.projectId && source.metadata.runId === draft.runId
    && source.metadata.sourceDigest === submission.inputSourceDigest
    && before.root === snapshot.root && before.digest === submission.inputSourceDigest && digestJson(before.files) === before.digest,
  invalidDraft, 'Draft input snapshot does not bind its immutable source.');
  const reconstructed = new Map(before.files.map(file => [file.path, file]));
  for (const path of submission.changedFiles) {
    if (output.has(path)) reconstructed.set(path, output.get(path));
    else reconstructed.delete(path);
  }
  const files = [...reconstructed.values()].sort((a, b) => a.path.localeCompare(b.path));
  assert(digestJson(files) === submission.outputSourceDigest,
    'PLAN_AMENDMENT_DRAFT_ARTIFACT_CHANGED', 'Draft artifact bytes differ from the committed output snapshot.',
    { runId: draft.runId, submissionId: submission.submissionId });
};

const readHistoricalOutput = async ({ draft, submission, nextDispatch, snapshot, evidenceStore }) => {
  const nextInput = await evidenceStore.read(nextDispatch.sourceSnapshotRef);
  const next = JSON.parse(nextInput.bytes.toString('utf8'));
  assert(nextInput.metadata.projectId === draft.projectId && nextInput.metadata.runId === draft.runId
    && nextInput.metadata.sourceDigest === submission.outputSourceDigest && next.root === snapshot.root
    && next.digest === submission.outputSourceDigest && digestJson(next.files) === next.digest,
  invalidDraft, 'A historical output must bind the next planning Dispatch input.');
  return new Map(next.files.map(file => [file.path, file]));
};

export const verifyLeasedPlanningHistory = async ({ state, history, snapshot, evidenceStore }) => {
  const lastOutput = new Map(snapshot.files.map(file => [file.path, file]));
  for (const [index, submission] of history.entries()) {
    const dispatch = state.dispatches.find(item => item.dispatchId === submission.dispatchId);
    const next = history[index + 1];
    const output = next ? await readHistoricalOutput({ draft: state, submission,
      nextDispatch: state.dispatches.find(item => item.dispatchId === next.dispatchId), snapshot, evidenceStore }) : lastOutput;
    await verifySubmissionArtifacts({ draft: state, submission, dispatch, snapshot, output, evidenceStore });
  }
};

const verifyReturnedAmendmentHistory = async ({ draft, review, snapshot, evidenceStore, artifactRoot }) => {
  const carried = new Set(draft.metadata.attemptCarryover?.submissionIds ?? []);
  const rows = draft.submissions.filter(row => !row.supersededAt && !carried.has(row.submissionId)
    && (row.changedFiles?.length || row === review));
  const verified = new Set();
  assert(rows.at(-1) === review && review.inputSourceDigest === draft.sourceDigest
    && review.outputSourceDigest === draft.sourceDigest && review.changedFiles.length === 0,
  invalidDraft, 'Returned amendment must bind its last read-only review and reviewed source.');
  for (const [index, submission] of rows.entries()) {
    const dispatch = draft.dispatches.find(row => row.dispatchId === submission.dispatchId);
    const feature = dispatch?.featureSnapshot;
    const isReview = submission === review;
    assert(dispatch?.status === 'committed' && dispatch.submissionId === submission.submissionId
      && dispatch.sourceSnapshotRef && submission.evidenceRefs?.length
      && submission.submissionDigest === digestJson(withoutKeys(submission, ['submissionDigest']))
      && feature?.metadata?.stage === (isReview ? 'plan-review' : 'version-planning')
      && (!isReview || feature.metadata.sourcePolicy === 'read-only' && feature.allowedPaths.length === 0)
      && submission.changedFiles.every(path => path.startsWith(`${artifactRoot}/`)
        && feature.allowedPaths.some(root => within(root, path)) && !feature.forbiddenPaths.some(root => within(root, path))),
    invalidDraft, 'Returned amendment requires exact scoped planning and read-only review Evidence.');
    const next = rows[index + 1];
    const output = next ? await readHistoricalOutput({ draft, submission, snapshot, evidenceStore,
      nextDispatch: draft.dispatches.find(row => row.dispatchId === next.dispatchId) }) : new Map();
    await verifySubmissionArtifacts({ draft, submission, dispatch, snapshot, output, evidenceStore });
    for (const path of submission.changedFiles) verified.add(path);
  }
  const reviewDispatch = draft.dispatches.find(row => row.dispatchId === review.dispatchId);
  const reviewed = await readHistoricalOutput({ draft, submission: review, nextDispatch: reviewDispatch, snapshot, evidenceStore });
  const current = new Map(snapshot.files.map(row => [row.path, row]));
  assert([...verified].every(path => digestJson(current.get(path) ?? null) === digestJson(reviewed.get(path) ?? null)),
    'PLAN_AMENDMENT_DRAFT_ARTIFACT_CHANGED', 'Returned amendment artifacts differ from the reviewed snapshot.');
  return { paths: verified, reviewed };
};

export const verifyReturnedAmendmentWorkspace = async ({ draft, review, snapshot, evidenceStore, project }) => {
  const { paths, reviewed } = await verifyReturnedAmendmentHistory({ draft, review, snapshot, evidenceStore,
    artifactRoot: draft.metadata.planRevision.amendmentScope.artifactRoot });
  const changedFiles = diffWorkspaceSnapshots({ files: [...reviewed.values()] }, snapshot);
  if (!changedFiles.length) return paths;
  const archive = assessPlanArchiveSourceCompatibility({ project, planRun: draft, currentSnapshot: snapshot,
    assessment: { changedFiles, fromSourceDigest: draft.sourceDigest, toSourceDigest: snapshot.digest,
      changedFilesDigest: digestJson(changedFiles) } });
  assert(archive, 'PLAN_AMENDMENT_RETURN_SOURCE_CHANGED',
    'A returned amendment may carry only the exact generated review archive beyond the reviewed source.', { changedFiles });
  paths.add(archive.path);
  return paths;
};

const inheritedReturnArchive = ({ draft, decision, reviewed, snapshot, current, project }) => {
  const path = project && planArchivePath(project, draft.metadata.commandIntent.target);
  const archive = current.get(path);
  if (!archive || archive.sha256 !== decision.artifactDigest) return null;
  const files = [...reviewed.values()].filter(file => file.path !== path).concat(archive)
    .sort((a, b) => a.path.localeCompare(b.path));
  const digest = digestJson(files);
  if (digest !== decision.workspaceDigest) return null;
  return assessPlanArchiveSourceCompatibility({ project, planRun: draft, currentSnapshot: { ...snapshot, files, digest },
    assessment: { changedFiles: [path], fromSourceDigest: draft.sourceDigest, toSourceDigest: digest,
      changedFilesDigest: digestJson([path]) } });
};

/** Recover only exact planning bytes already committed by a blocked draft, never an artifact-root wildcard. */
export const verifyBlockedDraftArtifacts = async ({ drafts, snapshot, evidenceStore, artifactRoot, project }) => {
  const current = new Map(snapshot.files.map(file => [file.path, file]));
  const verified = new Set();
  const returnedDrafts = new Set();
  for (const draft of drafts) {
    const returned = returnedAmendmentDraft(draft);
    if (!returned) continue;
    const history = await verifyReturnedAmendmentHistory({ draft, review: returned.review, snapshot, evidenceStore, artifactRoot });
    for (const path of history.paths) verified.add(path);
    const archive = inheritedReturnArchive({ draft, decision: returned.decision, reviewed: history.reviewed, snapshot, current, project });
    if (archive) verified.add(archive.path);
    returnedDrafts.add(draft);
  }
  for (const draft of drafts) {
    const correction = diagnosedAmendmentScopeEvidence(draft);
    if (!correction) continue;
    const diagnostic = correction.diagnostic;
    const records = await Promise.all(diagnostic.evidenceRefs.map(ref => evidenceStore.read(ref)));
    assert(records.some(record => {
      const value = JSON.parse(record.bytes.toString('utf8'));
      return record.metadata.projectId === draft.projectId && record.metadata.runId === draft.runId
        && record.metadata.featureId === diagnostic.featureId && record.metadata.dispatchId === diagnostic.dispatchId
        && record.metadata.sourceDigest === diagnostic.inputSourceDigest
        && value.inputSourceDigest === diagnostic.inputSourceDigest && value.outputSourceDigest === diagnostic.outputSourceDigest
        && digestJson(value.result) === digestJson(diagnostic.result);
    }), 'PLAN_AMENDMENT_DRAFT_ARTIFACT_INVALID', 'A registered batch correction requires its exact read-only diagnostic Evidence.');
  }
  for (const draft of drafts) {
    const rejected = rejectedAmendmentDraftEvidence(draft);
    if (!rejected) continue;
    for (const submission of [rejected.review, rejected.externalDiagnosis, rejected.providerFailure].filter(Boolean)) {
      const dispatch = draft.dispatches.find(row => row.dispatchId === submission.dispatchId);
      const records = await Promise.all(submission.evidenceRefs.map(ref => evidenceStore.read(ref)));
      assert(submission.changedFiles?.length === 0 && submission.inputSourceDigest === submission.outputSourceDigest
        && (submission !== rejected.review || dispatch.featureSnapshot.metadata?.stage === 'plan-review')
        && records.some(record => {
          const value = JSON.parse(record.bytes.toString('utf8'));
          return record.metadata.projectId === draft.projectId && record.metadata.runId === draft.runId
            && record.metadata.featureId === submission.featureId && record.metadata.dispatchId === submission.dispatchId
            && value.sourceSnapshotRef === dispatch.sourceSnapshotRef
            && value.inputSourceDigest === submission.inputSourceDigest && value.outputSourceDigest === submission.outputSourceDigest
            && digestJson(value.result) === digestJson(submission.result)
            && (submission !== rejected.providerFailure || verifyNativeDiagnosticFailure(draft, dispatch, value));
        }), invalidDraft, 'Rejected review and diagnostic attempts require their exact committed read-only Evidence.');
    }
  }
  for (const draft of drafts.filter(item => item.metadata?.unacceptedPlanningResult)) {
    const saved = draft.metadata.unacceptedPlanningResult;
    const evidence = await evidenceStore.read(saved.evidenceRef);
    const record = JSON.parse(evidence.bytes.toString('utf8'));
    const dispatch = draft.dispatches.find(row => row.sourceSnapshotRef === record.sourceSnapshotRef);
    assert(record.kind === 'unaccepted-planning-output' && record.version === '1.0'
      && evidence.metadata.projectId === draft.projectId && evidence.metadata.runId === draft.runId
      && evidence.metadata.epoch === draft.epoch && evidence.metadata.generation === draft.generation
      && evidence.metadata.artifactDigest === draft.artifactDigest && evidence.metadata.sourceDigest === draft.sourceDigest
      && evidence.metadata.dispatchId === dispatch?.dispatchId && dispatch.status === 'superseded'
      && evidence.metadata.featureId === dispatch.featureId
      && dispatch.featureSnapshot.metadata?.stage === 'version-planning'
      && record.originalResultDigest === saved.originalResultDigest && digestJson(record.originalResult) === saved.originalResultDigest
      && record.originalResult.status === 'completed' && record.originalResult.outputs?.amendment?.value?.deltaRef
      && !record.originalResult.outputs.amendment.value.plan
      && digestJson(record.originalResult.outputs.amendment.value.deltaRef) === digestJson(saved.deltaRef)
      && record.patchReceiptDigest === saved.patchReceiptDigest
      && record.outputSnapshot.digest === saved.observedSourceDigest
      && record.outputSnapshot.root === snapshot.root && digestJson(record.outputSnapshot.files) === saved.observedSourceDigest
      && record.rejection.code === 'RESULT_OUTPUT_BUDGET_EXCEEDED' && record.rejection.expandedBytes > 256 * 1024
      && digestJson([...new Set(record.originalResult.changedFiles)].sort()) === digestJson(record.changedFiles)
      && record.changedFiles.every(path => path.startsWith(`${artifactRoot}/`)),
    'PLAN_AMENDMENT_DRAFT_ARTIFACT_INVALID', 'Preserved planning artifacts require their original native result and scoped snapshot evidence.');
    const inputEvidence = await evidenceStore.read(record.sourceSnapshotRef);
    const before = JSON.parse(inputEvidence.bytes.toString('utf8'));
    assert(inputEvidence.metadata.projectId === draft.projectId && inputEvidence.metadata.runId === draft.runId
      && inputEvidence.metadata.sourceDigest === draft.sourceDigest && before.digest === draft.sourceDigest
      && digestJson(before.files) === before.digest && before.root === snapshot.root,
    'PLAN_AMENDMENT_DRAFT_ARTIFACT_INVALID', 'Preserved planning input must bind the retired transport source.');
    const files = new Map(before.files.map(file => [file.path, file]));
    for (const path of record.changedFiles) { if (current.has(path)) files.set(path, current.get(path)); else files.delete(path); }
    assert(digestJson([...files.values()].sort((a, b) => a.path.localeCompare(b.path))) === saved.observedSourceDigest,
      'PLAN_AMENDMENT_DRAFT_ARTIFACT_CHANGED', 'Preserved native draft bytes changed after retirement.');
    for (const path of record.changedFiles) verified.add(path);
  }
  const leasedDrafts = new Map();
  for (const draft of drafts) {
    const leased = interruptedLeasedAmendmentDraft(draft);
    if (!leased || draft.status !== 'superseded') continue;
    const successor = drafts.find(row => row.runId === draft.metadata.supersededByRunId);
    const claim = successor?.metadata.planRevision?.recoveryDraft;
    const { planner, transport } = leased;
    const invalid = 'PLAN_AMENDMENT_DRAFT_ARTIFACT_INVALID';
    assert(successor?.metadata.lifecyclePlanDigest === draft.metadata.supersedePlanDigest
      && claim?.kind === 'interrupted-leased-amendment-planning/1'
      && claim.acceptance === 'unaccepted-requires-planning-and-review'
      && claim.priorRunId === draft.runId && claim.retiredRunId === draft.runId
      && draft.metadata.supersededReason.split(':').at(-1) === claim.patchReceiptDigest
      && claim.dispatchId === transport.dispatchId && claim.sourceSnapshotRef === transport.sourceSnapshotRef
      && claim.inputSourceDigest === draft.sourceDigest
      && Array.isArray(claim.changedFiles) && claim.changedFiles.length && new Set(claim.changedFiles).size === claim.changedFiles.length
      && claim.changedFiles.every(path => path.startsWith(`${artifactRoot}/`)
        && planner.allowedPaths.some(root => within(root, path)) && !planner.forbiddenPaths.some(root => within(root, path))),
    invalid, 'A retired leased draft must bind its sealed successor and original write scope.', { runId: draft.runId });
    const { assertDispatchSourceSnapshotEvidence } = await import('./development-run-recovery.mjs');
    const before = assertDispatchSourceSnapshotEvidence({ evidence: await evidenceStore.read(transport.sourceSnapshotRef),
      state: draft, dispatch: transport });
    await verifyLeasedPlanningHistory({ state: draft, history: leased.history, snapshot: before, evidenceStore });
    const files = new Map(before.files.map(file => [file.path, file]));
    const changed = new Set(claim.changedFiles);
    for (const submission of leased.history) for (const path of submission.changedFiles) {
      assert(changed.has(path) || digestJson(current.get(path) ?? null) === digestJson(files.get(path) ?? null),
        'PLAN_AMENDMENT_DRAFT_ARTIFACT_CHANGED', 'A committed planning artifact changed outside the sealed leased draft.', { path });
      verified.add(path);
    }
    for (const path of claim.changedFiles) {
      if (current.has(path)) files.set(path, current.get(path));
      else files.delete(path);
    }
    assert(before.root === snapshot.root
      && digestJson([...files.values()].sort((a, b) => a.path.localeCompare(b.path))) === claim.sourceDigest,
    'PLAN_AMENDMENT_DRAFT_ARTIFACT_CHANGED', 'Retired leased draft bytes differ from the sealed successor source.', { runId: draft.runId });
    leasedDrafts.set(draft, new Set(leased.history));
    for (const path of claim.changedFiles) verified.add(path);
  }
  const partialDrafts = new Set(drafts.filter(draft => incompleteAmendmentDraft(draft) || interruptedAmendmentPlanningDraft(draft)));
  const reviewDrafts = new Map(drafts.map(draft => [draft, interruptedAmendmentReviewDraft(draft)])
    .filter(([, review]) => review));
  const historicalOutputs = new Map();
  const draftChains = new Map();
  for (const draft of new Set([...partialDrafts, ...reviewDrafts.keys()])) {
    const review = reviewDrafts.get(draft);
    const plannerId = review?.planner.featureId ?? draft.features.find(row => row.metadata?.stage === 'version-planning').id;
    const carried = new Set(draft.metadata.attemptCarryover?.submissionIds ?? []);
    // Attempt carry-over retains history without copying the original Dispatch.
    // Only local submissions can supply draft paths; the ancestry verifies its
    // own paths against its own Dispatch and Evidence.
    const history = draft.submissions.filter(row => row.featureId === plannerId
      && !row.supersededAt && !carried.has(row.submissionId));
    assert(!review || history.at(-1) === review.planner, 'PLAN_AMENDMENT_DRAFT_ARTIFACT_INVALID',
      'Interrupted review must bind the final local planning Submission.', { runId: draft.runId });
    for (let index = 1; index < history.length; index++) {
      const before = history[index - 1], after = history[index];
      assert(before.outputSourceDigest === after.inputSourceDigest, 'PLAN_AMENDMENT_DRAFT_ARTIFACT_INVALID',
        'Partial planning submissions do not form a continuous source history.', { runId: draft.runId, submissionId: after.submissionId });
      historicalOutputs.set(before, { submission: after, draft });
    }
    if (history.length) draftChains.set(draft.runId, { draft, first: history[0], last: history.at(-1) });
  }
  for (const { draft, last } of draftChains.values()) {
    const next = draft.status === 'superseded' ? draftChains.get(draft.metadata?.supersededByRunId) : null;
    if (!next) continue;
    assert(last.outputSourceDigest === next.first.inputSourceDigest, 'PLAN_AMENDMENT_DRAFT_ARTIFACT_INVALID',
      'Retired planning draft does not form a continuous source history into its replacement Run.',
      { runId: draft.runId, nextRunId: next.draft.runId, submissionId: next.first.submissionId });
    historicalOutputs.set(last, { submission: next.first, draft: next.draft });
  }
  const capacityDrafts = new Map();
  for (const draft of drafts) {
    const capacity = capacityBlockedAmendmentDraft(draft);
    if (!capacity) continue;
    const { diagnostic, transport } = capacity;
    const records = await Promise.all(diagnostic.evidenceRefs.map(ref => evidenceStore.read(ref)));
    assert(records.some(record => {
      const value = JSON.parse(record.bytes.toString('utf8'));
      return record.metadata.projectId === draft.projectId && record.metadata.runId === draft.runId
        && record.metadata.featureId === diagnostic.featureId && record.metadata.dispatchId === diagnostic.dispatchId
        && record.metadata.sourceDigest === draft.sourceDigest && value.sourceSnapshotRef === transport.sourceSnapshotRef
        && value.inputSourceDigest === draft.sourceDigest && value.outputSourceDigest === draft.sourceDigest
        && digestJson(value.result) === digestJson(diagnostic.result);
    }), 'PLAN_AMENDMENT_DRAFT_ARTIFACT_INVALID', 'Capacity recovery requires its exact committed read-only diagnosis.');
    capacityDrafts.set(draft, capacity.latest);
  }
  for (const draft of drafts.filter(row => !returnedDrafts.has(row))) for (const submission of draft.submissions.filter(row => !row.supersededAt && row.changedFiles?.length
    && !leasedDrafts.get(draft)?.has(row)
    && !((partialDrafts.has(draft) || reviewDrafts.has(draft) || capacityDrafts.has(draft) || leasedDrafts.has(draft))
      && draft.metadata.attemptCarryover?.submissionIds?.includes(row.submissionId)))) {
    const dispatch = draft.dispatches.find(row => row.dispatchId === submission.dispatchId);
    const invalid = 'PLAN_AMENDMENT_DRAFT_ARTIFACT_INVALID';
    const rejected = rejectedAmendmentDraftEvidence(draft);
    const rejectedResult = rejected && (submission === rejected.planner || submission === rejected.blocked
      || rejected.earlierPlanners?.includes(submission));
    const interrupted = reviewDrafts.get(draft)?.planner === submission;
    const partialFailureClasses = partialDrafts.has(draft)
      ? ['planning-incomplete', 'incomplete-planning', 'environment-blocker', 'runtime-contract']
      : ['planning-incomplete', 'incomplete-planning'];
    const incomplete = (partialDrafts.has(draft) || reviewDrafts.has(draft) && historicalOutputs.has(submission))
      && partialFailureClasses.includes(submission.result?.failureClass)
      && ['failed', 'blocked'].includes(submission.result.status);
    assert((submission.result?.status === 'blocked' && submission.result.failureClass === 'scope-blocker'
      || rejectedResult || interrupted || incomplete || capacityDrafts.get(draft) === submission)
      && submission.submissionDigest === digestJson(withoutKeys(submission, ['submissionDigest']))
      && dispatch?.status === 'committed' && dispatch.submissionId === submission.submissionId
      && dispatch.featureSnapshot.metadata?.stage === 'version-planning'
      && submission.changedFiles.every(path => path.startsWith(`${artifactRoot}/`)),
    invalid, 'Draft artifact must belong to a committed unapproved blocked planning chain.',
    { runId: draft.runId, submissionId: submission.submissionId });
    const historical = historicalOutputs.get(submission);
    const nextDraft = historical?.draft ?? draft;
    const output = historical ? await readHistoricalOutput({ draft: nextDraft, submission,
      nextDispatch: nextDraft.dispatches.find(row => row.dispatchId === historical.submission.dispatchId), snapshot, evidenceStore }) : current;
    await verifySubmissionArtifacts({ draft, submission, dispatch, snapshot, output, evidenceStore });
    for (const path of submission.changedFiles) verified.add(path);
  }
  return verified;
};
