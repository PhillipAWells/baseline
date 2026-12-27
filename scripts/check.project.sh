#!/bin/sh
# Checks of this repository, run by scripts/check.sh. Stops at the first failure.
set -eu

cd "$(dirname "$0")/.."

# The root copies and blocks must equal their sources. The manifest entries that
# apply to a project without types are the common ones; templates are rendered
# per project and seeds are owned by the project.
node --input-type=module <<'EOF'
import { existsSync, readFileSync } from 'node:fs';
import { makeBlock, markersFor, readBlock } from './scripts/lib/blocks.mjs';
import { parseManifest, selectEntries } from './scripts/lib/manifest.mjs';

const read = (path) => (existsSync(path) ? readFileSync(path, 'utf8').replaceAll('\r', '') : null);
const withNewline = (text) => (text.endsWith('\n') ? text : `${text}\n`);
const fail = (message) => {
  console.error(`FAIL: ${message}`);
  process.exitCode = 1;
};

for (const path of ['.baseline.json', 'baseline.lock']) {
  if (existsSync(path)) fail(`this repository must not have ${path}`);
}

const config = { types: [], visibility: 'public', unmanaged: [] };
for (const { path, category, sources } of selectEntries(parseManifest(read('manifest.json')), config)) {
  if (category !== 'verbatim' && category !== 'block') continue;
  const expected = sources.map((source) => withNewline(read(source))).join('');
  const text = read(path);
  let same = false;
  if (text !== null && category === 'verbatim') same = text === expected;
  if (text !== null && category === 'block') {
    const markers = markersFor(path);
    same = readBlock(text, markers) === makeBlock(expected, markers);
  }
  if (!same) fail(`${path} differs from ${sources.join(' + ')}`);
}
EOF

node --test
