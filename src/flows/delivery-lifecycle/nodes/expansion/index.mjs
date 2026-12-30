import { deliveryNode, deliveryTask } from '../node.mjs';

export const expansionNode = deliveryNode('expansion', 'requirement-expansion', 'requirement-expansion', ['intake'], {
  task: deliveryTask({
    role: { id: 'requirements-expander', description: 'Expands the intake requirement direction against the bound project without inventing unrelated scope.' },
    objective: 'Derive a complete, source-grounded requirement set by combining the intake direction with the bound project documents and actual project state.',
    instructions: [
      'Consume the typed intake output.',
      'Read the bound requirement/version documents, declared read-only referencePaths, and relevant project files within the Feature allowlist.',
      'Expand each requirement direction into concrete, testable requirements and edge cases grounded in observed project reality.',
      'For every candidate requirement from external reference sources, provide an explicit evidence-based recommended disposition (for example: already-covered, recommended-primitive, recommended-config-or-consumer, needs-reprobe, or out-of-scope).',
      'Do NOT turn the user-selected command target or standing project rules (architecture, migration/compatibility, cross-project decoupling) into unresolved items; reserve unresolved strictly for genuine scope choices, conflicts, or unverified factual gaps.',
    ],
    steps: [{ id: 'expand', instruction: 'Expand every intake requirement direction into concrete requirements with explicit recommended dispositions.' }, { id: 'ground', instruction: 'Ground each derived requirement in bound documents or observed project evidence.' }, { id: 'reconcile', instruction: 'Keep only genuine scope decisions, conflicts, or unverified factual gaps in unresolved without re-asking settled intent or standing rules.' }],
    acceptance: ['Every intake requirement direction is expanded or explicitly left unchanged with reason.', 'Derived requirements cite bound-document or project evidence and carry recommended dispositions.', 'Unresolved contains only genuine remaining decisions or unverified gaps.', 'The delivery-expansion-v1 output is complete and evidence-backed.'],
  }),
});

export const expansionNodes = [expansionNode];
