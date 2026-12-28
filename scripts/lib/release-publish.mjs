// The publish, github-release and cleanup steps of a release; see SPEC.md
// sections 11 and 15.6. With `dryRun`, only commands that read are run.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, lstatSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { gunzipSync } from 'node:zlib';

import { isPublishable, npmAlias } from '../../shared/node/scripts/packages.mjs';
import { BaselineError } from './errors.mjs';
import { gh as runGh } from './gh.mjs';
import { git as runGit } from './git.mjs';
import {
  compare,
  mask,
  npm,
  PACKAGE_NAME,
  packagesOf,
  parseTag,
  printable,
  readConfig,
  releaseVersions,
  REPO,
  required,
  withNpm,
} from './release.mjs';

// npm 11.5.1 is the first that can publish with an OIDC token.
const NPM_MINIMUM = '11.5.1';
const ACCESS = ['public', 'restricted'];
const TARBALL = /^[A-Za-z0-9][A-Za-z0-9._-]*\.tgz$/;
const READER = fileURLToPath(new URL('./npm-manifests.mjs', import.meta.url));
// publishConfig may not set these, and the command line wins over it anyway. An
// empty proxy falls back to the environment, so the registry is also excluded.
const NETWORK_FLAGS = ['--strict-ssl=true', '--proxy=false', '--https-proxy=null', '--noproxy=registry.npmjs.org'];
const INSTALLED_FIELDS = ['dependencies', 'peerDependencies', 'optionalDependencies'];
const GATE_REMINDER =
  'Publish gate: a package is published once by hand before its first release, and its trusted publisher ' +
  'must name release.yml (baseline gate). A new trusted publisher expires unless a publish succeeds within 2 days.';

// Output of another tool, without credentials and unable to start a workflow
// command.
function quoted(...texts) {
  return texts
    .join('\n')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => `| ${printable(mask(line))}`)
    .join('\n');
}

const reason = ({ status, stderr }) => (stderr.trim() ? quoted(stderr) : `exit status ${status}`);

const BLOCK = 512;
// Records of a pax header that do not change what is unpacked, and `path`.
const PAX_KEYS = ['path', 'mtime', 'atime', 'ctime', 'uid', 'gid', 'uname', 'gname'];

// The other numbers of a header, by offset and length.
const NUMBERS = [[100, 8], [108, 8], [116, 8], [136, 12], [329, 8], [337, 8]];
const TIMES = [[476, 12], [488, 12]];
const PAX_LIMIT = 64 * 1024;

const octal = (field) => {
  const match = /^ *([0-7]+)[ \0]+$/.exec(field.toString('latin1'));
  return match ? Number.parseInt(match[1], 8) : null;
};
const cString = (header, start, length) => header.toString('utf8', start, start + length).split('\0')[0];

function paxRecords(body) {
  const records = {};
  for (let offset = 0; offset < body.length; ) {
    const space = body.indexOf(' ', offset);
    const digits = body.toString('latin1', offset, Math.max(space, offset));
    const end = offset + Number(digits);
    if (!/^[1-9]\d*$/.test(digits) || end > body.length || end <= space + 1 || body[end - 1] !== 0x0a) return null;
    const text = body.toString('utf8', space + 1, end - 1);
    const equals = text.indexOf('=');
    const key = text.slice(0, equals);
    if (equals < 1 || !PAX_KEYS.includes(key) || /[\n\0]/.test(text)) return null;
    records[key] = text.slice(equals + 1);
    offset = end;
  }
  return records;
}

/**
 * The `package/package.json` of an npm tarball, parsed, or null without one.
 * npm strips the first directory of every entry, so anything that could make it
 * read another file than this one is an error: only plain files and directories
 * below `package/`, under one normalised name each.
 */
export function tarballManifest(data) {
  const tar = gunzipSync(data);
  const invalid = (message) => new BaselineError(`bad tarball: ${message}`);
  const files = new Set();
  const directories = new Set();
  let manifest = null;
  let pax = null;

  for (let offset = 0; offset < tar.length; ) {
    const header = tar.subarray(offset, offset + BLOCK);
    if (header.length < BLOCK) throw invalid('truncated header');
    if (header.every((byte) => byte === 0)) {
      // npm reads on after a single empty block.
      if (!tar.subarray(offset).every((byte) => byte === 0)) throw invalid('data after the end of the archive');
      break;
    }
    // npm skips a header with a wrong checksum, and reads on inside its data.
    const sum = header.reduce((total, byte, i) => total + (i >= 148 && i < 156 ? 32 : byte), 0);
    if (octal(header.subarray(148, 156)) !== sum) throw invalid('wrong header checksum');
    if (header.toString('latin1', 257, 265) !== 'ustar\x0000') throw invalid('not a ustar header');
    const size = octal(header.subarray(124, 136));
    const start = offset + BLOCK;
    if (size === null || start + size > tar.length) throw invalid('bad entry size');
    const body = tar.subarray(start, start + size);
    offset = start + Math.ceil(size / BLOCK) * BLOCK;

    const type = String.fromCharCode(header[156]);
    // npm drops an entry over a field it cannot read, which changes what follows.
    const numbers = header[475] === 0 ? [...NUMBERS, ...TIMES] : NUMBERS;
    for (const [at, length] of numbers) {
      const field = header.subarray(at, at + length);
      if (!field.every((byte) => byte === 0 || byte === 32) && octal(field) === null) throw invalid('bad number field');
    }
    if (header.subarray(157, 257).some((byte) => byte !== 0)) throw invalid('a link name');
    if (type === 'x') {
      if (pax !== null) throw invalid('two pax headers in a row');
      if (header[0] === 0 || size > PAX_LIMIT) throw invalid('unsupported pax header');
      pax = paxRecords(body);
      if (pax === null) throw invalid('unsupported pax header');
      continue;
    }
    if (type !== '0' && type !== '\0' && type !== '5') throw invalid(`unsupported entry type ${JSON.stringify(type)}`);
    const directory = type === '5';
    // As npm reads it: the prefix is shorter when the header also has times.
    const prefix = cString(header, 345, header[475] !== 0 ? 155 : 130);
    let name = pax?.path ?? `${prefix ? `${prefix}/` : ''}${cString(header, 0, 100)}`;
    pax = null;
    if (directory) name = name.replace(/\/$/, '');
    if (directory && size !== 0) throw invalid('a directory with content');

    const segments = name.split('/');
    if (
      segments[0] !== 'package' ||
      (!directory && segments.length < 2) ||
      /[\\\u0000-\u001f]/.test(name) ||
      // npm removes a drive letter from what follows `package/`.
      segments.some((segment) => /^[a-z]:/i.test(segment)) ||
      segments.some((segment) => segment === '' || segment === '.' || segment === '..')
    ) {
      throw invalid(`unsupported entry name ${name}`);
    }
    // Compared without case, as some file systems do.
    const folded = segments.map((segment) => segment.normalize('NFC').toLowerCase());
    const key = folded.join('/');
    const parents = folded.slice(0, -1).map((_, i) => folded.slice(0, i + 1).join('/'));
    if (files.has(key) || parents.some((parent) => files.has(parent)) || (!directory && directories.has(key))) {
      throw invalid(`duplicate entry ${name}`);
    }
    for (const parent of parents) directories.add(parent);
    (directory ? directories : files).add(key);
    if (key === 'package/package.json') {
      if (name !== 'package/package.json' || directory) throw invalid(`unsupported entry name ${name}`);
      manifest = JSON.parse(body.toString('utf8'));
    }
  }
  if (pax !== null) throw invalid('a pax header without an entry');
  return manifest;
}

// The entries of packages.json, each checked against its tarball.
function packedPackages(directory, { version: released, access }) {
  const invalid = (message) => new BaselineError(`packages.json: ${message}`);
  let list;
  try {
    list = JSON.parse(readFileSync(join(directory, 'packages.json'), 'utf8'));
  } catch (error) {
    throw invalid(`cannot be read: ${error.message}`);
  }
  if (!Array.isArray(list)) throw invalid('is not a list');

  const names = new Set();
  return list.map((entry) => {
    const { file, name, version } = entry ?? {};
    if (typeof file !== 'string' || !TARBALL.test(file)) throw invalid(`"${file}" is not a plain tarball name`);
    if (typeof name !== 'string' || !PACKAGE_NAME.test(name)) throw invalid(`invalid package name "${name}"`);
    if (version !== released) throw invalid(`${name} does not have the verified version ${released}`);
    if (names.has(name)) throw invalid(`${name} is listed twice`);
    names.add(name);

    const path = join(directory, file);
    let manifest;
    let hash;
    try {
      const data = readTarball(path);
      hash = digest(data);
      manifest = tarballManifest(data);
    } catch (error) {
      throw invalid(`cannot read ${file}: ${error.message}`);
    }
    if (manifest?.name !== name || manifest.version !== version) {
      throw invalid(`${file} does not contain ${name}@${version}`);
    }
    // npm applies publishConfig as its own settings: registry, proxy, TLS.
    const config = manifest.publishConfig ?? {};
    const keys = typeof config === 'object' && !Array.isArray(config) ? Object.keys(config) : null;
    if (keys === null || keys.some((key) => key !== 'access') || (keys.length > 0 && config.access !== access)) {
      throw invalid(`${name}: publishConfig may only set access to ${access}`);
    }
    return { file, name, version, path, hash, manifest };
  });
}

function readTarball(path) {
  // lstat: a link could lead out of the folder.
  if (!lstatSync(path).isFile()) throw new Error('not a file');
  return readFileSync(path);
}

const digest = (data) => createHash('sha512').update(data).digest('hex');

/** The folder of the npm that `runNpm` runs, which has this version. */
export function npmHome(runNpm, version) {
  const result = runNpm(['root', '-g']);
  if (result.status !== 0) throw new BaselineError(`cannot find the folder of npm: ${reason(result)}`);
  // An npm installed beside Node is not in the global folder when the prefix
  // was moved, as it is by default on Windows.
  const beside = ['node_modules', '../lib/node_modules'].map((path) => join(dirname(process.execPath), path));
  const home = [result.stdout.trim(), ...beside]
    .filter((root) => isAbsolute(root))
    .map((root) => join(root, 'npm'))
    .find((folder) => {
      try {
        const pkg = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8'));
        return pkg.name === 'npm' && pkg.version === version;
      } catch {
        return false;
      }
    });
  if (!home) throw new BaselineError(`cannot find the files of npm ${version}, to read the tarballs as it does`);
  return home;
}

// Each entry with the manifest npm itself reads, which must say the same about
// what is published as the manifest the checks above read.
export function readAsNpm(npmFolder, entries) {
  if (entries.length === 0) return [];
  const result = spawnSync(process.execPath, [READER, npmFolder, ...entries.map(({ path }) => path)], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.status !== 0) {
    throw new BaselineError(`npm cannot read the tarballs:\n${quoted(result.error?.message ?? result.stderr)}`);
  }
  const manifests = JSON.parse(result.stdout);
  return entries.map((entry, index) => {
    const theirs = manifests[index];
    for (const key of ['name', 'version', 'publishConfig']) {
      if (!isDeepStrictEqual(theirs[key], entry.manifest[key])) {
        throw new BaselineError(`bad tarball: npm reads another ${key} in ${entry.file} than it holds`);
      }
    }
    return { ...entry, manifest: theirs };
  });
}

// Dependencies before the packages that need them.
function inDependencyOrder(packages, log) {
  const byName = new Map(packages.map((entry) => [entry.name, entry]));
  const state = new Map();
  const ordered = [];
  const visit = (entry) => {
    if (state.get(entry.name) === 'done') return;
    if (state.get(entry.name) === 'open') {
      log(`NOTE: ${entry.name} is part of a dependency cycle, so no order installs cleanly in between`);
      return;
    }
    state.set(entry.name, 'open');
    for (const field of INSTALLED_FIELDS) {
      for (const [key, range] of Object.entries(entry.manifest[field] ?? {})) {
        const target = byName.get((typeof range === 'string' ? npmAlias(range)?.[1] : undefined) ?? key);
        if (target && target !== entry) visit(target);
      }
    }
    state.set(entry.name, 'done');
    ordered.push(entry);
  };
  packages.forEach(visit);
  return ordered;
}

function checkNpmVersion(runNpm) {
  const result = runNpm(['--version']);
  const version = result.stdout.trim();
  if (result.status !== 0 || !/^\d+\.\d+\.\d+/.test(version)) {
    throw new BaselineError(`cannot read the npm version: ${reason(result)}`);
  }
  if (compare(version.match(/^\d+\.\d+\.\d+/)[0], NPM_MINIMUM) < 0) {
    throw new BaselineError(`npm ${version} is too old: trusted publishing needs ${NPM_MINIMUM} or later`);
  }
  return version;
}

// What npm shows of a public package version, or null when it shows none.
function lookUp(runNpm, spec, version) {
  const result = runNpm(['view', spec, '--json']);
  if (result.status !== 0) {
    if (/\bE404\b/.test(`${result.stdout}\n${result.stderr}`)) return null;
    throw new BaselineError(`cannot look up ${spec}:\n${reason(result)}`);
  }
  if (result.stdout.trim() === '') return null;
  let shown;
  try {
    shown = JSON.parse(result.stdout);
  } catch {
    throw new BaselineError(`cannot look up ${spec}: npm did not answer with JSON`);
  }
  return shown?.version === version ? shown : null;
}

// Trusted publishing leaves its publisher, or provenance, on the version.
function fromWorkflow(shown) {
  return (
    Boolean(shown.dist?.attestations) ||
    Boolean(shown._npmUser?.trustedPublisher) ||
    JSON.stringify(shown._npmUser ?? '').includes('npm-oidc-no-reply@github.com')
  );
}

// Whether npm refused exactly this version because it is taken.
function refusedAsTaken({ stdout, stderr }, version) {
  const escaped = version.replace(/[.]/g, '\\.');
  return new RegExp(`previously published versions?:\\s*${escaped}(?![+-]|\\.?\\w)`, 'i').test(`${stdout}\n${stderr}`);
}

// Whether the branch contains the tag's commit, asked from GitHub: this job has
// no checkout.
function isOn(gh, repo, tag, branch) {
  const result = gh(['api', `repos/${repo}/compare/${tag}...${branch}?per_page=1`], { allowFailure: true });
  if (result.status !== 0) {
    // GitHub answers 404 for two commits without a common ancestor, but also
    // for a branch that is missing or renamed, which would hide every release.
    if (/HTTP 404/.test(result.stderr)) {
      // Unlike the branches endpoint, this one does not follow a rename.
      const ref = gh(['api', `repos/${repo}/git/ref/heads/${branch}`], { allowFailure: true });
      if (ref.status === 0) return false;
      throw new BaselineError(`cannot confirm that the branch ${branch} exists:\n${reason(ref)}`);
    }
    throw new BaselineError(`cannot compare ${tag} with ${branch}:\n${reason(result)}`);
  }
  return ['ahead', 'identical'].includes(JSON.parse(result.stdout).status);
}

/**
 * The dist-tag of `version` by the repository's tags as they are now, not as they
 * were when the release was verified: a job can be run again much later.
 */
export function distTag(gh, repo, version) {
  const parsed = parseTag(`v${version}`);
  if (!parsed) throw new BaselineError(`"${version}" is not X.Y.Z or X.Y.Z-dev.N`, 2);
  const args = ['api', '--paginate', '--slurp', `repos/${repo}/git/matching-refs/tags/v`];
  const result = gh(args, { allowFailure: true });
  if (result.status !== 0) throw new BaselineError(`cannot list the tags:\n${reason(result)}`);
  // A release at the version itself ends the dev releases, not the release.
  const least = parsed.dev === null ? 1 : 0;
  const tags = JSON.parse(result.stdout)
    .flat()
    .map(({ ref }) => parseTag(ref.replace(/^refs\/tags\//, '')))
    .filter((tag) => tag !== null);
  const higher = tags
    .filter((tag) => tag.dev === null && compare(tag.base, parsed.base) >= least)
    .sort((a, b) => compare(b.base, a.base))
    .find((tag) => isOn(gh, repo, `v${tag.base}`, 'main'));
  if (parsed.dev === null) return higher ? 'previous' : 'latest';
  if (higher) throw new BaselineError(`release v${higher.base} exists, so ${version} must not take the dist-tag dev`);
  const newer = tags
    .filter((tag) => tag.dev !== null && (compare(tag.base, parsed.base) || tag.dev - parsed.dev) > 0)
    .sort((a, b) => compare(b.base, a.base) || b.dev - a.dev)
    .find((tag) => isOn(gh, repo, `v${tag.version}`, 'dev'));
  // npm needs a tag for every publish; this one leaves dev where it is.
  return newer ? 'previous-dev' : 'dev';
}

/**
 * Publishes the tarballs of `packages`, the folder `pack` wrote, all of which
 * must have `version`. A version that is already published is skipped. Stops at
 * the first failure, so that nothing is published before what it depends on.
 */
export function publish(
  { packages, version, repo, access, dryRun = false },
  { npm: rawNpm = npm, gh = runGh, findNpm = npmHome, log = console.log } = {},
) {
  if (!ACCESS.includes(access)) throw new BaselineError(`--access must be ${ACCESS.join(' or ')}`, 2);
  if (!parseTag(`v${version}`)) throw new BaselineError(`"${version}" is not X.Y.Z or X.Y.Z-dev.N`, 2);
  checkRepo(repo);
  // Absolute, so that npm cannot read a path as the name of a package.
  const packed = packedPackages(resolve(packages), { version, access });
  const tag = distTag(gh, repo, version);

  return withNpm(rawNpm, (runNpm) => {
    const npmVersion = checkNpmVersion(runNpm);
    const ordered = inDependencyOrder(readAsNpm(findNpm(runNpm, npmVersion), packed), log);
    for (const { name } of ordered) {
      log(`npm ${npmVersion} read ${name}@${version} with its own reader and confirms name, version and publishConfig`);
    }
    const published = [];
    const skipped = [];
    for (const { file, name, path, hash } of ordered) {
      const spec = `${name}@${version}`;
      const skip = (shown) => {
        skipped.push(spec);
        log(`skipped ${spec}: already published`);
        if (shown && !fromWorkflow(shown)) {
          log(
            `WARN: npm shows no trusted publisher or provenance for ${spec}, so no workflow published it. ` +
              'If this was the publish by hand of the publish gate, release a higher version.',
          );
        }
      };
      // A private package cannot be looked up without a token.
      const before = access === 'public' ? lookUp(runNpm, spec, version) : null;
      if (before) {
        skip(before);
        continue;
      }
      const flags = ['--access', access, '--tag', tag, '--ignore-scripts', ...NETWORK_FLAGS];
      if (dryRun) flags.push('--dry-run');
      if (digest(readTarball(path)) !== hash) throw new BaselineError(`${file} changed after it was checked`);
      const result = runNpm(['publish', path, ...flags]);
      if (result.status === 0) {
        published.push(spec);
        log(`${dryRun ? 'dry run of' : 'published'} ${spec} with the dist-tag ${tag}`);
        if (dryRun) log(quoted(result.stdout, result.stderr));
      } else if (refusedAsTaken(result, version)) {
        const shown = access === 'public' ? lookUp(runNpm, spec, version) : null;
        if (access === 'public' && !shown) {
          throw new BaselineError(
            `npm refuses ${spec} as published before but does not show it. The registry may not have caught ` +
              'up yet: run the job again in a few minutes. If it still fails, the version was unpublished and its ' +
              'number cannot be used again: release a higher version.',
          );
        }
        skip(shown);
      } else {
        throw new BaselineError(`npm publish failed for ${spec}:\n${reason(result)}\n${GATE_REMINDER}`);
      }
    }
    return { published, skipped };
  });
}

function checkRepo(repo) {
  if (!REPO.test(repo)) throw new BaselineError(`repository "${repo}" is not owner/name`, 2);
}

function checkTag(tag) {
  const parsed = parseTag(tag);
  if (!parsed) throw new BaselineError(`tag "${tag}" is not vX.Y.Z or vX.Y.Z-dev.N`, 2);
  return parsed;
}

/** Creates the GitHub release of `tag` from the notes file, unless it exists. */
export function githubRelease(
  { project, repo, tag, notes, dryRun = false },
  { gh = runGh, git = runGit, log = console.log } = {},
) {
  const parsed = checkTag(tag);
  checkRepo(repo);
  const file = resolve(notes);
  if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw new BaselineError(`${notes}: no such file`);
  // The tags as they are now: this job may be run again after a later release.
  const releases = mainReleases(git, resolve(project));
  const flags = [];
  if (parsed.dev !== null) {
    const later = releases.filter((version) => compare(version, parsed.base) >= 0).sort(compare).at(-1);
    if (later) throw new BaselineError(`release v${later} exists, so ${tag} is not ahead of it`);
    flags.push('--prerelease', '--latest=false');
  } else {
    const older = releases.some((version) => compare(version, parsed.base) > 0);
    flags.push(older ? '--latest=false' : '--latest');
  }

  // `release view` also finds a draft, which the tag endpoint of the API does not.
  const view = gh(['release', 'view', tag, '--repo', repo, '--json', 'tagName'], { allowFailure: true });
  if (view.status === 0) {
    log(`the release ${tag} exists and is left alone`);
    return 'exists';
  }
  if (!/release not found/i.test(view.stderr)) {
    throw new BaselineError(`cannot look up the release ${tag}:\n${reason(view)}`);
  }
  if (dryRun) {
    log(`dry run: would create the release ${tag} (${flags.join(' ')}) with these notes`);
    log(quoted(readFileSync(file, 'utf8')));
    return 'dry-run';
  }
  const args = ['release', 'create', tag, '--repo', repo, '--verify-tag', '--title', tag, '--notes-file', file];
  const result = gh([...args, ...flags], { allowFailure: true });
  if (result.status !== 0) throw new BaselineError(`cannot create the release ${tag}:\n${reason(result)}`);
  log(`created the release ${tag}`);
  return 'created';
}

function mainReleases(git, root) {
  const releases = releaseVersions(git, root);
  if (releases === null) throw new BaselineError('cannot read the release tags on origin/main');
  return releases;
}

// The names of the publishable packages of a Node project.
function publishable(root) {
  const failures = [];
  const config = readConfig(root, failures);
  if (!config) throw new BaselineError(failures.join('\n'), 2);
  if (!config.types.includes('node')) return { names: [], visibility: config.visibility };
  const names = packagesOf(root)
    .filter(({ pkg }) => isPublishable(pkg))
    .map(({ file, pkg }) => {
      if (typeof pkg.name !== 'string' || !PACKAGE_NAME.test(pkg.name)) {
        throw new BaselineError(`${file}: invalid name`);
      }
      return pkg.name;
    });
  return { names, visibility: config.visibility };
}

// The versions of a package on npm, or null when they cannot be looked up.
function npmVersions(runNpm, name) {
  const result = runNpm(['view', name, 'versions', '--json']);
  if (result.status !== 0) return /\bE404\b/.test(`${result.stdout}\n${result.stderr}`) ? [] : null;
  try {
    // npm prints a single version as a string.
    return [JSON.parse(result.stdout)].flat();
  } catch {
    return null;
  }
}

// The dev releases on GitHub whose version is at or below `released`.
function devReleases(gh, repo, released) {
  const args = ['release', 'list', '--repo', repo, '--limit', '1000', '--json', 'tagName,isPrerelease'];
  const result = gh(args, { allowFailure: true });
  if (result.status !== 0) throw new BaselineError(`cannot list the releases:\n${reason(result)}`);
  return JSON.parse(result.stdout).filter(({ tagName, isPrerelease }) => {
    const parsed = parseTag(tagName);
    // A release someone turned into a normal one stays.
    return parsed !== null && parsed.dev !== null && isPrerelease && compare(parsed.base, released) <= 0;
  });
}

// The `X.Y.Z-dev.N` of the dev tags since the release before `released`.
function supersededVersions(git, root, released) {
  const previous = mainReleases(git, root)
    .filter((version) => compare(version, released) < 0)
    .sort(compare)
    .at(-1);
  return git(root, ['tag', '--list', 'v*'])
    .stdout.split('\n')
    .map((name) => parseTag(name.trim()))
    .filter(
      (tag) =>
        tag !== null &&
        tag.dev !== null &&
        compare(tag.base, released) <= 0 &&
        (previous === undefined || compare(tag.base, previous) > 0),
    )
    .sort((a, b) => compare(a.base, b.base) || a.dev - b.dev)
    .map((tag) => tag.version);
}

/**
 * Deletes the GitHub releases of the dev builds that `tag` supersedes, keeping
 * every Git tag, and returns the summary of what is left to do by hand.
 */
export function cleanup(
  { project, repo, tag, dryRun = false },
  { gh = runGh, git = runGit, npm: rawNpm = npm, log = console.log } = {},
) {
  const parsed = checkTag(tag);
  if (parsed.dev !== null) throw new BaselineError(`cleanup needs a release tag, not ${tag}`, 2);
  checkRepo(repo);
  const root = resolve(project);
  const heading = `## Cleanup after ${tag}${dryRun ? ' (dry run)' : ''}`;
  const reminder = 'Fast-forward `dev` to `main` and push it (merge `main` into `dev` if it has diverged).';
  // Printed, and added to the job summary of a workflow run.
  const report = (lines) => {
    const summary = [heading, '', ...lines, ''].join('\n');
    log(summary);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
    return summary;
  };

  let commands;
  let releases;
  try {
    const { names, visibility } = publishable(root);
    const superseded = supersededVersions(git, root, parsed.base);
    // Only what is on npm can be deprecated; a private package cannot be looked up.
    const known = withNpm(rawNpm, (runNpm) =>
      new Map(names.map((name) => [name, visibility === 'public' && superseded.length > 0 ? npmVersions(runNpm, name) : null])),
    );
    commands = superseded.flatMap((version) =>
      names
        .filter((name) => known.get(name)?.includes(version) ?? true)
        .map((name) => `npm deprecate ${name}@${version} "superseded by ${parsed.base}"`),
    );
    releases = devReleases(gh, repo, parsed.base);
  } catch (error) {
    report(['Nothing was cleaned up: see the log of this step, then run it again.', '', reminder]);
    throw error;
  }

  const deleted = [];
  const failed = [];
  for (const { tagName } of releases) {
    if (!dryRun) {
      // Without --cleanup-tag the Git tag stays.
      const result = gh(['release', 'delete', tagName, '--repo', repo, '--yes'], { allowFailure: true });
      if (result.status !== 0 && !/release not found/i.test(result.stderr)) {
        failed.push(`cannot delete the release ${tagName}:\n${reason(result)}`);
        continue;
      }
    }
    deleted.push(tagName);
  }

  const list = (items) => (items.length > 0 ? items.map((item) => `- ${item}`).join('\n') : 'None.');
  // Written before a failure is reported, so that the reminders are not lost.
  const summary = report([
    dryRun ? 'Dev releases that would be deleted:' : 'Deleted dev releases:',
    '',
    list(deleted),
    '',
    'To do by hand:',
    '',
    ...(commands.length > 0 ? ['Deprecate the dev versions on npm:', '', '```sh', ...commands, '```', ''] : []),
    reminder,
  ]);
  if (failed.length > 0) throw new BaselineError(failed.join('\n'));
  return { deleted, commands, summary };
}

const string = { type: 'string' };
const flag = { type: 'boolean' };

/** The subcommands of scripts/release.mjs: `parseArgs` options and `run(values)`. */
export const commands = {
  publish: {
    options: { packages: string, version: string, repo: string, access: string, 'dry-run': flag },
    run(values) {
      required(values, 'packages', 'version', 'repo', 'access');
      publish({ ...values, dryRun: values['dry-run'] });
      return 0;
    },
  },
  'github-release': {
    options: { project: string, repo: string, tag: string, notes: string, 'dry-run': flag },
    run(values) {
      required(values, 'project', 'repo', 'tag', 'notes');
      githubRelease({ ...values, dryRun: values['dry-run'] });
      return 0;
    },
  },
  cleanup: {
    options: { project: string, repo: string, tag: string, 'dry-run': flag },
    run(values) {
      required(values, 'project', 'repo', 'tag');
      cleanup({ ...values, dryRun: values['dry-run'] });
      return 0;
    },
  },
};
