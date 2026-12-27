import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';

import { cargoVersions, isPublishable, readPackages, versionProblems } from '../shared/node/scripts/packages.mjs';

const scratch = mkdtempSync(join(tmpdir(), 'baseline-packages-'));
after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }));

function project(files) {
  const root = mkdtempSync(join(scratch, 'p-'));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), typeof content === 'string' ? content : JSON.stringify(content));
  }
  return root;
}

const files = (packages) => packages.map(({ file }) => file);

describe('readPackages', () => {
  it('lists the root first, then the workspaces in order, private ones included', () => {
    const root = project({
      'package.json': { private: true, workspaces: ['tools/cli/', './packages/*', 'missing/*', 'packages/a', '.'] },
      'packages/b/package.json': { private: true },
      'packages/a/package.json': { name: 'a' },
      'packages/notes/README.md': 'x\n',
      'packages/.hidden/package.json': {},
      'packages/node_modules/package.json': {},
      'tools/cli/package.json': { name: 'cli' },
    });
    const { packages, problems } = readPackages(root);
    assert.deepEqual(problems, []);
    assert.deepEqual(files(packages), [
      'package.json',
      'packages/a/package.json',
      'packages/b/package.json',
      'tools/cli/package.json',
    ]);
    assert.deepEqual(packages[1].pkg, { name: 'a' });
  });

  it('accepts the object form of workspaces and nested wildcards', () => {
    const root = project({
      'package.json': { workspaces: { packages: ['*/*'] } },
      'x/a/package.json': {},
    });
    assert.deepEqual(files(readPackages(root).packages), ['package.json', 'x/a/package.json']);
  });

  it('reports unsupported patterns and keeps the others', () => {
    const unsupported = ['packages/**', '!packages/a', 'packages/{a,b}', 'packages/pkg-*'];
    const root = project({
      'package.json': { workspaces: [...unsupported, 'packages/*'] },
      'packages/a/package.json': {},
    });
    const { packages, problems } = readPackages(root);
    assert.deepEqual(files(packages), ['package.json', 'packages/a/package.json']);
    assert.deepEqual(
      problems,
      unsupported.map((pattern) => ({ file: 'package.json', field: `workspaces: unsupported pattern ${pattern}` })),
    );
  });

  it('reports a bad workspaces field and missing or invalid files', () => {
    const problems = (content) => readPackages(project(content)).problems;
    assert.deepEqual(problems({}), [{ file: 'package.json', field: 'missing' }]);
    assert.deepEqual(problems({ 'package.json': '{' }), [{ file: 'package.json', field: 'invalid JSON' }]);
    assert.deepEqual(problems({ 'package.json': { workspaces: 'packages/*' } }), [
      { file: 'package.json', field: 'workspaces' },
    ]);
    assert.deepEqual(problems({ 'package.json': { workspaces: ['w'] }, 'w/package.json': 'null' }), [
      { file: 'w/package.json', field: 'invalid JSON' },
    ]);
  });
});

describe('isPublishable', () => {
  it('is false only for private: true', () => {
    assert.equal(isPublishable({}), true);
    assert.equal(isPublishable({ private: false }), true);
    assert.equal(isPublishable({ private: true }), false);
  });
});

describe('cargoVersions', () => {
  it('returns the workspace members relative to the root', () => {
    const root = join(scratch, 'cargo');
    const member = (id, path, version) => ({ id, version, manifest_path: join(root, path, 'Cargo.toml') });
    const text = JSON.stringify({
      packages: [member('a', '', '1.0.0'), member('b', 'crates/b', '1.1.0'), member('dep', 'dep', '9.0.0')],
      workspace_members: ['a', 'b'],
    });
    assert.deepEqual(cargoVersions(text, root), [
      { file: 'Cargo.toml', version: '1.0.0' },
      { file: 'crates/b/Cargo.toml', version: '1.1.0' },
    ]);
  });
});

describe('versionProblems', () => {
  const entry = (file, pkg) => ({ file, pkg });

  it('accepts equal versions and ignores private workspaces', () => {
    const packages = [
      entry('package.json', { private: true }),
      entry('a/package.json', { version: '1.0.0' }),
      entry('b/package.json', { private: true, version: '2.0.0' }),
      entry('c/package.json', { private: true }),
    ];
    assert.deepEqual(versionProblems(packages, [{ file: 'Cargo.toml', version: '1.0.0' }]), []);
    assert.deepEqual(versionProblems([], []), []);
  });

  it('requires a version in every publishable package', () => {
    const packages = [
      entry('package.json', { private: true }),
      entry('a/package.json', {}),
      entry('b/package.json', { version: '1.0.0' }),
    ];
    assert.deepEqual(versionProblems(packages, []), [{ file: 'a/package.json', field: 'version' }]);
  });

  it('compares the private root and Cargo members with the first version', () => {
    const packages = [
      entry('package.json', { private: true, version: '1.0.0' }),
      entry('a/package.json', { version: '1.1.0' }),
    ];
    const cargo = [
      { file: 'Cargo.toml', version: '1.0.0' },
      { file: 'b/Cargo.toml', version: '0.1.0' },
    ];
    assert.deepEqual(versionProblems(packages, cargo), [
      { file: 'a/package.json', field: 'version 1.1.0, expected 1.0.0' },
      { file: 'b/Cargo.toml', field: 'version 0.1.0, expected 1.0.0' },
    ]);
  });
});
