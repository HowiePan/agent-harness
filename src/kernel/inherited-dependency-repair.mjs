import { digestJson } from '../common/canonical.mjs';
import { assert } from '../common/errors.mjs';
import { assertFeatureFileAccess, safeProjectFile, withinOriginalFeatureScope } from '../common/project-file-policy.mjs';
import { featureContractDigest } from '../common/interruption-contract.mjs';
import { continuousPolicy, executionBudgetBlocked } from '../common/continuous-execution.mjs';
import { rebindAmendmentReferences } from '../common/amendment-references.mjs';
import { readCommittedAgentResult } from './diagnostic-result-rejection.mjs';
import { validateWorkGraph } from './work-graph.mjs';
import { hasProtectedRemainder, repairDependencyCandidates } from './diagnostic-repair-actions.mjs';

const proposalIdOf = feature => feature.metadata?.deliveryOwnerProposal?.id
  ?? feature.metadata?.approvedProposal?.id;
const inside = (root, path) => root === '.' || root === path || path.startsWith(root + '/');
const scopeAllows = (proposal, path) => safeProjectFile(path)
  && proposal.allowedPaths.some(root => inside(root, path))
  && !(proposal.forbiddenPaths ?? []).some(root => inside(root, path));

const directProposalDependencies = (feature, proposals) => {
  const proposal = proposals.get(proposalIdOf(feature));
  const explicit = feature.metadata?.deliveryBatch?.dependencyMilestones ?? [];
  return [...(proposal?.dependsOn ?? []), ...explicit.map(item => item.proposalId)];
};
const upstreamProposalIds = (feature, proposals) => {
  const pending = directProposalDependencies(feature, proposals);
  const visited = new Set([proposalIdOf(feature)]);
  const upstream = new Set();
  for (let index = 0; index < pending.length; index++) {
    const id = pending[index];
    if (visited.has(id)) continue;
    visited.add(id);
    const proposal = proposals.get(id);
    if (!proposal) continue;
    upstream.add(id);
    pending.push(...proposal.dependsOn);
  }
  return upstream;
};

/** Only exact same-project whole proposals with unchanged approval and a settled upstream graph. */
export const inheritedDependencySubjects = (state, feature) => {
  const approval = state.metadata?.approvedPlan;
  if (approval?.projectId !== state.projectId || feature?.metadata?.stage !== 'implementation'
    || !Array.isArray(approval.typedPlan?.proposedFeatures)
    || !state.metadata.continuousExecution || state.metadata.projectFilePolicy?.mode !== 'project-owned') return [];
  const proposals = new Map(approval.typedPlan.proposedFeatures
    .filter(proposal => proposal.projectId === state.projectId && proposal.disposition === 'project-owned')
    .map(proposal => [proposal.id, proposal]));
  const upstream = upstreamProposalIds(feature, proposals);
  const baseline = approval.amendmentBaseline;
  const inherited = baseline?.completedProposals ?? [];
  return inherited.flatMap(row => {
    const proposal = proposals.get(row.proposalId);
    if (!proposal || proposal.deliveryBatches?.length || !proposal.verification?.length
      || !baseline.completedProposalIds?.includes(row.proposalId)
      || inherited.filter(item => item.proposalId === row.proposalId).length !== 1
      || !row.originRunId || !row.featureId || !row.submissionId
      || state.features.some(item => item.id === row.featureId)
      || digestJson(proposal) !== row.proposalDigest
      || !upstream.has(proposal.id)
      || !proposal.dependsOn.every(id => baseline.completedProposalIds.includes(id)
        || state.features.some(item => item.state === 'completed' && item.metadata?.approvedProposal?.id === id
          && (!item.metadata.deliveryBatch || item.metadata.deliveryBatch.phase === 'convergence')))) return [];
    return [{ row, proposal }];
  });
};

export const inheritedRepairAction = (state, feature, action) => {
  if (!action.ownerProposalDigest || !action.ownerSubmissionId || action.ownerContractDigest) return null;
  return inheritedDependencySubjects(state, feature).find(({ row, proposal }) =>
    row.featureId === action.ownerFeatureId && row.proposalDigest === action.ownerProposalDigest
    && row.submissionId === action.ownerSubmissionId && action.paths.every(path => scopeAllows(proposal, path))) ?? null;
};

/** A plausible owner is a review subject only. The dependency return still verifies its original contract and authority. */
export const dependencyStopFeedback = (state, review, submission, value) => {
  const binding = review?.metadata?.intervention;
  const source = state.features.find(feature => feature.id === binding?.sourceFeatureId);
  const policy = state.metadata?.projectFilePolicy;
  if (!value || !continuousPolicy(state) || policy?.mode !== 'project-owned'
    || source?.state !== 'blocked' || source.metadata?.stage !== 'implementation'
    || !submission || submission.featureId !== source.id || submission.supersededAt
    || binding.sourceDigest !== state.sourceDigest || binding.sourceSubmissionId !== submission.submissionId
    || binding.contractDigest !== featureContractDigest(source) || value.sourceSubmissionId !== submission.submissionId
    || value.contractDigest !== binding.contractDigest || !hasProtectedRemainder(value)) return [];

  const paths = [...new Set([...(submission.result.blocker?.repairCandidatePaths ?? []),
    ...(value.resolutionActions ?? []).filter(action => action.kind === 'blocked').flatMap(action => action.paths)])];
  if (!paths.length) return [];
  const ownedPaths = owner => paths.filter(path => {
    if (!safeProjectFile(path) || !withinOriginalFeatureScope(owner, path)) return false;
    try { assertFeatureFileAccess({ feature: owner, policy, path }); return true; } catch { return false; }
  });
  const current = repairDependencyCandidates(state, source, { transitive: true }).flatMap(owner => {
    if (owner.state !== 'completed' || owner.metadata?.stage !== 'implementation' || !owner.task
      || executionBudgetBlocked(state, owner)) return [];
    const completion = state.submissions.find(item => item.submissionId === owner.submissionId && item.featureId === owner.id
      && !item.supersededAt && item.result.status === 'completed' && item.evidenceRefs?.length);
    return completion ? [{ ownerFeatureId: owner.id, ownerDigest: featureContractDigest(owner),
      ownerSubmissionId: completion.submissionId, paths: ownedPaths(owner), criteria: owner.acceptance }] : [];
  });
  const inherited = inheritedDependencySubjects(state, source).map(({ row, proposal }) => ({
    ownerFeatureId: row.featureId, ownerDigest: row.proposalDigest, ownerSubmissionId: row.submissionId,
    paths: ownedPaths({ ...proposal, forbiddenPaths: proposal.forbiddenPaths ?? [] }), criteria: proposal.contracts,
  }));
  const reviews = value.contractReview?.dependencyReviews ?? [];
  const evidencePaths = new Set(value.evidence.map(item => item.path));
  const owners = [...current, ...inherited].filter(owner => owner.paths.length);
  const missing = owners.filter(owner => {
    const matches = reviews.filter(row => row.ownerFeatureId === owner.ownerFeatureId);
    const [row] = matches;
    return matches.length !== 1 || row.ownerDigest !== owner.ownerDigest || row.ownerSubmissionId !== owner.ownerSubmissionId
      || !owner.criteria.includes(row.criterion) || !row.reason.trim()
      || !owner.paths.every(path => row.evidencePaths.includes(path) && evidencePaths.has(path));
  });
  if (missing.length) return [{ code: 'DEPENDENCY_STOP_REVIEW_REQUIRED', owners: missing,
    instruction: 'Review the listed owners against their original obligations. Return an authorized dependency repair or source-bound dependencyReviews for every unavailable owner. Copy each criterion verbatim including any document reference and prefix, and retain the valid rows in the full corrected diagnosis.' }];
  if (!owners.length || value.conclusion !== 'contract-change') return [];
  const change = value.contractReview?.materialChange;
  const subject = change?.featureId === source.id ? { criteria: source.acceptance, paths }
    : owners.find(owner => owner.ownerFeatureId === change?.featureId);
  if (subject?.criteria.includes(change.criterion) && change.change.trim() && change.whyPreservationFails.trim()
    && change.evidencePaths.every(path => evidencePaths.has(path))
    && change.evidencePaths.some(path => subject.paths.includes(path))) return [];
  return [{ code: 'MATERIAL_CONTRACT_CHANGE_REVIEW_REQUIRED',
    instruction: 'Recheck the approved consumer requirements and existing producer obligations together. A missing implementation detail or example in an owner contract is insufficient to change the Plan. If the original obligations require this behavior and the existing owner can fulfill it while preserving approved interfaces, protected guarantees, write scope, verification and capacity, return an in-scope dependency-repair. Mark it remaining and include one dependencyReviews row for the selected owner with its verbatim criterion, exact digest and completion, source evidence for all repair paths and the concrete preservation mechanism in reason. Describe the safeguards, verification and remaining work. Otherwise bind materialChange to the affected featureId and a verbatim approved criterion. State the minimum change and why preserving that criterion under the approved scope fails, with current evidencePaths. Preserve valid dependencyReviews and resolve referenced approved documents where needed.' }];
};

/** Ask a fresh read-only reviewer to decide whether the original contract covers the repair. */
export const inheritedRepairClarification = (state, feature, submission, value) =>
  Boolean(submission) && !feature?.metadata?.intervention?.inheritedRepairReview && value?.conclusion === 'contract-change'
  && (value.resolutionActions ?? []).some(action => action.kind === 'blocked' && action.paths.length
    && action.paths.every(path => value.evidence.some(item => item.path === path))
    && inheritedDependencySubjects(state, state.features.find(item => item.id === submission.featureId))
      .some(({ proposal }) => action.paths.every(path => scopeAllows(proposal, path))));

const applyEdges = (features, ownerId, dependents) => {
  for (const feature of features) if (dependents.includes(feature.id)) {
    feature.dependsOn = [...new Set([...feature.dependsOn, ownerId])];
  }
};

export const inheritedRepairDependents = (state, source, row) => {
  const proposals = new Map(state.metadata.approvedPlan.typedPlan.proposedFeatures.map(item => [item.id, item]));
  return state.features.filter(item => item.id === source.id || item.metadata?.stage === 'implementation'
    && directProposalDependencies(item, proposals).includes(row.proposalId)).map(item => item.id);
};

/** Recover existing dynamic graph additions through the same sealed completion-carryover graph check. */
export const restoreInheritedRepairGraph = (features, prior) => {
  const activations = (prior?.metadata?.dependencyRepairs ?? []).filter(item => item.inheritedOwner);
  if (!activations.length) return features;
  const restored = structuredClone(features);
  for (const repair of activations) {
    const owner = prior.features.find(item => item.id === repair.ownerFeatureId);
    const workflow = restored.find(item => item.id === repair.sourceFeatureId)?.metadata.workflow;
    assert(owner && featureContractDigest(owner) === repair.ownerContractDigest
      && repair.inheritedOwner.featureId === owner.id && !restored.some(item => item.id === owner.id)
      && repair.inheritedDependents.every(id => restored.some(item => item.id === id)),
    'INHERITED_REPAIR_GRAPH_INVALID', 'The restored repair must match the original activated owner and edges.');
    restored.push({ ...owner, state: 'pending', metadata: { ...owner.metadata, ...(workflow ? { workflow } : {}) } });
    applyEdges(restored, owner.id, repair.inheritedDependents);
  }
  return validateWorkGraph(restored);
};

const preservesOriginalProposal = async (state, subject, original, authorityStore) => {
  const originalDigest = digestJson(original);
  const approval = state.metadata.approvedPlan;
  let plan = approval.typedPlan;
  let proposal = subject.proposal;
  let runId = approval.runId;
  const seen = new Set();
  while (digestJson(proposal) !== originalDigest) {
    const amendment = plan.amendment;
    if (!amendment?.documentBindings?.length) return false;
    const rebound = rebindAmendmentReferences(proposal, amendment.documentBindings, true);
    if (digestJson(rebound) === originalDigest) return true;
    if (!runId || seen.has(runId) || seen.size >= 32) return false;
    seen.add(runId);
    const prior = await authorityStore.read(state.projectId, runId);
    const revision = prior.metadata?.planRevision;
    if (revision?.parentPlanDigest !== amendment.basePlanDigest || !revision.parentPlan) return false;
    plan = revision.parentPlan;
    proposal = plan.proposedFeatures.find(item => item.id === subject.proposal.id && item.projectId === state.projectId);
    if (!proposal || digestJson(proposal) !== digestJson(rebound)) return false;
    runId = revision.parentRunId;
  }
  return true;
};

export const activateInheritedRepair = async (state, candidate, authorityStore, evidenceStore) => {
  const row = candidate.inheritedOwner;
  const source = state.features.find(item => item.id === candidate.sourceFeatureId);
  const subject = inheritedDependencySubjects(state, source).find(item => digestJson(item.row) === digestJson(row));
  assert(subject && authorityStore, 'INHERITED_REPAIR_IDENTITY_INVALID', 'The inherited repair must bind verified original Authority.');
  const origin = await authorityStore.read(state.projectId, row.originRunId);
  const original = origin.features.find(item => item.id === row.featureId);
  const submission = origin.submissions.find(item => item.submissionId === row.submissionId);
  assert(origin.projectId === state.projectId && origin.metadata.workspace.root === state.metadata.workspace.root
    && original?.state === 'completed' && original.submissionId === row.submissionId
    && original.task && original.metadata?.stage === 'implementation' && !original.metadata.deliveryBatch
    && original.metadata.approvedProposal
    && await preservesOriginalProposal(state, subject, original.metadata.approvedProposal, authorityStore)
    && submission?.featureId === original.id && submission.result.status === 'completed'
    && !submission.supersededAt && submission.evidenceRefs?.length,
  'INHERITED_REPAIR_IDENTITY_INVALID', 'The original completed Feature, contract and Submission must agree.');
  const receipts = await Promise.all(submission.evidenceRefs.map(evidenceRef =>
    readCommittedAgentResult({ state: origin, submission, evidenceRef, evidenceStore, authorityStore })));
  assert(receipts.some(Boolean), 'INHERITED_REPAIR_EVIDENCE_INVALID', 'The original completion needs committed source evidence.');
  const allowedPaths = subject.proposal.allowedPaths.filter(path =>
    original.allowedPaths.some(root => inside(root, path)));
  const owner = { ...original, allowedPaths,
    forbiddenPaths: [...new Set([...original.forbiddenPaths, ...(subject.proposal.forbiddenPaths ?? [])])],
    dependsOn: subject.proposal.dependsOn.flatMap(id => state.features.filter(item =>
      item.metadata?.approvedProposal?.id === id
      && (!item.metadata.deliveryBatch || item.metadata.deliveryBatch.phase === 'convergence')).map(item => item.id)),
    metadata: { ...original.metadata, inheritedDependencyRepair: true,
      ...(source.metadata.workflow ? { workflow: source.metadata.workflow } : {}) } };
  for (const path of candidate.repairPaths) assertFeatureFileAccess({
    feature: owner, path, policy: state.metadata.projectFilePolicy, workspaceRoot: state.metadata.workspace.root,
  });
  for (const [key, counter] of Object.entries(origin.attempts)) {
    if (counter.logicalRoot !== owner.logicalRoot) continue;
    assert(!state.attempts[key] || digestJson(state.attempts[key]) === digestJson(counter),
      'INHERITED_REPAIR_BUDGET_INVALID', 'Original accounting cannot be reset or replaced.');
    state.attempts[key] = structuredClone(counter);
  }
  const extensions = origin.metadata?.attemptBudgetExtensions?.filter(item => item.logicalRoot === owner.logicalRoot) ?? [];
  if (extensions.length) state.metadata.attemptBudgetExtensions = [
    ...(state.metadata.attemptBudgetExtensions ?? []), ...structuredClone(extensions),
  ];
  const graph = [...state.features, owner].map(item => ({ ...item }));
  applyEdges(graph, owner.id, candidate.inheritedDependents);
  validateWorkGraph(graph);
  applyEdges(state.features, owner.id, candidate.inheritedDependents);
  state.features.push(owner);
  state.submissions.push(structuredClone(submission));
  state.evidenceRefs = [...new Set([...state.evidenceRefs, ...submission.evidenceRefs])];
  return owner;
};
