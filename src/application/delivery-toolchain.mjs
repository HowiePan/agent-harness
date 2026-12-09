import { constants } from 'node:fs';
import { access, lstat, readFile, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, resolve } from 'node:path';
import { digestJson, sha256 } from '../common/canonical.mjs';
import { assertNoLinkPath } from '../common/paths.mjs';
import { executableAvailable, toolchainInputs } from '../platform/workflow/gates/project-gate-runner.mjs';

const plainReadableFile = async path => {
  try {
    const file = await lstat(path);
    if (!file.isFile() || file.size === 0) return false;
    await access(path, constants.R_OK);
    return true;
  } catch { return false; }
};

// The app execution alias and the Python Manager shim are not interpreters.
export const resolveWindowsPython = async ({ path = process.env.PATH, home = homedir() } = {}) => {
  const physicalPython = async dir => {
    const executable = resolve(dir, 'python.exe');
    const stdlib = resolve(dir, 'Lib/os.py');
    try {
      assertNoLinkPath(dir, executable, 'Python executable');
      assertNoLinkPath(dir, stdlib, 'Python standard library');
      return await plainReadableFile(executable) && await plainReadableFile(stdlib) ? { executable, stdlib } : null;
    } catch { return null; }
  };
  for (const directory of (path ?? '').split(delimiter).filter(isAbsolute)) {
    const python = await physicalPython(directory);
    if (python) return python;
  }
  const manager = resolve(home, 'AppData/Local/Python');
  let installs;
  try {
    assertNoLinkPath(home, manager, 'Python Manager runtime directory');
    installs = await readdir(manager, { withFileTypes: true });
  } catch { return null; }
  const runtimes = [];
  for (const entry of installs) {
    if (!entry.isDirectory() || !/^pythoncore-\d+\.[\d.]+(?:-[\w-]+)?$/i.test(entry.name)) continue;
    const directory = resolve(manager, entry.name);
    try { assertNoLinkPath(manager, directory, 'Python Manager runtime'); }
    catch { continue; }
    const python = await physicalPython(directory);
    if (python) runtimes.push(python);
  }
  return runtimes.length === 1 ? runtimes[0] : null;
};

export const inspectDeliveryToolchain = async (check, workspaceRoot) => {
  const cwd = assertNoLinkPath(workspaceRoot, resolve(workspaceRoot, check.cwd ?? '.'), 'delivery check cwd');
  const command = check.command[0];
  const windowsPython = process.platform === 'win32' && /^python(?:\.exe)?$/i.test(command);
  const python = windowsPython ? await resolveWindowsPython() : null;
  const executable = windowsPython ? python?.executable : await executableAvailable(command, cwd);
  let error = executable ? null : { code: 'GATE_EXECUTABLE_UNAVAILABLE', message: `Required gate executable is unavailable: ${command}` };
  const files = [...new Set([executable, python?.stdlib, ...(check.toolchainFiles ?? [])].filter(Boolean))];
  const tools = [];
  for (const path of files) {
    const absolute = resolve(workspaceRoot, path);
    try { tools.push([absolute, sha256(await readFile(absolute))]); }
    catch (cause) {
      error ??= { code: cause.code ?? 'TOOLCHAIN_UNAVAILABLE', message: `Required toolchain file is unavailable: ${absolute}` };
      tools.push([absolute, null]);
    }
  }
  return { executable, error, digest: digestJson({ tools, scripts: await toolchainInputs(check, cwd) }) };
};
