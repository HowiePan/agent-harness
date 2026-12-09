const proofBase = '.cardworld-local/verification/v390';
const buildCache = '--verification-build-cache=.cardworld-local/cache/v390-build';

// The project verifier explicitly admits these staged receiver generations.
// Final delivery selectors and other adapters retain their existing bindings.
export function cardWorldVerificationOutputRoutes() {
  const routes = [];
  for (const owner of ['tile-window', 'tile-scoring', 'tile-session']) {
    for (const role of ['compile', 'final-compile', 'pre-exit']) {
      const stage = role === 'pre-exit' ? role : 'compile';
      const root = `${proofBase}/staged-${owner}/${role}`;
      const reports = ['executions.jsonl', 'reference-manifest.json',
        `current/.cardworld-local/route-reports/${owner}-${stage}.json`];
      const outputGeneration = { root, directory: `${root}-generations`,
        files: [`${root}/proof.json`, `${root}/command.log`, ...reports.map(path => `${root}/reports/${path}`)] };
      for (const executable of ['powershell', 'pwsh']) {
        const command = [executable, '-File', 'scripts/cardworld.ps1', '-Task', 'engine-v390-non-tcg',
          '--delivery', `V3.9.0/A-05-${owner}`, `--${owner}-stage=${stage}`, '--retain-artifacts',
          `--verification-proof=${root}/proof.json`];
        routes.push({ command, outputGeneration });
        if (owner !== 'tile-session' || stage === 'compile')
          routes.push({ command: [...command, buildCache], outputGeneration });
      }
    }
  }
  return { version: 'verification-output-routes/1', routes };
}
