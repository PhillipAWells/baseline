import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { git } from '../scripts/lib/git.mjs';
import { hasFindings, inspect, ISSUE_TITLE, renderIssue, syncIssue } from '../scripts/lib/report.mjs';

const repo = fileURLToPath(new URL('..', import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'baseline-maintenance-'));
after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }));

// Isolate Git from the user's configuration and from any surrounding hook.
for (const key of Object.keys(process.env)) {
  if (key.startsWith('GIT_')) delete process.env[key];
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

const unique = (prefix) => mkdtempSync(join(scratch, `${prefix}-`));

function createRepository(prefix) {
  const root = unique(prefix);
  git(root, ['init', '--quiet', '--initial-branch=main']);
  return root;
}

function commitAll(root) {
  git(root, ['add', '--all']);
  git(root, ['commit', '--quiet', '--allow-empty', '-m', 'test: change']);
}

const BOT = 'github-actions[bot]';

// An in-memory `gh api` over the issues of one repository.
function fakeGitHub(issues = [], { fail } = {}) {
  const calls = [];
  const comments = [];
  const run = (args, { input } = {}) => {
    assert.deepEqual(args.slice(0, 2), ['api', '--method']);
    const [method, path] = args.slice(2, 4);
    const body = input === undefined ? undefined : JSON.parse(input);
    calls.push({ method, path, body });
    const reply = (data) => ({ status: 0, stdout: JSON.stringify(data), stderr: '' });
    if (fail?.(method, path)) {
      return { status: 1, stdout: '{"message":"Forbidden"}', stderr: 'gh: Forbidden (HTTP 403)' };
    }

    const url = new URL(path, 'https://api.invalid/');
    const [, number, sub] = /\/repos\/owner\/demo\/issues(?:\/(\d+))?(\/comments)?$/.exec(url.pathname);
    const issue = issues.find((candidate) => candidate.number === Number(number));
    if (method === 'GET') {
      assert.equal(url.searchParams.get('state'), 'open');
      assert.equal(url.searchParams.get('creator'), BOT);
      // Returns every author, to show that the caller filters too.
      const open = issues.filter((candidate) => candidate.state === 'open');
      const size = Number(url.searchParams.get('per_page'));
      const page = Number(url.searchParams.get('page'));
      return reply(open.slice((page - 1) * size, page * size));
    }
    if (method === 'POST' && sub) comments.push({ number: issue.number, body: body.body });
    else if (method === 'POST') {
      issues.push({ number: issues.length + 1, state: 'open', user: { login: BOT }, ...body });
    } else Object.assign(issue, body);
    return reply({});
  };
  return { run, issues, calls, comments, writes: () => calls.filter((call) => call.method !== 'GET') };
}

const issue = (number, extra = {}) => ({
  number,
  state: 'open',
  title: ISSUE_TITLE,
  body: 'old',
  user: { login: BOT },
  ...extra,
});

const status = (extra = {}) => ({
  version: 'v0.1.0',
  latest: 'v0.1.0',
  states: [],
  modified: [],
  stale: [],
  unmanaged: [],
  ...extra,
});
const report = (extra = {}) => ({
  status: status(),
  error: null,
  deps: { outdated: [], unchecked: [] },
  ...extra,
});
const behind = (latest = 'v0.2.0') => report({ status: status({ latest, states: ['behind'] }) });
const sync = (github, value) => syncIssue({ gh: github.run, repo: 'owner/demo', report: value });

describe('report', () => {
  const dependency = { file: 'Cargo.toml', name: 'lib', repo: 'owner/lib' };

  test('findings are a state, an error or an outdated dependency', () => {
    assert.equal(hasFindings(report()), false);
    assert.equal(hasFindings(report({ deps: { outdated: [], unchecked: [dependency] } })), false);
    assert.equal(hasFindings(behind()), true);
    assert.equal(hasFindings(report({ status: null, error: 'broken' })), true);
    const outdated = [{ ...dependency, tag: 'v1.0.0', latest: 'v1.1.0' }];
    assert.equal(hasFindings(report({ deps: { outdated, unchecked: [] } })), true);
  });

  test('renders every finding, the same way each time', () => {
    const value = report({
      status: status({ states: ['modified', 'behind'], latest: 'v0.2.0', modified: ['@someone`x'] }),
      deps: {
        outdated: [{ ...dependency, tag: 'v1.0.0', latest: 'v1.1.0' }],
        unchecked: [{ ...dependency, name: 'hidden' }],
      },
    });
    const text = renderIssue(value);
    for (const part of ['`modified`', '`behind`', '`@someone x`', '`v1.1.0`', '`hidden`', '`v0.2.0`']) {
      assert.ok(text.includes(part), part);
    }
    assert.equal(renderIssue(structuredClone(value)), text);
  });

  test('names both repositories of a renamed project', () => {
    const renamed = { repo: 'owner/demo', origin: 'owner/new' };
    const text = renderIssue(report({ status: status({ states: ['renamed'], renamed }) }));
    assert.ok(
      text.includes('- `renamed`: `.baseline.json` has `owner/demo`, origin is `owner/new`; run `sync --repo owner/new`'),
      text,
    );
  });

  test('keeps an error message inside a code block', () => {
    const text = renderIssue(report({ status: null, error: 'first\n```\n@someone' }));
    assert.ok(text.includes('## Error\n\n    first\n    ```\n    @someone\n'), text);
  });
});

describe('issue', () => {
  test('is created once, updated when the report changes, and closed', () => {
    const github = fakeGitHub();
    assert.equal(sync(github, behind()), 'created');
    assert.equal(sync(github, behind()), 'unchanged');
    assert.equal(sync(github, behind('v0.3.0')), 'updated');
    assert.equal(github.issues.length, 1);
    assert.equal(github.issues[0].title, ISSUE_TITLE);
    assert.equal(github.issues[0].body, renderIssue(behind('v0.3.0')));

    assert.equal(sync(github, report()), 'closed');
    assert.equal(github.issues[0].state, 'closed');
    assert.deepEqual(github.comments, [{ number: 1, body: 'The project is current.' }]);
    assert.equal(sync(github, report()), 'none');
    assert.equal(github.writes().length, 4);
  });

  test('ignores line endings that GitHub changed', () => {
    const body = renderIssue(behind()).replaceAll('\n', '\r\n');
    assert.equal(sync(fakeGitHub([issue(1, { body })]), behind()), 'unchanged');
  });

  test('leaves other issues and pull requests alone', () => {
    const others = [
      issue(1, { user: { login: 'someone' } }),
      issue(2, { title: 'Baseline drift report' }),
      issue(3, { pull_request: {} }),
    ];
    const github = fakeGitHub(structuredClone(others));
    assert.equal(sync(github, report()), 'none');
    assert.equal(sync(github, behind()), 'created');
    assert.equal(sync(github, report()), 'closed');
    assert.deepEqual(github.issues.slice(0, 3), others);
    assert.ok(github.writes().every((call) => !/\/issues\/[123](\/|$)/.test(call.path)));
  });

  test('is found beyond the first page', () => {
    const issues = Array.from({ length: 100 }, (_, i) => issue(i + 1, { title: 'Other' }));
    const github = fakeGitHub([...issues, issue(101)]);
    assert.equal(sync(github, behind()), 'updated');
    assert.equal(github.issues.length, 101);
  });

  test('is not written when the list cannot be read', () => {
    const github = fakeGitHub([], { fail: (method) => method === 'GET' });
    assert.throws(() => sync(github, behind()), /failed \(HTTP 403\): Forbidden/);
    assert.equal(github.writes().length, 0);
  });

  test('reports a refused write', () => {
    const github = fakeGitHub([], { fail: (method) => method === 'POST' });
    assert.throws(() => sync(github, behind()), /POST repos\/owner\/demo\/issues failed/);
  });
});

describe('maintenance.mjs', () => {
  let source;
  let script;
  let main;

  // A release of this checkout, because the script reads the repository that contains it.
  before(async () => {
    source = createRepository('source');
    for (const path of ['manifest.json', 'shared', 'scripts']) {
      cpSync(join(repo, path), join(source, path), { recursive: true });
    }
    commitAll(source);
    git(source, ['tag', 'v0.1.0']);
    script = join(source, 'scripts/maintenance.mjs');
    ({ main } = await import(pathToFileURL(script).href));
  });

  function adopted() {
    const project = createRepository('project');
    const result = spawnSync(
      process.execPath,
      [
        join(source, 'scripts/baseline.mjs'),
        ...['init', project, '--source', source, '--no-fetch'],
        ...['--repo', 'owner/demo', '--visibility', 'public'],
      ],
      { encoding: 'utf8' },
    );
    assert.equal(result.status, 0, result.stdout + result.stderr);
    commitAll(project);
    return project;
  }

  function broken() {
    const project = adopted();
    writeFileSync(join(project, 'baseline.lock'), 'nonsense\n');
    return project;
  }

  const args = (project) => ['--project', project, '--repo', 'owner/demo'];
  const run = (...extra) => spawnSync(process.execPath, [script, ...extra], { encoding: 'utf8' });

  test('inspect checks the project and skips other owners', () => {
    const project = adopted();
    mkdirSync(join(project, 'crate'));
    writeFileSync(
      join(project, 'crate/Cargo.toml'),
      '[dependencies]\nx = { git = "https://github.com/other/x", tag = "v1.0.0" }\n',
    );
    const value = inspect({ project, source, latest: 'v0.1.0' });
    assert.deepEqual(value.status.states, []);
    assert.equal(value.error, null);
    assert.deepEqual(value.deps, { outdated: [], unchecked: [] });
  });

  test('a renamed repository is in the issue, without the credentials of origin', (t) => {
    t.mock.method(console, 'log', () => {});
    const project = adopted();
    git(project, ['remote', 'add', 'origin', 'https://x-access-token:s3cr3t@github.com/owner/new.git']);
    const github = fakeGitHub();
    assert.equal(main(args(project), { gh: github.run }), 0);
    assert.ok(github.issues[0].body.includes('origin is `owner/new`'), github.issues[0].body);
    assert.doesNotMatch(github.issues[0].body, /s3cr3t/);
  });

  test('inspect turns an evaluation failure into the error', () => {
    const value = inspect({ project: broken(), source, latest: 'v0.1.0' });
    assert.equal(value.status, null);
    assert.match(value.error, /baseline\.lock/);
  });

  test('writes nothing for a current project', (t) => {
    t.mock.method(console, 'log', () => {});
    const github = fakeGitHub();
    assert.equal(main(args(adopted()), { gh: github.run }), 0);
    assert.equal(github.writes().length, 0);
  });

  test('exits 0 with findings', (t) => {
    t.mock.method(console, 'log', () => {});
    const github = fakeGitHub();
    assert.equal(main(args(createRepository('plain')), { gh: github.run }), 0);
    assert.ok(github.issues[0].body.includes('`not-adopted`'));
  });

  test('posts an evaluation error and exits 1', (t) => {
    t.mock.method(console, 'log', () => {});
    t.mock.method(console, 'error', () => {});
    const github = fakeGitHub();
    assert.equal(main(args(broken()), { gh: github.run }), 1);
    assert.equal(github.issues.length, 1);
    assert.match(github.issues[0].body, /## Error\n\n {4}.*baseline\.lock/);
  });

  test('a dry run prints the report and never calls gh', (t) => {
    const output = t.mock.method(console, 'log', () => {});
    t.mock.method(console, 'error', () => {});
    const gh = () => assert.fail('gh was called');
    assert.equal(main([...args(createRepository('plain')), '--dry-run'], { gh }), 0);
    assert.match(output.mock.calls[0].arguments[0], /`not-adopted`/);
    assert.equal(main([...args(broken()), '--dry-run'], { gh }), 1);
    assert.match(output.mock.calls[1].arguments[0], /## Error/);

    const child = run(...args(adopted()), '--dry-run');
    assert.equal(child.status, 0, child.stderr);
    assert.match(child.stdout, /The project is current\./);
  });

  test('rejects wrong arguments with exit code 2', () => {
    for (const extra of [[], ['--project', source], ['--repo', 'a/b'], ['--project', source, '--repo', 'a']]) {
      const child = run(...extra);
      assert.equal(child.status, 2, child.stderr);
      assert.match(child.stderr, /Usage:/);
    }
  });
});

describe('workflow', () => {
  const text = readFileSync(join(repo, '.github/workflows/baseline-maintenance.yml'), 'utf8');

  test('uses the permissions of the caller and actions by major tag', () => {
    assert.doesNotMatch(text, /^\s*permissions:/m);
    const uses = text.match(/uses:.*/g);
    assert.equal(uses.length, 3);
    for (const line of uses) assert.match(line, /^uses: [\w./-]+@v\d+\r?$/);
  });

  test('is run by CI as a dry run', () => {
    const ci = readFileSync(join(repo, '.github/workflows/ci.yml'), 'utf8').replaceAll('\r', '');
    assert.ok(
      ci.includes(
        'maintenance-dry-run:\n    uses: ./.github/workflows/baseline-maintenance.yml\n    with:\n      dry-run: true\n',
      ),
    );
  });
});
