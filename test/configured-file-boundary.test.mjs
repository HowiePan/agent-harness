import test from 'node:test';
import assert from 'node:assert/strict';
import { validateFileBoundary, applyConfiguredFileBoundary } from '../src/common/configured-file-boundary.mjs';
import {validateProjectHarnessConfig,loadProjectHarnessConfig} from '../src/application/project-initialization.mjs';
import {assertFeatureFileAccess} from '../src/common/project-file-policy.mjs';
const boundary={version:'project-boundary/1',sourceRoots:['engine'],sharedPaths:['scripts/engine.ps1'],artifactRoots:['.local'],protectedPaths:['engine/secrets']};
test('referencePaths are read-only, excluded from writable roots, and validated',()=>{
 const withRefs={...boundary,referencePaths:['consumer-a/docs/requests','consumer-b/docs/requests']};
 const result=applyConfiguredFileBoundary({policy:{}},withRefs);
 assert.deepEqual(result.policy.projectFilePolicy.roots,['engine','scripts/engine.ps1']);
 assert.deepEqual(result.policy.projectFilePolicy.referencePaths,['consumer-a/docs/requests','consumer-b/docs/requests']);
 const writableFeature={id:'f1',allowedPaths:['engine'],forbiddenPaths:[],metadata:{sourcePolicy:'write'}};
 assert.throws(()=>assertFeatureFileAccess({feature:writableFeature,policy:result.policy.projectFilePolicy,path:'consumer-a/docs/requests/r1.md'}),{code:'PROJECT_FILE_OUTSIDE_BOUNDARY'});
 assert.throws(()=>validateFileBoundary({...boundary,referencePaths:['../outside']}),{code:'PROJECT_BOUNDARY_INVALID'});
 assert.throws(()=>validateFileBoundary({...boundary,referencePaths:['dup/path','dup/path']}),{code:'PROJECT_BOUNDARY_INVALID'});
 assert.throws(()=>validateFileBoundary({...boundary,referencePaths:['.local/refs']}),{code:'PROJECT_BOUNDARY_OVERLAP'});
});
test('explicit configuration produces only the owned roots and artifact allowance',()=>{
 const draft={policy:{projectFilePolicy:{roots:['unsafe-parent']},qualityVerificationOutputs:['wrong']}};
 const result=applyConfiguredFileBoundary(draft,boundary);
 assert.deepEqual(result.policy.projectFilePolicy.roots,['engine','scripts/engine.ps1']);
 assert.deepEqual(result.policy.qualityVerificationOutputs,['.local']);
 result.policy.projectFilePolicy.roots.push('other');assert.deepEqual(boundary.sourceRoots,['engine']);
 assert.equal(applyConfiguredFileBoundary(draft,null),draft);
});
test('missing, escaping, ambiguous or conflicting boundaries are rejected',()=>{
 assert.throws(()=>validateFileBoundary(null));
 for(const sourceRoots of [[],['.'],['../other'],['F:/parent'],['engine/*'],['engine','engine']])assert.throws(()=>validateFileBoundary({...boundary,sourceRoots}));
 assert.throws(()=>validateFileBoundary({...boundary,artifactRoots:['engine/cache']}));
});
test('current project configuration names .cardworld-local explicitly',async()=>{
 const loaded=await loadProjectHarnessConfig('F:/CardWorld/harness.json');
 assert.equal(loaded.config.schemaVersion,'1.2');
 assert.equal(loaded.request.project.executionPolicy.version,'continuous-execution/1');
 assert.deepEqual(loaded.request.project.fileBoundary.artifactRoots,['.cardworld-local']);
 const missing=structuredClone(loaded.config);delete missing.project.fileBoundary;
 assert.throws(()=>validateProjectHarnessConfig(missing),{code:'PROJECT_BOUNDARY_REQUIRED'});
});
