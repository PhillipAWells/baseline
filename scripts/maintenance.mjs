// Entry point of the maintenance workflow; see SPEC.md section 15.3.
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { BaselineError } from './lib/errors.mjs';
import { gh as runGh } from './lib/gh.mjs';
import { inspect, renderIssue, syncIssue } from './lib/report.mjs';
import { openSource, projectPath } from './lib/status.mjs';

const USAGE = 'Usage: node scripts/maintenance.mjs --project <dir> --repo <owner/name> [--dry-run]';
const OPTIONS = {
  project: { type: 'string' },
  repo: { type: 'string' },
  'dry-run': { type: 'boolean' },
};

export function main(args, { gh = runGh } = {}) {
  let values;
  try {
    ({ values } = parseArgs({ args, options: OPTIONS }));
  } catch (error) {
    throw new BaselineError(`${error.message}\n${USAGE}`, 2);
  }
  if (!values.project || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(values.repo ?? '')) {
    throw new BaselineError(USAGE, 2);
  }

  const project = projectPath([values.project]);
  // The source is this checkout, at the release the caller pins; no fetch.
  const report = inspect({ project, ...openSource({ 'no-fetch': true }) });
  if (values['dry-run']) {
    console.log(renderIssue(report));
    return 0;
  }

  console.log(`issue: ${syncIssue({ gh, repo: values.repo, report })}`);
  if (report.error === null) return 0;
  console.error(`baseline: ${report.error}`);
  return 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(`baseline: ${error.message}`);
    process.exitCode = error instanceof BaselineError ? error.exitCode : 1;
  }
}
