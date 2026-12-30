import { deliveryNode, deliveryTask } from '../node.mjs';
import { expansionNode } from '../expansion/index.mjs';

export const intakeNode = deliveryNode('intake', 'requirements-intake', 'requirement-intake', [], {
  task: deliveryTask({
    role: { id: 'requirements-analyst', description: 'Collects authoritative delivery requirements without inventing scope.' },
    objective: 'Build a complete, source-grounded intake for the selected delivery target.',
    instructions: [
      'Inspect the approved command intent and relevant project sources, including declared read-only referencePaths.',
      'Treat the command target version/name selected by the user as already chosen; do NOT raise whether to create or schedule that target version as a missing decision or ambiguity solely because older index docs list it as unscheduled.',
      'Record established project rules (architecture, determinism, neutrality, compatibility/migration, and cross-project decoupling policies) directly as constraints, never as missing decisions.',
      'Separate explicit requirements, assumptions, genuinely unresolved ambiguities, constraints, and true missing business decisions.',
    ],
    steps: [{ id: 'collect', instruction: 'Collect every authoritative requirement and its source.' }, { id: 'normalize', instruction: 'Normalize duplicates and expose only genuine unresolved ambiguities or missing business decisions without re-asking settled command intent or standing project rules.' }],
    acceptance: ['Every discovered requirement is represented once with its scope and source.', 'Settled command target intent and standing project policies are recorded as constraints rather than missing decisions.', 'The delivery-intake-v1 output is complete and evidence-backed.'],
  }),
});

export const canonicalNode = deliveryNode('canonical', 'canonical-requirement', 'canonical-requirement', ['expansion'], {
  task: deliveryTask({
    role: { id: 'requirements-owner', description: 'Converts the approved intake into one canonical delivery contract.' },
    objective: 'Produce the single canonical requirement that governs the remaining delivery lifecycle.',
    instructions: [
      'Consume the typed expansion output and its recommended classifications.',
      'Define exact in-scope and out-of-scope boundaries and testable acceptance criteria.',
      'Treat the user-selected command target and established repository rules (architecture, determinism, migration/compatibility, cross-project decoupling) as binding constraints, NOT unresolved decisions.',
      'Keep unresolved strictly to genuine business scope choices, conflicts, or unverified factual gaps; carry each candidate item with a clear recommended disposition instead of dumping everything into unresolved.',
    ],
    steps: [{ id: 'consolidate', instruction: 'Consolidate the expanded requirements into one internally consistent contract with clear recommended dispositions.' }, { id: 'bound', instruction: 'Specify scope boundaries, binding constraints, measurable acceptance criteria, and only true remaining user decisions.' }],
    acceptance: ['The canonical requirement has a stable identity, non-empty acceptance criteria, and clear per-item dispositions.', 'Command target confirmation and standing project policies are not listed as unresolved decisions.', 'The canonical-requirement-v1 output is ready for concise user confirmation.'],
  }),
});

export const intakeNodes = [intakeNode, expansionNode, canonicalNode];
