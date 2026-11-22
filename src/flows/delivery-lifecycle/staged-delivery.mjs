import { assert } from '../../common/errors.mjs';
import { validateVerificationOutputContract, verificationPathArgument, verificationPathsOverlap } from '../../common/verification-output-contract.mjs';

export const STAGED_DELIVERY = 'staged-delivery/1';
export const isStagedDelivery = proposal => proposal.executionStrategy?.version === STAGED_DELIVERY;
const key = (proposalId, batchId) => JSON.stringify([proposalId, batchId]);
const purposes = ['compile', 'smoke', 'behavior', 'compatibility', 'performance', 'final'];
const overlaps = (a, b) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
const identifier = value => typeof value === 'string' && value.trim().length > 0;
export const isDevelopmentCheck = (proposal, check) => isStagedDelivery(proposal)
  && ['compile', 'smoke'].includes(check.purpose);

/** Opt-in only. Archived plans retain their original prerequisites and proof order. */
export const validateStagedBatch = (proposal, batch) => {
  if (proposal.executionStrategy === undefined) {
    assert(batch.dependencyMilestones === undefined, 'DELIVERY_MILESTONE_OPT_IN_REQUIRED', 'Milestone dependencies require an approved staged strategy.');
    assert(!(batch.checks ?? []).some(check => check.sealInputs !== undefined || check.sealedInputs !== undefined),
      'DELIVERY_SEALED_INPUTS_INVALID', 'Sealed check inputs require an approved staged strategy.');
    assert(!(batch.checks ?? []).some(check => check.outputGeneration !== undefined || check.generatedInputs !== undefined),
      'DELIVERY_OUTPUT_BINDING_INVALID', 'Output generations require an approved staged strategy.');
    return;
  }
  assert(isStagedDelivery(proposal) && Object.keys(proposal.executionStrategy).length === 1,
    'DELIVERY_STRATEGY_INVALID', 'Unknown execution strategy.');
  assert(proposal.deliveryPolicy === 'bounded-delivery/2' && proposal.deliveryBatches?.length,
    'DELIVERY_STRATEGY_INVALID', 'Staged execution requires explicit approved bounded deliveries.');
  const refs = batch.dependencyMilestones ?? [];
  assert(Array.isArray(refs) && refs.every(ref => ref && Object.keys(ref).sort().join(',') === 'batchId,proposalId'
    && typeof ref.proposalId === 'string' && ref.proposalId !== proposal.id && typeof ref.batchId === 'string')
    && new Set(refs.map(ref => key(ref.proposalId, ref.batchId))).size === refs.length,
  'DELIVERY_MILESTONE_INVALID', 'Use distinct exact milestones of other project-owned proposals.');
  for (const check of batch.checks ?? []) {
    validateVerificationOutputContract(check);
    assert(purposes.includes(check?.purpose), 'DELIVERY_CHECK_PURPOSE_REQUIRED', 'Staged checks need an explicit purpose.');
    assert(batch.phase !== 'development' || isDevelopmentCheck(proposal, check),
      'DELIVERY_DEVELOPMENT_CHECK_TOO_BROAD', 'Development uses compile/smoke; assign full behavior, compatibility and performance to later deliveries.');
    assert(!['performance', 'final'].includes(check.purpose) || ['verification', 'convergence'].includes(batch.phase),
      'DELIVERY_CHECK_STAGE_INVALID', 'Performance and final checks belong to verification/convergence.');
    assert(batch.phase !== 'convergence' || check.cacheable === false,
      'DELIVERY_FINAL_CHECK_FRESH_REQUIRED', 'Final convergence always requires fresh checks.');
    if (check.sealInputs === undefined && check.sealedInputs === undefined) continue;
    const refs = check.sealedInputs ?? [];
    const files = paths => Array.isArray(paths) && paths.length > 0
      && paths.every(path => check.inputs.includes(path) && !check.outputs.some(output => overlaps(path, output)));
    assert(check.cacheable === false
      && (check.sealInputs === undefined || files(check.sealInputs))
      && (check.sealedInputs === undefined || Array.isArray(refs) && refs.length > 0 && refs.every(ref => ref
        && Object.keys(ref).sort().join(',') === 'batchId,checkId,paths,proposalId'
        && [ref.proposalId, ref.batchId, ref.checkId].every(identifier) && files(ref.paths))),
    'DELIVERY_SEALED_INPUTS_INVALID', 'Use fresh checks with exact declared input files and no overlapping outputs.');
    const paths = [...(check.sealInputs ?? []), ...refs.flatMap(ref => ref.paths)];
    const sources = refs.map(ref => JSON.stringify([ref.proposalId, ref.batchId, ref.checkId]));
    assert(new Set(paths).size === paths.length && new Set(sources).size === sources.length,
      'DELIVERY_SEALED_INPUTS_INVALID', 'Each sealed input file and each producer check must have one binding per check.');
  }
};

/** Exact executable graph shared by planning, source-exit validation and lowering. */
export const createDeliveryMilestoneGraph = proposals => {
  const owned = new Map(proposals.filter(p => p.disposition === 'project-owned').map(p => [p.id, p]));
  const final = proposal => proposal.deliveryBatches?.find(b => b.phase === 'convergence')?.id ?? '$proposal';
  const nodes = new Map();
  for (const p of owned.values()) for (const b of p.deliveryBatches ?? [{ id: '$proposal', dependsOn: [] }]) {
    validateStagedBatch(p, b);
    const refs = b.dependencyMilestones ?? [];
    for (const ref of refs) {
      const producer = owned.get(ref.proposalId);
      assert(producer && producer.projectId === p.projectId && isStagedDelivery(producer)
        && producer.deliveryBatches?.some(item => item.id === ref.batchId),
      'DELIVERY_MILESTONE_NOT_FOUND', 'Milestones must identify an approved batch in the same project.');
    }
    const overridden = new Set(refs.map(ref => ref.proposalId));
    const dependencies = [
      ...(b.dependsOn ?? []).map(batchId => ({ proposalId: p.id, batchId })),
      ...(p.dependsOn ?? []).filter(id => !overridden.has(id)).map(id => ({ proposalId: id, batchId: final(owned.get(id) ?? {}) })),
      ...refs,
    ];
    nodes.set(key(p.id, b.id), { proposal: p, batch: b, dependencies });
  }
  const ancestors = new Map(), visiting = new Set();
  const visit = id => {
    assert(nodes.has(id) && !visiting.has(id), 'DELIVERY_MILESTONE_GRAPH_INVALID', 'Unknown milestone or cyclic executable delivery graph.');
    if (ancestors.has(id)) return ancestors.get(id);
    visiting.add(id);
    const result = new Set();
    for (const ref of nodes.get(id).dependencies) {
      const dep = key(ref.proposalId, ref.batchId);
      result.add(dep); for (const ancestor of visit(dep)) result.add(ancestor);
    }
    visiting.delete(id); ancestors.set(id, result); return result;
  };
  for (const id of nodes.keys()) visit(id);
  const before = (first, second) => ancestors.get(key(second.proposal.id, second.batch.id))?.has(key(first.proposal.id, first.batch.id)) ?? false;
  // Stable acceptance evidence must follow every declared writer of its inputs.
  for (const reader of nodes.values()) if (isStagedDelivery(reader.proposal)) for (const check of reader.batch.checks ?? []) {
    for (const ref of check.generatedInputs ?? []) {
      const producer = nodes.get(key(ref.proposalId, ref.batchId));
      const sourceCheck = producer?.batch.checks?.find(item => item.id === ref.checkId);
      assert(producer?.proposal.projectId === reader.proposal.projectId && sourceCheck?.outputGeneration
        && ref.paths.every(path => sourceCheck.outputGeneration.files.includes(path)) && before(producer, reader)
        && check.command.slice(1).map(verificationPathArgument).some(path =>
          path === sourceCheck.outputGeneration.root || ref.paths.includes(path)),
      'DELIVERY_OUTPUT_BINDING_ORDER', 'Generated inputs must follow their exact approved producer and use its declared proof files.');
    }
    if (check.outputGeneration) {
      const { directory } = check.outputGeneration;
      for (const other of nodes.values()) for (const candidate of other.batch.checks ?? []) {
        if (other === reader && candidate === check) continue;
        assert(![...candidate.outputs, ...(candidate.outputGeneration ? [candidate.outputGeneration.directory] : [])]
          .some(path => verificationPathsOverlap(path, directory)), 'DELIVERY_OUTPUT_BINDING_SCOPE',
        'A generation directory must be dedicated to a single producer check.');
        const inputs = candidate.inputs.filter(path => check.outputs.some(output => verificationPathsOverlap(path, output)));
        if (inputs.length) assert(candidate.generatedInputs?.some(ref => ref.proposalId === reader.proposal.id
          && ref.batchId === reader.batch.id && ref.checkId === check.id && inputs.every(path => ref.paths.includes(path))),
        'DELIVERY_OUTPUT_BINDING_ORDER', 'Every consumer of generated proof must bind its exact files from the producer.');
      }
    }
    for (const ref of check.sealedInputs ?? []) {
      const producer = nodes.get(key(ref.proposalId, ref.batchId));
      const sourceCheck = producer?.batch.checks?.find(item => item.id === ref.checkId);
      assert(producer?.proposal.projectId === reader.proposal.projectId
        && ref.paths.every(path => sourceCheck?.sealInputs?.includes(path)) && before(producer, reader),
      'DELIVERY_SEALED_INPUT_ORDER', `Check ${reader.proposal.id}/${reader.batch.id}/${check.id} must follow its exact original sealing check.`);
    }
    if (isDevelopmentCheck(reader.proposal, check)) continue;
    for (const writer of nodes.values()) {
      if (reader === writer) continue;
      if (check.inputs.some(input => (writer.batch.writePaths ?? []).some(path => overlaps(input, path))))
        assert(before(writer, reader), 'DELIVERY_STABLE_PROOF_ORDER', 'Acceptance evidence must follow all planned writers of its inputs.');
    }
  }
  return { before, dependencies: (p, b) => nodes.get(key(p.id, b.id)).dependencies,
    convergence: p => ({ proposal: p, batch: { id: final(p) } }) };
};

export const stagedDeliveryInstructions = [
  'When architecture-first delivery is requested, explicitly approve executionStrategy {version:"staged-delivery/1"} on affected proposals. Preserve every original obligation; allocate development contracts to cohesive implementation batches and complete behavior/certification to later acceptance/verification/convergence batches.',
  'Staged checks declare purpose compile/smoke/behavior/compatibility/performance/final. Development has only compile/smoke checks; move broad matrices to later phases. Purpose labels must match actual command selection and transitive compilation, not disguise a full suite as smoke.',
  'A staged batch may declare dependencyMilestones [{proposalId,batchId}]. These approved exact milestones replace the named proposal convergence dependency for this batch only; all other dependencies remain. Milestones may add cross-proposal edges, must remain in one owned project, and the complete executable graph must be acyclic. Final version Gates still await every original convergence.',
  'When a later check must authenticate original prepared evidence, declare sealInputs [exact input files] on the producer check and sealedInputs [{proposalId,batchId,checkId,paths}] on each explicit consumer. These fresh checks must list the files as inputs, with no overlapping outputs. The graph must already order the producer before the consumer. Harness records the file digests in the original accepted Host receipt, verifies them before and after each consumer, and enforces them automatically on inherited reruns.',
  'For checks that accept a versioned proof directory, approve outputGeneration {root,directory,files} on the producer and generatedInputs [{proposalId,batchId,checkId,paths}] on each consumer. Declare exact proof file paths and use workspace-relative argv values for path arguments. The dedicated generation directory must be in the project artifact boundary. Harness allocates a fresh directory and binds consumers to the exact Host-verified generation.',
  'A development milestone proves only its approved implementation contract and focused checks. It never grants historical compatibility, source retirement or release acceptance. Source exits require inventoried consumers and explicit pre/post checks. Full proofs follow all writers; development checks are revalidated at convergence. Do not create parallel legacy execution trees or remove assertions to make compilation pass.',
];

/** Read-only progress: development success is distinct from proposal acceptance. */
export const deliveryPhaseProgress = features => {
  const groups = new Map();
  for (const feature of features) {
    const batch = feature.metadata?.deliveryBatch;
    const proposal = feature.metadata?.deliveryOwnerProposal;
    if (!batch || !isStagedDelivery(proposal)) continue;
    const id = proposal.id;
    if (!groups.has(id)) groups.set(id, { proposalId: id, development: [], verification: [], convergence: null });
    const group = groups.get(id), entry = { featureId: feature.id, phase: batch.phase, state: feature.state };
    if (batch.phase === 'convergence') group.convergence = entry;
    else if (['development', 'source-exit'].includes(batch.phase)) group.development.push(entry);
    else group.verification.push(entry);
  }
  return [...groups.values()].map(group => ({ ...group,
    status: group.convergence?.state === 'completed' ? 'accepted'
      : group.development.length && group.development.every(item => item.state === 'completed') ? 'development-complete-awaiting-verification'
        : 'development-in-progress' }));
};
