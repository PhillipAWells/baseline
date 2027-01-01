// The publish gate; see SPEC.md section 10.7. It reads from npm and prints what
// the maintainer has to do: it never publishes, logs in or configures anything.
// npm output is never echoed, so no token or registry URL can reach the log.
import { isPublishable, readPackages } from '../../shared/node/scripts/packages.mjs';
import { CONFIG_FILE, parseConfig } from './config.mjs';
import { BaselineError } from './errors.mjs';
import { compareVersions } from './git.mjs';
import { npm as runNpm, PACKAGE_NAME } from './release.mjs';
import { projectPath, readerFor } from './status.mjs';

export const options = {};

const WORKFLOW = '.github/workflows/release.yml';
// `npm trust` with permission flags needs this version.
const TRUST_NPM = '11.15.0';
const DENIED = ['E401', 'E403', 'ENEEDAUTH', 'EOTP'];
const GITHUB_SLUG = /github\.com[/:]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?(?:#.*)?$/i;

const warn = (message) => console.error(`baseline: warning: ${message}`);
const errorCode = (stderr) => /\b(E[A-Z0-9_]{2,})\b/.exec(stderr)?.[1] ?? null;

// Why npm could not answer, from its error code alone.
function reason({ status, stderr }) {
  const code = errorCode(stderr);
  if (code && DENIED.includes(code)) {
    return `npm refused access (${code}): not logged in, or the login has no access; run npm login`;
  }
  return `npm failed (${code ?? `exit status ${status}`})`;
}

function publishablePackages(project, config) {
  if (!config.types.includes('node')) return [];
  const { packages, problems } = readPackages(project);
  if (problems.length > 0) {
    throw new BaselineError(problems.map(({ file, field }) => `${file}: ${field}`).join('\n'), 2);
  }
  const publishable = packages.filter(({ pkg }) => isPublishable(pkg));
  // Every name is checked before npm is run: on Windows it goes through the shell.
  for (const { file, pkg } of publishable) {
    if (typeof pkg.name !== 'string' || !PACKAGE_NAME.test(pkg.name)) {
      throw new BaselineError(`${file}: name must match ${PACKAGE_NAME.source}`, 2);
    }
  }
  return publishable;
}

function checkNpmVersion(npm) {
  const { status, stdout } = npm(['--version']);
  const version = status === 0 ? /^\d+\.\d+\.\d+/.exec(stdout.trim())?.[0] : undefined;
  if (version === undefined) {
    warn(`cannot read the npm version; npm trust needs ${TRUST_NPM} or later`);
  } else if (compareVersions(`v${version}`, `v${TRUST_NPM}`) < 0) {
    warn(`npm ${version} is too old for npm trust, which needs ${TRUST_NPM} or later`);
  }
}

function reportMissing(name, file, access) {
  const unsure =
    access === 'public'
      ? 'npm also answers 404 for a private package that the login cannot see'
      : 'npm also answers 404 for a private package that the logged-in account has no access to';
  console.log(`${name}: not found on npm (${unsure}; if it exists, get access instead).`);
  console.log(`  Publish it once by hand, with version 0.0.0 (suggested) in ${file}, from its directory:`);
  console.log(`    npm publish --access ${access}`);
  console.log('  If npm refuses 0.0.0 because the name had versions that were unpublished, use the next');
  console.log('  patch version after the highest of them.');
  console.log('  Then run gate again.');
}

// The repository named by the published package: the only hint npm gives without
// 2FA about a trusted publisher set up for another repository.
function otherRepository(npm, name, repo) {
  const { status, stdout } = npm(['view', name, 'repository.url']);
  const slug = status === 0 ? GITHUB_SLUG.exec(stdout.trim())?.[1] : undefined;
  return slug !== undefined && slug.toLowerCase() !== repo.toLowerCase() ? slug : null;
}

function reportExisting(npm, name, repo) {
  console.log(`${name}: exists on npm. gate cannot see its trusted publisher, so run:`);
  console.log(`    npm trust github ${name} --repo ${repo} --file release.yml --allow-publish`);
  console.log(`    npm trust list ${name}`);
  const other = otherRepository(npm, name, repo);
  if (other !== null) {
    console.log(`  WARNING: the published package names the repository ${other}, not ${repo}.`);
    console.log('  A trusted publisher for that repository must be replaced.');
  }
  console.log('  A package has one trusted publisher. If the list shows another repository or file,');
  console.log(`  replace it: npm trust revoke ${name} --id <id>, then npm trust github again.`);
}

export async function run(positionals, values, { npm = runNpm } = {}) {
  const project = projectPath(positionals);
  const text = readerFor(project)(CONFIG_FILE);
  if (text === null) throw new BaselineError(`${CONFIG_FILE} is missing`, 2);
  const config = parseConfig(text);
  const publishable = publishablePackages(project, config);
  if (publishable.length === 0) {
    console.log('no npm packages to publish');
    return 0;
  }

  const access = config.visibility === 'public' ? 'public' : 'restricted';
  if (access === 'restricted') {
    const login = npm(['whoami']);
    if (login.status !== 0) {
      throw new BaselineError(`cannot check private packages: ${reason(login)}`);
    }
  }

  if (readerFor(project)(WORKFLOW) === null) {
    warn(`${WORKFLOW} is missing, so there is no workflow for npm to trust`);
  }
  checkNpmVersion(npm);

  let failed = false;
  let found = false;
  for (const { file, pkg } of publishable) {
    const { name } = pkg;
    const result = npm(['view', name, 'name']);
    if (result.status === 0) {
      found = true;
      reportExisting(npm, name, config.repo);
      continue;
    }
    failed = true;
    if (errorCode(result.stderr) === 'E404') reportMissing(name, file, access);
    else console.log(`${name}: not checked: ${reason(result)}`);
  }

  if (found) {
    console.log('npm trust needs 2FA and npm 11.15 or later: https://docs.npmjs.com/cli/v11/commands/npm-trust');
    console.log(
      'A new trusted publisher expires unless a publish succeeds within 2 days: https://docs.npmjs.com/trusted-publishers',
    );
  }
  return failed ? 1 : 0;
}
