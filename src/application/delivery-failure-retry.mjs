import {digestJson} from '../common/canonical.mjs';
import {submissionAttempt} from '../kernel/attempt-budget.mjs';
import {executionBudgetBlocked,continuousPolicy} from '../common/continuous-execution.mjs';
import {taskFailureStreak} from '../common/task-repetition.mjs';
import {processFailureRecovery} from './execution-fault.mjs';
import {registeredVerificationOutputs} from './registered-verification-outputs.mjs';
import {inspectDeliveryToolchain} from './delivery-toolchain.mjs';
import {hasResourceHeadroom} from '../platform/plugins/execution/resource-guard.mjs';
import {gateFallbackLimits,gateResourceLimits} from '../platform/plugins/execution/resource-policy.mjs';

const isToolchainResolutionFailure = (receipt, metadata) => {
  const envelope = receipt.executorReceipt;
  const payload = envelope?.payload;
  const error = payload?.environmentError;
  return metadata.labels?.includes('delivery-verification') && envelope?.pluginId === 'delivery-process-verification'
    && envelope.type === 'receipt' && payload.operation === 'gate'
    && payload.status === 'environment-failed' && payload.exitCode === null && !payload.resourceReceipt
    && !payload.startedAt && receipt.timing?.processMs === 0 && receipt.check
    && payload.gateId === receipt.key?.gateId && payload.gateId === `delivery-check-${digestJson(receipt.check)}`
    && /^[a-f0-9]{64}$/.test(receipt.key.toolchainDigest ?? '')
    && (error?.stage === 'toolchain-resolution'
      // Pre-stage receipts from this producer used a dedicated message and
      // never entered the process executor on this path.
      || (!error?.stage && error?.message?.startsWith('Required toolchain file is unavailable: ')));
};

const toolchainRecovered = async (state, approved, receipt) => {
  const root = state.metadata?.workspace?.root;
  if (!root || receipt.check.command[0] !== approved.command[0]) return false;
  try {
    const current = await inspectDeliveryToolchain(approved, root);
    return Boolean(current.executable && !current.error && current.digest !== receipt.key.toolchainDigest);
  } catch { return false; }
};

const isHostHeadroomRejection = (receipt, metadata) => {
  const envelope = receipt.executorReceipt;
  const host = envelope?.payload;
  return metadata.labels?.includes('delivery-verification') && envelope?.pluginId === 'delivery-process-verification'
    && envelope.type === 'receipt' && host.operation === 'gate' && host.gateId === receipt.key?.gateId
    && host.gateId === `delivery-check-${digestJson(receipt.check)}`
    && host.status === 'environment-failed' && host.exitCode === null && host.signal === null
    && !host.resourceReceipt && host.stdout === '' && host.stderr === ''
    && host.environmentError?.code === 'RESOURCE_HOST_HEADROOM_LOW';
};

const deliveryOwnerRetryPrefix = review =>
  `Inspect and repair the failed approved check ${review.checkId} at source ${review.sourceDigest}.`;

// A failed deterministic check is work for its existing owner. This grants no
// completion credit, external authority, diagnostic allowance or extra attempts.
export const inspectDeliveryFailureRetries = async (state,evidenceStore,project,{ headroom = hasResourceHeadroom } = {}) => {
  if(state.metadata?.projectFilePolicy?.mode!=='project-owned'||state.metadata?.operatorStop?.requested)return [];
  const output=[];
  const effective = project && registeredVerificationOutputs(state, project);
  for(const feature of state.features.filter(f=>f.state==='blocked'&&f.metadata?.stage==='implementation'&&f.metadata?.deliveryBatch)){
    const submission=state.submissions.findLast(s=>s.featureId===feature.id&&!s.supersededAt);
    const attempt=submission&&submissionAttempt(state,feature,submission);
    const ownerFailure = submission?.result?.failureClass === 'environment' && submission.result.blocker?.kind === 'environment';
    const implementationFailure = submission?.result?.failureClass === 'implementation-incomplete'
      && submission.result.blocker?.kind === 'implementation';
    if(continuousPolicy(state)&&taskFailureStreak(state,feature)>=continuousPolicy(state).recovery.sameStrategyFailures)continue;
    if(!attempt||attempt.exhausted||executionBudgetBlocked(state,feature)
      ||submission.result.status!=='blocked'||(!ownerFailure&&!implementationFailure))continue;
    const statuses = ownerFailure ? ['environment-failed','budget-exceeded'] : ['failed'];
    let ref=null;
    for(const evidenceRef of submission.evidenceRefs){
      const saved=await evidenceStore.read(evidenceRef),value=JSON.parse(saved.bytes.toString('utf8'));
      const checks=value.runtimeEvidence?.deliveryVerification??[];
      ref=checks.find(c=>statuses.includes(c.status))?.evidenceRef??null;
      if(ref)break;
    }
    // Read-only compatibility for already committed pre-structured results.
    ref??=submission.result.blocker.resumeWhen?.match(/evidence:[a-f0-9]{64}:[a-f0-9]{64}/)?.[0];
    if(!ref)continue;
    const record=await evidenceStore.read(ref),receipt=JSON.parse(record.bytes.toString('utf8'));
    const host=receipt.executorReceipt?.payload;
    const approved = feature.metadata.deliveryBatch.checks.find(check=>digestJson(check)===digestJson(receipt.approvedCheck ?? null));
    if(record.metadata.projectId!==state.projectId||record.metadata.featureId!==feature.id
      ||record.metadata.dispatchId!==submission.dispatchId||record.metadata.sourceDigest!==submission.outputSourceDigest
      ||receipt.kind!=='delivery-verification-receipt'||!statuses.includes(receipt.status)||receipt.cacheHit!==false||receipt.sourceDrift!==false
      ||receipt.sourceBefore!==submission.outputSourceDigest||receipt.sourceAfter!==submission.outputSourceDigest
      ||!approved)continue;
    const retry = {kind:'delivery-failure-retry',featureId:feature.id,submissionDigest:submission.submissionDigest,
      sourceDigest:state.sourceDigest,evidenceRef:ref,checkId:approved.id};
    const alreadyReopened = () => state.events?.some(event => event.type === 'feature.reopened' && event.featureId === feature.id
      && event.reason?.includes(ref));
    if (ownerFailure && state.sourceDigest === submission.outputSourceDigest && isHostHeadroomRejection(receipt, record.metadata)) {
      const policy = state.metadata?.continuousExecution;
      const primary = gateResourceLimits(policy);
      const admission = gateFallbackLimits(policy, primary) ?? primary;
      if ((record.metadata.runId === state.runId || record.metadata.runId === state.metadata?.completionCarryover?.priorRunId)
        && !alreadyReopened() && headroom(admission.memoryBytes)) {
        output.push({ ...retry, headroomRestored: true });
      }
      continue;
    }
    if (ownerFailure && state.sourceDigest === submission.outputSourceDigest
      && isToolchainResolutionFailure(receipt, record.metadata)) {
      if (!alreadyReopened() && await toolchainRecovered(state, approved, receipt)) {
        output.push({ ...retry, toolchainResolved: true });
      }
      continue;
    }
    if (host?.resourceReceipt?.supervised !== true) continue;
    // Only a genuinely executed original check may send work back to its
    // approval-bound owner. An output, input or supervisor failure is a
    // different action, even when the outer receipt also says "failed".
    if (implementationFailure && approved.executionClass === 'deterministic-process'
      && state.sourceDigest === submission.outputSourceDigest && record.metadata.runId === state.runId
      && record.metadata.labels?.includes('delivery-verification')
      && receipt.executorReceipt.pluginId === 'delivery-process-verification' && receipt.executorReceipt.type === 'receipt'
      && host.operation === 'gate' && host.gateId === receipt.key?.gateId
      && host.gateId === `delivery-check-${digestJson(receipt.check)}`
      && host.status === 'failed' && Number.isInteger(host.exitCode) && host.exitCode > 0
      && !host.signal && !host.environmentError && host.outputReceipt?.status === 'cleaned' && !alreadyReopened()) {
      // A changing log path, timestamp or proof generation is not source
      // progress. The same failed check gets one direct retry per source.
      if (!state.events?.some(event => event.type === 'feature.reopened' && event.featureId === feature.id
        && event.reason?.startsWith(deliveryOwnerRetryPrefix(retry)))) output.push({ ...retry, ownerRepair: true });
      continue;
    }
    if (ownerFailure && (receipt.recovery?.version==='verification-recovery/1'?receipt.recovery.operation:processFailureRecovery(receipt))!=='owner-repair') continue;
    if (implementationFailure && !(record.metadata.labels?.includes('delivery-verification') && effective?.(approved).outputGeneration && !approved.outputGeneration
      && digestJson(receipt.check?.outputs ?? []) === digestJson(approved.outputs)
      && /requires fresh proof outputs/i.test(host.stderr ?? '')
      && !alreadyReopened())) continue;
    output.push({ ...retry, ...(implementationFailure ? { outputGeneration: true } : {}) });
  }
  return output;
};

export const findHeadroomRetry = async (state, evidenceStore, project) =>
  (await inspectDeliveryFailureRetries(state, evidenceStore, project)).find(review => review.headroomRestored
    && state.features.find(feature => feature.id === review.featureId)?.dependsOn.every(
      id => state.features.some(feature => feature.id === id && feature.state === 'completed')));

export const headroomRetryReason = review =>
  `The approved check ${review.checkId} can now be admitted under the bound host memory policy. Rerun the original check. Failure evidence: ${review.evidenceRef}`;

export const deliveryOwnerRetryReason = review =>
  `${deliveryOwnerRetryPrefix(review)} Stay in the original owner's scope and remaining attempt budget. Failure evidence: ${review.evidenceRef}. Inspect the full failure stdout/stderr, audit all related code, test cases, capability/schema bindings and context budgets in one comprehensive pass (do not fix only the first error line), and run the declared check locally via run-bounded-script.mjs (resourceClass "test" or "build", copying policyBinding verbatim from packet.scriptPolicyBinding) until it passes before submitting. Retain the approved checks and rerun them on current source.`;
