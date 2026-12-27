import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { BaselineError } from '../scripts/lib/errors.mjs';
import { run, survey } from '../scripts/lib/fleet.mjs';
import { git } from '../scripts/lib/git.mjs';

const repo = fileURLToPath(new URL('..', import.meta.url));
const cli = join(repo, 'scripts/baseline.mjs');
const scratch = mkdtempSync(join(tmpdir(), 'baseline-fleet-test-'));
after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }));

// Isolate Git from the user's configuration and from any surrounding hook.
for (const key of Object.keys(process.env)) {
  if (key.startsWith('GIT_')) delete process.env[key];
}
const gitconfig = join(scratch, 'gitconfig');
writeFileSync(gitconfig, '');
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: gitconfig,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
});

const SCHEDULE = '.github/workflows/maintenance.yml';
const desired = { repository: { has_issues: true } };
const unique = (prefix) => mkdtempSync(join(scratch, `${prefix}-`));

function write(root, files) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

function commitAll(root) {
  git(root, ['add', '--all']);
  git(root, ['commit', '--quiet', '--allow-empty', '-m', 'test: change']);
}

function createRepository(prefix, files) {
  const root = unique(prefix);
  git(root, ['init', '--quiet', '--initial-branch=main']);
  if (files) {
    write(root, files);
    commitAll(root);
  }
  return root;
}

function baseline(args, env = process.env) {
  const result = spawnSync(process.execPath, [cli, ...args], { cwd: scratch, env, encoding: 'utf8' });
  assert.ifError(result.error);
  return result;
}

let source;
before(() => {
  source = createRepository('source');
  cpSync(join(repo, 'manifest.json'), join(source, 'manifest.json'));
  cpSync(join(repo, 'shared'), join(source, 'shared'), { recursive: true });
  write(source, { 'settings.json': JSON.stringify(desired) });
  commitAll(source);
  git(source, ['tag', 'v0.1.0']);
  git(source, ['remote', 'add', 'origin', 'https://github.com/Me/baseline.git']);
});

/** A baseline project with a `dev` branch, unless `dev` is false. */
function adopted({ files = {}, dev = true, args = [] } = {}) {
  const project = createRepository('project');
  const result = baseline([
    ...['init', project, '--source', source, '--no-fetch', '--repo', 'me/demo', '--visibility', 'public'],
    ...args,
  ]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  write(project, files);
  commitAll(project);
  if (dev) git(project, ['branch', 'dev']);
  return project;
}

/**
 * A fake `gh` whose repositories are local ones: `{ path, workflow, hasIssues, clone, api, origin }`.
 * `workflow` is the state of the maintenance workflow, or null without one.
 */
function fakeGh(repositories) {
  const calls = [];
  const clones = [];
  const ok = (data) => ({ status: 0, stdout: JSON.stringify(data), stderr: '' });
  const fail = (stderr) => ({ status: 1, stdout: '', stderr });

  function cloneRepository([slug, directory, separator, ...flags]) {
    assert.equal(separator, '--');
    clones.push({ slug, directory, flags });
    const repository = repositories[slug];
    if (repository.clone) return fail(repository.clone);
    const url = pathToFileURL(repository.path).href;
    const result = git(scratch, ['clone', ...flags, url, directory], { allowFailure: true });
    if (repository.origin) git(directory, ['remote', 'set-url', 'origin', repository.origin]);
    return { ...result };
  }

  function api(path) {
    if (path === 'user') return ok({ login: 'me' });
    const [, slug, rest = ''] = /^repos\/([^/]+\/[^/?]+)\/?(.*)$/.exec(path);
    const repository = repositories[slug];
    if (repository.api) return fail('gh: Server Error (HTTP 500)');
    if (rest.startsWith('actions/workflows')) {
      const { workflow = 'active' } = repository;
      const workflows = workflow === null ? [] : [{ path: SCHEDULE, state: workflow }];
      return ok({ workflows });
    }
    if (rest.startsWith('rulesets?')) return ok([]);
    assert.equal(rest, '');
    return ok({
      full_name: slug,
      private: true,
      owner: { type: 'User' },
      description: '',
      topics: [],
      has_issues: repository.hasIssues ?? true,
    });
  }

  const gh = (args, { allowFailure = false } = {}) => {
    calls.push(args);
    let result;
    if (args[0] === 'repo' && args[1] === 'list') {
      result = ok(Object.keys(repositories).map((nameWithOwner) => ({ nameWithOwner })));
    } else if (args[0] === 'repo' && args[1] === 'clone') {
      result = cloneRepository(args.slice(2));
    } else if (args[0] === 'workflow') {
      const slug = args.at(-1);
      result = repositories[slug].enableFails ? fail('gh: denied (HTTP 403)') : ok(null);
    } else {
      assert.deepEqual(args.slice(0, 3), ['api', '--method', 'GET']);
      result = api(args[3]);
    }
    if (result.status !== 0 && !allowFailure) throw new BaselineError(`gh failed: ${result.stderr}`);
    return result;
  };
  const enabled = () => calls.filter((args) => args[0] === 'workflow').map((args) => args.join(' '));
  return { gh, calls, clones, enabled };
}

const inspectAll = (fake, extra = {}) =>
  survey({ gh: fake.gh, source, latest: 'v0.1.0', owner: 'me', desired, ...extra });
const statesOf = (report) => Object.fromEntries(report.map((entry) => [entry.repo, entry.states]));
const cleanedUp = (fake) => {
  for (const { directory } of fake.clones) assert.equal(existsSync(dirname(directory)), false, directory);
};

describe('survey', () => {
  test('a current repository has no state; the source and excluded ones are skipped', () => {
    const path = adopted();
    const fake = fakeGh({ 'me/demo': { path }, 'me/baseline': { path }, 'me/Other': { path } });
    const report = inspectAll(fake, { exclude: ['ME/other'] });
    assert.deepEqual(report, [{ repo: 'me/demo', version: 'v0.1.0', states: [], details: [] }]);
    assert.deepEqual(fake.calls[0], [
      ...['repo', 'list', 'me', '--no-archived', '--source', '--limit', '1000'],
      ...['--json', 'nameWithOwner'],
    ]);
    assert.deepEqual(fake.clones[0].flags.slice(0, 5), ['--quiet', '--depth', '1', '--branch', 'dev']);
    cleanedUp(fake);
  });

  test('reports empty, not adopted and a missing dev branch', () => {
    const fake = fakeGh({
      'me/empty': { path: createRepository('empty') },
      'me/plain': { path: createRepository('plain', { 'README.md': 'x\n' }) },
      'me/no-dev': { path: adopted({ dev: false }) },
    });
    const report = inspectAll(fake);
    assert.deepEqual(statesOf(report), {
      'me/empty': ['empty'],
      'me/no-dev': ['no-dev-branch'],
      'me/plain': ['no-dev-branch', 'not-adopted'],
    });
    // Settings and workflows are read for adopted repositories only.
    assert.ok(fake.calls.every((args) => !/me\/(empty|plain)(\/|$)/.test(args[3]) || args[1] === 'clone'));
    cleanedUp(fake);
  });

  test('reads dev and reports drift, settings and outdated dependencies', () => {
    const library = createRepository('library', { 'lib.rs': '' });
    git(library, ['tag', 'v1.0.0']);
    git(library, ['tag', 'v1.1.0']);
    writeFileSync(gitconfig, `[url "${pathToFileURL(library).href}"]\n\tinsteadOf = https://github.com/me/lib\n`);
    const path = adopted({
      files: { 'Cargo.toml': '[dependencies]\nlib = { git = "https://github.com/me/lib", tag = "v1.0.0" }\n' },
    });
    // Only `dev` has the edit.
    git(path, ['switch', '--quiet', 'dev']);
    write(path, { '.editorconfig': 'mine\n' });
    commitAll(path);
    git(path, ['switch', '--quiet', 'main']);

    const [entry] = inspectAll(fakeGh({ 'me/demo': { path, hasIssues: false } }));
    writeFileSync(gitconfig, '');
    assert.deepEqual(entry.states, ['outdated-dependencies', 'modified', 'settings']);
    assert.deepEqual(entry.details, [
      'Cargo.toml: lib (me/lib) v1.0.0, latest v1.1.0',
      'modified: .editorconfig',
      'setting differs: repository.has_issues',
    ]);
  });

  test('names both repositories of a renamed one', () => {
    const origin = 'https://s3cr3t@github.com/me/new.git';
    const [entry] = inspectAll(fakeGh({ 'me/new': { path: adopted(), origin } }));
    assert.deepEqual(entry.states, ['renamed']);
    assert.deepEqual(entry.details, [
      'renamed: .baseline.json has me/demo, origin is me/new; run sync --repo me/new',
    ]);
  });

  test('one failing repository does not stop the others', () => {
    const path = adopted();
    const broken = adopted({ files: { 'baseline.lock': 'nonsense\n' } });
    const fake = fakeGh({
      'me/a-clone': { path, clone: 'fatal: could not read from remote repository' },
      'me/b-lock': { path: broken },
      'me/c-api': { path, api: true },
      'me/d-good': { path },
    });
    const report = inspectAll(fake);
    assert.deepEqual(statesOf(report), {
      'me/a-clone': ['error'],
      'me/b-lock': ['error'],
      'me/c-api': ['error'],
      'me/d-good': [],
    });
    assert.match(report[0].details[0], /could not read from remote/);
    assert.match(report[1].details[0], /baseline\.lock/);
    // A failed clone of dev is not taken for a missing branch.
    assert.equal(fake.clones.filter((clone) => clone.slug === 'me/a-clone').length, 1);
    cleanedUp(fake);
  });

  test('schedules: only those disabled by inactivity are enabled', () => {
    const path = adopted();
    const unmanaged = adopted({ args: ['--unmanaged', SCHEDULE] });
    const repositories = {
      'me/inactive': { path, workflow: 'disabled_inactivity' },
      'me/manual': { path, workflow: 'disabled_manually' },
      'me/missing': { path, workflow: null },
      'me/own': { path: unmanaged, workflow: null },
    };

    const check = fakeGh(repositories);
    assert.deepEqual(statesOf(inspectAll(check)), {
      'me/inactive': ['schedule-disabled'],
      'me/manual': ['schedule-disabled'],
      'me/missing': ['schedule-missing'],
      'me/own': [],
    });
    assert.deepEqual(check.enabled(), []);

    const enable = fakeGh(repositories);
    const report = inspectAll(enable, { enableSchedules: true });
    assert.deepEqual(enable.enabled(), ['workflow enable maintenance.yml -R me/inactive']);
    assert.deepEqual(statesOf(report)['me/inactive'], []);
    assert.deepEqual(report[0].details, ['schedule re-enabled']);
    assert.deepEqual(statesOf(report)['me/manual'], ['schedule-disabled']);

    const denied = fakeGh({ 'me/inactive': { path, workflow: 'disabled_inactivity', enableFails: true } });
    assert.deepEqual(inspectAll(denied, { enableSchedules: true })[0].states, ['schedule-disabled', 'error']);
  });
});

describe('run', () => {
  const invoke = async (t, repositories, values = {}) => {
    const log = t.mock.method(console, 'log', () => {});
    const fake = fakeGh(repositories);
    const options = { source, 'no-fetch': true, ...values };
    const code = await run([], options, { gh: fake.gh, env: {} });
    const lines = log.mock.calls.map((call) => call.arguments[0]);
    log.mock.restore();
    return { code, lines, fake };
  };

  test('exits 0, 4 or 1, with the gh login as the default owner', async (t) => {
    const path = adopted();
    const plain = createRepository('plain', { 'README.md': 'x\n' });
    git(plain, ['branch', 'dev']);
    const quiet = await invoke(t, { 'me/demo': { path }, 'me/plain': { path: plain } });
    assert.equal(quiet.code, 0);
    assert.deepEqual(quiet.lines, ['me/demo v0.1.0: current', 'me/plain: not-adopted']);
    assert.equal(quiet.fake.calls[1][2], 'me');

    assert.equal((await invoke(t, { 'me/demo': { path, workflow: null } })).code, 4);
    const failed = { 'me/demo': { path, workflow: null }, 'me/x': { path, clone: 'fatal: denied' } };
    assert.equal((await invoke(t, failed)).code, 1);
  });

  test('prints JSON', async (t) => {
    const { lines } = await invoke(t, { 'me/demo': { path: adopted() } }, { json: true, owner: 'me' });
    assert.deepEqual(JSON.parse(lines[0]), [{ repo: 'me/demo', version: 'v0.1.0', states: [], details: [] }]);
  });

  test('refuses to run in GitHub Actions and rejects bad arguments, before calling gh', async () => {
    const gh = () => assert.fail('gh was called');
    const usage = (error) => error instanceof BaselineError && error.exitCode === 2;
    const values = { source, 'no-fetch': true };
    await assert.rejects(run([], values, { gh, env: { GITHUB_ACTIONS: 'true' } }), usage);
    await assert.rejects(run(['extra'], values, { gh, env: {} }), usage);
    await assert.rejects(run([], { ...values, exclude: ['nope'] }, { gh, env: {} }), usage);
  });
});

describe('command line', () => {
  test('dispatches and lists settings and fleet', () => {
    const help = baseline(['--help']);
    assert.match(help.stdout, /^settings \[--apply\]/m);
    assert.match(help.stdout, /^fleet +\[--owner <login>\]/m);

    const fleet = baseline(['fleet'], { ...process.env, GITHUB_ACTIONS: 'true' });
    assert.equal(fleet.status, 2, fleet.stderr);
    assert.match(fleet.stderr, /^baseline: fleet does not run in GitHub Actions/);

    const settings = baseline(['settings', 'nope']);
    assert.equal(settings.status, 2, settings.stderr);
    assert.match(settings.stderr, /expected one <owner\/repo>/);
  });
});
