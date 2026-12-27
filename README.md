# baseline

Shared files, git hooks, agent instructions and CI workflows for all of my repositories.

[![Dev checks](https://github.com/PhillipAWells/baseline/actions/workflows/ci.yml/badge.svg?branch=dev)](https://github.com/PhillipAWells/baseline/actions/workflows/ci.yml?query=branch%3Adev)
[![Release](https://github.com/PhillipAWells/baseline/actions/workflows/release.yml/badge.svg)](https://github.com/PhillipAWells/baseline/actions/workflows/release.yml)
[![GitHub release](https://img.shields.io/github/v/release/PhillipAWells/baseline)](https://github.com/PhillipAWells/baseline/releases/latest)
[![License](https://img.shields.io/github/license/PhillipAWells/baseline)](LICENSE)
[![GitHub Sponsors](https://img.shields.io/github/sponsors/PhillipAWells)](https://github.com/sponsors/PhillipAWells)

## Status

Available now:

- The `init`, `sync` and `status` commands, which apply the shared files to a project and detect hand edits and outdated copies.
- The shared check scripts, `pre-push` hook and agent instruction files that those commands write.
- Reusable checks and drift workflows, and the [CI and drift files](#ci-and-drift-files) that call them. Projects receive these files from releases after `v0.1.0`.
- The `settings` command, which checks and applies GitHub repository settings.
- The `fleet` command, which reports on all repositories of an owner.

Planned, not built yet:

- Reusable release workflows and cleanup of dev releases.
- The release publish gate.

[SPEC.md](SPEC.md) defines the behaviour of what exists and records the planned design.

## Prerequisites

- Node 22 or later.
- Git. On Windows, Git Bash provides the POSIX shell used by the check scripts and hooks.
- For `settings` and `fleet`: the [GitHub CLI](https://cli.github.com) (`gh`), logged in.

There are no npm dependencies to install.

## Installation

```sh
git clone https://github.com/PhillipAWells/baseline.git
cd baseline
```

## Usage

Run the commands from the baseline checkout. `<project-path>` is the project to work on; for `init` and `sync` it must be the root of a Git working tree.

```sh
node scripts/baseline.mjs <init|sync|status> <project-path> [options]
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

### init

Adopts baseline in a project.

```sh
node scripts/baseline.mjs init ../my-project --type node --visibility public
```

| Option | Effect |
| --- | --- |
| `--visibility public\|private` | Required, unless the project already has `.baseline.json` |
| `--type node\|rust` | Project type; repeat for both, omit for neither |
| `--repo <owner/name>` | GitHub repository; defaults to the one in the `origin` URL |
| `--unmanaged <path>` | A file the project keeps for itself; may repeat |
| `--to vX.Y.Z` | Release to apply (default: the latest) |
| `--force` | Overwrite or delete conflicting files |

`init` writes the shared files, `.baseline.json` and `baseline.lock`. It does not commit. Afterwards, do the [setup steps](#project-setup).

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

By default, `sync` needs a local `dev` branch. It creates the branch `feature/baseline-<version>` in a new worktree, by default under `.worktrees` beside the main worktree. It then writes the files, runs the project's `scripts/check.sh` and commits. It does not merge or push; it prints the commands to finish.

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
| `not-adopted` | `.baseline.json` or `baseline.lock` is missing |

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

Without `--json`, only items that are not `ok` are printed.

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
| `behind`, `modified`, `stale` | As in [`status`](#status) |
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
| 0 | Success; for `status`, current; for `settings` and `fleet`, nothing to report | all |
| 1 | Operation failed: conflict, failed check, Git or `gh` failure, a `refused` or `skipped` setting, a repository `fleet` could not inspect, or an unexpected error | all |
| 2 | Usage error; invalid config, manifest, lock or settings file; no release tag | all |
| 3 | Behind | `status` |
| 4 | Modified or stale (takes priority over behind) | `status` |
| 4 | Differences or findings | `settings`, `fleet` |
| 5 | Not adopted | `status` |

## CI and drift files

`init` and `sync` write these files. They are owned by baseline, so do not edit them.

| File in the project | Does |
| --- | --- |
| `.github/workflows/ci.yml` | Runs `sh scripts/check.sh` on pushes to `dev`, pull requests to `dev` or `main`, and on demand. Node projects are checked on Node 22, 24 and 26. |
| `.github/workflows/maintenance.yml` | Weekly and on demand: opens, updates or closes a `Baseline drift` issue (behind, edited or stale files, outdated Cargo Git tags) |
| `.github/dependabot.yml` | Weekly grouped updates against `dev` for GitHub Actions, plus npm or Cargo by project type |

The workflows call reusable workflows in this repository, pinned to the commit of the release. Only `sync` changes the pin.

Scheduled workflows run only from the default branch, and GitHub disables them in public repositories after 60 days without activity. `fleet` reports this, and `--enable-schedules` turns them back on.

### A project with its own `ci.yml`

A file that already exists at one of these paths and differs is a conflict: `init` or `sync` prints a diff and writes nothing. Either:

- Replace it with the baseline file: run the command again with `--force`. This also overwrites every other conflicting file, so read all the diffs first.
- Keep it: add its path to `unmanaged`. With `init`, pass `--unmanaged .github/workflows/ci.yml`. In an adopted project, add the path to `unmanaged` in `.baseline.json`, commit that on a work branch and run `sync --in-place`.

Keep your own `ci.yml` when the project needs something the shared one does not offer, such as another runner or system packages. You then maintain its workflow pin yourself.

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
