// `sync`: applies a release to an adopted project and commits it on a work branch.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { CONFIG_FILE, parseConfig } from './config.mjs';
import { BaselineError } from './errors.mjs';
import { findShell, git } from './git.mjs';
import { applyPlan, planRelease, requireRoot, resolveRelease } from './init.mjs';
import { LOCK_FILE, parseLock } from './lock.mjs';
import { evaluate, openSource, projectPath, readerFor } from './status.mjs';

export const options = {
  to: { type: 'string' },
  force: { type: 'boolean' },
  'in-place': { type: 'boolean' },
  'worktree-root': { type: 'string' },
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

// Plans the release in `tree`; null when the tree is already current.
function plan(tree, release, force) {
  requireAdopted(tree);
  const read = readerFor(tree);
  const config = parseConfig(read(CONFIG_FILE));
  const lock = parseLock(read(LOCK_FILE));
  const { source, version } = release;
  if (lock.version === version) {
    const { states } = evaluate({ project: tree, source, latest: version });
    if (states.length === 0) return null;
  }
  return planRelease({ project: tree, release, config, lock, force });
}

function stage(tree, { actions }) {
  const written = actions.filter((action) => action.op !== 'delete').map((action) => action.path);
  const deleted = actions.filter((action) => action.op === 'delete').map((action) => action.path);
  git(tree, ['add', '--', LOCK_FILE, ...written]);
  if (deleted.length > 0) {
    git(tree, ['rm', '--cached', '--quiet', '--ignore-unmatch', '--', ...deleted]);
  }
}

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
    git(tree, ['commit', '--quiet', '-m', `chore(baseline): sync ${version}`]);
  } catch (error) {
    throw new BaselineError(`${error.message}\nthe changes are left uncommitted in ${tree}`);
  }
}

function printNextSteps(project, { path, branch, remove }) {
  const trees = worktrees(project);
  const dev = trees.find((tree) => tree.branch === 'refs/heads/dev');
  const main = trees[0].path;
  const at = `git -C "${dev?.path ?? (remove ? main : path)}"`;
  const commands = dev ? [] : [`${at} switch dev`];
  commands.push(`${at} merge --no-ff ${branch}`);
  if (remove) commands.push(`git -C "${main}" worktree remove "${path}"`);
  commands.push(`${at} branch -d ${branch}`);
  console.log(`\nCommitted on ${branch}. To finish:\n${commands.join('\n')}`);
}

export async function run(positionals, values) {
  const project = projectPath(positionals);
  requireRoot(project);
  requireAdopted(project);
  const inPlace = values['in-place'] === true;
  if (inPlace && values['worktree-root'] !== undefined) {
    throw new BaselineError('--worktree-root cannot be used with --in-place', 2);
  }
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
    planned = plan(tree.path, release, values.force);
  } catch (error) {
    // Nothing was written yet.
    tree.remove?.();
    throw error;
  }
  if (planned === null) return current();

  applyPlan(tree.path, planned);
  stage(tree.path, planned);
  if (succeeds(tree.path, ['diff', '--cached', '--quiet'])) return current();
  commit(tree.path, version);
  printNextSteps(project, tree);
  return 0;
}
