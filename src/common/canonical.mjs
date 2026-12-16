import { createHash, randomUUID } from 'node:crypto';
import { assert, fail } from './errors.mjs';

const normalize = value => {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) fail('CANONICAL_NUMBER_INVALID', 'Canonical JSON does not support non-finite numbers.');
    return Object.is(value, -0) ? 0 : value;
  }
  if (Array.isArray(value)) return value.map(normalize);
  if (typeof value === 'object') {
    const output = {};
    for (const key of Object.keys(value).sort()) {
      assert(value[key] !== undefined, 'CANONICAL_UNDEFINED', `Canonical JSON does not support undefined at ${key}.`);
      output[key] = normalize(value[key]);
    }
    return output;
  }
  fail('CANONICAL_TYPE_INVALID', `Canonical JSON does not support ${typeof value}.`);
};

export const canonicalize = value => JSON.stringify(normalize(value));

// Emit the established canonical bytes without a normalized graph or a whole
// serialized record. Keep UTF-16 pairs intact at string shard boundaries.
export function* canonicalChunks(value) {
  const string = function* (text) {
    yield '"';
    for (let start = 0; start < text.length;) {
      let end = Math.min(start + 8192, text.length);
      if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
      yield JSON.stringify(text.slice(start, end)).slice(1, -1);
      start = end;
    }
    yield '"';
  };
  const visit = function* (item) {
    if (typeof item === 'string') { yield* string(item); return; }
    if (item === null || typeof item === 'boolean') { yield JSON.stringify(item); return; }
    if (typeof item === 'number') {
      if (!Number.isFinite(item)) fail('CANONICAL_NUMBER_INVALID', 'Canonical JSON does not support non-finite numbers.');
      yield JSON.stringify(Object.is(item, -0) ? 0 : item); return;
    }
    if (Array.isArray(item)) {
      yield '[';
      for (let i = 0; i < item.length; i++) { if (i) yield ','; if (i in item) yield* visit(item[i]); else yield 'null'; }
      yield ']'; return;
    }
    if (typeof item === 'object') {
      const order = {};
      for (const key of Object.keys(item).sort()) {
        assert(item[key] !== undefined, 'CANONICAL_UNDEFINED', `Canonical JSON does not support undefined at ${key}.`);
        if (key === '__proto__') normalize(item[key]); else order[key] = null;
      }
      yield '{'; let first = true;
      for (const key of Object.keys(order)) {
        if (!first) yield ','; first = false;
        yield* string(key); yield ':'; yield* visit(item[key]);
      }
      yield '}'; return;
    }
    fail('CANONICAL_TYPE_INVALID', `Canonical JSON does not support ${typeof item}.`);
  };
  let pending = '';
  for (const piece of visit(value)) {
    pending += piece;
    if (pending.length >= 65536) { yield pending; pending = ''; }
  }
  if (pending) yield pending;
}
export const sha256 = value => createHash('sha256').update(value).digest('hex');

/** Verify pinned UTF-8 text digest while tolerating Windows Git CRLF checkout expansion. */
export const matchesPinnedTextDigest = (bytes, expectedDigest) => {
  if (typeof expectedDigest !== 'string' || !expectedDigest) return false;
  if (sha256(bytes) === expectedDigest) return true;
  if (!Buffer.isBuffer(bytes) || !bytes.includes(0x0d)) return false;
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) return false;
  return sha256(Buffer.from(text.replaceAll('\r\n', '\n'), 'utf8')) === expectedDigest;
};
// Hash the identical canonical byte sequence incrementally. Authority histories
// contain repeated large contracts: do not allocate a second normalized graph
// and a whole serialized string just to compute their digest.
export const digestJson = value => {
  const hash = createHash('sha256');
  const visit = value => {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') { hash.update(JSON.stringify(value)); return; }
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) fail('CANONICAL_NUMBER_INVALID', 'Canonical JSON does not support non-finite numbers.');
      hash.update(JSON.stringify(Object.is(value, -0) ? 0 : value)); return;
    }
    if (Array.isArray(value)) {
      hash.update('[');
      for (let i = 0; i < value.length; i++) { if (i) hash.update(','); if (i in value) visit(value[i]); else hash.update('null'); }
      hash.update(']'); return;
    }
    if (typeof value === 'object') {
      hash.update('{'); let first = true;
      const order = {};
      for (const key of Object.keys(value).sort()) {
        assert(value[key] !== undefined, 'CANONICAL_UNDEFINED', `Canonical JSON does not support undefined at ${key}.`);
        // Match JSON.stringify's integer-key ordering and the established
        // normalizer's plain-object __proto__ assignment behavior exactly.
        if (key === '__proto__') normalize(value[key]); else order[key] = null;
      }
      for (const key of Object.keys(order)) {
        if (!first) hash.update(','); first = false; hash.update(JSON.stringify(key)); hash.update(':'); visit(value[key]);
      }
      hash.update('}'); return;
    }
    fail('CANONICAL_TYPE_INVALID', `Canonical JSON does not support ${typeof value}.`);
  };
  visit(value); return hash.digest('hex');
};
export const digestJsonOmitting = (value, keys) => digestJson(Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key))));
export const newId = prefix => `${prefix}_${randomUUID()}`;

export const withoutKeys = (value, keys) => {
  const copy = structuredClone(value);
  for (const key of keys) delete copy[key];
  return copy;
};
