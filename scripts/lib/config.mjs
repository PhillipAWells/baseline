import { BaselineError } from './errors.mjs';

export const CONFIG_FILE = '.baseline.json';
export const TYPES = ['node', 'rust'];

const KEYS = ['repo', 'types', 'visibility', 'unmanaged'];
const VISIBILITIES = ['public', 'private'];
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
// Repository-relative, forward slashes, no empty, "." or ".." segments.
const REPO_PATH = /^(?!.*(?:^|\/)\.{0,2}(?:\/|$))(?![A-Za-z]:)[^\\\r\n]+$/;

function fail(message) {
  throw new BaselineError(`${CONFIG_FILE}: ${message}`, 2);
}

export function parseConfig(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    fail(`invalid JSON: ${error.message}`);
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) fail('must be a JSON object');

  for (const key of Object.keys(data)) {
    if (!KEYS.includes(key)) fail(`unknown key "${key}"`);
  }

  const { repo, types, visibility, unmanaged = [] } = data;
  if (typeof repo !== 'string' || !REPO.test(repo)) fail('"repo" must be an "owner/name" slug');
  if (
    !Array.isArray(types) ||
    types.some((type) => !TYPES.includes(type)) ||
    new Set(types).size !== types.length
  ) {
    fail(`"types" must be an array of ${TYPES.join(', ')} without duplicates`);
  }
  if (!VISIBILITIES.includes(visibility)) fail(`"visibility" must be ${VISIBILITIES.join(' or ')}`);
  if (
    !Array.isArray(unmanaged) ||
    unmanaged.some((path) => typeof path !== 'string' || !REPO_PATH.test(path))
  ) {
    fail('"unmanaged" must be an array of repository-relative paths with forward slashes');
  }

  return { repo, types: TYPES.filter((type) => types.includes(type)), visibility, unmanaged };
}

export function serializeConfig({ repo, types, visibility, unmanaged = [] }) {
  return `${JSON.stringify({ repo, types, visibility, unmanaged }, null, 2)}\n`;
}
