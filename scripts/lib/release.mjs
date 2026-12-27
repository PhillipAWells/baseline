// The verify, stamp and pack steps of a release; see SPEC.md sections 11 and 15.6.
// Tag names, versions and package names are untrusted: each is matched against a
// strict pattern before it reaches a command or GITHUB_OUTPUT.
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { cargoVersions, isInside, isPublishable, readPackages, versionProblems } from '../../shared/node/scripts/packages.mjs';
import { CONFIG_FILE, parseConfig } from './config.mjs';
import { BaselineError } from './errors.mjs';
import { compareVersions, git as runGit } from './git.mjs';

const TAG = /^v((0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*))(?:-dev\.(0|[1-9]\d*))?$/;
const PACKAGE_NAME = /^@pawells\/[a-z0-9._-]+$/;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SHA = /^[0-9a-f]{40}$/;
const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];

// The fields whose entries are installed with a published package.
const INSTALLED_FIELDS = ['dependencies', 'peerDependencies', 'optionalDependencies'];

const isObject =(value) => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Text from a project on one log line, so that it cannot start a workflow command. */
export const printable = (value) => String(value).replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ');

/** `vX.Y.Z` or `vX.Y.Z-dev.N`, else null. */
export function parseTag(name) {
  // `$` without the m flag matches only at the very end, so no newline passes.
  const match = typeof name === 'string' ? TAG.exec(name) : null;
  if (!match) return null;
  return { version: name.slice(1), base: match[1], dev: match[5] === undefined ? null : Number(match[5]) };
}

// On Windows `npm` and `yarn` are .cmd files, which only the shell can start.
function tool(name) {
  return (args, { cwd } = {}) => {
    const options = { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true };
    let result;
    if (process.platform === 'win32') {
      // Quoting does not stop `%` expansion in cmd, so such arguments are refused.
      if (args.some((arg) => /["%\r\n]/.test(arg))) throw new BaselineError(`unsafe argument for ${name}`);
      result = spawnSync([name, ...args.map((arg) => `"${arg}"`)].join(' '), { ...options, shell: true });
    } else {
      result = spawnSync(name, args, options);
    }
    if (result.error) throw new BaselineError(`cannot run ${name}: ${result.error.message}`);
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  };
}

export const npm = tool('npm');
export const yarn = tool('yarn');

const problemText = ({ file, field }) => `${file}: ${field}`;

function releaseVersions(git, project) {
  return git(project, ['tag', '--list', 'v*'])
    .stdout.split('\n')
    .map((name) => parseTag(name.trim()))
    .filter((tag) => tag && tag.dev === null)
    .map((tag) => tag.base);
}

const compare = (a, b) => compareVersions(`v${a}`, `v${b}`);

function readConfig(project, failures) {
  const file = join(project, CONFIG_FILE);
  if (!existsSync(file)) {
    failures.push(`${CONFIG_FILE}: missing`);
    return null;
  }
  try {
    return parseConfig(readFileSync(file, 'utf8'));
  } catch (error) {
    if (!(error instanceof BaselineError)) throw error;
    failures.push(error.message);
    return null;
  }
}

function readCargo(project, file, failures) {
  if (file === undefined) {
    if (existsSync(join(project, 'Cargo.toml'))) {
      failures.push('Cargo.toml: versions not checked, pass --cargo-metadata');
    }
    return [];
  }
  try {
    return cargoVersions(readFileSync(file, 'utf8'), project);
  } catch (error) {
    failures.push(`cannot read the cargo metadata: ${error.message}`);
    return [];
  }
}

// The names that are safe to pass to a command.
function checkPackages(packages, { visibility, repo }, failures) {
  const access = visibility === 'public' ? 'public' : 'restricted';
  const names = new Set();
  for (const { file, pkg } of packages) {
    if (typeof pkg.name !== 'string' || !PACKAGE_NAME.test(pkg.name)) {
      failures.push(`${file}: name must match ${PACKAGE_NAME.source}`);
    } else if (names.has(pkg.name)) {
      failures.push(`${file}: duplicate package name ${pkg.name}`);
    } else {
      names.add(pkg.name);
    }
    if (pkg.publishConfig?.tag !== undefined) failures.push(`${file}: publishConfig.tag is not allowed`);
    if (visibility === undefined) continue;
    const set = pkg.publishConfig?.access;
    if (set !== undefined && set !== access) failures.push(`${file}: publishConfig.access must be ${access}`);
    if (visibility === 'public') {
      const url = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url;
      if (typeof url !== 'string' || !url.includes(`github.com/${repo}`)) {
        failures.push(`${file}: repository.url must contain github.com/${repo}, with this case`);
      }
    }
  }
  return [...names];
}

// The match of an `npm:` range: the aliased name, if any, and the range.
const npmAlias = (range) => /^npm:(?:((?:@[^/@]+\/)?[^/@]+)@)?(.*)$/.exec(range);

// A private workspace package is never on npm, so a published package that needs
// one cannot be installed.
function checkPrivateDependencies(packages, failures) {
  const hidden = new Set(
    packages.filter(({ file, pkg }) => file !== 'package.json' && !isPublishable(pkg)).map(({ pkg }) => pkg.name),
  );
  for (const { file, pkg } of packages.filter(({ pkg }) => isPublishable(pkg))) {
    for (const field of INSTALLED_FIELDS) {
      if (!isObject(pkg[field])) continue;
      for (const [key, range] of Object.entries(pkg[field])) {
        const target = (typeof range === 'string' ? npmAlias(range)?.[1] : undefined) ?? key;
        if (hidden.has(target)) {
          failures.push(`${file}: ${pkg.name}: ${field} has the private workspace package ${target}`);
        }
      }
    }
  }
}

/**
 * Checks a release before anything is built. Returns every failure; `outputs`
 * is null when there is one.
 */
export function verify(
  { project, repo, isPrivate, tag, sha, cargoMetadata, dryRun = false },
  { git = runGit, npm: runNpm = npm } = {},
) {
  const root = resolve(project);
  const failures = [];
  const warnings = [];
  const notices = [];
  // Ancestry and a missing package do not stop a dry run.
  const soft = dryRun ? warnings : failures;

  const parsed = parseTag(tag);
  if (!parsed) failures.push(`tag "${tag}" is not vX.Y.Z or vX.Y.Z-dev.N`);
  const channel = parsed && (parsed.dev === null ? 'release' : 'dev');

  if (!SHA.test(sha)) {
    failures.push(`"${sha}" is not a commit SHA`);
  } else if (channel) {
    const branch = channel === 'release' ? 'main' : 'dev';
    const args = ['merge-base', '--is-ancestor', sha, `refs/remotes/origin/${branch}`];
    const { status, stderr } = git(root, args, { allowFailure: true });
    if (status === 1) soft.push(`commit ${sha} is not an ancestor of origin/${branch}`);
    else if (status !== 0) soft.push(`cannot check that ${sha} is on origin/${branch}: ${stderr.trim()}`);
  }

  const config = readConfig(root, failures);
  if (!REPO.test(repo)) failures.push(`repository "${repo}" is not owner/name`);
  const visibility = config?.visibility;
  if (visibility !== undefined && (visibility === 'private') !== isPrivate) {
    failures.push(
      `${CONFIG_FILE}: visibility is ${visibility}, but the repository is ${isPrivate ? 'private' : 'public'}`,
    );
  }

  let packages = [];
  if (config?.types.includes('node')) {
    const found = readPackages(root);
    failures.push(...found.problems.map(problemText));
    packages = found.packages;
  }
  const cargo = readCargo(root, cargoMetadata, failures);
  // A release is compared with the tag; a dev release only among themselves,
  // because the tag is stamped over the npm versions.
  const expected = channel === 'release' ? [{ file: `tag ${tag}`, pkg: { version: parsed.base } }] : [];
  failures.push(...versionProblems([...expected, ...packages], cargo).map(problemText));

  let releases = [];
  if (parsed) {
    releases = releaseVersions(git, root);
    if (channel === 'dev') {
      const released = releases.filter((version) => compare(version, parsed.base) >= 0);
      if (released.length > 0) {
        const highest = released.sort(compare).at(-1);
        failures.push(`release v${highest} exists, so ${tag} is not ahead of it`);
      }
    }
  }

  const publishable = packages.filter(({ pkg }) => isPublishable(pkg));
  const names = checkPackages(publishable, { visibility, repo }, failures);
  checkPrivateDependencies(packages, failures);

  if (visibility === 'public') {
    for (const name of names) {
      const { status, stderr } = runNpm(['view', name, 'name']);
      if (status === 0) continue;
      if (/\bE404\b/.test(stderr)) {
        soft.push(
          `${name} is not on npm: publish it once by hand (suggested version 0.0.0, --access public) ` +
            'and configure trusted publishing (baseline gate)',
        );
      } else {
        failures.push(`${name}: could not check npm: ${stderr.trim() || `exit status ${status}`}`);
      }
    }
  } else if (visibility === 'private' && names.length > 0) {
    notices.push('private packages cannot be seen without a token, so their existence on npm is not checked');
  }

  let outputs = null;
  if (failures.length === 0) {
    const latest = channel === 'release' && !releases.some((version) => compare(version, parsed.base) > 0);
    outputs = {
      version: parsed.version,
      channel,
      'dist-tag': channel === 'dev' ? 'dev' : latest ? 'latest' : 'previous',
      access: visibility === 'public' ? 'public' : 'restricted',
      latest,
      'dry-run': dryRun,
      pack: publishable.length > 0,
    };
  }
  return { failures, warnings, notices, outputs };
}

function packagesOf(root) {
  const { packages, problems } = readPackages(root);
  if (problems.length > 0) throw new BaselineError(problems.map(problemText).join('\n'));
  return packages;
}

// `path`, refused when links lead it out of the project.
function contained(root, path) {
  if (!isInside(root, path)) throw new BaselineError(`${path} is outside the project`);
  return path;
}

// The range that names `version` in place of `range`, or `range` itself when
// Yarn fills in the version or the range is not a version range.
function stampRange(range, version) {
  const workspace = range.startsWith('workspace:') ? 'workspace:' : '';
  const rest = range.slice(workspace.length);
  // `yarn pack` replaces these with the version of the workspace.
  if (workspace && ['*', '^', '~'].includes(rest)) return range;
  // Paths, tags, URLs and other protocols are not ranges.
  if (!/^\s*([*xX]\s*$|[\^~<>=]|v?\d)/.test(rest)) return range;
  const operator = /^\s*([\^~]?)\s*v?\d[^\s|]*\s*$/.exec(rest)?.[1] ?? '';
  return `${workspace}${operator}${version}`;
}

// As stampRange, for a dependency entry that may be an `npm:` alias.
function stampDependency(key, range, names, version) {
  const alias = npmAlias(range);
  if (!names.has(alias?.[1] ?? key)) return range;
  if (!alias) return stampRange(range, version);
  const stamped = stampRange(alias[2], version);
  return stamped === alias[2] ? range : range.slice(0, range.length - alias[2].length) + stamped;
}

function writeManifest(file, pkg) {
  const indent = /^[ \t]+/m.exec(readFileSync(file, 'utf8'))?.[0] ?? '  ';
  writeFileSync(file, `${JSON.stringify(pkg, null, indent)}\n`);
}

/**
 * Writes `version` into every publishable package and into the ranges that refer
 * to one. Cargo manifests are left alone. Returns the files written.
 */
export function stamp({ project, version }) {
  if (!parseTag(`v${version}`)) throw new BaselineError(`"${version}" is not X.Y.Z or X.Y.Z-dev.N`, 2);
  const root = resolve(project);
  const packages = packagesOf(root);
  const names = new Set(
    packages.filter(({ pkg }) => isPublishable(pkg) && typeof pkg.name === 'string').map(({ pkg }) => pkg.name),
  );

  const written = [];
  for (const { file, pkg } of packages) {
    let changed = false;
    if (isPublishable(pkg) && pkg.version !== version) {
      pkg.version = version;
      changed = true;
    }
    // Private packages too: a stale range would no longer match the workspace.
    for (const field of DEPENDENCY_FIELDS) {
      if (!isObject(pkg[field])) continue;
      for (const [key, range] of Object.entries(pkg[field])) {
        if (typeof range !== 'string') continue;
        const stamped = stampDependency(key, range, names, version);
        if (stamped === range) continue;
        pkg[field][key] = stamped;
        changed = true;
      }
    }
    if (changed) {
      writeManifest(contained(root, join(root, file)), pkg);
      written.push(file);
    }
  }
  return written;
}

/** Packs every publishable package into `out`, with `packages.json` beside the tarballs. */
export function pack({ project, out }, { yarn: runYarn = yarn } = {}) {
  const root = resolve(project);
  const directory = resolve(out);
  const publishable = packagesOf(root).filter(({ pkg }) => isPublishable(pkg));

  // All names and versions are checked before anything is run.
  const invalid = [];
  for (const { file, pkg } of publishable) {
    if (typeof pkg.name !== 'string' || !PACKAGE_NAME.test(pkg.name)) invalid.push(`${file}: invalid name`);
    if (!parseTag(`v${pkg.version}`) || typeof pkg.version !== 'string') invalid.push(`${file}: invalid version`);
  }
  if (invalid.length > 0) throw new BaselineError(invalid.join('\n'));

  const directories = publishable.map(({ file }) => contained(root, dirname(join(root, file))));

  mkdirSync(directory, { recursive: true });
  const list = publishable.map(({ pkg: { name, version } }, index) => {
    const tarball = `${name.slice(1).replace('/', '-')}-${version}.tgz`;
    const path = join(directory, tarball);
    const { status, stdout, stderr } = runYarn(['pack', '--out', path], { cwd: directories[index] });
    if (status !== 0 || !existsSync(path)) {
      throw new BaselineError(`yarn pack failed for ${name}: ${`${stdout}\n${stderr}`.trim()}`);
    }
    return { file: tarball, name, version };
  });
  writeFileSync(join(directory, 'packages.json'), `${JSON.stringify(list, null, 2)}\n`);
  return list;
}

function required(values, ...names) {
  for (const name of names) {
    if (values[name] === undefined) throw new BaselineError(`--${name} is required`, 2);
  }
}

// Every value was validated or derived, so none can add a line.
function writeOutputs(outputs) {
  const text = Object.entries(outputs)
    .map(([name, value]) => `${name}=${value}\n`)
    .join('');
  process.stdout.write(text);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, text);
}

const string = { type: 'string' };

/** The subcommands of scripts/release.mjs: `parseArgs` options and `run(values)`. */
export const commands = {
  verify: {
    options: {
      project: string,
      repo: string,
      private: string,
      tag: string,
      sha: string,
      'cargo-metadata': string,
      'dry-run': { type: 'boolean' },
    },
    run(values) {
      required(values, 'project', 'repo', 'private', 'tag', 'sha');
      if (!['true', 'false'].includes(values.private)) throw new BaselineError('--private must be true or false', 2);
      const { failures, warnings, notices, outputs } = verify({
        project: values.project,
        repo: values.repo,
        isPrivate: values.private === 'true',
        tag: values.tag,
        sha: values.sha,
        cargoMetadata: values['cargo-metadata'],
        dryRun: values['dry-run'] ?? false,
      });
      for (const notice of notices) console.error(`NOTE: ${printable(notice)}`);
      for (const warning of warnings) console.error(`WARN: ${printable(warning)}`);
      for (const failure of failures) console.error(`FAIL: ${printable(failure)}`);
      if (outputs === null) return 1;
      writeOutputs(outputs);
      return 0;
    },
  },
  stamp: {
    options: { project: string, version: string },
    run(values) {
      required(values, 'project', 'version');
      for (const file of stamp(values)) console.log(`stamped ${printable(file)}`);
      return 0;
    },
  },
  pack: {
    options: { project: string, out: string },
    run(values) {
      required(values, 'project', 'out');
      for (const { file } of pack(values)) console.log(`packed ${file}`);
      return 0;
    },
  },
};
