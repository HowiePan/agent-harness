import { assert } from './errors.mjs';
import { safeProjectFile } from './project-file-policy.mjs';

const comparable = path => process.platform === 'win32' ? path.toLowerCase() : path;
export const pathWithin = (path, root) => comparable(path) === comparable(root)
  || comparable(path).startsWith(comparable(root) + '/');
export const verificationPathsOverlap = (left, right) => pathWithin(left, right) || pathWithin(right, left);
export const generatedCheckKey = (proposalId, batchId, checkId) => JSON.stringify([proposalId, batchId, checkId]);
export const verificationPathArgument = arg => /^(-{1,2}[\w-]+=)(.*)$/u.exec(arg)?.[2] ?? arg;

const exactPaths = (paths, maximum = 64) => Array.isArray(paths) && paths.length > 0 && paths.length <= maximum
  && paths.every(safeProjectFile) && new Set(paths.map(comparable)).size === paths.length;
const keySet = (value, keys) => value && Object.keys(value).sort().join(',') === keys;

export const validateVerificationOutputContract = (check, { maximumInputs = 64 } = {}) => {
  if (check.outputGeneration === undefined && check.generatedInputs === undefined) return;
  assert(check.cacheable === false && (check.cwd === undefined || check.cwd === '.'),
    'DELIVERY_OUTPUT_BINDING_INVALID', 'Generated verification outputs require a fresh check relative to the workspace root.');
  if (check.outputGeneration !== undefined) {
    const output = check.outputGeneration;
    assert(keySet(output, 'directory,files,root') && [output.root, output.directory].every(safeProjectFile)
      && !verificationPathsOverlap(output.root, output.directory) && exactPaths(output.files)
      && check.outputs.length && check.outputs.every(path => path !== output.root && pathWithin(path, output.root))
      && output.files.every(path => check.outputs.some(declared => pathWithin(path, declared)))
      && check.command.slice(1).map(verificationPathArgument).some(path => safeProjectFile(path) && pathWithin(path, output.root))
      && !check.inputs.some(path => [output.root, output.directory].some(root => verificationPathsOverlap(path, root))),
    'DELIVERY_OUTPUT_BINDING_INVALID', 'Declare one dedicated generation directory, original output paths and required output files.');
  }
  if (check.generatedInputs !== undefined) {
    const refs = check.generatedInputs;
    assert(Array.isArray(refs) && refs.length > 0 && refs.length <= 16 && refs.every(ref =>
      keySet(ref, 'batchId,checkId,paths,proposalId')
      && [ref.proposalId, ref.batchId, ref.checkId].every(value => typeof value === 'string' && value.trim())
      && exactPaths(ref.paths) && ref.paths.every(path => check.inputs.includes(path)
        && !check.outputs.some(output => verificationPathsOverlap(path, output))
        && !(check.sealedInputs ?? []).some(seal => seal.paths.includes(path)) && !check.sealInputs?.includes(path))),
    'DELIVERY_OUTPUT_BINDING_INVALID', 'Generated consumers must declare exact, distinct input files and their approved producer.');
    const paths = refs.flatMap(ref => ref.paths);
    assert(exactPaths(paths, maximumInputs) && new Set(refs.map(ref => generatedCheckKey(ref.proposalId, ref.batchId, ref.checkId))).size === refs.length,
      'DELIVERY_OUTPUT_BINDING_INVALID', 'Each logical input and producer may be bound only once.');
  }
};
