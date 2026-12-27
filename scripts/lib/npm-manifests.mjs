// Prints the manifests of tarballs as `npm publish` reads them: with the pacote
// of the npm that publishes. A process of its own, as pacote is asynchronous.
// Usage: node npm-manifests.mjs <npm folder> <tarball>...
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';

const [folder, ...files] = process.argv.slice(2);
const npm = realpathSync(folder);
const require = createRequire(join(npm, 'package.json'));
// Node would also find a pacote above npm, which is not the one npm uses.
if (!require.resolve('pacote').startsWith(join(npm, 'node_modules') + sep)) {
  throw new Error(`${npm} has no pacote of its own`);
}
const pacote = require('pacote');

const cache = mkdtempSync(join(tmpdir(), 'baseline-pacote-'));
try {
  const manifests = [];
  for (const file of files) {
    const spec = `file:${file.replaceAll('\\', '/')}`;
    manifests.push(await pacote.manifest(spec, { cache, fullMetadata: true, fullReadJson: true }));
  }
  process.stdout.write(JSON.stringify(manifests));
} finally {
  rmSync(cache, { recursive: true, force: true });
}
