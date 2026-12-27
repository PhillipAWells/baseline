// `fleet`: reports every repository of an owner; see SPEC.md section 10.6.
// Its output names private repositories, and it never runs code from a repository it inspects.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BaselineError } from './errors.mjs';
import { api, gh as runGh } from './gh.mjs';
import { git } from './git.mjs';
import { inspect } from './report.mjs';
import { checkSettings, parseDesired } from './settings.mjs';
import { openSource } from './status.mjs';

export const options = {
  owner: { type: 'string' },
  exclude: { type: 'string', multiple: true },
  'enable-schedules': { type: 'boolean' },
  json: { type: 'boolean' },
};

const SCHEDULE = 'maintenance.yml';
const SCHEDULE_PATH = `.github/workflows/${SCHEDULE}`;
const LOGIN = /^[A-Za-z0-9_.-]+$/;
const SLUG = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const ORIGIN = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/]+\/[^/]+?)(?:\.git)?\/?$/i;
const INFORMATIONAL = new Set(['not-adopted', 'empty']);

/** The slug of the source repository's `origin`, or null. */
function sourceSlug(source) {
  const { status, stdout } = git(source, ['remote', 'get-url', 'origin'], { allowFailure: true });
  return status === 0 ? (ORIGIN.exec(stdout.trim())?.[1] ?? null) : null;
}

function listRepositories(gh, owner) {
  const args = ['repo', 'list', owner, '--no-archived', '--source', '--limit', '1000', '--json', 'nameWithOwner'];
  const { stdout } = gh(args);
  return JSON.parse(stdout)
    .map((repository) => repository.nameWithOwner)
    .sort((a, b) => a.localeCompare(b));
}

/** Shallow clone of `dev`, else of the default branch. Returns whether `dev` exists. */
function clone(gh, slug, directory) {
  // A relative global core.hooksPath would otherwise run hooks of the cloned repository.
  const args = ['repo', 'clone', slug, directory, '--', '--quiet', '--depth', '1'];
  const safe = ['--config', 'core.hooksPath=/dev/null'];
  const result = gh([...args, '--branch', 'dev', ...safe], { allowFailure: true });
  if (result.status === 0) return true;
  // Any other failure must not pass for a missing branch.
  if (!/Remote branch dev not found/i.test(result.stderr)) {
    throw new BaselineError(`cannot clone: ${result.stderr.trim() || `exit status ${result.status}`}`);
  }
  rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
  gh([...args, ...safe]);
  return false;
}

const hasCommit = (directory) =>
  git(directory, ['rev-parse', '--verify', '--quiet', 'HEAD'], { allowFailure: true }).status === 0;

function workflowState(gh, slug) {
  for (let page = 1; ; page += 1) {
    const response = api(gh, `repos/${slug}/actions/workflows?per_page=100&page=${page}`);
    const workflows = response.data?.workflows;
    if (!response.ok || !Array.isArray(workflows)) {
      const status = response.httpStatus === null ? '' : ` (HTTP ${response.httpStatus})`;
      throw new BaselineError(`cannot read the workflows${status}`);
    }
    const found = workflows.find((workflow) => workflow.path === SCHEDULE_PATH);
    if (found) return found.state === 'deleted' ? null : found.state;
    if (workflows.length < 100) return null;
  }
}

function checkSchedule({ gh, slug, unmanaged, enableSchedules, entry }) {
  const state = workflowState(gh, slug);
  if (state === null) {
    if (!unmanaged.includes(SCHEDULE_PATH)) entry.states.push('schedule-missing');
  } else if (state === 'disabled_inactivity' && enableSchedules) {
    try {
      gh(['workflow', 'enable', SCHEDULE, '-R', slug]);
    } catch (error) {
      entry.states.push('schedule-disabled');
      throw error;
    }
    entry.details.push('schedule re-enabled');
  } else if (state !== 'active') {
    entry.states.push('schedule-disabled');
    entry.details.push(`schedule: ${state}`);
  }
}

/** Adds the findings of one repository to `entry`. */
function visit({ gh, source, latest, desired, enableSchedules }, directory, entry) {
  const slug = entry.repo;
  const onDev = clone(gh, slug, directory);
  if (!hasCommit(directory)) {
    entry.states.push('empty');
    return;
  }
  if (!onDev) entry.states.push('no-dev-branch');

  const { status, error, deps } = inspect({ project: directory, source, latest });
  for (const { file, name, repo, tag, latest: newest } of deps.outdated) {
    entry.details.push(`${file}: ${name} (${repo}) ${tag}, latest ${newest}`);
  }
  if (deps.outdated.length > 0) entry.states.push('outdated-dependencies');
  for (const { file, name, repo } of deps.unchecked) {
    entry.details.push(`${file}: ${name} (${repo}) not checked`);
  }
  if (error !== null) throw new BaselineError(error);

  entry.version = status.version;
  entry.states.push(...status.states);
  for (const key of ['modified', 'stale']) {
    for (const path of status[key]) entry.details.push(`${key}: ${path}`);
  }
  if (status.states.includes('not-adopted')) return;

  const differing = checkSettings({ gh, repo: slug, desired }).filter(
    (item) => item.status === 'differs' || item.status === 'unknown',
  );
  for (const item of differing) entry.details.push(`setting ${item.status}: ${item.key}`);
  if (differing.length > 0) entry.states.push('settings');

  checkSchedule({ gh, slug, unmanaged: status.unmanaged, enableSchedules, entry });
}

export function survey({ gh, source, latest, owner, exclude = [], desired, enableSchedules = false }) {
  const skipped = new Set(
    [sourceSlug(source), ...exclude].filter(Boolean).map((slug) => slug.toLowerCase()),
  );
  const context = { gh, source, latest, desired, enableSchedules };

  return listRepositories(gh, owner)
    .filter((slug) => !skipped.has(slug.toLowerCase()))
    .map((repo) => {
      const entry = { repo, version: null, states: [], details: [] };
      let temporary;
      try {
        temporary = mkdtempSync(join(tmpdir(), 'baseline-fleet-'));
        visit(context, join(temporary, 'repo'), entry);
      } catch (error) {
        entry.states.push('error');
        entry.details.push(error.message);
      } finally {
        if (temporary) {
          try {
            rmSync(temporary, { recursive: true, force: true, maxRetries: 3 });
          } catch (error) {
            entry.states.push('error');
            entry.details.push(`cannot remove ${temporary}: ${error.message}`);
          }
        }
      }
      return entry;
    });
}

function exitCode(report) {
  const states = report.flatMap((entry) => entry.states);
  if (states.includes('error')) return 1;
  return states.some((state) => !INFORMATIONAL.has(state)) ? 4 : 0;
}

function readDesired(source) {
  let text;
  try {
    text = readFileSync(join(source, 'settings.json'), 'utf8');
  } catch (error) {
    throw new BaselineError(`settings.json: cannot read it: ${error.message}`, 2);
  }
  return parseDesired(text);
}

function currentLogin(gh) {
  const { ok, data } = api(gh, 'user');
  if (!ok || !data?.login) throw new BaselineError('cannot read the gh login; pass --owner');
  return data.login;
}

export async function run(positionals, values, { gh = runGh, env = process.env } = {}) {
  if (env.GITHUB_ACTIONS === 'true') {
    throw new BaselineError('fleet does not run in GitHub Actions: its output names private repositories', 2);
  }
  const exclude = values.exclude ?? [];
  if (positionals.length > 0) throw new BaselineError('fleet takes no arguments', 2);
  if (values.owner !== undefined && !LOGIN.test(values.owner)) {
    throw new BaselineError('--owner must be a login', 2);
  }
  if (!exclude.every((slug) => SLUG.test(slug))) {
    throw new BaselineError('--exclude must be <owner/repo>', 2);
  }

  const { source, latest } = openSource(values);
  const desired = readDesired(source);
  const owner = values.owner ?? currentLogin(gh);
  const enableSchedules = values['enable-schedules'] ?? false;
  const report = survey({ gh, source, latest, owner, exclude, desired, enableSchedules });

  if (values.json) {
    console.log(JSON.stringify(report));
  } else {
    for (const { repo, version, states, details } of report) {
      const release = version === null ? '' : ` ${version}`;
      console.log(`${repo}${release}: ${states.join(', ') || 'current'}`);
      for (const detail of details) console.log(`  ${detail.replaceAll('\n', '\n  ')}`);
    }
  }
  return exitCode(report);
}
