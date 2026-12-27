// Entry point of the release workflow; see SPEC.md sections 11 and 15.6.
import { parseArgs } from 'node:util';
import { BaselineError } from './lib/errors.mjs';
import * as release from './lib/release.mjs';

// Each module adds its subcommands as `{ options, run(values) }`.
const COMMANDS = { ...release.commands };

const USAGE = `Usage: node scripts/release.mjs <command> [options]

verify  --project <dir> --repo <owner/name> --private <true|false> --tag <tag> --sha <commit>
        [--cargo-metadata <file>] [--dry-run]
stamp   --project <dir> --version <X.Y.Z[-dev.N]>
pack    --project <dir> --out <dir>`;

async function main(args) {
  const [name, ...rest] = args;
  if (args.includes('--help')) {
    console.log(USAGE);
    return 0;
  }
  if (!Object.hasOwn(COMMANDS, name)) throw new BaselineError(`expected a command\n${USAGE}`, 2);
  const command = COMMANDS[name];
  let values;
  try {
    ({ values } = parseArgs({ args: rest, options: command.options }));
  } catch (error) {
    throw new BaselineError(error.message, 2);
  }
  return command.run(values);
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  // Messages may quote project files: no line may start a workflow command.
  for (const line of error.message.split('\n')) console.error(`release: ${release.printable(line)}`);
  process.exitCode = error instanceof BaselineError ? error.exitCode : 1;
}
