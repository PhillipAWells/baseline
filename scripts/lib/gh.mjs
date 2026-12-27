import { spawnSync } from 'node:child_process';
import { BaselineError } from './errors.mjs';

export function gh(args, { input, allowFailure = false } = {}) {
  const result = spawnSync('gh', args, {
    input,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.error) throw new BaselineError(`cannot run gh: ${result.error.message}`);
  const { status, stdout, stderr } = result;
  if (status !== 0 && !allowFailure) {
    const reason = stderr.trim() || `exit status ${status}`;
    throw new BaselineError(`gh ${args.join(' ')} failed: ${reason}`);
  }
  return { status, stdout, stderr };
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function api(run, path, { method = 'GET', body } = {}) {
  const args = ['api', '--method', method, path];
  let input;
  if (body !== undefined) {
    args.push('--input', '-');
    input = JSON.stringify(body);
  }
  const { status, stdout, stderr } = run(args, { input, allowFailure: true });
  const data = parseJson(stdout);
  // GraphQL reports failures in the body, not only through the HTTP status.
  const ok = status === 0 && !(path === 'graphql' && data?.errors?.length > 0);
  const code = ok ? null : /\bHTTP (\d{3})\b/.exec(stderr)?.[1];
  return { ok, httpStatus: code ? Number(code) : null, data };
}
