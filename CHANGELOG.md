# Changelog

## 0.2.1 - 2026-12-29

### Features

- Allow a declared Apache-2.0 package in a public repo

## 0.2.0 - 2026-12-28

### Features

- **BREAKING:** Fail checks on unfilled placeholders and add package discovery
- Report old and new values in settings
- **ci:** Run Rust checks once in mixed projects and cache builds
- **BREAKING:** Require one version across all packages of a project
- Detect renamed repositories and add sync --repo and --no-commit
- Add release verification, version stamping and packing
- Add publish, GitHub release and cleanup steps
- Add the publish gate command
- **BREAKING:** Add the release workflow to every project
- **ci:** Add the reusable project release workflow

### Bug Fixes

- Omit the memory workspace line from public projects
- Share the publish checks and count only release tags on main
- Keep Git's repository variables from the pre-push checks
- Compare paths by their real spelling and log the manifest check

### Documentation

- Fast-forward dev after a release
- Specify project releases and the publish gate
- Document releases and the first-commit exception
- Document releases and the publish gate

## 0.1.1 - 2026-12-27

### Features

- Add a wrapper for the GitHub CLI
- Detect outdated Git tag dependencies
- Manage CI, maintenance and Dependabot files in projects
- Check and apply GitHub repository settings
- Report project drift in a maintenance issue
- Add the fleet and settings commands

### Bug Fixes

- Fail a maintenance dry run when the report has an error

### Documentation

- **spec:** Define the iteration 2 contract
- Describe the settings and fleet commands and the CI workflows
- Define versioning before 1.0

## 0.1.0 - 2026-12-27

### Features

- Add shared files, seeds and templates
- **sync:** Add the sync core library
- **cli:** Add the init, sync and status commands

### Bug Fixes

- **shared:** Keep .env.example tracked and list dev dependency bumps
- **cli:** Refuse symbolic links in managed paths

### Documentation

- Specify the sync tool and declare the managed files
- Document the commands and project setup

