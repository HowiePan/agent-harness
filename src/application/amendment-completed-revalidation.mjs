import { digestJson, withoutKeys } from '../common/canonical.mjs';
import { featureContractDigest } from '../common/interruption-contract.mjs';
import { isBoundIntervention } from './interruption-review.mjs';

const same = (left, right) => digestJson(left) === digestJson(right);
const committed = (state, submission) => submission?.evidenceRefs?.length > 0
  && submission.submissionDigest === digestJson(withoutKeys(submission, ['submissionDigest']))
  && state.dispatches.some(row => row.dispatchId === submission.dispatchId && row.status === 'committed'
    && row.featureId === submission.featureId && row.submissionId === submission.submissionId);

/** Registration data is a review boundary, never completion or execution authority.
 * A new user command still owns retirement, planning, review and exact approval. */
export const completedRevalidationScopeCorrection = (state, after) => {
  const revision = state.metadata?.planRevision, before = revision?.amendmentScope;
  const additions = after?.completedFeatureRevalidations?.slice(before?.completedFeatureRevalidations?.length ?? 0) ?? [];
  if (!before || state.metadata.operatorStop?.requested
    || !same(before.completedFeatureRevalidations ?? [],
      (after.completedFeatureRevalidations ?? []).slice(0, before.completedFeatureRevalidations?.length ?? 0))) return false;
  const auxiliary = new Set(state.features.filter(row => isBoundIntervention(state, row)).map(row => row.id));
  const submitted = state.submissions.filter(row => !row.supersededAt && !auxiliary.has(row.featureId));
  const blocked = submitted.at(-1), planner = state.features.find(row => row.id === blocked?.featureId);
  if (submitted.some(row => row.result?.status === 'completed') || planner?.metadata?.stage !== 'version-planning'
    || planner.state !== 'blocked' || blocked?.result?.failureClass !== 'scope-blocker'
    || blocked.result.status !== 'blocked' || blocked.result.blocker?.kind !== 'scope'
    || !same(planner.blocker, blocked.result.blocker) || !committed(state, blocked)
    || blocked.outputSourceDigest !== state.sourceDigest) return false;
  const diagnosis = state.submissions.findLast(row => !row.supersededAt && auxiliary.has(row.featureId));
  const probe = state.features.find(row => row.id === diagnosis?.featureId), spec = probe?.metadata?.intervention;
  const value = diagnosis?.result?.outputs?.diagnosis?.value;
  if (probe?.state !== 'completed' || probe.allowedPaths?.length !== 0 || diagnosis?.result?.status !== 'completed'
    || diagnosis.changedFiles?.length !== 0 || diagnosis.inputSourceDigest !== state.sourceDigest
    || diagnosis.outputSourceDigest !== state.sourceDigest || !committed(state, diagnosis)
    || spec?.sourceFeatureId !== planner.id || spec.sourceSubmissionId !== blocked.submissionId
    || spec.sourceDigest !== state.sourceDigest || spec.contractDigest !== featureContractDigest(planner)
    || value?.sourceSubmissionId !== blocked.submissionId || value.contractDigest !== spec.contractDigest
    || value.conclusion !== 'contract-change'
    || !Array.isArray(value.repairPaths) || value.repairPaths.some(path => !before.baselineCompatibilityPaths?.includes(path))) return false;
  const addedIds = after.featureIds.slice(before.featureIds.length);
  if (!same(before.featureIds, after.featureIds.slice(0, before.featureIds.length))
    || !same(addedIds, additions.map(row => row.featureId))) return false;
  const strategyOnly = !additions.length;
  const addedPointers = after.planPointers.filter(path => !before.planPointers.includes(path));
  if (strategyOnly && (!addedPointers.length || !same(before.completedFeatureRevalidations ?? [],
    after.completedFeatureRevalidations ?? []))) return false;
  const entries = strategyOnly ? addedPointers.map(path => {
    const match = /^\/proposedFeatures\/(0|[1-9][0-9]*)\/executionStrategy$/.exec(path);
    const proposal = match && revision.parentPlan.proposedFeatures[Number(match[1])];
    return proposal && before.completedFeatureRevalidations?.find(row => row.featureId === proposal.id);
  }) : additions;
  const expectedPointers = [];
  for (const entry of entries) {
    if (!entry) return false;
    const index = revision.parentPlan.proposedFeatures.findIndex(row => row.id === entry.featureId);
    const proposal = revision.parentPlan.proposedFeatures[index];
    const completions = (revision.implementationBaselines ?? []).flatMap(row => row.completed ?? [])
      .filter(row => row.proposalId === entry.featureId);
    if (!proposal || proposal.projectId !== state.projectId || proposal.disposition !== 'project-owned'
      || !proposal.deliveryBatches?.length || completions.length !== 1
      || entry.submissionId !== completions[0].submissionId || entry.proposalDigest !== completions[0].proposalDigest
      || entry.proposalDigest !== digestJson(proposal)) return false;
    const batchPointer = `/proposedFeatures/${index}/deliveryBatches`;
    if (strategyOnly) {
      if (!before.featureIds.includes(entry.featureId) || proposal.executionStrategy !== undefined
        || !before.planPointers.includes(batchPointer)
        || !before.documents.every(document => document.allowedPointers.includes(batchPointer))) return false;
      expectedPointers.push(`/proposedFeatures/${index}/executionStrategy`);
    } else {
      if (before.featureIds.includes(entry.featureId)) return false;
      expectedPointers.push(batchPointer);
    }
  }
  if (!same(after.planPointers, [...before.planPointers, ...expectedPointers])) return false;
  return before.documents.length === after.documents.length && before.documents.every((document, index) =>
    same(after.documents[index].allowedPointers, [...document.allowedPointers, ...expectedPointers]));
};
