// The drift report of one project, and the issue that shows it; see SPEC.md sections 11 and 15.3.
import { CONFIG_FILE, parseConfig } from './config.mjs';
import { BaselineError } from './errors.mjs';
import { api } from './gh.mjs';
import { checkGitDeps } from './git-deps.mjs';
import { evaluate, readerFor } from './status.mjs';

export const ISSUE_TITLE = 'Baseline drift';

const BOT = 'github-actions[bot]';
const PAGE_SIZE = 100;
const STATES = {
  'not-adopted': 'the project has not adopted baseline',
  modified: 'shared files were edited or removed',
  stale: '`baseline.lock` does not match its release and configuration; run `sync`',
  behind: 'a newer baseline release exists; run `sync`',
};

function ownerOf(project) {
  try {
    return parseConfig(readerFor(project)(CONFIG_FILE)).repo.split('/')[0];
  } catch {
    // Without a readable config there is no owner; `evaluate` reports why.
    return null;
  }
}

export function inspect({ project, source, latest }) {
  let status = null;
  let error = null;
  try {
    status = evaluate({ project, source, latest });
  } catch (failure) {
    error = failure.message;
  }
  const owner = ownerOf(project);
  const deps = owner === null ? { outdated: [], unchecked: [] } : checkGitDeps(project, owner);
  return { status, error, deps };
}

export function hasFindings({ status, error, deps }) {
  return error !== null || (status?.states.length ?? 0) > 0 || deps.outdated.length > 0;
}

// Values come from project files: a code span keeps them from mentioning users or adding markup.
const code = (value) => `\`${String(value).replace(/[`\r\n]+/g, ' ')}\``;

function describeState(state, { renamed }) {
  if (state !== 'renamed') return STATES[state];
  const { repo, origin } = renamed;
  return `\`.baseline.json\` has ${code(repo)}, origin is ${code(origin)}; run ${code(`sync --repo ${origin}`)}`;
}

export function renderIssue(report) {
  const { status, error, deps } = report;
  const lines = [
    'Maintained by the baseline maintenance workflow: updated when the result changes, closed when the project is current.',
  ];
  const section = (title, items) => {
    if (items.length > 0) lines.push('', `## ${title}`, '', ...items);
  };

  if (!hasFindings(report)) lines.push('', 'The project is current.');
  if (status?.version) lines.push('', `Version ${code(status.version)}, latest ${code(status.latest)}.`);
  // Indented, so that no content of the message can end the code block.
  section('Error', error === null ? [] : error.split(/\r?\n/).map((line) => `    ${line}`));
  section(
    'State',
    (status?.states ?? []).map((state) => `- ${code(state)}: ${describeState(state, status)}`),
  );
  section('Modified', (status?.modified ?? []).map((path) => `- ${code(path)}`));
  section('Stale', (status?.stale ?? []).map((path) => `- ${code(path)}`));
  section(
    'Outdated dependencies',
    deps.outdated.map(
      ({ file, name, repo, tag, latest }) =>
        `- ${code(name)} (${code(repo)}) in ${code(file)}: ${code(tag)}, latest ${code(latest)}`,
    ),
  );
  section(
    'Not checked',
    deps.unchecked.map(({ file, name, repo }) => `- ${code(name)} (${code(repo)}) in ${code(file)}`),
  );
  return `${lines.join('\n')}\n`;
}

function request(gh, path, options) {
  const { ok, httpStatus, data } = api(gh, path, options);
  if (!ok) {
    const status = httpStatus === null ? '' : ` (HTTP ${httpStatus})`;
    const reason = data?.message ? `: ${data.message}` : '';
    throw new BaselineError(`${options?.method ?? 'GET'} ${path} failed${status}${reason}`);
  }
  return data;
}

// The open drift issues that this workflow created, oldest first.
function driftIssues(gh, repo) {
  const query = `state=open&creator=${encodeURIComponent(BOT)}&per_page=${PAGE_SIZE}`;
  const found = [];
  for (let page = 1; ; page += 1) {
    const path = `repos/${repo}/issues?${query}&page=${page}`;
    const issues = request(gh, path);
    // Not reading the list must never lead to a second issue.
    if (!Array.isArray(issues)) throw new BaselineError(`GET ${path} returned no list`);
    found.push(...issues);
    if (issues.length < PAGE_SIZE) break;
  }
  return found
    .filter((issue) => !issue.pull_request && issue.title === ISSUE_TITLE && issue.user?.login === BOT)
    .sort((a, b) => a.number - b.number);
}

const normalize = (text) => (text ?? '').replaceAll('\r\n', '\n').trim();

export function syncIssue({ gh, repo, report }) {
  const issues = driftIssues(gh, repo);
  const base = `repos/${repo}/issues`;

  if (!hasFindings(report)) {
    for (const { number } of issues) {
      request(gh, `${base}/${number}/comments`, { method: 'POST', body: { body: 'The project is current.' } });
      request(gh, `${base}/${number}`, {
        method: 'PATCH',
        body: { state: 'closed', state_reason: 'completed' },
      });
    }
    return issues.length > 0 ? 'closed' : 'none';
  }

  const body = renderIssue(report);
  const [issue] = issues;
  if (!issue) {
    request(gh, base, { method: 'POST', body: { title: ISSUE_TITLE, body } });
    return 'created';
  }
  if (normalize(issue.body) === normalize(body)) return 'unchanged';
  request(gh, `${base}/${issue.number}`, { method: 'PATCH', body: { body } });
  return 'updated';
}
