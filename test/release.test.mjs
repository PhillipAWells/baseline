import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { pack, parseTag, stamp, verify } from '../scripts/lib/release.mjs';

const CLI = fileURLToPath(new URL('../scripts/release.mjs', import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'baseline-release-'));
after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }));

// Git must not read the user's or the machine's configuration. The environment
// of this process is set, because the library runs Git itself.
const gitConfig = join(scratch, 'gitconfig');
writeFileSync(gitConfig, '');
for (const key of Object.keys(process.env)) {
  if (/^GIT_/i.test(key)) delete process.env[key];
}
delete process.env.GITHUB_OUTPUT;
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: gitConfig,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
});

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

function write(root, files) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  }
  return root;
}

const readJson = (root, path) => JSON.parse(readFileSync(join(root, path), 'utf8'));

const REPO = 'Owner/Name';
const config = (visibility = 'public', types = ['node']) => ({ repo: REPO, types, visibility });
const manifest = (name, extra = {}) => ({
  name,
  version: '1.2.0',
  repository: { type: 'git', url: `git+https://github.com/${REPO}.git` },
  ...extra,
});

/** A committed project whose HEAD is origin/main and origin/dev. */
function project(files = {}) {
  const root = mkdtempSync(join(scratch, 'p-'));
  write(root, { '.baseline.json': config(), 'package.json': manifest('@pawells/a'), ...files });
  git(root, 'init', '--quiet');
  git(root, 'add', '--', '.');
  git(root, 'commit', '--quiet', '-m', 'chore: init');
  for (const branch of ['main', 'dev']) git(root, 'update-ref', `refs/remotes/origin/${branch}`, 'HEAD');
  return root;
}

// npm is run with the registry on the command line.
const viewOf = (name) => [
  'view', name, 'name', '--registry=https://registry.npmjs.org/', '--@pawells:registry=https://registry.npmjs.org/',
];

function fakeNpm(answer = () => ({ status: 0, stdout: 'x\n', stderr: '' })) {
  const calls = [];
  const npm = (args) => {
    calls.push(args);
    return answer(args);
  };
  return { npm, calls };
}
const notFound = () => ({ status: 1, stdout: '', stderr: 'npm error code E404\n' });

function check(root, options = {}, answer) {
  const { npm, calls } = fakeNpm(answer);
  const result = verify(
    { project: root, repo: REPO, isPrivate: false, tag: 'v1.2.0', sha: git(root, 'rev-parse', 'HEAD'), ...options },
    { npm },
  );
  return { ...result, calls };
}

function passes(root, options, answer) {
  const result = check(root, options, answer);
  assert.deepEqual(result.failures, []);
  return result;
}

const has = (messages, pattern) =>
  assert.ok(messages.some((m) => pattern.test(m)), `${pattern} not in ${JSON.stringify(messages)}`);

describe('parseTag', () => {
  it('accepts release and dev tags only', () => {
    assert.deepEqual(parseTag('v1.2.3'), { version: '1.2.3', base: '1.2.3', dev: null });
    assert.deepEqual(parseTag('v0.1.0-dev.12'), { version: '0.1.0-dev.12', base: '0.1.0', dev: 12 });
    for (const name of [
      '', '1.2.3', 'v1.2', 'v1.2.3.4', 'v01.2.3', 'v1.2.3-dev', 'v1.2.3-dev.01', 'v1.2.3-rc.1',
      'v1.2.3\n', 'v1.2.3\npack=true', ' v1.2.3', 'v1.2.3;id', 'refs/tags/v1.2.3', undefined,
    ]) {
      assert.equal(parseTag(name), null, JSON.stringify(name));
    }
  });
});

describe('verify', () => {
  it('writes the outputs of a release', () => {
    const { outputs, calls, warnings } = passes(project());
    assert.deepEqual(outputs, {
      version: '1.2.0',
      channel: 'release',
      access: 'public',
      'dry-run': false,
      pack: true,
    });
    assert.deepEqual(calls, [viewOf('@pawells/a')]);
    assert.deepEqual(warnings, []);
  });

  it('stamps a dev release over equal versions', () => {
    const { outputs } = passes(project(), { tag: 'v1.3.0-dev.2', dryRun: true });
    assert.equal(outputs.version, '1.3.0-dev.2');
    assert.equal(outputs.channel, 'dev');
    assert.equal(outputs['dry-run'], true);
  });

  it('refuses a dev tag at or below a release', () => {
    const root = project();
    git(root, 'tag', 'v1.3.0');
    for (const tag of ['v1.3.0-dev.1', 'v1.2.9-dev.1']) {
      has(check(root, { tag }).failures, /release v1\.3\.0 exists/);
    }
    passes(root, { tag: 'v1.3.1-dev.1' });
  });

  it('ignores release tags that are not on main', () => {
    const root = project();
    const head = git(root, 'rev-parse', 'HEAD');
    git(root, 'commit', '--quiet', '--allow-empty', '-m', 'chore: side');
    git(root, 'tag', 'v9.0.0');
    passes(root, { sha: head });
    passes(root, { sha: head, tag: 'v1.3.0-dev.1' });
  });

  it('refuses every publishConfig key but access', () => {
    for (const key of ['registry', '@pawells:registry', 'https-proxy', 'strict-ssl', 'main']) {
      const root = project({ 'package.json': manifest('@pawells/a', { publishConfig: { [key]: 'x' } }) });
      has(check(root, { dryRun: true }).failures, /publishConfig\..+ is not allowed/);
    }
    passes(project({ 'package.json': manifest('@pawells/a', { publishConfig: { access: 'public' } }) }));
  });

  it('requires the whole repository slug in repository.url', () => {
    for (const url of [
      `git+https://github.com/${REPO}-fork.git`,
      `https://github.com/${REPO}/tree/main`,
      `https://example.invalid/github.com/${REPO}`,
      `https://github.com.example.invalid/${REPO}`,
    ]) {
      const root = project({ 'package.json': manifest('@pawells/a', { repository: url }) });
      has(check(root).failures, /repository\.url must name/);
    }
    for (const url of [`git@github.com:${REPO}.git`, `github.com/${REPO}`, `ssh://git@github.com/${REPO}#main`]) {
      passes(project({ 'package.json': manifest('@pawells/a', { repository: url }) }));
    }
  });

  it('checks ancestry against main for a release and dev for a dev release', () => {
    const root = project();
    git(root, 'commit', '--quiet', '--allow-empty', '-m', 'chore: next');
    git(root, 'update-ref', 'refs/remotes/origin/dev', 'HEAD');
    has(check(root).failures, /not an ancestor of origin\/main/);
    passes(root, { tag: 'v1.3.0-dev.1' });

    const dry = passes(root, { dryRun: true });
    has(dry.warnings, /not an ancestor of origin\/main/);
    assert.equal(dry.outputs['dry-run'], true);
  });

  it('warns about a missing branch in a dry run only', () => {
    const root = project();
    git(root, 'update-ref', '-d', 'refs/remotes/origin/main');
    has(check(root).failures, /cannot check that/);
    has(passes(root, { dryRun: true }).warnings, /cannot check that/);
  });

  it('requires a full commit SHA', () => {
    has(check(project(), { sha: 'HEAD', dryRun: true }).failures, /not a commit SHA/);
  });

  it('reports a missing public package, as a warning in a dry run', () => {
    const root = project();
    const real = check(root, {}, notFound);
    has(real.failures, /@pawells\/a is not on npm: publish it once by hand/);
    assert.equal(real.outputs, null);
    const dry = passes(root, { dryRun: true }, notFound);
    has(dry.warnings, /not on npm/);
    assert.equal(dry.outputs.pack, true);
  });

  it('fails when npm cannot be asked, even in a dry run', () => {
    const answer = () => ({ status: 1, stdout: '', stderr: 'npm error code ECONNRESET\n' });
    has(check(project(), { dryRun: true }, answer).failures, /could not check npm/);
  });

  it('masks credentials in the error of npm view', () => {
    const answer = () => ({ status: 1, stdout: '', stderr: `npm error E401 npm_${'a1'.repeat(18)} Bearer abc.def` });
    const { failures } = check(project(), {}, answer);
    has(failures, /could not check npm: npm error E401 \*\*\* Bearer \*\*\*$/);
  });

  it('does not look up private packages', () => {
    const root = project({ '.baseline.json': config('private') });
    const { outputs, calls, notices } = passes(root, { isPrivate: true });
    assert.equal(outputs.access, 'restricted');
    assert.deepEqual(calls, []);
    has(notices, /without a token/);
  });

  it('reports every failure at once', () => {
    const root = project({
      'package.json': { private: true, version: '1.1.0', workspaces: ['packages/*'] },
      'packages/a/package.json': manifest('@pawells/a', {
        version: '1.0.0',
        publishConfig: { tag: 'next', access: 'restricted' },
        repository: 'github:owner/name',
      }),
      'packages/b/package.json': manifest('@pawells/b;id'),
      'packages/c/package.json': manifest('@pawells/b\nx'),
    });
    git(root, 'commit', '--quiet', '--allow-empty', '-m', 'chore: next');
    const { failures, outputs, calls } = check(root, { isPrivate: true }, notFound);
    assert.equal(outputs, null);
    for (const pattern of [
      /not an ancestor of origin\/main/,
      /visibility is public, but the repository is private/,
      /^package\.json: version 1\.1\.0, expected 1\.2\.0/,
      /packages\/a\/package\.json: version 1\.0\.0, expected 1\.2\.0/,
      /packages\/a\/package\.json: publishConfig\.tag/,
      /packages\/a\/package\.json: publishConfig\.access must be public/,
      /packages\/a\/package\.json: repository\.url must name/,
      /packages\/b\/package\.json: name must match/,
      /packages\/c\/package\.json: name must match/,
      /@pawells\/a is not on npm/,
    ]) {
      has(failures, pattern);
    }
    // A name that did not match never reaches a command.
    assert.deepEqual(calls, [viewOf('@pawells/a')]);
  });

  it('refuses a dependency on a private workspace package, also in a dry run', () => {
    const root = project({
      'package.json': { name: 'root', private: true, workspaces: ['packages/*'] },
      'packages/a/package.json': manifest('@pawells/a', {
        dependencies: { '@pawells/tool': 'workspace:*', root: '^1.0.0' },
        peerDependencies: { internal: 'workspace:^' },
        peerDependenciesMeta: { internal: { optional: true } },
        optionalDependencies: { alias: 'npm:@pawells/tool@^1.0.0' },
      }),
      'packages/internal/package.json': { name: 'internal', private: true },
      'packages/tool/package.json': { name: '@pawells/tool', private: true },
    });
    const failure = (field, name) =>
      `packages/a/package.json: @pawells/a: ${field} has the private workspace package ${name}`;
    for (const dryRun of [false, true]) {
      assert.deepEqual(check(root, { dryRun }).failures, [
        failure('dependencies', '@pawells/tool'),
        failure('peerDependencies', 'internal'),
        failure('optionalDependencies', '@pawells/tool'),
      ]);
    }
  });

  it('allows a dev dependency on a private package, and private packages needing each other', () => {
    const root = project({
      'package.json': { private: true, workspaces: ['packages/*'] },
      'packages/a/package.json': manifest('@pawells/a', { devDependencies: { internal: 'workspace:*' } }),
      'packages/internal/package.json': { name: 'internal', private: true },
      'packages/other/package.json': { name: 'other', private: true, dependencies: { internal: 'workspace:*' } },
    });
    passes(root);
  });

  it('requires the exact case of the repository in a public package', () => {
    has(check(project(), { repo: 'owner/name' }).failures, /repository\.url must name github\.com\/owner\/name/);
  });

  it('reports an invalid tag, repository and project files', () => {
    has(check(project(), { tag: 'v1.2.0\ndry-run=false' }).failures, /is not vX\.Y\.Z/);
    has(check(project(), { repo: 'a b' }).failures, /is not owner\/name/);
    has(check(project({ '.baseline.json': '{' })).failures, /\.baseline\.json/);
    has(check(project({ 'package.json': '{' })).failures, /package\.json: invalid JSON/);
  });

  it('checks the Cargo members of a mixed repository', () => {
    const root = project({ '.baseline.json': config('public', ['node', 'rust']), 'Cargo.toml': '' });
    const metadata = (version) => {
      const file = join(mkdtempSync(join(scratch, 'm-')), 'metadata.json');
      writeFileSync(file, JSON.stringify({
        workspace_members: ['c'],
        packages: [{ id: 'c', version, manifest_path: join(root, 'crates', 'c', 'Cargo.toml') }],
      }));
      return file;
    };
    passes(root, { cargoMetadata: metadata('1.2.0') });
    has(check(root, { cargoMetadata: metadata('1.1.0') }).failures, /crates\/c\/Cargo\.toml: version 1\.1\.0, expected 1\.2\.0/);
    // A dev release still needs the two ecosystems to agree.
    has(check(root, { cargoMetadata: metadata('1.1.0'), tag: 'v2.0.0-dev.1' }).failures, /expected 1\.2\.0/);
    has(check(root).failures, /pass --cargo-metadata/);
    has(check(root, { cargoMetadata: join(root, 'none.json') }).failures, /cannot read the cargo metadata/);
  });

  it('has nothing to pack in a Rust project', () => {
    const root = project({ '.baseline.json': config('public', ['rust']), 'package.json': '{' });
    const { outputs, calls } = passes(root);
    assert.equal(outputs.pack, false);
    assert.deepEqual(calls, []);
  });
});

describe('stamp', () => {
  const monorepo = () => {
    const root = mkdtempSync(join(scratch, 's-'));
    return write(root, {
      'package.json': '{\n\t"private": true,\n\t"version": "1.2.0",\n\t"workspaces": ["packages/*"],\n' +
        '\t"devDependencies": { "@pawells/a": "workspace:^1.2.0" }\n}\n',
      'packages/a/package.json': manifest('@pawells/a'),
      'packages/b/package.json': manifest('@pawells/b', {
        dependencies: { '@pawells/a': '^1.2.0', other: '^1.2.0', '@pawells/tool': 'workspace:*' },
        devDependencies: { '@pawells/a': 'workspace:*' },
        peerDependencies: { '@pawells/a': '>=1.0.0 <2.0.0' },
        optionalDependencies: { '@pawells/a': '~1.2.0', alias: 'npm:@pawells/a@^1.2.0' },
      }),
      'packages/c/package.json': manifest('@pawells/c', {
        dependencies: {
          '@pawells/a': 'workspace:~',
          '@pawells/b': 'workspace:1.2.0',
          '@pawells/d': 'workspace:packages/d',
        },
        peerDependencies: { '@pawells/a': '*', '@pawells/b': 'workspace:^' },
      }),
      'packages/d/package.json': manifest('@pawells/d'),
      'packages/tool/package.json': { name: '@pawells/tool', version: '0.0.0', private: true },
    });
  };

  it('writes the version into publishable packages and the ranges that refer to them', () => {
    const root = monorepo();
    const tool = readFileSync(join(root, 'packages/tool/package.json'), 'utf8');
    stamp({ project: root, version: '1.3.0-dev.2' });

    const rootPackage = readJson(root, 'package.json');
    assert.equal(rootPackage.version, '1.2.0');
    assert.equal(rootPackage.devDependencies['@pawells/a'], 'workspace:^1.3.0-dev.2');
    assert.match(readFileSync(join(root, 'package.json'), 'utf8'), /\n\t"private"[^]*\n$/);

    for (const name of ['a', 'b', 'c', 'd']) {
      assert.equal(readJson(root, `packages/${name}/package.json`).version, '1.3.0-dev.2');
    }
    const b = readJson(root, 'packages/b/package.json');
    assert.deepEqual(b.dependencies, { '@pawells/a': '^1.3.0-dev.2', other: '^1.2.0', '@pawells/tool': 'workspace:*' });
    assert.deepEqual(b.devDependencies, { '@pawells/a': 'workspace:*' });
    assert.deepEqual(b.peerDependencies, { '@pawells/a': '1.3.0-dev.2' });
    assert.deepEqual(b.optionalDependencies, {
      '@pawells/a': '~1.3.0-dev.2',
      alias: 'npm:@pawells/a@^1.3.0-dev.2',
    });
    const c = readJson(root, 'packages/c/package.json');
    assert.deepEqual(c.dependencies, {
      '@pawells/a': 'workspace:~',
      '@pawells/b': 'workspace:1.3.0-dev.2',
      '@pawells/d': 'workspace:packages/d',
    });
    assert.deepEqual(c.peerDependencies, { '@pawells/a': '1.3.0-dev.2', '@pawells/b': 'workspace:^' });
    assert.equal(readFileSync(join(root, 'packages/tool/package.json'), 'utf8'), tool);
  });

  it('leaves Cargo manifests alone', () => {
    const cargo = '[package]\nname = "c"\nversion = "1.2.0"\n';
    const root = write(mkdtempSync(join(scratch, 's-')), {
      'package.json': manifest('@pawells/a'),
      'Cargo.toml': cargo,
    });
    assert.deepEqual(stamp({ project: root, version: '1.3.0-dev.1' }), ['package.json']);
    assert.equal(readFileSync(join(root, 'Cargo.toml'), 'utf8'), cargo);
  });

  it('refuses an invalid version or project', () => {
    const root = monorepo();
    const before = readFileSync(join(root, 'packages/a/package.json'), 'utf8');
    for (const version of ['v1.3.0', '1.3', '1.3.0\n', '1.3.0-dev.1 && id']) {
      assert.throws(() => stamp({ project: root, version }), /is not X\.Y\.Z/);
    }
    assert.equal(readFileSync(join(root, 'packages/a/package.json'), 'utf8'), before);
    assert.throws(() => stamp({ project: scratch, version: '1.3.0' }), /package\.json: missing/);
  });
});

describe('pack', () => {
  const monorepo = (names = ['@pawells/a', '@pawells/b']) => {
    const root = mkdtempSync(join(scratch, 'k-'));
    const files = { 'package.json': { private: true, workspaces: ['packages/*'] } };
    names.forEach((name, index) => {
      files[`packages/p${index}/package.json`] = manifest(name);
    });
    files['packages/private/package.json'] = { name: 'internal', private: true };
    return write(root, files);
  };

  function fakeYarn() {
    const calls = [];
    const yarn = (args, { cwd }) => {
      calls.push({ args, cwd });
      writeFileSync(args[2], 'tarball');
      return { status: 0, stdout: '', stderr: '' };
    };
    return { yarn, calls };
  }

  it('packs each publishable package and lists the tarballs', () => {
    const root = monorepo();
    const out = join(mkdtempSync(join(scratch, 'o-')), 'with space');
    const { yarn, calls } = fakeYarn();
    pack({ project: root, out }, { yarn });

    const list = [
      { file: 'pawells-a-1.2.0.tgz', name: '@pawells/a', version: '1.2.0' },
      { file: 'pawells-b-1.2.0.tgz', name: '@pawells/b', version: '1.2.0' },
    ];
    assert.deepEqual(readJson(out, 'packages.json'), list);
    assert.deepEqual(calls, list.map(({ file }, index) => ({
      args: ['pack', '--out', join(out, file)],
      cwd: join(root, 'packages', `p${index}`),
    })));
  });

  it('runs nothing when a name or version is invalid', () => {
    for (const root of [
      monorepo(['@pawells/a', '@pawells/../../x']),
      monorepo(['@pawells/a', '@other/b']),
      write(monorepo(), { 'packages/p1/package.json': manifest('@pawells/b', { version: '1.0.0/../..' }) }),
    ]) {
      const { yarn, calls } = fakeYarn();
      assert.throws(() => pack({ project: root, out: join(root, 'out') }, { yarn }), /invalid (name|version)/);
      assert.deepEqual(calls, []);
      assert.equal(existsSync(join(root, 'out')), false);
    }
  });

  it('masks credentials in the output of a failed yarn', () => {
    const yarn = () => ({ status: 1, stdout: `npmAuthToken: hidden`, stderr: `ghp_${'b2'.repeat(18)}` });
    assert.throws(
      () => pack({ project: monorepo(), out: mkdtempSync(join(scratch, 'o-')) }, { yarn }),
      (error) => {
        assert.match(error.message, /npmAuthToken: \*\*\*\n\*\*\*$/);
        return true;
      },
    );
  });

  it('fails when yarn does, without writing the list', () => {
    const root = monorepo();
    const out = join(root, 'out');
    const yarn = () => ({ status: 1, stdout: 'YN0001: broken', stderr: '' });
    assert.throws(() => pack({ project: root, out }, { yarn }), /yarn pack failed for @pawells\/a: YN0001/);
    assert.equal(existsSync(join(out, 'packages.json')), false);
  });
});

describe('workspaces outside the project', () => {
  for (const [name, pattern] of [['a relative pattern', '../outside'], ['a link', 'linked']]) {
    it(`are not written or packed through ${name}`, (t) => {
      const parent = mkdtempSync(join(scratch, 'x-'));
      write(parent, {
        'outside/package.json': manifest('@pawells/outside'),
        'root/package.json': manifest('@pawells/a', { workspaces: [pattern] }),
      });
      const root = join(parent, 'root');
      if (pattern === 'linked') {
        try {
          symlinkSync(join(parent, 'outside'), join(root, 'linked'), 'junction');
        } catch (error) {
          if (error.code !== 'EPERM' && error.code !== 'EACCES') throw error;
          return t.skip('cannot create links');
        }
      }
      const files = ['root/package.json', 'outside/package.json'];
      const before = files.map((file) => readFileSync(join(parent, file), 'utf8'));
      const yarn = () => assert.fail('yarn must not run');

      assert.throws(() => stamp({ project: root, version: '2.0.0' }), /workspaces: /);
      assert.throws(() => pack({ project: root, out: join(parent, 'out') }, { yarn }), /workspaces: /);
      assert.deepEqual(files.map((file) => readFileSync(join(parent, file), 'utf8')), before);
      assert.equal(existsSync(join(parent, 'out')), false);
    });
  }
});

describe('scripts/release.mjs', () => {
  const run = (args, env = {}) =>
    spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });

  // Private, so that no npm lookup is made.
  const verifyArgs = (root, tag) => [
    'verify', '--project', root, '--repo', REPO, '--private', 'true', '--tag', tag,
    '--sha', git(root, 'rev-parse', 'HEAD'),
  ];

  it('appends the outputs of verify to GITHUB_OUTPUT', () => {
    const root = project({ '.baseline.json': config('private') });
    const output = join(mkdtempSync(join(scratch, 'o-')), 'output');
    writeFileSync(output, 'earlier=1\n');
    const result = run([...verifyArgs(root, 'v1.2.0'), '--dry-run'], { GITHUB_OUTPUT: output });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      readFileSync(output, 'utf8'),
      'earlier=1\nversion=1.2.0\nchannel=release\naccess=restricted\n' +
        'dry-run=true\npack=true\n',
    );
  });

  it('writes no output and no extra line for hostile input', () => {
    const root = project({ '.baseline.json': config('private') });
    const output = join(mkdtempSync(join(scratch, 'o-')), 'output');
    const result = run(verifyArgs(root, 'v1.2.0\n::set-output name=x::y'), { GITHUB_OUTPUT: output });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /^FAIL: tag /m);
    assert.doesNotMatch(result.stderr, /^::/m);
    assert.equal(existsSync(output), false);
  });

  it('stamps through the command line', () => {
    const root = write(mkdtempSync(join(scratch, 's-')), { 'package.json': manifest('@pawells/a') });
    const result = run(['stamp', '--project', root, '--version', '1.3.0-dev.1']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readJson(root, 'package.json').version, '1.3.0-dev.1');
  });

  it('exits 2 on usage errors', () => {
    const root = project();
    for (const args of [
      [],
      ['publish-everything'],
      ['constructor'],
      ['stamp', '--project', root],
      ['pack', '--out', 'x'],
      ['stamp', '--project', root, '--version', 'x'],
      ['verify', '--project', root, '--repo', REPO, '--private', 'yes', '--tag', 'v1.2.0', '--sha', 'x'],
      ['pack', '--project', root, '--out', 'x', '--dry-run'],
    ]) {
      const result = run(args);
      assert.equal(result.status, 2, `${args.join(' ')}: ${result.stderr}`);
      assert.match(result.stderr, /^release: /);
    }
  });
});
