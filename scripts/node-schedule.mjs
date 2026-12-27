// Fails when the Node versions tested by this repository's workflows differ from
// the supported LTS lines of the Node release schedule.
//
//   node scripts/node-schedule.mjs [--schedule <file>]
import { readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const SCHEDULE_URL = 'https://raw.githubusercontent.com/nodejs/Release/main/schedule.json';
const WORKFLOWS = ['.github/workflows/checks.yml', '.github/workflows/ci.yml'];

// The default of the `node-versions` input, and a matrix written as `node: [...]`.
const DECLARATIONS = [
  /^[ \t]+node-versions:[ \t]*\n(?:[ \t]+(?!default:)[\w-]+:.*\n)*[ \t]+default:[ \t]*'(\[.*\])'/gm,
  /^[ \t]+node:[ \t]*(\[.*\])[ \t]*$/gm,
];

// The major versions of the lines that have entered LTS and not ended on the date.
export function supportedLts(schedule, date) {
  const day = date.toISOString().slice(0, 10);
  return Object.entries(schedule)
    .filter(([, line]) => line.lts <= day && day < line.end)
    .map(([name]) => Number(name.slice(1)))
    .sort((a, b) => a - b);
}

// The one list of Node versions that a workflow declares.
export function declaredVersions(yamlText) {
  const text = yamlText.replaceAll('\r', '');
  const lists = DECLARATIONS.flatMap((pattern) => [...text.matchAll(pattern)].map((match) => match[1]));
  if (lists.length !== 1) {
    throw new Error(`expected one list of Node versions, found ${lists.length}`);
  }
  return JSON.parse(lists[0]).map(Number);
}

async function loadSchedule(file) {
  if (file !== undefined) return JSON.parse(readFileSync(file, 'utf8'));
  const response = await fetch(SCHEDULE_URL, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`${SCHEDULE_URL}: HTTP ${response.status}`);
  return response.json();
}

async function main(args) {
  const { values } = parseArgs({ args, options: { schedule: { type: 'string' } } });
  const expected = supportedLts(await loadSchedule(values.schedule), new Date());

  for (const path of WORKFLOWS) {
    const declared = declaredVersions(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'));
    const actual = [...declared].sort((a, b) => a - b);
    if (actual.join() !== expected.join()) {
      console.error(`FAIL: ${path} tests Node ${actual.join(', ')}; supported LTS: ${expected.join(', ')}`);
      process.exitCode = 1;
    }
  }
  if (!process.exitCode) console.log(`OK: Node ${expected.join(', ')}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(`FAIL: ${error.message}`);
    process.exitCode = 1;
  }
}
