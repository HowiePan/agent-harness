import { mkdir, mkdtemp } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import { assert } from '../common/errors.mjs';
import { digestJson } from '../common/canonical.mjs';
import { assertNoLinkPath, slash } from '../common/paths.mjs';
import { safeProjectFile } from '../common/project-file-policy.mjs';
import {
  generatedCheckKey, pathWithin, validateVerificationOutputContract, verificationPathArgument, verificationPathsOverlap,
} from '../common/verification-output-contract.mjs';
import { deliveryDependenciesOf, readAcceptedDeliveryCheck } from './delivery-sealed-inputs.mjs';

const bindingInvalid = 'DELIVERY_OUTPUT_BINDING_INVALID';
const unavailable = 'DELIVERY_GENERATED_INPUT_UNAVAILABLE';
export const outputCheckKey = (feature, check) => generatedCheckKey(
  feature.metadata.deliveryOwnerProposal?.id, feature.metadata.deliveryBatch.id, check.id);
const referenceKey = ref => generatedCheckKey(ref.proposalId, ref.batchId, ref.checkId);
const generatedPath = (root, generation, path) => generation + path.slice(root.length);
const mapArgv = (command, replace) => command.map((arg, index) => {
  if (!index) return arg;
  const option = /^(-{1,2}[\w-]+=)(.*)$/u.exec(arg);
  const path = option?.[2] ?? arg;
  const effective = replace(path);
  return effective === path ? arg : (option?.[1] ?? '') + effective;
});

export const verificationOutputDirectoryInScope = ({ directory, feature, project, state }) => {
  const policy = state.metadata?.projectFilePolicy;
  const configured = [...(feature.allowedPaths ?? []), ...(feature.metadata.verificationOutputPaths ?? []),
    ...(project.policy?.qualityVerificationOutputs ?? [])];
  return policy?.mode === 'project-owned' && policy.artifactRoots?.some(root => pathWithin(directory, root))
    && configured.some(root => pathWithin(directory, root))
    && !['.git', '.agent-harness-data', ...(policy.protectedPaths ?? []), ...(feature.forbiddenPaths ?? [])]
      .some(path => verificationPathsOverlap(path, directory));
};

export const authorizedOutputDirectory = ({ directory, feature, project, state, workspaceRoot }) => {
  assert(verificationOutputDirectoryInScope({ directory, feature, project, state }),
  'DELIVERY_OUTPUT_BINDING_SCOPE', 'The approved generation directory must stay inside this project’s authorized artifact paths.');
  return assertNoLinkPath(workspaceRoot, resolve(workspaceRoot, directory), 'verification generation directory');
};

export const orderGeneratedChecks = (checks, byKey) => {
  const selected = new Set(checks);
  const ordered = new Set();
  const visiting = new Set();
  const add = check => {
    if (ordered.has(check)) return;
    assert(!visiting.has(check), bindingInvalid, 'Verification output bindings contain a cycle.');
    visiting.add(check);
    for (const ref of check.generatedInputs ?? []) {
      const producer = byKey.get(referenceKey(ref));
      if (selected.has(producer)) add(producer);
    }
    visiting.delete(check);
    ordered.add(check);
  };
  checks.forEach(add);
  return [...ordered];
};

export const generatedFilesFor = ({ check, approvedCheck = check, proof }) => {
  const spec = check.outputGeneration;
  const generated = proof.generatedOutput;
  assert(spec && generated && generated.approvedCheckDigest === digestJson(approvedCheck)
    && (approvedCheck === check || generated.bindingDigest === digestJson(check))
    && safeProjectFile(generated.generation) && pathWithin(generated.generation, spec.directory)
    && /^attempt-[a-zA-Z0-9]+$/u.test(generated.generation.slice(spec.directory.length + 1))
    && Array.isArray(generated.files) && generated.files.length === spec.files.length
    && generated.files.every((file, index) => file.declaredPath === spec.files[index]
      && file.path === generatedPath(spec.root, generated.generation, file.declaredPath)
      && /^[a-f0-9]{64}$/u.test(file.sha256)),
  unavailable, 'The accepted Host receipt does not bind the declared output generation.');
  return generated.files;
};

// Keep physical paths in the Host receipt, and use the stable logical paths
// when the scheduler compares repeated outcomes.
export const logicalVerificationFailure = (message, binding, check) => {
  const paths = (binding?.verifiedInputs ?? []).map(file => [file.path, file.declaredPath]);
  if (binding?.generatedOutput) paths.push([binding.generatedOutput.generation, (binding.check ?? check).outputGeneration.root]);
  for (const [actual, declared] of paths) {
    message = message.replaceAll(actual, declared).replaceAll(actual.replaceAll('/', '\\'), declared);
  }
  return message;
};

export const bindDeliveryOutputPaths = async ({ state, feature, check, approvedCheck = check,
  effectiveCheck = value => value, project, workspaceRoot, evidenceStore, verified }) => {
  if (!check.outputGeneration && !check.generatedInputs) return null;
  validateVerificationOutputContract(check, { maximumInputs: approvedCheck === check ? 64 : 256 });
  const aliases = new Map();
  const argumentRoots = new Map();
  const verifiedInputs = [];
  if (check.generatedInputs?.length) {
    const dependencies = deliveryDependenciesOf(state, feature);
    for (const ref of check.generatedInputs) {
      const candidates = dependencies.filter(producer => producer.metadata?.deliveryBatch?.id === ref.batchId
        && producer.metadata.deliveryOwnerProposal?.id === ref.proposalId);
      const producer = candidates[0];
      const approvedSource = producer?.metadata.deliveryBatch.checks.find(candidate => candidate.id === ref.checkId);
      const source = approvedSource && effectiveCheck(approvedSource);
      assert(candidates.length === 1 && source?.outputGeneration && ref.paths.every(path => source.outputGeneration.files.includes(path)),
        unavailable, 'Verification requires an exact approved output generation from a dependency.');
      const { root } = source.outputGeneration;
      assert(check.command.slice(1).map(verificationPathArgument).some(path => path === root || ref.paths.includes(path)),
        bindingInvalid, 'The approved command must accept the generated input path as an argument.');
      authorizedOutputDirectory({ directory: source.outputGeneration.directory, feature: producer, project, state, workspaceRoot });
      const current = verified.get(referenceKey(ref));
      const { proof, evidenceRef } = current ? { proof: current, evidenceRef: current.evidenceRef }
        : await readAcceptedDeliveryCheck({ state, producer, check: approvedSource, evidenceStore });
      const files = generatedFilesFor({ check: source, approvedCheck: approvedSource, proof });
      assert(!argumentRoots.has(root) || argumentRoots.get(root) === proof.generatedOutput.generation,
        bindingInvalid, 'Verification cannot bind one logical root to two different generations.');
      argumentRoots.set(root, proof.generatedOutput.generation);
      for (const file of files.filter(item => ref.paths.includes(item.declaredPath))) {
        aliases.set(file.declaredPath, file.path);
        verifiedInputs.push({ ...file, evidenceRef });
      }
    }
  }

  let generatedOutput;
  if (check.outputGeneration) {
    const spec = check.outputGeneration;
    const directory = authorizedOutputDirectory({ directory: spec.directory, feature, project, state, workspaceRoot });
    await mkdir(directory, { recursive: true });
    assertNoLinkPath(workspaceRoot, directory, 'verification generation directory');
    const allocated = await mkdtemp(resolve(directory, 'attempt-'));
    const generation = slash(relative(workspaceRoot, allocated));
    generatedOutput = { generation, approvedCheckDigest: digestJson(approvedCheck),
      ...(approvedCheck !== check ? { bindingDigest: digestJson(check) } : {}),
      files: spec.files.map(declaredPath => ({ declaredPath, path: generatedPath(spec.root, generation, declaredPath) })) };
  }
  const replace = path => {
    if (aliases.has(path)) return aliases.get(path);
    if (generatedOutput && safeProjectFile(path) && pathWithin(path, check.outputGeneration.root))
      return generatedPath(check.outputGeneration.root, generatedOutput.generation, path);
    return path;
  };
  const mapInput = path => {
    if (approvedCheck !== check && !aliases.has(path)) for (const [root, generation] of argumentRoots) {
      if (pathWithin(path, root) && verifiedInputs.some(file => pathWithin(file.declaredPath, path)))
        return generatedPath(root, generation, path);
    }
    return replace(path);
  };
  return {
    check: { ...check, command: mapArgv(check.command, path => argumentRoots.get(path) ?? replace(path)),
      inputs: check.inputs.map(mapInput), outputs: check.outputs.map(replace) },
    generatedOutput, verifiedInputs,
  };
};
