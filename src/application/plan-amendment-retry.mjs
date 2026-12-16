import { assert } from '../common/errors.mjs';
import { digestJson, withoutKeys } from '../common/canonical.mjs';
import { validateFinding } from '../kernel/quality.mjs';
import { isBoundIntervention } from './interruption-review.mjs';
import { featureContractDigest } from '../common/interruption-contract.mjs';
import {continuousPolicy} from '../common/continuous-execution.mjs';
import { AMENDMENT_RETURN_DECISION } from '../flows/delivery-lifecycle/plan-approval.mjs';
import { completedRevalidationScopeCorrection } from './amendment-completed-revalidation.mjs';
import { VISIBLE_HOST_CONVERSATION_RUNTIMES, VISIBLE_HOST_FAILED_CODES } from './visible-host-effect-journal.mjs';

const idle = state => !state.leases.some(row => row.status === 'active')
  && !state.dispatches.some(row => ['requested', 'assigned'].includes(row.status));

const failedNativeDiagnostic = (state, auxiliary, feature, blocked) => {
  if (!continuousPolicy(state) || !idle(state)
    || state.metadata.planRevision?.replacesAmendment?.preservedDraft?.providerFailure) return null;
  const attempts = state.submissions.filter(row => !row.supersededAt && auxiliary.has(row.featureId));
  if (attempts.length !== 1) return null;
  const [submission] = attempts;
  const probe = state.features.find(row => row.id === submission.featureId);
  const spec = probe?.metadata?.intervention;
  const dispatch = state.dispatches.find(row => row.dispatchId === submission.dispatchId);
  const result = submission.result;
  if (probe?.state !== 'failed-budget' || result?.status !== 'failed' || result.failureClass !== 'runtime-provider'
    || result.blocker?.kind !== 'runtime-provider' || !VISIBLE_HOST_FAILED_CODES.includes(result.blocker.code)
    || Object.keys(result.outputs ?? {}).length || submission.changedFiles?.length !== 0
    || submission.inputSourceDigest !== state.sourceDigest || submission.outputSourceDigest !== state.sourceDigest
    || spec?.sourceFeatureId !== feature.id || spec.sourceSubmissionId !== blocked.submissionId
    || spec.sourceDigest !== state.sourceDigest || spec.contractDigest !== featureContractDigest(feature)
    || !submission.evidenceRefs?.length || submission.submissionDigest !== digestJson(withoutKeys(submission, ['submissionDigest']))
    || !VISIBLE_HOST_CONVERSATION_RUNTIMES.includes(dispatch?.runtimePluginId) || dispatch.status !== 'committed'
    || dispatch.featureId !== probe.id || dispatch.sourceDigest !== state.sourceDigest
    || dispatch.submissionId !== submission.submissionId) return null;
  return submission;
};

const diagnosedExternalPrerequisite = (value, blocked) => value?.conclusion === 'external-prerequisite'
  && value.repairPaths?.length === 0 && value.resolutionActions?.some(action => action.kind === 'blocked'
    && value.contractReview?.alternatives?.some(alternative => alternative.actionId === action.id
      && alternative.state === 'protected' && alternative.attemptSubmissionIds?.includes(blocked.submissionId)));

/** Accept an earlier contract-change diagnosis only when a verified follow-up
 *  correction diagnostic was abandoned unleased by ordinary-resume. */
const interruptedContractChangeDiagnosis = ({ state, auxiliary, feature, blocked, diagnostic, row }) => {
  const value = diagnostic?.result?.outputs?.diagnosis?.value;
  if (row.state !== 'completed' || row.allowedPaths?.length !== 0 || diagnostic?.result?.status !== 'completed'
    || value?.conclusion !== 'contract-change' || !Array.isArray(value.repairPaths) || value.repairPaths.length === 0
    || !value.repairPaths.every(path => path === 'harness.json'
      || feature.allowedPaths.some(root => path === root || path.startsWith(`${root}/`)))
    || !value.contractReview?.alternatives?.some(alt => alt.state === 'protected'
      && alt.attemptSubmissionIds?.includes(blocked.submissionId))) return false;
  const assessed = state.decisions?.some(decision => decision.id === `intervention-assessed/${diagnostic.submissionId}`
    && decision.decision === 'verified'
    && decision.assessment?.disposition === 'correction-required'
    && decision.assessment?.contractReviewVerified === true
    && Array.isArray(decision.assessment?.issues) && decision.assessment.issues.length > 0
    && decision.assessment.issues.every(issue => issue.code === 'REPAIR_SCOPE_EXPANSION' && issue.path === 'harness.json'));
  if (!assessed) return false;
  const contract = featureContractDigest(feature);
  return state.features.some(followUp => auxiliary.has(followUp.id) && followUp.state === 'pending' && !followUp.submissionId
    && followUp.metadata?.intervention?.sourceFeatureId === feature.id
    && followUp.metadata.intervention.sourceSubmissionId === blocked.submissionId
    && followUp.metadata.intervention.sourceDigest === state.sourceDigest
    && followUp.metadata.intervention.contractDigest === contract
    && (followUp.metadata.intervention.correctionOf === diagnostic.submissionId
      || state.metadata?.interruptionLedger?.some(entry => entry.id === followUp.id
        && entry.correctionOf === diagnostic.submissionId))
    && state.dispatches.some(dispatch => dispatch.featureId === followUp.id && dispatch.status === 'superseded'
      && !state.leases.some(lease => lease.dispatchId === dispatch.dispatchId)
      && state.recoveryArchives?.some(archive => archive.mode === 'ordinary-resume'
        && archive.generation === dispatch.generation)));
};

const verifiedInScopeContractChange = ({ state, feature, blocked, diagnostic, row, value }) =>
  row?.state === 'completed' && row.allowedPaths?.length === 0 && diagnostic?.result?.status === 'completed'
  && value?.conclusion === 'contract-change' && Array.isArray(value.repairPaths)
  && (value.repairPaths.length === 0 || (
    (feature.allowedPaths ?? []).length > 0
    && value.repairPaths.every(path => feature.allowedPaths.some(root => path === root || path.startsWith(`${root}/`)))
    && state.decisions?.some(decision => decision.id === `intervention-assessed/${diagnostic.submissionId}`
      && decision.decision === 'verified'
      && decision.assessment?.disposition === 'blocked'
      && decision.assessment?.contractReviewVerified === true)
    && value.contractReview?.alternatives?.some(alt => alt.state === 'protected'
      && alt.attemptSubmissionIds?.includes(blocked.submissionId))
  ));

const matchesCarriedFinding = (finding, saved) => {
  const original = saved?.openFindings?.find(row => row.id === finding.id);
  const reviews = [saved?.rejectedReview?.submission, ...(saved?.priorRejectedReviews ?? []).map(row => row.submission)].filter(Boolean);
  return original?.status === 'open' && finding.status === 'open'
    && typeof finding.openedAt === 'string' && reviews.some(review => review?.result?.findings?.some(row => row.id === finding.id))
    && digestJson(finding) === digestJson(validateFinding({ ...original, source: 'authority-snapshot', openedAt: finding.openedAt }));
};

export const hasCompletedAmendmentWork = state => state.submissions.some(row => row.result?.status === 'completed'
  && !state.features.some(feature => feature.id === row.featureId && isBoundIntervention(state, feature)));

export const returnedAmendmentDraft = state => {
  const decision = state.decisions?.find(row => row.id === AMENDMENT_RETURN_DECISION);
  if (!decision || decision.actor !== 'operator' || decision.decision !== 'returned'
    || decision.projectId !== state.projectId || decision.runId !== state.runId || decision.sourceDigest !== state.sourceDigest
    || !['closure-blocked', 'superseded'].includes(state.status) || !idle(state)
    || state.metadata?.commandIntent?.action !== 'amend' || state.metadata.operatorStop?.requested
    || state.decisions.some(row => row.id === 'implementation-plan-approved')
    || state.findings.some(row => row.status !== 'resolved')) return null;
  const review = state.submissions.findLast(row => !row.supersededAt && row.result?.status === 'completed'
    && row.result.outputs?.['plan-review']);
  const planner = state.submissions.findLast(row => !row.supersededAt && row.result?.status === 'completed'
    && row.result.outputs?.amendment);
  const deltaRef = planner?.result.outputs.amendment.value.deltaRef;
  if (!deltaRef || digestJson(deltaRef) !== digestJson(decision.deltaRef ?? null)
    || review?.result.outputs['plan-review'].value.approved !== true
    || planner.submissionDigest !== decision.plannerSubmissionDigest || review.submissionDigest !== decision.reviewSubmissionDigest
    || decision.digest !== digestJson(withoutKeys(decision, ['recordedAt', 'digest']))) return null;
  return { planner, review, decision };
};

/** A rejected candidate remains unapproved input after a bounded planning failure. */
export const rejectedAmendmentDraftEvidence = state => {
  if (state.metadata?.commandIntent?.action !== 'amend'
    || state.metadata.operatorStop?.requested
    || state.decisions?.some(row => row.id === 'implementation-plan-approved' && row.decision === 'approved')
    || state.features.some(row => !isBoundIntervention(state, row) && !['version-planning', 'plan-review'].includes(row.metadata?.stage))) return null;
  const auxiliary = new Set(state.features.filter(row => isBoundIntervention(state, row)).map(row => row.id));
  const submitted = state.submissions.filter(row => !row.supersededAt && !auxiliary.has(row.featureId));
  const stage = row => state.features.find(feature => feature.id === row.featureId)?.metadata?.stage;
  const reviews = submitted.filter(row => stage(row) === 'plan-review' && row.result?.status === 'completed');
  if (reviews.some(row => row.result.outputs?.['plan-review']?.value?.approved === true)) return null;
  const review = reviews.at(-1), decision = review?.result.outputs?.['plan-review']?.value;
  const planner = submitted.findLast(row => stage(row) === 'version-planning' && row.result?.status === 'completed');
  const blocked = submitted.at(-1), failure = blocked?.result;
  const feature = state.features.find(row => row.id === blocked?.featureId);
  const revision = state.metadata.planRevision, candidate = planner?.result.outputs?.amendment?.value;
  const priorDraft = revision?.replacesAmendment?.preservedDraft;
  const rounds = (feature?.metadata?.planReviewRound ?? 1) - 1 + (priorDraft?.reviewRoundsUsed ?? 0);
  const priorPrerequisites = priorDraft?.retriedPrerequisites ?? [];
  const prerequisiteKey = failure?.blocker?.code && decision?.findings?.length
    ? digestJson({ code: failure.blocker.code, findings: [...decision.findings].sort() }) : null;
  let externalDiagnosis = null, scopeDiagnosis = null;
  const formatBlocked = failure?.failureClass === 'protected-plan-blocker'
    && failure.blocker?.kind === 'protected' && failure.blocker.code === 'PLAN_AMENDMENT_TOO_LARGE';
  const reconciliationEligible = failure?.failureClass === 'scope-blocker' && failure.blocker?.kind === 'scope'
    && Number.isInteger(feature?.metadata?.planReviewRound) && feature.metadata.planReviewRound >= 2
    && (continuousPolicy(state) || Number.isInteger(state.profile?.config?.planReviewLimit) && rounds < state.profile.config.planReviewLimit)
    && (feature.allowedPaths ?? []).length > 0
    && feature.allowedPaths.every(path => path === revision?.amendmentScope?.artifactRoot);
  const reconciliationDiagnosed = reconciliationEligible && state.features.filter(row => auxiliary.has(row.id)).reverse().some(row => {
      const spec = row.metadata.intervention;
      const diagnostic = state.submissions.find(item => item.submissionId === row.submissionId);
      const value = diagnostic?.result?.outputs?.diagnosis?.value;
      const external = prerequisiteKey && !priorPrerequisites.includes(prerequisiteKey)
        && diagnosedExternalPrerequisite(value, blocked);
      const scopeChange = verifiedInScopeContractChange({ state, feature, blocked, diagnostic, row, value })
        || interruptedContractChangeDiagnosis({ state, auxiliary, feature, blocked, diagnostic, row });
      const valid = spec.sourceFeatureId === feature.id && spec.sourceSubmissionId === blocked.submissionId
        && spec.sourceDigest === state.sourceDigest && spec.contractDigest === featureContractDigest(feature)
        && value?.sourceSubmissionId === spec.sourceSubmissionId && value.contractDigest === spec.contractDigest
        && (value.conclusion === 'unresolved' || external || scopeChange)
        && diagnostic.changedFiles?.length === 0 && diagnostic.inputSourceDigest === state.sourceDigest
        && diagnostic.outputSourceDigest === state.sourceDigest && diagnostic.evidenceRefs?.length
        && diagnostic.submissionDigest === digestJson(withoutKeys(diagnostic, ['submissionDigest']))
        && state.dispatches.some(dispatch => dispatch.dispatchId === diagnostic.dispatchId
          && dispatch.status === 'committed' && dispatch.submissionId === diagnostic.submissionId);
      if (valid && external) externalDiagnosis = diagnostic;
      if (valid && scopeChange) scopeDiagnosis = diagnostic;
      return valid;
  });
  const providerFailure = reconciliationEligible && !reconciliationDiagnosed
    ? failedNativeDiagnostic(state, auxiliary, feature, blocked) : null;
  const reconciliationBlocked = reconciliationDiagnosed || providerFailure;
  const expectedFeatures = [...revision?.amendmentScope?.featureIds ?? [],
    ...Object.values(revision?.amendmentScope?.featureSplits ?? []).flatMap(split => {
      // The exact materialized review may include registered appended children.
      const prefix = split.prefix;
      const children = prefix ? (decision?.reviewedFeatureIds ?? []).filter(id => id.startsWith(prefix) && id.length > prefix.length
        && !revision.parentPlan?.proposedFeatures?.some(row => row.id === id)) : [];
      return children.length <= split.maxNewFeatures ? children : [];
    })];
  if (!revision || !candidate?.deltaRef || candidate.plan || candidate.version !== 'plan-amendment/1'
    || candidate.basePlanDigest !== revision.parentPlanDigest || candidate.changeRequestDigest !== revision.changeRequestDigest
    || !candidate.deltaRef.path?.startsWith(`${revision.amendmentScope.artifactRoot}/`)
    || !/^[a-f0-9]{64}$/.test(candidate.deltaRef.sha256 ?? '')
    || decision?.approved !== false || !Array.isArray(decision.findings) || !decision.findings.length
    || !Array.isArray(decision.reviewedFeatureIds)
    || decision.basePlanDigest !== revision.parentPlanDigest || !/^[a-f0-9]{64}$/.test(decision.deltaDigest ?? '')
    || digestJson([...decision.reviewedFeatureIds].sort()) !== digestJson([...new Set(expectedFeatures)].sort())
    || failure?.status !== 'blocked' || !(formatBlocked || reconciliationBlocked)
    || feature?.metadata?.stage !== 'version-planning' || feature.state !== 'blocked'
    || digestJson(feature.blocker) !== digestJson(failure.blocker)
    || blocked.outputSourceDigest !== state.sourceDigest
    || !(submitted.indexOf(planner) < submitted.indexOf(review) && submitted.indexOf(review) < submitted.indexOf(blocked))
    || [planner, review, blocked].some(row => !row.submissionId || !row.evidenceRefs?.length
      || row.submissionDigest !== digestJson(withoutKeys(row, ['submissionDigest']))
      || !state.dispatches.some(dispatch => dispatch.dispatchId === row.dispatchId && dispatch.status === 'committed'
        && dispatch.submissionId === row.submissionId))) return null;
  // A review can reaffirm a carried Finding without opening a duplicate.
  const openFindings = (state.findings ?? []).filter(row => row.status !== 'resolved');
  const matchesNewFinding = row => row.status === 'open' && typeof row.openedAt === 'string'
    && (review.result.findings ?? []).some(intent => digestJson(row) === digestJson(validateFinding({
      ...intent, source: 'review', featureId: review.featureId, evidenceRefs: review.evidenceRefs,
      status: 'open', openedAt: row.openedAt,
    })));
  const decisionFindingIds = new Set((decision.findings ?? []).map(item => typeof item === 'string'
    ? /^([A-Za-z0-9][A-Za-z0-9._/-]*)(?:$|\s+\[P[0-3]\](?::|\s|$))/.exec(item)?.[1] ?? item
    : item?.id).filter(Boolean));
  const isCarriedFinding = row => Boolean(scopeDiagnosis) && decisionFindingIds.has(row.id)
    && matchesCarriedFinding(row, priorDraft);
  if (openFindings.some(row => !isCarriedFinding(row) && !matchesNewFinding(row))) return null;
  const hasCarried = openFindings.some(isCarriedFinding);
  const allCarriedOnly = hasCarried && openFindings.every(isCarriedFinding);
  const priorOriginEntry = hasCarried && !allCarriedOnly ? {
    submissionId: priorDraft.rejectedReview.submissionId,
    evidenceRefs: priorDraft.rejectedReview.evidenceRefs,
    originRunId: priorDraft.rejectedReview.originRunId ?? revision.replacesAmendment.runId,
    submission: priorDraft.rejectedReview.submission,
  } : null;
  const priorRejectedReviews = priorOriginEntry ? [priorOriginEntry, ...(priorDraft.priorRejectedReviews ?? [])] : [];
  return { planner, review, blocked, openFindings,
    ...(reconciliationBlocked ? { reviewRoundsUsed: rounds } : {}),
    ...(scopeDiagnosis ? { scopeDiagnosis } : {}),
    ...(allCarriedOnly ? { findingOrigin: { ...priorDraft.rejectedReview,
      originRunId: priorDraft.rejectedReview.originRunId ?? revision.replacesAmendment.runId } } : {}),
    ...(priorRejectedReviews.length ? { priorRejectedReviews } : {}),
    ...(externalDiagnosis ? { externalDiagnosis } : {}),
    ...(providerFailure ? { providerFailure, earlierPlanners: submitted.filter(row => row !== planner
      && stage(row) === 'version-planning' && row.result?.status === 'completed') } : {}),
    ...(externalDiagnosis || priorPrerequisites.length ? { retriedPrerequisites: [
      ...priorPrerequisites, ...(externalDiagnosis ? [prerequisiteKey] : []),
    ] } : {}) };
};

const preserveRejectedDraft = evidence => ({ acceptance: 'unaccepted-requires-planning-and-review',
  ...(evidence.reviewRoundsUsed ? { reviewRoundsUsed: evidence.reviewRoundsUsed } : {}),
  ...(evidence.retriedPrerequisites ? { retriedPrerequisites: evidence.retriedPrerequisites } : {}),
  ...(evidence.providerFailure ? { providerFailure: { submissionId: evidence.providerFailure.submissionId,
    evidenceRefs: evidence.providerFailure.evidenceRefs } } : {}),
  deltaRef: structuredClone(evidence.planner.result.outputs.amendment.value.deltaRef),
  rejectedReview: structuredClone(evidence.findingOrigin ?? { submissionId: evidence.review.submissionId, evidenceRefs: evidence.review.evidenceRefs,
    value: structuredClone(evidence.review.result.outputs['plan-review'].value),
    ...(evidence.openFindings.length ? { submission: structuredClone(evidence.review) } : {}) }),
  ...(evidence.priorRejectedReviews?.length ? { priorRejectedReviews: structuredClone(evidence.priorRejectedReviews) } : {}),
  ...(evidence.findingOrigin ? { latestRejectedReview: { submissionId: evidence.review.submissionId,
    evidenceRefs: [...evidence.review.evidenceRefs], value: structuredClone(evidence.review.result.outputs['plan-review'].value),
    checkpoints: structuredClone(evidence.review.result.checkpoints ?? []) } } : {}),
  ...(evidence.openFindings.length ? { openFindings: structuredClone(evidence.openFindings) } : {}),
  correctedDraft: { submissionId: evidence.blocked.submissionId, evidenceRefs: evidence.blocked.evidenceRefs,
    changedFiles: evidence.blocked.changedFiles, outputSourceDigest: evidence.blocked.outputSourceDigest } });

/** A fresh, source-bound diagnostic may justify registering a bounded batch correction.
 * The rejected candidate and its open review remain unapproved inherited input. */
export const diagnosedAmendmentScopeEvidence = state => {
  const revision = state.metadata?.planRevision, ref = revision?.replacesAmendment;
  const rejection = rejectedAmendmentDraftEvidence(state);
  const local = rejection?.scopeDiagnosis ? rejection : null;
  const saved = local ? preserveRejectedDraft(local) : ref?.preservedDraft;
  const review = saved?.rejectedReview?.submission;
  const auxiliary = new Set(state.features.filter(row => isBoundIntervention(state, row)).map(row => row.id));
  const submissions = state.submissions.filter(row => !row.supersededAt && !auxiliary.has(row.featureId));
  const blocked = submissions.at(-1), feature = state.features.find(row => row.id === blocked?.featureId);
  const committed = row => row?.evidenceRefs?.length
    && row.submissionDigest === digestJson(withoutKeys(row, ['submissionDigest']))
    && state.dispatches.some(item => item.dispatchId === row.dispatchId && item.status === 'committed'
      && item.submissionId === row.submissionId);
  if (state.metadata?.commandIntent?.action !== 'amend'
    || state.decisions?.some(row => row.id === 'implementation-plan-approved' && row.decision === 'approved')
    || saved?.acceptance !== 'unaccepted-requires-planning-and-review'
    || !saved.deltaRef || saved.rejectedReview?.submissionId !== review?.submissionId
    || review?.result?.outputs?.['plan-review']?.value?.approved !== false
    || review.result.outputs['plan-review'].value.basePlanDigest !== revision.parentPlanDigest
    || review.submissionDigest !== digestJson(withoutKeys(review, ['submissionDigest']))
    || !review.evidenceRefs?.length || review.changedFiles?.length !== 0
    || review.inputSourceDigest !== review.outputSourceDigest
    || !Number.isInteger(saved.reviewRoundsUsed) || saved.reviewRoundsUsed < 1
    || !continuousPolicy(state)&&saved.reviewRoundsUsed >= state.profile?.config?.planReviewLimit
    || (local ? blocked !== local.blocked : submissions.length !== 1) || blocked.result?.status !== 'blocked'
    || blocked.result.failureClass !== 'scope-blocker' || blocked.result.blocker?.kind !== 'scope'
    || feature?.metadata?.stage !== 'version-planning' || feature.state !== 'blocked'
    || digestJson(feature.blocker) !== digestJson(blocked.result.blocker)
    || !(feature.allowedPaths?.length > 0) || feature.allowedPaths.some(path => path !== revision.amendmentScope.artifactRoot)
    || state.features.some(row => !auxiliary.has(row.id) && !['version-planning', 'plan-review'].includes(row.metadata?.stage))
    || blocked.outputSourceDigest !== state.sourceDigest || !committed(blocked)) return null;
  const open = (state.findings ?? []).filter(row => row.status !== 'resolved');
  if (!saved.openFindings?.length || open.length !== saved.openFindings.length
    || !local && open.some(row => !matchesCarriedFinding(row, saved))) return null;
  // Use the latest diagnostic, including any bounded correction; an earlier
  // scope-expanding repairPaths claim cannot override its corrected outcome.
  const diagnostic = local?.scopeDiagnosis ?? state.submissions.findLast(row => !row.supersededAt && auxiliary.has(row.featureId));
  const probe = state.features.find(row => row.id === diagnostic?.featureId), spec = probe?.metadata.intervention;
  const value = diagnostic?.result?.outputs?.diagnosis?.value;
  if (probe?.state !== 'completed' || probe.allowedPaths?.length !== 0 || diagnostic?.result?.status !== 'completed'
    || spec.sourceFeatureId !== feature.id || spec.sourceSubmissionId !== blocked.submissionId
    || spec.sourceDigest !== state.sourceDigest || spec.contractDigest !== featureContractDigest(feature)
    || value?.conclusion !== 'contract-change' || (!verifiedInScopeContractChange({ state, feature, blocked, diagnostic, row: probe, value }) && diagnostic !== local?.scopeDiagnosis)
    || value.sourceSubmissionId !== blocked.submissionId || value.contractDigest !== spec.contractDigest
    || diagnostic.changedFiles?.length !== 0 || diagnostic.inputSourceDigest !== state.sourceDigest
    || diagnostic.outputSourceDigest !== state.sourceDigest || !committed(diagnostic)) return null;
  return { blocked, diagnostic, preservedDraft: { ...structuredClone(saved),
    rejectedReview: { ...structuredClone(saved.rejectedReview),
      originRunId: saved.rejectedReview.originRunId ?? (local ? state.runId : ref.runId) },
    correctedDraft: { submissionId: blocked.submissionId, evidenceRefs: blocked.evidenceRefs,
      changedFiles: blocked.changedFiles, outputSourceDigest: blocked.outputSourceDigest },
    scopeCorrection: { submissionId: diagnostic.submissionId, evidenceRefs: diagnostic.evidenceRefs,
      sourceSubmissionId: blocked.submissionId, sourceDigest: state.sourceDigest, contractDigest: spec.contractDigest } } };
};

const preservedDraft = state => state.metadata?.unacceptedPlanningResult ? {
  evidenceRef: state.metadata.unacceptedPlanningResult.evidenceRef,
  deltaRef: state.metadata.unacceptedPlanningResult.deltaRef,
  observedSourceDigest: state.metadata.unacceptedPlanningResult.observedSourceDigest,
  acceptance: 'unaccepted-requires-planning-and-review',
} : (() => {
  const returned = returnedAmendmentDraft(state);
  if (returned) {
    const { decision } = returned;
    const reviewRoundsUsed = (state.metadata.planRevision.replacesAmendment?.preservedDraft?.reviewRoundsUsed ?? 0)
      + state.submissions.filter(row => !row.supersededAt && row.result?.status === 'completed'
        && row.result.outputs?.['plan-review']).length;
    return { acceptance: 'unaccepted-requires-planning-and-review', deltaRef: decision.deltaRef,
      reviewRoundsUsed, returnedReview: { decisionDigest: decision.digest, planDigest: decision.planDigest,
        artifactDigest: decision.artifactDigest, deltaDigest: decision.deltaDigest, issues: decision.issues } };
  }
  const correction = diagnosedAmendmentScopeEvidence(state);
  if (correction) return correction.preservedDraft;
  const evidence = rejectedAmendmentDraftEvidence(state);
  return evidence ? preserveRejectedDraft(evidence) : null;
})();

export const incompleteAmendmentDraft = state => {
  if (state.metadata?.commandIntent?.action !== 'amend' || !continuousPolicy(state)
    || !['ready', 'superseded'].includes(state.status) || !idle(state)
    || state.metadata?.operatorStop?.requested || state.findings?.some(row => row.status !== 'resolved')
    || hasCompletedAmendmentWork(state)
    || state.decisions?.some(row => row.id === 'implementation-plan-approved' && row.decision === 'approved')) return false;
  const planners = state.features.filter(row => row.metadata?.stage === 'version-planning');
  if (planners.length !== 1 || planners[0].state !== 'blocked'
    || state.features.some(row => !isBoundIntervention(state, row)
      && row !== planners[0] && !(row.metadata?.stage === 'plan-review' && row.state === 'pending'))) return false;
  const last = state.submissions.findLast(row => row.featureId === planners[0].id && !row.supersededAt);
  return Boolean(last && ['planning-incomplete', 'environment-blocker'].includes(last.result?.failureClass)
    && ['failed', 'blocked'].includes(last.result.status) && last.outputSourceDigest === state.sourceDigest
    && digestJson(last.result.blocker) === digestJson(planners[0].blocker)
    && last.evidenceRefs?.length && last.submissionDigest === digestJson(withoutKeys(last, ['submissionDigest']))
    && state.dispatches.some(row => row.dispatchId === last.dispatchId && row.status === 'committed'
      && row.submissionId === last.submissionId));
};

const diagnosedExternalToolchainExpansion = state => {
  if (!incompleteAmendmentDraft(state)) return false;
  const planner = state.features.find(row => row.metadata?.stage === 'version-planning');
  const blocked = state.submissions.findLast(row => row.featureId === planner?.id && !row.supersededAt);
  if (!blocked || blocked.result?.failureClass !== 'environment-blocker' || blocked.result?.blocker?.kind !== 'toolchain') return false;
  const auxiliary = new Set(state.features.filter(row => isBoundIntervention(state, row)).map(row => row.id));
  return state.features.filter(row => auxiliary.has(row.id)).some(row => {
    const spec = row.metadata?.intervention;
    const diagnostic = state.submissions.find(item => item.submissionId === row.submissionId);
    const value = diagnostic?.result?.outputs?.diagnosis?.value;
    return row.state === 'completed' && row.allowedPaths?.length === 0
      && spec?.sourceFeatureId === planner.id && spec.sourceSubmissionId === blocked.submissionId
      && spec.sourceDigest === state.sourceDigest && spec.contractDigest === featureContractDigest(planner)
      && diagnostic?.result?.status === 'completed' && diagnostic.changedFiles?.length === 0
      && diagnostic.inputSourceDigest === state.sourceDigest && diagnostic.outputSourceDigest === state.sourceDigest
      && diagnostic.evidenceRefs?.length
      && diagnostic.submissionDigest === digestJson(withoutKeys(diagnostic, ['submissionDigest']))
      && state.dispatches.some(item => item.dispatchId === diagnostic.dispatchId
        && item.status === 'committed' && item.submissionId === diagnostic.submissionId)
      && value?.sourceSubmissionId === blocked.submissionId && value.contractDigest === spec.contractDigest
      && value.conclusion === 'external-prerequisite' && value.repairPaths?.length === 0;
  });
};

const repairableRejectedDraft = state => {
  if (state.status !== 'ready' || !idle(state)) return false;
  const rejected = rejectedAmendmentDraftEvidence(state);
  return rejected ? !rejected.scopeDiagnosis : incompleteAmendmentDraft(state);
};

export const isBlockedAmendmentDraft = state => state.metadata?.commandIntent?.action === 'amend'
  && state.status === 'ready' && idle(state)
  && !state.findings?.some(row => row.status !== 'resolved')
  && state.features.some(row => row.metadata?.stage === 'version-planning' && row.state === 'blocked'
    && row.blocker?.kind === 'scope')
  && (state.submissions.some(row => row.result?.status === 'blocked' && row.result.failureClass === 'scope-blocker')
    || state.metadata.unacceptedPlanningResult?.evidenceRef && state.submissions.length === 0)
  && !hasCompletedAmendmentWork(state);

const batchCheckCommandCorrection = ({ added, before, revision }) => {
  if (added.length !== 2) return null;
  const command = added.find(path => path.includes('/command/'));
  const match = /^(\/proposedFeatures\/(0|[1-9][0-9]*)\/deliveryBatches)\/(0|[1-9][0-9]*)\/checks\/(0|[1-9][0-9]*)\/command\/(0|[1-9][0-9]*)$/.exec(command ?? '');
  if (!match) return null;
  const [, batches, proposalIndex, batchIndex, checkIndex, argIndex] = match;
  const proposal = revision.parentPlan?.proposedFeatures?.[Number(proposalIndex)];
  const batch = proposal?.deliveryBatches?.[Number(batchIndex)];
  const argv = batch?.checks?.[Number(checkIndex)]?.command;
  const valid = before.planPointers.includes(batches) && before.documents.every(doc => doc.allowedPointers.includes(batches))
    && Array.isArray(argv) && argv.length > 0 && argv.length === Number(argIndex)
    && typeof batch.verification?.[Number(checkIndex)] === 'string'
    && added.includes(`${batches}/${batchIndex}/verification/${checkIndex}`);
  return valid ? proposal : null;
};

const extendsScope = (state, after) => {
  const same = (a, b) => digestJson(a) === digestJson(b);
  const includes = (a, b) => a.every(value => b.includes(value));
  const revision = state.metadata.planRevision;
  const before = revision.amendmentScope;
  if (!before || !after) return false;
  const sameFeatures = same(before.featureIds, after.featureIds);
  const completedCorrection = isBlockedAmendmentDraft(state) && completedRevalidationScopeCorrection(state, after);
  const completedIds = new Set((revision.implementationBaselines ?? []).flatMap(row => row.completed ?? [])
    .map(row => row.proposalId));
  const addsCompletedPointer = (previous, next) => next.some(path => {
    if (previous.includes(path)) return false;
    const match = /^\/proposedFeatures\/(0|[1-9][0-9]*)(?:\/|$)/.exec(path);
    return match && completedIds.has(revision.parentPlan?.proposedFeatures?.[Number(match[1])]?.id);
  });
  const completedBoundaryChanged = addsCompletedPointer(before.planPointers, after.planPointers)
    || after.documents.some((document, index) => addsCompletedPointer(before.documents[index]?.allowedPointers ?? [], document.allowedPointers));
  // Only a scope-blocked draft with no authored output may append existing
  // project-owned work to its registered review boundary.
  const diagnosed = diagnosedAmendmentScopeEvidence(state);
  const batchCorrection = () => {
    if (!diagnosed || !same(before.batchPolicy ?? null, after.batchPolicy ?? null)
      || !same(before.featureSplits ?? [], after.featureSplits ?? [])) return false;
    const added = after.planPointers.filter(path => !before.planPointers.includes(path));
    const ownsIncompleteProposal = proposal => proposal && after.featureIds.includes(proposal.id)
      && proposal.projectId === state.projectId && proposal.disposition === 'project-owned' && proposal.deliveryBatches?.length
      && !revision.implementationBaselines?.some(baseline => baseline.completed?.some(item => item.proposalId === proposal.id));
    const wholeBatches = added.length > 0 && added.every(path => {
      const match = /^\/proposedFeatures\/(0|[1-9][0-9]*)\/deliveryBatches$/.exec(path);
      return match && ownsIncompleteProposal(revision.parentPlan?.proposedFeatures?.[Number(match[1])]);
    });
    const addedFeatures = same(before.featureIds, after.featureIds.slice(0, before.featureIds.length))
      ? after.featureIds.slice(before.featureIds.length) : [];
    const coversProposalBatch = (pointers, index) => pointers.includes('/proposedFeatures')
      || pointers.includes(`/proposedFeatures/${index}`)
      || pointers.includes(`/proposedFeatures/${index}/deliveryBatches`);
    const coveredExpansion = added.length === 0 && addedFeatures.length > 0 && addedFeatures.every(id => {
      const index = (revision.parentPlan?.proposedFeatures ?? []).findIndex(item => item.id === id);
      return index >= 0 && ownsIncompleteProposal(revision.parentPlan.proposedFeatures[index])
        && coversProposalBatch(before.planPointers, index)
        && before.documents.every(doc => coversProposalBatch(doc.allowedPointers, index));
    });
    const commandCorrection = sameFeatures && diagnosed.preservedDraft.latestRejectedReview
      && same(before.planPointers, after.planPointers.slice(0, before.planPointers.length))
      && ownsIncompleteProposal(batchCheckCommandCorrection({ added, before, revision }));
    if (!wholeBatches && !commandCorrection && !coveredExpansion) return false;
    return before.documents.every((doc, index) => {
      const next = after.documents[index];
      return next && same(next.allowedPointers.filter(path => !doc.allowedPointers.includes(path)).sort(), [...added].sort())
        && (!commandCorrection || same(doc.allowedPointers, next.allowedPointers.slice(0, doc.allowedPointers.length)));
    });
  };
  const expandsFeatures = () => (isBlockedAmendmentDraft(state) && !state.metadata.unacceptedPlanningResult
    && !state.submissions.some(row => row.changedFiles?.length) || batchCorrection() || diagnosedExternalToolchainExpansion(state))
    && !state.decisions?.some(row => row.id === 'implementation-plan-approved' && row.decision === 'approved')
    && after.featureIds.length > before.featureIds.length
    && same(before.featureIds, after.featureIds.slice(0, before.featureIds.length))
    && after.featureIds.slice(before.featureIds.length).every(id => revision.parentPlan?.proposedFeatures?.some(item =>
      item.id === id && item.projectId === state.projectId && item.disposition === 'project-owned')
      && !revision.implementationBaselines?.some(baseline => baseline.completed?.some(item => item.proposalId === id)))
    && same(before.batchPolicy ?? null, after.batchPolicy ?? null)
    && (before.featureSplits ?? []).every(split => (after.featureSplits ?? []).some(item => same(split, item)));
  return before && after && same(before.version, after.version) && same(before.artifactRoot, after.artifactRoot)
    && (!completedBoundaryChanged || completedCorrection)
    && (!diagnosed || batchCorrection() || completedCorrection)
    && (sameFeatures || expandsFeatures() || completedCorrection)
    && (same(before.completedFeatureRevalidations ?? [], after.completedFeatureRevalidations ?? []) || completedCorrection)
    && (!completedCorrection || same(before.batchPolicy ?? null, after.batchPolicy ?? null)
      && same(before.featureSplits ?? [], after.featureSplits ?? []))
    && same(before.baselineCompatibilityPaths ?? [], after.baselineCompatibilityPaths ?? [])
    && includes(before.planPointers, after.planPointers)
    && before.documents.length === after.documents.length
    && before.documents.every((doc, index) => {
      const next = after.documents[index];
      return same(doc.id, next.id) && same(doc.source, next.source) && same(doc.outputPath, next.outputPath)
        && includes(doc.allowedPointers, next.allowedPointers);
    });
};

// A diagnosed repair to a registered preparation file can keep the exact
// amendment scope. The replacement still verifies the original sealed draft.
const diagnosedPreparationRepair = (state, scope) => {
  const previous = state.metadata.planRevision?.amendmentScope;
  if (!previous || !scope || !idle(state) || state.metadata.operatorStop?.requested
    || digestJson(previous) !== digestJson(scope)) return false;
  const diagnosis = diagnosedAmendmentScopeEvidence(state);
  const paths = diagnosis?.blocked.result.blocker.repairCandidatePaths;
  return Array.isArray(paths) && paths.length > 0
    && paths.every(path => previous.baselineCompatibilityPaths?.includes(path));
};

/** A new human command may replace only a verified, idle and unaccepted draft. */
export const selectAmendmentRetry = ({ states, intent, parentRunId, parentPlanDigest, request, scope, artifactDigest = null }) => {
  const candidates = states.filter(state => !['closed', 'failed', 'incomplete', 'superseded'].includes(state.status)
    && state.metadata?.commandIntent?.action === 'amend'
    && state.metadata.commandIntent.target === intent.target
    && state.metadata.commandIntent.workflowId === intent.workflowId);
  assert(candidates.length <= 1, 'PLAN_AMENDMENT_RETRY_AMBIGUOUS', 'More than one unfinished amendment exists.');
  if (!candidates.length) return null;
  const prior = candidates[0];
  const revision = prior.metadata.planRevision;
  const sameRequest = revision?.changeRequestDigest === digestJson(request);
  const returned = returnedAmendmentDraft(prior);
  const providerFailure = rejectedAmendmentDraftEvidence(prior)?.providerFailure;
  const runtimeChanged = /^[a-f0-9]{64}$/.test(artifactDigest ?? '')
    && /^[a-f0-9]{64}$/.test(prior.artifactDigest ?? '') && artifactDigest !== prior.artifactDigest;
  // Support-only changes keep the old immutable Plan. A verified runtime repair
  // requires a new Run, without inventing a scope edit just to unblock retry.
  if (sameRequest && !runtimeChanged && !returned) return null;
  const preparationRepair = sameRequest && runtimeChanged && prior.status === 'ready'
    && diagnosedPreparationRepair(prior, scope);
  assert((isBlockedAmendmentDraft(prior) || sameRequest && returned || sameRequest && runtimeChanged && repairableRejectedDraft(prior)
    || preparationRepair
    || !sameRequest && idle(prior) && prior.status === 'ready'
      && (diagnosedAmendmentScopeEvidence(prior) || diagnosedExternalToolchainExpansion(prior)))
    && prior.metadata.commandIntent.selector === intent.selector
    && revision.parentRunId === parentRunId && revision.parentPlanDigest === parentPlanDigest
    && (!providerFailure || sameRequest && runtimeChanged)
    && (preparationRepair || extendsScope(prior, scope))
    && (!sameRequest || digestJson(revision.amendmentScope) === digestJson(scope)),
  'PLAN_AMENDMENT_RETRY_UNSAFE', 'A retry must preserve the exact base, selector and artifact identity. Scoped batch corrections require a committed contract-change diagnosis, unapproved ancestry, unchanged policy and remaining review allowance.');
  return { runId: prior.runId, revision: prior.revision, authorityDigest: prior.authorityDigest,
    lifecyclePlanDigest: prior.metadata.lifecyclePlanDigest, sourceDigest: prior.sourceDigest,
    ...(preservedDraft(prior) ? { preservedDraft: preservedDraft(prior) } : {}),
    ...(runtimeChanged ? { replacementArtifactDigest: artifactDigest } : {}) };
};

export const matchesAmendmentRetry = (state, plan) => {
  const ref = plan.intent?.planRevision?.replacesAmendment;
  const runtimeRepair = Boolean(ref?.replacementArtifactDigest
    && /^[a-f0-9]{64}$/.test(state.artifactDigest ?? '')
    && ref.replacementArtifactDigest !== state.artifactDigest
    && ref.replacementArtifactDigest === plan.harness?.artifactDigest);
  const returned = returnedAmendmentDraft(state);
  const providerFailure = rejectedAmendmentDraftEvidence(state)?.providerFailure;
  const currentRevision = plan.intent?.planRevision;
  const preparationRepair = runtimeRepair && ['ready', 'superseded'].includes(state.status)
    && state.metadata.planRevision?.changeRequestDigest === currentRevision.changeRequestDigest
    && diagnosedPreparationRepair(state, currentRevision.amendmentScope);
  return Boolean(ref && ref.runId === state.runId && ref.revision === state.revision
    && ref.authorityDigest === state.authorityDigest && ref.lifecyclePlanDigest === state.metadata.lifecyclePlanDigest
    && ref.sourceDigest === state.sourceDigest && (isBlockedAmendmentDraft(state)
      || idle(state) && ['ready', 'superseded'].includes(state.status)
        && (diagnosedAmendmentScopeEvidence(state) || diagnosedExternalToolchainExpansion(state))
      || runtimeRepair && repairableRejectedDraft(state) || returned)
    && digestJson(ref.preservedDraft ?? null) === digestJson(preservedDraft(state))
    && state.metadata.commandIntent.selector === plan.intent.selector
    && state.metadata.planRevision.parentRunId === plan.intent.planRevision.parentRunId
    && state.metadata.planRevision.parentPlanDigest === plan.intent.planRevision.parentPlanDigest
    && (!providerFailure || runtimeRepair && state.metadata.planRevision.changeRequestDigest === plan.intent.planRevision.changeRequestDigest)
    && (!returned || state.metadata.planRevision.changeRequestDigest === plan.intent.planRevision.changeRequestDigest)
    && (!ref.replacementArtifactDigest || runtimeRepair)
    && (state.metadata.planRevision.changeRequestDigest !== plan.intent.planRevision.changeRequestDigest
      || (runtimeRepair || returned) && digestJson(state.metadata.planRevision.amendmentScope) === digestJson(plan.intent.planRevision.amendmentScope))
    && (preparationRepair || extendsScope(state, plan.intent.planRevision.amendmentScope)));
};
