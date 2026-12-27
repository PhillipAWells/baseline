import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { checkGitDeps, parseGitDeps } from '../scripts/lib/git-deps.mjs';
import { git } from '../scripts/lib/git.mjs';

const root = mkdtempSync(join(tmpdir(), 'baseline-deps-'));

// Isolate Git from the user's configuration and from any surrounding hook.
for (const key of Object.keys(process.env)) {
  if (key.startsWith('GIT_')) delete process.env[key];
}
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: join(root, 'gitconfig'),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
});
writeFileSync(join(root, 'gitconfig'), '');

after(() => rmSync(root, { recursive: true, force: true }));

const url = (name) => `https://github.com/acme/${name}`;
const inline = (name, tag) => `${name} = { git = "${url(name)}", tag = "${tag}" }\n`;

function write(directory, path, content) {
  mkdirSync(dirname(join(directory, path)), { recursive: true });
  writeFileSync(join(directory, path), content);
}

function repository(name) {
  const directory = join(root, name);
  mkdirSync(directory, { recursive: true });
  git(directory, ['init', '--quiet']);
  return directory;
}

describe('parseGitDeps', () => {
  const parse = (text) => parseGitDeps(text, 'acme');
  const dep = (name, tag = 'v1.0.0') => ({ name, repo: `acme/${name}`, tag });

  test('reads inline tables in every dependency table', () => {
    const text = [
      '[dependencies]',
      inline('a', 'v1.0.0'),
      '[dev-dependencies]',
      inline('b', 'v1.0.0'),
      '[build-dependencies]',
      inline('c', 'v1.0.0'),
      '[workspace.dependencies]',
      inline('d', 'v1.0.0'),
      "[target.'cfg(windows)'.dependencies]",
      inline('e', 'v1.0.0'),
    ].join('\n');
    assert.deepEqual(parse(text), ['a', 'b', 'c', 'd', 'e'].map((name) => dep(name)));
  });

  test('reads the table form, dotted keys and literal strings', () => {
    const text = `
[dependencies.a]
git = "${url('a')}.git"
tag = "v1.0.0"

[workspace.dependencies.b]
tag = 'v1.0.0'
git = '${url('b')}'

[dependencies]
c.git = "${url('c')}"
c.tag = "v1.0.0"
`;
    assert.deepEqual(parse(text), [dep('a'), dep('b'), dep('c')]);
  });

  test('reads values spread over lines, with CRLF', () => {
    const text = `[dependencies]
a = { git = "${url('a')}", features = [
  "x", # trailing ]
  "y",
], tag = "v1.0.0" }
`.replaceAll('\n', '\r\n');
    assert.deepEqual(parse(text), [dep('a')]);
  });

  test('keeps the manifest key as the name and the repository from the URL', () => {
    const text = `[dependencies]\nalias = { package = "real", git = "${url('lib')}", tag = "v2" }\n`;
    assert.deepEqual(parse(text), [{ name: 'alias', repo: 'acme/lib', tag: 'v2' }]);
  });

  test('compares the owner ignoring case and skips other owners and hosts', () => {
    const text = `[dependencies]
a = { git = "https://github.com/ACME/a", tag = "v1.0.0" }
b = { git = "https://github.com/other/b", tag = "v1.0.0" }
c = { git = "https://example.invalid/acme/c", tag = "v1.0.0" }
`;
    assert.deepEqual(parse(text), [{ name: 'a', repo: 'ACME/a', tag: 'v1.0.0' }]);
  });

  test('ignores comments, rev and branch pins, and other tables', () => {
    const text = `[package]
description = """
[dependencies]
${inline('text', 'v1.0.0')}"""

[package.metadata.x]
${inline('meta', 'v1.0.0')}
[dependencies] # ${inline('header', 'v1.0.0')}
# ${inline('commented', 'v1.0.0')}
rev = { git = "${url('rev')}", rev = "abc123" }
branch = { git = "${url('branch')}", branch = "main" }
plain = "1.0" # tag = "v1.0.0"
${inline('kept', 'v1.0.0')}`;
    assert.deepEqual(parse(text), [dep('kept')]);
  });
});

describe('checkGitDeps', () => {
  let project;

  before(() => {
    project = repository('project');
    write(
      project,
      'Cargo.toml',
      `[workspace.dependencies]\n${inline('old', 'v1.2.0')}${inline('current', 'v1.10.0')}`,
    );
    write(
      project,
      'crates/x/Cargo.toml',
      `[dependencies]\n${inline('old', 'v1.10.0')}${inline('hidden', 'v1.0.0')}${inline('pre', 'v1.10.0-dev.1')}`,
    );
    git(project, ['add', 'Cargo.toml', 'crates/x/Cargo.toml']);
    write(project, 'untracked/Cargo.toml', `[dependencies]\n${inline('untracked', 'v0.1.0')}`);
  });

  test('reports outdated and unreadable dependencies of tracked manifests', () => {
    const asked = [];
    const listTags = (address) => {
      asked.push(address);
      return address === url('hidden') ? null : ['v1.2.0', 'v1.10.0', 'v2.0.0-dev.1', 'nightly'];
    };
    assert.deepEqual(checkGitDeps(project, 'acme', { listTags }), {
      outdated: [
        { file: 'Cargo.toml', name: 'old', repo: 'acme/old', tag: 'v1.2.0', latest: 'v1.10.0' },
        {
          file: 'crates/x/Cargo.toml',
          name: 'pre',
          repo: 'acme/pre',
          tag: 'v1.10.0-dev.1',
          latest: 'v1.10.0',
        },
      ],
      unchecked: [{ file: 'crates/x/Cargo.toml', name: 'hidden', repo: 'acme/hidden' }],
    });
    assert.deepEqual(asked, ['old', 'current', 'hidden', 'pre'].map(url));
  });

  test('lists tags with git by default', () => {
    // Rewrites the GitHub URLs to local repositories, so nothing uses the network.
    const remotes = join(root, 'remotes');
    const remote = repository(join('remotes', 'lib'));
    git(remote, ['commit', '--quiet', '--allow-empty', '-m', 'initial']);
    git(remote, ['tag', 'v1.0.0']);
    git(remote, ['tag', '-a', 'v1.1.0', '-m', 'v1.1.0']);
    writeFileSync(
      join(root, 'gitconfig'),
      `[url "${pathToFileURL(remotes).href}/"]\n\tinsteadOf = https://github.com/acme/\n`,
    );
    const consumer = repository('consumer');
    write(consumer, 'Cargo.toml', `[dependencies]\n${inline('lib', 'v1.0.0')}${inline('gone', 'v1.0.0')}`);
    git(consumer, ['add', 'Cargo.toml']);

    assert.deepEqual(checkGitDeps(consumer, 'acme'), {
      outdated: [{ file: 'Cargo.toml', name: 'lib', repo: 'acme/lib', tag: 'v1.0.0', latest: 'v1.1.0' }],
      unchecked: [{ file: 'Cargo.toml', name: 'gone', repo: 'acme/gone' }],
    });
  });
});
