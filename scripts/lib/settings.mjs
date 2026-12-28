// `settings`: compares a GitHub repository with settings.json and applies the differences.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BaselineError } from './errors.mjs';
import { api, gh as runGh } from './gh.mjs';

export const options = { apply: { type: 'boolean' }, json: { type: 'boolean' } };

const SETTINGS_FILE = 'settings.json';
const OWN_SOURCE = fileURLToPath(new URL('../..', import.meta.url));
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const boolean = (value) => typeof value === 'boolean';
const string = (value) => typeof value === 'string' && value !== '';
const list = (check) => (value) => Array.isArray(value) && value.every(check);
const oneOf = (...values) => (value) => values.includes(value);

const RULESET = {
  name: string,
  target: oneOf('branch', 'tag'),
  enforcement: oneOf('active', 'evaluate', 'disabled'),
  bypass_actors: list(isObject),
  conditions: isObject,
  rules: list((rule) => isObject(rule) && string(rule.type)),
};

// The parts of a ruleset that are compared; rulesets are matched by name.
const RULESET_FIELDS = Object.keys(RULESET).filter((key) => key !== 'name');

const SCHEMA = {
  branches: list(string),
  repository: {
    default_branch: string,
    allow_merge_commit: boolean,
    allow_squash_merge: boolean,
    allow_rebase_merge: boolean,
    has_issues: boolean,
    pull_request_creation_policy: oneOf('all', 'collaborators_only'),
    delete_branch_on_merge: boolean,
  },
  sponsorships: boolean,
  actions: {
    default_workflow_permissions: oneOf('read', 'write'),
    can_approve_pull_request_reviews: boolean,
    sha_pinning_required: boolean,
  },
  vulnerabilityAlerts: boolean,
  automatedSecurityFixes: boolean,
  public: { secretScanning: boolean, pushProtection: boolean, privateVulnerabilityReporting: boolean },
  organizationPrivate: { allowForking: boolean },
  rulesets: list(isObject),
};

function fail(message) {
  throw new BaselineError(`${SETTINGS_FILE}: ${message}`, 2);
}

function validate(value, schema, name) {
  if (typeof schema === 'function') {
    if (!schema(value)) fail(`invalid value for "${name}"`);
    return;
  }
  if (!isObject(value)) fail(name ? `"${name}" must be an object` : 'must be a JSON object');
  for (const [key, child] of Object.entries(value)) {
    const path = name ? `${name}.${key}` : key;
    if (!Object.hasOwn(schema, key)) fail(`unknown key "${path}"`);
    validate(child, schema[key], path);
  }
}

export function parseDesired(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    fail(`invalid JSON: ${error.message}`);
  }
  validate(data, SCHEMA, '');
  for (const ruleset of data.rulesets ?? []) {
    validate(ruleset, RULESET, 'rulesets');
    for (const key of Object.keys(RULESET)) {
      if (!Object.hasOwn(ruleset, key)) fail(`a ruleset lacks "${key}"`);
    }
  }
  return data;
}

// JSON with sorted object keys, for comparing values.
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (!isObject(value)) return JSON.stringify(value) ?? 'undefined';
  const entries = Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`);
  return `{${entries.join(',')}}`;
}

const same = (a, b) => canonical(a) === canonical(b);
const sorted = (values) => [...values].sort((a, b) => canonical(a).localeCompare(canonical(b)));

// The comparable form of a ruleset. GitHub reorders lists and omits parameters that are false.
function normalizeRuleset({ target, enforcement, bypass_actors, conditions, rules }) {
  return {
    target,
    enforcement,
    bypass_actors: bypass_actors && sorted(bypass_actors),
    conditions: Object.fromEntries(
      Object.entries(conditions ?? {}).map(([name, condition]) => [
        name,
        Object.fromEntries(
          Object.entries(condition).map(([key, value]) => [key, Array.isArray(value) ? sorted(value) : value]),
        ),
      ]),
    ),
    rules: sorted(
      (rules ?? []).map(({ type, parameters = {} }) => {
        const set = Object.entries(parameters).filter(([, value]) => value !== false);
        return set.length > 0 ? { type, parameters: Object.fromEntries(set) } : { type };
      }),
    ),
  };
}

function reasonFor({ httpStatus, data }) {
  const details = (Array.isArray(data?.errors) ? data.errors : []).map((error) =>
    typeof error === 'string' ? error : (error.message ?? JSON.stringify(error)),
  );
  const message = [data?.message, ...details].filter(Boolean).join('; ') || 'the request failed';
  return httpStatus === null ? message : `${message} (HTTP ${httpStatus})`;
}

// Reads and writes of one repository.
function client(gh, repo) {
  const base = `repos/${repo}`;
  const rest = (path, options) => api(gh, path ? `${base}/${path}` : base, options);
  const graphql = (query, variables) =>
    api(gh, 'graphql', { method: 'POST', body: { query, variables } });
  const send = (path, method, body) => rest(path, { method, body });
  return { rest, graphql, send };
}

/** `{ value }` when GitHub returned it, else `{ error }`. */
function read(response, pick) {
  if (!response.ok) return { error: reasonFor(response) };
  const value = pick(response.data);
  return value === undefined || value === null
    ? { error: 'GitHub did not return the value' }
    : { value };
}

/** A switch read with GET, where 404 means off. */
function readSwitch(response, pick) {
  if (!response.ok && response.httpStatus === 404) return { value: false };
  return read(response, pick);
}

const branchExists = (github, branch) =>
  readSwitch(github.rest(`branches/${encodeURIComponent(branch)}`), () => true);

/** Each desired ruleset against the repository's own: matched by name, else by equal content. */
function readRulesets(github, desired) {
  const listed = read(github.rest('rulesets?includes_parents=false&per_page=100'), (data) =>
    Array.isArray(data) ? data : null,
  );
  const cache = new Map();
  const detail = (id) => {
    if (!cache.has(id)) {
      cache.set(id, read(github.rest(`rulesets/${id}`), (data) => (data?.rules ? data : null)));
    }
    return cache.get(id);
  };

  return desired.map((ruleset) => {
    const expected = normalizeRuleset(ruleset);
    if (listed.error) return { ruleset, expected, error: listed.error };

    const named = listed.value.find((other) => other.name === ruleset.name);
    const candidates = named
      ? [named]
      : listed.value.filter(
          (other) => other.target === ruleset.target && other.enforcement === ruleset.enforcement,
        );
    let failure = null;
    for (const candidate of candidates) {
      const found = detail(candidate.id);
      if (found.error) {
        failure = found.error;
        continue;
      }
      const actual = normalizeRuleset(found.value);
      // GitHub hides the bypass list from people who cannot edit the ruleset.
      if (actual.bypass_actors === undefined) {
        failure = 'GitHub did not return the bypass list';
      } else if (named || same(actual, expected)) {
        const note = named ? null : `satisfied by the ruleset "${candidate.name}"`;
        return { ruleset, expected, id: candidate.id, actual, note };
      }
    }
    if (failure !== null) return { ruleset, expected, id: named?.id, error: failure };
    return { ruleset, expected, actual: null };
  });
}

const rulesetInPlace = (entry) => !entry.error && same(entry.actual, entry.expected);

function branchRulesetMissing(github, desired) {
  const wanted = (desired.rulesets ?? []).filter((ruleset) => ruleset.target === 'branch');
  if (wanted.length > 0 && readRulesets(github, wanted).every(rulesetInPlace)) return null;
  return 'the branch ruleset is not in place, so merging dev into main would delete dev';
}

/**
 * The current state as entries `{ key, expected, actual, error, note, write, blocked }`, in apply
 * order. `write` changes the setting; `blocked` returns why it must not be written now, or null.
 */
function snapshot(github, desired) {
  const response = github.rest('');
  if (!response.ok || !isObject(response.data)) {
    throw new BaselineError(`cannot read the repository: ${reasonFor(response)}`);
  }
  const info = response.data;
  const isPublic = info.private === false;
  const isOrganization = info.owner?.type === 'Organization';
  const entries = [];
  const add = (key, expected, state, extra) => {
    entries.push({ key, expected, actual: state.value ?? null, error: state.error, ...extra });
  };
  const field = (value) =>
    value === undefined || value === null ? { error: 'GitHub did not return the value' } : { value };
  const patch = (body) => github.send('', 'PATCH', body);
  const toggle = (path, on) => github.send(path, on ? 'PUT' : 'DELETE');

  const { delete_branch_on_merge: deleteBranch, ...repository } = desired.repository ?? {};
  for (const [name, expected] of Object.entries(repository)) {
    const extra = { write: () => patch({ [name]: expected }) };
    if (name === 'default_branch') {
      extra.blocked = () => {
        const exists = branchExists(github, expected);
        if (exists.value === true) return null;
        return exists.error ?? `the branch ${expected} does not exist`;
      };
    }
    add(`repository.${name}`, expected, field(info[name]), extra);
  }

  if (desired.sponsorships !== undefined) {
    const [owner, name] = info.full_name.split('/');
    const found = read(
      github.graphql(
        'query($owner:String!,$name:String!){repository(owner:$owner,name:$name){id hasSponsorshipsEnabled}}',
        { owner, name },
      ),
      (data) => data?.data?.repository,
    );
    const state = found.error ? found : field(found.value.hasSponsorshipsEnabled);
    add('sponsorships', desired.sponsorships, state, {
      write: () =>
        found.error
          ? { ok: false, httpStatus: null, data: { message: found.error } }
          : github.graphql(
              'mutation($id:ID!,$enabled:Boolean!){updateRepository(input:{repositoryId:$id,hasSponsorshipsEnabled:$enabled}){repository{hasSponsorshipsEnabled}}}',
              { id: found.value.id, enabled: desired.sponsorships },
            ),
    });
  }

  const { sha_pinning_required: pinning, ...workflow } = desired.actions ?? {};
  if (Object.keys(workflow).length > 0) {
    const current = github.rest('actions/permissions/workflow');
    for (const [name, expected] of Object.entries(workflow)) {
      add(`actions.${name}`, expected, read(current, (data) => data?.[name]), {
        write: () => github.send('actions/permissions/workflow', 'PUT', { [name]: expected }),
      });
    }
  }
  if (pinning !== undefined) {
    const state = read(github.rest('actions/permissions'), (data) => data?.sha_pinning_required);
    add('actions.sha_pinning_required', pinning, state, {
      write: () => {
        // PUT requires `enabled`, so the other permissions are sent back unchanged.
        const current = github.rest('actions/permissions');
        if (!current.ok || typeof current.data?.enabled !== 'boolean') return current;
        const { enabled, allowed_actions } = current.data;
        const body = { enabled, allowed_actions, sha_pinning_required: pinning };
        return github.send('actions/permissions', 'PUT', body);
      },
    });
  }

  if (desired.vulnerabilityAlerts !== undefined) {
    const state = readSwitch(github.rest('vulnerability-alerts'), () => true);
    add('vulnerabilityAlerts', desired.vulnerabilityAlerts, state, {
      write: () => toggle('vulnerability-alerts', desired.vulnerabilityAlerts),
    });
  }
  if (desired.automatedSecurityFixes !== undefined) {
    const state = readSwitch(github.rest('automated-security-fixes'), (data) => data?.enabled);
    add('automatedSecurityFixes', desired.automatedSecurityFixes, state, {
      write: () => toggle('automated-security-fixes', desired.automatedSecurityFixes),
    });
  }

  if (isPublic) {
    const scanning = { secretScanning: 'secret_scanning', pushProtection: 'secret_scanning_push_protection' };
    for (const [name, expected] of Object.entries(desired.public ?? {})) {
      if (name === 'privateVulnerabilityReporting') {
        const path = 'private-vulnerability-reporting';
        add(`public.${name}`, expected, read(github.rest(path), (data) => data?.enabled), {
          write: () => toggle(path, expected),
        });
        continue;
      }
      const status = info.security_and_analysis?.[scanning[name]]?.status;
      add(`public.${name}`, expected, field(status && status === 'enabled'), {
        write: () =>
          patch({
            security_and_analysis: { [scanning[name]]: { status: expected ? 'enabled' : 'disabled' } },
          }),
      });
    }
  }

  const forking = desired.organizationPrivate?.allowForking;
  if (!isPublic && isOrganization && forking !== undefined) {
    add('organizationPrivate.allowForking', forking, field(info.allow_forking), {
      write: () => patch({ allow_forking: forking }),
    });
  }

  for (const entry of readRulesets(github, desired.rulesets ?? [])) {
    const { ruleset, expected, id, note } = entry;
    add(`rulesets.${ruleset.name}`, expected, { value: entry.actual, error: entry.error }, {
      note,
      ruleset: true,
      // Without the existing rulesets a write could duplicate one.
      blocked: () => (entry.error ? `cannot read the rulesets: ${entry.error}` : null),
      write: () =>
        id === undefined
          ? github.send('rulesets', 'POST', ruleset)
          : github.send(`rulesets/${id}`, 'PUT', ruleset),
    });
  }

  if (deleteBranch !== undefined) {
    add('repository.delete_branch_on_merge', deleteBranch, field(info.delete_branch_on_merge), {
      blocked: () => (deleteBranch ? branchRulesetMissing(github, desired) : null),
      write: () => patch({ delete_branch_on_merge: deleteBranch }),
    });
  }

  for (const branch of desired.branches ?? []) {
    add(`branches.${branch}`, true, branchExists(github, branch), {
      blocked: () => 'the branch does not exist; create and push it',
    });
  }

  // Set per project, so only their absence is reported.
  for (const [key, value] of [
    ['description', info.description ?? ''],
    ['topics', info.topics ?? []],
  ]) {
    entries.push({ key, expected: null, actual: value, manual: true });
  }
  return entries;
}

const matches = (entry) => !entry.error && same(entry.actual, entry.expected);

/** The ruleset fields in which `value` differs from `expected`; all of them when there is none. */
function differingFields(expected, value) {
  if (value === null) return RULESET_FIELDS;
  return RULESET_FIELDS.filter((name) => !same(expected[name], value[name]));
}

/** `before` holds the values read ahead of any change; only `--apply` has it. */
function item(entry, status, reason = null, before = null) {
  const { key, expected, actual } = entry;
  const result = { key, status, expected, actual, reason };
  if (before) result.previous = before.get(key) ?? null;
  if (entry.ruleset && status !== 'ok') {
    // An applied ruleset now matches, so its fields are those the run changed.
    const compared = status === 'applied' ? result.previous : actual;
    result.fields = entry.error ? [] : differingFields(expected, compared);
  }
  return result;
}

function manualItem(entry, before) {
  return entry.actual.length > 0
    ? item(entry, 'ok', null, before)
    : item(entry, 'advice', 'empty; set it by hand', before);
}

export function checkSettings({ gh, repo, desired }) {
  return snapshot(client(gh, repo), desired).map((entry) => {
    if (entry.manual) return manualItem(entry);
    if (matches(entry)) return item(entry, 'ok', entry.note ?? null);
    if (entry.error) return item(entry, 'unknown', entry.error);
    const missing = entry.key.startsWith('branches.') ? 'the branch does not exist' : null;
    return item(entry, 'differs', missing);
  });
}

export function applySettings({ gh, repo, desired }) {
  const github = client(gh, repo);
  const skipped = new Map();
  const written = new Map();
  const before = new Map();
  for (const entry of snapshot(github, desired)) {
    before.set(entry.key, entry.actual);
    if (entry.manual || matches(entry)) continue;
    const blocked = entry.blocked?.() ?? null;
    if (blocked !== null) skipped.set(entry.key, blocked);
    else if (entry.write) written.set(entry.key, entry.write());
    else skipped.set(entry.key, entry.error ?? 'it cannot be set by this command');
  }

  return snapshot(github, desired).map((entry) => {
    if (entry.manual) return manualItem(entry, before);
    const response = written.get(entry.key);
    if (matches(entry)) {
      return response
        ? item(entry, 'applied', null, before)
        : item(entry, 'ok', entry.note ?? null, before);
    }
    if (skipped.has(entry.key)) return item(entry, 'skipped', skipped.get(entry.key), before);
    let reason = entry.error ?? 'the change did not take effect';
    if (response && !response.ok) reason = reasonFor(response);
    return item(entry, 'refused', reason, before);
  });
}

function exitCode(items) {
  const statuses = new Set(items.map((entry) => entry.status));
  if (statuses.has('refused') || statuses.has('skipped')) return 1;
  return statuses.has('differs') || statuses.has('unknown') ? 4 : 0;
}

function format(value) {
  if (value === null) return 'unknown';
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

/** What a text line says about the values of an item, or null. */
function describeValues({ status, expected, actual, previous, fields }) {
  const applied = status === 'applied';
  const compare = (wanted, before, now) =>
    applied ? `${format(before)} -> ${format(now)}` : `expected ${format(wanted)}, actual ${format(now)}`;
  if (fields === undefined) return expected === null ? null : compare(expected, previous, actual);
  // No fields: the ruleset could not be read, and the reason says why.
  if (fields.length === 0) return null;
  if ((applied ? previous : actual) === null) {
    return applied ? 'does not exist -> created' : 'does not exist';
  }
  return fields
    .map((name) => `${name}: ${compare(expected[name], previous?.[name], actual[name])}`)
    .join('; ');
}

function line(entry) {
  const { key, status, reason } = entry;
  const detail = [describeValues(entry), reason].filter(Boolean).join('; ');
  return detail ? `${status}: ${key}: ${detail}` : `${status}: ${key}`;
}

function readDesired(source) {
  let text;
  try {
    text = readFileSync(join(source, SETTINGS_FILE), 'utf8');
  } catch (error) {
    fail(`cannot read it: ${error.message}`);
  }
  return parseDesired(text);
}

export async function run(positionals, values, { gh = runGh } = {}) {
  if (positionals.length !== 1 || !REPO.test(positionals[0])) {
    throw new BaselineError('expected one <owner/repo>', 2);
  }
  const [repo] = positionals;
  const desired = readDesired(values.source ? resolve(values.source) : OWN_SOURCE);
  const items = (values.apply ? applySettings : checkSettings)({ gh, repo, desired });

  if (values.json) {
    console.log(JSON.stringify({ repo, items }));
  } else {
    for (const entry of items) {
      if (entry.status !== 'ok') console.log(line(entry));
    }
    if (items.every((entry) => entry.status === 'ok' || entry.status === 'advice')) {
      console.log(`all settings match: ${repo}`);
    }
  }
  return exitCode(items);
}
