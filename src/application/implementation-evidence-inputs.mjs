import { resolve } from 'node:path';
import { canonicalize, digestJson, sha256 } from '../common/canonical.mjs';
import { assert } from '../common/errors.mjs';
import { assertNoLinkPath, safeSegment } from '../common/paths.mjs';
import { atomicWrite } from '../kernel/atomic-io.mjs';
import { readVerifiedRunRecord } from './authority-history-reader.mjs';
import { historicalExpectationInputs } from './historical-expectation-change.mjs';
import { assessInputDiscovery } from './diagnostic-input-discovery.mjs';
import {featureContractDigest} from '../common/interruption-contract.mjs';
import { collectAmendedDependencyRepairInputs } from './amended-dependency-repair-inputs.mjs';
import { readVerifiedRegistrationHold } from '../kernel/verified-registration-hold.mjs';
import { completionCarryoverDigest } from '../kernel/completion-carryover.mjs';
import { findRetainedInheritedRepairDraft } from '../kernel/dependency-repair.mjs';

/** Follow declared Authority ancestry only, one Run at a time; never scan a data root. */
export const collectImplementationDraftInputs = async ({ state, feature, authorityStore, evidenceStore }) => {
  if (!feature.metadata?.deliveryBatch || !state.metadata?.approvedPlan?.runId) return [];
  const queue = [state.metadata.approvedPlan.runId];
  const visited = new Set([state.runId]);
  const inputs = new Map();
  while (queue.length) {
    const runId = queue.shift();
    if (visited.has(runId)) continue;
    assert(visited.size < 64, 'IMPLEMENTATION_EVIDENCE_LINEAGE_LIMIT', 'Evidence ancestry exceeds the bounded inspection limit.');
    visited.add(runId);
    const prior = await readVerifiedRunRecord(authorityStore, state.projectId, runId);
    assert(prior.projectId === state.projectId && prior.runId === runId,
      'IMPLEMENTATION_EVIDENCE_IDENTITY_MISMATCH', 'Required evidence ancestry belongs to another project or Run.');
    const terminal = prior.metadata?.unacceptedTerminalResult;
    const dispatch = prior.dispatches?.find(item => item.dispatchId === terminal?.dispatchId);
    const owner = prior.features?.find(item => item.id === dispatch?.featureId);
    if (terminal && owner?.logicalRoot === feature.logicalRoot) {
      const record = await evidenceStore.read(terminal.evidenceRef);
      const value = JSON.parse(record.bytes.toString('utf8'));
      const snapshot = value.sourceDelta?.observedSnapshot;
      assert(record.metadata.projectId === state.projectId && record.metadata.runId === prior.runId
        && record.metadata.dispatchId === dispatch.dispatchId && record.metadata.featureId === owner.id
        && record.metadata.sourceDigest === prior.sourceDigest
        && prior.status === 'failed' && dispatch.status === 'superseded'
        && record.metadata.epoch === prior.epoch && record.metadata.generation === prior.generation
        && record.metadata.artifactDigest === prior.artifactDigest && record.metadata.policyDigest === prior.policyDigest
        && record.metadata.pluginSetDigest === prior.pluginSetDigest
        && value.kind === 'unaccepted-terminal-result-retirement' && value.version === '1.0'
        && value.originalResultDigest === terminal.resultDigest && digestJson(value.originalResult) === terminal.resultDigest
        && value.hostObservationReceipt?.receiptDigest === terminal.hostReceiptDigest
        && snapshot?.digest === digestJson(snapshot.files)
        && snapshot.digest === value.sourceDelta.observedSourceDigest
        && !prior.submissions.some(item => item.dispatchId === dispatch.dispatchId),
      'IMPLEMENTATION_DRAFT_EVIDENCE_INVALID', 'A draft input requires original unaccepted native bytes, Host identity and attributed source evidence.');
      const { observedSnapshot: _snapshot, ...sourceDelta } = value.sourceDelta;
      inputs.set(terminal.evidenceRef, { kind: 'implementation-draft-input', version: '1.0',
        projectId: state.projectId, originRunId: prior.runId, featureId: owner.id,
        evidenceRef: terminal.evidenceRef, evidenceSha256: sha256(record.bytes), resultDigest: terminal.resultDigest,
        completionCredit: false, status: 'unaccepted', originalResult: value.originalResult, sourceDelta });
      assert(inputs.size <= 8, 'IMPLEMENTATION_EVIDENCE_INPUT_LIMIT', 'Split excessive historical evidence inputs before dispatch.');
      // The nearest explicitly linked draft is the current development input;
      // older ancestors are audit history, never additional acceptance credit.
      break;
    }
    const revision = prior.metadata?.planRevision;
    for (const id of [prior.metadata?.approvedPlan?.runId, revision?.parentRunId,
      ...(revision?.implementationBaselines ?? []).map(item => item.runId)]) if (id && !visited.has(id)) queue.push(id);
  }
  return [...inputs.values()];
};

const collectHeldRepairObservation = async ({ state, feature, authorityStore, evidenceStore }) => {
  const readObservation = async (prior, held) => {
    const original = prior.features.find(item => item.id === feature.id);
    assert(held.proof.precheckStopRef && held.toSourceDigest === state.sourceDigest
      && original && featureContractDigest(original) === featureContractDigest(feature),
    'IMPLEMENTATION_DRAFT_EVIDENCE_INVALID', 'A held repair observation must retain its original contract and exact current source.');
    const checkpoint = await evidenceStore.read(held.proof.checkpointRef);
    return { originRunId: prior.runId, evidenceRef: held.evidenceRef, sourceDigest: held.toSourceDigest,
      originalResult: JSON.parse(checkpoint.bytes).value.result, completionCredit: false };
  };
  const incoming = state.events?.filter(item => item.type === 'feature.completion-carried-over') ?? [];
  if (authorityStore && incoming.length === 1) {
    const [link] = incoming;
    const prior = await readVerifiedRunRecord(authorityStore, state.projectId, link.priorRunId);
    const claim = prior.metadata.verifiedRegistrationHold;
    if (claim?.featureId === feature.id && claim.fromSourceDigest === state.sourceDigest && claim.toSourceDigest === state.sourceDigest) {
      const transfer = prior.metadata.completionCarryover?.plan;
      assert(prior.status === 'superseded' && prior.metadata.supersededByRunId === state.runId
        && transfer?.replacementRunId === state.runId && transfer.replacementPlanDigest === state.metadata.lifecyclePlanDigest
        && transfer.sourceDigest === state.sourceDigest && transfer.carryoverDigest === link.carryoverDigest
        && transfer.carryoverDigest === completionCarryoverDigest(transfer),
      'IMPLEMENTATION_DRAFT_EVIDENCE_INVALID', 'An unchanged observation requires its exact sealed successor.');
      const held = await readVerifiedRegistrationHold(prior, evidenceStore);
      if (held.proof.precheckStopRef) return readObservation(prior, held);
    }
  }
  for (const bridge of state.metadata.dependencyRepairSourceBridges ?? []) {
    if (!bridge.paths?.length || bridge.to !== state.sourceDigest) continue;
    const record = await evidenceStore.read(bridge.evidenceRef);
    if (record.metadata.featureId !== feature.id) continue;
    const prior = await readVerifiedRunRecord(authorityStore, state.projectId, record.metadata.runId);
    const held = await readVerifiedRegistrationHold(prior, evidenceStore);
    assert(held?.evidenceRef === bridge.evidenceRef && held.fromSourceDigest === bridge.from,
      'IMPLEMENTATION_DRAFT_EVIDENCE_INVALID', 'A source transition must match its held registration.');
    return readObservation(prior, held);
  }
  return null;
};

export const prepareImplementationEvidenceInputs = async options => {
  const { state, evidenceStore } = options;
  const values = await collectImplementationDraftInputs(options);
  values.push(...await collectAmendedDependencyRepairInputs(options));
  values.push(...await historicalExpectationInputs(options));
  const accepted=state.decisions.findLast(d=>d.kind==='execution-intervention'&&d.featureId===options.feature.id
    &&d.sourceDigest===state.sourceDigest&&d.assessmentRef);
  if(accepted){
    const proof=await evidenceStore.read(accepted.assessmentRef),assessment=JSON.parse(proof.bytes.toString('utf8'));
    assert(proof.metadata.projectId===state.projectId&&proof.metadata.sourceDigest===state.sourceDigest
      &&assessment.disposition==='accepted'&&assessment.sourceSubmissionId===accepted.sourceSubmissionId,
    'INPUT_DISCOVERY_EVIDENCE_INVALID','Input discovery requires the current accepted Host assessment.');
    const found=assessment.inputDiscoveries?.filter(d=>d.status==='found')??[];
    const admissions=assessment.inputAdmissions??[];
    if(admissions.length){
      // Dispatch already captured and verified this inventory with the registered
      // project exclusions. Never rescan with incomplete workspace metadata:
      // generated artifacts can be huge and are not source candidates.
      const snapshot=options.sourceSnapshot;
      assert(snapshot?.root===state.metadata.workspace.root&&Array.isArray(snapshot.files)
        &&snapshot.digest===state.sourceDigest&&digestJson(snapshot.files)===snapshot.digest,
      'INPUT_ADMISSION_SOURCE_DRIFT','Input preparation requires the current verified Dispatch source inventory.');
      for(const a of admissions)assert(a.candidates.every(c=>snapshot.files.some(f=>f.path===c.path&&f.sha256===c.sha256)),
        'INPUT_ADMISSION_SOURCE_DRIFT','Input preparation must retain its current source candidates.');
      values.push({kind:'input-admission-work',version:'1.0',projectId:state.projectId,originRunId:state.runId,
        evidenceRef:accepted.assessmentRef,completionCredit:false,status:'unaccepted',inputAdmissions:admissions,
        instructions:'Evaluate the existing candidates against every original historical obligation. Bind truthful purpose/version/hash and independent expectations only when provenance and applicability are demonstrated. Implement project-local catalog/admission/receiver integration under the unchanged full batch and checks. If materials are genuinely missing or mapping fails, retain failed admission and return exact attempted actions and missing inputs. Never manufacture history, derive independent expectations from the implementation under test, add a new historical producer or waive acceptance.'});
    }
    for(const discovery of found){
      const current=await assessInputDiscovery({action:{id:discovery.actionId,discovery},snapshot:{files:discovery.catalogs},
        workspaceRoot:state.metadata.workspace.root,projectFilePolicy:state.metadata.projectFilePolicy});
      assert(!current.issue&&current.discovery.status==='found','INPUT_DISCOVERY_EVIDENCE_INVALID','Discovered inputs changed before consumer Dispatch.');
    }
    if(found.length)values.push({kind:'verified-input-discovery',version:'1.0',projectId:state.projectId,originRunId:state.runId,
      evidenceRef:accepted.assessmentRef,completionCredit:false,status:'unaccepted',inputDiscoveries:found});
  }
  for(const repair of state.metadata?.dependencyRepairs??[])if(repair.status==='pending'&&repair.ownerFeatureId===options.feature.id){
    const review=state.submissions.find(s=>s.submissionId===repair.reviewSubmissionId);
    const source=state.submissions.find(s=>s.submissionId===repair.sourceSubmissionId);
    assert(review&&source,'DEPENDENCY_REPAIR_INPUT_MISSING','Dependency return must retain its original diagnosis and blocker.');
    const draft = state.metadata.pendingDependencyRepairDrafts?.[repair.id] ?? await findRetainedInheritedRepairDraft({
      state, repair, owner: options.feature, snapshot: options.sourceSnapshot, authorityStore: options.authorityStore, evidenceStore,
    });
    const heldObservation = repair.inheritedOwner ? await collectHeldRepairObservation(options) : null;
    values.push({kind:'dependency-repair-input',version:'1.0',projectId:state.projectId,originRunId:repair.originRunId,
      evidenceRef:repair.assessmentRef,completionCredit:false,status:'unaccepted',repair,
      blocker:source.result,diagnosis:review.result.outputs.diagnosis.value,
      ...(draft ? { draft } : {}),
      ...(heldObservation ? { heldObservation, instructions: 'Independently verify the preserved draft, reports and original invocation receipts against the exact current source and all original checks. Reuse a receipt only if the original contract permits it and the receipt still binds that check, source and outputs. Run any check lacking admissible proof. Report only new edits and submit the unchanged full contract. The draft and stopped observation carry no acceptance credit.' }
        : draft ? { instructions: 'Inspect the preserved draft against the original repair and acceptance criteria. Report only new edits and request all original checks. The draft carries no completion credit.' }
        : repair.inheritedOwner ? { instructions: 'Run all original checks on the repaired source. Each verification item must cite at least one fresh invocation-specific evidence reference. The historical completion is context and carries no acceptance credit.' } : {}) });
  }
  if(options.feature.metadata?.deliveryBatch&&(state.metadata?.completionCarryover||state.metadata?.attemptCarryover)){
    const original=state.submissions.findLast(s=>s.featureId===options.feature.id&&!s.supersededAt
      &&['blocked','failed'].includes(s.result?.status));
    const review=original&&state.submissions.findLast(s=>s.result?.outputs?.diagnosis?.value?.sourceSubmissionId===original.submissionId
      &&s.result.outputs.diagnosis.value.contractDigest===featureContractDigest(options.feature));
    if(original){
      for(const s of [original,review].filter(Boolean)){
        assert(s.submissionDigest===digestJson(Object.fromEntries(Object.entries(s).filter(([k])=>k!=='submissionDigest'))),
          'IMPLEMENTATION_HISTORY_INVALID','Resumed context must preserve original Submission bytes.');
        for(const ref of s.evidenceRefs)await evidenceStore.read(ref);
      }
      values.push({kind:'interruption-history-input',version:'1.0',projectId:state.projectId,
        originRunId:original.originRunId??state.metadata.completionCarryover?.priorRunId??state.runId,
        evidenceRef:original.evidenceRefs[0],completionCredit:false,status:'unaccepted',
        sourceSubmissionId:original.submissionId,originalResult:original.result,
        ...(review?{reviewSubmissionId:review.submissionId,priorDiagnosis:review.result.outputs.diagnosis.value}:{}),
        instructions:'Preserved interruption context, not current acceptance or permission to replay a failed strategy. Reconcile exact approved criteria and baseline applicability before repeating missing-input work. Retain true prerequisites, existing changes, original checks and repetition history. A prior external label is not proof that a contract interpretation is correct.'});
    }
  }
  const refs = [];
  for (const value of values) {
    const bytes = Buffer.from(canonicalize(value));
    assert(bytes.length <= 256 * 1024, 'IMPLEMENTATION_EVIDENCE_INPUT_LIMIT', 'Historical draft context must remain a bounded artifact.');
    const digest = sha256(bytes);
    const path = assertNoLinkPath(evidenceStore.root, resolve(evidenceStore.root, 'outputs', safeSegment(state.projectId),
      safeSegment(state.runId), 'inputs', `${digest}.json`), 'required implementation evidence');
    await atomicWrite(path, bytes, { root: evidenceStore.root });
    refs.push({ kind: value.kind, path, sha256: digest, size: bytes.length, evidenceRef: value.evidenceRef,
      originRunId: value.originRunId, status: 'unaccepted', completionCredit: false, access: 'read-only' });
  }
  return refs;
};
