import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { sha256 } from '../src/common/canonical.mjs';
import { preserveVisibleResult } from '../integrations/codex/agent-harness-codex/lib/visible-lifecycle-result.mjs';
import { makeFixture } from './test-support.mjs';
test('large terminal Authority is preserved by digest while its live event stays compact', async t => {
  const f = await makeFixture(); t.after(f.cleanup);
  const result = { status: 'attention-required', reason: 'blocked-dependencies', state: {
    runId: 'run', revision: 4, sourceDigest: 'a'.repeat(64),
    features: [{ id: 'owner', state: 'blocked', blocker: { kind: 'environment', summary: 'failed'.repeat(2000) } }],
    leases: [], submissions: [{ prompt: 'x'.repeat(400000) }] } };
  const summary = await preserveVisibleResult({ result, dataRoot: f.dataRoot, controlRoot: process.cwd(), commandId: 'test-complete' });
  assert.ok(JSON.stringify(summary).length < 3000);
  assert.equal(summary.runId, 'run');
  const bytes = await readFile(summary.resultArtifact.path);
  assert.equal(sha256(bytes), summary.resultArtifact.sha256);
  assert.equal(bytes.length, summary.resultArtifact.size);
  assert.deepEqual(JSON.parse(bytes), result);
});
test('requirements run automatically emits readable requirements-review.md artifact', async t => {
  const f = await makeFixture(); t.after(f.cleanup);
  const result = { status: 'closed', state: {
    projectId: 'proj-a', runId: 'v1.0.0-req-1', revision: 5, sourceDigest: 'b'.repeat(64),
    features: [{ id: 'canonical-requirement/V1.0.0', state: 'completed' }], leases: [],
    submissions: [{ result: { outputs: { canonical: { schemaId: 'canonical-requirement-v1', value: {
      id: 'canonical-requirement/V1.0.0', version: 'V1.0.0', summary: 'Summary text',
      inScope: ['item a'], outOfScope: ['item b'], acceptance: ['AC-1'],
      coverage: [{ id: 'R-1', status: 'covered', disposition: 'recommended-primitive', reason: 'fits neutral layer', source: 'ref/r1.md' }],
      unresolved: ['pick A or B'], derivedFrom: ['ref/r1.md'],
    } } } } }],
  } };
  const summary = await preserveVisibleResult({ result, dataRoot: f.dataRoot, controlRoot: process.cwd(), commandId: 'test-req' });
  assert.ok(summary.requirementsArtifact?.path.endsWith('requirements-review.md'));
  const md = await readFile(summary.requirementsArtifact.path, 'utf8');
  assert.equal(sha256(Buffer.from(md, 'utf8')), summary.requirementsArtifact.sha256);
  assert.match(md, /# 需求审阅稿：V1\.0\.0/);
  assert.match(md, /recommended-primitive/);
  assert.match(md, /pick A or B/);
});
