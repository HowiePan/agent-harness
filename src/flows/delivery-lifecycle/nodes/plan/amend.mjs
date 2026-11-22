import { deliveryNode, deliveryTask } from '../node.mjs';
import { deliveryPlanningInstructions } from '../../delivery-batches.mjs';
import { sourceExitPlanningInstructions, sourceExitReviewInstruction } from '../../plan-source-exits.mjs';
import { stagedDeliveryInstructions } from '../../staged-delivery.mjs';

const inputs = [
  { id: 'approved-base', source: 'intent', path: 'planRevision', required: true,
    description: 'Immutable approved plan, exact base digests and registered amendmentScope; inspection input, never permission to rewrite the base.' },
  { id: 'change-request', source: 'intent', path: 'changeRequest', required: true,
    description: 'The exact registered dependency/ownership amendment and its acceptance criteria.' },
];

export const amendNode = deliveryNode('plan', 'amend', 'version-planning', [], {
  portKey: 'amendment',
  task: deliveryTask({
    role: { id: 'plan-amender', description: 'Authors only a bounded delta against an approved immutable plan.' },
    objective: 'Resolve the registered local planning defect without regenerating unchanged plan content.',
    instructions: [
      'Inspect the approved base and current source consumers. Restrict every modification to amendmentScope and trace it to the registered change request.',
      'Author a delta file with version, basePlanDigest, changeRequestDigest, changes and documents. Each change has path, expectedDigest of its original JSON value and replacement value. In the final delivery-plan-amendment-v1 output return the materializer outputValue: version, basePlanDigest, changeRequestDigest and deltaRef {path,sha256}. Do not transcribe a large patch or provide a machine-derived plan.',
      'Keep original proposal identities, final architecture, protected effects and unrelated acceptance unchanged. Only registered amendmentScope.featureSplits permit appended project-owned child proposals with splitFrom and the exact registered prefix. Retain the original proposal as convergence owner, all its contracts/checks and its budget ancestry; do not rename/delete/reorder originals. Children retain original prerequisites, remain inside original paths and feed the convergence owner. Respect native signatures, source lifetimes and consumer wiring.',
      'When amendmentScope.batchPolicy is registered, give every affected owned Feature explicit deliveryBatches within its maxBatchesPerFeature (at most 20). Each batch needs id, objective, acceptance, verification and sizing {basis,reserve}. Size by complete behavior chains and implementation/consumer/proof/integration costs, not a certificate quota. Do not compress oversized work to meet the count. Scenario coverage is applicability across development situations, never a required single-dispatch completion percentage. Reviewers must assess estimates and complete obligation coverage; the count alone is not proof of fit.',
      'Write the draft delta only inside amendmentScope.artifactRoot. Use the official dev amendment-materialize command with the verified development manifest, this Run ID and --patch <draft.json>. It generates immutable content-addressed document copies, amendment.json, changes.md and plan.json, rebinds references, and returns compact outputValue with the exact delta reference. Application verifies that file, preserves the native result and records a digest-bound resolution Receipt.',
      'Do not edit any base plan/inventory or implementation source. A materializer scope, identity or graph rejection is not permission to weaken its checks. Return an exact protected blocker if this change requires broader Replan.',
      'After review rejection, produce a corrected delta against the same original base. New delta bytes use a new generated directory; retain prior review artifacts and findings.',
      'If planRevision.replacesAmendment.preservedDraft contains latestRejectedReview, read its checkpoints and correct the preserved deltaRef under the newly registered scope. The earlier rejectedReview identifies the original Authority Findings, which remain open until independently verified.',
      'If planRevision.replacesAmendment.preservedDraft contains returnedReview, load the exact prior deltaRef and correct the returnedReview.issues against the same original approved base. Preserve unrelated delta entries and never edit the prior candidate files. Materialize a new candidate for independent review.',
      'Before a consumer-allocation scope blocker, reconcile exact consumers/assertions to existing executable owners and their complete compilation closures. Include ordered shared-helper writers, focused selectors, actual remaining mechanism/consumer/proof/integration costs and each unchanged batch capacity. Do this planning analysis within the registered artifactRoot; missing estimates alone do not prove a protected contract change. Keep convergence as verification after its concrete development producers. If the complete work does not fit, identify the smallest necessary protected pointer with evidence; never compress estimates or drop assertions.',
      'When planRevision.recoveryDraft is present, inspect its digest-bound candidate and evidence first. Reuse verified draft work and helper checkpoints under the current resource policy. It is unaccepted input: validate or correct it against this original base, materialize under this Run, and require fresh independent review and exact human approval. Do not transfer planning completion or old approval.',
      'When the recovery draft includes reviewFeedback, address its findings and findingDetails against the exact recovered delta before materializing a correction. This feedback is a verified native observation of a rejection without an Authority Submission or Finding.',
      'When recoveryDraft.priorReview is present, validate each of its findings against the recovered delta before deciding whether a correction is needed. The recovered delta has not been independently reviewed.',
      'Avoid retransmitting unchanged contracts in whole-array replacements. The materializer supports --compact to derive an exactly equivalent smaller delta from pinned originals. An op:add entry creates only an absent object member or ordered numeric array tail and pins expectedDigest to its original parent. The complete project-local artifact delta must fit 16 MiB of compact lossless JSON. Compaction preserves scope, graph, source identity and review requirements.',
      ...sourceExitPlanningInstructions,
      'For affected evidence-sensitive obligations, verify baseline capability and prerequisite provenance, availability, preparation owner and check. Distinguish old behavior from new capabilities and migration mechanisms. Resolve uncertain applicability during bounded planning, or identify the exact minimal contract decision; never invent historical inputs or strengthen unchanged acceptance. Reviewers verify the mapping for every affected criterion.',
    ],
    inputs,
    steps: [
      { id: 'impact', instruction: 'Trace the registered defect through all live producers, references and consumers; record the precise affected boundaries.' },
      { id: 'patch', instruction: 'Author bounded replacements with original-value digests and evidence for each change.' },
      { id: 'materialize', instruction: 'Use deterministic materialization; inspect graph, references and unchanged content before returning the delta.' },
    ],
    constraints: ['No business implementation, base-file rewriting, unregistered feature splits, acceptance deletion or Authority edits.',
      'Apply bounded delivery rules to registered affected proposals; unchanged proposals retain their immutable policy.', ...deliveryPlanningInstructions.slice(1)],
    acceptance: ['Every delta entry has a registered bound, exact preimage and source-backed reason.',
      'Generated artifacts reproduce the delta and preserve unchanged plan content.',
      'Dependencies are acyclic and all referenced inputs exist; every affected retirement and consumer has an executable owner and check.'],
  }),
});

export const amendReviewNode = deliveryNode('plan-review', 'plan-review', 'plan-review', ['plan'], {
  readOnly: true,
  task: deliveryTask({
    role: { id: 'plan-amendment-reviewer', description: 'Independently reviews the bounded delta and its consumer/producer impact.' },
    objective: 'Approve only a coherent local amendment with unchanged unrelated contracts and complete affected acceptance.',
    instructions: [
      'Remain read-only. Inspect the typed amendment, immutable base, generated full plan and exact source evidence. Review the delta and affected consumer/producer boundaries; unchanged Features are checked by deterministic equality and whole-graph/reference validation, not regenerated.',
      'Check all registered change requirements, every affected native declaration/signature, source retirement deadline, dependency, module/manifest/Schema/test path and acceptance owner. Follow references into downstream consumers even when they are outside the write scope.',
      'Reject unregistered changes, missing producer capabilities, cycles, dangling or prematurely retired types, dropped assertions, historical binaries substituted for fresh-port acceptance, and unsupported API withdrawal. Report actionable findings; do not expand scope silently.',
      sourceExitReviewInstruction,
      'Return plan-review with approved, findings, basePlanDigest, deltaDigest and reviewedFeatureIds. Bind basePlanDigest to the original approved base, deltaDigest to the exact typed amendment and reviewedFeatureIds to every registered affected Feature. An old review or user approval cannot approve this delta.',
      'When planRevision.replacesAmendment.preservedDraft contains a rejected review, inspect its candidate, corrected draft, latestRejectedReview checkpoints when present, and every openFindings entry. Those Findings remain open. For each verified fix, report its exact ID in plan-review.resolvedFindings and a checkpoint with that ID, status resolved, a specific summary and non-empty evidence. Keep unresolved IDs in the typed findings; do not duplicate existing Authority Findings in top-level findings. Approval alone closes none.',
      'If planRevision.replacesAmendment.preservedDraft contains returnedReview, compare against its exact prior deltaRef. Verify every returned issue and report a specific evidence checkpoint for each issue ID. Preserve unrelated changes from the prior candidate. A review of the unchanged candidate is insufficient.',
      'When planRevision.recoveryDraft.priorReview is present, independently verify each listed finding against the submitted candidate and report an evidence checkpoint for each verified fix. Keep any remaining issue in the review findings.',
    ],
    inputs,
    steps: [{ id: 'inspect', instruction: 'Inspect the delta, impact boundary, deterministic artifacts and all registered acceptance.' },
      { id: 'decide', instruction: 'Return a digest-bound independent review; preserve unresolved Finding identities.' }],
    constraints: ['No writes, implementation, inherited approval or implicit scope expansion.',
      ...stagedDeliveryInstructions,
      'Verify affected evidence-sensitive baseline capabilities, actual input provenance/availability and preparation owner/check. Reject unsupported historical requirements and silent acceptance reductions; unresolved applicability requires a precise bounded planning finding.',
      'For bounded-delivery/2 scope, review moderate session sizing/cohesion, the 20-delivery estimate including reserve, all four original obligation kinds, dependency/proof input order, exact checks and stable shared budget ancestry. Reject tiny repetitive slices, giant sessions disguised by estimates, and missing final convergence. Scenario applicability is not a dispatch completion quota.'],
    acceptance: ['The exact delta and affected Feature set are reviewed independently.',
      'No affected contract, producer, consumer or check is left without an executable owner.'],
  }),
});
