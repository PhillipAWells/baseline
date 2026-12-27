# baseline

Shared files, hooks and reusable CI workflows for all of my repositories.

[![Dev checks](https://github.com/PhillipAWells/baseline/actions/workflows/ci.yml/badge.svg?branch=dev)](https://github.com/PhillipAWells/baseline/actions/workflows/ci.yml?query=branch%3Adev)
[![Release](https://github.com/PhillipAWells/baseline/actions/workflows/release.yml/badge.svg)](https://github.com/PhillipAWells/baseline/actions/workflows/release.yml)
[![GitHub release](https://img.shields.io/github/v/release/PhillipAWells/baseline)](https://github.com/PhillipAWells/baseline/releases/latest)
[![License](https://img.shields.io/github/license/PhillipAWells/baseline)](LICENSE)
[![GitHub Sponsors](https://img.shields.io/github/sponsors/PhillipAWells)](https://github.com/sponsors/PhillipAWells)

## Status

Only the repository's own foundation exists so far. The sync script, the drift check and the reusable CI workflows are **not built yet**, so nothing here can be applied to other repositories automatically.

## Installation

```sh
git clone https://github.com/PhillipAWells/baseline.git
cd baseline
git config core.hooksPath .githooks
```

The last command is a one-time setup step per clone; its worktrees share it.

## Usage

Run the checks, which are the same ones CI and the `pre-push` hook run:

```sh
sh scripts/check.sh
```

It needs only a POSIX shell, standard Unix tools and Git (Git Bash on Windows).

## License

[MIT](LICENSE)
