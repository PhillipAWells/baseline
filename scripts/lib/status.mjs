// `status`, and what every command needs to read a project and the baseline source.
import { readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG_FILE, parseConfig } from './config.mjs';
import { BaselineError } from './errors.mjs';
import { compareVersions, fetchTags, git, latestTag, tagCommit } from './git.mjs';
import { LOCK_FILE, parseLock } from './lock.mjs';
import { findModified, findStale, loadExpected } from './plan.mjs';

export const options = { json: { type: 'boolean' } };

const OWN_SOURCE = fileURLToPath(new URL('../..', import.meta.url));

// The GitHub forms of an origin URL. Only the slug is captured: the URL may hold credentials,
// so it is never printed.
const ORIGIN =
  /^(?:https:\/\/(?:[^/]*@)?github\.com\/|ssh:\/\/(?:[^/]*@)?github\.com(?::\d+)?\/|git@github\.com:)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i;

// The `owner/name` of a GitHub `origin`, else null.
export function originSlug(project) {
  const { status, stdout } = git(project, ['remote', 'get-url', 'origin'], { allowFailure: true });
  return status === 0 ? (ORIGIN.exec(stdout.trim())?.[1] ?? null) : null;
}

// `{ repo, origin }` when `origin` names a GitHub repository other than `repo`, else null.
export function findRename(project, repo) {
  const origin = originSlug(project);
  return origin !== null && origin.toLowerCase() !== repo.toLowerCase() ? { repo, origin } : null;
}

export const renamedLine = ({ repo, origin }) =>
  `renamed: .baseline.json has ${repo}, origin is ${origin}; run sync --repo ${origin}`;

export function projectPath(positionals) {
  if (positionals.length !== 1) throw new BaselineError('expected one <project-path>', 2);
  const project = resolve(positionals[0]);
  if (!statSync(project, { throwIfNoEntry: false })?.isDirectory()) {
    throw new BaselineError(`${positionals[0]} is not a directory`, 2);
  }
  return project;
}

export function readerFor(project) {
  return (path) => {
    try {
      return readFileSync(join(project, path), 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
      throw error;
    }
  };
}

// The source repository and its latest release, after fetching tags.
export function openSource(values) {
  const source = values.source ? resolve(values.source) : OWN_SOURCE;
  if (!values['no-fetch'] && !fetchTags(source)) {
    console.error('baseline: warning: cannot fetch tags in the source repository');
  }
  const latest = latestTag(source);
  if (latest === null) throw new BaselineError('the source repository has no release tag', 2);
  return { source, latest };
}

function hasCommit(source, commit) {
  return git(source, ['cat-file', '-e', `${commit}^{commit}`], { allowFailure: true }).status === 0;
}

export function evaluate({ project, source, latest }) {
  const read = readerFor(project);
  const configText = read(CONFIG_FILE);
  const lockText = read(LOCK_FILE);
  const config = configText === null ? null : parseConfig(configText);
  const unmanaged = config?.unmanaged ?? [];
  const result = { version: null, latest, states: [], modified: [], stale: [], unmanaged };
  if (config === null || lockText === null) return { ...result, states: ['not-adopted'] };

  const lock = parseLock(lockText);
  const skipped = new Set(unmanaged);
  const owned = lock.entries.filter((entry) => !skipped.has(entry.path));
  result.version = lock.version;
  result.modified = findModified({ ...lock, entries: owned }, read);

  const { version, commit } = lock;
  if (tagCommit(source, version) !== commit || !hasCommit(source, commit)) {
    result.stale = [LOCK_FILE];
  } else {
    // The whole lock: an entry that became unmanaged makes the project stale.
    result.stale = findStale(lock, loadExpected({ source, commit, version, config }));
  }

  if (result.modified.length > 0) result.states.push('modified');
  if (result.stale.length > 0) result.states.push('stale');
  if (compareVersions(version, latest) < 0) result.states.push('behind');
  const renamed = findRename(project, config.repo);
  if (renamed) {
    result.states.push('renamed');
    result.renamed = renamed;
  }
  return result;
}

function exitCode(states) {
  if (states.includes('not-adopted')) return 5;
  if (['modified', 'stale', 'renamed'].some((state) => states.includes(state))) return 4;
  return states.includes('behind') ? 3 : 0;
}

export async function run(positionals, values) {
  const project = projectPath(positionals);
  // `renamed` is not one of the keys of `--json`.
  const { renamed, ...result } = evaluate({ project, ...openSource(values) });

  if (values.json) {
    console.log(JSON.stringify(result));
  } else {
    console.log(`version: ${result.version ?? 'none'} (latest ${result.latest})`);
    console.log(`state: ${result.states.join(', ') || 'current'}`);
    for (const key of ['modified', 'stale', 'unmanaged']) {
      for (const path of result[key]) console.log(`${key}: ${path}`);
    }
    if (renamed) console.log(renamedLine(renamed));
  }
  return exitCode(result.states);
}
