// `init`, and how `init` and `sync` load a release and apply planned changes.
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { CONFIG_FILE, parseConfig, serializeConfig } from './config.mjs';
import { BaselineError } from './errors.mjs';
import { git, tagCommit } from './git.mjs';
import { LOCK_FILE, parseLock, serializeLock } from './lock.mjs';
import { findLinks, loadExpected, nextLock, planChanges } from './plan.mjs';
import { openSource, projectPath, readerFor } from './status.mjs';

export const options = {
  repo: { type: 'string' },
  type: { type: 'string', multiple: true },
  visibility: { type: 'string' },
  unmanaged: { type: 'string', multiple: true },
  to: { type: 'string' },
  force: { type: 'boolean' },
};

const ORIGIN = /^(?:https:\/\/github\.com\/|git@github\.com:)([^/]+\/[^/]+?)(?:\.git)?$/;

export function requireRoot(project) {
  const args = ['rev-parse', '--is-inside-work-tree', '--show-prefix'];
  const { status, stdout } = git(project, args, { allowFailure: true });
  const [inside, prefix] = stdout.split('\n');
  if (status !== 0 || inside !== 'true' || prefix !== '') {
    throw new BaselineError(`${project} is not the root of a Git working tree`, 2);
  }
}

// The release to apply: `to`, else the latest one.
export function resolveRelease({ source, latest }, to = latest) {
  if (!/^v\d+\.\d+\.\d+$/.test(to)) throw new BaselineError(`invalid version "${to}"`, 2);
  const commit = tagCommit(source, to);
  if (commit === null) throw new BaselineError(`the source repository has no tag ${to}`, 2);
  return { source, version: to, commit };
}

function printDiff({ path, content }, current) {
  const directory = mkdtempSync(join(tmpdir(), 'baseline-diff-'));
  try {
    const sides = { a: (current ?? '').replaceAll('\r', ''), b: content ?? '' };
    for (const [side, text] of Object.entries(sides)) {
      mkdirSync(dirname(join(directory, side, path)), { recursive: true });
      writeFileSync(join(directory, side, path), text);
    }
    const args = ['-c', 'core.autocrlf=false', 'diff', '--no-index', '--no-prefix', '--no-color'];
    const result = git(directory, [...args, '--no-ext-diff', '--', `a/${path}`, `b/${path}`], {
      allowFailure: true,
    });
    process.stdout.write(result.stdout);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

// Throws when the planned changes must not be applied (SPEC 10.1).
function checkConflicts(actions, read, force) {
  const refused = actions.filter((action) => action.op === 'refuse').map((action) => action.path);
  const conflicts = actions.filter((action) => action.conflict && action.op !== 'refuse');
  if (!force) {
    for (const action of conflicts) {
      console.log(`conflict: ${action.path}`);
      printDiff(action, read(action.path));
    }
  }

  const problems = [];
  if (refused.length > 0) {
    problems.push(
      `malformed baseline markers in files this release removes: ${refused.join(', ')} ` +
        '(repair or delete them by hand; --force does not override this)',
    );
  }
  if (!force && conflicts.length > 0) {
    const paths = conflicts.map((action) => action.path).join(', ');
    problems.push(`conflicts in ${paths} (--force overwrites or deletes them)`);
  }
  if (problems.length > 0) throw new BaselineError(`nothing was written: ${problems.join('; ')}`);
}

// Whether a path is a symbolic link, on disk or in the index. Git for Windows may check out
// a tracked link as a plain file that holds the target.
function linkTest(project) {
  const tracked = new Set(
    git(project, ['ls-files', '--stage', '-z'])
      .stdout.split('\0')
      .filter((record) => record.startsWith('120000 '))
      .map((record) => record.slice(record.indexOf('\t') + 1)),
  );
  return (path) => {
    if (tracked.has(path)) return true;
    try {
      return lstatSync(join(project, path)).isSymbolicLink();
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
      throw error;
    }
  };
}

// Throws before anything is read through a link or written (SPEC 10.1).
function checkLinks(project, expected, lock, unmanaged) {
  const links = findLinks({ expected, lock, unmanaged, isLink: linkTest(project) });
  if (links.length > 0) {
    throw new BaselineError(
      `nothing was written: symbolic links in managed paths: ${links.join(', ')} ` +
        '(replace them with regular files or directories; --force does not override this)',
    );
  }
}

// Loads the release and plans the changes to `project`, writing nothing.
export function planRelease({ project, release, config, lock, force }) {
  const read = readerFor(project);
  const expected = loadExpected({ ...release, config });
  checkLinks(project, expected, lock, config.unmanaged);
  const actions = planChanges({ expected, lock, unmanaged: config.unmanaged, read });
  checkConflicts(actions, read, force);
  return { expected, actions };
}

// Writes the planned files and the lock, and sets the executable bits.
export function applyPlan(project, { expected, actions }) {
  for (const { path, op, content } of actions) {
    const file = join(project, path);
    if (op === 'delete') {
      rmSync(file);
    } else {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content);
    }
    console.log(`${op}: ${path}`);
  }
  writeFileSync(join(project, LOCK_FILE), serializeLock(nextLock(expected)));

  for (const { path } of expected.files.filter((file) => file.executable)) {
    if (process.platform !== 'win32') chmodSync(join(project, path), 0o755);
    git(project, ['add', '--chmod=+x', '--', path]);
  }
}

function originSlug(project) {
  const { status, stdout } = git(project, ['remote', 'get-url', 'origin'], { allowFailure: true });
  return status === 0 ? ORIGIN.exec(stdout.trim())?.[1] : undefined;
}

function configFrom(project, values) {
  const text = readerFor(project)(CONFIG_FILE);
  if (text !== null) {
    const given = ['repo', 'type', 'visibility', 'unmanaged'].filter((key) => key in values);
    if (given.length > 0) {
      const names = given.map((key) => `--${key}`).join(', ');
      throw new BaselineError(`${CONFIG_FILE} exists, so ${names} cannot be used`, 2);
    }
    return parseConfig(text);
  }

  const { repo = originSlug(project), type = [], visibility, unmanaged = [] } = values;
  if (visibility === undefined) throw new BaselineError('--visibility is required', 2);
  if (repo === undefined) {
    throw new BaselineError('--repo is required: origin is not a GitHub repository', 2);
  }
  return parseConfig(JSON.stringify({ repo, types: type, visibility, unmanaged }));
}

export async function run(positionals, values) {
  const project = projectPath(positionals);
  requireRoot(project);
  const read = readerFor(project);
  const lockText = read(LOCK_FILE);
  if (lockText !== null && read(CONFIG_FILE) !== null) {
    throw new BaselineError('the project is already adopted; use sync', 2);
  }
  const config = configFrom(project, values);
  const lock = lockText === null ? null : parseLock(lockText);

  const release = resolveRelease(openSource(values), values.to);
  const plan = planRelease({ project, release, config, lock, force: values.force });
  writeFileSync(join(project, CONFIG_FILE), serializeConfig(config));
  applyPlan(project, plan);

  console.log(`
Adopted ${release.version}. Nothing was committed. Left to you:
- Run: git config core.hooksPath .githooks
- JetBrains Junie IDE plugin: set the guidelines path to AGENTS.md`);
  return 0;
}
