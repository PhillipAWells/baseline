import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const root = new URL('../', import.meta.url);
const read = (path) => readFileSync(new URL(path, root), 'utf8').replaceAll('\r', '');
const withNewline = (text) => (text.endsWith('\n') ? text : `${text}\n`);

const COMMON = 'shared/common/agents/rules.md';
const FRAGMENTS = { node: 'shared/node/agents/rules.md', rust: 'shared/rust/agents/rules.md' };

// The largest block a project can get: every type, concatenated in manifest order.
const sources = JSON.parse(read('manifest.json'))
  .files.filter((entry) => entry.dest === 'AGENTS.md' && entry.category === 'block')
  .map((entry) => entry.source);
const block = `<!-- >>> baseline -->\n${sources.map((source) => withNewline(read(source))).join('')}<!-- <<< baseline -->\n`;

test('manifest builds the AGENTS.md block from the common and type rules', () => {
  assert.deepEqual(sources, [COMMON, FRAGMENTS.node, FRAGMENTS.rust]);
});

test('AGENTS.md block with both types is within 60 lines and 3072 bytes', (t) => {
  const lines = block.split('\n').length - 1;
  const bytes = Buffer.byteLength(block);
  t.diagnostic(`block size: ${lines} lines, ${bytes} bytes`);
  assert.ok(lines <= 60, `${lines} lines`);
  assert.ok(bytes <= 3072, `${bytes} bytes`);
});

test('AGENTS.md block has no @ outside backticks', () => {
  assert.doesNotMatch(block.replaceAll(/`[^`\n]*`/g, ''), /@/);
});

test('rule fragments have the required headings and pointer', () => {
  const common = read(COMMON);
  assert.ok(common.startsWith('## Shared rules\n'));
  assert.match(common.trimEnd().split('\n').at(-1), /`docs\/CONVENTIONS\.md`/);
  assert.ok(read(FRAGMENTS.node).startsWith('\n### Node\n'));
  assert.ok(read(FRAGMENTS.rust).startsWith('\n### Rust\n'));
});

test('CONVENTIONS.md points to AGENTS.md and repeats no core rule', () => {
  const conventions = read('shared/common/docs/CONVENTIONS.md');
  assert.match(conventions, /`AGENTS\.md`/);
  const repeated = block
    .split('\n')
    .filter((line) => line.startsWith('- '))
    .filter((line) => conventions.includes(line.slice(2)));
  assert.deepEqual(repeated, []);
});
