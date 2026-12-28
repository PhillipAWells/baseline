import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

import { cleanup, githubRelease, npmHome, publish, readAsNpm, tarballManifest } from '../scripts/lib/release-publish.mjs';

const CLI = fileURLToPath(new URL('../scripts/release.mjs', import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'baseline-publish-'));
after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }));

// Git must not read the user's or the machine's configuration.
const gitConfig = join(scratch, 'gitconfig');
writeFileSync(gitConfig, '');
for (const key of Object.keys(process.env)) {
  if (/^GIT_/i.test(key)) delete process.env[key];
}
delete process.env.GITHUB_STEP_SUMMARY;
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: gitConfig,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
});

const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' });
const fail = (stderr) => ({ status: 1, stdout: '', stderr });
const temporary = () => mkdtempSync(join(scratch, 'd-'));

function write(root, files) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), typeof content === 'string' ? content : JSON.stringify(content));
  }
  return root;
}

// One ustar entry: a header with its checksum, then the data.
function entry(name, content = '', { type = '0', checksum, magic = 'ustar\u000000' } = {}) {
  const data = Buffer.from(content);
  const header = Buffer.alloc(512);
  header.write(name, 0);
  header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124);
  header.write(type, 156);
  header.write(magic, 257);
  header.fill(' ', 148, 156);
  const sum = header.reduce((total, byte) => total + byte, 0);
  header.write(`${(checksum ?? sum).toString(8).padStart(6, '0')}\0 `, 148);
  return Buffer.concat([header, data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
}
const archive = (...blocks) => gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));

// A pax record counts its own length.
function pax(key, value) {
  const rest = ` ${key}=${value}\n`;
  let length = Buffer.byteLength(rest) + 1;
  while (String(length).length + Buffer.byteLength(rest) !== length) length += 1;
  return entry('PaxHeader', `${length}${rest}`, { type: 'x' });
}

// A gzipped tar holding the given files.
const tarball = (files) => archive(...Object.entries(files).map(([name, content]) => entry(name, content)));

/** A folder as `pack` writes it, one tarball per manifest. */
function packed(manifests, list) {
  const directory = temporary();
  const entries = manifests.map((manifest, index) => {
    const file = `p${index}.tgz`;
    writeFileSync(
      join(directory, file),
      tarball({ 'package/README.md': 'x'.repeat(700), 'package/package.json': JSON.stringify(manifest) }),
    );
    return { file, name: manifest.name, version: manifest.version };
  });
  writeFileSync(join(directory, 'packages.json'), JSON.stringify(list ?? entries));
  return directory;
}

const pkg = (name, extra = {}) => ({ name: `@pawells/${name}`, version: '1.2.0', ...extra });

const FLAGS = ['--registry=https://registry.npmjs.org/', '--@pawells:registry=https://registry.npmjs.org/'];

function fakeNpm({ version = '11.6.0', view = () => fail('npm error code E404'), publishing = () => ok() } = {}) {
  const calls = [];
  const directories = [];
  const npm = (args, { cwd }) => {
    // Every run is isolated and names the registry itself.
    assert.deepEqual(args.slice(-2), FLAGS);
    assert.deepEqual(readdirSync(cwd), ['package.json']);
    directories.push(cwd);
    const own = args.slice(0, -2);
    if (own[0] === '--version') return ok(`${version}\n`);
    calls.push(own);
    return own[0] === 'view' ? view(own[1], own) : publishing(own);
  };
  const publishes = () => calls.filter(([command]) => command === 'publish');
  return { npm, calls, publishes, directories };
}

// What npm shows of a version that a workflow published, or one published by hand.
const shown = (version, extra = { _npmUser: 'GitHub Actions <npm-oidc-no-reply@github.com>' }) =>
  ok(JSON.stringify({ version, ...extra }));

// GitHub's tags and, for each, how main compares with it.
function fakeTags(tags = {}) {
  const calls = [];
  const gh = (args) => {
    calls.push(args);
    const path = args.at(-1);
    if (path.endsWith('/git/matching-refs/tags/v')) {
      return ok(JSON.stringify([Object.keys(tags).map((tag) => ({ ref: `refs/tags/${tag}` }))]));
    }
    const tag = /\/compare\/(.+)\.\.\.(?:main|dev)\?per_page=1$/.exec(path)[1];
    return ok(JSON.stringify({ status: tags[tag] }));
  };
  return { gh, calls };
}

// The npm that ships with this Node, whose own pacote reads the tarballs. Without
// it the publish tests fail: they are not skipped, as CI always has it.
const NPM_HOME = ['node_modules', '../lib/node_modules']
  .map((path) => join(dirname(process.execPath), path, 'npm'))
  .find((path) => existsSync(join(path, 'package.json')));

function run(packages, npm, { tags, gh, findNpm = () => NPM_HOME, ...options } = {}) {
  const lines = [];
  const result = publish(
    { packages, version: '1.2.0', repo: 'o/r', access: 'public', ...options },
    { npm: npm.npm, gh: gh ?? fakeTags(tags).gh, findNpm, log: (line) => lines.push(line) },
  );
  return { ...result, output: lines.join('\n') };
}

describe('tarballManifest', () => {
  const good = '{"name":"@pawells/a"}';
  const evil = '{"name":"@pawells/other"}';
  const main = entry('package/package.json', good);

  it('reads package/package.json among plain files, directories and pax paths', () => {
    const long = `package/${'d/'.repeat(60)}é.js`;
    const data = archive(entry('package/', '', { type: '5' }), main, pax('path', long), entry('package/short', 'x'));
    assert.deepEqual(tarballManifest(data), JSON.parse(good));
    assert.equal(tarballManifest(tarball({ 'package/sub/package.json': '{}' })), null);
  });

  // Each of these could make npm read another file, or other entries, than a
  // reader of the literal name would.
  const hostile = {
    'another top directory': [main, entry('x/package.json', evil)],
    'a dot segment': [main, entry('package/./package.json', evil)],
    'a parent segment': [main, entry('package/x/../package.json', evil)],
    'an empty segment': [main, entry('package//package.json', evil)],
    'an absolute name': [main, entry('/package/package.json', evil)],
    'a backslash': [main, entry('package\\package.json', evil)],
    'no directory': [main, entry('package.json', evil)],
    'a second manifest': [main, entry('package/package.json', evil)],
    'another case': [main, entry('package/Package.json', evil)],
    'another case of the top': [main, entry('Package/package.json', evil)],
    'a file used as a directory': [main, entry('package/package.json/x', evil)],
    'a link': [main, entry('package/link', '', { type: '2' })],
    'a hard link': [main, entry('package/link', '', { type: '1' })],
    'a GNU long name': [main, entry('././@LongLink', 'x/package.json', { type: 'L' })],
    'a global pax header': [main, entry('g', '', { type: 'g' })],
    'a pax path outside package': [main, pax('path', 'x/package.json'), entry('package/y', evil)],
    'a pax size': [main, pax('size', '0'), entry('package/y', evil)],
    'a pax header that ends the archive': [main, pax('path', 'package/y')],
    'a broken pax record': [main, entry('PaxHeader', '99 path=package/y\n', { type: 'x' }), entry('package/y', 'x')],
    'a wrong checksum': [main, entry('package/y', 'x', { checksum: 1 })],
    'a GNU header': [main, entry('package/y', 'x', { magic: 'ustar  \u0000' })],
    'a directory with content': [main, entry('package/d', 'x', { type: '5' })],
    'data after an empty block': [main, Buffer.alloc(512), entry('x/package.json', evil)],
  };
  for (const [name, blocks] of Object.entries(hostile)) {
    it(`refuses ${name}`, () => {
      assert.throws(() => tarballManifest(archive(...blocks)), /bad tarball/);
    });
  }

});

// What `yarn pack` (4.19.0) wrote for a package with a long and a non-ASCII path.
const YARN_TARBALL = Buffer.from(
  'H4sIAAAAAAAACu2WwU7DMAyGe+5TWDmj1l7TVpqEhMSFI3fEIaTp1lHaqtmgEtoz8QLc9mIoLUJQgQZaCxvLd7EUO7F9+O1UQt6K' +
  'mfKrznoLXRbOwCBixDkYi4h9i0hxCBgEFHGMkBCQAkICB4cu5DNWeilqB3fO1W/uQHh0AVgh7hSbAjurxIPKc+0LdmLO71Wts7Iw' +
  'LvImHnan1eomz/T8vCzSbMamYJ4AYEJKpbWJbQMkcwHW7YU0y5VxXHWBum591+76r5u3OOrH+Ok38Ra6y7FN/4iTj/rncUjhgev/' +
  'daD6upZ+sgPDdPkljTtyAstecymaCyUSVY+YY6v+OfX2PxFycJoRa3rjyPd/EEAllvPT9+Nq81xsnmSZmN+gHQ//m73Qf3//E8ax' +
  '/f//Cnb/WywWy3HyAlUVLlIAFAAA',
  'base64',
);

// Archives that the reader npm uses has read another manifest from than a reader
// of the literal names, so both have to be kept in step.
const OTHER = JSON.stringify({ name: '@pawells/other', version: '9.9.9', publishConfig: { 'strict-ssl': false } });

// An entry with header bytes replaced, its checksum computed again.
function patched(name, content, patches, { terminator = true } = {}) {
  const block = entry(name, content);
  for (const [at, bytes] of patches) Buffer.from(bytes).copy(block, at);
  block.fill(' ', 148, 156);
  const sum = block.subarray(0, 512).reduce((total, byte) => total + byte, 0);
  block.write(terminator ? `${sum.toString(8).padStart(6, '0')}\0 ` : sum.toString(8).padStart(8, '0'), 148);
  return block;
}

// An entry that only counts when the reader drops the entry around it.
const nested = entry('x/package.json', OTHER);
const around = (patches, options) => patched('package/blob', nested, patches, options);
const emptyName = (() => {
  const block = pax('path', 'package/ok');
  return patched('', block.subarray(512, 512 + Number.parseInt(block.toString('latin1', 124, 135), 8)), [[156, 'x']]);
})();

const DIFFERENTIAL = {
  'another top directory': [entry('x/package.json', OTHER)],
  'a dot segment': [entry('package/./package.json', OTHER)],
  'a drive letter': [entry('package/c:package.json', OTHER)],
  'a link name on a file': [around([[157, 'z']])],
  'a checksum without an end': [around([], { terminator: false })],
  'an invalid base-256 mtime': [around([[136, [0x81, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]]])],
  'a pax header without a name': [emptyName, nested],
  'a pax header over 1 MiB': [pax('uname', 'q'.repeat(1100 * 1024)), nested],
};

describe('the two tarball readers', () => {
  const manifest = JSON.stringify(pkg('a'));
  const main = entry('package/package.json', manifest);

  /** A packed folder whose tarball is `data`. */
  function holding(data) {
    const directory = packed([pkg('a')]);
    writeFileSync(join(directory, 'p0.tgz'), data);
    return directory;
  }

  const listed = (directory, ours) => [{ file: 'p0.tgz', path: join(directory, 'p0.tgz'), manifest: ours }];

  it('finds the npm of this Node', () => {
    assert.ok(NPM_HOME, 'npm is not beside Node');
  });

  for (const [name, blocks] of Object.entries(DIFFERENTIAL)) {
    it(`refuses ${name}`, () => {
      const directory = holding(archive(main, ...blocks));
      const npm = fakeNpm();
      assert.throws(() => run(directory, npm), /bad tarball/);
      assert.deepEqual(npm.calls, []);
      // npm itself reads the other manifest: the case is a real one.
      assert.throws(() => readAsNpm(NPM_HOME, listed(directory, JSON.parse(manifest))), /npm reads another name/);
    });
  }

  it('fails on any disagreement about name, version or publishConfig', () => {
    const directory = holding(archive(main));
    for (const [key, value] of [['name', '@pawells/b'], ['version', '1.2.1'], ['publishConfig', { access: 'public' }]]) {
      const ours = { ...JSON.parse(manifest), [key]: value };
      assert.throws(() => readAsNpm(NPM_HOME, listed(directory, ours)), new RegExp(`npm reads another ${key}`));
    }
  });

  it('accepts an ordinary Yarn tarball and says that npm confirmed it', () => {
    const directory = holding(YARN_TARBALL);
    const { published, output } = run(directory, fakeNpm({ version: '11.7.0' }));
    assert.deepEqual(published, ['@pawells/a@1.2.0']);
    assert.match(output, /^npm 11\.7\.0 read @pawells\/a@1\.2\.0 with its own reader and confirms/m);
  });
});

describe('npmHome', () => {
  const root = write(temporary(), { 'npm/package.json': { name: 'npm', version: '99.0.0' } });
  const answering = (stdout) => (args) => {
    assert.deepEqual(args, ['root', '-g']);
    return ok(`${stdout}\n`);
  };

  it('takes the folder whose npm has the version that runs', () => {
    assert.equal(npmHome(answering(root), '99.0.0'), join(root, 'npm'));
  });

  it('fails for another version, or without an absolute folder', () => {
    assert.throws(() => npmHome(answering(root), '99.0.1'), /cannot find the files of npm 99\.0\.1/);
    assert.throws(() => npmHome(answering(''), '99.0.0'), /cannot find the files/);
    assert.throws(() => npmHome(() => fail('broken'), '99.0.0'), /cannot find the folder of npm/);
  });
});

describe('publish', () => {
  it('publishes dependencies first, with access and dist-tag', () => {
    const directory = packed([
      pkg('app', { dependencies: { '@pawells/lib': '^1.2.0' }, devDependencies: { '@pawells/tool': '1.2.0' } }),
      pkg('lib', { peerDependencies: { '@pawells/core': '^1.2.0' } }),
      pkg('tool', { optionalDependencies: { alias: 'npm:@pawells/app@^1.2.0' } }),
      pkg('core', { publishConfig: { access: 'public' } }),
    ]);
    const npm = fakeNpm();
    const { published } = run(directory, npm);
    assert.deepEqual(published, ['core', 'lib', 'app', 'tool'].map((name) => `@pawells/${name}@1.2.0`));
    assert.deepEqual(npm.publishes()[0], [
      'publish', join(directory, 'p3.tgz'), '--access', 'public', '--tag', 'latest', '--ignore-scripts',
      '--strict-ssl=true', '--proxy=false', '--https-proxy=null', '--noproxy=registry.npmjs.org',
    ]);
    assert.deepEqual(npm.calls[0], ['view', '@pawells/core@1.2.0', '--json']);
    // The empty project npm ran in is gone.
    assert.ok(npm.directories.every((path) => !existsSync(path)));
  });

  it('refuses any publishConfig that could steer npm', () => {
    for (const publishConfig of [
      { registry: 'https://registry.example.invalid/' },
      { '@pawells:registry': 'https://registry.example.invalid/' },
      { access: 'public', 'https-proxy': 'http://proxy.example.invalid' },
      { 'strict-ssl': false },
      { tag: 'latest' },
      { access: 'restricted' },
      'public',
    ]) {
      const npm = fakeNpm();
      assert.throws(() => run(packed([pkg('a', { publishConfig })]), npm, { dryRun: true }), /publishConfig may only/);
      assert.deepEqual(npm.calls, []);
    }
  });

  it('publishes only the verified version', () => {
    for (const [manifests, list] of [
      [[pkg('a', { version: '9.9.9' })]],
      [[pkg('a'), pkg('b', { version: '1.2.1' })]],
      [[pkg('a', { version: '9.9.9' })], [{ file: 'p0.tgz', name: '@pawells/a', version: '1.2.0' }]],
    ]) {
      const npm = fakeNpm();
      assert.throws(() => run(packed(manifests, list), npm), /verified version|does not contain/);
      assert.deepEqual(npm.calls, []);
    }
  });

  it('takes the dist-tag from the release tags that are on main now', () => {
    const directory = packed([pkg('a')]);
    const tagOf = (tags) => {
      const npm = fakeNpm();
      run(directory, npm, { tags });
      return npm.publishes()[0][5];
    };
    assert.equal(tagOf({ 'v1.2.0': 'identical', 'v1.1.0': 'ahead', 'v2.0.0-dev.1': 'ahead' }), 'latest');
    assert.equal(tagOf({ 'v1.10.0': 'ahead' }), 'previous');
    // A tag that main does not contain decides nothing.
    assert.equal(tagOf({ 'v9.0.0': 'diverged', 'v8.0.0': 'behind' }), 'latest');
    assert.equal(tagOf({ 'v9.0.0': 'diverged', 'v1.3.0': 'ahead' }), 'previous');
  });

  it('refuses a dev release at or below a release that is on main', () => {
    const directory = packed([pkg('a', { version: '1.3.0-dev.1' })]);
    for (const release of ['v1.3.0', 'v2.0.0']) {
      const npm = fakeNpm();
      assert.throws(() => run(directory, npm, { version: '1.3.0-dev.1', tags: { [release]: 'ahead' } }), /exists/);
      assert.deepEqual(npm.calls, []);
    }
    const npm = fakeNpm();
    const tags = { 'v1.2.0': 'ahead', 'v9.0.0': 'diverged' };
    run(directory, npm, { version: '1.3.0-dev.1', tags });
    assert.equal(npm.publishes()[0][5], 'dev');
  });

  it('does not move dev back to an older dev release', () => {
    const version = '1.3.0-dev.2';
    const directory = packed([pkg('a', { version })]);
    const tagOf = (tags) => {
      const npm = fakeNpm();
      const { gh, calls } = fakeTags(tags);
      run(directory, npm, { version, gh });
      // Dev tags are looked for on dev, not on main.
      for (const args of calls.slice(1)) assert.match(args.at(-1), /-dev\.\d+\.\.\.dev\?/);
      return npm.publishes()[0][5];
    };
    assert.equal(tagOf({ 'v1.3.0-dev.10': 'ahead' }), 'previous-dev');
    assert.equal(tagOf({ 'v1.4.0-dev.1': 'identical' }), 'previous-dev');
    assert.equal(tagOf({ 'v1.3.0-dev.1': 'ahead', 'v1.2.0-dev.9': 'ahead', 'v1.3.0-dev.2': 'identical' }), 'dev');
    assert.equal(tagOf({ 'v1.3.0-dev.3': 'diverged' }), 'dev');
  });

  it('counts a tag without common history as not on the branch', () => {
    const unrelated = (status) => (args) => {
      if (args.at(-1).endsWith('/git/ref/heads/main')) return ok('{}');
      return args.at(-1).endsWith('tags/v')
        ? ok(JSON.stringify([[{ ref: 'refs/tags/v9.0.0' }]]))
        : fail(`gh: No common ancestor between v9.0.0 and main. (HTTP ${status})`);
    };
    const npm = fakeNpm();
    run(packed([pkg('a')]), npm, { gh: unrelated(404) });
    assert.equal(npm.publishes()[0][5], 'latest');
    assert.throws(() => run(packed([pkg('a')]), fakeNpm(), { gh: unrelated(500) }), /cannot compare v9\.0\.0 with main/);
  });

  it('fails on a 404 when the branch does not exist', () => {
    const calls = [];
    const gh = (args) => {
      calls.push(args.at(-1));
      return args.at(-1).endsWith('tags/v')
        ? ok(JSON.stringify([[{ ref: 'refs/tags/v9.0.0' }]]))
        : fail('gh: whatever GitHub says (HTTP 404)');
    };
    const npm = fakeNpm();
    assert.throws(() => run(packed([pkg('a')]), npm, { gh }), /cannot confirm that the branch main exists/);
    assert.equal(calls.at(-1), 'repos/o/r/git/ref/heads/main');
    assert.deepEqual(npm.calls, []);
  });

  it('fails when npm cannot read the tarballs, without another reader', () => {
    for (const folder of [temporary(), write(temporary(), { 'package.json': { name: 'npm' } })]) {
      const npm = fakeNpm();
      assert.throws(() => run(packed([pkg('a')]), npm, { findNpm: () => folder }), /npm cannot read the tarballs/);
      assert.deepEqual(npm.publishes(), []);
    }
  });

  it('does not publish a file that changed after it was checked', () => {
    const directory = packed([pkg('a')]);
    const view = () => {
      writeFileSync(join(directory, 'p0.tgz'), tarball({ 'package/package.json': JSON.stringify(pkg('other')) }));
      return fail('E404');
    };
    const npm = fakeNpm({ view });
    assert.throws(() => run(directory, npm), /p0\.tgz changed after it was checked/);
    assert.deepEqual(npm.publishes(), []);
  });

  it('fails when the tags cannot be read', () => {
    const gh = () => fail('HTTP 500');
    const npm = fakeNpm();
    assert.throws(() => run(packed([pkg('a')]), npm, { gh }), /cannot list the tags/);
    assert.deepEqual(npm.calls, []);
  });

  it('publishes every member of a dependency cycle once and says so', () => {
    const directory = packed([
      pkg('a', { dependencies: { '@pawells/b': '1.2.0' } }),
      pkg('b', { peerDependencies: { '@pawells/a': '1.2.0' } }),
    ]);
    const { published, output } = run(directory, fakeNpm());
    assert.deepEqual(published, ['@pawells/b@1.2.0', '@pawells/a@1.2.0']);
    assert.match(output, /dependency cycle/);
  });

  it('finishes a partial publish by skipping what is on npm', () => {
    const view = (spec) => (spec.startsWith('@pawells/a@') ? shown('1.2.0') : ok(''));
    const npm = fakeNpm({ view });
    const { published, skipped, output } = run(packed([pkg('a'), pkg('b')]), npm);
    assert.deepEqual(skipped, ['@pawells/a@1.2.0']);
    assert.deepEqual(published, ['@pawells/b@1.2.0']);
    assert.equal(npm.publishes().length, 1);
    assert.doesNotMatch(output, /WARN/);
  });

  it('warns about a skipped version that no workflow published', () => {
    const view = () => shown('1.2.0', { _npmUser: 'someone <someone@example.invalid>', dist: {} });
    assert.match(run(packed([pkg('a')]), fakeNpm({ view })).output, /WARN: .*no workflow published it/);
    const attested = () => shown('1.2.0', { dist: { attestations: {} } });
    assert.doesNotMatch(run(packed([pkg('a')]), fakeNpm({ view: attested })).output, /WARN/);
  });

  const refusal = (version) => fail(`npm error 403 You cannot publish over the previously published versions: ${version}.`);

  it('does not look up private packages and takes the refusal of npm as done', () => {
    const npm = fakeNpm({ publishing: (args) => (args[1].endsWith('p0.tgz') ? refusal('1.2.0') : ok()) });
    const { published, skipped } = run(packed([pkg('a'), pkg('b')]), npm, { access: 'restricted' });
    assert.deepEqual(skipped, ['@pawells/a@1.2.0']);
    assert.deepEqual(published, ['@pawells/b@1.2.0']);
    assert.ok(npm.calls.every(([command]) => command === 'publish'));
  });

  it('takes a refusal as done only for the same version', () => {
    for (const other of ['1.2.00', '1.2.0-dev.1', '11.2.0', '1.2.0.1']) {
      const npm = fakeNpm({ publishing: () => refusal(other) });
      assert.throws(() => run(packed([pkg('a')]), npm, { access: 'restricted' }), /npm publish failed/);
    }
  });

  it('fails on a version that npm refuses but no longer shows', () => {
    const npm = fakeNpm({ publishing: () => refusal('1.2.0') });
    assert.throws(() => run(packed([pkg('a')]), npm), /may not have caught up.*run the job again.*unpublished/);
    // Published between the lookup and the publish.
    let lookups = 0;
    const view = () => (lookups++ === 0 ? fail('E404') : shown('1.2.0'));
    const late = fakeNpm({ view, publishing: () => refusal('1.2.0') });
    assert.deepEqual(run(packed([pkg('a')]), late).skipped, ['@pawells/a@1.2.0']);
  });

  it('stops at another failure with the gate reminder and without tokens', () => {
    const token = `npm_${'a1B2'.repeat(9)}`;
    const npm = fakeNpm({
      publishing: () => fail(`npm error E404 ${token} Bearer abc.def\n::set-output name=x::y\n_authToken=hidden`),
    });
    assert.throws(
      () => run(packed([pkg('a'), pkg('b')]), npm),
      (error) => {
        assert.match(error.message, /npm publish failed for @pawells\/a@1\.2\.0/);
        assert.match(error.message, /Publish gate:/);
        assert.doesNotMatch(error.message, /npm_a1B2|abc\.def|hidden|^::/m);
        return true;
      },
    );
    assert.equal(npm.publishes().length, 1);
  });

  it('fails when npm cannot be asked about a version', () => {
    const npm = fakeNpm({ view: () => fail('npm error code ECONNRESET') });
    assert.throws(() => run(packed([pkg('a')]), npm), /cannot look up @pawells\/a@1\.2\.0/);
    assert.deepEqual(npm.publishes(), []);
  });

  it('requires npm 11.5.1, comparing numerically', () => {
    const directory = packed([pkg('a')]);
    for (const version of ['10.9.0', '11.5.0', 'junk']) {
      const npm = fakeNpm({ version });
      assert.throws(() => run(directory, npm), /too old|cannot read the npm version/);
      assert.deepEqual(npm.calls, []);
    }
    for (const version of ['11.5.1', '11.10.0', '12.0.0']) {
      assert.equal(run(directory, fakeNpm({ version })).published.length, 1);
    }
  });

  it('passes --dry-run to npm publish', () => {
    const npm = fakeNpm();
    const directory = packed([pkg('a', { version: '1.3.0-dev.1' })]);
    const { output } = run(directory, npm, { version: '1.3.0-dev.1', dryRun: true });
    assert.equal(npm.publishes()[0].at(-1), '--dry-run');
    assert.match(output, /dry run of @pawells\/a@1\.3\.0-dev\.1/);
  });

  it('runs nothing when the folder is not as pack writes it', () => {
    const entry = { file: 'p0.tgz', name: '@pawells/a', version: '1.2.0' };
    const cases = [
      [{ ...entry, file: '../p0.tgz' }, /not a plain tarball name/],
      [{ ...entry, file: 'sub/p0.tgz' }, /not a plain tarball name/],
      [{ ...entry, file: '-x.tgz' }, /not a plain tarball name/],
      [{ ...entry, file: join(scratch, 'p0.tgz') }, /not a plain tarball name/],
      [{ ...entry, file: 'none.tgz' }, /cannot read none\.tgz/],
      [{ ...entry, name: '@other/a' }, /invalid package name/],
      [{ ...entry, name: '@pawells/b' }, /does not contain/],
      [{ ...entry, version: '1.2.1' }, /verified version/],
      [null, /not a plain tarball name/],
    ];
    for (const [changed, message] of cases) {
      const npm = fakeNpm();
      assert.throws(() => run(packed([pkg('a')], [changed]), npm), message);
      assert.deepEqual(npm.calls, []);
    }
    assert.throws(() => run(packed([pkg('a')], [entry, entry]), fakeNpm()), /listed twice/);
    assert.throws(() => run(packed([], {}), fakeNpm()), /is not a list/);
    assert.throws(() => run(temporary(), fakeNpm()), /cannot be read/);
  });

  it('rejects invalid input', () => {
    const directory = packed([pkg('a')]);
    assert.throws(() => run(directory, fakeNpm(), { version: 'latest' }), /is not X\.Y\.Z/);
    assert.throws(() => run(directory, fakeNpm(), { access: 'all' }), /--access must be/);
    assert.throws(() => run(directory, fakeNpm(), { repo: 'o/r/s' }), /is not owner\/name/);
  });
});

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });

const config = (types = ['node']) => ({ repo: 'o/r', types, visibility: 'public' });

/** A committed project with the given tags. */
function project(tags, files) {
  const root = write(temporary(), files ?? { '.baseline.json': config(), 'package.json': pkg('a') });
  git(root, 'init', '--quiet');
  git(root, 'add', '--', '.');
  git(root, 'commit', '--quiet', '-m', 'chore: init');
  git(root, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  for (const tag of tags) git(root, 'tag', tag);
  return root;
}

function fakeGh(answers = {}) {
  const calls = [];
  const gh = (args) => {
    calls.push(args);
    return answers[args[1]]?.(args) ?? ok('[]');
  };
  return { gh, calls };
}

describe('githubRelease', () => {
  const notes = join(scratch, 'notes.md');
  writeFileSync(notes, '### Features\n::add-mask::x\n');
  const missing = () => fail('release not found\n');

  function create(tag, tags = [], options = {}, answers = { view: missing }) {
    const { gh, calls } = fakeGh(answers);
    const lines = [];
    const result = githubRelease(
      { project: project(tags), repo: 'o/r', tag, notes, ...options },
      { gh, log: (line) => lines.push(line) },
    );
    return { result, calls, output: lines.join('\n') };
  }

  const creation = (tag, ...flags) =>
    ['release', 'create', tag, '--repo', 'o/r', '--verify-tag', '--title', tag, '--notes-file', notes, ...flags];

  it('creates a release with the flags of its channel', () => {
    assert.deepEqual(create('v1.2.0', ['v1.2.0', 'v1.1.0']).calls[1], creation('v1.2.0', '--latest'));
    assert.deepEqual(create('v1.2.1', ['v1.10.0']).calls[1], creation('v1.2.1', '--latest=false'));
    assert.deepEqual(
      create('v1.3.0-dev.2').calls[1],
      creation('v1.3.0-dev.2', '--prerelease', '--latest=false'),
    );
  });

  // A tag on a commit that main does not contain.
  function withSideTag(tag) {
    const root = project([]);
    git(root, 'commit', '--quiet', '--allow-empty', '-m', 'chore: side');
    git(root, 'tag', tag);
    return root;
  }

  it('decides latest by the release tags on main only', () => {
    const { calls } = create('v1.2.0', [], { project: withSideTag('v9.0.0') });
    assert.deepEqual(calls[1], creation('v1.2.0', '--latest'));
  });

  it('refuses a dev release at or below a release', () => {
    assert.throws(() => create('v1.3.0-dev.1', ['v1.3.0']), /release v1\.3\.0 exists/);
    assert.equal(create('v1.3.0-dev.1', [], { project: withSideTag('v2.0.0') }).result, 'created');
  });

  it('leaves an existing release alone', () => {
    const { result, calls } = create('v1.2.0', [], {}, { view: () => ok('{"tagName":"v1.2.0"}') });
    assert.equal(result, 'exists');
    assert.equal(calls.length, 1);
  });

  it('only reads in a dry run, and prints the notes as quoted text', () => {
    const { result, calls, output } = create('v1.2.0', [], { dryRun: true });
    assert.equal(result, 'dry-run');
    assert.deepEqual(calls.map((args) => args[1]), ['view']);
    assert.match(output, /\| ::add-mask::x/);
    assert.doesNotMatch(output, /^::/m);
  });

  it('fails on a lookup or creation error', () => {
    assert.throws(() => create('v1.2.0', [], {}, { view: () => fail('HTTP 401') }), /cannot look up the release/);
    const answers = { view: missing, create: () => fail('tag does not exist') };
    assert.throws(() => create('v1.2.0', [], {}, answers), /cannot create the release/);
  });

  it('rejects invalid input before running gh', () => {
    const { gh, calls } = fakeGh();
    const base = { project: temporary(), repo: 'o/r', tag: 'v1.2.0', notes };
    for (const change of [{ tag: 'v1.2.0\nx' }, { tag: '--help' }, { repo: 'o/r;id' }, { notes: 'none.md' }]) {
      assert.throws(() => githubRelease({ ...base, ...change }, { gh }));
    }
    assert.deepEqual(calls, []);
  });
});

describe('cleanup', () => {
  const release = (tagName, isPrerelease = tagName.includes('-')) => ({ tagName, isPrerelease });
  const releases = [
    release('v1.2.0'),
    release('v1.1.0'),
    release('v1.1.0-dev.1'),
    release('v1.2.0-dev.1'),
    release('v1.2.0-dev.2'),
    release('v1.2.0-dev.3', false),
    release('v1.2.1-dev.1'),
    release('v1.3.0-dev.1'),
    release('v1.0.0-rc.1'),
    release('nightly'),
  ];
  const tags = ['v1.1.0', 'v1.2.0', 'v1.1.0-dev.1', 'v1.2.0-dev.10', 'v1.2.0-dev.2', 'v1.1.5-dev.1', 'v1.3.0-dev.1'];

  const monorepo = () =>
    project(tags, {
      '.baseline.json': config(),
      'package.json': { private: true, workspaces: ['packages/*'] },
      'packages/a/package.json': pkg('a'),
      'packages/b/package.json': pkg('b'),
      'packages/c/package.json': { name: 'internal', private: true },
    });

  // Every dev version is on npm unless the answers say otherwise.
  const onNpm = () => ok(JSON.stringify(['1.1.0-dev.1', '1.1.5-dev.1', '1.2.0-dev.2', '1.2.0-dev.10']));

  function clean(root, options = {}, answers = {}, view = onNpm) {
    const { gh, calls } = fakeGh({ list: () => ok(JSON.stringify(releases)), ...answers });
    const views = fakeNpm({ view });
    const result = cleanup(
      { project: root, repo: 'o/r', tag: 'v1.2.0', ...options },
      { gh, npm: views.npm, log: () => {} },
    );
    return { ...result, calls, views: views.calls };
  }

  const deleteCall = (tag) => ['release', 'delete', tag, '--repo', 'o/r', '--yes'];

  it('deletes the dev releases at or below the version and keeps every tag', () => {
    const root = monorepo();
    const { deleted, calls } = clean(root);
    assert.deepEqual(deleted, ['v1.1.0-dev.1', 'v1.2.0-dev.1', 'v1.2.0-dev.2']);
    assert.deepEqual(calls.slice(1), deleted.map(deleteCall));
    assert.equal(git(root, 'tag', '--list').trim().split('\n').length, tags.length);
  });

  it('writes the deprecate commands and the dev reminder to the job summary', (t) => {
    const file = join(temporary(), 'summary.md');
    process.env.GITHUB_STEP_SUMMARY = file;
    t.after(() => delete process.env.GITHUB_STEP_SUMMARY);
    const { commands } = clean(monorepo());
    // Above the previous release, at or below this one, in numeric order.
    assert.deepEqual(
      commands,
      ['1.1.5-dev.1', '1.2.0-dev.2', '1.2.0-dev.10'].flatMap((version) =>
        ['a', 'b'].map((name) => `npm deprecate @pawells/${name}@${version} "superseded by 1.2.0"`),
      ),
    );
    const summary = readFileSync(file, 'utf8');
    for (const command of commands) assert.ok(summary.includes(command));
    assert.match(summary, /Fast-forward `dev` to `main`/);
  });

  it('prints npm deprecate only for the versions that are on npm', () => {
    const view = (name) =>
      name === '@pawells/a' ? ok('"1.2.0-dev.2"') : fail('npm error code E404');
    const { commands, views } = clean(monorepo(), {}, {}, view);
    assert.deepEqual(commands, ['npm deprecate @pawells/a@1.2.0-dev.2 "superseded by 1.2.0"']);
    assert.deepEqual(views[0], ['view', '@pawells/a', 'versions', '--json']);
    // Without an answer, every version is listed.
    assert.equal(clean(monorepo(), {}, {}, () => fail('ECONNRESET')).commands.length, 6);
  });

  it('only lists in a dry run', () => {
    const { deleted, calls, summary } = clean(monorepo(), { dryRun: true });
    assert.equal(deleted.length, 3);
    assert.deepEqual(calls.map((args) => args[1]), ['list']);
    assert.match(summary, /would be deleted/);
  });

  it('has no deprecate commands without Node packages', () => {
    const root = project(tags, { '.baseline.json': config(['rust']) });
    const { commands, summary } = clean(root);
    assert.deepEqual(commands, []);
    assert.doesNotMatch(summary, /npm/);
  });

  it('tries every release, ignoring those already gone, and then fails', (t) => {
    const file = join(temporary(), 'summary.md');
    process.env.GITHUB_STEP_SUMMARY = file;
    t.after(() => delete process.env.GITHUB_STEP_SUMMARY);
    const attempted = [];
    const answers = {
      delete: (args) => {
        attempted.push(args[2]);
        return fail(args[2] === 'v1.1.0-dev.1' ? 'HTTP 403' : 'release not found');
      },
    };
    assert.throws(() => clean(monorepo(), {}, answers), /cannot delete the release v1\.1\.0-dev\.1/);
    assert.equal(attempted.length, 3);
    assert.match(readFileSync(file, 'utf8'), /Fast-forward/);
  });

  it('says that nothing was cleaned up when releases or packages cannot be read', (t) => {
    t.after(() => delete process.env.GITHUB_STEP_SUMMARY);
    const broken = project(tags, { '.baseline.json': config(), 'package.json': '{' });
    for (const [root, answers, message] of [
      [monorepo(), { list: () => fail('HTTP 500') }, /cannot list the releases/],
      [monorepo(), { list: () => ok('not JSON') }, /JSON/],
      [broken, {}, /invalid JSON/],
      [project(tags, { 'package.json': pkg('a') }), {}, /baseline\.json: missing/],
    ]) {
      const file = join(temporary(), 'summary.md');
      process.env.GITHUB_STEP_SUMMARY = file;
      const attempted = [];
      const remove = (args) => {
        attempted.push(args);
        return ok();
      };
      assert.throws(() => clean(root, {}, { ...answers, delete: remove }), message);
      assert.deepEqual(attempted, []);
      assert.match(readFileSync(file, 'utf8'), /Nothing was cleaned up[^]*Fast-forward/);
    }
  });

  it('refuses a dev tag and invalid input before running gh', () => {
    const { gh, calls } = fakeGh();
    const base = { project: monorepo(), repo: 'o/r', tag: 'v1.2.0' };
    for (const change of [{ tag: 'v1.2.0-dev.1' }, { tag: 'latest' }, { repo: '' }, { project: temporary() }]) {
      assert.throws(() => cleanup({ ...base, ...change }, { gh }));
    }
    assert.deepEqual(calls, []);
  });
});

describe('scripts/release.mjs', () => {
  it('knows the publishing commands and exits 2 on usage errors', () => {
    for (const [args, message] of [
      [['publish', '--packages', '.'], /--version is required/],
      [['publish', '--packages', '.', '--version', 'x', '--repo', 'o/r', '--access', 'public'], /is not X\.Y\.Z/],
      [['publish', '--packages', '.', '--dist-tag', 'latest'], /Unknown option/],
      [['github-release', '--project', '.', '--repo', 'o/r', '--tag', 'v1.0.0'], /--notes is required/],
      [['cleanup', '--project', '.', '--repo', 'o/r', '--tag', 'v1.0.0-dev.1'], /needs a release tag/],
    ]) {
      const result = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
      assert.equal(result.status, 2, result.stderr);
      assert.match(result.stderr, message);
    }
  });
});
