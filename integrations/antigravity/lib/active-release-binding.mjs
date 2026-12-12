import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import process from 'node:process';

const inside = (parent, child) => {
  const path = relative(resolve(parent), resolve(child));
  return path === '' || (!path.startsWith('..') && !isAbsolute(path));
};

const samePath = (left, right) => process.platform === 'win32'
  ? resolve(left).toLowerCase() === resolve(right).toLowerCase()
  : resolve(left) === resolve(right);

const normalize = value => {
  if (value === null || ['string', 'boolean'].includes(typeof value)) return value;
  if (typeof value === 'number' && Number.isFinite(value)) return Object.is(value, -0) ? 0 : value;
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, normalize(value[key])]));
  throw new Error(`canonical JSON 不支持 ${typeof value}`);
};

const digestJson = value => createHash('sha256').update(JSON.stringify(normalize(value))).digest('hex');
const sha256 = value => createHash('sha256').update(value).digest('hex');
const readJson = async file => JSON.parse(await readFile(file, 'utf8'));

export const validateAntigravityReleaseBinding = async ({
  controlRoot: controlRootInput,
  dataRoot: dataRootInput,
  entrypoint: entrypointInput,
  declaredRelease = null,
  verifyAllFiles = false,
} = {}) => {
  const controlRoot = resolve(controlRootInput);
  const dataRoot = resolve(dataRootInput);
  const entrypoint = resolve(entrypointInput);
  if (!inside(controlRoot, dataRoot) || !inside(controlRoot, entrypoint)) {
    throw new Error('dataRoot 和 entrypoint 必须位于 controlRoot 内。');
  }
  const manifestFile = resolve(declaredRelease?.developmentManifest ?? '');
  if (declaredRelease?.mode !== 'source-link' || !isAbsolute(declaredRelease.developmentManifest ?? '') || !inside(dataRoot, manifestFile)) {
    throw new Error('Antigravity source-link 绑定必须声明 dataRoot 内的 developmentManifest。');
  }
  const manifest = await readJson(manifestFile);
  const unsigned = structuredClone(manifest);
  delete unsigned.manifestDigest;
  if (manifest?.protocolVersion !== '1.0' || manifest.kind !== 'development-source-manifest'
    || manifest.manifestDigest !== digestJson(unsigned) || !Array.isArray(manifest.files) || !manifest.files.length
    || !Array.isArray(manifest.sourceIdentity?.runtimeFiles) || !manifest.sourceIdentity.runtimeFiles.length) {
    throw new Error(`development source manifest 无效：${manifestFile}`);
  }
  if (!samePath(manifest.sourceRoot, controlRoot) || !samePath(manifest.controlRoot, controlRoot)
    || !samePath(manifest.dataRoot, dataRoot) || !samePath(manifest.entrypoint, entrypoint)) {
    throw new Error('source-link 绑定根目录或 entrypoint 与 development manifest 不一致。');
  }
  if (declaredRelease.version !== manifest.release?.version || declaredRelease.artifactDigest !== manifest.release?.artifactDigest) {
    throw Object.assign(new Error('source-link release identity 已过期；请从项目 checkout 执行 dev sync。'), { code: 'SOURCE_LINK_RELEASE_STALE' });
  }
  if (manifest.release?.mode !== 'source-link'
    || manifest.release.artifactDigest !== digestJson(manifest.sourceIdentity.runtimeFiles)
    || manifest.release.artifactDigest !== manifest.sourceIdentity.runtimeDigest) {
    throw new Error('development source 运行时文件清单摘要无效。');
  }
  const seen = new Set();
  for (const item of manifest.files) {
    const file = resolve(controlRoot, item?.path ?? '');
    if (typeof item?.path !== 'string' || !item.path || isAbsolute(item.path) || !inside(controlRoot, file)
      || seen.has(item.path) || !/^[a-f0-9]{64}$/.test(item.sha256 ?? '') || !Number.isInteger(item.size) || item.size < 0) {
      throw new Error(`development source 文件记录无效：${item?.path ?? '<unknown>'}`);
    }
    seen.add(item.path);
  }
  const antigravity = manifest.channels?.antigravity;
  const requiredPaths = [
    relative(controlRoot, entrypoint).replaceAll('\\', '/'),
    relative(controlRoot, antigravity?.coordinatorEntrypoint ?? '').replaceAll('\\', '/'),
    relative(controlRoot, antigravity?.hostExchangeModule ?? '').replaceAll('\\', '/'),
  ];
  if (!antigravity?.coordinatorEntrypoint || !antigravity?.hostExchangeModule || !requiredPaths.every(path => seen.has(path))) {
    throw new Error('development source manifest 未覆盖 CLI、Antigravity Coordinator 或 Host Exchange。');
  }
  const targets = verifyAllFiles ? manifest.files : manifest.sourceIdentity.runtimeFiles;
  for (const item of targets) {
    const bytes = await readFile(resolve(controlRoot, item.path));
    if (bytes.length !== item.size || sha256(bytes) !== item.sha256) {
      throw Object.assign(new Error(`Harness source 已变化：${item.path}；请从项目 checkout 执行 dev sync。`), { code: 'HARNESS_SOURCE_IDENTITY_CHANGED' });
    }
  }
  return Object.freeze({
    mode: 'source-link',
    version: manifest.release.version,
    artifactDigest: manifest.release.artifactDigest,
    channelArtifactDigest: manifest.release.artifactDigest,
    compositionDigest: null,
    generationId: `dev-${manifest.bindingId}`,
    pointerDigest: manifest.manifestDigest,
    runtimeRoot: controlRoot,
    registryRoot: resolve(dataRoot, 'registry'),
    entrypoint,
    coordinatorEntrypoint: resolve(antigravity.coordinatorEntrypoint),
    hostExchangeModule: resolve(antigravity.hostExchangeModule),
    developmentManifest: manifestFile,
  });
};
