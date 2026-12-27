import { spawnSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { BaselineError } from './errors.mjs';

const RELEASE_TAG = /^v(\d+)\.(\d+)\.(\d+)$/;

export function git(cwd, args, { input, allowFailure = false } = {}) {
  const result = spawnSync('git', args, {
    cwd,
    input,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.error) throw new BaselineError(`cannot run git in ${cwd}: ${result.error.message}`);
  const { status, stdout, stderr } = result;
  if (status !== 0 && !allowFailure) {
    const reason = stderr.trim() || `exit status ${status}`;
    throw new BaselineError(`git ${args.join(' ')} failed: ${reason}`);
  }
  return { status, stdout, stderr };
}

export function latestTag(source) {
  const tags = git(source, ['tag', '--list', 'v*'])
    .stdout.split('\n')
    .filter((tag) => RELEASE_TAG.test(tag));
  return tags.sort(compareVersions).at(-1) ?? null;
}

export function tagCommit(source, tag) {
  const args = ['rev-parse', '--verify', '--quiet', `refs/tags/${tag}^{commit}`];
  const { status, stdout } = git(source, args, { allowFailure: true });
  return status === 0 ? stdout.trim() : null;
}

export function showFile(source, commit, path) {
  const args = ['cat-file', 'blob', `${commit}:${path}`];
  const { status, stdout } = git(source, args, { allowFailure: true });
  if (status !== 0) throw new BaselineError(`${path} is missing in baseline commit ${commit}`, 2);
  return stdout;
}

export function fetchTags(source) {
  const origin = git(source, ['remote', 'get-url', 'origin'], { allowFailure: true });
  if (origin.status !== 0) return true;
  return git(source, ['fetch', '--quiet', '--tags', 'origin'], { allowFailure: true }).status === 0;
}

export function compareVersions(a, b) {
  const [left, right] = [a, b].map((version) => {
    const match = RELEASE_TAG.exec(version);
    if (!match) throw new BaselineError(`invalid version "${version}"`, 2);
    return match.slice(1).map(Number);
  });
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1;
  }
  return 0;
}

const isFile = (path) => statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;

export function findShell() {
  const windows = process.platform === 'win32';
  const name = windows ? 'sh.exe' : 'sh';
  const onPath = (process.env.PATH ?? '')
    .split(delimiter)
    .filter(Boolean)
    .map((directory) => join(directory, name))
    .find(isFile);
  if (onPath) return onPath;

  if (windows) {
    // The exec path is <git root>/mingw64/libexec/git-core; the shell is below the root.
    let directory = git(process.cwd(), ['--exec-path']).stdout.trim();
    while (dirname(directory) !== directory) {
      directory = dirname(directory);
      const shell = [join(directory, 'bin', name), join(directory, 'usr', 'bin', name)].find(isFile);
      if (shell) return shell;
    }
  }
  throw new BaselineError('no usable sh found');
}
