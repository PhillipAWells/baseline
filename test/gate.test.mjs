import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { run } from '../scripts/lib/gate.mjs';

const cli = fileURLToPath(new URL('../scripts/baseline.mjs', import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'baseline-gate-'));
after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }));

const NAME = '@pawells/example';
const TRUST = `npm trust github ${NAME} --repo PhillipAWells/example --file release.yml --allow-publish`;

function project({ visibility = 'public', types = ['node'], packages, workflow = true } = {}) {
  const root = mkdtempSync(join(scratch, 'project-'));
  const files = {
    '.baseline.json': JSON.stringify({ repo: 'PhillipAWells/example', types, visibility }),
    ...Object.fromEntries(
      Object.entries(packages ?? { 'package.json': { name: NAME } }).map(([path, pkg]) => [path, JSON.stringify(pkg)]),
    ),
    ...(workflow ? { '.github/workflows/release.yml': 'name: release\n' } : {}),
  };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' });
const fail = (code) => ({ status: 1, stdout: '', stderr: `npm error code ${code}\nnpm error secret-detail\n` });

// A fake npm; `replies` maps a joined command, or its first word, to a result.
function fakeNpm(replies = {}) {
  const calls = [];
  const npm = (args) => {
    calls.push(args.join(' '));
    const reply = replies[args.join(' ')] ?? replies[args[0]];
    if (reply) return reply;
    if (args[0] === '--version') return ok('11.19.0\n');
    return ok('user\n');
  };
  return { npm, calls };
}

async function gate(t, root, replies) {
  const out = [];
  const err = [];
  t.mock.method(console, 'log', (line) => out.push(line));
  t.mock.method(console, 'error', (line) => err.push(line));
  const fake = fakeNpm(replies);
  const code = await run([root], {}, { npm: fake.npm });
  t.mock.restoreAll();
  return { code, out: out.join('\n'), err: err.join('\n'), calls: fake.calls };
}

describe('gate', () => {
  test('an existing package gets the trust commands and the expiry reminder', async (t) => {
    const { code, out, err, calls } = await gate(t, project(), {
      [`view ${NAME} repository.url`]: ok('git+https://github.com/phillipawells/Example.git\n'),
    });
    assert.equal(code, 0);
    assert.ok(out.includes(`${NAME}: exists on npm`));
    assert.ok(out.includes(TRUST));
    assert.ok(out.includes(`npm trust list ${NAME}`));
    assert.ok(out.includes(`npm trust revoke ${NAME} --id <id>`));
    assert.match(out, /expires unless a publish succeeds within 2 days/);
    assert.doesNotMatch(out, /WARNING/);
    assert.equal(err, '');
    assert.deepEqual(calls, ['--version', `view ${NAME} name`, `view ${NAME} repository.url`]);
  });

  test('a published repository other than this one is reported, without its URL', async (t) => {
    const { code, out } = await gate(t, project(), {
      [`view ${NAME} repository.url`]: ok('git+https://user:secret@github.com/someone/old.git\n'),
    });
    assert.equal(code, 0);
    assert.match(out, /names the repository someone\/old, not PhillipAWells\/example/);
    assert.match(out, /must be replaced/);
    assert.doesNotMatch(out, /secret/);
  });

  test('a missing public package gets the first-publish instructions', async (t) => {
    const { code, out } = await gate(t, project(), { view: fail('E404') });
    assert.equal(code, 1);
    assert.ok(out.includes(`${NAME}: not found on npm`));
    assert.match(out, /also answers 404/);
    assert.match(out, /version 0\.0\.0/);
    assert.match(out, /npm publish --access public/);
    assert.match(out, /versions that were unpublished, use the next\s+patch version/);
    assert.doesNotMatch(out, /npm trust|secret-detail/);
  });

  test('a missing private package is published restricted, and 404 may mean no access', async (t) => {
    const { code, out, calls } = await gate(t, project({ visibility: 'private' }), { view: fail('E404') });
    assert.equal(code, 1);
    assert.equal(calls[0], 'whoami');
    assert.match(out, /logged-in account has no access/);
    assert.match(out, /npm publish --access restricted/);
  });

  test('a private project needs a login before any lookup', async (t) => {
    const root = project({ visibility: 'private' });
    const { npm, calls } = fakeNpm({ whoami: fail('ENEEDAUTH') });
    await assert.rejects(run([root], {}, { npm }), (error) => {
      assert.equal(error.exitCode, 1);
      assert.match(error.message, /not logged in/);
      assert.doesNotMatch(error.message, /secret-detail/);
      return true;
    });
    assert.deepEqual(calls, ['whoami']);
    t.diagnostic('no lookup without a login');
  });

  for (const [code, expected] of [
    ['E401', /not logged in, or the login has no access/],
    ['E403', /not logged in, or the login has no access/],
    ['ENOTFOUND', /npm failed \(ENOTFOUND\)/],
  ]) {
    test(`${code} is reported as not checked, not as missing`, async (t) => {
      const result = await gate(t, project(), { view: fail(code) });
      assert.equal(result.code, 1);
      assert.match(result.out, /: not checked:/);
      assert.match(result.out, expected);
      assert.doesNotMatch(result.out, /not found|0\.0\.0|secret-detail/);
    });
  }

  test('every publishable workspace is checked, and one missing fails', async (t) => {
    const root = project({
      packages: {
        'package.json': { name: 'root', private: true, workspaces: ['packages/*'] },
        'packages/a/package.json': { name: '@pawells/a' },
        'packages/b/package.json': { name: '@pawells/b' },
        'packages/c/package.json': { name: '@pawells/c', private: true },
      },
    });
    const { code, out, calls } = await gate(t, root, { 'view @pawells/b name': fail('E404') });
    assert.equal(code, 1);
    assert.match(out, /@pawells\/a: exists/);
    assert.match(out, /@pawells\/b: not found[\s\S]*in packages\/b\/package\.json/);
    assert.ok(!calls.some((call) => call.includes('@pawells/c')));
  });

  test('a missing workflow and an old npm are warnings', async (t) => {
    const { code, err } = await gate(t, project({ workflow: false }), { '--version': ok('11.14.9\n') });
    assert.equal(code, 0);
    assert.match(err, /release\.yml is missing/);
    assert.match(err, /npm 11\.14\.9 is too old/);
  });

  for (const [title, options] of [
    ['only private packages', { packages: { 'package.json': { name: NAME, private: true } } }],
    ['no Node project', { types: ['rust'], packages: {} }],
  ]) {
    test(`${title}: nothing to publish, npm is not run`, async (t) => {
      const { code, out, calls } = await gate(t, project(options));
      assert.equal(code, 0);
      assert.equal(out, 'no npm packages to publish');
      assert.deepEqual(calls, []);
    });
  }

  for (const name of ['example', '@other/example', '@pawells/a&calc', '@pawells/a%PATH%', '@pawells/a"b', undefined]) {
    test(`an unsafe or foreign name (${name}) is refused before npm runs`, async () => {
      const root = project({ visibility: 'private', packages: { 'package.json': { name } } });
      const { npm, calls } = fakeNpm();
      await assert.rejects(run([root], {}, { npm }), { exitCode: 2 });
      assert.deepEqual(calls, []);
    });
  }

  test('a missing or invalid config and an invalid manifest are usage errors', async () => {
    const { npm, calls } = fakeNpm();
    const bare = mkdtempSync(join(scratch, 'bare-'));
    await assert.rejects(run([bare], {}, { npm }), { exitCode: 2 });
    writeFileSync(join(bare, '.baseline.json'), '{}');
    await assert.rejects(run([bare], {}, { npm }), { exitCode: 2 });
    await assert.rejects(run([project({ packages: {} })], {}, { npm }), { exitCode: 2 });
    await assert.rejects(run([], {}, { npm }), { exitCode: 2 });
    assert.deepEqual(calls, []);
  });

  test('the command line lists and dispatches gate', () => {
    const help = spawnSync(process.execPath, [cli, '--help'], { encoding: 'utf8' });
    assert.match(help.stdout, /init\|sync\|status\|gate/);
    const root = project({ types: [], packages: {} });
    const result = spawnSync(process.execPath, [cli, 'gate', root], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, 'no npm packages to publish\n');
  });
});
