import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { declaredVersions, supportedLts } from '../scripts/node-schedule.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/node-schedule.mjs', import.meta.url));

// Started and ended long ago or far in the future, so that the tests do not expire.
const SCHEDULE = {
  'v0.8': { start: '2012-06-25', end: '2014-07-31' },
  v18: { start: '2000-01-01', lts: '2000-06-01', end: '2001-01-01' },
  v22: { start: '2000-01-01', lts: '2000-06-01', end: '2999-01-01' },
  v23: { start: '2000-01-01', end: '2999-01-01' },
  v24: { start: '2000-01-01', lts: '2000-06-01', end: '2999-01-01' },
  v30: { start: '2998-01-01', lts: '2998-06-01', end: '2999-01-01' },
};

const checks = (list) => `on:
  workflow_call:
    inputs:
      node:
        type: boolean
        default: false
      node-versions:
        description: JSON array of the Node versions to test
        type: string
        default: '${list}'
jobs:
  check:
    strategy:
      matrix:
        node: \${{ fromJSON(inputs.node && inputs.node-versions || '[""]') }}
`;

const ci = (list) => `jobs:
  check:
    strategy:
      matrix:
        node: ${list}
  check-windows:
    steps:
      - with:
          node-version: 24
`;

describe('supportedLts', () => {
  test('lists the lines that have entered LTS and not ended', () => {
    assert.deepEqual(supportedLts(SCHEDULE, new Date('2026-01-01')), [22, 24]);
  });

  test('includes the LTS date and excludes the end date', () => {
    const schedule = { v22: { start: '2024-04-24', lts: '2024-10-29', end: '2027-04-30' } };
    assert.deepEqual(supportedLts(schedule, new Date('2024-04-24')), []);
    assert.deepEqual(supportedLts(schedule, new Date('2024-10-28')), []);
    assert.deepEqual(supportedLts(schedule, new Date('2024-10-29')), [22]);
    assert.deepEqual(supportedLts(schedule, new Date('2027-04-29')), [22]);
    assert.deepEqual(supportedLts(schedule, new Date('2027-04-30')), []);
  });
});

describe('declaredVersions', () => {
  test('reads the node-versions default', () => {
    assert.deepEqual(declaredVersions(checks('["22","24"]')), [22, 24]);
  });

  test('reads the matrix, with CRLF line endings', () => {
    assert.deepEqual(declaredVersions(ci('[22, 24]').replaceAll('\n', '\r\n')), [22, 24]);
  });

  test('fails without a list', () => {
    assert.throws(() => declaredVersions('name: CI\n'), /found 0/);
  });

  test('reads the workflows of this repository', () => {
    const read = (file) => readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), 'utf8');
    assert.deepEqual(declaredVersions(read('checks.yml')), declaredVersions(read('ci.yml')));
  });
});

describe('command', () => {
  let dir;

  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'baseline-schedule-'));
    mkdirSync(join(dir, 'scripts'));
    mkdirSync(join(dir, '.github', 'workflows'), { recursive: true });
    copyFileSync(SCRIPT, join(dir, 'scripts', 'node-schedule.mjs'));
    writeFileSync(join(dir, 'schedule.json'), JSON.stringify(SCHEDULE));
  });

  after(() => rmSync(dir, { recursive: true, force: true }));

  function run(checksList, ciList) {
    writeFileSync(join(dir, '.github', 'workflows', 'checks.yml'), checks(checksList));
    writeFileSync(join(dir, '.github', 'workflows', 'ci.yml'), ci(ciList));
    const args = [join(dir, 'scripts', 'node-schedule.mjs'), '--schedule', join(dir, 'schedule.json')];
    return spawnSync(process.execPath, args, { encoding: 'utf8' });
  }

  test('passes when both lists match', () => {
    const result = run('["22","24"]', '[24, 22]');
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /OK: Node 22, 24/);
  });

  test('fails when the checks.yml default differs', () => {
    const result = run('["22"]', '[22, 24]');
    assert.equal(result.status, 1);
    assert.match(result.stderr, /checks\.yml tests Node 22;/);
    assert.doesNotMatch(result.stderr, /ci\.yml/);
  });

  test('fails when the ci.yml matrix differs', () => {
    const result = run('["22","24"]', '[22, 24, 26]');
    assert.equal(result.status, 1);
    assert.match(result.stderr, /ci\.yml tests Node 22, 24, 26;/);
    assert.doesNotMatch(result.stderr, /checks\.yml/);
  });
});
