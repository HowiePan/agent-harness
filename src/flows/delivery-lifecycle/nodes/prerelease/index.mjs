import { deliveryNode, deliveryTask } from '../node.mjs';

export const releasePrepareNode = deliveryNode('release-prepare', 'release-prepare', 'release-preparation', [], {
  task: deliveryTask({
    role: { id: 'release-preparer', description: 'Prepares version identity without changing functional behavior.' },
    objective: 'Align the declared release version and public package identity with the approved development clearance.',
    instructions: ['Read the pinned development clearance and current version identity.', 'Preserve any declared package-version semantic version when distinct from the delivery batch target.', 'Update only the declared version metadata paths when alignment is required.', 'Report all exact changes and verify that no functional implementation changed.'],
    steps: [{ id: 'inspect', instruction: 'Inspect version metadata and clearance.' }, { id: 'update', instruction: 'Set the release version in declared metadata files.' }, { id: 'verify', instruction: 'Verify version identity and report exact changes.' }],
    acceptance: ['Every release identity reports the target version.', 'Functional source is unchanged.', 'The typed result lists exact changed files.'],
    inputs: [
      { id: 'development-clearance', source: 'intent', path: 'developmentClearance', required: true, description: 'Pinned development clearance Receipt.' },
      { id: 'package-version', source: 'intent', path: 'packageVersion', required: false, description: 'Expected package manifest semantic version when distinct from the delivery batch target.' },
    ],
  }),
});

export const releaseDocsNode = deliveryNode('release-docs', 'release-docs', 'release-documentation', ['release-prepare'], {
  task: deliveryTask({
    role: { id: 'release-documentation-auditor', description: 'Audits the entire project-declared release documentation corpus and finalizes release status before candidate freeze.' },
    objective: 'Finalize all configured current and historical documentation—including transitioning the target release and any prior released versions to formal released status—so the frozen prerelease snapshot is ready for promotion without further file edits.',
    instructions: [
      'Use the project-owned pinned documentation scope, not an inferred list.',
      'Inspect every declared main file and every existing file under declared directories, including older version history.',
      'Because release/publish promotes the frozen prerelease snapshot without modifying workspace files, update the target version (and any prior already-released version still marked in-certification, pending-release, or unreleased) to formal released status across all configured docs (root guides, changelog, version index, version doc, project plan, and requirements index).',
      'Compare behavior, public API, examples, version claims, links, and earlier omissions with current source and immutable evidence.',
      'Correct supported omissions and contradictions; preserve historical receipts and identify any issue that cannot be verified.',
      'Return every audited file, every updated file, resolved issues, and unresolved issues.',
    ],
    steps: [
      { id: 'inventory', instruction: 'Enumerate the complete configured document corpus.' },
      { id: 'audit', instruction: 'Cross-check release status markers, current claims, and historical claims against source and evidence.' },
      { id: 'repair', instruction: 'Finalize target/prior release status markers and update all supported gaps inside the declared scope before candidate freeze.' },
      { id: 'report', instruction: 'Report exact coverage and unresolved issues.' },
    ],
    acceptance: [
      'Every configured document has an audit disposition.',
      'Target version and any prior released versions are marked as formally released across all configured docs before candidate freeze (no stale in-certification/pending-release status remains).',
      'Known historical and current discrepancies are corrected with evidence.',
      'Unresolved contradictions block candidate creation.',
    ],
    inputs: [{ id: 'documentation-scope', source: 'intent', path: 'releaseDocumentation', required: true, description: 'Project-owned expanded documentation scope and digest.' }],
  }),
});
