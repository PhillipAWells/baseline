import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';

import { findShell } from '../scripts/lib/git.mjs';

const WORKFLOWS = new URL('../.github/workflows/', import.meta.url);

// A local reference, or a major version tag, so that updates apply as released.
const ALLOWED = /^(\.\/\S+|[^\s@]+@v\d+)$/;

// Git exports variables such as GIT_DIR to hooks, which run these tests: with
// them, a test would read and write the real repository.
for (const key of Object.keys(process.env)) {
  if (/^GIT_/i.test(key)) delete process.env[key];
}

describe('workflows', () => {
  test('use every third-party action by its major version tag', () => {
    const references = readdirSync(WORKFLOWS)
      .filter((file) => /\.ya?ml$/.test(file))
      .flatMap((file) =>
        [...readFileSync(new URL(file, WORKFLOWS), 'utf8').matchAll(/^[ \t]*(?:- +)?uses:[ \t]*(.*?)\s*$/gm)].map(
          (match) => ({ file, reference: match[1] }),
        ),
      );

    assert.ok(references.length > 0, 'no uses: lines found');
    for (const { file, reference } of references) {
      assert.match(reference, ALLOWED, `${file}: ${reference}`);
    }
  });
});

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8').replaceAll('\r', '');
const RELEASE = read('.github/workflows/project-release.yml');

// The text of each job, by name. No YAML parser: the layout is fixed.
function jobs(text) {
  const [, ...parts] = text.slice(text.indexOf('\njobs:\n')).split(/^ {2}([a-z][a-z-]*):\n/m);
  return Object.fromEntries(parts.flatMap((part, i) => (i % 2 ? [] : [[part, parts[i + 1]]])));
}

const field = (job, name) => new RegExp(`^    ${name}: (.*)$`, 'm').exec(job)?.[1];
const permissions = (job) =>
  Object.fromEntries(
    [...(/^ {4}permissions:\n((?: {6}.*\n)+)/m.exec(job)?.[1] ?? '').matchAll(/([a-z-]+): (\w+)/g)].map(
      ([, name, level]) => [name, level],
    ),
  );
const steps = (job) => job.split(/^ {6}- /m).slice(1);

// The shell script of a step, or null.
function script(step) {
  const block = /^(?: {8})?run: \|\n((?:(?: {10}.*)?\n)+)/m.exec(step);
  if (block) return block[1].replace(/^ {10}/gm, '');
  return /^(?: {8})?run: (?!\|)(.*)$/m.exec(step)?.[1] ?? null;
}

const release = jobs(RELEASE);

describe('workflow permissions', () => {
  // A job's own permissions, else those of its workflow. With neither, the
  // caller decides, so the job counts as able to write.
  function canWrite(workflow, job) {
    const own = permissions(job);
    if (Object.keys(own).length > 0) return Object.values(own).includes('write');
    const shared = /^permissions:\n((?: {2}.*\n)+)/m.exec(workflow)?.[1];
    return shared === undefined || /: write$/m.test(shared);
  }

  test('runs no third-party action in a job that can write or request a token', () => {
    const files = readdirSync(WORKFLOWS).filter((file) => /\.ya?ml$/.test(file));
    let checked = 0;
    for (const file of files) {
      const workflow = read(`.github/workflows/${file}`);
      for (const [name, job] of Object.entries(jobs(workflow))) {
        if (!canWrite(workflow, job)) continue;
        checked += 1;
        for (const [, reference] of job.matchAll(/^ *(?:- +)?uses: *(\S+)/gm)) {
          assert.match(reference, /^(actions\/|\.\/)/, `${file}, ${name}: ${reference}`);
        }
      }
    }
    assert.ok(checked >= 5, `${checked} jobs checked`);
  });
});

describe('project-release.yml', () => {
  test('has the jobs, order and permissions of the release', () => {
    const read = { contents: 'read' };
    const write = { contents: 'write' };
    const expected = {
      verify: [undefined, read],
      test: ['verify', read],
      pack: ['verify', read],
      publish: ['[verify, test, pack]', { contents: 'read', 'id-token': 'write' }],
      notes: ['verify', read],
      'github-release': ['[verify, test, pack, publish, notes]', write],
      cleanup: ['[verify, github-release]', write],
    };
    assert.deepEqual(Object.keys(release), Object.keys(expected));
    for (const [name, [needs, granted]] of Object.entries(expected)) {
      assert.equal(field(release[name], 'needs'), needs, name);
      assert.deepEqual(permissions(release[name]), granted, name);
    }
  });

  test('runs a job after a skipped one, and never after a failed one', () => {
    assert.equal(field(release.pack, 'if'), "inputs.node && needs.verify.outputs.pack == 'true'");
    assert.equal(field(release.publish, 'if'), "${{ !failure() && !cancelled() && needs.pack.result == 'success' }}");
    assert.equal(field(release['github-release'], 'if'), '${{ !failure() && !cancelled() }}');
    assert.match(release.cleanup, /!failure\(\) && !cancelled\(\) && needs\.verify\.outputs\.channel == 'release'/);
    assert.match(release.cleanup, /needs\.github-release\.result == 'success'/);
    assert.match(release.test, /uses: \.\/\.github\/workflows\/checks\.yml\n[^]*cache: false/);
  });

  test('gives the publish job nothing of the project', () => {
    const job = release.publish;
    const checkouts = steps(job).filter((step) => step.includes('actions/checkout@'));
    assert.equal(checkouts.length, 1);
    assert.match(checkouts[0], /repository: \$\{\{ job\.workflow_repository \}\}/);
    // Two guards and the publish itself.
    const scripts = steps(job).map(script).filter(Boolean);
    assert.equal(scripts.length, 3);
    for (const text of scripts) assert.doesNotMatch(text, /yarn|cargo|install|npm |check\.sh/);
    assert.match(scripts[2], /release\.mjs publish[^]*--version "\$VERSION" --repo "\$GITHUB_REPOSITORY"/);
    assert.doesNotMatch(job, /dist-tag/);
    assert.doesNotMatch(job, /working-directory/);
    assert.match(job, /node-version: \^24\.5\.0\n/);
  });

  test('pins the release tool to its own commit, without credentials, caches or a registry', () => {
    const checkouts = Object.values(release)
      .flatMap(steps)
      .filter((step) => step.includes('actions/checkout@'));
    for (const step of checkouts) {
      assert.match(step, /persist-credentials: false/);
      if (step.includes('repository:')) {
        assert.match(step, /ref: \$\{\{ job\.workflow_sha \}\}\n {10}path: \.baseline-release\n/);
      }
    }
    for (const step of Object.values(release).flatMap(steps)) {
      if (step.includes('actions/setup-node@')) assert.match(step, /package-manager-cache: false/);
    }
    assert.doesNotMatch(RELEASE.replace(/^ *#.*$/gm, ''), /registry-url|actions\/cache|rust-cache|NODE_AUTH_TOKEN/);
    assert.match(release.publish, /actions\/download-artifact@v8\n/);
  });

  test('keeps artifacts for re-runs under unique names and downloads them by ID', () => {
    for (const [producer, consumer] of [['pack', 'publish'], ['notes', 'github-release']]) {
      assert.match(release[producer], /artifact-id: \$\{\{ steps\.upload\.outputs\.artifact-id \}\}/);
      assert.match(release[producer], /id: upload\n[^]*name: release-[a-z]+-\$\{\{ github\.run_id \}\}-\$\{\{ github\.run_attempt \}\}/);
      assert.match(release[producer], /retention-days: 7\n/);
      const output = `needs\\.${producer}\\.outputs\\.artifact-id`;
      assert.match(release[consumer], new RegExp(`artifact-ids: \\$\\{\\{ ${output} \\}\\}`));
      assert.match(release[consumer], new RegExp(`ARTIFACT: \\$\\{\\{ ${output} \\}\\}[^]*-z "\\$ARTIFACT"[^]*download-artifact`));
    }
    const own = jobs(read('.github/workflows/release.yml'));
    assert.match(own.release, /artifact-ids: \$\{\{ needs\.notes\.outputs\.artifact-id \}\}/);
  });

  test('requires the commit of the workflow before checking it out', () => {
    let guarded = 0;
    for (const job of Object.values(release)) {
      const all = steps(job);
      const checkout = all.findIndex((step) => step.includes('path: .baseline-release'));
      if (checkout < 0) continue;
      guarded += 1;
      const guard = all.slice(0, checkout).find((step) => script(step)?.includes('WORKFLOW_SHA'));
      assert.match(guard, /WORKFLOW_REPOSITORY: \$\{\{ job\.workflow_repository \}\}\n {10}WORKFLOW_SHA: \$\{\{ job\.workflow_sha \}\}/);
      for (const [repository, sha, status] of [['o/r', 'abc', 0], ['', 'abc', 1], ['o/r', '', 1]]) {
        const env = { ...process.env, WORKFLOW_REPOSITORY: repository, WORKFLOW_SHA: sha };
        assert.equal(spawnSync(findShell(), ['-e', '-c', script(guard)], { env }).status, status);
      }
    }
    assert.equal(guarded, 5);
  });

  test('guards the maintenance workflow the same way', () => {
    const all = steps(jobs(read('.github/workflows/baseline-maintenance.yml')).drift);
    const checkout = all.findIndex((step) => step.includes('ref: ${{ job.workflow_sha }}'));
    const guard = all.slice(0, checkout).find((step) => script(step)?.includes('WORKFLOW_SHA'));
    const released = steps(release.publish).find((step) => script(step)?.includes('WORKFLOW_SHA'));
    assert.ok(guard, 'no guard before the checkout');
    assert.equal(script(guard).trim(), script(released).trim());
    assert.match(guard, /WORKFLOW_SHA: \$\{\{ job\.workflow_sha \}\}/);
  });

  test('passes the notes from a read-only job to the release as a file', () => {
    assert.match(release.notes, /orhun\/git-cliff-action@v4\n[^]*actions\/upload-artifact@v7\n[^]*name: release-notes-/);
    assert.match(release['github-release'], /actions\/download-artifact@v8\n[^]*needs\.notes\.outputs\.artifact-id/);
    assert.match(release['github-release'], /--notes "\$RUNNER_TEMP\/notes\/CHANGELOG\.md"/);
    assert.doesNotMatch(release['github-release'].replace(/^ *#.*$/gm, ''), /cliff/);
  });

  test('passes no expression into a shell script', () => {
    const scripts = Object.values(release).flatMap(steps).map(script).filter(Boolean);
    assert.ok(scripts.length >= 10, `${scripts.length} scripts found`);
    for (const text of scripts) assert.doesNotMatch(text, /\$\{\{/);
  });

  test('is granted by its callers everything its jobs ask for', () => {
    const asked = Object.values(release).map(permissions);
    const callers = [
      jobs(read('shared/templates/release.yml')).release,
      jobs(read('.github/workflows/ci.yml'))['release-dry-run'],
    ];
    for (const caller of callers) {
      const granted = permissions(caller);
      for (const [name, level] of asked.flatMap(Object.entries)) {
        assert.ok(granted[name] === 'write' || granted[name] === level, `${name}: ${level}`);
      }
    }
    const inputs = [...RELEASE.slice(0, RELEASE.indexOf('\npermissions:')).matchAll(/^ {6}([a-z-]+):\n/gm)];
    const names = inputs.map(([, name]) => name);
    assert.deepEqual(names, ['node', 'rust', 'working-directory', 'tag', 'dry-run']);
    const template = ['tag', 'working-directory', 'node', 'rust'];
    for (const name of template) assert.ok(names.includes(name), name);
  });
});

describe('project-release.yml scripts', () => {
  const sh = findShell();
  const scratch = mkdtempSync(join(tmpdir(), 'baseline-workflow-'));
  after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }));
  const posix = (path) => path.replaceAll('\\', '/');

  const stepWith = (job, text) => script(steps(release[job]).find((step) => script(step)?.includes(text)));

  // Runs a script as the runner does, with `node` and `cargo` printing their arguments.
  function run(text, env, cwd = scratch) {
    const fakes = 'node() { printf "%s\\n" "$@"; }\ncargo() { echo "{}"; }\n';
    const result = spawnSync(sh, ['-e', '-c', fakes + text], {
      cwd,
      env: { ...process.env, RUNNER_TEMP: posix(scratch), ...env },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.split('\n').filter(Boolean);
  }
  const argument = (args, name) => args[args.indexOf(name) + 1];

  const real = {
    EVENT_NAME: 'push',
    REF_TYPE: 'tag',
    REF_NAME: 'v1.2.0',
    FORCE_DRY_RUN: 'false',
    INPUT_TAG: 'v9.0.0',
    PRIVATE: 'false',
    WORKING_DIRECTORY: '.',
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_SHA: '0'.repeat(40),
  };

  test('verify: only a tag push without dry-run is real', () => {
    const verify = stepWith('verify', 'release.mjs verify');
    const args = run(verify, real);
    assert.ok(!args.includes('--dry-run'));
    assert.equal(argument(args, '--tag'), 'v1.2.0');
    for (const change of [
      { EVENT_NAME: 'workflow_dispatch' },
      { EVENT_NAME: 'pull_request' },
      { EVENT_NAME: '' },
      { REF_TYPE: 'branch' },
      { REF_TYPE: '' },
      { FORCE_DRY_RUN: 'true' },
      { FORCE_DRY_RUN: '' },
    ]) {
      const dry = run(verify, { ...real, ...change });
      assert.ok(dry.includes('--dry-run'), JSON.stringify(change));
      assert.equal(argument(dry, '--tag'), 'v9.0.0');
    }
  });

  test('verify: passes a hostile tag as one argument', () => {
    const tag = 'v1.0.0"; echo injected; $(echo injected)';
    const args = run(stepWith('verify', 'release.mjs verify'), { ...real, REF_NAME: tag });
    assert.equal(argument(args, '--tag'), tag);
    assert.ok(!args.includes('injected'));
  });

  test('verify: passes the Cargo metadata of a project with a Cargo.toml', () => {
    const cwd = mkdtempSync(join(scratch, 'c-'));
    writeFileSync(join(cwd, 'Cargo.toml'), '');
    const args = run(stepWith('verify', 'release.mjs verify'), real, cwd);
    assert.equal(argument(args, '--cargo-metadata'), `${posix(scratch)}/cargo-metadata.json`);
  });

  test('publish, github-release and cleanup are dry unless verify said false', () => {
    const env = { VERSION: '1.2.0', ACCESS: 'public', WORKING_DIRECTORY: '.' };
    for (const [job, command] of [
      ['publish', 'publish'],
      ['github-release', 'github-release'],
      ['cleanup', 'cleanup'],
    ]) {
      const text = stepWith(job, `release.mjs ${command}`);
      assert.ok(!run(text, { ...env, DRY_RUN: 'false' }).includes('--dry-run'), job);
      for (const value of ['true', '', 'False', 'no']) {
        assert.ok(run(text, { ...env, DRY_RUN: value }).includes('--dry-run'), `${job}: ${value}`);
      }
    }
  });

  test('chooses the git-cliff arguments by channel and tag', () => {
    const plan = stepWith('notes', 'git tag --points-at');
    const root = mkdtempSync(join(scratch, 'g-'));
    const gitConfig = join(root, '.gitconfig-empty');
    writeFileSync(gitConfig, '');
    writeFileSync(join(root, 'cliff.toml'), '');
    mkdirSync(join(root, 'sub'));
    const env = {
      ...process.env,
      GIT_CONFIG_GLOBAL: gitConfig,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
    };
    const git = (...args) => execFileSync('git', args, { cwd: root, env });
    git('init', '--quiet');
    git('commit', '--quiet', '--allow-empty', '-m', 'chore: init');
    git('tag', 'v1.2.0');

    const choose = (channel, version, directory = '.') => {
      const [output, environment] = ['output', 'env'].map((name) => join(mkdtempSync(join(scratch, 'o-')), name));
      writeFileSync(environment, '');
      run(
        plan,
        {
          ...env,
          CHANNEL: channel,
          VERSION: version,
          WORKING_DIRECTORY: directory,
          GITHUB_OUTPUT: posix(output),
          GITHUB_ENV: posix(environment),
        },
        root,
      );
      return [...readFileSync(output, 'utf8').split('\n'), readFileSync(environment, 'utf8').trim()].filter(Boolean);
    };

    assert.deepEqual(choose('release', '1.2.0'), ['config=./cliff.toml', 'args=--current --strip header']);
    assert.deepEqual(choose('release', '1.3.0'), [
      'config=./cliff.toml',
      'args=--unreleased --strip header',
      'GIT_CLIFF_TAG=v1.3.0',
    ]);
    // A project directory without its own file uses the one of the repository.
    assert.deepEqual(choose('dev', '1.3.0-dev.1', 'sub'), ['config=cliff.toml', 'args=--unreleased --strip header']);
  });
});

describe('release fixture', () => {
  const FIXTURE = 'test/fixtures/release-app';

  test('has version 99.0.0 everywhere and LF line endings', () => {
    for (const path of ['package.json', 'packages/demo/package.json']) {
      assert.equal(JSON.parse(read(`${FIXTURE}/${path}`)).version, '99.0.0');
    }
    for (const path of ['crates/demo/Cargo.toml', 'Cargo.lock']) {
      assert.match(read(`${FIXTURE}/${path}`), /^version = "99\.0\.0"$/m);
    }
    const root = new URL(`../${FIXTURE}/`, import.meta.url);
    for (const path of ['yarn.lock', 'package.json', 'scripts/check.sh']) {
      assert.ok(!readFileSync(new URL(path, root), 'utf8').includes('\r'), path);
    }
  });

  test('is released by CI only as a dry run', () => {
    const job = jobs(read('.github/workflows/ci.yml'))['release-dry-run'];
    assert.equal(field(job, 'if'), "github.event_name != 'pull_request'");
    assert.equal(field(job, 'uses'), './.github/workflows/project-release.yml');
    assert.match(job, /^ {6}dry-run: true$/m);
    assert.match(job, /^ {6}tag: v99\.0\.0-dev\.1$/m);
    assert.match(job, new RegExp(`^ {6}working-directory: ${FIXTURE}$`, 'm'));
  });
});
