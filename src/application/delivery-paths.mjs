import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, opendir, readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { digestJson } from '../common/canonical.mjs';
import { assert } from '../common/errors.mjs';
import { assertNoLinkPath } from '../common/paths.mjs';

const hashFile = async (absolute, onProgress) => {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(absolute)) {
    hash.update(chunk);
    onProgress(chunk.length);
  }
  return hash.digest('hex');
};

export const fingerprintSealedFiles = async (root, paths, onProgress = () => {}) => {
  const entries = [];
  let nextProgress = 0;
  for (const path of paths) {
    const absolute = assertNoLinkPath(root, resolve(root, path), 'sealed verification input');
    const stat = await lstat(absolute).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    assert(stat?.isFile() && stat.nlink === 1, 'DELIVERY_SEALED_INPUT_UNAVAILABLE', `Sealed input must be an unlinked regular file: ${path}.`);
    const sha256 = await hashFile(absolute, () => {
      if (Date.now() < nextProgress) return;
      onProgress({ phase: 'sealed-input-fingerprint-progress', path });
      nextProgress = Date.now() + 1000;
    }).catch(error => {
      assert(error.code !== 'ENOENT', 'DELIVERY_SEALED_INPUT_UNAVAILABLE', `Sealed input disappeared: ${path}.`);
      throw error;
    });
    entries.push({ path, sha256 });
  }
  return entries;
};

// Validate the complete tree before reading artifact bytes. A late cache link
// must not require hashing gigabytes of unrelated earlier files to discover it.
export const inspectDeliveryPaths = async (root, paths, onProgress = () => {}, limits = null) => {
  const entries = [];
  let bytes = 0;
  const children = async absolute => {
    if (!limits) return (await readdir(absolute)).sort();
    const names = [];
    for await (const child of await opendir(absolute)) {
      assert(entries.length + names.length < limits.entries, 'DELIVERY_OUTPUT_INSPECTION_LIMIT', 'The output directory exceeded its read-only inspection limit.');
      names.push(child.name);
    }
    return names.sort();
  };
  let nextProgress = 0;
  const report = phase => {
    if (phase !== 'path-inspection-progress' || Date.now() >= nextProgress) {
      onProgress({ phase, entries: entries.length }); nextProgress = Date.now() + 1000;
    }
  };
  const visit = async path => {
    assert(!limits || entries.length < limits.entries, 'DELIVERY_OUTPUT_INSPECTION_LIMIT', 'The output inventory exceeded its read-only inspection limit.');
    const absolute = assertNoLinkPath(root, resolve(root, path), 'delivery verification input');
    let stat;
    try { stat = await lstat(absolute); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      entries.push({ path, kind: 'missing' }); report('path-inspection-progress'); return;
    }
    assert(!stat.isSymbolicLink(), 'DELIVERY_VERIFICATION_LINK', 'Linked proof inputs are not reusable.');
    if (limits && !stat.isDirectory()) {
      assert(stat.isFile() && stat.nlink === 1, 'DELIVERY_OUTPUT_NOT_REGULAR', 'Output inspection requires unlinked regular files.');
      bytes += stat.size;
      assert(bytes <= limits.bytes, 'DELIVERY_OUTPUT_INSPECTION_LIMIT', 'The output inventory exceeded its read-only byte limit.');
    }
    entries.push({ path, kind: stat.isDirectory() ? 'directory' : 'file', regular: stat.isFile() && stat.nlink === 1, size: stat.size });
    report('path-inspection-progress');
    if (stat.isDirectory()) for (const name of await children(absolute)) await visit(`${path}/${name}`);
  };
  report('path-inspection-started');
  for (const path of [...new Set(paths)].sort()) await visit(path);
  report('path-inspection-finished');
  return entries;
};

export const fingerprintDeliveryPaths = async (root, paths, onProgress = () => {}, fileDigests = null, limits = null) => {
  const inventory = await inspectDeliveryPaths(root, paths, onProgress, limits);
  const entries = [];
  let bytes = 0;
  let nextProgress = 0;
  onProgress({ phase: 'fingerprint-started', entries: inventory.length });
  for (const entry of inventory) {
    const absolute = assertNoLinkPath(root, resolve(root, entry.path), 'delivery verification input');
    const report = () => {
      if (Date.now() >= nextProgress) {
        onProgress({ phase: 'fingerprint-progress', entries: entries.length, total: inventory.length }); nextProgress = Date.now() + 1000;
      }
    };
    const pin = fileDigests?.has(entry.path);
    assert(!pin || entry.kind !== 'file' || entry.regular, 'DELIVERY_SEALED_INPUT_UNAVAILABLE',
      `Sealed input must be a regular file: ${entry.path}.`);
    const consume = size => {
      bytes += size;
      assert(!limits || bytes <= limits.bytes, 'DELIVERY_OUTPUT_INSPECTION_LIMIT', 'The outputs changed beyond their read-only byte limit.');
      report();
    };
    const identity = entry.kind === 'missing' ? null : entry.kind === 'directory' ? 'directory'
      : limits || pin || entry.size > 1024 * 1024 ? await hashFile(absolute, consume) : createHash('sha256').update(await readFile(absolute)).digest('hex');
    if (pin) fileDigests.set(entry.path, entry.regular ? identity : null);
    limits?.observe?.(entry, identity);
    entries.push([entry.path, identity]);
    report();
  }
  onProgress({ phase: 'fingerprint-finished', entries: entries.length });
  return digestJson(entries);
};
