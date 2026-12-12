import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteJson } from '../../../src/kernel/atomic-io.mjs';
import { configureLocalSourceRoutes } from '../hooks/local-source-route.mjs';

const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };

const parseArguments = input => {
  const args = [...input];
  const take = flag => {
    const index = args.indexOf(flag);
    if (index < 0 || index + 1 >= args.length) fail('LOCAL_SOURCE_ROUTE_ARGS_INVALID', `Missing ${flag}`);
    return args.splice(index, 2)[1];
  };
  const takeAll = flag => {
    const values = [];
    for (;;) {
      const index = args.indexOf(flag);
      if (index < 0) return values;
      if (index + 1 >= args.length) fail('LOCAL_SOURCE_ROUTE_ARGS_INVALID', `Missing ${flag}`);
      values.push(args.splice(index, 2)[1]);
    }
  };
  const defaultBindingsDir = resolve(take('--bindings-dir'));
  const routes = takeAll('--route').map(spec => {
    const [alias, projectId, projectRoot, bindingsDir, extra] = spec.split('|');
    if (extra !== undefined || !alias || !projectId || !projectRoot || !bindingsDir) {
      fail('LOCAL_SOURCE_ROUTE_ARGS_INVALID', `Invalid --route: ${spec}`);
    }
    return { alias, projectId, projectRoot, bindingsDir };
  });
  if (args.length || !routes.length) fail('LOCAL_SOURCE_ROUTE_ARGS_INVALID', 'Usage: configure-local-routes.mjs --bindings-dir <dir> --route <alias|projectId|projectRoot|bindingsDir>');
  return { defaultBindingsDir, routes };
};

export const writeLocalSourceRouteIndex = async ({ defaultBindingsDir, routes }) => {
  const index = await configureLocalSourceRoutes({ defaultBindingsDir, routes });
  const defaults = JSON.parse(await readFile(resolve(defaultBindingsDir, 'bindings.json'), 'utf8'));
  const indexFile = resolve(defaultBindingsDir, 'project-routes.json');
  await atomicWriteJson(indexFile, index, { root: defaults.harness.controlRoot });
  return { ok: true, indexFile, ...index };
};

const main = async () => {
  const result = await writeLocalSourceRouteIndex(parseArguments(process.argv.slice(2)));
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    process.stderr.write(`Antigravity local source route configuration failed: ${error.code ?? 'UNEXPECTED_ERROR'} ${error.message}\n`);
    process.exitCode = 1;
  });
}
