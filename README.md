# baseline

Shared files, git hooks and agent instructions for all of my repositories.

[![Dev checks](https://github.com/PhillipAWells/baseline/actions/workflows/ci.yml/badge.svg?branch=dev)](https://github.com/PhillipAWells/baseline/actions/workflows/ci.yml?query=branch%3Adev)
[![Release](https://github.com/PhillipAWells/baseline/actions/workflows/release.yml/badge.svg)](https://github.com/PhillipAWells/baseline/actions/workflows/release.yml)
[![GitHub release](https://img.shields.io/github/v/release/PhillipAWells/baseline)](https://github.com/PhillipAWells/baseline/releases/latest)
[![License](https://img.shields.io/github/license/PhillipAWells/baseline)](LICENSE)
[![GitHub Sponsors](https://img.shields.io/github/sponsors/PhillipAWells)](https://github.com/sponsors/PhillipAWells)

## Status

Available now:

- The `init`, `sync` and `status` commands, which apply the shared files to a project and detect hand edits and outdated copies.
- The shared check scripts, `pre-push` hook and agent instruction files that those commands write.

Planned, not built yet:

- A weekly drift workflow for projects.
- Reusable CI and release workflows.
- The release publish gate.
- The `fleet` command, which reports on all repositories.
- The `settings` command, which applies repository settings.

[SPEC.md](SPEC.md) defines the behaviour of what exists and records the planned design.

## Prerequisites

- Node 22 or later.
- Git. On Windows, Git Bash provides the POSIX shell used by the check scripts and hooks.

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
```

The commands read the shared files from release tags (`vX.Y.Z`), not from the working tree of the baseline checkout. Without a release tag they exit with code 2.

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

### Exit codes

| Code | Meaning | Commands |
| --- | --- | --- |
| 0 | Success; for `status`, current | all |
| 1 | Operation failed: conflict, failed check, Git failure or unexpected error | all |
| 2 | Usage error, invalid config, manifest or lock, or no release tag | all |
| 3 | Behind | `status` |
| 4 | Modified or stale (takes priority over behind) | `status` |
| 5 | Not adopted | `status` |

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
