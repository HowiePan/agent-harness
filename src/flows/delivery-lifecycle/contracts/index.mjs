import { stringSchema as string, stringsSchema as strings } from '../../../flow-kit/schema.mjs';

export const deliveryWorkflowId = 'delivery-lifecycle';
export const deliveryProfileId = 'delivery-lifecycle';
const amendmentReferenceSchema = { type: 'object', required: ['version', 'basePlanDigest', 'changeRequestDigest', 'deltaRef'],
  properties: { version: { const: 'plan-amendment/1' },
    basePlanDigest: { type: 'string', pattern: '^[a-f0-9]{64}$' },
    changeRequestDigest: { type: 'string', pattern: '^[a-f0-9]{64}$' },
    deltaRef: { type: 'object', required: ['path', 'sha256'], properties: {
      path: { type: 'string', minLength: 1 }, sha256: { type: 'string', pattern: '^[a-f0-9]{64}$' },
    }, additionalProperties: false }, plan: { type: 'object' },
  }, additionalProperties: false };

export const inlineDeliveryPlanSchema = {
  type: 'object',
  required: ['features', 'proposedFeatures'],
  properties: {
    features: strings,
    proposedFeatures: {
      type: 'array',
      items: {
        type: 'object',
        required: ['id', 'projectId', 'disposition', 'allowedPaths', 'dependsOn'],
        properties: {
          id: string,
          projectId: string,
          disposition: { enum: ['project-owned', 'cross-project-dependency'] },
          allowedPaths: strings,
          dependsOn: strings,
        },
        additionalProperties: true,
      },
    },
  },
  additionalProperties: true,
};
export const planReferenceSchema = {
  type: 'object',
  required: ['version', 'planRef'],
  properties: {
    version: { const: 'delivery-plan/1' },
    planRef: {
      type: 'object',
      required: ['path', 'sha256'],
      properties: { path: { type: 'string', minLength: 1 }, sha256: { type: 'string', pattern: '^[a-f0-9]{64}$' } },
      additionalProperties: false,
    },
  },
  additionalProperties: false,
};
export const deliveryPorts = Object.freeze({
  intake: 'delivery-intake-v1',
  expansion: 'delivery-expansion-v1',
  canonical: 'canonical-requirement-v1',
  plan: 'delivery-plan-v1',
  amendment: 'delivery-plan-amendment-v1',
  'plan-review': 'delivery-plan-review-v1',
  implement: 'delivery-implementation-v1',
  scope: 'delivery-scope-v1',
  docs: 'delivery-docs-v1',
  quality: 'delivery-quality-v1',
  closeout: 'quality-closeout-evidence-v1',
  certify: 'quality-certify-evidence-v1',
  review: 'delivery-review-v1',
  deliver: 'delivery-receipt-v1',
  'release-prepare': 'release-preparation-v1',
  'release-docs': 'release-documentation-audit-v1',
});

export const deliveryValueSchemas = Object.freeze({
  'delivery-plan-amendment-v1': { type: 'object', oneOf: [amendmentReferenceSchema, {
    type: 'object', required: ['version', 'basePlanDigest', 'changeRequestDigest', 'changes', 'documents'],
    properties: {
      version: { const: 'plan-amendment/1' },
      basePlanDigest: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      changeRequestDigest: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      changes: { type: 'array', maxItems: 1000, items: { type: 'object',
        required: ['path', 'expectedDigest', 'value'], properties: {
          path: { type: 'string', pattern: '^/' }, expectedDigest: { type: 'string', pattern: '^[a-f0-9]{64}$' }, value: {},
        }, additionalProperties: false } },
      documents: { type: 'array', items: { type: 'object', required: ['id', 'changes', 'resultSha256'], properties: {
        id: string, changes: { type: 'array', maxItems: 1000, items: { type: 'object',
          required: ['path', 'expectedDigest', 'value'], properties: {
            path: { type: 'string', pattern: '^/' }, expectedDigest: { type: 'string', pattern: '^[a-f0-9]{64}$' }, value: {},
          }, additionalProperties: false } }, resultSha256: { type: 'string', pattern: '^[a-f0-9]{64}$' },
      }, additionalProperties: false } },
    }, additionalProperties: false,
  }] },
  'delivery-intake-v1': { type: 'object', required: ['requirements'], properties: { requirements: strings }, additionalProperties: true },
  'delivery-expansion-v1': { type: 'object', required: ['expandedRequirements'], properties: { expandedRequirements: strings, derivedFrom: strings, assumptions: strings, unresolved: strings }, additionalProperties: true },
  'canonical-requirement-v1': { type: 'object', required: ['id', 'acceptance'], properties: { id: string, acceptance: strings }, additionalProperties: true },
  'delivery-plan-v1': { type: 'object', oneOf: [inlineDeliveryPlanSchema, planReferenceSchema] },
  'delivery-plan-review-v1': { type: 'object', required: ['approved'], properties: { approved: { type: 'boolean' }, findings: strings, resolvedFindings: strings }, additionalProperties: true },
  'delivery-implementation-v1': { type: 'object', required: ['changedFiles'], properties: { changedFiles: strings }, additionalProperties: true },
  'delivery-scope-v1': { type: 'object', required: ['resolved'], properties: { resolved: { type: 'boolean' } }, additionalProperties: true },
  'delivery-docs-v1': { type: 'object', required: ['documents'], properties: { documents: strings }, additionalProperties: true },
  'delivery-quality-v1': { type: 'object', required: ['findings'], properties: { findings: { type: 'array' } }, additionalProperties: true },
  'quality-closeout-evidence-v1': { type: 'object', required: ['priorRunId', 'sourceDigest', 'ready'], properties: { priorRunId: string, sourceDigest: string, ready: { type: 'boolean' } }, additionalProperties: true },
  'quality-certify-evidence-v1': { type: 'object', required: ['priorRunId', 'sourceDigest', 'ready'], properties: { priorRunId: string, sourceDigest: string, ready: { type: 'boolean' } }, additionalProperties: true },
  'delivery-review-v1': { type: 'object', required: ['approved'], properties: { approved: { type: 'boolean' } }, additionalProperties: true },
  'delivery-receipt-v1': { type: 'object', required: ['receiptId', 'status'], properties: { receiptId: string, status: string }, additionalProperties: true },
  'release-preparation-v1': { type: 'object', required: ['version', 'changedFiles'], properties: { version: string, changedFiles: strings }, additionalProperties: true },
  'release-documentation-audit-v1': { type: 'object', required: ['auditedFiles', 'updatedFiles', 'resolved', 'unresolved'], properties: { auditedFiles: strings, updatedFiles: strings, removedFiles: strings, resolved: strings, unresolved: strings }, additionalProperties: true },
});

/** Publish the same completion evidence required by the approved-proposal Profile. */
export const approvedImplementationValueSchema = proposal => {
  const contracts = proposal.contracts ?? [];
  const verification = proposal.verification ?? [];
  const prerequisites = proposal.externalPrerequisites ?? [];
  const verificationEntry = item => ({
    type: 'object', required: ['item', 'status'],
    properties: { item: { const: item }, status: { enum: ['completed', 'deferred'] } },
    oneOf: [
      { required: ['evidenceRefs'], properties: {
        status: { const: 'completed' }, evidenceRefs: { ...strings, minItems: 1 },
      } },
      ...(prerequisites.length ? [{ required: ['externalPrerequisite', 'reason'], properties: {
        status: { const: 'deferred' }, externalPrerequisite: { enum: prerequisites },
        reason: { ...string, pattern: '\\S' },
      } }] : []),
    ],
    additionalProperties: true,
  });
  return {
    ...structuredClone(deliveryValueSchemas['delivery-implementation-v1']),
    required: ['changedFiles', 'proposalId', 'completedContracts', 'verificationResults'],
    properties: {
      changedFiles: strings,
      proposalId: { const: proposal.id },
      completedContracts: { type: 'array', minItems: contracts.length, maxItems: contracts.length,
        uniqueItems: true, items: contracts.length ? { enum: contracts } : string },
      verificationResults: { type: 'array', minItems: verification.length, maxItems: verification.length,
        uniqueItems: true, items: verification.length ? { oneOf: verification.map(verificationEntry) } : { type: 'object' } },
    },
  };
};
