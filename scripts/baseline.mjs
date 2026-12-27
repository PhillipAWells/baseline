// Command-line entry point; see SPEC.md section 10.
import { parseArgs } from 'node:util';
import { BaselineError } from './lib/errors.mjs';
import * as fleet from './lib/fleet.mjs';
import * as gate from './lib/gate.mjs';
import * as init from './lib/init.mjs';
import * as settings from './lib/settings.mjs';
import * as status from './lib/status.mjs';
import * as sync from './lib/sync.mjs';

const COMMANDS = { init, sync, status, gate, settings, fleet };
const COMMON = {
  source: { type: 'string' },
  'no-fetch': { type: 'boolean' },
  help: { type: 'boolean' },
};
const USAGE = `Usage: node scripts/baseline.mjs <init|sync|status|gate> <project-path> [options]
       node scripts/baseline.mjs settings <owner/repo> [options]
       node scripts/baseline.mjs fleet [options]

init     [--repo <owner/name>] [--type node|rust]... [--visibility public|private]
         [--unmanaged <path>]... [--to vX.Y.Z] [--force]
sync     [--to vX.Y.Z] [--force] [--in-place] [--worktree-root <dir>]
         [--repo <owner/name>] [--no-commit]
status   [--json]
gate     checks the packages on npm before a release tag
settings [--apply] [--json]
fleet    [--owner <login>] [--exclude <owner/repo>]... [--enable-schedules] [--json]

All commands: [--source <dir>] [--no-fetch] [--help]`;

async function main(args) {
  const [name, ...rest] = args;
  if (args.includes('--help')) {
    console.log(USAGE);
    return 0;
  }
  if (!Object.hasOwn(COMMANDS, name)) {
    throw new BaselineError(`expected a command\n${USAGE}`, 2);
  }
  const command = COMMANDS[name];
  let parsed;
  try {
    const options = { ...COMMON, ...command.options };
    parsed = parseArgs({ args: rest, options, allowPositionals: true });
  } catch (error) {
    throw new BaselineError(error.message, 2);
  }
  return command.run(parsed.positionals, parsed.values);
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  console.error(`baseline: ${error.message}`);
  process.exitCode = error instanceof BaselineError ? error.exitCode : 1;
}
