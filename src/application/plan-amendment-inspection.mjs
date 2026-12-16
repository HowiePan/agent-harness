import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { assert } from '../common/errors.mjs';
import { canonicalChunks, digestJson, matchesPinnedTextDigest } from '../common/canonical.mjs';
import { assertNoLinkPath } from '../common/paths.mjs';
import { captureWorkspace } from '../common/workspace-snapshot.mjs';
import { selectPlanRevisionParent, preparePlanRevisionIntent } from './plan-revision.mjs';
import { assertAmendmentDocumentPins, readPlanAmendmentScope } from './plan-amendment-artifacts.mjs';
import { captureAmendmentBaselines } from './plan-amendment-baseline.mjs';
import { readPlanRevisionHistory } from './plan-revision-history.mjs';

/** Shared read-only inspection for current bindings and future-source migration previews. */
export const inspectPlanAmendment = async ({ project, selector, workflowId, workspaceRoot, authorityStore, evidenceStore }) => {
  const request = project.policy?.planChangeRequests?.[selector];
  assert(request, 'PLAN_AMENDMENT_SCOPE_REQUIRED', 'Select an exact registered change request.');
  const scope = await readPlanAmendmentScope(request, workspaceRoot);
  const lookup = { action: 'amend', target: request.target, workflowId, selector };
  const states = await readPlanRevisionHistory(authorityStore, project.id, lookup);
  const parent = selectPlanRevisionParent({ intent: lookup, states });
  const context = preparePlanRevisionIntent({ intent: lookup, states, project, sourceDigest: parent?.sourceDigest, amendmentScope: scope });
  assertAmendmentDocumentPins(context.planRevision);
  for (const document of scope.documents) {
    const path = assertNoLinkPath(workspaceRoot, resolve(workspaceRoot, document.source.path), 'amendment input');
    assert(matchesPinnedTextDigest(await readFile(path), document.source.sha256),
      'PLAN_AMENDMENT_INPUT_STALE', `Amendment input changed: ${document.source.path}`);
  }
  const snapshot = await captureWorkspace(workspaceRoot, { excluded: project.workspace.excluded ?? [] });
  const baselines = await captureAmendmentBaselines({ states, revision: context.planRevision,
    snapshot, evidenceStore, project, authorityStore });
  // JSON.stringify silently drops undefined fields; command planning uses strict
  // canonical JSON. Readiness must exercise that same serialization boundary.
  for (const chunk of canonicalChunks(baselines)) { void chunk; }
  return { kind: 'plan-amendment-inspection', projectId: project.id, projectRevision: project.revision ?? null,
    workflowId, selector, changeRequestDigest: digestJson(request), workspaceSourceDigest: snapshot.digest,
    baseRunId: parent.runId, basePlanDigest: context.planRevision.parentPlanDigest,
    scope, idleImplementationRuns: context.planRevision.affectedImplementationRuns,
    replacesAmendment: context.planRevision.replacesAmendment ?? null,
    baselines: baselines.map(item => ({ runId: item.runId, sourceDigest: item.sourceDigest,
      snapshotEvidenceRef: item.snapshotEvidenceRef, completedProposalIds: item.completed.map(entry => entry.proposalId) })),
    commandReady: true, executionReady: false, runCreated: false, implementationStarted: false };
};
