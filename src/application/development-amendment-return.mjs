import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { assert } from '../common/errors.mjs';
import { digestJson, sha256, withoutKeys } from '../common/canonical.mjs';
import { assertNoLinkPath, safeSegment } from '../common/paths.mjs';
import { captureWorkspace } from '../common/workspace-snapshot.mjs';
import { ExtensionRegistry } from '../platform/extensions/registry.mjs';
import { AMENDMENT_RETURN_DECISION, planApprovalSnapshot } from '../flows/delivery-lifecycle/plan-approval.mjs';
import { createHarness } from './harness.mjs';
import { verifyDevelopmentSourceManifest } from './development-source.mjs';
import { createLocalDevelopmentInvocation } from './local-development-invocation.mjs';
import { loadProjectHarnessConfig } from './project-initialization.mjs';
import { verifyReturnedAmendmentWorkspace } from './plan-amendment-draft-artifacts.mjs';

const mismatch = 'DEVELOPMENT_AMENDMENT_RETURN_SCOPE_MISMATCH';

export const amendmentReturnDecision = ({ state, request, expectedRevision, commandId, workspaceDigest = state.sourceDigest }) => {
  const scope = state.metadata?.planRevision?.amendmentScope;
  assert(commandId && Number.isSafeInteger(expectedRevision) && scope && state.status === 'closure-blocked'
    && state.metadata.commandIntent?.action === 'amend' && !state.metadata.operatorStop?.requested
    && !state.leases.some(row => row.status === 'active')
    && !state.dispatches.some(row => ['requested', 'assigned'].includes(row.status))
    && state.features.every(row => row.state === 'completed')
    && state.findings.every(row => row.status === 'resolved')
    && !state.decisions.some(row => row.id === 'implementation-plan-approved'),
  mismatch, 'Only an idle, independently reviewed and unapproved amendment may be returned.');
  const issues = request?.issues;
  assert(Array.isArray(issues) && issues.length > 0 && issues.length <= 20
    && new Set(issues.map(row => row?.id)).size === issues.length && issues.every(row => row
      && Object.keys(row).length === 3 && /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(row.id ?? '')
      && scope.featureIds.includes(row.featureId) && typeof row.summary === 'string'
      && row.summary.trim().length >= 16 && row.summary.length <= 3000),
  mismatch, 'Provide distinct, actionable issues bound to registered amendment Features.');
  const snapshot = planApprovalSnapshot(state);
  const committed = port => state.submissions.findLast(row => !row.supersededAt && row.result?.status === 'completed'
    && row.result.outputs?.[port]);
  const planner = committed('amendment');
  const review = committed('plan-review');
  const deltaRef = planner?.result.outputs.amendment.value.deltaRef;
  assert(snapshot?.reviewApproved && request.projectId === state.projectId && request.runId === state.runId
    && request.planDigest === snapshot.planDigest && request.artifactDigest === snapshot.artifactDigest
    && deltaRef?.path.startsWith(`${scope.artifactRoot}/`) && planner.outputSourceDigest === state.sourceDigest
    && [planner, review].every(row => row?.evidenceRefs.length && row.submissionDigest === digestJson(withoutKeys(row, ['submissionDigest']))),
  mismatch, 'Return must bind the exact independently reviewed Plan, Markdown and committed amendment delta.');
  const decision = { id: AMENDMENT_RETURN_DECISION, actor: 'operator', decision: 'returned',
    projectId: state.projectId, runId: state.runId, sourceDigest: state.sourceDigest, workspaceDigest,
    planDigest: snapshot.planDigest, artifactDigest: snapshot.artifactDigest, deltaRef,
    deltaDigest: review.result.outputs['plan-review'].value.deltaDigest,
    plannerSubmissionDigest: planner.submissionDigest, reviewSubmissionDigest: review.submissionDigest,
    issues, expectedRevision, commandId };
  const previous = state.decisions.find(row => row.id === decision.id);
  assert(previous ? previous.digest === digestJson(decision) : state.revision === expectedRevision,
    mismatch, 'The reviewed Authority revision or the exact recorded return has changed.');
  return { decision, review, recorded: Boolean(previous) };
};

export const returnDevelopmentAmendment = async ({ manifestFile, request, expectedRevision, commandId, checkOnly = false }) => {
  const { manifest, releaseIdentity } = await verifyDevelopmentSourceManifest(manifestFile);
  await createLocalDevelopmentInvocation(manifest);
  const config = await loadProjectHarnessConfig(manifest.configPath, { projectRoot: manifest.projectRoot });
  const registry = new ExtensionRegistry({ dataRoot: manifest.dataRoot, controlRoot: manifest.controlRoot, developmentMode: true });
  const harness = await createHarness({ controlRoot: manifest.controlRoot, dataRoot: manifest.dataRoot, releaseIdentity,
    extensions: await registry.loadInstalled(), strictProjectIdentity: false, initializeStorage: false });
  const project = await harness.projectRegistry.get(config.request.binding.projectId);
  const state = await harness.authorityStore.read(project.id, request.runId);
  const workspace = await captureWorkspace(project.workspace.root, { excluded: project.workspace.excluded ?? [] });
  const { decision, review, recorded } = amendmentReturnDecision({ state, request, expectedRevision, commandId, workspaceDigest: workspace.digest });
  assert(workspace.root === resolve(manifest.projectRoot) && workspace.root === resolve(state.metadata.workspace.root),
    mismatch, 'The registered and reviewed workspace must match the local checkout.');
  await harness.lineageStore.assertActive(project.id, state.metadata.logicalTaskKey, state.runId);
  const reviewPath = assertNoLinkPath(manifest.dataRoot, resolve(manifest.dataRoot, 'outputs',
    safeSegment(project.id, 'projectId'), safeSegment(state.runId, 'runId'), 'plan-review.md'), 'plan review');
  assert(sha256(await readFile(reviewPath)) === decision.artifactDigest, mismatch, 'The sealed review Markdown has changed.');
  await verifyReturnedAmendmentWorkspace({ draft: state, review, snapshot: workspace, evidenceStore: harness.evidenceStore, project });
  const next = checkOnly || recorded ? state : (await harness.kernel.recordDecision(project.id, state.runId, decision,
    { expectedRevision, commandId })).state;
  return { projectId: project.id, runId: state.runId, revision: next.revision, returnRecorded: recorded || !checkOnly,
    planDigest: decision.planDigest, artifactDigest: decision.artifactDigest, issueIds: decision.issues.map(row => row.id),
    runCreated: false, featureExecutionStarted: false };
};
