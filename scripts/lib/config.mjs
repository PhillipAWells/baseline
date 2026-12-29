import { BaselineError } from './errors.mjs';

export const CONFIG_FILE = '.baseline.json';
export const TYPES = ['node', 'rust'];

const KEYS = ['repo', 'types', 'visibility', 'unmanaged', 'licenses'];
const VISIBILITIES = ['public', 'private'];
// What `licenses` may declare. check-manifest.mjs has the same list.
const LICENSE_OVERRIDES = ['Apache-2.0'];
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

  const { repo, types, visibility, unmanaged = [], licenses = {} } = data;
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

  if (
    licenses === null ||
    typeof licenses !== 'object' ||
    Array.isArray(licenses) ||
    Object.entries(licenses).some(([dir, id]) => !REPO_PATH.test(dir) || !LICENSE_OVERRIDES.includes(id))
  ) {
    fail(`"licenses" must map repository-relative package directories to ${LICENSE_OVERRIDES.join(' or ')}`);
  }
  const overridden = Object.keys(licenses).length > 0;
  if (overridden && visibility !== 'public') fail('"licenses" is only allowed for a public repository');

  return {
    repo,
    types: TYPES.filter((type) => types.includes(type)),
    visibility,
    unmanaged,
    ...(overridden && { licenses }),
  };
}

export function serializeConfig({ repo, types, visibility, unmanaged = [], licenses }) {
  return `${JSON.stringify({ repo, types, visibility, unmanaged, licenses }, null, 2)}\n`;
}
