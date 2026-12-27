import { BaselineError } from './errors.mjs';

export const MANIFEST_FILE = 'manifest.json';

const SCHEMA = 1;
const REQUIRED = ['dest', 'category', 'source'];
const KEYS = [...REQUIRED, 'type', 'visibility', 'executable'];
const VALUES = {
  category: ['verbatim', 'block', 'template', 'seed'],
  type: ['node', 'rust', 'none'],
  visibility: ['public', 'private'],
  executable: [true, false],
};
// Repository-relative, forward slashes, no empty, "." or ".." segments.
const REPO_PATH = /^(?!.*(?:^|\/)\.{0,2}(?:\/|$))(?![A-Za-z]:)[^\\\r\n]+$/;

function fail(message) {
  throw new BaselineError(`${MANIFEST_FILE}: ${message}`, 2);
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function checkEntry(entry, index) {
  const at = `files[${index}]`;
  if (!isObject(entry)) fail(`${at} must be an object`);
  for (const key of Object.keys(entry)) {
    if (!KEYS.includes(key)) fail(`${at}: unknown key "${key}"`);
    if (Object.hasOwn(VALUES, key) && !VALUES[key].includes(entry[key])) {
      fail(`${at}: unknown "${key}" value ${JSON.stringify(entry[key])}`);
    }
  }
  for (const key of REQUIRED) {
    if (!Object.hasOwn(entry, key)) fail(`${at}: missing "${key}"`);
  }
  for (const key of ['dest', 'source']) {
    if (typeof entry[key] !== 'string' || !REPO_PATH.test(entry[key])) {
      fail(`${at}: "${key}" must be a repository-relative path with forward slashes`);
    }
  }
}

export function parseManifest(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    fail(`invalid JSON: ${error.message}`);
  }
  if (!isObject(data)) fail('must be a JSON object');
  // Checked first: a newer schema may also bring keys this version does not know.
  if (data.schema !== SCHEMA) {
    fail(`unsupported schema ${JSON.stringify(data.schema)}; update the baseline checkout`);
  }
  for (const key of Object.keys(data)) {
    if (key !== 'schema' && key !== 'files') fail(`unknown key "${key}"`);
  }
  if (!Array.isArray(data.files)) fail('"files" must be an array');

  const categories = new Map();
  data.files.forEach((entry, index) => {
    checkEntry(entry, index);
    const seen = categories.get(entry.dest) ?? new Set();
    categories.set(entry.dest, seen.add(entry.category));
  });
  for (const [dest, seen] of categories) {
    if (seen.size > 1 && !(seen.size === 2 && seen.has('seed') && seen.has('block'))) {
      fail(`"${dest}" mixes categories ${[...seen].join(', ')}`);
    }
  }
  return { schema: data.schema, files: data.files };
}

function matches(entry, { types, visibility }) {
  const typeMatches =
    entry.type === undefined ||
    (entry.type === 'none' ? types.length === 0 : types.includes(entry.type));
  return typeMatches && (entry.visibility === undefined || entry.visibility === visibility);
}

export function selectEntries(manifest, config) {
  const unmanaged = new Set(config.unmanaged);
  const groups = new Map();
  for (const entry of manifest.files) {
    if (unmanaged.has(entry.dest) || !matches(entry, config)) continue;
    const group = groups.get(entry.dest);
    if (group) group.push(entry);
    else groups.set(entry.dest, [entry]);
  }

  return [...groups.keys()].sort().map((path) => {
    const group = groups.get(path);
    const seeds = group.filter((entry) => entry.category === 'seed');
    const owned = group.filter((entry) => entry.category !== 'seed');
    const category = owned.length > 0 ? owned[0].category : 'seed';
    if (seeds.length > 1 || (category === 'verbatim' && owned.length > 1)) {
      fail(`"${path}" has several verbatim or seed entries for this project`);
    }
    return {
      path,
      category,
      sources: (owned.length > 0 ? owned : seeds).map((entry) => entry.source),
      seed: owned.length > 0 && seeds.length > 0 ? seeds[0].source : null,
      executable: group.some((entry) => entry.executable === true),
    };
  });
}
