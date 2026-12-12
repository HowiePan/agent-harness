import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';

const canonicalize = value => {
  if (value === null || ['string', 'boolean'].includes(typeof value)) return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(Object.is(value, -0) ? 0 : value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalize(value[key])}`).join(',')}}`;
  throw Object.assign(new Error(`Antigravity lifecycle intent does not support ${typeof value}.`), { code: 'ANTIGRAVITY_LIFECYCLE_INTENT_CANONICALIZATION_FAILED' });
};

const digestJson = value => createHash('sha256').update(canonicalize(value)).digest('hex');
const nonEmpty = (value, code, message) => {
  if (typeof value !== 'string' || !value.length) throw Object.assign(new Error(message), { code });
  return value;
};
const sha256Pattern = /^[a-f0-9]{64}$/;
const semverPattern = /^\d+\.\d+\.\d+$/;
const inside = (parent, child) => {
  const path = relative(resolve(parent), resolve(child));
  return path === '' || (!path.startsWith('..') && !isAbsolute(path));
};

export const antigravityLifecycleIntentDigest = intent => {
  const copy = structuredClone(intent);
  delete copy.intentDigest;
  return digestJson(copy);
};

export const createAntigravityLifecycleIntent = ({
  harness,
  project,
  command,
  executionWorkspaceRoot,
  coordinatorEntrypoint,
  conversationId = null,
  transcriptPath = null,
  releaseCandidate = null,
  admissionPolicy = null,
  now = () => new Date().toISOString(),
  ttlMs = 300000,
}) => {
  if (!Number.isInteger(ttlMs) || ttlMs < 1000 || ttlMs > 600000) {
    throw Object.assign(new Error('Antigravity lifecycle intent TTL must be between 1 second and 10 minutes.'), { code: 'ANTIGRAVITY_LIFECYCLE_INTENT_TTL_INVALID' });
  }
  if (admissionPolicy !== null && (admissionPolicy !== 'native-current-command/1' || !conversationId)) {
    throw Object.assign(new Error('Native command admission requires a bound Antigravity conversationId.'), { code: 'ANTIGRAVITY_LIFECYCLE_ADMISSION_POLICY_INVALID' });
  }
  if (command?.action === 'release' && (!releaseCandidate || !sha256Pattern.test(releaseCandidate.candidateDigest ?? '') || !Number.isInteger(releaseCandidate.revision) || releaseCandidate.revision < 1)) {
    throw Object.assign(new Error('Formal release intent must pin an exact candidate digest and revision.'), { code: 'VISIBLE_RELEASE_CANDIDATE_REQUIRED' });
  }
  if (command?.action !== 'release' && releaseCandidate) {
    throw Object.assign(new Error('Only formal release may pin a release candidate.'), { code: 'VISIBLE_RELEASE_CANDIDATE_UNEXPECTED' });
  }
  const createdAt = now();
  const body = {
    protocolVersion: '1.0',
    kind: 'antigravity-visible-lifecycle-intent',
    commandId: `lifecycle_${randomUUID()}`,
    ...(conversationId ? { conversationId: nonEmpty(conversationId, 'ANTIGRAVITY_LIFECYCLE_SESSION_INVALID', 'Intent requires a conversationId.') } : {}),
    ...(transcriptPath ? { transcriptPath: resolve(nonEmpty(transcriptPath, 'ANTIGRAVITY_LIFECYCLE_TRANSCRIPT_INVALID', 'Intent transcriptPath is invalid.')) } : {}),
    harness: {
      controlRoot: nonEmpty(harness?.controlRoot, 'ANTIGRAVITY_LIFECYCLE_CONTROL_ROOT_REQUIRED', 'Intent requires the bound control root.'),
      dataRoot: nonEmpty(harness?.dataRoot, 'ANTIGRAVITY_LIFECYCLE_DATA_ROOT_REQUIRED', 'Intent requires the bound data root.'),
      ...(harness?.memoryRoot ? { memoryRoot: nonEmpty(harness.memoryRoot, 'ANTIGRAVITY_LIFECYCLE_MEMORY_ROOT_INVALID', 'Intent memory root is invalid.') } : {}),
      entrypoint: nonEmpty(harness?.entrypoint, 'ANTIGRAVITY_LIFECYCLE_ENTRYPOINT_REQUIRED', 'Intent requires the bound Harness entrypoint.'),
      coordinatorEntrypoint: nonEmpty(coordinatorEntrypoint, 'ANTIGRAVITY_LIFECYCLE_COORDINATOR_REQUIRED', 'Intent requires the verified Coordinator entrypoint.'),
      release: structuredClone(harness?.release),
    },
    project: {
      projectId: nonEmpty(project?.projectId, 'ANTIGRAVITY_LIFECYCLE_PROJECT_REQUIRED', 'Intent requires a bound Project.'),
      profileId: nonEmpty(project?.profileId, 'ANTIGRAVITY_LIFECYCLE_PROFILE_REQUIRED', 'Intent requires a bound Profile.'),
      extensionId: nonEmpty(project?.extensionId, 'ANTIGRAVITY_LIFECYCLE_EXTENSION_REQUIRED', 'Intent requires a bound Extension.'),
      ...(project?.workspaceId ? {
        workspaceId: nonEmpty(project.workspaceId, 'ANTIGRAVITY_LIFECYCLE_WORKSPACE_ID_REQUIRED', 'Intent requires Workspace ID.'),
        workspaceAlias: nonEmpty(project.workspaceAlias, 'ANTIGRAVITY_LIFECYCLE_WORKSPACE_ALIAS_REQUIRED', 'Intent requires Workspace alias.'),
        executionTargetId: nonEmpty(project.executionTargetId, 'ANTIGRAVITY_LIFECYCLE_TARGET_ID_REQUIRED', 'Intent requires execution target ID.'),
        ...(project.projectIds ? { projectIds: [...project.projectIds] } : {}),
      } : {}),
      ...(project?.workflowId ? {
        workflowId: nonEmpty(project.workflowId, 'ANTIGRAVITY_LIFECYCLE_WORKFLOW_INVALID', 'Intent requires a Workflow ID.'),
        workflowVersion: nonEmpty(project.workflowVersion, 'ANTIGRAVITY_LIFECYCLE_WORKFLOW_INVALID', 'Intent requires a Workflow version.'),
        workflowDigest: nonEmpty(project.workflowDigest, 'ANTIGRAVITY_LIFECYCLE_WORKFLOW_INVALID', 'Intent requires a Workflow digest.'),
      } : {}),
    },
    command: {
      action: nonEmpty(command?.action, 'ANTIGRAVITY_LIFECYCLE_ACTION_REQUIRED', 'Intent requires an action.'),
      target: nonEmpty(command?.target, 'ANTIGRAVITY_LIFECYCLE_TARGET_REQUIRED', 'Intent requires a target.'),
      arguments: [...(command?.arguments ?? [])].map(String),
    },
    ...(releaseCandidate ? {
      releaseCandidate: {
        candidateDigest: releaseCandidate.candidateDigest,
        revision: releaseCandidate.revision,
        ...(releaseCandidate.namespace ? { namespace: releaseCandidate.namespace } : {}),
      },
    } : {}),
    executionWorkspaceRoot: nonEmpty(executionWorkspaceRoot, 'ANTIGRAVITY_LIFECYCLE_WORKSPACE_REQUIRED', 'Intent requires a verified execution workspace.'),
    createdAt,
    ...(admissionPolicy ? { admissionPolicy } : { expiresAt: new Date(Date.parse(createdAt) + ttlMs).toISOString() }),
  };
  return { ...body, intentDigest: antigravityLifecycleIntentDigest(body) };
};

export const encodeAntigravityLifecycleIntent = intent => Buffer.from(JSON.stringify(intent), 'utf8').toString('base64url');

export const decodeAntigravityLifecycleIntent = (encoded, { now = () => Date.now() } = {}) => {
  nonEmpty(encoded, 'ANTIGRAVITY_LIFECYCLE_INTENT_REQUIRED', 'Antigravity lifecycle intent is required.');
  let intent;
  try { intent = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')); }
  catch (error) { throw Object.assign(new Error('Antigravity lifecycle intent is not valid encoded JSON.', { cause: error }), { code: 'ANTIGRAVITY_LIFECYCLE_INTENT_INVALID' }); }
  if (!intent || typeof intent !== 'object' || Array.isArray(intent)) throw Object.assign(new Error('Antigravity lifecycle intent must be an object.'), { code: 'ANTIGRAVITY_LIFECYCLE_INTENT_INVALID' });
  if (intent.protocolVersion !== '1.0' || intent.kind !== 'antigravity-visible-lifecycle-intent') throw Object.assign(new Error('Antigravity lifecycle intent protocol is invalid.'), { code: 'ANTIGRAVITY_LIFECYCLE_INTENT_PROTOCOL_INVALID' });
  if (!sha256Pattern.test(intent.intentDigest ?? '') || intent.intentDigest !== antigravityLifecycleIntentDigest(intent)) throw Object.assign(new Error('Antigravity lifecycle intent digest is invalid.'), { code: 'ANTIGRAVITY_LIFECYCLE_INTENT_DIGEST_MISMATCH' });
  if (intent.admissionPolicy === 'native-current-command/1') {
    if (!intent.conversationId || intent.expiresAt !== undefined) throw Object.assign(new Error('Native admission intent requires conversationId and no TTL.'), { code: 'ANTIGRAVITY_LIFECYCLE_ADMISSION_POLICY_INVALID' });
  } else {
    const expiresAt = Date.parse(intent.expiresAt ?? '');
    if (!Number.isFinite(expiresAt) || expiresAt <= now()) throw Object.assign(new Error('Antigravity lifecycle intent has expired.'), { code: 'ANTIGRAVITY_LIFECYCLE_INTENT_EXPIRED' });
  }
  const controlRoot = intent.harness?.controlRoot;
  const dataRoot = intent.harness?.dataRoot;
  if (!isAbsolute(controlRoot ?? '') || !isAbsolute(dataRoot ?? '') || !isAbsolute(intent.harness?.entrypoint ?? '') || !isAbsolute(intent.harness?.coordinatorEntrypoint ?? '') || !isAbsolute(intent.executionWorkspaceRoot ?? '')) {
    throw Object.assign(new Error('Antigravity lifecycle intent requires absolute roots and entrypoints.'), { code: 'ANTIGRAVITY_LIFECYCLE_PATH_INVALID' });
  }
  if (!inside(controlRoot, dataRoot) || !inside(controlRoot, intent.harness.entrypoint) || !inside(controlRoot, intent.harness.coordinatorEntrypoint)) {
    throw Object.assign(new Error('Antigravity lifecycle intent paths must stay inside controlRoot.'), { code: 'ANTIGRAVITY_LIFECYCLE_BOUNDARY_INVALID' });
  }
  const release = intent.harness.release;
  if (!release || !semverPattern.test(release.version ?? '') || !sha256Pattern.test(release.artifactDigest ?? '')) {
    throw Object.assign(new Error('Antigravity lifecycle intent release identity is invalid.'), { code: 'ANTIGRAVITY_LIFECYCLE_RELEASE_INVALID' });
  }
  return intent;
};

const referencePattern = /^ref\.([A-Za-z0-9_-]+)\.(lifecycle_[a-f0-9-]{36})\.([a-f0-9]{64})$/;
const samePath = (left, right) => process.platform === 'win32'
  ? resolve(left).toLowerCase() === resolve(right).toLowerCase()
  : resolve(left) === resolve(right);

export const storeAntigravityLifecycleIntentReference = async ({ encodedIntent, dataRoot }) => {
  const intent = decodeAntigravityLifecycleIntent(encodedIntent);
  if (!isAbsolute(dataRoot ?? '') || !samePath(intent.harness.dataRoot, dataRoot)) {
    throw Object.assign(new Error('Intent reference requires the verified data root.'), { code: 'ANTIGRAVITY_LIFECYCLE_INTENT_REFERENCE_ROOT_INVALID' });
  }
  const directory = resolve(dataRoot, 'visible-intents');
  await mkdir(directory, { recursive: true });
  await writeFile(resolve(directory, `${intent.commandId}.json`), JSON.stringify({ encodedIntent }), { flag: 'wx', mode: 0o600 });
  return `ref.${Buffer.from(dataRoot, 'utf8').toString('base64url')}.${intent.commandId}.${intent.intentDigest}`;
};

export const resolveAntigravityLifecycleIntentArgument = async argument => {
  if (!argument?.startsWith('ref.')) return decodeAntigravityLifecycleIntent(argument);
  const match = argument.match(referencePattern);
  if (!match) throw Object.assign(new Error('Intent reference syntax is invalid.'), { code: 'ANTIGRAVITY_LIFECYCLE_INTENT_REFERENCE_INVALID' });
  const [, rootEncoding, commandId, intentDigest] = match;
  const dataRoot = Buffer.from(rootEncoding, 'base64url').toString('utf8');
  if (!isAbsolute(dataRoot) || Buffer.from(dataRoot, 'utf8').toString('base64url') !== rootEncoding) {
    throw Object.assign(new Error('Intent reference data root is invalid.'), { code: 'ANTIGRAVITY_LIFECYCLE_INTENT_REFERENCE_ROOT_INVALID' });
  }
  const file = resolve(dataRoot, 'visible-intents', `${commandId}.json`);
  const child = relative(resolve(dataRoot), file);
  if (child.startsWith('..') || isAbsolute(child)) {
    throw Object.assign(new Error('Intent reference escaped its data root.'), { code: 'ANTIGRAVITY_LIFECYCLE_INTENT_REFERENCE_ROOT_INVALID' });
  }
  const fileStat = await lstat(file).catch(() => {
    throw Object.assign(new Error('Intent reference file is unavailable.'), { code: 'ANTIGRAVITY_LIFECYCLE_INTENT_REFERENCE_UNAVAILABLE' });
  });
  if (!fileStat.isFile() || fileStat.size > 65536) {
    throw Object.assign(new Error('Intent reference file is invalid.'), { code: 'ANTIGRAVITY_LIFECYCLE_INTENT_REFERENCE_INVALID' });
  }
  const record = JSON.parse(await readFile(file, 'utf8'));
  if (!record || Object.keys(record).length !== 1 || typeof record.encodedIntent !== 'string') {
    throw Object.assign(new Error('Intent reference record is invalid.'), { code: 'ANTIGRAVITY_LIFECYCLE_INTENT_REFERENCE_INVALID' });
  }
  const intent = decodeAntigravityLifecycleIntent(record.encodedIntent);
  if (intent.commandId !== commandId || intent.intentDigest !== intentDigest || !samePath(intent.harness.dataRoot, dataRoot)) {
    throw Object.assign(new Error('Intent reference does not match its verified contents.'), { code: 'ANTIGRAVITY_LIFECYCLE_INTENT_REFERENCE_MISMATCH' });
  }
  return intent;
};
