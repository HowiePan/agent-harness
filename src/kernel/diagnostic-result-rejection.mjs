import { digestJson, withoutKeys } from '../common/canonical.mjs';

const hostAdapterFormatErrors = new Set([
  'ANTIGRAVITY_SUBAGENT_RESULT_INVALID',
  'CODEX_COLLABORATION_RESULT_JSON_INVALID',
  'CODEX_COLLABORATION_RESULT_SCHEMA_INVALID',
]);
const formatErrors = new Set([
  'VISIBLE_RESULT_SCHEMA_INVALID', 'RESULT_OUTPUT_PORT_INVALID',
  'RESULT_OUTPUT_PORTS_MISMATCH', 'RESULT_OUTPUT_SCHEMA_ID_MISMATCH',
  'RESULT_OUTPUT_VALUE_SCHEMA_INVALID', 'RESULT_OUTPUT_BUDGET_EXCEEDED',
  ...hostAdapterFormatErrors,
]);
const isDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

export const isDiagnosticFormatFailure = (feature, submission) =>
  feature?.kind === 'execution-diagnostic' && ['blocked', 'failed-budget'].includes(feature.state)
  && submission && feature.submissionId === submission.submissionId && !submission.supersededAt
  && submission.result?.status === 'failed' && submission.result.failureClass === 'runtime-contract'
  && formatErrors.has(submission.result.blocker?.code) && submission.changedFiles?.length === 0;

export const readCommittedAgentResult = async ({ state, submission, evidenceRef, evidenceStore, authorityStore }) => {
  if (submission.submissionDigest !== digestJson(withoutKeys(submission, ['submissionDigest']))) return null;
  const { metadata, bytes } = await evidenceStore.read(evidenceRef);
  if (metadata.projectId !== state.projectId || metadata.featureId !== submission.featureId
    || metadata.dispatchId !== submission.dispatchId || metadata.sourceDigest !== submission.inputSourceDigest
    || metadata.epoch !== submission.epoch || metadata.generation !== submission.generation
    || !metadata.labels.includes('agent-result')) return null;
  const origin = metadata.runId === state.runId ? state : await authorityStore?.read(state.projectId, metadata.runId);
  if (origin !== state && !origin?.submissions.some(item => item.submissionId === submission.submissionId
    && item.submissionDigest === submission.submissionDigest)) return null;
  const dispatch = origin.dispatches.find(item => item.dispatchId === submission.dispatchId);
  const lease = origin.leases.find(item => item.leaseId === submission.leaseId);
  if (dispatch?.status !== 'committed' || dispatch.featureId !== submission.featureId || dispatch.submissionId !== submission.submissionId
    || dispatch.sourceDigest !== submission.inputSourceDigest
    || lease?.status !== 'committed' || lease.dispatchId !== dispatch.dispatchId || lease.agentId !== submission.agentId
    || !lease.runtimeReceipt) return null;
  const record = JSON.parse(bytes.toString('utf8'));
  if (record.inputSourceDigest !== submission.inputSourceDigest || record.outputSourceDigest !== submission.outputSourceDigest
    || record.sourceSnapshotRef !== dispatch.sourceSnapshotRef || digestJson(record.result) !== digestJson(submission.result)) return null;
  return { dispatch, lease, record };
};

export const readDiagnosticResultRejection = async ({ state, feature, submission, evidenceStore, authorityStore }) => {
  if (!isDiagnosticFormatFailure(feature, submission) || submission.featureId !== feature.id
    || submission.inputSourceDigest !== state.sourceDigest || submission.outputSourceDigest !== state.sourceDigest
    || submission.evidenceRefs?.length !== 1) return null;
  const evidenceRef = submission.evidenceRefs[0];
  const attested = await readCommittedAgentResult({ state, submission, evidenceRef, evidenceStore, authorityStore });
  if (!attested) return null;
  const { dispatch, lease, record } = attested;
  const rejection = record.runtimeEvidence?.resultRejection;
  const host = record.runtimeEvidence?.hostResultReceipt;
  const expectedHostResultDigest = hostAdapterFormatErrors.has(rejection?.code)
    ? digestJson(submission.result)
    : rejection?.nativeOutputDigest;
  if (rejection?.kind !== 'result-rejected-receipt' || rejection.version !== '1.0'
    || rejection.receiptDigest !== digestJson(withoutKeys(rejection, ['receiptDigest']))
    || rejection.code !== submission.result.blocker.code || !Array.isArray(rejection.errors)
    || !rejection.errors.every(error => typeof error === 'string')
    || rejection.dispatchId !== dispatch.dispatchId || rejection.agentId !== lease.agentId
    || rejection.packetDigest !== dispatch.packetDigest || rejection.promptDigest !== lease.runtimeReceipt.prompt?.promptDigest
    || rejection.resultContractDigest !== dispatch.execution?.result?.contractDigest
    || !isDigest(rejection.nativeOutputDigest) || !isDigest(rejection.observationRequestDigest)
    || host?.rejectionDigest !== rejection.receiptDigest || host.resultDigest !== expectedHostResultDigest
    || host.agentId !== lease.agentId || host.dispatchId !== dispatch.dispatchId || host.operation !== 'result'
    || host.observationRequestDigest !== rejection.observationRequestDigest
    || (lease.runtimeReceipt.hostSpawnReceipt?.effectId && host.effectId !== lease.runtimeReceipt.hostSpawnReceipt.effectId)
    || (lease.runtimeReceipt.hostSpawnReceipt?.provider && host.provider !== lease.runtimeReceipt.hostSpawnReceipt.provider)) return null;
  return { evidenceRef, rejection };
};
