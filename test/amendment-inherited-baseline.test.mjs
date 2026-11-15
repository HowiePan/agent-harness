import test from 'node:test';
import assert from 'node:assert/strict';
import {digestJson} from '../src/common/canonical.mjs';
import {inheritedOutputBaseline} from '../src/application/plan-amendment-baseline.mjs';

test('unsubmitted draft baselines remain canonical through repeated inheritance',()=>{
  for(const snapshotKind of ['interrupted-draft-output','unaccepted-result-output']){
    const original={snapshotKind,outputSnapshot:{root:'project',digest:'source',files:[]}};
    const once=inheritedOutputBaseline(original),twice=inheritedOutputBaseline(once);
    assert.equal(digestJson(once),digestJson(original));
    assert.equal(digestJson(twice),digestJson(original));
    assert.equal(Object.hasOwn(twice,'terminalSubmissionId'),false);
    twice.outputSnapshot.files.push({path:'changed'});
    assert.deepEqual(original.outputSnapshot.files,[]);
  }
});

test('committed baseline inheritance retains its exact Submission identity',()=>{
  const original={snapshotKind:'committed-result-output',terminalSubmissionId:'submission/exact',
    outputSnapshot:{root:'project',digest:'source',files:[]}};
  assert.equal(digestJson(inheritedOutputBaseline(original)),digestJson(original));
});
