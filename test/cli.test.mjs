import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { findShell, git } from '../scripts/lib/git.mjs';

const repo = fileURLToPath(new URL('..', import.meta.url));
const cli = join(repo, 'scripts/baseline.mjs');
// The long spelling, as the commands print it: TEMP may be a short 8.3 path.
const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), 'baseline-cli-')));
after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }));

// Isolate Git from the user's configuration and from any surrounding hook.
for (const key of Object.keys(process.env)) {
  if (key.startsWith('GIT_') || key === 'CARGO_FEATURES' || key === 'BASELINE_CHECK_ONLY') delete process.env[key];
}
writeFileSync(join(scratch, 'gitconfig'), '');
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: join(scratch, 'gitconfig'),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
});

// PATH under one key: Windows may call it "Path".
function envWithPath(path, extra = {}) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PATH'),
  );
  return { ...env, PATH: path, ...extra };
}

const unique = (prefix) => mkdtempSync(join(scratch, `${prefix}-`));
const read = (root, path) => readFileSync(join(root, path), 'utf8');

function write(root, files) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

function commitAll(root, message = 'test: change') {
  git(root, ['add', '--all']);
  git(root, ['commit', '--quiet', '--allow-empty', '-m', message]);
}

const head = (root, ref = 'HEAD') => git(root, ['rev-parse', ref]).stdout.trim();

// A source repository with the real manifest and shared files, tagged v0.1.0.
function createSource() {
  const source = unique('source');
  git(source, ['init', '--quiet', '--initial-branch=main']);
  cpSync(join(repo, 'manifest.json'), join(source, 'manifest.json'));
  cpSync(join(repo, 'shared'), join(source, 'shared'), { recursive: true });
  release(source, 'v0.1.0');
  return source;
}

function release(source, version, files = {}) {
  write(source, files);
  commitAll(source, 'feat: release');
  git(source, ['tag', version]);
}

function createProject(files = {}) {
  const project = unique('project');
  git(project, ['init', '--quiet', '--initial-branch=main']);
  write(project, files);
  return project;
}

function baseline(args, { env } = {}) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd: scratch,
    env: env ?? process.env,
    encoding: 'utf8',
  });
  assert.ifError(result.error);
  return result;
}

function succeeds(args, options) {
  const result = baseline(args, options);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result;
}

const init = (project, source, ...args) =>
  succeeds(['init', project, '--source', source, '--repo', 'owner/demo', '--visibility', 'public', ...args]);

// An initialized project committed on main, with a dev branch.
function adopted(source, ...args) {
  const project = createProject();
  init(project, source, ...args);
  fillPlaceholders(project);
  commitAll(project, 'chore: adopt baseline');
  git(project, ['branch', 'dev']);
  return project;
}

function statusOf(project, source, expected) {
  const result = baseline(['status', project, '--source', source, '--json']);
  assert.equal(result.status, expected, result.stdout + result.stderr);
  return JSON.parse(result.stdout);
}

function check(project, env = process.env) {
  const result = spawnSync(findShell(), ['scripts/check.sh'], {
    cwd: project,
    env,
    encoding: 'utf8',
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result;
}

// Replaces the placeholders of the seeds, as check.sh requires.
function fillPlaceholders(project) {
  for (const path of ['README.md', 'AGENTS.md']) {
    write(project, { [path]: read(project, path).replace(/^TODO: .*$/gm, 'Demo.') });
  }
}

// Stub tools that log their command line; STUB_FAIL names a line that exits 7.
function stubs(...names) {
  const directory = unique('bin');
  const log = join(directory, 'log').replaceAll('\\', '/');
  writeFileSync(log, '');
  for (const name of names) {
    write(directory, {
      [name]: `#!/bin/sh\nline="${name} $*"\nprintf '%s\\n' "$line" >>'${log}'\n[ "$line" != "\${STUB_FAIL:-}" ] || exit 7\n`,
    });
    chmodSync(join(directory, name), 0o755);
  }
  return {
    env: (extra) => envWithPath(`${directory}${delimiter}${process.env.PATH}`, extra),
    lines: () => readFileSync(log, 'utf8').split('\n').filter(Boolean),
  };
}

const worktreeOf = (project, version) =>
  join(dirname(project), '.worktrees', project.slice(dirname(project).length + 1), 'feature', `baseline-${version}`);
const branchExists = (project, name) =>
  git(project, ['rev-parse', '--verify', '--quiet', `refs/heads/${name}`], { allowFailure: true })
    .status === 0;

let source;
before(() => {
  source = createSource();
});

describe('command line', () => {
  test('help and usage errors', () => {
    const usage = succeeds(['--help']).stdout;
    assert.match(usage, /Usage:/);
    assert.match(usage, /\[--repo <owner\/name>\] \[--no-commit\]/);
    for (const args of [[], ['nope'], ['status'], ['status', scratch, '--nope'], ['status', 'missing-dir']]) {
      const result = baseline(args);
      assert.equal(result.status, 2, args.join(' '));
      assert.match(result.stderr, /^baseline: /);
    }
  });

  test('a source without a release tag exits 2', () => {
    const empty = createProject();
    commitAll(empty);
    const result = baseline(['status', createProject(), '--source', empty]);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /no release tag/);
  });
});

describe('init', () => {
  test('a project without types passes check.sh', () => {
    const project = createProject();
    const { stdout } = init(project, source);
    assert.match(stdout, /git config core\.hooksPath \.githooks/);
    assert.match(stdout, /Junie/);
    assert.match(stdout, /^Staged, to record the executable bit: \.githooks\/pre-push$/m);
    const unfilled = spawnSync(findShell(), ['scripts/check.sh'], { cwd: project, encoding: 'utf8' });
    assert.equal(unfilled.status, 1, unfilled.stdout + unfilled.stderr);
    assert.match(unfilled.stderr, /^FAIL: unfilled placeholder: README\.md: TODO: description\.$/m);
    assert.match(unfilled.stderr, /^FAIL: unfilled placeholder: AGENTS\.md: TODO: one-line description\.$/m);
    fillPlaceholders(project);
    check(project);
    assert.equal(statusOf(project, source, 0).version, 'v0.1.0');
    assert.match(read(project, '.github/workflows/release.yml'), /project-release\.yml@[0-9a-f]{40} # v0\.1\.0\n/);
    assert.match(git(project, ['ls-files', '--stage']).stdout, /^100755 \S+ 0\t\.githooks\/pre-push\n$/);
    assert.match(read(project, '.baseline.json'), /"repo": "owner\/demo"/);

    const ignored = (path) =>
      git(project, ['check-ignore', '--quiet', path], { allowFailure: true }).status === 0;
    assert.equal(ignored('.env'), true);
    assert.equal(ignored('.env.local'), true);
    assert.equal(ignored('.env.example'), false);
  });

  test('node and rust projects are checked with their tools', () => {
    const project = createProject({
      'package.json': JSON.stringify({
        name: '@pawells/demo',
        version: '1.0.0',
        license: 'MIT',
        funding: 'https://github.com/sponsors/PhillipAWells',
        repository: 'https://github.com/owner/demo',
        packageManager: 'yarn@4.0.0',
        scripts: { 'format:check': 'x', lint: 'x', build: 'x', test: 'x' },
      }),
    });
    init(project, source, '--type', 'rust', '--type', 'node');
    fillPlaceholders(project);
    const tools = stubs('yarn', 'cargo');
    check(project, tools.env());
    assert.match(read(project, '.github/workflows/release.yml'), /working-directory: \.\n      node: true\n      rust: true\n$/);
    assert.deepEqual(tools.lines(), [
      'yarn install --immutable',
      'yarn run format:check',
      'yarn run lint',
      'yarn run build',
      'yarn run test',
      'cargo fmt --all --check',
      'cargo clippy --workspace --all-targets --locked --all-features -- -D warnings',
      'cargo test --workspace --locked --all-features',
    ]);
  });

  test('keeps the content of an existing CLAUDE.md and AGENTS.md', () => {
    const project = createProject({
      'CLAUDE.md': '# Claude\n\nClaude line.\n',
      'AGENTS.md': '# Agents\r\n\r\nAgents line.\r\n',
    });
    init(project, source);
    assert.match(read(project, 'CLAUDE.md'), /^<!-- >>> baseline -->\n@AGENTS\.md\n<!-- <<< baseline -->\n\n# Claude\n\nClaude line\.\n$/);
    assert.match(read(project, 'AGENTS.md'), /<!-- <<< baseline -->\n\n# Agents\n\nAgents line\.\n$/);
    fillPlaceholders(project);
    check(project);
  });

  test('a conflict writes nothing; --force overwrites', () => {
    const project = createProject({ '.editorconfig': 'mine\n' });
    const args = ['init', project, '--source', source, '--repo', 'o/n', '--visibility', 'private'];
    const result = baseline(args);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /conflict: \.editorconfig/);
    assert.match(result.stdout, /^-mine$/m);
    assert.match(result.stdout, /^\+root = true$/m);
    assert.match(result.stderr, /nothing was written/);
    assert.equal(read(project, '.editorconfig'), 'mine\n');
    for (const path of ['.baseline.json', 'baseline.lock', 'AGENTS.md']) {
      assert.equal(existsSync(join(project, path)), false, path);
    }
    succeeds([...args, '--force']);
    assert.match(read(project, '.editorconfig'), /root = true/);
  });

  test("a project's own ci.yml is a conflict unless unmanaged", () => {
    const path = '.github/workflows/ci.yml';
    const project = createProject({ [path]: 'name: Mine\n' });
    const args = ['init', project, '--source', source, '--repo', 'o/n', '--visibility', 'public'];
    const result = baseline(args);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /conflict: \.github\/workflows\/ci\.yml/);
    assert.equal(read(project, path), 'name: Mine\n');
    assert.equal(existsSync(join(project, 'baseline.lock')), false);

    succeeds([...args, '--unmanaged', path]);
    assert.equal(read(project, path), 'name: Mine\n');
    assert.match(read(project, '.github/workflows/maintenance.yml'), /baseline-maintenance\.yml@[0-9a-f]{40} # v0\.1\.0\n/);
  });

  test('config: origin slug, existing file, rejections', () => {
    const project = createProject();
    git(project, ['remote', 'add', 'origin', 'git@github.com:some/thing.git']);
    const args = ['init', project, '--source', source, '--no-fetch'];
    assert.match(baseline(args).stderr, /--visibility is required/);
    succeeds([...args, '--visibility', 'public', '--unmanaged', 'cliff.toml']);
    assert.match(read(project, '.baseline.json'), /"repo": "some\/thing"/);
    assert.equal(existsSync(join(project, 'cliff.toml')), false);

    const again = baseline(args);
    assert.equal(again.status, 2);
    assert.match(again.stderr, /use sync/);

    rmSync(join(project, 'baseline.lock'));
    const rejected = baseline([...args, '--visibility', 'public']);
    assert.equal(rejected.status, 2);
    assert.match(rejected.stderr, /--visibility cannot be used/);
    succeeds(args);
  });

  test('requires the root of a working tree and a known version', () => {
    const project = createProject({ 'sub/file': 'x\n' });
    for (const args of [
      [join(project, 'sub')],
      [unique('plain')],
      [project, '--to', 'v9.9.9'],
      [project, '--to', 'v0.1.0-dev.1'],
    ]) {
      const result = baseline(['init', ...args, '--source', source, '--repo', 'o/n', '--visibility', 'public']);
      assert.equal(result.status, 2, result.stderr);
    }
  });
});

describe('symbolic links', () => {
  const args = (project) => [
    'init', project, '--source', source, '--repo', 'o/n', '--visibility', 'public', '--force',
  ];
  const refused = (result, path) => {
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /nothing was written: symbolic links/);
    assert.ok(result.stderr.includes(path), result.stderr);
  };
  const untouched = (project, ...paths) => {
    for (const path of paths) assert.equal(existsSync(join(project, path)), false, path);
  };
  // False where this user or file system cannot create the link.
  const link = (target, path, type) => {
    try {
      symlinkSync(target, path, type);
      return true;
    } catch (error) {
      if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) return false;
      throw error;
    }
  };

  for (const path of ['.editorconfig', 'LICENSE', '.baseline.json']) {
    test(`init refuses a dangling link at ${path}, also with --force`, (t) => {
      const project = createProject();
      const target = join(unique('outside'), 'target');
      if (!link(target, join(project, path), 'file')) return t.skip('cannot create symlinks');
      refused(baseline(args(project)), path);
      assert.equal(existsSync(target), false);
      untouched(project, 'AGENTS.md', 'baseline.lock');
    });
  }

  test('init refuses a managed directory that is a link or junction', (t) => {
    const project = createProject();
    const outside = unique('outside');
    const type = process.platform === 'win32' ? 'junction' : 'dir';
    if (!link(outside, join(project, 'docs'), type)) return t.skip('cannot create symlinks');
    refused(baseline(args(project)), 'docs/CONVENTIONS.md');
    untouched(outside, 'CONVENTIONS.md');
    untouched(project, 'AGENTS.md', '.baseline.json', 'baseline.lock');
  });

  // The index mode is set directly, so this runs where links cannot be created.
  test('sync refuses a tracked link, also with --force', () => {
    const releases = createSource();
    const project = adopted(releases);
    git(project, ['switch', '--quiet', '-c', 'feature/x']);
    git(project, ['config', 'core.symlinks', 'false']);
    write(project, { '.editorconfig': '../outside' });
    const blob = git(project, ['hash-object', '-w', '.editorconfig']).stdout.trim();
    git(project, ['update-index', '--cacheinfo', `120000,${blob},.editorconfig`]);
    git(project, ['commit', '--quiet', '-m', 'test: link']);
    release(releases, 'v0.2.0', { 'shared/common/editorconfig': 'root = true\n' });

    const before = head(project);
    const lock = read(project, 'baseline.lock');
    const result = baseline(['sync', project, '--source', releases, '--in-place', '--force']);
    refused(result, '.editorconfig');
    assert.doesNotMatch(result.stdout, /outside/);
    assert.equal(read(project, '.editorconfig'), '../outside');
    assert.equal(read(project, 'baseline.lock'), lock);
    assert.equal(head(project), before);
    assert.equal(git(project, ['status', '--porcelain']).stdout, '');
  });
});

describe('status', () => {
  test('not adopted', () => {
    assert.deepEqual(statusOf(createProject(), source, 5), {
      version: null,
      latest: 'v0.1.0',
      states: ['not-adopted'],
      modified: [],
      stale: [],
      unmanaged: [],
    });
  });

  test('modified, stale, unmanaged and tag mismatch', () => {
    const project = adopted(source);
    write(project, { '.editorconfig': 'mine\n' });
    assert.deepEqual(statusOf(project, source, 4).modified, ['.editorconfig']);

    const config = JSON.parse(read(project, '.baseline.json'));
    write(project, { '.baseline.json': JSON.stringify({ ...config, unmanaged: ['.editorconfig'] }) });
    const unmanaged = statusOf(project, source, 4);
    assert.deepEqual(unmanaged.states, ['stale']);
    assert.deepEqual(unmanaged.modified, []);
    assert.deepEqual(unmanaged.stale, ['.editorconfig']);
    assert.deepEqual(unmanaged.unmanaged, ['.editorconfig']);

    write(project, {
      'baseline.lock': read(project, 'baseline.lock').replace(/^commit .*/m, `commit ${'0'.repeat(40)}`),
    });
    assert.deepEqual(statusOf(project, source, 4).stale, ['baseline.lock']);
  });

  const setOrigin = (project, url) => {
    const has = git(project, ['remote'], { allowFailure: true }).stdout.includes('origin');
    git(project, has ? ['remote', 'set-url', 'origin', url] : ['remote', 'add', 'origin', url]);
  };

  test('renamed: a GitHub origin other than repo, ignoring case', () => {
    const project = adopted(source);
    const forms = [
      (slug) => `https://github.com/${slug}`,
      (slug) => `https://github.com/${slug}.git`,
      (slug) => `git@github.com:${slug}.git`,
      (slug) => `ssh://git@github.com/${slug}.git`,
    ];
    for (const form of forms) {
      setOrigin(project, form('Owner/DEMO'));
      assert.deepEqual(statusOf(project, source, 0).states, [], form('Owner/DEMO'));
      setOrigin(project, form('other/demo'));
      assert.deepEqual(statusOf(project, source, 4).states, ['renamed'], form('other/demo'));
    }
    const result = baseline(['status', project, '--source', source]);
    assert.equal(result.status, 4);
    assert.match(
      result.stdout,
      /^renamed: \.baseline\.json has owner\/demo, origin is other\/demo; run sync --repo other\/demo$/m,
    );

    for (const url of ['https://example.invalid/other/demo.git', join(scratch, 'elsewhere')]) {
      setOrigin(project, url);
      assert.deepEqual(statusOf(project, source, 0).states, [], url);
    }
  });

  test('renamed never prints the credentials of an origin URL, and wins over behind', () => {
    const releases = createSource();
    const project = adopted(releases);
    release(releases, 'v0.2.0');
    for (const url of [
      'https://someone:s3cr3t@github.com/other/demo.git',
      'https://s3cr3t@github.com/other/demo',
      'ssh://s3cr3t@github.com:22/other/demo.git',
    ]) {
      setOrigin(project, url);
      assert.deepEqual(statusOf(project, releases, 4).states, ['behind', 'renamed'], url);
      for (const extra of [[], ['--json']]) {
        const result = baseline(['status', project, '--source', releases, ...extra]);
        assert.doesNotMatch(result.stdout + result.stderr, /s3cr3t/);
      }
    }
  });

  test('invalid lock exits 2', () => {
    const project = adopted(source);
    write(project, { 'baseline.lock': 'nonsense\n' });
    assert.equal(baseline(['status', project, '--source', source]).status, 2);
  });
});

describe('sync', () => {
  let releases;
  before(() => {
    releases = createSource();
  });

  // Each test releases on top of the same source, so versions only grow.
  let minor = 1;
  const next = (files) => {
    minor += 1;
    release(releases, `v0.${minor}.0`, files);
    return `v0.${minor}.0`;
  };
  const editorconfig = (line) => ({ 'shared/common/editorconfig': `root = true\n# ${line}\n` });
  const sync = (project, ...args) => ['sync', project, '--source', releases, ...args];

  test('commits the new release on a work branch; status goes from behind to current', () => {
    const project = adopted(releases);
    const version = next(editorconfig('two'));
    assert.deepEqual(statusOf(project, releases, 3).states, ['behind']);

    const { stdout } = succeeds(sync(project));
    const tree = worktreeOf(project, version);
    const branch = `feature/baseline-${version}`;
    assert.match(stdout, /merge --no-ff/);
    assert.match(stdout, /worktree remove/);
    assert.equal(git(tree, ['log', '-1', '--format=%s']).stdout.trim(), `chore(baseline): sync ${version}`);
    assert.equal(git(tree, ['status', '--porcelain']).stdout, '');
    assert.match(read(tree, '.editorconfig'), /# two/);
    assert.equal(head(project, `${branch}~1`), head(project, 'dev'));
    statusOf(tree, releases, 0);

    assert.match(baseline(sync(project)).stderr, /already exists/);
  });

  test('current: removes the worktree and branch it created', () => {
    const project = adopted(releases);
    const { version } = statusOf(project, releases, 0);
    const before = head(project, 'dev');
    assert.match(succeeds(sync(project)).stdout, /nothing to do/);
    assert.equal(existsSync(worktreeOf(project, version)), false);
    assert.equal(branchExists(project, `feature/baseline-${version}`), false);
    assert.equal(head(project, 'dev'), before);
  });

  test('conflict removes the worktree; --force overwrites; --to rolls back', () => {
    const project = adopted(releases);
    const old = statusOf(project, releases, 0).version;
    git(project, ['switch', '--quiet', 'dev']);
    write(project, { '.editorconfig': 'mine\n' });
    commitAll(project);
    const version = next(editorconfig('conflict'));
    const root = unique('trees');

    const result = baseline(sync(project, '--worktree-root', root));
    assert.equal(result.status, 1);
    assert.match(result.stdout, /conflict: \.editorconfig/);
    assert.equal(branchExists(project, `feature/baseline-${version}`), false);
    assert.doesNotMatch(git(project, ['worktree', 'list']).stdout, /baseline-v/);

    git(project, ['switch', '--quiet', '-c', 'feature/x']);
    succeeds(sync(project, '--in-place', '--force'));
    assert.match(read(project, '.editorconfig'), /# conflict/);
    succeeds(sync(project, '--in-place', '--to', old));
    assert.equal(statusOf(project, releases, 3).version, old);
  });

  test("a project's own ci.yml is a conflict when a release starts to manage it", () => {
    // Adopted from a release without ci.yml.
    const older = createSource();
    const manifest = read(older, 'manifest.json');
    const { files } = JSON.parse(manifest);
    const path = '.github/workflows/ci.yml';
    release(older, 'v0.2.0', {
      'manifest.json': JSON.stringify({ schema: 1, files: files.filter((entry) => entry.dest !== path) }),
    });
    const project = adopted(older);
    git(project, ['switch', '--quiet', '-c', 'feature/x']);
    write(project, { [path]: 'name: Mine\n' });
    commitAll(project);
    release(older, 'v0.3.0', { 'manifest.json': manifest });

    const before = head(project);
    const result = baseline(['sync', project, '--source', older, '--in-place']);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /conflict: \.github\/workflows\/ci\.yml/);
    assert.equal(read(project, path), 'name: Mine\n');
    assert.equal(head(project), before);
    assert.equal(git(project, ['status', '--porcelain']).stdout, '');
  });

  test('--in-place needs a clean work branch', () => {
    const project = adopted(releases);
    assert.match(baseline(sync(project, '--in-place')).stderr, /other than main or dev/);
    git(project, ['switch', '--quiet', '-c', 'feature/x']);
    write(project, { 'new-file': 'x\n' });
    assert.match(baseline(sync(project, '--in-place')).stderr, /clean working tree/);
  });

  test('removed files are deleted; malformed blocks in them are kept even with --force', () => {
    const project = adopted(releases);
    git(project, ['switch', '--quiet', '-c', 'feature/x']);
    const manifest = JSON.parse(read(releases, 'manifest.json'));
    const without = manifest.files.filter((entry) => !['GEMINI.md', 'cliff.toml'].includes(entry.dest));
    const version = next({ 'manifest.json': JSON.stringify({ schema: 1, files: without }) });

    write(project, { 'GEMINI.md': '<!-- >>> baseline -->\nmine\n' });
    commitAll(project);
    const before = head(project);
    const result = baseline(sync(project, '--in-place', '--force'));
    assert.equal(result.status, 1);
    assert.match(result.stderr, /--force does not override/);
    assert.equal(read(project, 'GEMINI.md'), '<!-- >>> baseline -->\nmine\n');
    assert.equal(existsSync(join(project, 'cliff.toml')), true);
    assert.equal(head(project), before);

    write(project, { 'GEMINI.md': '<!-- >>> baseline -->\n@AGENTS.md\n<!-- <<< baseline -->\n' });
    commitAll(project);
    succeeds(sync(project, '--in-place'));
    assert.equal(existsSync(join(project, 'GEMINI.md')), false);
    assert.equal(existsSync(join(project, 'cliff.toml')), false);
    assert.equal(git(project, ['status', '--porcelain']).stdout, '');
    assert.equal(statusOf(project, releases, 0).version, version);
    release(releases, `v0.${(minor += 1)}.0`, { 'manifest.json': JSON.stringify(manifest) });
  });

  test('a failed check leaves the changes uncommitted', () => {
    const project = adopted(releases);
    git(project, ['switch', '--quiet', '-c', 'feature/x']);
    write(project, { 'scripts/check.project.sh': 'exit 1\n' });
    commitAll(project);
    const before = head(project);
    next(editorconfig('failing'));
    const result = baseline(sync(project, '--in-place'));
    assert.equal(result.status, 1);
    assert.match(result.stderr, /left uncommitted in /);
    assert.equal(head(project), before);
    assert.match(git(project, ['diff', '--cached', '--name-only']).stdout, /\.editorconfig/);
  });

  test('refuses when origin/dev is ahead of dev', () => {
    const project = adopted(releases);
    const upstream = unique('upstream');
    git(upstream, ['clone', '--quiet', '--bare', project, '.']);
    git(project, ['remote', 'add', 'origin', upstream]);
    git(project, ['switch', '--quiet', '-c', 'feature/x', 'dev']);
    commitAll(project);
    git(project, ['push', '--quiet', 'origin', 'feature/x:dev']);
    next(editorconfig('ahead'));
    const result = baseline(sync(project));
    assert.equal(result.status, 1);
    assert.match(result.stderr, /origin\/dev/);
  });

  // A public project on the current release, so that only `repo` can change.
  const slugOf = (tree) => JSON.parse(read(tree, '.baseline.json')).repo;

  test('--repo changes the repository at the current version and renders the templates', () => {
    const own = createSource();
    const project = adopted(own);
    const tree = worktreeOf(project, 'v0.1.0');

    assert.match(succeeds(['sync', project, '--source', own, '--repo', 'owner/demo']).stdout, /nothing to do/);
    assert.equal(existsSync(tree), false);
    const invalid = baseline(['sync', project, '--source', own, '--repo', 'https://s3cr3t@github.com/o/n']);
    assert.equal(invalid.status, 2);
    assert.match(invalid.stderr, /"repo" must be/);
    assert.doesNotMatch(invalid.stdout + invalid.stderr, /s3cr3t/);
    assert.equal(branchExists(project, 'feature/baseline-v0.1.0'), false);

    succeeds(['sync', project, '--source', own, '--repo', 'new-owner/renamed']);
    assert.equal(slugOf(tree), 'new-owner/renamed');
    assert.match(read(tree, 'SECURITY.md'), /new-owner\/renamed/);
    assert.equal(git(tree, ['status', '--porcelain']).stdout, '');
    assert.equal(git(tree, ['log', '-1', '--format=%s']).stdout.trim(), 'chore(baseline): sync v0.1.0');
    assert.match(git(tree, ['show', '--name-only', '--format=']).stdout, /^\.baseline\.json$/m);
    statusOf(tree, own, 0);
  });

  test('--no-commit stages the changes and runs neither the check nor the commit', () => {
    const own = createSource();
    const project = adopted(own);
    git(project, ['switch', '--quiet', 'dev']);
    write(project, { 'scripts/check.project.sh': 'exit 1\n' });
    commitAll(project);
    const before = head(project, 'dev');
    const tree = worktreeOf(project, 'v0.1.0');

    const args = ['sync', project, '--source', own, '--repo', 'owner/renamed', '--no-commit'];
    const { stdout } = succeeds(args);
    assert.ok(stdout.includes(tree), stdout);
    for (const part of [/not committed/, /sh scripts\/check\.sh/, /commit -m "chore\(baseline\): sync v0\.1\.0"/, /merge --no-ff/, /worktree remove/]) {
      assert.match(stdout, part);
    }
    assert.equal(head(tree), before);
    assert.equal(slugOf(tree), 'owner/renamed');
    const staged = git(tree, ['diff', '--cached', '--name-only']).stdout;
    assert.match(staged, /^\.baseline\.json$/m);
    assert.match(staged, /^SECURITY\.md$/m);
    assert.equal(git(tree, ['diff', '--name-only']).stdout, '');
  });

  test('--no-commit with nothing to change removes the worktree', () => {
    const own = createSource();
    const project = adopted(own);
    assert.match(succeeds(['sync', project, '--source', own, '--no-commit']).stdout, /nothing to do/);
    assert.equal(existsSync(worktreeOf(project, 'v0.1.0')), false);
    assert.equal(branchExists(project, 'feature/baseline-v0.1.0'), false);
  });

  test('a renamed project is named, also when a version is applied', () => {
    const own = createSource();
    const project = adopted(own);
    git(project, ['remote', 'add', 'origin', 'https://s3cr3t@github.com/other/demo.git']);
    const line = /^renamed: \.baseline\.json has owner\/demo, origin is other\/demo; run sync --repo other\/demo$/m;
    const args = ['sync', project, '--source', own, '--no-fetch'];

    const current = succeeds(args);
    assert.match(current.stdout, line);
    assert.match(current.stdout, /nothing to do/);

    release(own, 'v0.2.0', { 'shared/common/editorconfig': 'root = true\n# renamed\n' });
    const applied = succeeds(args);
    assert.match(applied.stdout, line);
    assert.match(applied.stdout, /Committed on/);
    assert.equal(slugOf(worktreeOf(project, 'v0.2.0')), 'owner/demo');
    for (const { stdout, stderr } of [current, applied]) assert.doesNotMatch(stdout + stderr, /s3cr3t/);

    git(project, ['switch', '--quiet', '-c', 'feature/x']);
    const fixed = succeeds([...args, '--in-place', '--repo', 'other/demo']);
    assert.doesNotMatch(fixed.stdout, /^renamed:/m);
  });

  test('requires an adopted project', () => {
    const result = baseline(sync(createProject()));
    assert.equal(result.status, 2);
    assert.match(result.stderr, /use init/);
  });

  test('works from PowerShell without sh on PATH', { skip: process.platform !== 'win32' }, () => {
    const project = adopted(releases);
    const version = next(editorconfig('powershell'));
    const path = process.env.PATH.split(delimiter)
      .filter((directory) => directory && !statSync(join(directory, 'sh.exe'), { throwIfNoEntry: false }))
      .join(delimiter);
    const quote = (text) => `'${text.replaceAll("'", "''")}'`;
    const args = [cli, ...sync(project)].map(quote).join(' ');
    const script = [
      'if (Get-Command sh -ErrorAction SilentlyContinue) { exit 99 }',
      `& ${quote(process.execPath)} ${args}`,
      'exit $LASTEXITCODE',
    ].join('; ');
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: envWithPath(path),
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /OK: \d+ files checked/);
    assert.equal(
      git(worktreeOf(project, version), ['log', '-1', '--format=%s']).stdout.trim(),
      `chore(baseline): sync ${version}`,
    );
  });
});
