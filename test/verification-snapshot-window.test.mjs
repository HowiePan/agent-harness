import assert from 'node:assert/strict';
import test from 'node:test';
import { createVerificationSnapshotWindow } from '../src/application/verification-snapshot-window.mjs';

test('sequential checks reuse only the immediately preceding source snapshot and observe every command exit', async () => {
  let captures = 0, digest = 'same';
  const window = createVerificationSnapshotWindow({ workspaceRoot: 'root', excluded: [],
    capture: async () => { captures++; return { digest }; } });
  for (let i = 0; i < 3; i++) {
    assert.equal((await window.before('root')).digest, 'same');
    assert.equal((await window.after('root')).digest, 'same');
  }
  assert.equal(captures, 4);
  digest = 'changed-between-checks';
  const before = await window.before('root'), after = await window.after('root');
  assert.notEqual(before.digest, after.digest);
  await assert.rejects(window.before('root'), { code: 'VERIFICATION_WINDOW_INVALID' });
});

test('snapshot windows reject concurrent commands and another workspace', async () => {
  const window = createVerificationSnapshotWindow({ workspaceRoot: 'root', capture: async () => ({ digest: 'same' }) });
  await window.before('root');
  await assert.rejects(window.before('root'), { code: 'VERIFICATION_WINDOW_INVALID' });
  await assert.rejects(window.after('other'), { code: 'VERIFICATION_WINDOW_INVALID' });
});
