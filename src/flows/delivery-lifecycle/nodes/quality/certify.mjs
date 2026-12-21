import { deliveryNode } from '../node.mjs';

export const certifyNode = deliveryNode('certify', 'certify', 'quality-certify', [], {
  readOnly: true,
  outputChecks: [{ portId: 'certify', path: 'ready', operator: 'equals', value: true }],
  task: {
    role: { id: 'quality-certify-verifier', description: 'Checks pinned prior quality evidence and current workspace readiness before fresh final Gates.' },
    objective: 'Confirm that prior quality review evidence holds with zero open Findings so fresh final Gates can re-certify the current source.',
    instructions: ['Inspect the pinned quality certify snapshot and current workspace identity.', 'Confirm every carried Finding is resolved with evidence.', 'Report readiness or a precise blocker without modifying source or claiming final Gates have passed.'],
    inputs: [{ id: 'target', source: 'intent', path: 'target', required: true, description: 'The version being re-certified.' }],
    steps: [{ id: 'inspect', instruction: 'Check the prior Run and resolved Finding evidence pinned to this re-certification.' }, { id: 'report', instruction: 'Report readiness or a precise blocker without modifying source.' }],
    constraints: ['Remain read-only.', 'Do not count this check as a full quality review.', 'Do not claim final Gate or clearance approval before Harness records them.'],
    acceptance: ['Prior quality review evidence and current source identity are explicitly checked.', 'Every resolved Finding has authoritative resolution evidence.'],
    evidenceRequirements: ['Cite the pinned quality target, prior Run identity, and current source digest.'],
  },
});
