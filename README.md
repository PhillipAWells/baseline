# baseline

Shared files, git hooks, agent instructions and CI workflows for all of my repositories.

[![Dev checks](https://github.com/PhillipAWells/baseline/actions/workflows/ci.yml/badge.svg?branch=dev)](https://github.com/PhillipAWells/baseline/actions/workflows/ci.yml?query=branch%3Adev)
[![Release](https://github.com/PhillipAWells/baseline/actions/workflows/release.yml/badge.svg)](https://github.com/PhillipAWells/baseline/actions/workflows/release.yml)
[![GitHub release](https://img.shields.io/github/v/release/PhillipAWells/baseline)](https://github.com/PhillipAWells/baseline/releases/latest)
[![License](https://img.shields.io/github/license/PhillipAWells/baseline)](LICENSE)
[![GitHub Sponsors](https://img.shields.io/github/sponsors/PhillipAWells)](https://github.com/sponsors/PhillipAWells)

## Status

baseline provides:

- The `init`, `sync` and `status` commands, which apply the shared files to a project and detect hand edits and outdated copies.
- The shared check scripts, `pre-push` hook and agent instruction files that those commands write.
- Reusable checks, drift and release workflows, and the [CI, drift and release files](#ci-drift-and-release-files) that call them. Projects receive the CI and drift files from `v0.1.1` onwards, and the release file from `v0.2.0`.
- The `gate` command, which checks npm before a [release](#making-a-release).
- The `settings` command, which checks and applies GitHub repository settings.
- The `fleet` command, which reports on all repositories of an owner.

[SPEC.md](SPEC.md) defines the behaviour.

## Prerequisites

- Node 22 or later.
- Git. On Windows, Git Bash provides the POSIX shell used by the check scripts and hooks.
- For `settings` and `fleet`: the [GitHub CLI](https://cli.github.com) (`gh`), logged in.
- For `gate`: npm, logged in if the project is private. The `npm trust` commands it prints need npm 11.15 or later.

There are no npm dependencies to install.

## Installation

```sh
git clone https://github.com/PhillipAWells/baseline.git
cd baseline
```

## Usage

Run the commands from the baseline checkout. `<project-path>` is the project to work on; for `init` and `sync` it must be the root of a Git working tree.

```sh
node scripts/baseline.mjs <init|sync|status|gate> <project-path> [options]
node scripts/baseline.mjs settings <owner/repo> [options]
node scripts/baseline.mjs fleet [options]
```

`init`, `sync`, `status` and `fleet` use release tags (`vX.Y.Z`): the shared files come from the tag, not from the working tree of the baseline checkout. Without a release tag they exit with code 2.

All commands accept:

| Option | Effect |
| --- | --- |
| `--source <dir>` | Use another baseline repository (default: the one containing the script) |
| `--no-fetch` | Do not fetch from `origin` |
| `--help` | Print the usage |

`gate` accepts `--source` and `--no-fetch` and ignores them.

### init

Adopts baseline in a project.

```sh
node scripts/baseline.mjs init ../my-project --type node --visibility public
```

| Option | Effect |
| --- | --- |
| `--visibility public\|private` | Required, unless the project already has `.baseline.json` |
| `--type node\|rust` | Project type; repeat for both, omit for neither |
| `--repo <owner/name>` | GitHub repository; defaults to the one in a GitHub `origin` URL (`https://`, `ssh://` or `git@`) |
| `--unmanaged <path>` | A file the project keeps for itself; may repeat |
| `--to vX.Y.Z` | Release to apply (default: the latest) |
| `--force` | Overwrite or delete conflicting files |

`init` writes the shared files, `.baseline.json` and `baseline.lock`. It does not commit. It stages only the executable hook, `.githooks/pre-push`, which is how Git records the executable bit on Windows; everything else is left unstaged. Afterwards, do the [setup steps](#project-setup).

Where a project already has a file that baseline owns entirely, and it differs from the release, that is a conflict: `init` prints a diff and writes nothing. Where baseline owns only a marked block (such as `.gitignore` or `AGENTS.md`), the block is added at the top and the existing lines stay.

If the project has its own `CLAUDE.md`, move its agent-neutral instructions into `AGENTS.md` by hand.

### sync

Updates an adopted project to a release.

```sh
node scripts/baseline.mjs sync ../my-project
```

| Option | Effect |
| --- | --- |
| `--to vX.Y.Z` | Release to apply (default: the latest); an older one rolls back |
| `--force` | Overwrite or delete hand-edited files |
| `--in-place` | Work in the tree at `<project-path>`, which must be clean and not on `main` or `dev` |
| `--worktree-root <dir>` | Where to create the worktree; not allowed with `--in-place` |
| `--repo <owner/name>` | Change `repo` in `.baseline.json`, after a repository rename or transfer |
| `--no-commit` | Write and stage the changes, then stop: no check, no commit |

By default, `sync` needs a local `dev` branch. It creates the branch `feature/baseline-<version>` in a new worktree, by default under `.worktrees` beside the main worktree. It then writes the files, runs the project's `scripts/check.sh` and commits. It does not merge or push; it prints the commands to finish.

Use `--no-commit` when the same commit needs edits by hand. `sync` keeps the worktree and prints its path and the commands to check, commit and merge.

After a rename, `status` and `sync` print a `renamed:` line. Update the recorded name, and `repository.url` in each `package.json`, together:

```sh
node scripts/baseline.mjs sync ../my-project --repo owner/new-name --no-commit
```

`sync --repo` renders the templates with the new name and, without `--to`, also updates to the latest release.

### status

Reports whether a project is current. It changes nothing in the project.

```sh
node scripts/baseline.mjs status ../my-project
node scripts/baseline.mjs status ../my-project --json
```

| State | Meaning |
| --- | --- |
| `current` | No differences |
| `behind` | A newer release exists |
| `modified` | A shared file or block was edited, removed or damaged |
| `stale` | `baseline.lock` does not match its release and the current `.baseline.json`; run `sync` |
| `renamed` | `origin` is a GitHub repository other than `repo` in `.baseline.json`; run `sync --repo` |
| `not-adopted` | `.baseline.json` or `baseline.lock` is missing |

### gate

The publish gate, run before every release or dev release tag, on your machine with your npm login. It publishes, configures and tags nothing.

```sh
node scripts/baseline.mjs gate ../my-project
```

For each publishable package (not `"private": true`), it reports one of:

- **Exists on npm:** it prints the `npm trust github` and `npm trust list` commands to run. It cannot see whether trusted publishing is configured, so confirm that yourself. A package has one trusted publisher; replace one that names another repository or file.
- **Not found:** publish it once by hand (suggested version `0.0.0`), then run `gate` again. For a name whose versions were all unpublished, npm can refuse `0.0.0` with `E409 Failed to save packument`; use the next patch version after the highest old one. `https://registry.npmjs.org/<name>` lists the old versions under `time.unpublished.versions`. npm also answers this for a private package that your login cannot access.
- **Not checked:** npm failed, for example because you are not logged in.

It also warns when `release.yml` is missing or npm is too old for `npm trust`. It exits with 0 when every package exists, or when there is nothing to publish.

### settings

Compares a GitHub repository with [settings.json](settings.json), using your `gh` login. `settings.json` is read from the working tree of the baseline checkout.

```sh
node scripts/baseline.mjs settings owner/my-project
node scripts/baseline.mjs settings owner/my-project --apply
```

| Option | Effect |
| --- | --- |
| (none) | Check only; nothing changes |
| `--apply` | Change the repository on GitHub, read the settings again and report what GitHub accepted |
| `--json` | Print every item as JSON |

Without `--json`, only items that are not `ok` are printed, one line each, then `all settings match: <owner/repo>` when nothing but `advice` is left. A value GitHub did not return is shown as `unknown`. A ruleset line lists the fields that differ, or says `does not exist` (`does not exist -> created` after `--apply` creates it); one that cannot be read shows only the reason.

| Status | Meaning |
| --- | --- |
| `ok` | Matches |
| `applied` | Changed by this run and confirmed |
| `differs` | Does not match (check) |
| `unknown` | GitHub did not return the value (check) |
| `refused` | GitHub rejected the change, or it did not take effect |
| `skipped` | Not applied because a precondition is missing, such as a branch that does not exist |
| `advice` | Set it by hand: the description or topics are empty |

### fleet

Reports every repository of an owner, leaving out forks, archived repositories and baseline itself.

```sh
node scripts/baseline.mjs fleet
```

| Option | Effect |
| --- | --- |
| `--owner <login>` | Owner of the repositories (default: the `gh` login) |
| `--exclude <owner/repo>` | Skip a repository; may repeat |
| `--enable-schedules` | Re-enable maintenance workflows that GitHub disabled for inactivity, never ones disabled by hand |
| `--json` | Print the report as JSON |

`fleet` clones each repository (the `dev` branch, else the default branch) into a temporary directory and removes it afterwards. It never runs code from those repositories. Its output names private repositories, so it refuses to run in GitHub Actions; do not publish the output.

| State | Meaning |
| --- | --- |
| `behind`, `modified`, `stale`, `renamed` | As in [`status`](#status) |
| `outdated-dependencies` | A Cargo Git dependency on the owner's repositories has a newer tag |
| `settings` | A setting is `differs` or `unknown` |
| `schedule-missing` | `.github/workflows/maintenance.yml` is not on the default branch and is not `unmanaged` |
| `schedule-disabled` | The maintenance workflow is not active |
| `no-dev-branch` | No `dev` branch |
| `not-adopted`, `empty` | Not a baseline project, or no commits; does not affect the exit code |
| `error` | The repository could not be inspected; the others still are |

Settings and schedules are checked for adopted repositories only.

### Exit codes

| Code | Meaning | Commands |
| --- | --- | --- |
| 0 | Success; for `status`, current; for `settings` and `fleet`, nothing to report; for `gate`, every publishable package exists | all |
| 1 | Operation failed: conflict, failed check, Git, `gh` or npm failure, a `refused` or `skipped` setting, a repository `fleet` could not inspect, a package `gate` found missing or could not check, or an unexpected error | all |
| 2 | Usage error; invalid config, manifest, lock or settings file; no release tag | all |
| 3 | Behind | `status` |
| 4 | Modified, stale or renamed (takes priority over behind) | `status` |
| 4 | Differences or findings | `settings`, `fleet` |
| 5 | Not adopted | `status` |

## CI, drift and release files

`init` and `sync` write these files. They are owned by baseline, so do not edit them.

| File in the project | Does |
| --- | --- |
| `.github/workflows/ci.yml` | Runs `sh scripts/check.sh` on pushes to `dev`, pull requests to `dev` or `main`, and on demand. Node projects are checked on Node 22, 24 and 26. |
| `.github/workflows/maintenance.yml` | Weekly and on demand: opens, updates or closes a `Baseline drift` issue (behind, edited or stale files, outdated Cargo Git tags) |
| `.github/workflows/release.yml` | Runs the [release](#making-a-release) for a `vX.Y.Z` or `vX.Y.Z-dev.N` tag; a manual run is a dry run |
| `.github/dependabot.yml` | Weekly grouped updates against `dev` for GitHub Actions, plus npm or Cargo by project type |

The workflows call reusable workflows in this repository, pinned to the commit of the release. Only `sync` changes the pin.

Scheduled workflows run only from the default branch, and GitHub disables them in public repositories after 60 days without activity. `fleet` reports this, and `--enable-schedules` turns them back on.

### A project with its own `ci.yml`

A file that already exists at one of these paths and differs is a conflict: `init` or `sync` prints a diff and writes nothing. Either:

- Replace it with the baseline file: run the command again with `--force`. This also overwrites every other conflicting file, so read all the diffs first.
- Keep it: add its path to `unmanaged`. With `init`, pass `--unmanaged .github/workflows/ci.yml`. In an adopted project, add the path to `unmanaged` in `.baseline.json`, commit that on a work branch and run `sync --in-place`.

Keep your own `ci.yml` when the project needs something the shared one does not offer, such as another runner or system packages. You then maintain its workflow pin yourself.

## Another licence for one package

A publishable package of a public repository must be `MIT`. To publish one workspace package under `Apache-2.0`, declare it in `.baseline.json`, keyed by its directory:

```json
{
  "repo": "owner/name",
  "types": ["node"],
  "visibility": "public",
  "unmanaged": [],
  "licenses": {
    "packages/my-package": "Apache-2.0"
  }
}
```

The package needs `"license": "Apache-2.0"` and its own `LICENSE` file. A `NOTICE` file, when present, must be listed in `files` if `package.json` has one. `Apache-2.0` is the only override, the root package cannot have one, and Cargo licences are not checked.

Older releases reject the `licenses` key, so `sync` to a release that has it before adding it.

## Making a release

This is for an adopted project. All packages of a repository share one version. The full procedure, including version and changelog commits, is in the project's `docs/CONVENTIONS.md`.

1. **Dry run.** It publishes, creates and deletes nothing:

   ```sh
   gh workflow run release.yml --ref dev -f tag=vX.Y.Z-dev.N
   ```

   For a release, use `--ref main -f tag=vX.Y.Z`. GitHub allows a manual run only once `release.yml` is on the default branch, so a new adopter merges it into `main` first.
2. **Gate.** Run [`gate`](#gate) from the baseline checkout.
3. **Trusted publisher.** For each package, run `npm trust list <name>` first. A package has only one trusted publisher, so if it names another repository or file, remove it with `npm trust revoke <name> --id <id>`. Then run the `npm trust github` command that `gate` prints, and check with `npm trust list` that the publisher names `release.yml`. The maintainer runs these, not an agent. A new trusted publisher expires unless a publish succeeds within 2 days.
4. **Tag.** Tag `dev` with `vX.Y.Z-dev.N`, or `main` with `vX.Y.Z`. A `v*` tag cannot be moved or deleted.
5. **What happens.** The workflow checks the tag, branch, versions and packages, and runs the project checks. It packs and publishes the npm packages, if any (dev releases under the `dev` dist-tag, or `previous-dev` when a newer dev release exists), and creates the GitHub release with notes from the commits. After a release, it deletes the superseded dev releases on GitHub; Git tags stay.
6. **Afterwards.** After a release, fast-forward `dev` to `main` and push it. The maintainer runs the `npm deprecate` commands from the job summary.

Before the first release, note:

- Anyone with write access to a repository can publish its packages: trusted publishing checks the name of the workflow file, not who edits it.
- Publish the first version of a package by hand as `0.0.0` (or, for a name that was unpublished, the next patch version after its highest old one), never as a real release version. The workflow skips a version that is already published.
- `publishConfig` may hold only `access`. Overrides such as `main`, `exports` and `bin` are not supported.
- Private npm or Git dependencies are not supported in releases.
- A runner that needs a proxy to reach npm cannot publish.

If a release run fails for a passing reason, re-run the failed jobs within 7 days; after that, re-run all jobs. If npm refuses a version as published before but does not show it, run the job again in a few minutes; if it still fails, release a higher version. If the tagged files are wrong, fix them and release the next version: a `v*` tag cannot be moved or deleted. A wrong version tag on `main` counts as a release, and only lifting the tag ruleset removes it. A mistyped high dev tag on `dev` likewise keeps lower dev releases on `previous-dev` until the tag ruleset is lifted and the tag removed.

Nothing is published to crates.io.

## Upgrading to 0.2

For a project that adopted an earlier release.

A project with its own `.github/workflows/release.yml` gets a conflict on `sync`, and nothing is written. Compare your file with the managed one that the diff shows, then choose:

- **Use the managed file.** Make sure each package's trusted publisher fits it: it must name `release.yml`, and the managed workflow uses no GitHub environment.
- **Keep your file.** Add `.github/workflows/release.yml` to `unmanaged` in `.baseline.json`, commit that on a work branch and run `sync --in-place`. None of the release checks then apply.

Use `--force` only after deciding on the managed file; it also overwrites every other conflicting file.

1. Run `sync` with `--no-commit`, because the checks can fail until the next steps are done:

   ```sh
   node scripts/baseline.mjs sync ../my-project --no-commit
   ```

2. In the worktree it prints:
   - Replace any remaining seeded `TODO:` lines in `README.md` and `AGENTS.md`.
   - Make the versions equal: every publishable `package.json`, the root `package.json` if it has a version, and every Cargo workspace member.
   - In every publishable `package.json`: remove `publishConfig` keys other than `access`, make `repository` name exactly this repository, and drop runtime dependencies on private workspace packages.
   - Add the release badge to `README.md` by hand; an existing README is not changed:

     ```markdown
     [![Release](https://github.com/<owner>/<repo>/actions/workflows/release.yml/badge.svg?event=push)](https://github.com/<owner>/<repo>/actions/workflows/release.yml)
     ```

   - Optional: declare extra Rust targets or components in `rust-toolchain.toml`.
3. Stage your edits by name, then check, commit and merge with the printed commands.
4. Run [`gate`](#gate) before the first tag.

## New repository

1. Create the GitHub repository (private by default) and clone it.
2. Run the official generator (`yarn init`, Nx or `cargo new`).
3. Run [`init`](#init), then commit and push `main`, including the CI files.
4. Create `dev` from `main` and push it.
5. Apply the repository settings, then set any description and topics reported as `advice`:

   ```sh
   node scripts/baseline.mjs settings owner/my-project --apply
   ```

6. Do the [project setup](#project-setup) steps.

## Project setup

After `init`, and for hooks in every new clone:

1. Enable the git hooks, once per clone (its worktrees share the setting):

   ```sh
   git config core.hooksPath .githooks
   ```

2. If you use the JetBrains Junie IDE plugin, set its guidelines path to `AGENTS.md`, once per project. Its default is `.junie/guidelines.md`.

Yarn on Windows writes a new `yarn.lock` with CRLF line endings, which the checks reject. Convert it to LF once, in Git Bash:

```sh
tr -d '\r' <yarn.lock >yarn.lock.tmp && mv yarn.lock.tmp yarn.lock
```

## Development

Enable the hooks in your clone of baseline:

```sh
git config core.hooksPath .githooks
```

Run the checks, which are the same ones CI and the `pre-push` hook run:

```sh
sh scripts/check.sh
```

Change shared files in `shared/`, then update the matching root copy or block. The checks fail when they differ.

## License

[MIT](LICENSE)
