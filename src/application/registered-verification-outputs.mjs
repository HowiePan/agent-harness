import { digestJson } from '../common/canonical.mjs';
import { assert } from '../common/errors.mjs';
import {
  pathWithin, validateVerificationOutputContract, verificationPathArgument, verificationPathsOverlap,
} from '../common/verification-output-contract.mjs';
import { deliveryDependenciesOf } from './delivery-sealed-inputs.mjs';
import { resolveDeclaredVerificationRoutes } from './declared-verification-routes.mjs';

const invalid = 'DELIVERY_OUTPUT_BINDING_INVALID';

/** Project policy may supply transport for an exact check without changing its logical contract. */
export const registeredVerificationOutputs = (state, project, { onUnresolved = () => {} } = {}) => {
  let policy = project?.policy?.verificationOutputBindings;
  if (policy === undefined && project?.policy?.verificationOutputRoutes === undefined) return check => check;
  if (policy === undefined) policy = { version: 'verification-output-bindings/1', checks: [] };
  const approval=state.metadata?.approvedPlan,rebase=approval?.verificationOutputBindingRebase;
  if(rebase){
    const {rebaseDigest,...body}=rebase;
    assert(rebase.version==='approved-output-binding-rebase/1'&&digestJson(body)===rebaseDigest
      &&rebase.projectId===project.id&&rebase.planRunId===approval.runId&&rebase.planDigest===approval.planDigest
      &&rebase.artifactDigest===approval.artifactDigest&&rebase.typedPlanDigest===digestJson(approval.typedPlan)
      &&rebase.registeredBindingsDigest===digestJson(policy)&&Array.isArray(rebase.mappings)
      &&rebase.mappings.length<=256,invalid,'Amended output transport binding changed.');
    const additions=rebase.mappings.map(row=>{
      const original=policy.checks.find(rule=>rule.approvedCheckDigest===row.beforeCheckDigest);
      const proposal=approval.typedPlan.proposedFeatures.find(p=>p.id===row.proposalId);
      const check=proposal?.deliveryBatches?.find(b=>b.id===row.batchId)?.checks.find(c=>c.id===row.checkId);
      assert(original&&proposal?.projectId===project.id&&check&&digestJson(check)===row.afterCheckDigest
        &&approval.typedPlan.amendment?.affectedFeatureIds?.includes(row.proposalId),invalid,'Amended transport must bind its exact approved check.');
      return {...original,approvedCheckDigest:row.afterCheckDigest};
    });
    policy={...policy,checks:[...policy.checks,...additions]};
  }
  assert(policy?.version === 'verification-output-bindings/1' && Array.isArray(policy.checks)
    && policy.checks.length <= 256, invalid, 'Invalid project verification output bindings.');
  const exactRules = new Map();
  for (const rule of policy.checks) {
    assert(rule && /^[a-f0-9]{64}$/u.test(rule.approvedCheckDigest) && !exactRules.has(rule.approvedCheckDigest)
      && Object.keys(rule).every(key => ['approvedCheckDigest', 'outputGeneration', 'generatedInputs', 'inputOptions'].includes(key))
      && (rule.outputGeneration || rule.generatedInputs), invalid, 'Each project binding must identify one approved check.');
    exactRules.set(rule.approvedCheckDigest, rule);
  }
  const { rules, unresolved } = resolveDeclaredVerificationRoutes(state, project, exactRules);
  for (const [digest, issue] of unresolved) onUnresolved(digest, issue);
  const resolved = new Map();
  const checks = state.features.flatMap(feature => feature.metadata?.deliveryBatch?.checks ?? []);
  const digests = new Map(checks.map(check => [check, digestJson(check)]));
  const directories = [];
  for (const check of checks) {
    const digest = digests.get(check);
    const rule = rules.get(digest);
    if (!rule) {
      if (check.outputGeneration) directories.push({ check, digest, directory: check.outputGeneration.directory });
      continue;
    }
    assert(!(rule.outputGeneration && check.outputGeneration), invalid, 'Project policy cannot replace an approved output generation.');
    const refs = [...(check.generatedInputs ?? []), ...(rule.generatedInputs ?? [])];
    const leaves = (rule.generatedInputs ?? []).flatMap(ref => ref.paths);
    const seals = [...(check.sealInputs ?? []), ...(check.sealedInputs ?? []).flatMap(seal => seal.paths)];
    assert(leaves.every(path => typeof path === 'string' && check.inputs.some(input => pathWithin(path, input))
      && !seals.some(seal => verificationPathsOverlap(path, seal))),
      invalid, 'Registered generated files must belong to the approved input roster.');
    const inputs = [...new Set([...check.inputs, ...leaves])];
    const options = rule.inputOptions ?? [];
    assert(Array.isArray(options) && options.length <= 16, invalid, 'Invalid generated input options.');
    const command = [...check.command];
    const optionNames = new Set(command.slice(1).map(arg => arg.split('=', 1)[0]));
    for (const input of options) {
      const { option, path } = input ?? {};
      assert(typeof option === 'string' && /^--[a-z][a-z0-9-]*$/u.test(option) && !optionNames.has(option)
        && (rule.generatedInputs ?? []).some(ref => ref.paths.includes(path)),
      invalid, 'A project binding option must name an added generated input without overriding existing arguments.');
      optionNames.add(option);
      command.push(`${option}=${path}`);
    }
    const effective = { ...check, command, inputs,
      ...(rule.outputGeneration ? { outputGeneration: rule.outputGeneration } : {}),
      ...(refs.length ? { generatedInputs: refs } : {}) };
    validateVerificationOutputContract(effective, { maximumInputs: 256 });
    if (rule.outputGeneration) {
      const { root, directory } = rule.outputGeneration;
      const artifacts = state.metadata?.projectFilePolicy?.artifactRoots ?? [];
      assert(artifacts.some(artifact => pathWithin(root, artifact) && pathWithin(directory, artifact)),
        invalid, 'Project verification output bindings must stay inside one authorized artifact root.');
      directories.push({ check, digest, directory });
    }
    resolved.set(digest, effective);
  }
  for (const { check, digest, directory } of directories) {
    assert(!directories.some(other => other.digest !== digest && verificationPathsOverlap(directory, other.directory))
      && !checks.some(other => (other !== check || resolved.has(digest))
        && [...other.inputs, ...other.outputs].some(path => verificationPathsOverlap(directory, path))),
    invalid, 'A generated directory must be exclusive to its check.');
  }
  const resolve = check => resolved.get(digests.get(check) ?? digestJson(check)) ?? check;
  for (const feature of state.features) {
    const consumerChecks = feature.metadata?.deliveryBatch?.checks ?? [];
    const needsValidation = consumerChecks.some(check => resolved.has(digests.get(check))
      || directories.some(({ check: producer, digest }) => resolved.has(digest)
        && check.inputs.some(input => producer.outputs.some(output => verificationPathsOverlap(input, output)))));
    if (!needsValidation) continue;
    const dependencies = deliveryDependenciesOf(state, feature);
    for (const original of consumerChecks) {
      const check = resolve(original);
      for (const producer of state.features) for (const approved of producer.metadata?.deliveryBatch?.checks ?? []) {
        if (!resolved.has(digests.get(approved)) || !resolve(approved).outputGeneration) continue;
        const used = check.inputs.filter(input => approved.outputs.some(output => verificationPathsOverlap(input, output)));
        if (!used.length) continue;
        const ref = check.generatedInputs?.find(input => input.proposalId === producer.metadata.deliveryOwnerProposal?.id
          && input.batchId === producer.metadata.deliveryBatch.id && input.checkId === approved.id);
        const spec = resolve(approved).outputGeneration;
        assert(dependencies.includes(producer) && ref && used.every(path => {
          const expected = spec.files.filter(leaf => pathWithin(leaf, path));
          return pathWithin(path, spec.root) && expected.length && expected.every(leaf => ref.paths.includes(leaf));
        }), invalid,
          `Check ${check.id} still reads fixed outputs of ${approved.id}. Register all generated inputs together.`);
      }
      if (check === original) continue;
      for (const ref of check.generatedInputs ?? []) {
        const candidates = dependencies.filter(feature => feature.metadata?.deliveryOwnerProposal?.id === ref.proposalId
          && feature.metadata?.deliveryBatch?.id === ref.batchId);
        const originalProducer = candidates[0]?.metadata.deliveryBatch.checks.find(item => item.id === ref.checkId);
        const producer = originalProducer && resolve(originalProducer).outputGeneration;
        assert(candidates.length === 1 && producer && ref.paths.every(path => producer.files.includes(path))
          && check.command.slice(1).map(verificationPathArgument).some(path => path === producer.root || ref.paths.includes(path)),
        invalid, `Check ${check.id} requires exact generated files from a dependency and a path argument.`);
      }
    }
  }
  return resolve;
};
