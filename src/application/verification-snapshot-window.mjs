import { captureWorkspace } from '../common/workspace-snapshot.mjs';
import { assert } from '../common/errors.mjs';

// One quiescent check group. Every command still has a fresh AFTER snapshot,
// input/tool fingerprints and its own receipt. No timestamp-only hash cache.
export function createVerificationSnapshotWindow({ workspaceRoot, excluded, capture = captureWorkspace }) {
  let previous = null, closed = false, current = false;
  return {
    async before(root) {
      assert(!closed && !current && root === workspaceRoot, 'VERIFICATION_WINDOW_INVALID', 'A source window is sequential and workspace-bound.');
      current = true;
      return previous ??= await capture(workspaceRoot, { excluded });
    },
    async after(root) {
      assert(!closed && current && root === workspaceRoot, 'VERIFICATION_WINDOW_INVALID', 'A source window needs its preceding check.');
      const next = await capture(workspaceRoot, { excluded });
      closed = previous.digest !== next.digest;
      previous = next; current = false;
      return next;
    },
    close() { closed = true; },
  };
}
