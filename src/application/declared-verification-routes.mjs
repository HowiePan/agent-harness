import { digestJson } from '../common/canonical.mjs';
import { assert } from '../common/errors.mjs';
import { safeProjectFile } from '../common/project-file-policy.mjs';
import { pathWithin, verificationPathArgument, verificationPathsOverlap } from '../common/verification-output-contract.mjs';
import { deliveryDependenciesOf } from './delivery-sealed-inputs.mjs';
import { verificationOutputDirectoryInScope } from './delivery-output-bindings.mjs';

const invalid = 'DELIVERY_OUTPUT_BINDING_INVALID';
const sameProducer = (left, right) => left.proposalId === right.proposalId
  && left.batchId === right.batchId && left.checkId === right.checkId;

// A registered adapter can admit an exact argv without knowing the check digest
// in advance. The projected bindings still identify the exact approved checks.
export function resolveDeclaredVerificationRoutes(state, project, rules) {
  const policy = project.policy?.verificationOutputRoutes;
  if (policy === undefined) return { rules, unresolved: new Map() };
  assert(policy?.version === 'verification-output-routes/1' && Array.isArray(policy.routes)
    && policy.routes.length <= 256, invalid, 'Invalid verification output route registration.');
  const byCommand = new Map();
  for (const route of policy.routes) {
    assert(route && Object.keys(route).sort().join(',') === 'command,outputGeneration'
      && Array.isArray(route.command) && route.command.length > 1 && route.command.every(arg => typeof arg === 'string'),
    invalid, 'An output route must identify one complete command and a generation contract.');
    const key = digestJson(route.command);
    const spec = route.outputGeneration;
    assert(spec && Object.keys(spec).sort().join(',') === 'directory,files,root'
      && [spec.root, spec.directory].every(safeProjectFile) && !verificationPathsOverlap(spec.root, spec.directory)
      && Array.isArray(spec.files) && spec.files.length > 0 && spec.files.length <= 64
      && spec.files.every(file => safeProjectFile(file) && file !== spec.root && pathWithin(file, spec.root))
      && !spec.files.some((file, index) => spec.files.slice(0, index).some(other => verificationPathsOverlap(file, other)))
      && !byCommand.has(key),
    invalid, 'Invalid or ambiguous verification output route.');
    byCommand.set(key, route.outputGeneration);
  }
  const resolved = new Map(rules);
  const unresolved = new Map();
  const checks = state.features.flatMap(feature => (feature.metadata?.deliveryBatch?.checks ?? [])
    .map(check => ({ feature, check, digest: digestJson(check) })));
  const dependencies = new Map();
  const carried = new Set(state.metadata?.completionCarryover?.completedFeatureIds ?? []);
  for (const { feature, check, digest } of checks) {
    const spec = byCommand.get(digestJson(check.command));
    if (!spec || check.outputGeneration || resolved.get(digest)?.outputGeneration) continue;
    const inScope = verificationOutputDirectoryInScope({ directory: spec.directory, feature, project, state })
      && state.metadata.projectFilePolicy.artifactRoots.some(root => pathWithin(spec.directory, root) && pathWithin(spec.root, root));
    if (!inScope) {
      unresolved.set(digest, { code: 'DELIVERY_OUTPUT_BINDING_SCOPE', checkId: check.id,
        message: 'The registered route is outside this feature’s authorized artifact paths.' });
      continue;
    }
    if (check.cacheable !== false || (check.cwd ?? '.') !== '.'
      || !check.outputs.length || check.outputs.some(path => path === spec.root || !pathWithin(path, spec.root))
      || check.outputs.some(path => !spec.files.some(file => pathWithin(file, path)))) {
      unresolved.set(digest, { code: 'DELIVERY_OUTPUT_ROUTE_CHECK_MISMATCH', checkId: check.id,
        message: 'The registered route cannot preserve this check’s output contract.' });
      continue;
    }
    const changes = new Map();
    const affected = [];
    for (const consumer of checks) {
      if (consumer.digest === digest) continue;
      const used = consumer.check.inputs.filter(path => check.outputs.some(output => verificationPathsOverlap(path, output)));
      if (!used.length) continue;
      const paths = spec.files.filter(path => used.some(root => pathWithin(path, root)));
      const ref = { proposalId: feature.metadata.deliveryOwnerProposal?.id, batchId: feature.metadata.deliveryBatch.id,
        checkId: check.id, paths };
      if (!dependencies.has(consumer.feature)) dependencies.set(consumer.feature, deliveryDependenciesOf(state, consumer.feature));
      const seals = [...(consumer.check.sealInputs ?? []), ...(consumer.check.sealedInputs ?? []).flatMap(seal => seal.paths)];
      const rule = changes.get(consumer.digest) ?? resolved.get(consumer.digest);
      const currentRef = [...(consumer.check.generatedInputs ?? []), ...(rule?.generatedInputs ?? [])].find(row => sameProducer(row, ref));
      const argv = [...consumer.check.command.slice(1).map(verificationPathArgument), ...(rule?.inputOptions ?? []).map(row => row.path)];
      if (carried.has(feature.id) || !ref.proposalId || !dependencies.get(consumer.feature).includes(feature) || consumer.check.cacheable !== false
        || (consumer.check.cwd ?? '.') !== '.' || !paths.length || used.some(path => !pathWithin(path, spec.root)
          || !paths.some(file => pathWithin(file, path)))
        || seals.some(path => paths.some(file => verificationPathsOverlap(file, path)))
        || !argv.some(path => path === spec.root || paths.includes(path))
        || (currentRef && paths.some(path => !currentRef.paths.includes(path)))) {
        affected.push({ featureId: consumer.feature.id, checkId: consumer.check.id, paths: used });
        continue;
      }
      if (!currentRef) changes.set(consumer.digest, { ...rule, approvedCheckDigest: consumer.digest,
        generatedInputs: [...(rule?.generatedInputs ?? []), ref] });
    }
    if (affected.length) {
      unresolved.set(digest, { code: 'DELIVERY_OUTPUT_ROUTE_CONSUMER_UNBOUND', checkId: check.id, consumers: affected,
        message: 'The route requires consumers to accept the finite generated inputs from their approved dependency.' });
      continue;
    }
    for (const [key, rule] of changes) resolved.set(key, rule);
    resolved.set(digest, { ...resolved.get(digest), approvedCheckDigest: digest, outputGeneration: spec });
  }
  return { rules: resolved, unresolved };
}
