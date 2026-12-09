import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { canonicalChunks } from '../common/canonical.mjs';
import { HarnessError } from '../common/errors.mjs';
import { assertInside, assertNoLinkPath } from '../common/paths.mjs';

const wait = milliseconds => new Promise(resolveWait => setTimeout(resolveWait, milliseconds));
const windowsRenameDelays = [15, 40, 100, 200, 350];

const replaceAtomicFile = async (temporary, target, root) => {
  for (let attempt = 0; ; attempt++) {
    if (root) {
      assertNoLinkPath(root, temporary, 'temporary path');
      assertNoLinkPath(root, target, 'atomic write target');
    }
    try {
      await rename(temporary, target);
      return;
    } catch (error) {
      if (process.platform !== 'win32' || attempt >= windowsRenameDelays.length ||
          !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
      await wait(windowsRenameDelays[attempt]);
    }
  }
};

export const readJson = async (file, fallback = undefined) => {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT' && fallback !== undefined) return structuredClone(fallback);
    if (error instanceof SyntaxError) throw new HarnessError('JSON_INVALID', `Invalid JSON: ${file}`, { file }, { cause: error });
    throw error;
  }
};

export const atomicWrite = async (file, bytes, { root } = {}) => {
  const target = root ? assertNoLinkPath(root, file) : resolve(file);
  await mkdir(dirname(target), { recursive: true });
  if (root) assertNoLinkPath(root, target, 'atomic write target');
  const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
  if (root) assertInside(root, temporary, 'temporary path');
  const handle = await open(temporary, 'wx');
  let closed = false;
  let renamed = false;
  try {
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close();
    closed = true;
    await replaceAtomicFile(temporary, target, root);
    renamed = true;
  } finally {
    if (!closed) await handle.close().catch(() => {});
    if (!renamed) await rm(temporary, { force: true }).catch(() => {});
  }
  try {
    const directory = await open(dirname(target), 'r');
    try { await directory.sync(); } finally { await directory.close(); }
  } catch (error) {
    if (!['EINVAL', 'EPERM', 'EISDIR'].includes(error.code)) throw error;
  }
  return target;
};

export const atomicWriteJson = (file, value, options = {}) => atomicWrite(file, (function* () {
  yield* canonicalChunks(value);
  yield '\n';
})(), options);

export const withDirectoryLock = async (lockPath, operation, { root, timeoutMs = 5000, pollMs = 20, staleMs = 30000 } = {}) => {
  if (root) assertNoLinkPath(root, lockPath, 'lock path');
  await mkdir(dirname(lockPath), { recursive: true });
  if (root) assertNoLinkPath(root, lockPath, 'lock path');
  const started = Date.now();
  while (true) {
    try {
      await mkdir(lockPath);
      await writeFile(resolve(lockPath, 'owner.json'), `${JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString() })}\n`, 'utf8');
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try {
        const info = await stat(lockPath);
        if (Date.now() - info.mtimeMs > staleMs) {
          const owner=await readJson(resolve(lockPath,'owner.json'),null);
          // A long operation is not a dead owner. Uncertain ownership also stays locked.
          let dead=false;
          if(Number.isSafeInteger(owner?.pid)&&owner.pid>0)try{process.kill(owner.pid,0);}catch(error){dead=error.code==='ESRCH';}
          if(!dead){if(Date.now()-started>=timeoutMs)throw new HarnessError('AUTHORITY_LOCK_TIMEOUT','A live or unverified owner still holds this lock.',{lockPath});await wait(pollMs);continue;}
          if (root) assertNoLinkPath(root, lockPath, 'lock path');
          await rm(lockPath, { recursive: true, force: true });
          continue;
        }
      } catch (statError) {
        if (statError.code !== 'ENOENT') throw statError;
      }
      if (Date.now() - started >= timeoutMs) throw new HarnessError('AUTHORITY_LOCK_TIMEOUT', `Timed out acquiring authority lock: ${lockPath}`, { lockPath, timeoutMs });
      await wait(pollMs);
    }
  }
  try {
    return await operation();
  } finally {
    if (root) assertNoLinkPath(root, lockPath, 'lock path');
    await rm(lockPath, { recursive: true, force: true });
  }
};
