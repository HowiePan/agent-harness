import { lstat } from 'node:fs/promises';
import { digestJson, withoutKeys } from '../common/canonical.mjs';
import { readVerifiedRunRecord } from './authority-history-reader.mjs';
import { fingerprintDeliveryPaths } from './delivery-paths.mjs';
import { projectInputPathPermitted } from './diagnostic-input-discovery.mjs';
import { isDeliverySealFailure, readHistoricalDeliverySeal } from './delivery-sealed-inputs.mjs';
import { captureWorkspace } from '../common/workspace-snapshot.mjs';
import { assert } from '../common/errors.mjs';
import { submissionAttempt } from '../kernel/attempt-budget.mjs';
import { featureContractDigest } from '../common/interruption-contract.mjs';

const within = (parent, child) => {
  if (process.platform === 'win32') [parent, child] = [parent.toLowerCase(), child.toLowerCase()];
  return parent === '.' || parent === child || child.startsWith(parent + '/');
};
const overlaps = (left, right) => within(left, right) || within(right, left);
const pathSet = paths => digestJson([...new Set(paths)].sort());

const receiptForOutput = async ({ state, feature, check, submission, evidenceStore, outputDigest }) => {
  if (submission?.result.status !== 'completed'
    || submission.submissionDigest !== digestJson(withoutKeys(submission, ['submissionDigest']))) return null;
  for (const ref of submission.evidenceRefs) {
    const saved = await evidenceStore.read(ref);
    const meta = saved.metadata;
    if (!meta.labels.includes('agent-result') || meta.projectId !== state.projectId || meta.featureId !== feature.id
      || meta.dispatchId !== submission.dispatchId || meta.sourceDigest !== submission.inputSourceDigest
      || meta.epoch !== submission.epoch || meta.generation !== submission.generation) continue;
    const local = meta.runId === state.runId && state.dispatches.some(item => item.dispatchId === submission.dispatchId
      && item.submissionId === submission.submissionId && item.status === 'committed');
    const carried = state.events.some(item => item.type === 'feature.completion-carried-over'
      && item.priorRunId === meta.runId && item.completedFeatureIds?.includes(feature.id));
    if (!local && !carried) continue;
    const result = JSON.parse(saved.bytes);
    if (result.outputSourceDigest !== submission.outputSourceDigest
      || digestJson(result.result) !== digestJson(submission.result)) continue;
    for (const row of result.runtimeEvidence?.deliveryVerification ?? []) {
      if (row.checkId !== check.id || row.status !== 'passed' || row.cacheHit !== false) continue;
      const { metadata, bytes } = await evidenceStore.read(row.evidenceRef);
      const receipt = JSON.parse(bytes);
      if (metadata.labels.includes('delivery-verification') && metadata.runId === meta.runId
        && ['projectId', 'featureId', 'dispatchId', 'epoch', 'generation', 'artifactDigest', 'policyDigest']
          .every(key => metadata[key] === meta[key])
        && metadata.sourceDigest === submission.outputSourceDigest && receipt.sourceBefore === metadata.sourceDigest
        && receipt.sourceAfter === metadata.sourceDigest && receipt.kind === 'delivery-verification-receipt'
        && receipt.status === 'passed' && receipt.cacheHit === false && receipt.sourceDrift === false
        && receipt.outputDigest === outputDigest && digestJson(receipt.approvedCheck ?? null) === digestJson(check)) {
        return row.evidenceRef;
      }
    }
  }
  return null;
};

const recentLineageRuns = async function* ({ state, authorityStore, lineage, inspectingSeal }) {
  if (!authorityStore?.runFile) return;
  if (lineage?.activeRunId !== state.runId) return;
  let bytes = 0;
  const maximumRuns = inspectingSeal ? 4 : 3;
  for (const row of lineage.history.slice(-maximumRuns).reverse()) {
    const stat = await lstat(authorityStore.runFile(state.projectId, row.runId));
    bytes += stat.size;
    if (!stat.isFile() || stat.nlink !== 1 || bytes > maximumRuns * 64 * 1024 * 1024) return;
    const prior = await readVerifiedRunRecord(authorityStore, state.projectId, row.runId);
    if (prior.projectId === state.projectId && prior.runId === row.runId && prior.status === 'superseded'
      && prior.metadata.logicalTaskKey === state.metadata.logicalTaskKey && prior.metadata.lifecyclePlanDigest === row.planDigest
      && prior.metadata.workspace?.root === state.metadata.workspace.root
      && digestJson(prior.metadata.workspace.identity ?? null) === digestJson(state.metadata.workspace.identity ?? null)) yield prior;
  }
};

/** A diagnosed prerequisite is a hint. Read only exact outputs or seal leaves of an approved check. */
export const inspectBlockedVerificationOutput = async ({ state, feature, evidenceStore, authorityStore, lineageStore, onProgress, sealOnly = false }) => {
  const policy = state?.metadata?.projectFilePolicy;
  if (!feature || !evidenceStore || policy?.mode !== 'project-owned') return null;
  const original = state.submissions.findLast(item => item.featureId === feature.id && !item.supersededAt);
  const assessment = state.decisions.findLast(item => item.kind === 'execution-intervention-assessment'
    && item.featureId === feature.id && item.sourceDigest === state.sourceDigest
    && item.sourceSubmissionId === original?.submissionId);
  if (assessment?.disposition !== 'blocked' || assessment.assessment.issues.length) return null;
  const diagnostic = state.submissions.find(item => item.submissionId === assessment.reviewSubmissionId);
  const value = diagnostic?.result.outputs?.diagnosis?.value;
  const actions = value?.resolutionActions?.filter(action => action.kind === 'blocked'
    && assessment.assessment.boundaries.some(boundary => boundary.classification === 'external-prerequisite'
      && boundary.actionId === action.id)) ?? [];
  const eligible = paths => paths.every(path => projectInputPathPermitted(path, policy)
    && policy.artifactRoots?.some(root => within(root, path))
    && !['.git', '.agent-harness-data', ...policy.protectedPaths].some(root => overlaps(root, path)));
  const checks = feature.metadata?.deliveryBatch?.checks ?? [];
  const outputs = sealOnly ? [] : checks.filter(check => check.outputs.length && eligible(check.outputs)
    && actions.some(action => pathSet(action.paths) === pathSet(check.outputs)));
  const seals = checks.filter(check => !check.outputs.length && check.cacheable === false && check.sealInputs?.length
    && eligible(check.sealInputs) && actions.some(action => action.paths.some(path => check.sealInputs.includes(path))));
  const matches = outputs.length ? outputs : seals;
  if (matches.length !== 1) return null;
  const check = matches[0];
  const inspectingSeal = !outputs.length;
  const paths = inspectingSeal ? check.sealInputs : check.outputs;
  const result = { version: 'verification-output-inspection/1', featureId: feature.id, checkId: check.id,
    sourceDigest: state.sourceDigest, submissionId: original.submissionId, revision: state.revision,
    assessmentRef: assessment.evidenceRef, checkDigest: digestJson(check),
    paths, ...(inspectingSeal ? { binding: 'historical-seal' } : {}),
    acceptance: 'unverified', files: [], references: [], activeWriters: [],
    inspectedRunIds: [state.runId] };
  try {
    result.outputDigest = await fingerprintDeliveryPaths(state.metadata.workspace.root, paths, onProgress, null, {
      entries: 64, bytes: 128 * 1024 * 1024, observe: (entry, sha256) => {
        if (entry.kind === 'file') result.files.push({ path: entry.path, size: entry.size, sha256 });
      },
    });
    if (!result.files.length) return { ...result, status: 'no-files-observed' };
    result.activeWriters = [...new Set([...state.leases.filter(lease => lease.status === 'active'),
      ...state.dispatches.filter(dispatch => ['requested', 'assigned', 'bound'].includes(dispatch.status))]
      .map(item => item.featureId))];
    for (const consumer of state.features) {
      for (const candidate of consumer.metadata?.deliveryBatch?.checks ?? []) {
        const isProducer = pathSet(candidate.outputs) === pathSet(check.outputs);
        const referenced = [...new Set([...(candidate.inputs ?? []), ...(candidate.sealedInputs ?? []).flatMap(item => item.paths)])]
          .filter(path => paths.some(output => overlaps(path, output)));
        if (referenced.length) result.references.push({ featureId: consumer.id, checkId: candidate.id, state: consumer.state, paths: referenced });
        if (inspectingSeal || !isProducer || consumer.state !== 'completed' || result.receipt) continue;
        const submission = state.submissions.find(item => item.submissionId === consumer.submissionId && item.featureId === consumer.id && !item.supersededAt);
        const receipt = await receiptForOutput({ state, feature: consumer, check: candidate, submission, evidenceStore, outputDigest: result.outputDigest });
        if (receipt) result.receipt = receipt;
      }
    }
    if (!result.receipt) {
      const lineage = state.metadata.logicalTaskKey && await lineageStore?.read(state.projectId, state.metadata.logicalTaskKey);
      for await (const prior of recentLineageRuns({ state, authorityStore, lineage, inspectingSeal })) {
        result.inspectedRunIds.push(prior.runId);
        onProgress?.({ phase: 'verification-output-history-inspected', runId: prior.runId, checkId: check.id });
        if (inspectingSeal) {
          const seal = await readHistoricalDeliverySeal({ state, producer: feature, check, lineage, prior, evidenceStore })
            .catch(error => { if (!isDeliverySealFailure(error)) throw error; return null; });
          const actual = new Map(result.files.map(file => [file.path, file.sha256]));
          if (seal?.files.every(file => file.sha256 === actual.get(file.path))) {
            return { ...result, status: 'occupied', acceptance: 'historical-seal-verified',
              receipt: seal.evidenceRef, publication: seal.publication };
          }
          continue;
        }
        const producer = prior.features.find(item => item.id === feature.id);
        const earlierCheck = producer?.metadata?.deliveryBatch?.checks.find(candidate => candidate.id === check.id
          && pathSet(candidate.outputs) === pathSet(check.outputs));
        if (!earlierCheck) continue;
        for (const submission of prior.submissions.filter(item => item.featureId === producer.id && item.result.status === 'completed')) {
          const receipt = await receiptForOutput({ state: prior, feature: producer, check: earlierCheck, submission,
            evidenceStore, outputDigest: result.outputDigest });
          if (!receipt) continue;
          result.receipt = receipt;
          break;
        }
        if (result.receipt) break;
      }
    }
    if (result.receipt) return { ...result, status: 'occupied', acceptance: 'accepted' };
    return { ...result, status: 'occupied', acceptance: 'no-matching-receipt-in-inspected-runs' };
  } catch (error) {
    return { ...result, status: 'inspection-incomplete', errorCode: error.code ?? 'VERIFICATION_OUTPUT_INSPECTION_FAILED' };
  }
};

const historicalSealRetry = 'historical-verification-seal:';

/** A verified seal permits one retry of the same batch inside the current command. */
export const inspectHistoricalSealRetries = async ({ state, featureId, ...context }) => {
  if (!context.evidenceStore || !context.lineageStore || state.metadata.operatorStop?.requested
    || state.leases.some(row => row.status === 'active')
    || state.dispatches.some(row => ['requested', 'assigned', 'bound'].includes(row.status))) return [];
  const repairs = [];
  for (const feature of state.features) {
    if ((featureId && feature.id !== featureId) || feature.state !== 'blocked' || feature.metadata?.stage !== 'implementation'
      || !feature.dependsOn.every(id => state.features.some(row => row.id === id && row.state === 'completed'))
      || state.metadata.dependencyRepairs?.some(row => row.status === 'pending'
        && (row.ownerFeatureId === feature.id || row.sourceFeatureId === feature.id))
      || state.events.some(row => row.type === 'feature.reopened' && row.featureId === feature.id
        && row.reason?.startsWith(historicalSealRetry))) continue;
    const submission = state.submissions.findLast(row => row.featureId === feature.id && !row.supersededAt);
    const attempt = submissionAttempt(state, feature, submission);
    if (submission?.result.status !== 'blocked' || !submission.evidenceRefs?.length || !attempt || attempt.exhausted
      || submission.submissionDigest !== digestJson(withoutKeys(submission, ['submissionDigest']))) continue;
    const inspection = await inspectBlockedVerificationOutput({ state, feature, ...context, sealOnly: true });
    if (inspection?.acceptance !== 'historical-seal-verified') continue;
    const assessment = state.decisions.find(row => row.evidenceRef === inspection.assessmentRef);
    const review = state.submissions.find(row => row.submissionId === assessment.reviewSubmissionId);
    const unresolved = assessment.assessment.boundaries;
    const actionIds = new Set(unresolved.map(row => row.actionId));
    if (actionIds.size !== 1 || unresolved.some(row => !['external-prerequisite', 'blocked'].includes(row.classification))) continue;
    const { metadata, bytes } = await context.evidenceStore.read(inspection.assessmentRef);
    const { reviewSubmissionId, reviewSubmissionDigest, sourceSubmissionId, sourceDigest,
      contractDigest, ...details } = JSON.parse(bytes);
    if (metadata.projectId === state.projectId && metadata.runId === state.runId
      && metadata.featureId === review?.featureId && metadata.sourceDigest === state.sourceDigest
      && review?.result.status === 'completed' && !review.supersededAt
      && review.inputSourceDigest === state.sourceDigest && review.outputSourceDigest === state.sourceDigest
      && review.submissionDigest === digestJson(withoutKeys(review, ['submissionDigest']))
      && reviewSubmissionId === review.submissionId && reviewSubmissionDigest === review.submissionDigest
      && sourceSubmissionId === submission.submissionId && sourceDigest === state.sourceDigest
      && contractDigest === featureContractDigest(feature) && contractDigest === assessment.contractDigest
      && digestJson(details) === digestJson(assessment.assessment)
      && metadata.labels.includes('interruption-assessment')) repairs.push({ kind: 'historical-verification-seal',
      featureId: feature.id, sourceDigest: state.sourceDigest, submissionDigest: submission.submissionDigest, inspection });
  }
  return repairs;
};

export const applyHistoricalSealRetry = async ({ state, featureId, project, kernel, evidenceStore, commandId, ...context }) => {
  const [retry] = await inspectHistoricalSealRetries({ state, featureId, evidenceStore, ...context });
  if (!retry) return null;
  const snapshot = await captureWorkspace(state.metadata.workspace.root, { excluded: project.workspace.excluded ?? [] });
  assert(snapshot.digest === state.sourceDigest, 'WORKSPACE_SOURCE_DRIFT', 'Historical seal retry requires unchanged source.');
  const evidence = await evidenceStore.put(retry.inspection, {
    projectId: state.projectId, runId: state.runId, featureId, sourceDigest: state.sourceDigest,
    epoch: state.epoch, generation: state.generation, artifactDigest: state.artifactDigest, policyDigest: state.policyDigest,
    mediaType: 'application/json', labels: ['verification-output-inspection'],
  });
  const reason = historicalSealRetry + ' The Host verified the existing sealed files against their original accepted receipt. '
    + 'Preserve the fixed files. Complete any remaining approved work and submit verification-ready for all current Host checks. '
    + `No current acceptance was carried over. Proof ${evidence.ref}.`;
  return kernel.reopenFeature(state.projectId, state.runId, { featureId, reason },
    { expectedRevision: state.revision, commandId });
};
