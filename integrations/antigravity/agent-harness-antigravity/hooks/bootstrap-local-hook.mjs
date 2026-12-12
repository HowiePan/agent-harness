#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const targetFile = resolve(pluginRoot, '.plugin-data', 'local-hook-target.json');

const main = async () => {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  const event = JSON.parse(raw);

  let target;
  try { target = JSON.parse(await readFile(targetFile, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') {
      process.stdout.write('{}');
      return;
    }
    throw error;
  }

  if (!isAbsolute(target?.hookModule ?? '') || !isAbsolute(target?.bindingsDir ?? '')) {
    throw new Error(`Invalid local-hook-target.json: ${targetFile}`);
  }
  const mod = await import(pathToFileURL(target.hookModule).href);
  const result = await mod.handleAntigravityLocalSourceHook(event, { bindingsDir: target.bindingsDir });
  process.stdout.write(JSON.stringify(result ?? {}));
};

main().catch(error => {
  process.stderr.write(`Antigravity bootstrap hook failed: ${error.message}\n`);
  process.exitCode = 1;
});
