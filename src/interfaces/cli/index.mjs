#!/usr/bin/env node
import { readFile, readdir, watch } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createHarness, defaultDataRoot } from '../../application/harness.mjs';
import { applyBootstrapPlan, createBootstrapPlan } from '../../application/bootstrap.mjs';
import { newId } from '../../common/canonical.mjs';
import { captureWorkspace } from '../../common/workspace-snapshot.mjs';
import { safeSegment } from '../../common/paths.mjs';
import { ProjectGateRunner } from '../../platform/workflow/gates/project-gate-runner.mjs';
import { loadExtensionPack } from '../../platform/extensions/contract.mjs';
import { ExtensionRegistry } from '../../platform/extensions/registry.mjs';
import { initializeHarnessInstallation } from '../../application/installation.mjs';
import { loadReleaseIdentity } from '../../application/release-identity.mjs';
import { ProjectRegistry } from '../../platform/registry/project-registry.mjs';
import { WorkspaceRegistry } from '../../platform/workspace/workspace-registry.mjs';
import { inspectLifecycleReadiness, readRunStatus } from '../../application/readiness.mjs';
import { assertHarnessWritePath, harnessControlRoot, harnessProjectRoot } from '../../common/write-boundary.mjs';
import { verifyDefectBundle } from '../../platform/maintenance/defect-bundle.mjs';
import { recordIssueIntake } from '../../platform/maintenance/issue-intake.mjs';
import { handleWorkspaceCommand } from './commands/workspace.mjs';
import { handleSourceCommand } from './commands/source.mjs';
import { handleMemoryCommand } from './commands/memory.mjs';
import { AuthorityStore } from '../../kernel/authority-store.mjs';
import { listIssueRecords, readIssueTriage, recordIssueTriage } from '../../platform/maintenance/issue-triage.mjs';
import { applyReleaseActivationPlan, createReleaseActivationPlan } from '../../platform/maintenance/release-activation.mjs';
import { applyProjectInitializationPlan, createProjectInitializationPlan, loadProjectHarnessConfig, writeProjectHarnessTemplate } from '../../application/project-initialization.mjs';
import { verifyDevelopmentSourceManifest, writeDevelopmentSourceManifest } from '../../application/development-source.mjs';
import { createDevelopmentPatchPlan, rollbackDevelopmentPatch } from '../../application/development-patch.mjs';
import { holdDevelopmentRegistration } from '../../application/development-registration-hold.mjs';
import { retirePlanningOutput } from '../../application/development-planning-retirement.mjs';
import { recordDevelopmentPlanSourceCompatibility } from '../../application/development-plan-source-compatibility.mjs';
import { assertDevelopmentCloseoutDecisionScope, assertDevelopmentPlanDecisionScope } from '../../application/development-closeout-decision.mjs';
import { closeDevelopmentReviewedPlan } from '../../application/development-plan-closeout.mjs';
import { returnDevelopmentAmendment } from '../../application/development-amendment-return.mjs';
import { createLocalDevelopmentInvocation } from '../../application/local-development-invocation.mjs';
import { ensureVersionClearance } from '../../application/version-clearance.mjs';
import { applySourcePatch, recoverLocalDevelopmentRun, refreshLocalCodexBindings, syncDevelopmentSource } from './local-development-sync.mjs';
import { migrateDevelopmentSource, refreshLocalChannelBindings } from './local-development-sync.mjs';
import { ensurePlanApprovalArtifact, planApprovalSatisfied } from '../../flows/delivery-lifecycle/plan-approval.mjs';
import { previewImplementationBudget, verifyImplementationBudgetScope } from '../../application/implementation-budget.mjs';
import { inspectDevelopmentAmendment, materializeDevelopmentAmendment } from './commands/plan-amendment.mjs';
import { inspectDevelopmentImplementationPreparation } from '../../application/development-implementation-preparation.mjs';
import { EvidenceStore } from '../../kernel/evidence-store.mjs';
import { readVerifiedRunRecord } from '../../application/authority-history-reader.mjs';
import { stageHistoricalExpectationChange } from '../../application/historical-expectation-change.mjs';

const argv = process.argv.slice(2);
const take = name => {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
};
const has = name => argv.includes(name);
const takeAll = name => argv.flatMap((value, index) => value === name && argv[index + 1] ? String(argv[index + 1]).split(',') : []).filter(Boolean);
const optionalNumber = name => {
  const value = take(name);
  return value === undefined ? undefined : Number(value);
};
const jsonFile = async name => JSON.parse(await readFile(resolve(name), 'utf8'));
const externalDevelopmentDecision = async name => {
  if (!name) return null;
  const decision = await jsonFile(name);
  if (decision?.authorityBasis === 'local-development-invocation' || decision?.actor === 'project-local-invocation') throw Object.assign(new Error('A project-local invocation Decision cannot be supplied as an external Decision.'), { code: 'LOCAL_DEVELOPMENT_DECISION_REPLAY_DENIED' });
  return decision;
};
const jsonInput = async name => {
  const source = take(name);
  if (!source) throw Object.assign(new Error(`Missing ${name}`), { code: 'INPUT_REQUIRED' });
  if (source !== '-') return jsonFile(source);
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  return JSON.parse(raw);
};
const preflightInput = async () => {
  const source = take('--preflight');
  if (!source) throw Object.assign(new Error('Missing --preflight'), { code: 'INPUT_REQUIRED' });
  const input = await jsonFile(source);
  return input.report ?? input;
};
const progressWriter = event => process.stderr.write(`${JSON.stringify({ type: 'agent-harness.progress', ...event })}\n`);
const command = argv[0] ?? 'help';
const subject = argv[1];

const help = () => console.log(`Agent Harness V1.0.0

Global options: [--control-root <path>] [--data-root <path>] [--memory-root <path>] [--extension <module>]... [--harness-digest <sha256>] [--development-manifest <json>]

agent-harness installation init --control-root <standalone-path>
agent-harness init create-config [--config <project/harness.json>]
agent-harness init validate [--config <project/harness.json>] [--project-root <path>]
agent-harness init plan|execute --config <project/harness.json> [--project-root <path>]
agent-harness init apply --plan <json|-> --command-id <id> --decision <json>
agent-harness dev attach|rebind|execute --config <project/harness.json> [--project-root <path>] [--binding-id <id>] [--decision <json>]
agent-harness dev plan-source-compatible --manifest <json> --run <plan-run-id> --decision <review.json> --command-id <id>
agent-harness dev plan-closeout --manifest <json> --run <plan-run-id> --repair <json> --expected-revision <n> --command-id <id> [--check]
agent-harness dev amendment-return --manifest <json> --request <json> --expected-revision <n> --command-id <id> [--check]
agent-harness dev apply --plan <json|-> --manifest <json> [--command-id <id>] [--decision <json>]
agent-harness dev verify|doctor --manifest <json>
agent-harness dev implementation-inspect --manifest <json> --target <version> [--workflow <id>]
agent-harness dev sync --manifest <json> [--force-rebind] [--command-id <id>] [--decision <json>]
agent-harness dev amendment-inspect --manifest <json> --change <id> [--workflow <id>]
agent-harness dev amendment-materialize --manifest <json> --run <id> --patch <json> [--compact]
agent-harness dev migrate --manifest <json> (--run <id> | --no-active-run) --command-id <id> [--decision <json>] [--budget-extension <json|->] [--for-amend <change-id>] [--verification-output-repair <json|->] [--continuous-policy-migration <json|->]
agent-harness dev recover-run --manifest <json> --run <id> [--verification-output-repair <json|->] [--command-id <id>]
agent-harness dev hold-registration --manifest <json> --run <id> --dispatch <id> --expected-revision <n> --command-id <id> [--check]
agent-harness dev stage-historical-expectation --manifest <json> --run <id> --input <json|->
agent-harness dev preserve-planning-result --manifest <json> --run <id> --command-id <id>
agent-harness dev patch plan|status --manifest <json>
agent-harness dev patch apply --manifest <json> --plan <json|-> [--command-id <id>] [--decision <json>]
agent-harness dev patch rollback --manifest <json> --target-manifest <json> [--command-id <id>] [--decision <json>]
agent-harness dev watch --manifest <json> [--once]
agent-harness dev generations --manifest <json>
agent-harness docs list|show <topic>
agent-harness config schema|validate [--config <project/harness.json>]
agent-harness doctor [--control-root <path>] [--data-root <path>]
agent-harness extension register --module <module> --expected-revision <n> --command-id <id> --decision <json>
agent-harness extension list
agent-harness extension remove --id <id> --expected-revision <n> --command-id <id> --decision <json>
agent-harness project register --descriptor <json>
agent-harness project register --id <id> --workspace <absolute-path> --profiles <id,id> --agent-execution-mode <conversation-visible|headless> --runtime <plugin-id>
agent-harness project descriptor --extension <module> --input <json>
agent-harness project list
agent-harness workspace register --input <json|-> --expected-revision <n> --command-id <id> --decision <json>
agent-harness workspace list|show [--workspace-id <id>]
agent-harness workspace rollback --workspace-id <id> --revision <n> --command-id <id> --decision <json>
agent-harness workflow list --project <id>
agent-harness source capture --input <json|->
agent-harness source read --project <id> --run <id> --dispatch <id> --source <id> --path <relative-path>
agent-harness source search --project <id> --run <id> --dispatch <id> --query <literal> [--max <n>]
agent-harness memory query --input <json|-> [--memory-root <path>]
agent-harness memory propose|stage|promote|revoke|reject --input <json|-> --expected-revision <n> --command-id <id> [--memory-root <path>]
agent-harness memory recover [--memory-root <path>]
agent-harness memory export|import --input <json|-> [--command-id <id>] [--expected-revision <n>]
agent-harness features compile --extension <module> --input <json>
agent-harness run start --project <id> --run <id> --profile <id> --features <json> [--config <json>] [--execution-workspace <absolute-path>]
agent-harness run status --project <id> --run <id>
agent-harness run budget-plan --project <id> --run <id> --request <json|->
agent-harness run budget-extend --project <id> --run <id> --proposal <json|-> --approval <json|-> --expected-revision <n> --command-id <id>
agent-harness run plan-artifact --project <id> --run <id>
agent-harness version-release status --project <id> --target <version>
agent-harness version-release promote --project <id> --target <version> --candidate-digest <sha256> --expected-revision <n> --command-id <id> --approval <json>
 agent-harness release-candidate status --kind <version|scoped> --project <id> --target <id>
 agent-harness release-candidate promote --kind <version|scoped> --project <id> --target <id> --candidate-digest <sha256> --expected-revision <n> --command-id <id> --approval <json>
agent-harness run schedule --project <id> --run <id> [--max <n|auto>] [--runtime <plugin-id>]
agent-harness run dispatch --project <id> --run <id> --dispatch <id>
agent-harness run gates --project <id> --run <id> --scope <feature|stable|final> [--fresh] [--ids <id,id>] [--progress]
agent-harness run bind --project <id> --run <id> --dispatch <id> --agent <id> --runtime-receipt <json|->
agent-harness run submit --project <id> --run <id> --dispatch <id> --result <json|->
agent-harness run heartbeat --project <id> --run <id> --lease <id> --agent <id>
agent-harness run decision --project <id> --run <id> --decision <json> [--expected-revision <n>] [--command-id <id>]
agent-harness run gate --project <id> --run <id> --gate-result <json>
agent-harness run finding-open --project <id> --run <id> --finding <json>
agent-harness run finding-resolve --project <id> --run <id> --resolution <json>
agent-harness run reopen --project <id> --run <id> --feature <id> --reason <text>
agent-harness run artifact-rebase --project <id> --run <id> --artifact-digest <digest> --features <id,id> --decision-id <id>
agent-harness run recover --project <id> --run <id> [--mode <auto|ordinary-resume|hard-recovery>] [--capsule-verification <evidence-ref>] [--resolution-ref <evidence-ref>] [--expected-revision <n>] [--command-id <id>] [--dispositions <json>] [--verified-evidence <json>]
agent-harness run recovery-rollback --project <id> --run <id> --snapshot-ref <evidence-ref>
agent-harness run close --project <id> --run <id>
agent-harness run finish-quality --project <id> --run <id> --expected-revision <n> --source-digest <sha256> --command-id <id>
agent-harness run supersede --project <id> --run <id> --replacement-run <id> --plan-digest <digest> [--reason <text>]
agent-harness lifecycle plan --input <json|-> [--control-root <path>] [--data-root <path>]
agent-harness lifecycle preflight|start --workspace-id <id> ...
agent-harness lifecycle preflight --plan <json|-> [--no-write-probe]
agent-harness lifecycle start --plan <json|-> --preflight <json> --command-id <id>
agent-harness release activation-plan [--control-root <path>] [--data-root <path>] [--project <id>] [--project-descriptor <json>]... [--extension-replacements <json>] [--runtime-composition-receipt <json>]
agent-harness release activation-apply --plan <json|-> --command-id <id> --decision <json>
agent-harness evidence add --project <id> --run <id> --file <path> [--feature <id>] [--dispatch <id>]
agent-harness recovery assess --extension <module> --importer <id> --legacy-root <path>
agent-harness recovery plan --importer <id> --legacy-root <path> --project <id> --run <id>
agent-harness recovery capsule-create --extension <module> --importer <id> --legacy-root <path> --capsule <id> --command-id <id>
agent-harness recovery capsule-verify --capsule-root <path> --project <id> --run <id> [--verification-ttl-ms <n>]
agent-harness recovery source-unavailable --extension <module> --importer <id> --legacy-root <path> --project <id> --expected-revision 0 --command-id <id> [--decision <legacy-json>]
agent-harness defect validate --input <json>
agent-harness issue record --input <json|-> --command-id <id>
agent-harness issue status --issue <id>
agent-harness issue list
agent-harness issue triage --issue <id> --input <json|-> --expected-revision <n> --command-id <id> --decision <json>
agent-harness bootstrap plan --input <json|-> [--control-root <path>] [--data-root <path>]
agent-harness bootstrap apply --plan <json> --command-id <id> --decision <json> [--control-root <path>] [--data-root <path>]

All Authority and Evidence paths are under --data-root, never under the business repository.`);

if (command === 'help' || has('--help')) {
  help();
  process.exit(0);
}

try {
if ((command === 'run' || command === 'lifecycle') && subject === 'execute') {
  throw Object.assign(new Error('Agent execution is unavailable from the standalone CLI. Use a trusted host embedding with a visible adapter or an explicit unattended authorization adapter.'), { code: 'AGENT_CLI_EXECUTION_DISABLED' });
}
if (command === 'installation' && subject === 'init') {
  const installation = await initializeHarnessInstallation({ controlRoot: take('--control-root') });
  console.log(JSON.stringify({ ok: true, installation }, null, 2));
  process.exit(0);
}

const controlRoot = harnessControlRoot(take('--control-root'));
if (command === 'init' && subject === 'create-config') {
  const output = await writeProjectHarnessTemplate(take('--config') ?? resolve(process.cwd(), 'harness.json'), { force: has('--force') });
  console.log(JSON.stringify({ ok: true, ...output }, null, 2));
  process.exit(0);
}
if ((command === 'init' && subject === 'validate') || (command === 'config' && subject === 'validate')) {
  const loaded = await loadProjectHarnessConfig(take('--config') ?? resolve(process.cwd(), 'harness.json'), { projectRoot: take('--project-root') });
  console.log(JSON.stringify({ ok: true, configPath: loaded.configPath, configDigest: loaded.configDigest, projectRoot: loaded.projectRoot, projectId: loaded.request.binding.projectId, workspaceRoot: loaded.request.binding.workspaceRoot }, null, 2));
  process.exit(0);
}
if (command === 'config' && subject === 'schema') {
  console.log(await readFile(new URL('../../../schemas/project-harness-config.schema.json', import.meta.url), 'utf8'));
  process.exit(0);
}
const docTopics = Object.freeze({
  product: 'overview/project.md', quickstart: 'guides/consumer-quickstart.md', configuration: 'guides/project-configuration.md', 'configuration-api': 'reference/configuration-api.md', workspace: 'guides/workspace-configuration.md', flow: 'guides/flow-authoring.md', control: 'guides/control-flow.md', gates: 'guides/gates-and-decisions.md', plugins: 'guides/host-plugins.md', debug: 'guides/local-debugging.md', operations: 'operations/README.md', commands: 'reference/commands.md', sdk: 'reference/sdk.md',
});
if (command === 'docs' && subject === 'list') {
  console.log(JSON.stringify({ ok: true, topics: Object.keys(docTopics) }, null, 2));
  process.exit(0);
}
if (command === 'docs' && subject === 'show') {
  const topic = argv[2];
  if (!docTopics[topic]) throw Object.assign(new Error(`Unknown documentation topic: ${topic}`), { code: 'DOC_TOPIC_UNKNOWN' });
  process.stdout.write(await readFile(new URL(`../../../docs/${docTopics[topic]}`, import.meta.url), 'utf8'));
  process.exit(0);
}
if (command === 'dev' && subject === 'patch' && ['plan', 'status'].includes(argv[2])) {
  console.log(JSON.stringify({ ok: true, plan: await createDevelopmentPatchPlan(take('--manifest')) }, null, 2));
  process.exit(0);
}
if (command === 'dev' && subject === 'sync') {
  const decision = await externalDevelopmentDecision(take('--decision'));
  const result = await syncDevelopmentSource(take('--manifest'), { decision, commandId: take('--command-id') ?? newId('dev-sync'), forceRebind: has('--force-rebind') });
  console.log(JSON.stringify({ ok: true, ...result }, null, 2));
  process.exit(0);
}
if (command === 'dev' && ['amendment-inspect', 'amendment-materialize'].includes(subject)) {
  const output = subject === 'amendment-inspect'
    ? await inspectDevelopmentAmendment({ manifestFile: take('--manifest'), selector: take('--change'), workflowId: take('--workflow') })
    : await materializeDevelopmentAmendment({ manifestFile: take('--manifest'), runId: take('--run'), patchFile: take('--patch'), compact: has('--compact') });
  console.log(JSON.stringify(output, null, 2));
  process.exit(0);
}
if (command === 'dev' && subject === 'plan-closeout') {
  const output = await closeDevelopmentReviewedPlan({ manifestFile: take('--manifest'), runId: take('--run'),
    repair: await jsonFile(take('--repair')), expectedRevision: Number(take('--expected-revision')),
    commandId: take('--command-id'), checkOnly: has('--check') });
  console.log(JSON.stringify({ ok: true, ...output }, null, 2));
  process.exit(0);
}
if (command === 'dev' && subject === 'amendment-return') {
  const output = await returnDevelopmentAmendment({ manifestFile: take('--manifest'), request: await jsonFile(take('--request')),
    expectedRevision: Number(take('--expected-revision')), commandId: take('--command-id'), checkOnly: has('--check') });
  console.log(JSON.stringify({ ok: true, ...output }, null, 2));
  process.exit(0);
}
if (command === 'dev' && subject === 'implementation-inspect') {
  const output = await inspectDevelopmentImplementationPreparation({ manifestFile: take('--manifest'),
    target: take('--target'), workflowId: take('--workflow'), historicalExpectationDigest: take('--expectation') });
  console.log(JSON.stringify({ ok: true, ...output }, null, 2));
  process.exit(0);
}
if (command === 'dev' && subject === 'stage-historical-expectation') {
  const { manifest } = await verifyDevelopmentSourceManifest(take('--manifest'));
  await createLocalDevelopmentInvocation({ projectRoot: manifest.projectRoot, configPath: manifest.configPath,
    controlRoot: manifest.controlRoot, dataRoot: manifest.dataRoot });
  const { request } = await loadProjectHarnessConfig(manifest.configPath, { projectRoot: manifest.projectRoot });
  const authorityStore = new AuthorityStore({ root: manifest.dataRoot, controlRoot: manifest.controlRoot });
  const evidenceStore = new EvidenceStore({ root: manifest.dataRoot, controlRoot: manifest.controlRoot });
  const state = await readVerifiedRunRecord(authorityStore, request.binding.projectId, take('--run'));
  const candidate = await stageHistoricalExpectationChange({
    dataRoot: manifest.dataRoot, state, evidenceStore, input: await jsonInput('--input'),
  });
  console.log(JSON.stringify({ ok: true, candidate }, null, 2));
  process.exit(0);
}
if (command === 'dev' && subject === 'migrate') {
  const result = await migrateDevelopmentSource(take('--manifest'), { runId: take('--run'),
    noActiveRun: argv.includes('--no-active-run'),
    forAmendment: take('--for-amend'),
    budgetExtension: take('--budget-extension') ? await jsonInput('--budget-extension') : null,
    verificationOutputRepair: take('--verification-output-repair') ? await jsonInput('--verification-output-repair') : null,
    continuousPolicyMigration: take('--continuous-policy-migration') ? await jsonInput('--continuous-policy-migration') : null,
    decision: await externalDevelopmentDecision(take('--decision')),
    commandId: take('--command-id') });
  console.log(JSON.stringify({ ok: true, ...result }, null, 2));
  process.exit(0);
}
if (command === 'dev' && subject === 'hold-registration') {
  const output = await holdDevelopmentRegistration({ manifestFile: take('--manifest'), runId: take('--run'),
    dispatchId: take('--dispatch'), expectedRevision: Number(take('--expected-revision')), commandId: take('--command-id'), checkOnly: has('--check') });
  console.log(JSON.stringify({ ok: true, ...output }, null, 2));
  process.exit(0);
}
if (command === 'dev' && subject === 'recover-run') {
  const output = await recoverLocalDevelopmentRun({ manifestFile: take('--manifest'), runId: take('--run'),
    verificationOutputRepair: take('--verification-output-repair') ? await jsonInput('--verification-output-repair') : null,
    commandId: take('--command-id') ?? newId('dev-recover-run') });
  console.log(JSON.stringify({ ok: true, ...output }, null, 2));
  process.exit(0);
}
if (command === 'dev' && subject === 'preserve-planning-result') {
  const output = await retirePlanningOutput({ manifestFile: take('--manifest'), runId: take('--run'), commandId: take('--command-id') });
  console.log(JSON.stringify({ ok: true, ...output }, null, 2));
  process.exit(0);
}
if (command === 'dev' && subject === 'plan-source-compatible') {
  const output = await recordDevelopmentPlanSourceCompatibility({ manifestFile: take('--manifest'), runId: take('--run'),
    decision: await jsonFile(take('--decision')), commandId: take('--command-id') ?? newId('dev-plan-source-compatible') });
  console.log(JSON.stringify({ ok: true, ...output }, null, 2));
  process.exit(0);
}
if (command === 'dev' && subject === 'patch' && argv[2] === 'apply') {
  const planInput = await jsonInput('--plan');
  const plan = planInput.plan ?? planInput;
  const declaredManifest = take('--manifest');
  if (declaredManifest && resolve(declaredManifest) !== resolve(plan.manifestFile)) throw Object.assign(new Error('--manifest does not match the development patch plan.'), { code: 'DEVELOPMENT_PATCH_MANIFEST_MISMATCH' });
  const decision = await externalDevelopmentDecision(take('--decision'));
  console.log(JSON.stringify({ ok: true, ...await applySourcePatch(plan, { decision, commandId: take('--command-id') ?? newId('dev-patch') }) }, null, 2));
  process.exit(0);
}
if (command === 'dev' && subject === 'patch' && argv[2] === 'rollback') {
  const decision = await externalDevelopmentDecision(take('--decision'));
  const currentManifest = JSON.parse(await readFile(resolve(take('--manifest')), 'utf8'));
  const developmentInvocation = decision ? null : await createLocalDevelopmentInvocation({ projectRoot: currentManifest.projectRoot, configPath: currentManifest.configPath, controlRoot: currentManifest.controlRoot, dataRoot: currentManifest.dataRoot });
  const commandId = take('--command-id') ?? newId('dev-rollback');
  const rolledBack = await rollbackDevelopmentPatch({ manifestFile: take('--manifest'), targetManifestFile: take('--target-manifest'), commandId, authorityDecision: decision, developmentInvocation });
  const loaded = await loadProjectHarnessConfig(rolledBack.manifest.configPath, { projectRoot: rolledBack.manifest.projectRoot });
  const releaseIdentity = { version: rolledBack.manifest.release.version, artifactDigest: rolledBack.manifest.release.artifactDigest, verified: true, development: true };
  const initPlan = await createProjectInitializationPlan(rolledBack.manifest.configPath, { projectRoot: loaded.projectRoot, controlRoot: rolledBack.manifest.controlRoot, dataRoot: rolledBack.manifest.dataRoot, releaseIdentity, mode: 'source-link' });
  const initialization = await applyProjectInitializationPlan(initPlan, { controlRoot: rolledBack.manifest.controlRoot, dataRoot: rolledBack.manifest.dataRoot, releaseIdentity, commandId: `${commandId}.rebind`, authorityDecision: decision, developmentInvocation });
  const bindingFile = await refreshLocalCodexBindings(take('--manifest'), rolledBack.manifest, initialization);
  console.log(JSON.stringify({ ok: true, ...rolledBack, initialization, bindingFile, continuation: 'restart-coordinator-and-resume-same-run' }, null, 2));
  process.exit(0);
}
if (command === 'dev' && subject === 'generations') {
  const verified = await verifyDevelopmentSourceManifest(take('--manifest'));
  const directory = resolve(verified.manifest.dataRoot, 'development', 'generations');
  let generations = [];
  try { generations = (await readdir(directory, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name).sort(); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  console.log(JSON.stringify({ ok: true, bindingId: verified.manifest.bindingId, current: verified.manifest.release.artifactDigest, generations }, null, 2));
  process.exit(0);
}
if (command === 'dev' && subject === 'watch') {
  const manifestFile = take('--manifest');
  const initial = await createDevelopmentPatchPlan(manifestFile);
  process.stdout.write(`${JSON.stringify({ type: 'agent-harness.development-patch', plan: initial })}\n`);
  if (has('--once')) process.exit(0);
  for await (const event of watch(initial.sourceRoot, { recursive: true })) {
    if (String(event.filename ?? '').includes('.agent-harness-data')) continue;
    const plan = await createDevelopmentPatchPlan(manifestFile);
    process.stdout.write(`${JSON.stringify({ type: 'agent-harness.development-patch', event: event.eventType, path: event.filename ?? null, plan })}\n`);
  }
  process.exit(0);
}
if (command === 'dev' && ['attach', 'rebind', 'execute'].includes(subject)) {
  const configPath = resolve(take('--config') ?? resolve(process.cwd(), 'harness.json'));
  const loaded = await loadProjectHarnessConfig(configPath, { projectRoot: take('--project-root') });
  const bindingId = take('--binding-id') ?? loaded.config.binding.alias ?? loaded.request.binding.projectId;
  const devDataRoot = resolve(take('--data-root') ?? resolve(controlRoot, '.agent-harness-data', 'development', bindingId));
  const decision = await externalDevelopmentDecision(take('--decision'));
  const developmentInvocation = decision ? null : await createLocalDevelopmentInvocation({ projectRoot: loaded.projectRoot, configPath, controlRoot, dataRoot: devDataRoot });
  const development = await writeDevelopmentSourceManifest({ bindingId, sourceRoot: harnessProjectRoot(), controlRoot, dataRoot: devDataRoot, configPath, projectRoot: loaded.projectRoot });
  const releaseIdentity = { version: development.manifest.release.version, artifactDigest: development.manifest.release.artifactDigest, verified: true, development: true };
  const plan = await createProjectInitializationPlan(configPath, { projectRoot: loaded.projectRoot, controlRoot, dataRoot: devDataRoot, releaseIdentity, mode: 'source-link' });
  if (subject === 'execute') {
    const output = await applyProjectInitializationPlan(plan, { controlRoot, dataRoot: devDataRoot, releaseIdentity, commandId: take('--command-id') ?? newId('dev-init'), authorityDecision: decision, developmentInvocation });
    const bindingFile = await refreshLocalChannelBindings(development.file, development.manifest, output);
    console.log(JSON.stringify({ ok: true, mode: 'source-link', manifestFile: development.file, manifest: development.manifest, plan, ...output, ...(bindingFile ? { bindingFile } : {}) }, null, 2));
    process.exit(0);
  }
  console.log(JSON.stringify({ ok: true, mode: 'source-link', manifestFile: development.file, manifest: development.manifest, plan, next: 'agent-harness dev apply --manifest <manifestFile> --plan <planFile> [--command-id <id>] [--decision <decision.json>]' }, null, 2));
  process.exit(0);
}
if (command === 'dev' && subject === 'verify') {
  const verified = await verifyDevelopmentSourceManifest(take('--manifest'));
  console.log(JSON.stringify({ ok: true, manifest: verified.manifest, releaseIdentity: verified.releaseIdentity }, null, 2));
  process.exit(0);
}
if (command === 'dev' && subject === 'apply') {
  const verified = await verifyDevelopmentSourceManifest(take('--manifest'));
  const plan = await jsonInput('--plan');
  if (plan.bootstrapPlan?.harness?.artifactDigest !== verified.releaseIdentity.artifactDigest) throw Object.assign(new Error('Development manifest does not match the initialization plan.'), { code: 'DEVELOPMENT_INIT_IDENTITY_MISMATCH' });
  const decision = await externalDevelopmentDecision(take('--decision'));
  const developmentInvocation = decision ? null : await createLocalDevelopmentInvocation({ projectRoot: verified.manifest.projectRoot, configPath: verified.manifest.configPath, controlRoot: verified.manifest.controlRoot, dataRoot: verified.manifest.dataRoot });
  const output = await applyProjectInitializationPlan(plan, { controlRoot: verified.manifest.controlRoot, dataRoot: verified.manifest.dataRoot, releaseIdentity: verified.releaseIdentity, commandId: take('--command-id') ?? newId('dev-apply'), authorityDecision: decision, developmentInvocation });
  const bindingFile = await refreshLocalChannelBindings(take('--manifest'), verified.manifest, output);
  console.log(JSON.stringify({ ok: true, ...output, ...(bindingFile ? { bindingFile } : {}), developmentManifest: take('--manifest') }, null, 2));
  process.exit(0);
}
if (command === 'dev' && subject === 'doctor') {
  const verified = await verifyDevelopmentSourceManifest(take('--manifest'));
  const loaded = await loadProjectHarnessConfig(verified.manifest.configPath, { projectRoot: verified.manifest.projectRoot });
  const readiness = await inspectLifecycleReadiness({ controlRoot: verified.manifest.controlRoot, dataRoot: verified.manifest.dataRoot, releaseIdentity: verified.releaseIdentity, projectId: loaded.request.binding.projectId, profileId: loaded.request.binding.profileId, extensionId: loaded.request.binding.extensionId, executionWorkspaceRoot: loaded.request.binding.workspaceRoot, developmentMode: true });
  console.log(JSON.stringify({ ok: readiness.registryReady, mode: 'source-link', sourceDigest: verified.releaseIdentity.artifactDigest, readiness }, null, 2));
  process.exit(0);
}
if (command === 'issue' && subject === 'record') {
  const receipt = await recordIssueIntake(await jsonInput('--input'), { controlRoot, commandId: take('--command-id') });
  console.log(JSON.stringify({ ok: true, receipt }, null, 2));
  process.exit(0);
}
if (command === 'issue' && subject === 'status') {
  console.log(JSON.stringify({ ok: true, issueId: take('--issue'), triage: await readIssueTriage(take('--issue'), { controlRoot }) }, null, 2));
  process.exit(0);
}
if (command === 'issue' && subject === 'list') {
  console.log(JSON.stringify({ ok: true, issues: await listIssueRecords({ controlRoot }) }, null, 2));
  process.exit(0);
}
if (command === 'issue' && subject === 'triage') {
  const output = await recordIssueTriage(take('--issue'), await jsonInput('--input'), {
    controlRoot,
    expectedRevision: Number(take('--expected-revision')),
    commandId: take('--command-id'),
    authorityDecision: take('--decision') ? await jsonFile(take('--decision')) : null,
  });
  console.log(JSON.stringify({ ok: true, ...output }, null, 2));
  process.exit(0);
}
const developmentManifestFile = take('--development-manifest');
const development = developmentManifestFile ? await verifyDevelopmentSourceManifest(developmentManifestFile) : null;
const samePath = (left, right) => process.platform === 'win32' ? resolve(left).toLowerCase() === resolve(right).toLowerCase() : resolve(left) === resolve(right);
const dataRoot = resolve(take('--data-root') ?? development?.manifest.dataRoot ?? defaultDataRoot(controlRoot));
if (development) {
  if (!samePath(controlRoot, development.manifest.controlRoot) || !samePath(dataRoot, development.manifest.dataRoot)) throw Object.assign(new Error('Development manifest does not match the selected control and data roots.'), { code: 'DEVELOPMENT_MANIFEST_ROOT_MISMATCH' });
  if (take('--harness-digest') && take('--harness-digest') !== development.releaseIdentity.artifactDigest) throw Object.assign(new Error('Development manifest does not match --harness-digest.'), { code: 'DEVELOPMENT_MANIFEST_RELEASE_MISMATCH' });
  const developmentCommandAllowed = (command === 'workflow' && subject === 'list') || (command === 'lifecycle' && ['plan', 'preflight'].includes(subject)) || (command === 'project' && subject === 'list') || (command === 'extension' && subject === 'list') || (command === 'run' && ['decision', 'budget-plan', 'budget-extend'].includes(subject)) || (['version-release', 'release-candidate'].includes(command) && ['status', 'promote'].includes(subject)) || command === 'doctor';
  if (!developmentCommandAllowed) throw Object.assign(new Error('Development manifest is limited to inspection, planning, preflight, exact reviewed-plan or closeout decisions, and frozen version release status/promotion. Use the dev commands for source binding changes.'), { code: 'DEVELOPMENT_MANIFEST_COMMAND_UNSUPPORTED' });
  if (['version-release', 'release-candidate'].includes(command) && subject === 'promote') await createLocalDevelopmentInvocation({
    projectRoot: development.manifest.projectRoot,
    configPath: development.manifest.configPath,
    controlRoot,
    dataRoot,
  });
}
const scopedWorkspaceId = take('--workspace-id') ?? null;
if (scopedWorkspaceId) safeSegment(scopedWorkspaceId, 'workspaceId');
const runDataRoot = scopedWorkspaceId ? resolve(dataRoot, 'workspaces', scopedWorkspaceId) : dataRoot;
const releaseIdentity = development?.releaseIdentity ?? await loadReleaseIdentity({ artifactDigest: take('--harness-digest') });
const extensionRegistry = new ExtensionRegistry({ dataRoot, controlRoot, developmentMode: Boolean(development) });

if (command === 'init' && subject === 'plan') {
  const configPath = take('--config') ?? resolve(process.cwd(), 'harness.json');
  const plan = await createProjectInitializationPlan(configPath, { projectRoot: take('--project-root'), controlRoot, dataRoot, releaseIdentity, mode: 'installed' });
  console.log(JSON.stringify({ ok: true, plan }, null, 2));
  process.exit(0);
}
if (command === 'init' && subject === 'execute') {
  const configPath = take('--config') ?? resolve(process.cwd(), 'harness.json');
  const plan = await createProjectInitializationPlan(configPath, { projectRoot: take('--project-root'), controlRoot, dataRoot, releaseIdentity, mode: 'installed' });
  const output = await applyProjectInitializationPlan(plan, { controlRoot, dataRoot, releaseIdentity, commandId: take('--command-id'), authorityDecision: await jsonFile(take('--decision')) });
  console.log(JSON.stringify({ ok: true, plan, ...output }, null, 2));
  process.exit(0);
}
if (command === 'init' && subject === 'apply') {
  const output = await applyProjectInitializationPlan(await jsonInput('--plan'), { controlRoot, dataRoot, releaseIdentity, commandId: take('--command-id'), authorityDecision: await jsonFile(take('--decision')) });
  console.log(JSON.stringify({ ok: true, ...output }, null, 2));
  process.exit(0);
}

if (command === 'release' && subject === 'activation-plan') {
  const projectDescriptors = await Promise.all(takeAll('--project-descriptor').map(jsonFile));
  const extensionReplacements = take('--extension-replacements') ? await jsonFile(take('--extension-replacements')) : [];
  const runtimeCompositionReceiptFile = take('--runtime-composition-receipt');
  const runtimeCompositionReceipt = runtimeCompositionReceiptFile ? await jsonFile(runtimeCompositionReceiptFile) : null;
  const plan = await createReleaseActivationPlan({ controlRoot, dataRoot, releaseIdentity, runtimeCompositionReceipt, projectIds: takeAll('--project'), projectDescriptors, extensionReplacements });
  console.log(JSON.stringify({ ok: true, plan }, null, 2));
  process.exit(0);
}
if (command === 'release' && subject === 'activation-apply') {
  const output = await applyReleaseActivationPlan(await jsonInput('--plan'), { controlRoot, dataRoot, releaseIdentity, commandId: take('--command-id'), authorityDecision: take('--decision') ? await jsonFile(take('--decision')) : null, activateInstallation: true });
  console.log(JSON.stringify({ ok: true, ...output }, null, 2));
  process.exit(0);
}

if (command === 'bootstrap' && subject === 'plan') {
  const plan = await createBootstrapPlan(await jsonInput('--input'), { controlRoot, dataRoot, releaseIdentity });
  console.log(JSON.stringify({ ok: true, plan }, null, 2));
  process.exit(0);
}
if (command === 'bootstrap' && subject === 'apply') {
  const output = await applyBootstrapPlan(await jsonInput('--plan'), {
    controlRoot,
    dataRoot,
    releaseIdentity,
    commandId: take('--command-id'),
    authorityDecision: take('--decision') ? await jsonFile(take('--decision')) : null,
  });
  console.log(JSON.stringify({ ok: true, ...output }, null, 2));
  process.exit(0);
}

if (command === 'extension' && subject === 'register') {
  const receipt = await extensionRegistry.register(take('--module'), { cwd: process.cwd(), expectedRevision: Number(take('--expected-revision')), commandId: take('--command-id'), authorityDecision: take('--decision') ? await jsonFile(take('--decision')) : null });
  console.log(JSON.stringify({ ok: true, receipt }, null, 2));
  process.exit(0);
}
if (command === 'extension' && subject === 'list') {
  console.log(JSON.stringify({ ok: true, registry: await extensionRegistry.list() }, null, 2));
  process.exit(0);
}
if (command === 'extension' && subject === 'remove') {
  const receipt = await extensionRegistry.remove(take('--id'), { expectedRevision: Number(take('--expected-revision')), commandId: take('--command-id'), authorityDecision: take('--decision') ? await jsonFile(take('--decision')) : null });
  console.log(JSON.stringify({ ok: true, receipt }, null, 2));
  process.exit(0);
}

if (command === 'doctor') {
  const readiness = await inspectLifecycleReadiness({
    controlRoot,
    dataRoot,
    releaseIdentity,
    projectId: take('--project'),
    profileId: take('--profile'),
    extensionId: take('--extension-id'),
    executionWorkspaceRoot: take('--execution-workspace') ? resolve(take('--execution-workspace')) : undefined,
    developmentMode: Boolean(development),
  });
  console.log(JSON.stringify({
    ok: true,
    version: releaseIdentity.version,
    artifactDigest: releaseIdentity.artifactDigest,
    node: process.version,
    projectRoot: harnessProjectRoot(),
    writeBoundary: 'standalone-control-root-only',
    ...readiness,
    initialized: readiness.storageReady,
  }, null, 2));
  process.exit(0);
}

if (command === 'defect' && subject === 'validate') {
  console.log(JSON.stringify({ ok: true, bundle: verifyDefectBundle(await jsonFile(take('--input'))) }, null, 2));
  process.exit(0);
}

if (command === 'project' && subject === 'list') {
  const projects = await new ProjectRegistry({ root: dataRoot, controlRoot }).list();
  console.log(JSON.stringify({ ok: true, projects }, null, 2));
  process.exit(0);
}
if (command === 'workspace' && await handleWorkspaceCommand({ subject, dataRoot, controlRoot, take, jsonFile, jsonInput })) process.exit(0);
if (command === 'source' && await handleSourceCommand({ subject, runDataRoot, controlRoot, dataRoot, scopedWorkspaceId, releaseIdentity, take, optionalNumber, jsonInput })) process.exit(0);
if (command === 'memory' && await handleMemoryCommand({ subject, runDataRoot, controlRoot, take, optionalNumber, jsonInput })) process.exit(0);

if (command === 'run' && subject === 'status') {
  console.log(JSON.stringify({ ok: true, ...(await readRunStatus({ controlRoot, dataRoot: runDataRoot, projectId: take('--project'), runId: take('--run') })) }, null, 2));
  process.exit(0);
}
if (command === 'run' && subject === 'plan-artifact') {
  const store = new AuthorityStore({ root: runDataRoot, controlRoot });
  const state = await store.read(take('--project'), take('--run'));
  const artifact = await ensurePlanApprovalArtifact(store.root, state);
  console.log(JSON.stringify({ ok: Boolean(artifact), artifact, approved: planApprovalSatisfied(state) }, null, 2));
  process.exit(artifact ? 0 : 2);
}

const registeredExtensions = await extensionRegistry.loadInstalled();
const explicitExtensions = await Promise.all(takeAll('--extension').map(module => loadExtensionPack(module, { cwd: process.cwd(), controlRoot, requireArtifactManifest: !development })));
const extensionsById = new Map(registeredExtensions.map(pack => [pack.id, pack]));
for (const pack of explicitExtensions) {
  const prior = extensionsById.get(pack.id);
  if (prior && prior.digest !== pack.digest) throw Object.assign(new Error(`Extension ${pack.id} conflicts with its registered artifact.`), { code: 'EXTENSION_EXPLICIT_CONFLICT' });
  extensionsById.set(pack.id, pack);
}
const extensions = [...extensionsById.values()];
if (command === 'workflow' && subject === 'list') {
  const project = await new ProjectRegistry({ root: runDataRoot, controlRoot, workspaceRegistry: new WorkspaceRegistry({ root: dataRoot, controlRoot }), workspaceId: scopedWorkspaceId }).get(take('--project'));
  const workflows = extensions.flatMap(extension => (extension.workflows ?? []).map(workflow => ({ id: workflow.id, version: workflow.version, artifactDigest: workflow.artifactDigest, profileId: workflow.profileId, extensionId: extension.id, actions: Object.keys(extension.commandManifest?.actions ?? {}) })))
    .filter(workflow => (project.extensions ?? []).some(extension => extension.id === workflow.extensionId) && (!project.workflows?.length || project.workflows.some(bound => bound.id === workflow.id && bound.artifactDigest === workflow.artifactDigest)));
  console.log(JSON.stringify({ ok: true, projectId: project.id, workflows }, null, 2));
  process.exit(0);
}
if (command === 'lifecycle' && subject === 'plan') {
  const input = await jsonInput('--input');
  const selectedWorkspace = input.workspaceId ?? scopedWorkspaceId ?? (input.workspaceAlias ? (await new WorkspaceRegistry({ root: dataRoot, controlRoot }).resolveAlias(input.workspaceAlias)).workspaceId : null);
  const harness = await createHarness({ controlRoot, dataRoot, workspaceId: selectedWorkspace, memoryRoot: take('--memory-root'), extensions, releaseIdentity, strictProjectIdentity: !development, initializeStorage: false });
  const plan = await harness.createLifecyclePlan(input);
  console.log(JSON.stringify({ ok: true, plan }, null, 2));
  process.exit(0);
}
if (command === 'project' && subject === 'descriptor') {
  const capable = (explicitExtensions.length ? explicitExtensions : extensions).filter(pack => typeof pack.operations.createProjectDescriptor === 'function');
  if (capable.length !== 1) throw new Error('Exactly one descriptor-capable Extension Pack is required.');
  const descriptor = capable[0].operations.createProjectDescriptor(await jsonFile(take('--input')));
  if (!releaseIdentity.artifactDigest) throw Object.assign(new Error('Project Descriptor generation requires a verified Harness release artifact.'), { code: 'HARNESS_RELEASE_ARTIFACT_REQUIRED' });
  descriptor.harness ??= { version: releaseIdentity.version, artifactDigest: releaseIdentity.artifactDigest };
  descriptor.extensions = (descriptor.extensions ?? []).map(required => {
    const installed = extensions.find(pack => pack.id === required.id);
    if (!installed?.digest) throw Object.assign(new Error(`Project Descriptor requires an installed, verified Extension artifact: ${required.id}`), { code: 'PROJECT_EXTENSION_ARTIFACT_REQUIRED' });
    return { ...required, digest: installed.digest };
  });
  console.log(JSON.stringify(descriptor, null, 2));
  process.exit(0);
}

if (command === 'features' && subject === 'compile') {
  const input = await jsonFile(take('--input'));
  const capable = (explicitExtensions.length ? explicitExtensions : extensions).filter(pack => typeof pack.operations.compileFeatureGraph === 'function');
  if (capable.length !== 1) throw new Error('Exactly one compiler-capable Extension Pack is required.');
  const features = capable[0].operations.compileFeatureGraph(input);
  console.log(JSON.stringify(features, null, 2));
  process.exit(0);
}

  const readOnlyHarness = command === 'run' && subject === 'budget-plan' || command === 'recovery' && ['assess', 'plan'].includes(subject) || ['version-release', 'release-candidate'].includes(command) && subject === 'status';
  const harness = await createHarness({ controlRoot, dataRoot, workspaceId: scopedWorkspaceId, memoryRoot: take('--memory-root'), extensions, releaseIdentity, strictProjectIdentity: !development, initializeStorage: !readOnlyHarness });
  if (command === 'run' && ['budget-plan', 'budget-extend'].includes(subject)) {
    const state = await harness.authorityStore.read(take('--project'), take('--run'));
    if (subject === 'budget-plan') {
      const proposal = await previewImplementationBudget({ harness, state, development, request: await jsonInput('--request') });
      console.log(JSON.stringify({ ok: true, proposal, executionStarted: false }, null, 2));
    } else {
      const proposal = await jsonInput('--proposal');
      const approval = await jsonInput('--approval');
      await verifyImplementationBudgetScope({ harness, state, development, featureId: proposal.featureId });
      if (!take('--command-id') || !Number.isSafeInteger(Number(take('--expected-revision')))) throw Object.assign(new Error('Budget extension requires a command ID and exact expected revision.'), { code: 'BUDGET_EXTENSION_COMMAND_REQUIRED' });
      const output = await harness.kernel.extendAttemptBudget(state.projectId, state.runId, { proposal, approval },
        { commandId: take('--command-id'), expectedRevision: Number(take('--expected-revision')) });
      console.log(JSON.stringify({ ok: true, ...output.result, revision: output.state.revision, executionStarted: false }, null, 2));
    }
  } else if (command === 'version-release' && subject === 'status') {
    const output = await harness.readVersionRelease(take('--project'), take('--target'));
    console.log(JSON.stringify({ ok: true, ...output }, null, 2));
  } else if (command === 'version-release' && subject === 'promote') {
    const output = await harness.promoteVersionRelease({ projectId: take('--project'), target: take('--target'), candidateDigest: take('--candidate-digest'),
      expectedRevision: Number(take('--expected-revision')), commandId: take('--command-id'), approval: await jsonInput('--approval') });
    console.log(JSON.stringify({ ok: true, ...output }, null, 2));
  } else if (command === 'release-candidate' && subject === 'status') {
    const kind = take('--kind');
    if (!['version', 'scoped'].includes(kind)) throw Object.assign(new Error('Release candidate kind must be version or scoped.'), { code: 'RELEASE_KIND_INVALID' });
    const output = kind === 'version' ? await harness.readVersionRelease(take('--project'), take('--target')) : await harness.readScopedRelease(take('--project'), take('--target'));
    console.log(JSON.stringify({ ok: true, ...output }, null, 2));
  } else if (command === 'release-candidate' && subject === 'promote') {
    const kind = take('--kind');
    if (!['version', 'scoped'].includes(kind)) throw Object.assign(new Error('Release candidate kind must be version or scoped.'), { code: 'RELEASE_KIND_INVALID' });
    const output = await (kind === 'version' ? harness.promoteVersionRelease : harness.promoteScopedRelease)({ projectId: take('--project'), target: take('--target'), candidateDigest: take('--candidate-digest'),
      expectedRevision: Number(take('--expected-revision')), commandId: take('--command-id'), approval: await jsonInput('--approval') });
    console.log(JSON.stringify({ ok: true, ...output }, null, 2));
  } else if (command === 'project' && subject === 'register') {
    const runtimePluginId = take('--runtime');
    const rawInput = take('--descriptor') ? await jsonFile(take('--descriptor')) : { id: take('--id'), workspace: { root: resolve(take('--workspace')) }, profiles: String(take('--profiles') ?? '').split(',').filter(Boolean), policy: { agentExecutionMode: take('--agent-execution-mode'), defaultRuntimePlugin: runtimePluginId, runtimePlugins: runtimePluginId ? [runtimePluginId] : [], promptCodecPlugin: take('--prompt-codec') } };
    const input = {
      ...rawInput,
      harness: rawInput.harness ?? { version: releaseIdentity.version, artifactDigest: releaseIdentity.artifactDigest },
      extensions: (rawInput.extensions ?? []).map(required => {
        const installed = extensions.find(pack => pack.id === required.id);
        return required.digest || !installed?.digest ? required : { ...required, digest: installed.digest };
      }),
    };
    const descriptor = await harness.projectRegistry.register(input, { expectedRevision: Number(take('--expected-revision') ?? 0), commandId: take('--command-id') ?? newId('command'), authorityDecision: take('--decision') ? await jsonFile(take('--decision')) : null });
    console.log(JSON.stringify({ ok: true, descriptor }, null, 2));
  } else if (command === 'run' && subject === 'start') {
    const input = { projectId: take('--project'), runId: take('--run'), profileId: take('--profile'), features: await jsonFile(take('--features')), profileConfig: take('--config') ? await jsonFile(take('--config')) : {}, artifactDigest: take('--artifact-digest') ?? null, ...(take('--execution-workspace') ? { executionWorkspaceRoot: resolve(take('--execution-workspace')) } : {}) };
    const output = await harness.startRun(input, { commandId: take('--command-id') ?? newId('command') });
    console.log(JSON.stringify({ ok: true, state: output.state, reused: output.reused }, null, 2));
  } else if (command === 'lifecycle' && subject === 'start') {
    const output = await harness.startLifecyclePlan(await jsonInput('--plan'), { commandId: take('--command-id'), preflightReport: await preflightInput() });
    console.log(JSON.stringify({ ok: ['started', 'closed'].includes(output.status), ...output }, null, 2));
  } else if (command === 'lifecycle' && subject === 'preflight') {
    const output = await harness.createExecutionReadinessReport(await jsonInput('--plan'), { onGateProgress: progressWriter, probeWrite: !has('--no-write-probe') });
    console.log(JSON.stringify({ ok: output.executionReady, report: output }, null, 2));
  } else if (command === 'run' && subject === 'schedule') {
    const state = await harness.authorityStore.read(take('--project'), take('--run'));
    const output = await harness.dispatch(state.projectId, state.runId, { maxConcurrency: optionalNumber('--max'), runtimePluginId: take('--runtime') ?? null }, { expectedRevision: state.revision, commandId: take('--command-id') ?? newId('command') });
    console.log(JSON.stringify({ ok: true, ...output.result, revision: output.state.revision }, null, 2));
  } else if (command === 'run' && subject === 'dispatch') {
    const output = await harness.readDispatchPacket(take('--project'), take('--run'), take('--dispatch'));
    console.log(JSON.stringify({ ok: true, ...output }, null, 2));
  } else if (command === 'run' && subject === 'gates') {
    const runner = new ProjectGateRunner({ harness, onProgress: progressWriter });
    const output = await runner.run({ projectId: take('--project'), runId: take('--run'), scope: take('--scope') ?? 'final', forceFresh: has('--fresh'), gateIds: String(take('--ids') ?? '').split(',').filter(Boolean) });
    console.log(JSON.stringify({ ok: output.results.every(result => result.status === 'passed'), ...output }, null, 2));
  } else if (command === 'run' && subject === 'bind') {
    const state = await harness.authorityStore.read(take('--project'), take('--run'));
    const output = await harness.bindDispatch(state.projectId, state.runId, { dispatchId: take('--dispatch'), agentId: take('--agent'), runtimeReceipt: await jsonInput('--runtime-receipt') }, { expectedRevision: state.revision, commandId: take('--command-id') ?? newId('command') });
    console.log(JSON.stringify({ ok: true, lease: output.result.lease, revision: output.state.revision }, null, 2));
  } else if (command === 'run' && subject === 'submit') {
    const output = await harness.recordResult(take('--project'), take('--run'), take('--dispatch'), await jsonInput('--result'), { commandId: take('--command-id') ?? newId('command') });
    console.log(JSON.stringify({ ok: true, ...output.result, revision: output.state.revision }, null, 2));
  } else if (command === 'run' && subject === 'heartbeat') {
    const state = await harness.authorityStore.read(take('--project'), take('--run'));
    const leaseId = take('--lease');
    const agentId = take('--agent');
    const lease = state.leases.find(item => item.leaseId === leaseId);
    const output = await harness.recordHeartbeat(state.projectId, state.runId, { leaseId, dispatchId: lease?.dispatchId, agentId, progress: take('--progress') ?? null }, { expectedRevision: state.revision, commandId: take('--command-id') ?? newId('command') });
    console.log(JSON.stringify({ ok: true, ...output.result, revision: output.state.revision }, null, 2));
  } else if (command === 'run' && subject === 'decision') {
    const state = await harness.authorityStore.read(take('--project'), take('--run'));
    const decision = development ? await externalDevelopmentDecision(take('--decision')) : await jsonFile(take('--decision'));
    let decisionScope = null;
    if (development) {
      await createLocalDevelopmentInvocation({ projectRoot: development.manifest.projectRoot,
        configPath: development.manifest.configPath, controlRoot, dataRoot });
      const config = await loadProjectHarnessConfig(development.manifest.configPath,
        { projectRoot: development.manifest.projectRoot });
      const project = await harness.projectRegistry.get(state.projectId);
      const workspaceMatch = samePath(project.workspace.root, development.manifest.projectRoot)
        && Boolean(state.metadata?.workspace?.root)
        && samePath(state.metadata.workspace.root, project.workspace.root);
      const currentSourceDigest = workspaceMatch
        ? (await captureWorkspace(project.workspace.root, { excluded: project.workspace.excluded ?? [] })).digest : null;
      const scopeInput = { state, decision, projectId: config.request.binding.projectId,
        expectedRevision: Number(take('--expected-revision')), commandId: take('--command-id'),
        profile: harness.profileRegistry.get(state.profile.id), workspaceMatch };
      decisionScope = decision?.id === 'implementation-plan-approved'
        ? { ...assertDevelopmentPlanDecisionScope(scopeInput), kind: 'plan' }
        : { ...assertDevelopmentCloseoutDecisionScope({ ...scopeInput, currentSourceDigest }), kind: 'closeout' };
    }
    const output = decisionScope?.recorded
      ? { result: { decision: state.decisions.find(item => item.id === decision.id) }, state }
      : await harness.kernel.recordDecision(state.projectId, state.runId, decision, { expectedRevision: state.revision, commandId: take('--command-id') ?? newId('command') });
    if (development) {
      const closed = output.state.status === 'closed' ? { result: { receipt: null }, state: output.state }
        : await harness.kernel.closeRun(state.projectId, state.runId, {},
          { expectedRevision: output.state.revision, commandId: `${take('--command-id')}.close` });
      const versionClearance = decisionScope.kind === 'closeout' ? await ensureVersionClearance(dataRoot, closed.state) : null;
      console.log(JSON.stringify({ ok: true, decision: output.result.decision, closure: closed.result,
        ...(versionClearance ? { versionClearance } : {}), revision: closed.state.revision }, null, 2));
    } else console.log(JSON.stringify({ ok: true, decision: output.result.decision, revision: output.state.revision }, null, 2));
  } else if (command === 'run' && subject === 'gate') {
    throw Object.assign(new Error('Submit Gate results through run gates, which executes the pinned Recipe and verifies its Receipt.'), { code: 'DIRECT_GATE_RESULT_DENIED' });
  } else if (command === 'run' && subject === 'finding-open') {
    const state = await harness.authorityStore.read(take('--project'), take('--run'));
    const output = await harness.kernel.recordFinding(state.projectId, state.runId, await jsonFile(take('--finding')), { expectedRevision: state.revision, commandId: take('--command-id') ?? newId('command') });
    console.log(JSON.stringify({ ok: true, finding: output.result.finding, revision: output.state.revision }, null, 2));
  } else if (command === 'run' && subject === 'finding-resolve') {
    const state = await harness.authorityStore.read(take('--project'), take('--run'));
    const output = await harness.kernel.resolveFinding(state.projectId, state.runId, await jsonFile(take('--resolution')), { expectedRevision: state.revision, commandId: take('--command-id') ?? newId('command') });
    console.log(JSON.stringify({ ok: true, finding: output.result.finding, revision: output.state.revision }, null, 2));
  } else if (command === 'run' && subject === 'reopen') {
    const state = await harness.authorityStore.read(take('--project'), take('--run'));
    const output = await harness.kernel.reopenFeature(state.projectId, state.runId, { featureId: take('--feature'), reason: take('--reason') }, { expectedRevision: state.revision, commandId: take('--command-id') ?? newId('command') });
    console.log(JSON.stringify({ ok: true, ...output.result, revision: output.state.revision }, null, 2));
  } else if (command === 'run' && subject === 'artifact-rebase') {
    const state = await harness.authorityStore.read(take('--project'), take('--run'));
    const input = { artifactDigest: take('--artifact-digest'), impactedFeatureIds: String(take('--features') ?? '').split(',').filter(Boolean), decisionId: take('--decision-id') };
    const output = await harness.kernel.rebaseArtifact(state.projectId, state.runId, input, { expectedRevision: state.revision, commandId: take('--command-id') ?? newId('command') });
    console.log(JSON.stringify({ ok: true, ...output.result, revision: output.state.revision }, null, 2));
  } else if (command === 'run' && subject === 'recover') {
    const state = await harness.authorityStore.read(take('--project'), take('--run'));
    const verificationRef = take('--capsule-verification');
    const requestedMode = take('--mode') ?? 'auto';
    const mode = requestedMode === 'auto' ? (verificationRef ? 'hard-recovery' : 'ordinary-resume') : requestedMode;
    const output = mode === 'hard-recovery'
      ? await harness.recovery.hardRecover({ projectId: state.projectId, runId: state.runId, verificationRef, resolutionRef: take('--resolution-ref'), dispositions: take('--dispositions') ? await jsonFile(take('--dispositions')) : {}, verifiedEvidenceRefs: take('--verified-evidence') ? await jsonFile(take('--verified-evidence')) : {} }, { expectedRevision: Number(take('--expected-revision') ?? state.revision), commandId: take('--command-id') ?? newId('command') })
      : await harness.kernel.recover(state.projectId, state.runId, { mode }, { expectedRevision: state.revision, commandId: take('--command-id') ?? newId('command') });
        console.log(JSON.stringify({ ok: true, ...output.result, revision: output.state.revision }, null, 2));
  } else if (command === 'run' && subject === 'recovery-rollback') {
    const state = await harness.authorityStore.read(take('--project'), take('--run'));
    const output = await harness.recovery.rollback({ projectId: state.projectId, runId: state.runId, rollbackSnapshotRef: take('--snapshot-ref') }, { expectedRevision: state.revision, commandId: take('--command-id') ?? newId('command') });
    console.log(JSON.stringify({ ok: true, ...output.result, revision: output.state.revision }, null, 2));
  } else if (command === 'run' && subject === 'close') {
    const state = await harness.authorityStore.read(take('--project'), take('--run'));
    const output = await harness.kernel.closeRun(state.projectId, state.runId, {}, { expectedRevision: state.revision, commandId: take('--command-id') ?? newId('command') });
    console.log(JSON.stringify({ ok: true, ...output.result, revision: output.state.revision }, null, 2));
  } else if (command === 'run' && subject === 'finish-quality') {
    const state = await harness.authorityStore.read(take('--project'), take('--run'));
    const expectedRevision = Number(take('--expected-revision'));
    const expectedSourceDigest = take('--source-digest');
    if (!Number.isInteger(expectedRevision) || state.revision !== expectedRevision || state.sourceDigest !== expectedSourceDigest)
      throw Object.assign(new Error('Quality finish requires the exact observed Authority revision and source digest.'), { code: 'RUN_QUALITY_FINISH_IDENTITY_STALE' });
    const output = await harness.kernel.finishRun(state.projectId, state.runId,
      { status: 'incomplete', reason: 'quality-review-limit-reached', evidenceRefs: [...new Set(state.submissions.flatMap(item => item.evidenceRefs ?? []))] },
      { expectedRevision, commandId: take('--command-id') });
    console.log(JSON.stringify({ ok: true, ...output.result, revision: output.state.revision }, null, 2));
  } else if (command === 'run' && subject === 'supersede') {
    const state = await harness.authorityStore.read(take('--project'), take('--run'));
    const output = await harness.kernel.supersedeRun(state.projectId, state.runId, { replacementRunId: take('--replacement-run'), planDigest: take('--plan-digest'), reason: take('--reason') }, { expectedRevision: state.revision, commandId: take('--command-id') ?? newId('command') });
    console.log(JSON.stringify({ ok: true, ...output.result, revision: output.state.revision }, null, 2));
  } else if (command === 'evidence' && subject === 'add') {
    const state = await harness.authorityStore.read(take('--project'), take('--run'));
    const evidence = await harness.evidenceStore.put(await readFile(resolve(take('--file'))), { projectId: state.projectId, ...(state.metadata?.workspaceRef ? { workspaceRef: state.metadata.workspaceRef } : {}), runId: state.runId, epoch: state.epoch, generation: state.generation, featureId: take('--feature') ?? null, dispatchId: take('--dispatch') ?? null, sourceDigest: state.sourceDigest, artifactDigest: state.artifactDigest, policyDigest: state.policyDigest, pluginSetDigest: state.pluginSetDigest, mediaType: take('--media-type') ?? 'application/octet-stream', labels: String(take('--labels') ?? '').split(',').filter(Boolean) });
    console.log(JSON.stringify({ ok: true, evidence }, null, 2));
  } else if (command === 'recovery' && subject === 'assess') {
    const report = await harness.recovery.assess(take('--importer'), { legacyRoot: resolve(take('--legacy-root')) });
    console.log(JSON.stringify({ ok: true, report }, null, 2));
  } else if (command === 'recovery' && subject === 'plan') {
    const plan = await harness.recovery.plan({ importerId: take('--importer'), legacyRoot: resolve(take('--legacy-root')), projectId: take('--project'), runId: take('--run') });
    console.log(JSON.stringify({ ok: true, plan }, null, 2));
  } else if (command === 'recovery' && subject === 'capsule-create') {
    const capsule = await harness.recovery.createCapsule({ importerId: take('--importer'), legacyRoot: resolve(take('--legacy-root')), capsuleId: take('--capsule'), commandId: take('--command-id'), maxBytes: take('--max-bytes') ? Number(take('--max-bytes')) : undefined, maxFiles: take('--max-files') ? Number(take('--max-files')) : undefined });
    console.log(JSON.stringify({ ok: true, capsule }, null, 2));
  } else if (command === 'recovery' && subject === 'capsule-verify') {
    const capsule = await harness.recovery.verifyCapsule(resolve(take('--capsule-root')), { projectId: take('--project'), runId: take('--run'), ttlMs: take('--verification-ttl-ms') ? Number(take('--verification-ttl-ms')) : undefined });
    console.log(JSON.stringify({ ok: true, capsule }, null, 2));
  } else if (command === 'recovery' && subject === 'source-unavailable') {
    const decisionPath = take('--decision');
    const output = await harness.recovery.recordUnavailableSource({ importerId: take('--importer'), projectId: take('--project'), legacyRoot: resolve(take('--legacy-root')), ...(decisionPath ? { decision: await jsonFile(decisionPath) } : {}) }, { expectedRevision: Number(take('--expected-revision')), commandId: take('--command-id') });
    console.log(JSON.stringify({ ok: true, ...output }, null, 2));
  } else {
    help();
    process.exitCode = 2;
  }
} catch (error) {
  console.error(JSON.stringify({ ok: false, code: error.code ?? 'UNEXPECTED_ERROR', message: error.message, details: error.details }, null, 2));
  process.exitCode = 1;
}
