// `sync`: applies a release to an adopted project and commits it on a work branch.
import { spawnSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { CONFIG_FILE, parseConfig, serializeConfig } from './config.mjs';
import { BaselineError } from './errors.mjs';
import { findShell, git } from './git.mjs';
import { applyPlan, planRelease, requireRoot, resolveRelease } from './init.mjs';
import { LOCK_FILE, parseLock } from './lock.mjs';
import { evaluate, findRename, openSource, projectPath, readerFor, renamedLine } from './status.mjs';

export const options = {
  to: { type: 'string' },
  force: { type: 'boolean' },
  'in-place': { type: 'boolean' },
  'worktree-root': { type: 'string' },
  repo: { type: 'string' },
  'no-commit': { type: 'boolean' },
};

const succeeds = (cwd, args) => git(cwd, args, { allowFailure: true }).status === 0;

function requireAdopted(tree) {
  const read = readerFor(tree);
  if (read(CONFIG_FILE) === null || read(LOCK_FILE) === null) {
    throw new BaselineError(`${tree} has not adopted baseline; use init`, 2);
  }
}

// The worktrees of the repository, the main one first.
function worktrees(project) {
  return git(project, ['worktree', 'list', '--porcelain', '-z'])
    .stdout.split('\0\0')
    .filter(Boolean)
    .map((record) => {
      const fields = record.split('\0');
      const value = (key) => fields.find((field) => field.startsWith(`${key} `))?.slice(key.length + 1);
      return { path: resolve(value('worktree')), branch: value('branch') };
    });
}

function createWorktree(project, version, values) {
  if (!values['no-fetch'] && succeeds(project, ['remote', 'get-url', 'origin'])) {
    if (!succeeds(project, ['fetch', '--quiet', 'origin'])) {
      console.error('baseline: warning: cannot fetch origin in the project');
    }
  }
  if (!succeeds(project, ['rev-parse', '--verify', '--quiet', 'refs/heads/dev'])) {
    throw new BaselineError('the project has no local dev branch');
  }
  const remote = 'refs/remotes/origin/dev';
  if (
    succeeds(project, ['rev-parse', '--verify', '--quiet', remote]) &&
    !succeeds(project, ['merge-base', '--is-ancestor', remote, 'refs/heads/dev'])
  ) {
    throw new BaselineError('origin/dev has commits that dev lacks; update dev first');
  }

  const main = worktrees(project)[0].path;
  const root = values['worktree-root']
    ? resolve(values['worktree-root'])
    : join(dirname(main), '.worktrees');
  const branch = `feature/baseline-${version}`;
  const path = join(root, basename(main), 'feature', `baseline-${version}`);
  if (succeeds(project, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])) {
    throw new BaselineError(`the branch ${branch} already exists`);
  }
  if (existsSync(path)) throw new BaselineError(`${path} already exists`);
  git(project, ['worktree', 'add', '--quiet', '-b', branch, path, 'dev']);

  const remove = () => {
    git(project, ['worktree', 'remove', '--force', path]);
    git(project, ['branch', '--quiet', '-D', branch]);
  };
  return { path, branch, remove };
}

function currentTree(project) {
  if (git(project, ['status', '--porcelain']).stdout !== '') {
    throw new BaselineError('--in-place needs a clean working tree');
  }
  const head = git(project, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { allowFailure: true });
  const branch = head.stdout.trim();
  if (head.status !== 0 || branch === 'main' || branch === 'dev') {
    throw new BaselineError('--in-place needs a branch other than main or dev');
  }
  return { path: project, branch, remove: null };
}

// The rules of section 5 for `repo`, applied before anything is created.
function checkRepo(repo) {
  parseConfig(JSON.stringify({ repo, types: [], visibility: 'public' }));
}

// Plans the release in `tree`; null when the tree is already current. `config` is set when
// `repo` changes it.
function plan(tree, release, { repo, force }) {
  requireAdopted(tree);
  const read = readerFor(tree);
  const current = parseConfig(read(CONFIG_FILE));
  const renamed = repo === undefined ? findRename(tree, current.repo) : null;
  if (renamed) console.log(renamedLine(renamed));
  const config = repo === undefined ? current : { ...current, repo };
  const changed = config.repo !== current.repo;
  const lock = parseLock(read(LOCK_FILE));
  const { source, version } = release;
  if (!changed && lock.version === version) {
    const { states } = evaluate({ project: tree, source, latest: version });
    if (states.length === 0) return null;
  }
  const planned = planRelease({ project: tree, release, config, lock, force });
  return { ...planned, config: changed ? config : null };
}

function stage(tree, { actions, config }) {
  const written = actions.filter((action) => action.op !== 'delete').map((action) => action.path);
  const deleted = actions.filter((action) => action.op === 'delete').map((action) => action.path);
  const configured = config ? [CONFIG_FILE] : [];
  git(tree, ['add', '--', LOCK_FILE, ...configured, ...written]);
  if (deleted.length > 0) {
    git(tree, ['rm', '--cached', '--quiet', '--ignore-unmatch', '--', ...deleted]);
  }
}

const message = (version) => `chore(baseline): sync ${version}`;

function commit(tree, version) {
  const check = spawnSync(findShell(), ['scripts/check.sh'], {
    cwd: tree,
    stdio: 'inherit',
    windowsHide: true,
  });
  if (check.status !== 0) {
    throw new BaselineError(`scripts/check.sh failed; the changes are left uncommitted in ${tree}`);
  }
  try {
    git(tree, ['commit', '--quiet', '-m', message(version)]);
  } catch (error) {
    throw new BaselineError(`${error.message}\nthe changes are left uncommitted in ${tree}`);
  }
}

// The commands that merge the branch into dev and remove it and its worktree.
function mergeCommands(project, { path, branch, remove }) {
  const trees = worktrees(project);
  const dev = trees.find((tree) => tree.branch === 'refs/heads/dev');
  const main = trees[0].path;
  const at = `git -C "${dev?.path ?? (remove ? main : path)}"`;
  const commands = dev ? [] : [`${at} switch dev`];
  commands.push(`${at} merge --no-ff ${branch}`);
  if (remove) commands.push(`git -C "${main}" worktree remove "${path}"`);
  commands.push(`${at} branch -d ${branch}`);
  return commands;
}

function printNextSteps(project, tree) {
  const commands = mergeCommands(project, tree);
  console.log(`\nCommitted on ${tree.branch}. To finish:\n${commands.join('\n')}`);
}

function printUncommittedSteps(project, tree, version) {
  const { path, branch } = tree;
  const commands = [
    `cd "${path}"`,
    'sh scripts/check.sh',
    `git -C "${path}" commit -m "${message(version)}"`,
    ...mergeCommands(project, tree),
  ];
  console.log(`
Staged on ${branch}, not committed, in ${path}
Make your edits there and stage them by name. To finish:
${commands.join('\n')}`);
}

export async function run(positionals, values) {
  const project = projectPath(positionals);
  requireRoot(project);
  requireAdopted(project);
  const inPlace = values['in-place'] === true;
  if (inPlace && values['worktree-root'] !== undefined) {
    throw new BaselineError('--worktree-root cannot be used with --in-place', 2);
  }
  if (values.repo !== undefined) checkRepo(values.repo);
  const release = resolveRelease(openSource(values), values.to);
  const { version } = release;
  const tree = inPlace ? currentTree(project) : createWorktree(project, version, values);
  const current = () => {
    tree.remove?.();
    console.log(`Already at ${version}; nothing to do.`);
    return 0;
  };

  let planned;
  try {
    planned = plan(tree.path, release, values);
  } catch (error) {
    // Nothing was written yet.
    tree.remove?.();
    throw error;
  }
  if (planned === null) return current();

  if (planned.config) {
    writeFileSync(join(tree.path, CONFIG_FILE), serializeConfig(planned.config));
    console.log(`update: ${CONFIG_FILE}`);
  }
  applyPlan(tree.path, planned);
  stage(tree.path, planned);
  if (succeeds(tree.path, ['diff', '--cached', '--quiet'])) return current();
  if (values['no-commit']) {
    printUncommittedSteps(project, tree, version);
    return 0;
  }
  commit(tree.path, version);
  printNextSteps(project, tree);
  return 0;
}
