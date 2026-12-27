import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';

import { BaselineError } from '../scripts/lib/errors.mjs';
import { api, gh } from '../scripts/lib/gh.mjs';

for (const key of Object.keys(process.env)) {
  if (key.startsWith('GIT_')) delete process.env[key];
}

const root = mkdtempSync(join(tmpdir(), 'baseline-gh-'));
const originalPath = process.env.PATH;

after(() => {
  process.env.PATH = originalPath;
  rmSync(root, { recursive: true, force: true });
});

/** A fake `run` that records its calls and returns one fixed result. */
function fake(result) {
  const calls = [];
  const run = (args, options) => {
    calls.push({ args, options });
    return { status: 0, stdout: '', stderr: '', ...result };
  };
  return { run, calls };
}

describe('gh', () => {
  // Node stands in for gh: Node on Windows cannot start a script stub.
  before(() => {
    const bin = join(root, 'bin');
    mkdirSync(bin);
    if (process.platform === 'win32') copyFileSync(process.execPath, join(bin, 'gh.exe'));
    else symlinkSync(process.execPath, join(bin, 'gh'));
    process.env.PATH = bin;
  });

  test('returns status and output, and passes input', () => {
    const result = gh(['-e', 'process.stdin.pipe(process.stdout)'], { input: 'hello' });
    assert.deepEqual(result, { status: 0, stdout: 'hello', stderr: '' });
  });

  test('throws on a non-zero status unless allowFailure', () => {
    const args = ['-e', 'process.stderr.write("boom"); process.exit(3)'];
    assert.throws(() => gh(args), (error) => error instanceof BaselineError && /boom/.test(error.message));
    assert.deepEqual(gh(args, { allowFailure: true }), { status: 3, stdout: '', stderr: 'boom' });
  });

  test('throws when gh is missing, even with allowFailure', () => {
    process.env.PATH = join(root, 'empty');
    assert.throws(
      () => gh(['--version'], { allowFailure: true }),
      (error) => error instanceof BaselineError && /cannot run gh/.test(error.message),
    );
  });
});

describe('api', () => {
  test('reads JSON with GET and no input', () => {
    const { run, calls } = fake({ stdout: '{"a":1}' });
    assert.deepEqual(api(run, 'repos/o/n'), { ok: true, httpStatus: null, data: { a: 1 } });
    assert.deepEqual(calls, [
      { args: ['api', '--method', 'GET', 'repos/o/n'], options: { input: undefined, allowFailure: true } },
    ]);
  });

  test('sends a body as JSON on stdin', () => {
    const { run, calls } = fake({});
    const result = api(run, 'repos/o/n', { method: 'PATCH', body: { x: false } });
    assert.deepEqual(result, { ok: true, httpStatus: null, data: null });
    assert.deepEqual(calls[0].args, ['api', '--method', 'PATCH', 'repos/o/n', '--input', '-']);
    assert.equal(calls[0].options.input, '{"x":false}');
  });

  test('reports the HTTP status of a failure', () => {
    const { run } = fake({
      status: 1,
      stdout: '{"message":"Not Found"}',
      stderr: 'gh: Not Found (HTTP 404)\n',
    });
    assert.deepEqual(api(run, 'repos/o/n'), {
      ok: false,
      httpStatus: 404,
      data: { message: 'Not Found' },
    });
  });

  test('has no HTTP status or data when gh gives neither', () => {
    const { run } = fake({ status: 1, stdout: 'not json', stderr: 'connection refused' });
    assert.deepEqual(api(run, 'repos/o/n'), { ok: false, httpStatus: null, data: null });
  });

  test('treats GraphQL errors as a failure', () => {
    const data = { data: null, errors: [{ message: 'denied' }] };
    const { run } = fake({ stdout: JSON.stringify(data) });
    const options = { method: 'POST', body: { query: 'query' } };
    assert.deepEqual(api(run, 'graphql', options), { ok: false, httpStatus: null, data });
  });

  test('looks for GraphQL errors only on the graphql path', () => {
    const { run } = fake({ stdout: '{"errors":["x"]}' });
    assert.equal(api(run, 'repos/o/n').ok, true);
  });
});
