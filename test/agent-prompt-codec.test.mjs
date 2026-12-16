import assert from 'node:assert/strict';
import test from 'node:test';
import { digestJson, sha256 } from '../src/common/canonical.mjs';
import { AGENT_PROMPT_CONTRACT_VERSION, compileAgentPrompt, createAgentPromptCodec, REFERENCE_AGENT_PROMPT_CODEC_MANIFEST } from '../src/platform/plugins/codec/agent-prompt-codec.mjs';
import { validatePluginInstance, validatePluginManifest } from '../src/platform/plugins/contracts.mjs';
import { createDispatchResultContract } from '../src/platform/execution/result-contract.mjs';
import { taskContract } from './test-support.mjs';
import { implementNode } from '../src/flows/delivery-lifecycle/nodes/implement/index.mjs';

const packet = () => ({
  protocolVersion: '1.0',
  projectId: 'project',
  runId: 'run',
  profileId: 'feature-delivery',
  epoch: 1,
  generation: 1,
  dispatchId: 'dispatch-1',
  feature: { id: 'quality-review', task: taskContract('quality-review', ['Report every current P0-P3 finding']), ownerRole: 'reviewer', kind: 'quality', acceptance: ['Report every current P0-P3 finding'], allowedPaths: ['src/**'], forbiddenPaths: ['.git/**'], steps: [{ id: 'inspect', action: 'review current source' }] },
  outputRef: 'output.json',
  sourceDigest: 'a'.repeat(64),
  sourceSnapshotRef: 'evidence-1',
  policyDigest: 'b'.repeat(64),
  pluginSetDigest: 'c'.repeat(64),
  artifactDigest: null,
  gates: [],
  workflowContext: { workflow: null, sourceManifest: null, memorySnapshot: null, upstreamOutputs: {}, taskInputs: [] },
  execution: { prompt: { pluginId: REFERENCE_AGENT_PROMPT_CODEC_MANIFEST.id, pluginVersion: REFERENCE_AGENT_PROMPT_CODEC_MANIFEST.version, contractVersion: AGENT_PROMPT_CONTRACT_VERSION }, result: createDispatchResultContract({ metadata: {} }) },
});

test('Implementation prompt requires a typed project-owned plan input', () => {
  const implementation = packet();
  implementation.feature = { ...implementation.feature, id: 'implementation', task: implementNode.task };
  implementation.execution.result = createDispatchResultContract(implementation.feature);
  implementation.workflowContext.taskInputs = [
    { ...implementNode.task.inputs.find(input => input.id === 'approved-delivery-plan'), value: null },
    { ...implementNode.task.inputs.find(input => input.id === 'upstream-delivery-plan'), values: [] },
  ];
  assert.throws(() => compileAgentPrompt(implementation), error => error.code === 'IMPLEMENTATION_TYPED_PLAN_INPUT_REQUIRED');
  implementation.workflowContext.taskInputs[0].value = { proposedFeatures: [{ id: 'engine', projectId: 'project', disposition: 'project-owned' }] };
  assert.ok(compileAgentPrompt(implementation).text);
  implementation.workflowContext.taskInputs[0].value = null;
  implementation.workflowContext.taskInputs[1] = { id: 'upstream.plan.plan', source: 'upstream', nodeId: 'plan',
    portId: 'plan', schemaId: 'delivery-plan-v1', values: [{ value: { proposedFeatures: [
      { id: 'engine', projectId: 'project', disposition: 'project-owned' },
    ] } }] };
  assert.ok(compileAgentPrompt(implementation).text);
});

test('Prompt Codec deterministically compiles immutable Dispatch data into the full quality contract', () => {
  const first = compileAgentPrompt(packet());
  const second = compileAgentPrompt(packet());
  assert.deepEqual(first, second);
  assert.equal(first.packetDigest, digestJson(packet()));
  assert.equal(first.promptDigest, sha256(first.text));
  assert.match(first.text, /Authority and safety boundaries/);
  assert.match(first.text, /Required execution discipline/);
  assert.match(first.text, /Node Task Contract/);
  assert.match(first.text, /Resolved inputs/);
  assert.match(first.text, new RegExp(packet().feature.task.taskDigest));
  assert.match(first.text, /Report every current P0-P3 finding/);
  assert.match(first.text, /Return exactly one JSON object/);
  assert.match(first.text, /"outputs"/);
  assert.match(first.text, /"affectedPaths"/);
  assert.match(first.text, /successful output ports are not required/);
  assert.match(first.text, new RegExp(packet().execution.result.contractDigest));
  assert.doesNotMatch(first.text, /generatedAt|new Date/);
});

test('Prompt Codec preserves the original 1.0 prompt for an active historical Dispatch', () => {
  const old = packet();
  old.execution.prompt.contractVersion = '1.0';
  const compiled = compileAgentPrompt(old);
  assert.equal(compiled.contractVersion, '1.0');
  assert.match(compiled.text, /It must conform to the Runtime result schema supplied by the host/);
  assert.doesNotMatch(compiled.text, /complete business transport shape/);
});

test('Prompt Codec can still recompile an active 1.2 Dispatch without a Node Task Contract', () => {
  const old = packet();
  old.execution.prompt.contractVersion = '1.2';
  delete old.feature.task;
  delete old.workflowContext;
  const compiled = compileAgentPrompt(old);
  assert.equal(compiled.contractVersion, '1.2');
  assert.doesNotMatch(compiled.text, /Node Task Contract/);
  assert.match(compiled.text, /Result-Contract:/);
});

test('Prompt Codec preserves the full 1.3 Prompt for an active visible Dispatch', () => {
  const old = packet();
  old.execution.prompt.contractVersion = '1.3';
  old.execution.runtime = { mode: 'conversation-visible', userVisible: true, hostOrchestrated: true };
  old.execution.result = createDispatchResultContract(old.feature, { conversationVisible: true });
  const compiled = compileAgentPrompt(old);
  assert.equal(compiled.contractVersion, '1.3');
  assert.match(compiled.text, /## Feature acceptance data/);
  assert.match(compiled.text, /BEGIN_AGENT_HARNESS_DISPATCH_PACKET_JSON/);
});

test('visible 1.4 Prompt names the digest-bound packet file without duplicating the packet', () => {
  const visible = packet();
  visible.execution.prompt.contractVersion = '1.4';
  visible.outputRef = '/tmp/dispatch-output.json';
  visible.execution.runtime = { mode: 'conversation-visible', userVisible: true, hostOrchestrated: true };
  visible.execution.result = createDispatchResultContract(visible.feature, { conversationVisible: true });
  const compiled = compileAgentPrompt(visible);
  assert.equal(compiled.contractVersion, '1.4');
  assert.match(compiled.text, /dispatch-output\.json\.dispatch-packet\.json/);
  assert.match(compiled.text, new RegExp(compiled.packetDigest));
  assert.doesNotMatch(compiled.text, /BEGIN_AGENT_HARNESS_DISPATCH_PACKET_JSON/);
});

test('visible 1.5 Prompt keeps the complete task and result contract in digest-bound files', () => {
  const visible = packet();
  visible.execution.prompt.contractVersion = '1.5';
  visible.outputRef = '/tmp/dispatch-output.json';
  visible.execution.runtime = { mode: 'conversation-visible', userVisible: true, hostOrchestrated: true };
  visible.execution.result = createDispatchResultContract(visible.feature, { conversationVisible: true });
  const compiled = compileAgentPrompt(visible);
  assert.equal(compiled.contractVersion, '1.5');
  assert.ok(compiled.text.length < 2500, `Prompt length ${compiled.text.length}`);
  assert.match(compiled.text, /dispatch-output\.json\.dispatch-packet\.json/);
  assert.match(compiled.text, /visible-agent-result\.schema\.json/);
  assert.match(compiled.text, new RegExp(compiled.packetDigest));
  assert.match(compiled.text, new RegExp(visible.execution.result.contractDigest));
  assert.match(compiled.text, /A dirty Git status may contain work from an earlier Run/);
  assert.doesNotMatch(compiled.text, /"knownFindingDispositions"/);
});

test('new Prompt requires bounded scripts while historical 1.5 remains unchanged', () => {
  const current = packet();
  current.execution.runtime = { mode: 'conversation-visible', userVisible: true, hostOrchestrated: true };
  current.execution.result = createDispatchResultContract(current.feature, { conversationVisible: true });
  const compiled = compileAgentPrompt(current);
  assert.equal(compiled.contractVersion, '1.9');
  assert.match(compiled.text, /Resource policy bounded-script\/1/);
  assert.match(compiled.text, /run-bounded-script\.mjs/);
  assert.match(compiled.text, /no default total duration deadline/);
  assert.match(compiled.text, /never self-declared numbers/);
  assert.doesNotMatch(compiled.text, /4 processes, 60 seconds/);
  current.execution.prompt.contractVersion = '1.5';
  assert.doesNotMatch(compileAgentPrompt(current).text, /bounded-script\/1/);
});

test('visible continuation Prompt points to immutable obligations without operator-added instructions', () => {
  const visible = packet();
  visible.execution.runtime = { mode: 'conversation-visible', userVisible: true, hostOrchestrated: true };
  visible.execution.result = createDispatchResultContract(visible.feature, { conversationVisible: true });
  visible.execution.implementationContinuation = { policy: 'approved-obligation-progress/1', obligations: [{ id: 'obligation:one' }], workBatch: { targetStepIds: ['target:one'] } };
  const compiled = compileAgentPrompt(visible);
  assert.match(compiled.text, /Read execution.implementationContinuation/);
  assert.match(compiled.text, /use workBatch for connected owner\/consumer\/proof delivery/);
  assert.match(compiled.text, /nextImplementationStep is only a starting target/);
  assert.match(compiled.text, /scoped externalPrerequisites/);
  assert.match(compiled.text, /preserve that action as blocked and never invent a receipt or extend write authority/);
  assert.match(compiled.text, /repeated passing checks or source edits alone/);
  assert.match(compiled.text, new RegExp(compiled.packetDigest));
});

test('historical continuation without a work batch preserves its original prompt instructions', () => {
  const visible = packet();
  visible.execution.runtime = { mode: 'conversation-visible', userVisible: true, hostOrchestrated: true };
  visible.execution.result = createDispatchResultContract(visible.feature, { conversationVisible: true });
  visible.execution.implementationContinuation = { policy: 'approved-obligation-progress/1', obligations: [{ id: 'obligation:one' }] };
  const compiled = compileAgentPrompt(visible);
  assert.ok(compiled.text.includes('Read execution.implementationContinuation in the packet: follow its instructions, pinned obligations, scoped externalPrerequisites, prior evidence and implementation order. Continue feasible approved local work when an external receipt blocks only a later action; preserve that action as blocked and never invent a receipt or extend write authority. Report newly closed obligation IDs in checkpoints; repeated passing checks or source edits alone do not establish acceptance progress.\n\n'));
  assert.doesNotMatch(compiled.text, /use workBatch/);
});

test('new visible handoff requires Host evidence and pins read-only unaccepted draft artifacts', () => {
  const input=packet();input.execution.runtime={mode:'conversation-visible',userVisible:true,hostOrchestrated:true};
  input.execution.result=createDispatchResultContract(input.feature,{conversationVisible:true});
  input.execution.implementationContinuation={verificationHandoff:{version:'delivery-verification-ready/1'},
    requiredEvidenceInputs:[{path:'exact.json',sha256:'a'.repeat(64),size:100,status:'unaccepted',completionCredit:false}]};
  const prompt=compileAgentPrompt(input);
  assert.match(prompt.text,/return status verification-ready/);
  assert.match(prompt.text,/zero completion credit/);assert.match(prompt.text,/verify their size and SHA-256/);
  assert.match(prompt.text,/never claim an unexecuted test completed/);
});

test('visible prompts preserve explicit Dispatch authority for protected source operations', () => {
  for (const contractVersion of ['1.4', '1.5', '1.6']) {
    const migration = packet();
    migration.feature = { ...migration.feature, id: 'source-layout', kind: 'implementation',
      task: taskContract('source-layout', ['Relocate the approved source files and retire their old paths']),
      allowedPaths: ['src', 'legacy'], forbiddenPaths: ['.git', '.control'] };
    migration.execution.prompt.contractVersion = contractVersion;
    migration.execution.runtime = { mode: 'conversation-visible', userVisible: true, hostOrchestrated: true };
    migration.execution.result = createDispatchResultContract(migration.feature, { conversationVisible: true });
    const compiled = compileAgentPrompt(migration);
    assert.match(compiled.text, /Do not commit, tag, publish, delete, or migrate without explicit Dispatch authority\./);
    assert.doesNotMatch(compiled.text, /publish, delete, or migrate\./);
    assert.match(compiled.text, /(?:Do not delegate or change Harness control data|Do not modify Harness Authority)/);
    assert.match(compiled.text, /(?:never write forbiddenPaths|never forbiddenPaths)/i);
    assert.equal(compiled.promptDigest, sha256(compiled.text));
    assert.equal(compiled.packetDigest, digestJson(migration));
    assert.deepEqual(migration.feature.allowedPaths, ['src', 'legacy']);
  }
});

test('quality repair Prompt separates source edits from declared verification artifacts', () => {
  const repair = packet();
  repair.feature.id = 'quality-repair';
  repair.feature.allowedPaths = ['src/board.rs'];
  repair.feature.metadata = { stage: 'quality-repair', repairFindingId: 'Q-1', verificationOutputPaths: ['.build-output'] };
  repair.execution.runtime = { mode: 'conversation-visible', userVisible: true, hostOrchestrated: true };
  repair.execution.result = createDispatchResultContract(repair.feature, { conversationVisible: true });
  const compiled = compileAgentPrompt(repair);
  assert.match(compiled.text, /Edit source only within allowedPaths/);
  assert.match(compiled.text, /\.build-output/);
  assert.match(compiled.text, /transient build and test artifacts/i);
  assert.match(compiled.text, /verification-path-prohibited/);
  assert.match(compiled.text, /Never edit source there or include those artifacts in changedFiles/);
});

test('implementation Prompt includes its declared verification output paths', () => {
  const implementation = packet();
  implementation.feature.id = 'implement/V-next';
  implementation.feature.allowedPaths = ['src'];
  implementation.feature.reopenReason = 'Previous check targeted another project.';
  implementation.feature.metadata = { stage: 'implementation', verificationOutputPaths: ['.cardworld-local'] };
  implementation.execution.runtime = { mode: 'conversation-visible', userVisible: true, hostOrchestrated: true };
  implementation.execution.result = createDispatchResultContract(implementation.feature, { conversationVisible: true });
  const compiled = compileAgentPrompt(implementation);
  assert.match(compiled.text, /\.cardworld-local/);
  assert.match(compiled.text, /verificationOutputPaths/);
  assert.match(compiled.text, /repair that route within allowedPaths when possible/);
  assert.match(compiled.text, /never run the unsafe check/);
  assert.match(compiled.text, /Previous attempt blocker: Previous check targeted another project/);
});

test('Prompt Codec renders the fixed-schema typed output dialect without weakening the business contract', () => {
  const fixed = packet();
  fixed.execution.runtime = { mode: 'headless', userVisible: false, hostOrchestrated: false, resultDialect: 'typed-output-envelope-v1' };
  const compiled = compileAgentPrompt(fixed);
  assert.match(compiled.text, /typed-output-envelope-v1/);
  assert.match(compiled.text, /valueJson/);
  assert.match(compiled.text, /Harness decodes this envelope back into outputs before business validation/);
  assert.match(compiled.text, /complete business transport shape/);
});

test('Prompt digest changes with authoritative task data and codec binding cannot be bypassed', () => {
  const first = compileAgentPrompt(packet());
  const changed = packet();
  changed.feature.acceptance = ['Different acceptance'];
  assert.notEqual(compileAgentPrompt(changed).promptDigest, first.promptDigest);
  const unbound = packet();
  delete unbound.execution.prompt;
  assert.throws(() => compileAgentPrompt(unbound), error => error.code === 'AGENT_PROMPT_CODEC_BINDING_MISMATCH');
  const missingResult = packet();
  delete missingResult.execution.result;
  assert.throws(() => compileAgentPrompt(missingResult), error => error.code === 'RESULT_CONTRACT_BINDING_MISMATCH');
  const changedResult = packet();
  changedResult.execution.result = { ...changedResult.execution.result, outputPorts: { unexpected: 'wrong-v1' } };
  assert.throws(() => compileAgentPrompt(changedResult), error => error.code === 'RESULT_CONTRACT_BINDING_MISMATCH');
});

test('agent-prompt capability requires compilePrompt implementation', () => {
  const manifest = validatePluginManifest(REFERENCE_AGENT_PROMPT_CODEC_MANIFEST);
  assert.throws(() => validatePluginInstance(manifest, { encode() {}, decode() {} }), error => error.code === 'PLUGIN_CONTRACT_INVALID');
  assert.doesNotThrow(() => validatePluginInstance(manifest, createAgentPromptCodec({ manifest })));
});

test('project-owned Prompts clarify planning references for implementation and diagnostic dispatches', () => {
  const policy = { version: 'project-files/1', mode: 'project-owned', roots: ['src', 'tests'], protectedPaths: ['.git'] };
  const impl = packet();
  impl.projectFilePolicy = policy;
  impl.feature.id = 'implement/task';
  impl.feature.allowedPaths = ['src/a'];
  impl.feature.metadata = { stage: 'implementation' };
  impl.execution.runtime = { mode: 'conversation-visible', userVisible: true, hostOrchestrated: true };
  impl.execution.result = createDispatchResultContract(impl.feature, { conversationVisible: true });
  const implCompiled = compileAgentPrompt(impl);
  assert.match(implCompiled.text, /apply minimal project-local fixes within projectFilePolicy\.roots directly/);
  assert.match(implCompiled.text, /deliveryBatch\.writePaths are planning references/);
  assert.match(implCompiled.text, /Project-local autonomy:/);
  assert.match(implCompiled.text, /5 hard boundaries/);
  assert.match(implCompiled.text, /implementation-incomplete/);
  assert.match(implCompiled.text, /scopeAdjustments/);
  assert.doesNotMatch(implCompiled.text, /For scope-blocked repair, return failureClass scope-blocker/);

  const qualityRepair = packet();
  qualityRepair.projectFilePolicy = policy;
  qualityRepair.feature.metadata = { stage: 'quality-repair' };
  qualityRepair.execution.runtime = { mode: 'conversation-visible', userVisible: true, hostOrchestrated: true };
  qualityRepair.execution.result = createDispatchResultContract(qualityRepair.feature, { conversationVisible: true });
  assert.match(compileAgentPrompt(qualityRepair).text, /For scope-blocked repair, return failureClass scope-blocker/);

  const diagnostic = packet();
  diagnostic.projectFilePolicy = policy;
  diagnostic.feature.kind = 'execution-diagnostic';
  diagnostic.feature.allowedPaths = [];
  diagnostic.feature.metadata = { stage: 'execution-diagnostic' };
  diagnostic.execution.runtime = { mode: 'conversation-visible', userVisible: true, hostOrchestrated: true };
  diagnostic.execution.result = createDispatchResultContract(diagnostic.feature, { conversationVisible: true });
  const diagCompiled = compileAgentPrompt(diagnostic);
  assert.match(diagCompiled.text, /This Feature is read-only: do not modify project files; return changedFiles: \[\]\./);
  assert.match(diagCompiled.text, /Parent project source write boundary:/);
  assert.match(diagCompiled.text, /"roots":\["src","tests"\]/);
  assert.match(diagCompiled.text, /do not require Amend solely for path scope/);
  assert.match(diagCompiled.text, /5 hard boundaries/);
});
