import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';

import {
  cargoVersions,
  isInside,
  isPublishable,
  namesRepository,
  publishProblems,
  readPackages,
  versionProblems,
} from '../shared/node/scripts/packages.mjs';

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

  // A project beside a package that is not valid JSON, so reading it would show.
  function beside(workspaces) {
    const parent = project({
      'outside/package.json': '{',
      'root/package.json': { workspaces },
      'root/packages/a/package.json': {},
    });
    return { root: join(parent, 'root'), outside: join(parent, 'outside') };
  }

  it('reports patterns that could leave the project and reads nothing through them', () => {
    const { outside } = beside([]);
    const patterns = [
      '../outside', '..', '../*', 'packages/../../outside', 'packages/*/../../../outside',
      outside, outside.replaceAll('\\', '/'), '/outside', 'C:/outside', 'C:outside',
      '//server/share', '\\\\server\\share', '..\\outside', 'packages\\a',
    ];
    const { root } = beside([...patterns, 'packages/*']);
    const { packages, problems } = readPackages(root);
    assert.deepEqual(files(packages), ['package.json', 'packages/a/package.json']);
    assert.deepEqual(
      problems,
      // A pattern is reported once: without backslashes to replace, `outside` is listed twice.
      [...new Set(patterns)].map((pattern) => ({ file: 'package.json', field: `workspaces: unsupported pattern ${pattern}` })),
    );
  });

  // A junction on Windows, which needs no privilege. False where the OS refuses.
  function link(target, path, type = 'junction') {
    try {
      symlinkSync(target, path, type);
      return true;
    } catch (error) {
      if (error.code === 'EPERM' || error.code === 'EACCES') return false;
      throw error;
    }
  }

  it('does not enter a linked directory that resolves outside the project', (t) => {
    const { root, outside } = beside(['packages/*', 'out', 'out/*']);
    if (!link(outside, join(root, 'out')) || !link(outside, join(root, 'packages', 'b'))) {
      return t.skip('cannot create links');
    }
    const { packages, problems } = readPackages(root);
    assert.deepEqual(files(packages), ['package.json', 'packages/a/package.json']);
    assert.deepEqual(problems, [
      { file: 'package.json', field: 'workspaces: out is outside the project' },
      { file: 'package.json', field: 'workspaces: packages/b is outside the project' },
    ]);
    assert.equal(isInside(root, join(root, 'out', 'package.json')), false);
    assert.equal(isInside(root, join(root, 'packages', 'a')), true);
  });

  it('accepts links that stay inside, also below a linked project', (t) => {
    const root = project({ 'package.json': { workspaces: ['links/*'] }, 'real/a/package.json': {} });
    const alias = join(mkdtempSync(join(scratch, 'l-')), 'alias');
    mkdirSync(join(root, 'links'));
    if (!link(join(root, 'real', 'a'), join(root, 'links', 'a')) || !link(root, alias)) {
      return t.skip('cannot create links');
    }
    for (const path of [root, alias]) {
      const { packages, problems } = readPackages(path);
      assert.deepEqual(problems, []);
      assert.deepEqual(files(packages), ['package.json', 'links/a/package.json']);
    }
  });

  it('does not read a package.json linked from outside', (t) => {
    const { root, outside } = beside(['packages/*']);
    mkdirSync(join(root, 'packages', 'b'));
    if (!link(join(outside, 'package.json'), join(root, 'packages', 'b', 'package.json'), 'file')) {
      return t.skip('cannot create file links');
    }
    assert.deepEqual(readPackages(root).problems, [{ file: 'packages/b/package.json', field: 'outside the project' }]);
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

describe('cargoVersions with another spelling of the root', () => {
  // A link here; on Windows a short 8.3 name does the same.
  it('names a member relative to the root, however either is spelled', (t) => {
    const real = project({ 'Cargo.toml': '' });
    const alias = join(mkdtempSync(join(scratch, 'c-')), 'alias');
    try {
      symlinkSync(real, alias, 'junction');
    } catch (error) {
      if (error.code !== 'EPERM' && error.code !== 'EACCES') throw error;
      return t.skip('links cannot be created');
    }
    for (const [root, path] of [[alias, real], [real, alias]]) {
      // Also a member that is not there.
      for (const file of ['Cargo.toml', 'crates/none/Cargo.toml']) {
        const member = { id: 'a', version: '1.0.0', manifest_path: join(path, file) };
        const text = JSON.stringify({ workspace_members: ['a'], packages: [member] });
        assert.deepEqual(cargoVersions(text, root), [{ file, version: '1.0.0' }]);
      }
    }
  });
});

describe('cargoVersions with other JSON', () => {
  it('throws for anything but cargo metadata output', () => {
    for (const value of [null, [], {}, { packages: [] }, { workspace_members: [] }, { packages: 1, workspace_members: [] },
      { packages: [null], workspace_members: [] }, { packages: [{ id: 'a' }], workspace_members: ['a'] }]) {
      assert.throws(() => cargoVersions(JSON.stringify(value), scratch), /not the output of cargo metadata/);
    }
  });
});

describe('namesRepository', () => {
  it('matches the whole slug on github.com', () => {
    assert.ok(namesRepository('git+https://github.com/Owner/Name.git', 'Owner/Name'));
    assert.ok(namesRepository('git+https://GitHub.com/Owner/Name', 'owner/name', { ignoreCase: true }));
    assert.ok(!namesRepository('https://github.com/Owner/Name', 'owner/name'));
    assert.ok(!namesRepository('https://github.com/owner/name-fork', 'owner/name'));
    assert.ok(!namesRepository(undefined, 'owner/name'));
  });
});

describe('publishProblems', () => {
  it('leaves private packages alone and allows only access', () => {
    const packages = [
      { file: 'package.json', pkg: { private: true, publishConfig: { registry: 'x' } } },
      { file: 'a/package.json', pkg: { name: '@pawells/a', publishConfig: { access: 'public' } } },
    ];
    assert.deepEqual(publishProblems(packages, 'public'), []);
    assert.deepEqual(publishProblems(packages, 'private'), [
      { file: 'a/package.json', field: 'publishConfig.access must be restricted' },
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
