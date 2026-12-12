#!/usr/bin/env node
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptRoot = dirname(fileURLToPath(import.meta.url));
const integrationRoot = resolve(scriptRoot, '..');
const pluginSource = resolve(integrationRoot, 'agent-harness-antigravity');

const parseArguments = input => {
  const args = [...input];
  const takeOptional = flag => {
    const index = args.indexOf(flag);
    if (index < 0) return null;
    if (index + 1 >= args.length) throw new Error(`Missing ${flag}`);
    return args.splice(index, 2)[1];
  };
  const bindingsDir = takeOptional('--bindings-dir');
  const destination = takeOptional('--destination') ?? resolve(homedir(), '.gemini', 'config', 'plugins', 'agent-harness-antigravity');
  if (args.length) throw new Error(`Unknown arguments: ${args.join(' ')}`);
  return { bindingsDir, destination: resolve(destination) };
};

export const installAntigravityLocalPlugin = async ({ bindingsDir = null, destination } = {}) => {
  if (!destination) throw new Error('Plugin install requires a destination directory.');
  if (bindingsDir && !isAbsolute(bindingsDir)) throw new Error('--bindings-dir must be absolute.');
  await rm(destination, { recursive: true, force: true });
  await mkdir(dirname(destination), { recursive: true });
  await cp(pluginSource, destination, { recursive: true });
  const hookModule = resolve(integrationRoot, 'hooks', 'local-source-hook.mjs');
  let targetFile = null;
  if (bindingsDir) {
    const resolvedBindings = resolve(bindingsDir);
    JSON.parse(await readFile(resolve(resolvedBindings, 'bindings.json'), 'utf8'));
    const pluginDataDir = resolve(destination, '.plugin-data');
    await mkdir(pluginDataDir, { recursive: true });
    targetFile = resolve(pluginDataDir, 'local-hook-target.json');
    await writeFile(targetFile, `${JSON.stringify({ hookModule, bindingsDir: resolvedBindings }, null, 2)}\n`, 'utf8');
  }
  return { ok: true, destination, hookModule, bindingsDir: bindingsDir ? resolve(bindingsDir) : null, targetFile };
};

const main = async () => {
  const result = await installAntigravityLocalPlugin(parseArguments(process.argv.slice(2)));
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    process.stderr.write(`Antigravity plugin install failed: ${error.message}\n`);
    process.exitCode = 1;
  });
}
