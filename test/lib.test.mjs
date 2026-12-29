import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { after, before, describe, test } from 'node:test';

import {
  makeBlock,
  markersFor,
  readBlock,
  removeBlock,
  writeBlock,
} from '../scripts/lib/blocks.mjs';
import { CONFIG_FILE, TYPES, parseConfig, serializeConfig } from '../scripts/lib/config.mjs';
import { BaselineError } from '../scripts/lib/errors.mjs';
import {
  compareVersions,
  fetchTags,
  findShell,
  git,
  latestTag,
  showFile,
  tagCommit,
} from '../scripts/lib/git.mjs';
import { LOCK_FILE, blobId, parseLock, serializeLock } from '../scripts/lib/lock.mjs';
import { MANIFEST_FILE, parseManifest, selectEntries } from '../scripts/lib/manifest.mjs';
import {
  findLinks,
  findModified,
  findStale,
  loadExpected,
  nextLock,
  planChanges,
} from '../scripts/lib/plan.mjs';
import { render, templateValues } from '../scripts/lib/render.mjs';

const root = mkdtempSync(join(tmpdir(), 'baseline-lib-'));

// Isolate Git from the user's configuration and from any surrounding hook.
for (const key of Object.keys(process.env)) {
  if (key.startsWith('GIT_')) delete process.env[key];
}
writeFileSync(join(root, 'gitconfig'), '');
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: join(root, 'gitconfig'),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
});

after(() => rmSync(root, { recursive: true, force: true }));

const exits = (code, pattern) => (error) =>
  error instanceof BaselineError && error.exitCode === code && (!pattern || pattern.test(error.message));

const COMMIT = '0123456789abcdef0123456789abcdef01234567';
const config = (overrides = {}) => ({
  repo: 'owner/demo',
  types: [],
  visibility: 'public',
  unmanaged: [],
  ...overrides,
});

function createRepo(name, files) {
  const directory = join(root, name);
  mkdirSync(directory, { recursive: true });
  git(directory, ['init', '--quiet', '--initial-branch=main']);
  commit(directory, files);
  return directory;
}

function commit(directory, files) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(directory, path)), { recursive: true });
    writeFileSync(join(directory, path), content);
  }
  git(directory, ['add', '--', ...Object.keys(files)]);
  git(directory, ['commit', '--quiet', '-m', 'test']);
  return git(directory, ['rev-parse', 'HEAD']).stdout.trim();
}

test('BaselineError carries an exit code', () => {
  assert.equal(new BaselineError('x').exitCode, 1);
  assert.equal(new BaselineError('x', 2).exitCode, 2);
  assert.ok(new BaselineError('x') instanceof Error);
});

describe('config', () => {
  const valid = { repo: 'o/n', types: ['rust', 'node'], visibility: 'private' };

  test('parses, orders types and defaults unmanaged', () => {
    assert.equal(CONFIG_FILE, '.baseline.json');
    assert.deepEqual(TYPES, ['node', 'rust']);
    assert.deepEqual(parseConfig(JSON.stringify(valid)), {
      repo: 'o/n',
      types: ['node', 'rust'],
      visibility: 'private',
      unmanaged: [],
    });
  });

  test('serializes with fixed key order and a trailing newline', () => {
    const text = serializeConfig({ unmanaged: ['a/b'], visibility: 'public', types: [], repo: 'o/n' });
    assert.equal(
      text,
      '{\n  "repo": "o/n",\n  "types": [],\n  "visibility": "public",\n  "unmanaged": [\n    "a/b"\n  ]\n}\n',
    );
  });

  test('keeps declared licences and rejects others', () => {
    const declared = config({ licenses: { 'packages/a': 'Apache-2.0' } });
    assert.deepEqual(parseConfig(serializeConfig(declared)), declared);
    assert.equal('licenses' in parseConfig(JSON.stringify(config({ licenses: {} }))), false);
    for (const value of [
      config({ licenses: null }),
      config({ licenses: ['packages/a'] }),
      config({ licenses: { '../a': 'Apache-2.0' } }),
      config({ licenses: { 'packages/a': 'GPL-3.0-only' } }),
      config({ licenses: declared.licenses, visibility: 'private' }),
    ]) {
      assert.throws(() => parseConfig(JSON.stringify(value)), exits(2, /"licenses"/));
    }
  });

  test('errors exit 2 and name the field', () => {
    const cases = [
      [{ ...valid, extra: 1 }, /extra/],
      [{ ...valid, repo: 'no-slash' }, /"repo"/],
      [{ ...valid, repo: undefined }, /"repo"/],
      [{ ...valid, types: ['node', 'node'] }, /"types"/],
      [{ ...valid, types: ['go'] }, /"types"/],
      [{ ...valid, visibility: 'internal' }, /"visibility"/],
      [{ ...valid, unmanaged: ['../x'] }, /"unmanaged"/],
      [{ ...valid, unmanaged: 'x' }, /"unmanaged"/],
    ];
    for (const [value, field] of cases) {
      assert.throws(() => parseConfig(JSON.stringify(value)), exits(2, field));
    }
    assert.throws(() => parseConfig('{'), exits(2));
    assert.throws(() => parseConfig('[]'), exits(2));
  });
});

describe('manifest', () => {
  const entry = { dest: 'a', category: 'verbatim', source: 's' };
  const parse = (files, extra = {}) => parseManifest(JSON.stringify({ schema: 1, files, ...extra }));

  test('rejects invalid input with exit 2', () => {
    assert.throws(
      () => parseManifest('{"schema":2,"files":[],"new":1}'),
      exits(2, /update the baseline checkout/),
    );
    assert.throws(() => parse([], { extra: 1 }), exits(2, /extra/));
    for (const bad of [
      { ...entry, extra: 1 },
      { ...entry, category: 'copy' },
      { ...entry, type: 'go' },
      { ...entry, visibility: 'internal' },
      { ...entry, executable: 'yes' },
      { dest: 'a', category: 'verbatim' },
      { ...entry, dest: '../a' },
      { ...entry, dest: '/a' },
      { ...entry, source: 'a\\b' },
    ]) {
      assert.throws(() => parse([bad]), exits(2), JSON.stringify(bad));
    }
    assert.throws(() => parse([entry, { ...entry, category: 'block' }]), exits(2, /mixes/));
    assert.throws(() => selectEntries(parse([entry, entry]), config()), exits(2));
    const seed = { ...entry, category: 'seed' };
    assert.throws(() => selectEntries(parse([seed, seed]), config()), exits(2));
  });

  test('type "none" matches only a project without types; executable is inherited', () => {
    const manifest = parse([
      { dest: 'b', category: 'block', source: 'one' },
      { dest: 'b', category: 'block', source: 'two', type: 'none', executable: true },
    ]);
    assert.deepEqual(selectEntries(manifest, config())[0].sources, ['one', 'two']);
    assert.equal(selectEntries(manifest, config())[0].executable, true);
    const typed = selectEntries(manifest, config({ types: ['node'] }))[0];
    assert.deepEqual(typed.sources, ['one']);
    assert.equal(typed.executable, false);
  });

  const real = parseManifest(
    readFileSync(new URL(`../${MANIFEST_FILE}`, import.meta.url), 'utf8'),
  );
  for (const types of [[], ['node'], ['rust'], ['node', 'rust']]) {
    for (const visibility of ['public', 'private']) {
      test(`manifest.json selects for [${types}] ${visibility}`, () => {
        const selected = selectEntries(real, config({ types, visibility }));
        const byPath = new Map(selected.map((item) => [item.path, item]));
        const paths = [
          '.editorconfig',
          '.gitattributes',
          '.githooks/pre-push',
          '.github/FUNDING.yml',
          '.github/dependabot.yml',
          '.github/workflows/ci.yml',
          '.github/workflows/maintenance.yml',
          '.github/workflows/release.yml',
          '.gitignore',
          'AGENTS.md',
          'CHANGELOG.md',
          'CLAUDE.md',
          'GEMINI.md',
          'LICENSE',
          'README.md',
          'cliff.toml',
          'docs/CONVENTIONS.md',
          'scripts/check.sh',
          ...(types.includes('node') ? ['scripts/check.node.sh', 'scripts/check-manifest.mjs', 'scripts/packages.mjs'] : []),
          ...(types.includes('rust') ? ['scripts/check.rust.sh'] : []),
          ...(visibility === 'public' ? ['SECURITY.md'] : []),
        ].sort();
        assert.deepEqual([...byPath.keys()], paths);

        const agents = byPath.get('AGENTS.md');
        assert.equal(agents.category, 'block');
        assert.equal(agents.seed, 'shared/seed/AGENTS.seed.md');
        assert.deepEqual(agents.sources, [
          'shared/common/agents/rules.md',
          ...types.map((type) => `shared/${type}/agents/rules.md`),
        ]);
        assert.deepEqual(byPath.get('.gitignore').sources, [
          'shared/common/gitignore',
          ...types.map((type) => `shared/${type}/gitignore`),
        ]);
        const claudeSeed = visibility === 'public' ? 'CLAUDE.seed.public.md' : 'CLAUDE.seed.md';
        assert.equal(byPath.get('CLAUDE.md').seed, `shared/seed/${claudeSeed}`);
        assert.equal(byPath.get('GEMINI.md').seed, null);
        assert.equal(byPath.get('LICENSE').category, 'seed');
        assert.equal(byPath.get('LICENSE').seed, null);
        assert.deepEqual(byPath.get('README.md').sources, [`shared/seed/README.${visibility}.md`]);
        assert.equal(byPath.get('.githooks/pre-push').executable, true);
        assert.equal(byPath.get('scripts/check.sh').executable, false);
      });
    }
  }

  test('only private projects seed a memory line in CLAUDE.md', () => {
    const seed = (name) =>
      readFileSync(new URL(`../shared/seed/${name}`, import.meta.url), 'utf8').replaceAll('\r', '');
    const markers = '<!-- >>> baseline -->\n<!-- <<< baseline -->\n';
    assert.equal(seed('CLAUDE.seed.public.md'), markers);
    assert.equal(seed('CLAUDE.seed.md'), `${markers}\nMemory workspace: @@name@@\n`);
  });

  test('unmanaged paths are removed', () => {
    const selected = selectEntries(real, config({ unmanaged: ['AGENTS.md'] }));
    assert.ok(!selected.some((item) => item.path === 'AGENTS.md'));
  });
});

describe('lock', () => {
  test('blobId equals git hash-object on LF content, ignoring CR', () => {
    for (const content of ['', 'a\nb\n', 'no newline', 'caf\u00e9 \u2013 \u{1F600}\n']) {
      const expected = git(root, ['hash-object', '--stdin'], { input: content }).stdout.trim();
      assert.equal(blobId(content), expected);
      assert.equal(blobId(Buffer.from(content)), expected);
      assert.equal(blobId(content.replaceAll('\n', '\r\n')), expected);
    }
  });

  const lock = {
    version: 'v0.1.0',
    commit: COMMIT,
    entries: [
      { hash: blobId('b'), category: 'verbatim', path: 'b with space' },
      { hash: blobId('a'), category: 'block', path: '.a' },
      { hash: blobId('C'), category: 'template', path: 'C' },
    ],
  };

  test('round trips sorted by code unit', () => {
    assert.equal(LOCK_FILE, 'baseline.lock');
    const text = serializeLock(lock);
    assert.ok(text.startsWith('# Generated by baseline. Do not edit.\nversion v0.1.0\n'));
    assert.ok(text.endsWith('\n'));
    const parsed = parseLock(`\n${text.replaceAll('\n', '\r\n')}`);
    assert.deepEqual(parsed.entries.map((entry) => entry.path), ['.a', 'C', 'b with space']);
    assert.equal(parsed.commit, COMMIT);
  });

  test('rejects malformed locks with exit 2', () => {
    const header = `version v0.1.0\ncommit ${COMMIT}\n`;
    const line = `${blobId('a')} verbatim a\n`;
    for (const text of [
      '',
      'version v0.1.0\n',
      `${header}version v0.1.0\n`,
      `${line}${header}`,
      `version v0.1.0-dev.1\ncommit ${COMMIT}\n`,
      'version v0.1.0\ncommit abc\n',
      `${header}${blobId('a')} seed a\n`,
      `${header}${line}${line}`,
      `${header}${blobId('a')} verbatim ../a\n`,
    ]) {
      assert.throws(() => parseLock(text), exits(2), JSON.stringify(text));
    }
  });
});

describe('blocks', () => {
  const markers = markersFor('.gitignore');
  const block = '# >>> baseline\nnew\n# <<< baseline\n';

  test('markers depend on the file name', () => {
    assert.deepEqual(markersFor('docs/X.md'), {
      begin: '<!-- >>> baseline -->',
      end: '<!-- <<< baseline -->',
    });
    assert.deepEqual(markers, { begin: '# >>> baseline', end: '# <<< baseline' });
  });

  test('makeBlock normalizes and rejects marker lines', () => {
    assert.equal(makeBlock('new\r\n', markers), block);
    assert.equal(makeBlock('new', markers), block);
    assert.throws(() => makeBlock('a\n# <<< baseline\n', markers), exits(2));
  });

  test('readBlock', () => {
    assert.equal(readBlock(`x\r\n${block.replaceAll('\n', '\r\n')}y`, markers), block);
    assert.equal(readBlock('x\n # >>> baseline\n', markers), null);
    for (const bad of [
      '# >>> baseline\n',
      '# <<< baseline\n',
      '# <<< baseline\n# >>> baseline\n',
      `${block}${block}`,
    ]) {
      assert.throws(() => readBlock(bad, markers), BaselineError);
    }
  });

  test('writeBlock creates, prepends and replaces in place', () => {
    assert.equal(writeBlock(null, block, markers), block);
    assert.equal(writeBlock('', block, markers), block);
    assert.equal(writeBlock('mine\r\n', block, markers), `${block}\nmine\n`);
    assert.equal(
      writeBlock('a\n# >>> baseline\nold\n# <<< baseline\nb', block, markers),
      `a\n${block}b`,
    );
  });

  test('removeBlock keeps the other lines', () => {
    assert.equal(removeBlock(`a\n${block}b\n`, markers), 'a\nb\n');
    assert.equal(removeBlock(block, markers), '');
    assert.equal(removeBlock('a\r\n', markers), 'a\n');
  });
});

describe('render', () => {
  const values = templateValues(config(), { version: 'v0.1.0', commit: COMMIT, year: 2030 });

  test('replaces placeholders and leaves other syntax', () => {
    assert.equal(
      render('@@repo@@ @@owner@@ @@name@@ @@version@@ @@year@@ ${{ x }} @@@commit@@', values),
      `owner/demo owner demo v0.1.0 2030 \${{ x }} @${COMMIT}`,
    );
  });

  test('unknown or unavailable placeholders exit 2', () => {
    const noYear = templateValues(config(), { version: 'v0.1.0', commit: COMMIT });
    assert.ok(!('year' in noYear));
    assert.throws(() => render('@@year@@', noYear), exits(2));
    assert.throws(() => render('@@nope@@', values), exits(2));
    assert.throws(() => render('@@constructor@@', values), exits(2));
  });
});

describe('git and plan', () => {
  const manifest = {
    schema: 1,
    files: [
      { dest: 'AGENTS.md', category: 'seed', source: 's/agents.seed' },
      { dest: 'AGENTS.md', category: 'block', source: 's/common' },
      { dest: 'AGENTS.md', category: 'block', source: 's/node', type: 'node' },
      { dest: 'GEMINI.md', category: 'block', source: 's/common' },
      { dest: 'tool.sh', category: 'verbatim', source: 's/tool', executable: true },
      { dest: 'SECURITY.md', category: 'template', source: 's/security' },
      { dest: 'LICENSE', category: 'seed', source: 's/license' },
    ],
  };
  const sources = {
    [MANIFEST_FILE]: JSON.stringify(manifest),
    's/agents.seed': '# @@name@@\n<!-- >>> baseline -->\n<!-- <<< baseline -->\n## Project\n',
    's/common': 'common @@repo@@',
    's/node': 'node\r\n',
    's/tool': 'echo @@repo@@\r\n',
    's/security': '@@repo@@ @@version@@\n',
    's/license': '(c) @@year@@\n',
  };
  const begin = '<!-- >>> baseline -->';
  const end = '<!-- <<< baseline -->';
  const agentsBlock = `${begin}\ncommon @@repo@@\nnode\n${end}\n`;

  let source;
  let head;
  let expected;
  before(() => {
    source = createRepo('source', sources);
    head = git(source, ['rev-parse', 'HEAD']).stdout.trim();
    expected = loadExpected({
      source,
      commit: head,
      version: 'v0.1.0',
      config: config({ types: ['node'] }),
      year: 2030,
    });
  });

  const reader = (files) => (path) => files[path] ?? null;
  const contentOf = (path) => expected.files.find((file) => file.path === path).content;
  // A project exactly as `init` leaves it.
  const adopted = () => {
    const actions = planChanges({ expected, lock: null, unmanaged: [], read: () => null });
    return Object.fromEntries(actions.map((action) => [action.path, action.content]));
  };
  const plan = (files, { lock = nextLock(expected), unmanaged = [], release = expected } = {}) =>
    planChanges({ expected: release, lock, unmanaged, read: reader(files) });
  const only = (actions, path) => {
    const found = actions.filter((action) => action.path === path);
    assert.equal(found.length, 1, `one action for ${path}`);
    return found[0];
  };
  const without = (path) => ({
    ...expected,
    files: expected.files.filter((file) => file.path !== path),
  });
  const changed = (path, body) => ({
    ...expected,
    files: expected.files.map((file) => {
      if (file.path !== path) return file;
      const content = file.category === 'block' ? makeBlock(body, markersFor(path)) : body;
      return { ...file, content, hash: blobId(content) };
    }),
  });

  test('findLinks reports managed paths that are or lie below a link', () => {
    const lock = { entries: [{ path: 'old/file' }, { path: 'gone' }] };
    const links = new Set(['tool.sh', 'old', 'gone', 'LICENSE', LOCK_FILE]);
    const found = findLinks({
      expected,
      lock,
      unmanaged: ['gone'],
      isLink: (path) => links.has(path),
    });
    assert.deepEqual(found, ['LICENSE', LOCK_FILE, 'old/file', 'tool.sh']);
    assert.deepEqual(findLinks({ expected, lock: null, unmanaged: [], isLink: () => false }), []);
  });

  test('git returns status and throws unless allowed', () => {
    assert.throws(() => git(source, ['rev-parse', '--verify', 'nope']), exits(1));
    const result = git(source, ['rev-parse', '--verify', 'nope'], { allowFailure: true });
    assert.notEqual(result.status, 0);
    assert.equal(typeof result.stderr, 'string');
  });

  test('tags, versions and file reading', () => {
    const repo = createRepo('tags', { a: 'one\n' });
    assert.equal(latestTag(repo), null);
    const first = git(repo, ['rev-parse', 'HEAD']).stdout.trim();
    for (const tag of ['v0.2.0', 'v0.10.0', 'v1.0.0-dev.1', 'vnext']) git(repo, ['tag', tag]);
    git(repo, ['tag', '-a', 'v0.9.0', '-m', 'annotated']);
    commit(repo, { a: 'two\n' });
    assert.equal(latestTag(repo), 'v0.10.0');
    assert.equal(tagCommit(repo, 'v0.9.0'), first);
    assert.equal(tagCommit(repo, 'v9.9.9'), null);
    assert.equal(showFile(repo, first, 'a'), 'one\n');
    assert.throws(() => showFile(repo, first, 'missing'), exits(2));
    assert.equal(compareVersions('v0.10.0', 'v0.9.9'), 1);
    assert.equal(compareVersions('v1.0.0', 'v1.0.1'), -1);
    assert.equal(compareVersions('v1.0.0', 'v1.0.0'), 0);
  });

  test('fetchTags is false only when a fetch fails', () => {
    const upstream = createRepo('upstream', { a: 'a\n' });
    const clone = join(root, 'clone');
    git(root, ['clone', '--quiet', upstream, clone]);
    git(upstream, ['tag', 'v0.1.0']);
    assert.equal(fetchTags(clone), true);
    assert.equal(latestTag(clone), 'v0.1.0');
    assert.equal(fetchTags(upstream), true);
    git(clone, ['remote', 'set-url', 'origin', join(root, 'nowhere')]);
    assert.equal(fetchTags(clone), false);
  });

  test('findShell returns a working sh', () => {
    assert.equal(spawnSync(findShell(), ['-c', 'exit 3']).status, 3);
  });

  test('findShell falls back to the shell of Git on Windows', {
    skip: process.platform !== 'win32',
  }, () => {
    const path = process.env.PATH;
    const gitOnly = path
      .split(delimiter)
      .filter(Boolean)
      .filter((directory) => !statSync(join(directory, 'sh.exe'), { throwIfNoEntry: false }));
    process.env.PATH = gitOnly.join(delimiter);
    try {
      assert.equal(spawnSync(findShell(), ['-c', 'exit 3']).status, 3);
    } finally {
      process.env.PATH = path;
    }
  });

  test('loadExpected renders templates and seeds only', () => {
    assert.equal(expected.version, 'v0.1.0');
    assert.equal(expected.commit, head);
    const byPath = new Map(expected.files.map((file) => [file.path, file]));
    assert.equal(byPath.get('AGENTS.md').content, agentsBlock);
    assert.equal(byPath.get('AGENTS.md').hash, blobId(agentsBlock));
    assert.equal(byPath.get('AGENTS.md').initial, `# demo\n${begin}\n${end}\n## Project\n`);
    assert.equal(byPath.get('tool.sh').content, 'echo @@repo@@\n');
    assert.equal(byPath.get('tool.sh').executable, true);
    assert.equal(byPath.get('tool.sh').initial, null);
    assert.equal(byPath.get('SECURITY.md').content, 'owner/demo v0.1.0\n');
    assert.equal(byPath.get('LICENSE').content, '(c) 2030\n');
    assert.equal(byPath.get('LICENSE').hash, null);
  });

  test('loadExpected reads the commit, not the working tree, and rejects year in templates', () => {
    const repo = createRepo('year', sources);
    const good = git(repo, ['rev-parse', 'HEAD']).stdout.trim();
    const bad = commit(repo, { 's/security': '@@year@@\n' });
    writeFileSync(join(repo, 's/tool'), 'dirty\n');
    const load = (at) =>
      loadExpected({ source: repo, commit: at, version: 'v0.1.0', config: config(), year: 2030 });
    assert.equal(
      load(good).files.find((file) => file.path === 'tool.sh').content,
      'echo @@repo@@\n',
    );
    assert.throws(() => load(bad), exits(2));
  });

  test('nextLock omits seed files', () => {
    const lock = nextLock(expected);
    assert.deepEqual(
      lock.entries.map((entry) => entry.path),
      ['AGENTS.md', 'GEMINI.md', 'SECURITY.md', 'tool.sh'],
    );
    assert.deepEqual(parseLock(serializeLock(lock)), lock);
  });

  describe('change rules (10.1)', () => {
    test('unmanaged: left alone and not locked', () => {
      const actions = plan({ 'tool.sh': 'mine\n' }, { unmanaged: ['tool.sh'] });
      assert.ok(!actions.some((action) => action.path === 'tool.sh'));
    });

    test('current equals new: nothing to write, also with CRLF', () => {
      const files = adopted();
      assert.deepEqual(plan(files), []);
      assert.deepEqual(plan(files, { lock: null }), []);
      const crlf = Object.fromEntries(
        Object.entries(files).map(([path, text]) => [path, text.replaceAll('\n', '\r\n')]),
      );
      assert.deepEqual(plan(crlf), []);
    });

    test('current absent, new present: create', () => {
      const actions = plan({}, { lock: null });
      assert.deepEqual(
        actions.map(({ path, op, conflict }) => [path, op, conflict]),
        ['AGENTS.md', 'GEMINI.md', 'LICENSE', 'SECURITY.md', 'tool.sh'].map((path) => [
          path,
          'create',
          false,
        ]),
      );
      assert.equal(only(actions, 'tool.sh').executable, true);
      assert.equal(only(actions, 'GEMINI.md').content, contentOf('GEMINI.md'));
      // A locked file that was deleted is restored.
      assert.equal(only(plan({}), 'tool.sh').op, 'create');
    });

    test('current absent, new present: prepend the block', () => {
      const action = only(plan({ 'GEMINI.md': 'mine\n' }, { lock: null }), 'GEMINI.md');
      assert.equal(action.op, 'update');
      assert.equal(action.conflict, false);
      assert.equal(action.content, `${contentOf('GEMINI.md')}\nmine\n`);
    });

    test('current absent, new absent: nothing', () => {
      const files = adopted();
      delete files['tool.sh'];
      files['GEMINI.md'] = 'mine\n';
      for (const path of ['tool.sh', 'GEMINI.md']) {
        const actions = plan(files, { release: without(path) });
        assert.ok(!actions.some((action) => action.path === path));
      }
    });

    test('current equals old: update', () => {
      const release = changed('tool.sh', 'echo new\n');
      const action = only(plan(adopted(), { release }), 'tool.sh');
      assert.deepEqual(
        [action.op, action.content, action.conflict],
        ['update', 'echo new\n', false],
      );
    });

    test('current equals old: update a block in place', () => {
      const files = adopted();
      files['GEMINI.md'] = `top\n${files['GEMINI.md']}bottom\n`;
      const action = only(plan(files, { release: changed('GEMINI.md', 'new') }), 'GEMINI.md');
      assert.equal(action.conflict, false);
      assert.equal(action.content, `top\n${begin}\nnew\n${end}\nbottom\n`);
    });

    test('current equals old, new absent: delete the file or block', () => {
      const files = adopted();
      for (const path of ['tool.sh', 'GEMINI.md']) {
        const action = only(plan(files, { release: without(path) }), path);
        assert.deepEqual([action.op, action.content, action.conflict], ['delete', null, false]);
      }
      files['GEMINI.md'] += 'mine\n';
      const action = only(plan(files, { release: without('GEMINI.md') }), 'GEMINI.md');
      assert.deepEqual([action.op, action.content, action.conflict], ['update', 'mine\n', false]);
    });

    test('otherwise: conflict for hand-edited or pre-existing files', () => {
      const files = { ...adopted(), 'tool.sh': 'mine\n' };
      files['GEMINI.md'] = files['GEMINI.md'].replace('common', 'edited');
      const actions = plan(files);
      assert.equal(only(actions, 'tool.sh').conflict, true);
      assert.equal(only(actions, 'tool.sh').content, contentOf('tool.sh'));
      assert.equal(only(actions, 'GEMINI.md').conflict, true);
      assert.equal(only(actions, 'GEMINI.md').content, contentOf('GEMINI.md'));
      assert.equal(only(plan(files, { lock: null }), 'tool.sh').conflict, true);

      const removal = only(plan(files, { release: without('tool.sh') }), 'tool.sh');
      assert.deepEqual([removal.op, removal.conflict], ['delete', true]);
      const blockRemoval = only(plan(files, { release: without('GEMINI.md') }), 'GEMINI.md');
      assert.deepEqual([blockRemoval.op, blockRemoval.conflict], ['delete', true]);
    });

    test('malformed block: conflict that replaces the whole file', () => {
      const files = { ...adopted(), 'GEMINI.md': `${begin}\nmine\n`, 'AGENTS.md': `${end}\n` };
      const actions = plan(files);
      assert.equal(only(actions, 'GEMINI.md').conflict, true);
      assert.equal(only(actions, 'GEMINI.md').content, contentOf('GEMINI.md'));
      assert.equal(only(actions, 'AGENTS.md').conflict, true);
      assert.equal(only(actions, 'AGENTS.md').content, `# demo\n${agentsBlock}## Project\n`);
    });

    test('malformed block that the release removes: refused, never deleted', () => {
      const files = { ...adopted(), 'GEMINI.md': `${begin}\nmine\n` };
      const action = only(plan(files, { release: without('GEMINI.md') }), 'GEMINI.md');
      assert.deepEqual([action.op, action.content, action.conflict], ['refuse', null, true]);
    });

    test('seed and block: missing file starts from the seed', () => {
      const action = only(plan({}, { lock: null }), 'AGENTS.md');
      assert.deepEqual([action.category, action.op, action.conflict], ['block', 'create', false]);
      assert.equal(action.content, `# demo\n${agentsBlock}## Project\n`);
    });

    test('seed and block: existing file without markers gets the block, not the seed', () => {
      const action = only(plan({ 'AGENTS.md': '# Mine\r\n' }, { lock: null }), 'AGENTS.md');
      assert.deepEqual([action.op, action.conflict], ['update', false]);
      assert.equal(action.content, `${agentsBlock}\n# Mine\n`);
    });

    test('seed and block: existing markers are filled or conflict', () => {
      const empty = `a\n${begin}\n${end}\nb\n`;
      // An empty pair that was never locked differs from the release: it existed before adoption.
      const before = only(plan({ 'AGENTS.md': empty }, { lock: null }), 'AGENTS.md');
      assert.equal(before.conflict, true);
      assert.equal(before.content, `a\n${agentsBlock}b\n`);

      const files = { 'AGENTS.md': `a\n${agentsBlock}b\n` };
      assert.ok(!plan(files, { lock: null }).some((action) => action.path === 'AGENTS.md'));
      const update = only(plan(files, { release: changed('AGENTS.md', 'new') }), 'AGENTS.md');
      assert.deepEqual([update.op, update.conflict], ['update', false]);
      assert.equal(update.content, `a\n${begin}\nnew\n${end}\nb\n`);
    });

    test('seed only: created when missing, never a conflict', () => {
      assert.equal(only(plan({}), 'LICENSE').op, 'create');
      assert.ok(!plan({ LICENSE: 'anything\n' }).some((action) => action.path === 'LICENSE'));
    });

    test('a category change from whole file to block', () => {
      const old = 'old whole file\n';
      const lock = {
        ...nextLock(expected),
        entries: [{ hash: blobId(old), category: 'verbatim', path: 'GEMINI.md' }],
      };
      const action = only(plan({ 'GEMINI.md': old }, { lock }), 'GEMINI.md');
      assert.deepEqual([action.content, action.conflict], [contentOf('GEMINI.md'), false]);
    });
  });

  test('findModified reports missing, malformed and differing entries', () => {
    const lock = nextLock(expected);
    const files = adopted();
    files['AGENTS.md'] += 'project line\n';
    assert.deepEqual(findModified(lock, reader(files)), []);
    files['AGENTS.md'] = `${begin}\n`;
    files['GEMINI.md'] = 'no markers\n';
    files['tool.sh'] += 'edit\n';
    delete files['SECURITY.md'];
    assert.deepEqual(findModified(lock, reader(files)), [
      'AGENTS.md',
      'GEMINI.md',
      'SECURITY.md',
      'tool.sh',
    ]);
  });

  test('findStale compares hash, category and path', () => {
    const lock = nextLock(expected);
    assert.deepEqual(findStale(lock, expected), []);
    assert.deepEqual(findStale(lock, changed('tool.sh', 'new\n')), ['tool.sh']);
    assert.deepEqual(findStale(lock, without('tool.sh')), ['tool.sh']);
    assert.deepEqual(findStale({ ...lock, entries: lock.entries.slice(1) }, expected), [
      'AGENTS.md',
    ]);
    const entries = lock.entries.map((entry) =>
      entry.path === 'tool.sh' ? { ...entry, category: 'template' } : entry,
    );
    assert.deepEqual(findStale({ ...lock, entries }, expected), ['tool.sh']);
  });
});
