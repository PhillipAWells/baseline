import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';

import { MANIFEST_FILE, parseManifest, selectEntries } from '../scripts/lib/manifest.mjs';
import { render, templateValues } from '../scripts/lib/render.mjs';

const read = (path) =>
  readFileSync(new URL(`../${path}`, import.meta.url), 'utf8').replaceAll('\r', '');

const COMMIT = '0123456789abcdef0123456789abcdef01234567';
const VERSION = 'v1.2.3';
const manifest = parseManifest(read(MANIFEST_FILE));

// Renders every template of a project the way loadExpected does, from the working tree.
function templates(types, visibility = 'public') {
  const config = { repo: 'owner/demo', types, visibility, unmanaged: [] };
  const values = templateValues(config, { version: VERSION, commit: COMMIT });
  return new Map(
    selectEntries(manifest, config)
      .filter((entry) => entry.category === 'template')
      .map((entry) => [entry.path, entry.sources.map((source) => render(read(source), values)).join('')]),
  );
}

const caller = (file) =>
  `uses: PhillipAWells/baseline/.github/workflows/${file}@${COMMIT} # ${VERSION}`;

const ci = (types) => `# Managed by baseline. Do not edit.
name: CI

on:
  push:
    branches: [dev]
  pull_request:
    branches: [dev, main]
  workflow_dispatch:

permissions:
  contents: read

concurrency:
  group: ci-\${{ github.ref }}
  cancel-in-progress: true

jobs:
  check:
    ${caller('checks.yml')}
    with:
      working-directory: .
${types.map((type) => `      ${type}: true\n`).join('')}`;

const maintenance = `# Managed by baseline. Do not edit.
name: Maintenance

on:
  schedule:
    - cron: '23 5 * * 1'
  workflow_dispatch:

permissions:
  contents: read
  issues: write

jobs:
  drift:
    ${caller('baseline-maintenance.yml')}
`;

const update = (ecosystem, ignore = '') => `  - package-ecosystem: ${ecosystem}
    directory: /
    schedule:
      interval: weekly
    target-branch: dev
    commit-message:
      prefix: chore
      include: scope
${ignore}    groups:
      minor-and-patch:
        update-types: [minor, patch]
`;

const dependabot = (types) => `# Managed by baseline. Do not edit.
version: 2
updates:
${[
  update('github-actions', '    ignore:\n      - dependency-name: "PhillipAWells/baseline/*"\n'),
  ...types.map((type) => update({ node: 'npm', rust: 'cargo' }[type])),
].join('')}`;

describe('caller and Dependabot templates (15.2)', () => {
  for (const types of [[], ['node'], ['rust'], ['node', 'rust']]) {
    test(`renders for [${types}]`, () => {
      const files = templates(types);
      assert.equal(files.get('.github/workflows/ci.yml'), ci(types));
      assert.equal(files.get('.github/workflows/maintenance.yml'), maintenance);
      assert.equal(files.get('.github/dependabot.yml'), dependabot(types));
    });

    test(`no third-party uses: for [${types}]`, () => {
      for (const visibility of ['public', 'private']) {
        const uses = [...templates(types, visibility).values()]
          .flatMap((content) => content.split('\n'))
          .filter((line) => /(^|[\s{,-])uses\s*:/.test(line))
          .map((line) => line.trim());
        assert.deepEqual(uses, [caller('checks.yml'), caller('baseline-maintenance.yml')]);
      }
    });
  }
});
