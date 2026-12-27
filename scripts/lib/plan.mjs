import { makeBlock, markersFor, readBlock, removeBlock, writeBlock } from './blocks.mjs';
import { CONFIG_FILE } from './config.mjs';
import { BaselineError } from './errors.mjs';
import { showFile } from './git.mjs';
import { LOCK_FILE, blobId } from './lock.mjs';
import { MANIFEST_FILE, parseManifest, selectEntries } from './manifest.mjs';
import { render, templateValues } from './render.mjs';

export function loadExpected({
  source,
  commit,
  version,
  config,
  year = new Date().getUTCFullYear(),
}) {
  const manifest = parseManifest(showFile(source, commit, MANIFEST_FILE));
  const templates = templateValues(config, { version, commit });
  const seeds = templateValues(config, { version, commit, year });
  const load = (path) => {
    const text = showFile(source, commit, path).replaceAll('\r', '');
    return text.endsWith('\n') ? text : `${text}\n`;
  };

  const files = selectEntries(manifest, config).map((entry) => {
    const { path, category, executable } = entry;
    const values = { template: templates, seed: seeds }[category];
    let content = entry.sources
      .map((name) => (values ? render(load(name), values) : load(name)))
      .join('');
    if (category === 'block') content = makeBlock(content, markersFor(path));
    const initial = entry.seed === null ? null : render(load(entry.seed), seeds);
    const hash = category === 'seed' ? null : blobId(content);
    return { path, category, content, initial, hash, executable };
  });

  return { version, commit, files };
}

// Hash of what is owned in `text`: the block or the whole file. Null when absent.
function currentHash(text, category, markers) {
  if (text === null) return null;
  if (category !== 'block') return blobId(text);
  const block = readBlock(text, markers);
  return block === null ? null : blobId(block);
}

// Section 10.1 for one path that is not unmanaged. Returns null when nothing is to be written.
function planPath(path, file, entry, text) {
  const category = file?.category ?? entry.category;
  const action = (op, content, conflict = false) => ({
    path,
    category,
    op,
    content,
    executable: file?.executable ?? false,
    conflict,
  });

  if (category === 'seed') return text === null ? action('create', file.content) : null;

  const markers = markersFor(path);
  const next = file?.hash ?? null;
  const old = entry?.hash ?? null;

  let current;
  try {
    current = currentHash(text, category, markers);
  } catch (error) {
    if (!(error instanceof BaselineError)) throw error;
    // Malformed block: repairing it replaces the whole file. Without a new block there is
    // nothing to repair it with, and deleting it would lose the project's own lines.
    return file
      ? action('update', writeBlock(file.initial, file.content, markers), true)
      : action('refuse', null, true);
  }

  // An untouched whole file that becomes a block file is replaced, not kept below the block.
  if (category === 'block' && entry && entry.category !== 'block' && text !== null) {
    if (blobId(text) === old) {
      return action('update', writeBlock(file.initial, file.content, markers));
    }
  }

  if (current === next) return null;

  const conflict = current !== null && current !== old;
  if (file) {
    const content =
      category === 'block' ? writeBlock(text ?? file.initial, file.content, markers) : file.content;
    return action(text === null ? 'create' : 'update', content, conflict);
  }
  const rest = category === 'block' ? removeBlock(text, markers) : '';
  return rest.trim() === ''
    ? action('delete', null, conflict)
    : action('update', rest, conflict);
}

export function planChanges({ expected, lock, unmanaged, read }) {
  const files = new Map(expected.files.map((file) => [file.path, file]));
  const entries = new Map((lock?.entries ?? []).map((entry) => [entry.path, entry]));
  const skipped = new Set(unmanaged);

  return [...new Set([...files.keys(), ...entries.keys()])]
    .filter((path) => !skipped.has(path))
    .sort()
    .map((path) => planPath(path, files.get(path), entries.get(path), read(path)))
    .filter((action) => action !== null);
}

// Managed paths that are, or lie below, a symbolic link: writing them would reach the link target.
export function findLinks({ expected, lock, unmanaged, isLink }) {
  const skipped = new Set(unmanaged);
  const paths = [...expected.files, ...(lock?.entries ?? [])]
    .map((file) => file.path)
    .filter((path) => !skipped.has(path));
  return [...new Set([...paths, CONFIG_FILE, LOCK_FILE])]
    .filter((path) => path.split('/').some((_, i, parts) => isLink(parts.slice(0, i + 1).join('/'))))
    .sort();
}

export function nextLock({ version, commit, files }) {
  const entries = files
    .filter((file) => file.category !== 'seed')
    .map(({ hash, category, path }) => ({ hash, category, path }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { version, commit, entries };
}

export function findModified(lock, read) {
  return lock.entries
    .filter(({ hash, category, path }) => {
      try {
        return currentHash(read(path), category, markersFor(path)) !== hash;
      } catch (error) {
        if (error instanceof BaselineError) return true;
        throw error;
      }
    })
    .map((entry) => entry.path);
}

export function findStale(lock, expected) {
  const key = ({ hash, category, path }) => `${hash} ${category} ${path}`;
  const locked = lock.entries;
  const wanted = nextLock(expected).entries;
  const lockedKeys = new Set(locked.map(key));
  const wantedKeys = new Set(wanted.map(key));
  const differing = [
    ...locked.filter((entry) => !wantedKeys.has(key(entry))),
    ...wanted.filter((entry) => !lockedKeys.has(key(entry))),
  ];
  return [...new Set(differing.map((entry) => entry.path))].sort();
}
