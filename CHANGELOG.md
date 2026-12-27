# Changelog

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

