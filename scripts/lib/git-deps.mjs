import { spawnSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { compareVersions, git } from './git.mjs';

// Strings, comments, brackets and newlines; everything else passes through.
const TOKEN =
  /"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'[^'\n]*'|#[^\n]*|[[\]{}]|\n|[^"'#[\]{}\n]+|./g;
const KEY_PART = /"[^"]*"|'[^']*'|[^."'\s]+/g;
const FIELD = /([\w-]+)\s*=\s*("(?:\\.|[^"\\])*"|'[^']*')/g;
const DEPENDENCIES = /^(?:(?:dev|build)[-_])?dependencies$/;
const RELEASE_TAG = /^v\d+\.\d+\.\d+$/;
const PRE_RELEASE_TAG = /^(v\d+\.\d+\.\d+)-/;

/** TOML split into statements without comments; multi-line values stay whole. */
function statements(text) {
  const result = [];
  let current = '';
  let depth = 0;
  for (const [token] of text.replaceAll('\r', '').matchAll(TOKEN)) {
    if (token.startsWith('#')) continue;
    if (token === '[' || token === '{') depth += 1;
    else if (token === ']' || token === '}') depth -= 1;
    if (token === '\n' && depth <= 0) {
      result.push(current.trim());
      current = '';
    } else {
      current += token;
    }
  }
  result.push(current.trim());
  return result.filter(Boolean);
}

const keyParts = (key) => (key.match(KEY_PART) ?? []).map((part) => part.replace(/^["']|["']$/g, ''));
const unquote = (value) => value.slice(1, -1);

/** Index of the dependency name in a full key path, or -1 outside dependency tables. */
function nameIndex(path) {
  if (path[0] === 'patch') return 2;
  const table = path.findIndex((part) => DEPENDENCIES.test(part));
  return table === -1 ? -1 : table + 1;
}

/** `git` and `tag` of every dependency, whether written inline, as a table or with dotted keys. */
function dependencyFields(text) {
  const dependencies = new Map();
  const add = (path, value) => {
    const index = nameIndex(path);
    if (index === -1 || path.length !== index + 2) return;
    const id = JSON.stringify(path.slice(0, index + 1));
    if (!dependencies.has(id)) dependencies.set(id, { name: path[index] });
    dependencies.get(id)[path[index + 1]] = value;
  };

  let table = [];
  for (const statement of statements(text)) {
    if (statement.startsWith('[')) {
      table = keyParts(statement.replace(/^\[+|\]+$/g, ''));
      continue;
    }
    const match = /^((?:"[^"]*"|'[^']*'|[^="'])+)=\s*([\s\S]*)$/.exec(statement);
    if (!match) continue;
    const path = [...table, ...keyParts(match[1])];
    const value = match[2];
    if (value.startsWith('{')) {
      for (const [, key, field] of value.matchAll(FIELD)) add([...path, key], unquote(field));
    } else if (/^["']/.test(value)) {
      add(path, unquote(value));
    }
  }
  return [...dependencies.values()];
}

export function parseGitDeps(text, owner) {
  const url = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i;
  const result = [];
  for (const { name, git: source, tag } of dependencyFields(text)) {
    const match = url.exec(source ?? '');
    if (!match || tag === undefined || match[1].toLowerCase() !== owner.toLowerCase()) continue;
    result.push({ name, repo: `${match[1]}/${match[2]}`, tag });
  }
  return result;
}

function listRemoteTags(url) {
  const result = spawnSync('git', ['ls-remote', '--tags', '--refs', url], {
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
    maxBuffer: 64 * 1024 * 1024,
    timeout: 60_000,
    windowsHide: true,
  });
  if (result.error || result.status !== 0) return null;
  return [...result.stdout.matchAll(/\trefs\/tags\/(.+?)\r?$/gm)].map((match) => match[1]);
}

/** A pre-release is outdated as soon as its own release, or a later one, exists. */
function isOutdated(tag, latest) {
  if (RELEASE_TAG.test(tag)) return compareVersions(latest, tag) > 0;
  const base = PRE_RELEASE_TAG.exec(tag)?.[1];
  return base !== undefined && compareVersions(latest, base) >= 0;
}

export function checkGitDeps(project, owner, { listTags = listRemoteTags } = {}) {
  const files = git(project, ['ls-files', '-z', '--', ':(glob)**/Cargo.toml'])
    .stdout.split('\0')
    .filter(Boolean);
  const cache = new Map();
  const outdated = [];
  const unchecked = [];

  for (const file of files) {
    const path = join(project, file);
    // Skips deleted files, and symbolic links, which could lead outside the project.
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) continue;
    for (const { name, repo, tag } of parseGitDeps(readFileSync(path, 'utf8'), owner)) {
      const url = `https://github.com/${repo}`;
      if (!cache.has(url)) cache.set(url, listTags(url));
      const tags = cache.get(url);
      if (tags === null) {
        unchecked.push({ file, name, repo });
        continue;
      }
      const latest = tags.filter((candidate) => RELEASE_TAG.test(candidate)).sort(compareVersions).at(-1);
      if (latest && isOutdated(tag, latest)) outdated.push({ file, name, repo, tag, latest });
    }
  }
  return { outdated, unchecked };
}
