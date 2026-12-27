import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';

import { BaselineError } from '../scripts/lib/errors.mjs';
import { applySettings, checkSettings, parseDesired, run } from '../scripts/lib/settings.mjs';

const root = mkdtempSync(join(tmpdir(), 'baseline-settings-'));
after(() => rmSync(root, { recursive: true, force: true }));

const text = readFileSync(new URL('../settings.json', import.meta.url), 'utf8');
const desired = parseDesired(text);
const [BRANCH_RULESET, TAG_RULESET] = desired.rulesets;

const scan = (status) => ({ status });

/** A repository where nothing is set up, behind a fake `gh`. */
function github({ info = {}, branches = ['main', 'dev'], rulesets = [], refuse = () => null } = {}) {
  const state = {
    info: {
      full_name: 'o/n',
      private: false,
      owner: { type: 'User' },
      description: 'A project',
      topics: ['a'],
      default_branch: 'dev',
      allow_merge_commit: false,
      allow_squash_merge: true,
      allow_rebase_merge: true,
      has_issues: false,
      pull_request_creation_policy: 'all',
      delete_branch_on_merge: false,
      allow_forking: true,
      security_and_analysis: {
        secret_scanning: scan('disabled'),
        secret_scanning_push_protection: scan('disabled'),
      },
      ...info,
    },
    branches,
    rulesets: rulesets.map((ruleset, index) => ({ id: index + 1, ...ruleset })),
    sponsorships: false,
    workflow: { default_workflow_permissions: 'write', can_approve_pull_request_reviews: true },
    actions: { enabled: true, allowed_actions: 'selected', sha_pinning_required: false },
    alerts: false,
    fixes: true,
    reporting: false,
  };
  const writes = [];

  const ok = (data) => ({ status: 0, stdout: data === undefined ? '' : JSON.stringify(data), stderr: '' });
  const error = (code, message) => ({
    status: 1,
    stdout: JSON.stringify({ message }),
    stderr: `gh: ${message} (HTTP ${code})\n`,
  });
  // GitHub leaves out rule parameters that are false.
  const stored = (ruleset) => ({
    ...ruleset,
    rules: ruleset.rules.map(({ type }) => ({ type })).reverse(),
  });

  function graphql({ query, variables }) {
    if (query.startsWith('query')) {
      return ok({ data: { repository: { id: 'R1', hasSponsorshipsEnabled: state.sponsorships } } });
    }
    writes.push({ method: 'POST', path: 'graphql', body: variables });
    const message = refuse('POST', 'graphql', variables);
    if (message) return ok({ data: null, errors: [{ message }] });
    state.sponsorships = variables.enabled;
    return ok({ data: {} });
  }

  function toggle(key, method, data) {
    if (method === 'GET') return state[key] ? ok(data) : error(404, 'Not Found');
    state[key] = method === 'PUT';
    return ok();
  }

  function route(method, path, body) {
    if (path === '') {
      if (method === 'GET') return ok(state.info);
      const { security_and_analysis: analysis, ...fields } = body;
      Object.assign(state.info, fields);
      Object.assign(state.info.security_and_analysis ?? {}, analysis);
      return ok(state.info);
    }
    if (path.startsWith('branches/')) {
      return state.branches.includes(path.slice(9)) ? ok({}) : error(404, 'Branch not found');
    }
    if (path === 'actions/permissions/workflow') {
      if (method === 'PUT') Object.assign(state.workflow, body);
      return ok(state.workflow);
    }
    if (path === 'actions/permissions') {
      if (method === 'PUT') state.actions = body;
      return ok(state.actions);
    }
    if (path === 'vulnerability-alerts') return toggle('alerts', method);
    if (path === 'automated-security-fixes') return toggle('fixes', method, { enabled: true });
    if (path === 'private-vulnerability-reporting') {
      if (method === 'GET') return ok({ enabled: state.reporting });
      return toggle('reporting', method);
    }
    if (path.startsWith('rulesets?')) {
      return ok(state.rulesets.map(({ id, name, target, enforcement }) => ({ id, name, target, enforcement })));
    }
    if (path === 'rulesets') {
      const ruleset = { id: state.rulesets.length + 1, ...stored(body) };
      state.rulesets.push(ruleset);
      return ok(ruleset);
    }
    const id = Number(path.replace('rulesets/', ''));
    const index = state.rulesets.findIndex((ruleset) => ruleset.id === id);
    if (index === -1) return error(404, 'Not Found');
    if (method === 'PUT') state.rulesets[index] = { id, ...stored(body) };
    return ok(state.rulesets[index]);
  }

  const gh = (args, { input }) => {
    assert.deepEqual(args.slice(0, 2), ['api', '--method']);
    const [, , method, url] = args;
    const body = input === undefined ? undefined : JSON.parse(input);
    if (url === 'graphql') {
      assert.equal(method, 'POST');
      return graphql(body);
    }
    assert.ok(url === 'repos/o/n' || url.startsWith('repos/o/n/'), url);
    const path = url.slice('repos/o/n/'.length);
    if (method !== 'GET') {
      writes.push({ method, path, body });
      const message = refuse(method, path, body);
      if (message) return error(422, message);
    }
    return route(method, path, body);
  };
  return { gh, state, writes };
}

const check = (fake, wanted = desired) => checkSettings({ gh: fake.gh, repo: 'o/n', desired: wanted });
const apply = (fake, wanted = desired) => applySettings({ gh: fake.gh, repo: 'o/n', desired: wanted });
const byKey = (items) => Object.fromEntries(items.map((item) => [item.key, item]));
const notOk = (items) => items.filter((item) => item.status !== 'ok').map((item) => `${item.status} ${item.key}`);
const branchKey = `rulesets.${BRANCH_RULESET.name}`;
const deleteKey = 'repository.delete_branch_on_merge';

describe('settings.json', () => {
  test('equals the SPEC 15.5 block', () => {
    const spec = readFileSync(new URL('../SPEC.md', import.meta.url), 'utf8').replaceAll('\r', '');
    const section = spec.slice(spec.indexOf('### 15.5'));
    const [, block] = /```json\n([\s\S]*?)\n```/.exec(section);
    assert.deepEqual(desired, JSON.parse(block));
  });
});

describe('parseDesired', () => {
  test('rejects invalid files with exit code 2', () => {
    const bad = [
      'x',
      '[]',
      '{"other":1}',
      '{"repository":{"other":true}}',
      '{"repository":{"has_issues":"yes"}}',
      '{"actions":[]}',
      '{"rulesets":[{"name":"a"}]}',
      JSON.stringify({ rulesets: [{ ...BRANCH_RULESET, other: 1 }] }),
    ];
    for (const input of bad) {
      assert.throws(
        () => parseDesired(input),
        (error) => error instanceof BaselineError && error.exitCode === 2,
        input,
      );
    }
  });
});

describe('checkSettings', () => {
  test('reports differences and sends no write', () => {
    const fake = github();
    const items = byKey(check(fake));
    assert.deepEqual(fake.writes, []);
    assert.equal(items['repository.default_branch'].status, 'differs');
    assert.equal(items.sponsorships.status, 'differs');
    assert.equal(items[branchKey].status, 'differs');
    assert.equal(items[branchKey].actual, null);
    assert.equal(items['branches.main'].status, 'ok');
    assert.equal(items.description.status, 'ok');
    assert.equal(items['actions.sha_pinning_required'].status, 'ok');
  });

  test('reports a missing value as unknown, and empty description and topics as advice', () => {
    const fake = github({
      info: { pull_request_creation_policy: undefined, description: null, topics: [] },
      branches: ['main'],
    });
    const items = byKey(check(fake));
    assert.equal(items['repository.pull_request_creation_policy'].status, 'unknown');
    assert.equal(items['branches.dev'].status, 'differs');
    assert.equal(items.description.status, 'advice');
    assert.equal(items.topics.status, 'advice');
  });

  test('fails when the repository cannot be read', () => {
    const gh = () => ({ status: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' });
    assert.throws(() => checkSettings({ gh, repo: 'o/n', desired }), /cannot read the repository/);
  });
});

describe('applySettings', () => {
  test('applies everything, and a second run changes nothing', () => {
    const fake = github();
    const items = apply(fake);
    assert.deepEqual(
      items.filter((item) => !['ok', 'applied'].includes(item.status)),
      [],
    );
    assert.equal(fake.state.sponsorships, true);
    assert.equal(fake.state.info.delete_branch_on_merge, true);
    assert.equal(fake.writes.at(-1).body.delete_branch_on_merge, true);
    assert.deepEqual(
      fake.writes.filter((write) => write.path === 'rulesets').map((write) => write.body),
      desired.rulesets,
    );

    fake.writes.length = 0;
    assert.deepEqual(notOk(apply(fake)), []);
    assert.deepEqual(notOk(check(fake)), []);
    assert.deepEqual(fake.writes, []);
  });

  test('accepts an equivalent ruleset under another name without writing one', () => {
    const fake = github({
      rulesets: [
        // As GitHub returns them: reordered, without false parameters.
        { ...BRANCH_RULESET, name: 'protect-main-and-dev', rules: [...BRANCH_RULESET.rules].reverse() },
        { ...TAG_RULESET, name: 'protect-version-tags', rules: [{ type: 'update' }, { type: 'deletion' }] },
      ],
    });
    const items = byKey(apply(fake));
    assert.equal(items[branchKey].status, 'ok');
    assert.match(items[branchKey].reason, /protect-main-and-dev/);
    assert.equal(items[`rulesets.${TAG_RULESET.name}`].status, 'ok');
    assert.equal(items[deleteKey].status, 'applied');
    assert.deepEqual(fake.writes.filter((write) => write.path.startsWith('rulesets')), []);
  });

  test('updates a ruleset with the same name, and leaves others alone', () => {
    const other = { ...BRANCH_RULESET, name: 'other', bypass_actors: [{ actor_id: 5, actor_type: 'RepositoryRole' }] };
    const fake = github({ rulesets: [other, { ...BRANCH_RULESET, enforcement: 'disabled' }] });
    assert.equal(byKey(apply(fake))[branchKey].status, 'applied');
    assert.deepEqual(
      fake.writes.filter((write) => write.path.startsWith('rulesets')).map((write) => `${write.method} ${write.path}`),
      ['PUT rulesets/2', 'POST rulesets'],
    );
  });

  test('skips delete_branch_on_merge when the branch ruleset is refused', () => {
    const fake = github({
      refuse: (method, path, body) => (path === 'rulesets' && body.target === 'branch' ? 'Upgrade' : null),
    });
    const items = byKey(apply(fake));
    assert.equal(items[branchKey].status, 'refused');
    assert.equal(items[branchKey].reason, 'Upgrade (HTTP 422)');
    assert.equal(items[deleteKey].status, 'skipped');
    assert.equal(items[`rulesets.${TAG_RULESET.name}`].status, 'applied');
    assert.equal(fake.state.info.delete_branch_on_merge, false);
    assert.ok(!fake.writes.some((write) => write.body?.delete_branch_on_merge !== undefined));
  });

  test('writes no ruleset when the rulesets cannot be read', () => {
    const fake = github();
    const gh = (args, options) =>
      args[3].includes('/rulesets')
        ? { status: 1, stdout: '', stderr: 'gh: Upgrade (HTTP 403)' }
        : fake.gh(args, options);
    const items = byKey(applySettings({ gh, repo: 'o/n', desired }));
    assert.equal(items[branchKey].status, 'skipped');
    assert.equal(items[deleteKey].status, 'skipped');
    assert.ok(!fake.writes.some((write) => write.path.startsWith('rulesets')));
    assert.equal(byKey(checkSettings({ gh, repo: 'o/n', desired }))[branchKey].status, 'unknown');
  });

  test('skips default_branch and reports a branch that does not exist', () => {
    const fake = github({ branches: ['dev'] });
    const items = byKey(apply(fake));
    assert.equal(items['repository.default_branch'].status, 'skipped');
    assert.equal(items['branches.main'].status, 'skipped');
    assert.equal(fake.state.info.default_branch, 'dev');
  });

  test('reports refused settings and applies the rest', () => {
    const fake = github({
      refuse: (method, path) => (path === 'graphql' || path === 'vulnerability-alerts' ? 'denied' : null),
    });
    const items = byKey(apply(fake));
    assert.equal(items.sponsorships.status, 'refused');
    assert.equal(items.sponsorships.reason, 'denied');
    assert.equal(items.vulnerabilityAlerts.status, 'refused');
    assert.equal(items.automatedSecurityFixes.status, 'applied');
  });

  test('reports a change that did not take effect as refused', () => {
    const fake = github();
    const gh = (args, options) =>
      args[2] === 'PATCH' ? { status: 0, stdout: '{}', stderr: '' } : fake.gh(args, options);
    const item = byKey(applySettings({ gh, repo: 'o/n', desired }))['repository.has_issues'];
    assert.equal(item.status, 'refused');
    assert.equal(item.reason, 'the change did not take effect');
  });

  test('reports previous values, and the differing fields of rulesets', () => {
    const fake = github({ rulesets: [{ ...BRANCH_RULESET, enforcement: 'disabled' }] });
    const tagKey = `rulesets.${TAG_RULESET.name}`;
    const checked = byKey(check(fake));
    assert.deepEqual(checked[branchKey].fields, ['enforcement']);
    assert.deepEqual(checked[tagKey].fields, ['target', 'enforcement', 'bypass_actors', 'conditions', 'rules']);
    assert.ok(Object.values(checked).every((item) => !('previous' in item)));
    assert.ok(!('fields' in checked.sponsorships));

    const applied = apply(fake);
    assert.ok(applied.every((item) => 'previous' in item));
    const items = byKey(applied);
    assert.equal(items['repository.allow_squash_merge'].previous, true);
    assert.equal(items['branches.main'].previous, true);
    assert.equal(items[branchKey].previous.enforcement, 'disabled');
    assert.deepEqual(items[branchKey].fields, ['enforcement']);
    assert.equal(items[tagKey].previous, null);
    assert.ok(apply(fake).every((item) => !('fields' in item)));
  });

  test('keeps enabled and allowed_actions when requiring SHA pinning', () => {
    const fake = github();
    const wanted = { actions: { sha_pinning_required: true } };
    assert.equal(byKey(apply(fake, wanted))['actions.sha_pinning_required'].status, 'applied');
    assert.deepEqual(fake.state.actions, {
      enabled: true,
      allowed_actions: 'selected',
      sha_pinning_required: true,
    });
  });

  test('turns required SHA pinning off', () => {
    const fake = github();
    fake.state.actions.sha_pinning_required = true;
    assert.equal(byKey(check(fake))['actions.sha_pinning_required'].status, 'differs');
    assert.equal(byKey(apply(fake))['actions.sha_pinning_required'].status, 'applied');
    assert.equal(fake.state.actions.sha_pinning_required, false);
  });

  test('applies public items only to public repositories', () => {
    const fake = github({ info: { private: true, security_and_analysis: undefined } });
    const keys = apply(fake).map((item) => item.key);
    assert.deepEqual(keys.filter((key) => /^(public|organizationPrivate)\./.test(key)), []);
    assert.equal(fake.state.info.allow_forking, true);
  });

  test('disables forking only for organization-owned private repositories', () => {
    const owner = { type: 'Organization' };
    const fake = github({ info: { private: true, owner } });
    assert.equal(byKey(apply(fake))['organizationPrivate.allowForking'].status, 'applied');
    assert.equal(fake.state.info.allow_forking, false);
    const open = github({ info: { owner } });
    assert.equal(byKey(apply(open))['organizationPrivate.allowForking'], undefined);
  });
});

describe('run', () => {
  const source = join(root, 'source');
  const invoke = async (t, fake, values) => {
    const log = t.mock.method(console, 'log', () => {});
    const code = await run(['o/n'], values, { gh: fake.gh });
    const lines = log.mock.calls.map((call) => call.arguments[0]);
    log.mock.restore();
    return { code, lines };
  };

  test('exits 4 on differences, 0 after applying and 1 on a refusal', async (t) => {
    const fake = github();
    const first = await invoke(t, fake, {});
    assert.equal(first.code, 4);
    assert.ok(first.lines.includes('differs: repository.default_branch: expected main, actual dev'));
    assert.equal((await invoke(t, fake, { apply: true })).code, 0);
    assert.deepEqual(await invoke(t, fake, {}), { code: 0, lines: ['all settings match: o/n'] });
    const refused = github({ refuse: () => 'no' });
    assert.equal((await invoke(t, refused, { apply: true })).code, 1);
  });

  test('prints old and new values, and missing rulesets', async (t) => {
    const fake = github();
    const first = await invoke(t, fake, {});
    assert.ok(first.lines.includes(`differs: ${branchKey}: does not exist`));
    assert.ok(!first.lines.some((line) => line.startsWith('all settings match')));
    const { lines } = await invoke(t, fake, { apply: true });
    assert.ok(lines.includes('applied: repository.allow_squash_merge: true -> false'));
    assert.ok(lines.includes('applied: sponsorships: false -> true'));
    assert.ok(lines.includes(`applied: ${branchKey}: does not exist -> created`));
    assert.ok(!lines.some((line) => line.startsWith('all settings match')));
  });

  test('prints one part per differing ruleset field', async (t) => {
    const changed = { ...BRANCH_RULESET, enforcement: 'disabled', rules: [{ type: 'deletion' }] };
    const fake = github({ rulesets: [changed, TAG_RULESET] });
    const rules = '[{"type":"deletion"},{"type":"non_fast_forward"}]';
    const first = await invoke(t, fake, {});
    assert.ok(
      first.lines.includes(
        `differs: ${branchKey}: enforcement: expected active, actual disabled; ` +
          `rules: expected ${rules}, actual [{"type":"deletion"}]`,
      ),
    );
    const { lines } = await invoke(t, fake, { apply: true });
    assert.ok(
      lines.includes(
        `applied: ${branchKey}: enforcement: disabled -> active; rules: [{"type":"deletion"}] -> ${rules}`,
      ),
    );
  });

  test('prints the match line after advice lines', async (t) => {
    const fake = github({ info: { topics: [] } });
    await invoke(t, fake, { apply: true });
    assert.deepEqual(await invoke(t, fake, {}), {
      code: 0,
      lines: ['advice: topics: empty; set it by hand', 'all settings match: o/n'],
    });
  });

  test('prints JSON', async (t) => {
    const { lines } = await invoke(t, github(), { json: true });
    const output = JSON.parse(lines[0]);
    assert.equal(output.repo, 'o/n');
    assert.deepEqual(Object.keys(output.items[0]), ['key', 'status', 'expected', 'actual', 'reason']);
  });

  test('exits 2 for a bad argument or settings file', async () => {
    const usage = (error) => error instanceof BaselineError && error.exitCode === 2;
    await assert.rejects(run(['nope'], {}), usage);
    await assert.rejects(run(['o/n'], { source }), usage);
    writeFileSync(join(root, 'settings.json'), '{"other":1}');
    await assert.rejects(run(['o/n'], { source: root }), usage);
  });
});
