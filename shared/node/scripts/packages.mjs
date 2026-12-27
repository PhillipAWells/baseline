// Finds the packages of a project and applies the one-version rule.
// Managed by baseline: no dependencies, and nothing runs on import.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const hasVersion = (pkg) => typeof pkg.version === 'string' && pkg.version !== '';

const statOf = (path) => statSync(path, { throwIfNoEntry: false });
const isDirectory = (root, dir) => statOf(join(root, dir))?.isDirectory() ?? false;

// The object in a JSON file, or null with a problem recorded.
function readObject(root, file, problems) {
  let text;
  try {
    text = readFileSync(join(root, file), 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    problems.push({ file, field: 'missing' });
    return null;
  }
  try {
    const value = JSON.parse(text);
    if (isObject(value)) return value;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  problems.push({ file, field: 'invalid JSON' });
  return null;
}

// Directories matching a workspace pattern of literal and `*` segments, or null
// for any other pattern.
function expand(root, pattern) {
  const segments = pattern.split('/').filter((segment) => segment !== '' && segment !== '.');
  if (pattern.startsWith('!') || /[{}?[\]]/.test(pattern) || segments.some((s) => s !== '*' && s.includes('*'))) {
    return null;
  }
  let dirs = [''];
  for (const segment of segments) {
    dirs = dirs.flatMap((dir) => {
      const names = segment !== '*'
        ? [segment]
        : readdirSync(join(root, dir)).filter((name) => !name.startsWith('.') && name !== 'node_modules');
      return names.map((name) => (dir ? `${dir}/${name}` : name)).filter((path) => isDirectory(root, path));
    });
  }
  return dirs;
}

// The package.json files of the workspaces, sorted.
function workspaceFiles(root, pkg, problems) {
  if (pkg.workspaces === undefined) return [];
  const patterns = Array.isArray(pkg.workspaces) ? pkg.workspaces : pkg.workspaces?.packages;
  if (!Array.isArray(patterns) || !patterns.every((pattern) => typeof pattern === 'string')) {
    problems.push({ file: 'package.json', field: 'workspaces' });
    return [];
  }
  const dirs = new Set();
  for (const pattern of new Set(patterns)) {
    const matches = expand(root, pattern);
    if (matches === null) {
      problems.push({ file: 'package.json', field: `workspaces: unsupported pattern ${pattern}` });
    } else {
      for (const dir of matches) dirs.add(dir);
    }
  }
  // The root is already listed.
  dirs.delete('');
  return [...dirs]
    .sort()
    .map((dir) => `${dir}/package.json`)
    .filter((file) => statOf(join(root, file)) !== undefined);
}

/** The root package.json first, then the workspaces; `file` is relative to `root`. */
export function readPackages(root) {
  const packages = [];
  const problems = [];
  const add = (file) => {
    const pkg = readObject(root, file, problems);
    if (pkg) packages.push({ file, pkg });
    return pkg;
  };
  const rootPackage = add('package.json');
  if (rootPackage) workspaceFiles(root, rootPackage, problems).forEach(add);
  return { packages, problems };
}

export function isPublishable(pkg) {
  return pkg.private !== true;
}

/** The workspace members in `cargo metadata --no-deps --format-version 1` output. */
export function cargoVersions(metadataText, root) {
  const metadata = JSON.parse(metadataText);
  const members = new Set(metadata.workspace_members);
  return metadata.packages
    .filter((member) => members.has(member.id))
    .map((member) => ({
      file: relative(root, member.manifest_path).split(sep).join('/'),
      version: member.version,
    }));
}

/**
 * One version per repository: every publishable package, the root package if it
 * has a version, and every Cargo member agree with the first of them.
 */
export function versionProblems(packages, cargo) {
  const problems = [];
  const versions = [];
  for (const { file, pkg } of packages) {
    const publishable = isPublishable(pkg);
    if (!publishable && (file !== 'package.json' || pkg.version === undefined)) continue;
    if (hasVersion(pkg)) versions.push({ file, version: pkg.version });
    else problems.push({ file, field: 'version' });
  }
  versions.push(...cargo);
  for (const { file, version } of versions) {
    const expected = versions[0].version;
    if (version !== expected) problems.push({ file, field: `version ${version}, expected ${expected}` });
  }
  return problems;
}
