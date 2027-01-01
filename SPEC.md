# baseline specification

`baseline` is the single source of the files, git hooks, agent instructions and reusable CI workflows shared by the maintainer's repositories. A command-line tool copies or renders the shared files into a project and records what it wrote, so that hand edits and outdated copies are detected.

This repository is public. It must never contain private information, private repository names, email addresses or machine-specific paths.

| Part | Iteration | Status |
| --- | --- | --- |
| Shared files, `init`, `sync`, `status`, hand-edit checks | 1 | Released in `v0.1.0` (sections 1 to 14) |
| CI and maintenance workflows, Dependabot, repository settings, `fleet` | 2 | Released in `v0.1.1` (sections 10, 11 and 15) |
| Release workflows, publish gate, cleanup, pilot fixes | 3 | Released in `v0.2.0` (sections 10 to 16) |

This document describes `v0.2.1`.

## 1. Requirements and layout

- Node 22 or later and Git. No npm dependencies anywhere in the tool or the shared scripts.
- Git repositories use the SHA-1 object format.
- All synced files are UTF-8 text.
- The tool runs on Windows and Linux. Hooks and check scripts are POSIX `sh` (Git Bash on Windows).
- All paths in `manifest.json` (`dest`, `source`), `.baseline.json` (`unmanaged`) and `baseline.lock` are repository-relative with forward slashes: no leading `/` or drive letter, no backslash, and no empty, `.` or `..` segment. Any other path is invalid (exit 2).

```text
manifest.json              what is synced, from where, to where
shared/common/             files for every project
shared/node/, shared/rust/ files for one project type
shared/templates/          rendered files
shared/seed/               files created once
scripts/baseline.mjs       command-line entry point
scripts/lib/*.mjs          library and command modules
scripts/maintenance.mjs    entry point of the maintenance workflow
scripts/release.mjs        entry point of the release workflow
scripts/node-schedule.mjs  checks the tested Node versions against the release schedule
settings.json              desired GitHub repository settings
test/*.test.mjs            tests (node --test)
test/fixtures/             sample projects for the reusable workflows (no JavaScript files)
.github/workflows/         this repository's workflows and the reusable ones
```

Source files avoid names that Git, editors or agents act on inside this repository: `gitignore`, `gitattributes` and `editorconfig` have no leading dot, and agent instruction sources are not named `AGENTS.md`, `CLAUDE.md` or `GEMINI.md`.

## 2. Versioning and distribution

- baseline is released with semantic version tags `vX.Y.Z`. Dev tags `vX.Y.Z-dev.N` are never synced.
  - A breaking change is one where a project must act (new config value, removed file, changed workflow input).
  - While the major version is `0` (early alpha or beta development), in `0.x.y`, `x` increments for breaking changes and `y` for additive changes (new files or features) and fixes.
  - From `v1.0.0`, MAJOR increments for breaking changes, MINOR for new files or features and PATCH for fixes.
- The first release is `v0.1.0`. `v1.0.0` follows after a pilot project has published successfully.
- The tool reads `manifest.json` and all source files from the Git objects of the release tag, never from the working tree. The state of the local checkout does not affect what is written.
- Projects record the version and the commit SHA. Caller workflows pin the reusable workflows to that SHA.
- Rulesets on this repository block updating and deleting `v*` tags (section 15.5). This repository controls every project's publish pipeline, so it is the main supply-chain risk.

## 3. File categories

| Category | In the lock | Behaviour |
| --- | --- | --- |
| `verbatim` | yes | Copied unchanged. A hand edit is drift. |
| `block` | yes | Only a marked block inside the file is owned. Lines outside it belong to the project. |
| `template` | yes | Rendered from `.baseline.json` and the release. A hand edit is drift. |
| `seed` | no | Rendered and created only when the file is missing. Owned by the project afterwards. |
| (not listed) | no | Never written: source code, `package.json`, `Cargo.toml`, `rust-toolchain.toml`, TypeScript and Nx config, lockfiles, `scripts/check.project.sh`, `scripts/check.env`. |

A path may have both a `seed` entry and `block` entries: the seed gives the initial file, and the block is owned.

Project manifests are created by the official generators (`yarn init`, Nx, `cargo new`). Check scripts assert the required fields.

## 4. `manifest.json`

```json
{
  "schema": 1,
  "files": [
    { "dest": ".gitignore", "category": "block", "source": "shared/node/gitignore", "type": "node" }
  ]
}
```

| Field | Required | Values |
| --- | --- | --- |
| `dest` | yes | Path in the project |
| `category` | yes | `verbatim`, `block`, `template`, `seed` |
| `source` | yes | Path in this repository |
| `type` | no | `node`, `rust` (selected when the project has that type) or `none` (selected when `types` is empty) |
| `visibility` | no | `public`, `private` |
| `executable` | no | boolean, default `false` |

- An entry without `type` or `visibility` always matches that dimension.
- After filtering, several `block` or `template` entries with the same `dest` are concatenated in manifest order. `verbatim` and `seed` allow exactly one.
- Entries sharing a `dest` share a `category`, except that one `seed` may accompany `block` entries. The result is then a `block` file.
- `executable` is true if any entry of the `dest` sets it.
- Each source is converted to LF and given a trailing newline before concatenation.
- Unknown keys, unknown values, a missing required field or an unsupported `schema` are errors (exit 2). The message for an unsupported `schema` says to update the baseline checkout.

## 5. `.baseline.json`

Owned by the project, at its root.

```json
{
  "repo": "owner/name",
  "types": ["node"],
  "visibility": "public",
  "unmanaged": []
}
```

| Field | Required | Rules |
| --- | --- | --- |
| `repo` | yes | GitHub slug matching `^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$` |
| `types` | yes | Array without duplicates, values `node` and `rust`, may be empty |
| `visibility` | yes | `public` or `private` |
| `unmanaged` | no (default `[]`) | `dest` paths the project takes over |
| `licenses` | no (default `{}`) | Object mapping a workspace package directory (repository-relative, forward slashes) to the licence of that package instead of `MIT`. The only value is `Apache-2.0`. A non-empty object needs `visibility` `public` |

Unknown keys are errors. Every error names the field. Serialized with 2-space indentation, a trailing newline, and the key order shown, then `licenses` when it is not empty. No option sets `licenses`; it is edited by hand, and changing it does not need `sync`.

An `unmanaged` path is not written, seeded, locked or checked against the lock. After changing `types`, `visibility` or `unmanaged`, run `sync`; until then `status` reports the project as stale.

## 6. `baseline.lock` and hashing

Generated, at the project root.

```text
# Generated by baseline. Do not edit.
version v0.1.0
commit 0123456789abcdef0123456789abcdef01234567
1f7a7a472abf3dd9643fd615f6da379c4acb3e3a verbatim .editorconfig
9daeafb9864cf43055ae93beb0afd6c7d144bfa4 block .gitignore
```

- LF endings. Lines starting with `#` and blank lines are ignored.
- `version` and `commit` appear exactly once, before the first entry.
- Entry: `^[0-9a-f]{40} (verbatim|block|template) (.+)$`. The path is the rest of the line.
- Entries are sorted by path (code-unit order). `seed` and `unmanaged` paths are not listed.
- A path listed twice, or one that is not repository-relative (section 1), makes the lock invalid (exit 2).

**Hash:** the Git blob ID of the content with every CR byte removed. The content is the whole file, or for `block` the block including both marker lines, each ending in LF. The two implementations must agree:

```sh
# verbatim and template
tr -d '\r' <"$path" | git hash-object --stdin
# block ($begin and $end are the marker lines of section 7)
tr -d '\r' <"$path" |
  awk -v b="$begin" -v e="$end" '$0==b{f=1} f{print} $0==e{f=0}' |
  git hash-object --stdin
```

In Node: SHA-1 of `blob <byte length>\0` followed by the bytes.

## 7. Managed blocks

The marker lines depend on the file name:

| File | Begin | End |
| --- | --- | --- |
| `*.md` | `<!-- >>> baseline -->` | `<!-- <<< baseline -->` |
| any other | `# >>> baseline` | `# <<< baseline` |

- Marker lines match exactly, after removing CR.
- A file has no markers, or exactly one begin marker followed later by exactly one end marker. Anything else is malformed.
- A file without markers gets the block prepended, followed by a blank line and the existing content. This is not an overwrite.
- A file with markers has the block replaced in place. A missing file with a seed starts from the seed, which contains an empty marker pair where the block belongs.
- Lines outside the block are preserved; written files use LF.
- Removing a block leaves the other lines. If only whitespace remains, the file is deleted.

## 8. Placeholders

`template` and `seed` sources are rendered; `verbatim` and `block` sources are not. A placeholder is `@@name@@`, matching `@@([a-z_]+)@@`. This does not collide with GitHub `${{ }}` expressions.

| Placeholder | Value | Allowed in |
| --- | --- | --- |
| `@@repo@@` | `.baseline.json` `repo` | template, seed |
| `@@owner@@`, `@@name@@` | The two halves of `repo` | template, seed |
| `@@version@@`, `@@commit@@` | Release tag and its commit | template, seed |
| `@@year@@` | Current UTC year | seed only (it would make templates stale each year) |

An unknown or unavailable placeholder is an error (exit 2).

## 9. Agent instructions

Projects must work with several coding agents. These rules apply to every project.

1. `AGENTS.md` at the root is the canonical, agent-neutral instruction file. All instructions go there.
2. `CLAUDE.md` and `GEMINI.md` hold the managed block `@AGENTS.md`, plus only lines specific to that agent.
3. `AGENTS.md` contains only direct instructions that are needed in most sessions: current state, imperative, short. No history, rationale, decisions, status or changelog.
4. `AGENTS.md` imports and inlines no documentation. It names a path and when to read it (for example: read `docs/CONVENTIONS.md` before releasing). Rationale lives in `SPEC.md` or `docs/`, history in `CHANGELOG.md` and Git.
5. Any `@` name in `AGENTS.md` is inside backticks, so that no agent treats it as an import.
6. Size budget: the whole file is at most **150 lines and 8192 bytes** (CR removed). The managed block, with all type fragments and markers, is at most **60 lines and 3072 bytes**.
7. No `.github/copilot-instructions.md`, `.cursor/rules` or `.junie/` instruction files. `.junie/AGENTS.md` must not exist, because Junie would read it instead of the root file.
8. The JetBrains Junie IDE plugin defaults to `.junie/guidelines.md`. The user sets its guidelines path to `AGENTS.md` once per project.

Shared rules that are always needed are the managed block of `AGENTS.md`. Procedures and detail are in `docs/CONVENTIONS.md`, read on demand. A rule is written in one of the two, not both. This matters because only some agents read files above the repository, so a rule kept outside the repository does not reach all of them.

The budget leaves room for Claude's guidance of about 200 lines and Codex's 32 KiB total.

| Agent | What it reads |
| --- | --- |
| JetBrains Junie CLI | `.junie/AGENTS.md`, else root `AGENTS.md`, else legacy `.junie/guidelines.md` |
| JetBrains Junie IDE plugin | `.junie/guidelines.md` by default; path configurable |
| JetBrains Air | The files of the agent it runs, including `CLAUDE.md`, `.claude/` and `AGENTS.md` |
| Claude Code | `CLAUDE.md` with `@` imports; `AGENTS.md` natively only from 2.1.277 and when no `CLAUDE.md` exists up the tree |
| OpenAI Codex | `AGENTS.md`, 32 KiB total; no documented `@` import |
| GitHub Copilot | `AGENTS.md` (cloud agent and VS Code chat; JetBrains support partial) |
| Gemini CLI | `GEMINI.md`; not `AGENTS.md` by default |
| Cursor | `AGENTS.md` (unverified) |

Source: vendor documentation, checked 2026-12-27. Cursor behaviour is from forum posts only. Junie and Air nesting, import and size-limit behaviour are unverified.

## 10. Command line

```text
node scripts/baseline.mjs <init|sync|status|gate> <project-path> [options]
node scripts/baseline.mjs settings <owner/repo> [options]
node scripts/baseline.mjs fleet [options]
```

Options for all commands: `--source <dir>` (baseline repository, default the one containing the script), `--no-fetch`, `--help`. `gate` accepts `--source` and `--no-fetch` and ignores them.

`init`, `sync`, `status` and `fleet` need a release. Unless `--no-fetch` is given, they fetch tags in the source repository when it has an `origin` remote; a failed fetch prints a warning and continues. The latest version is the highest tag matching `^v\d+\.\d+\.\d+$`. No such tag is an error (exit 2).

Errors print `baseline: <message>` to stderr.

| Exit code | Meaning |
| --- | --- |
| 0 | Success; for `status`, current; for `settings` and `fleet`, nothing to report; for `gate`, every publishable package exists |
| 1 | Operation failed: conflict, failed check, Git, `gh` or `npm` failure, refused setting, missing package (`gate`), unexpected error |
| 2 | Usage error, or invalid config, manifest, lock or settings file |
| 3 | `status`: behind |
| 4 | Drift. `status`: modified or stale (wins over behind); `settings`: differences; `fleet`: findings |
| 5 | `status`: not adopted |

### 10.1 Change rules (used by `init` and `sync`)

For each path that is in the new release's output or in the current lock, with `current` = hash of the project's file or block (absent if there is none), `old` = lock hash, `new` = release hash:

| Condition | Result |
| --- | --- |
| Path is `unmanaged` | Leave the file; not in the new lock |
| `current` equals `new` | Nothing to write |
| `current` absent, `new` present | Create the file, or prepend the block |
| `current` absent, `new` absent | Nothing |
| `current` equals `old` | Update, or delete when `new` is absent |
| Otherwise | **Conflict**: the file was hand-edited or existed before adoption |

A malformed block counts as a conflict. A malformed block in a file that the release removes (`new` absent) is refused: nothing is written and the exit code is 1, **also with `--force`**, because deleting the file would lose the project's own lines. The user repairs or deletes it by hand. A `seed`-only file is created when missing and never conflicts.

Without `--force`, any conflict means nothing is written, each conflicting path is printed with a unified diff (`git diff --no-index`) and the exit code is 1. With `--force`, all other conflicts are overwritten or deleted. Repairing a malformed block with `--force` replaces the whole file (from its seed, if any).

**Symbolic links.** A managed path is every path of the new release's output or the current lock that is not `unmanaged`, plus `.baseline.json` and `baseline.lock`. If a managed path, or a directory above it inside the project, is a symbolic link on disk (including a Windows junction) or is tracked with mode `120000`, nothing is written, the paths are printed and the exit code is 1, **also with `--force`**, because writing would reach the link target. This is checked before any conflict diff, so a target's content is not printed. `sync` skips the check when it ends early as already current, since it writes nothing then.

After writing, every `executable` file gets the executable bit: `git add --chmod=+x -- <path>`, plus a filesystem `chmod 755` outside Windows.

### 10.2 `init`

```text
init <path> [--repo <owner/name>] [--type node|rust]... [--visibility public|private]
     [--unmanaged <path>]... [--to vX.Y.Z] [--force]
```

- `<path>` must be the root of a Git working tree (exit 2 otherwise).
- `--to` must name an existing release tag (exit 2 otherwise); this also applies to `sync`.
- With only `baseline.lock`, it is used as the current lock of section 10.1.
- With both `.baseline.json` and `baseline.lock` present, it exits 2 and says to use `sync`.
- With only `.baseline.json`, that config is used and the config options are rejected.
- Otherwise `--visibility` is required, `--type` may repeat (default none), and `--repo` defaults to the slug of a GitHub `origin`: `https://github.com/o/n`, `ssh://git@github.com/o/n` or `git@github.com:o/n`, each with or without `.git`. Credentials in the URL are ignored and never printed.
- Writes the files, `.baseline.json` and `baseline.lock`. It does not commit, and stages only executable files (at present `.githooks/pre-push`, which is how Git records the executable bit on Windows). Everything else is left unstaged.
- Prints the staged paths and the steps left to the user: `git config core.hooksPath .githooks`, and the Junie IDE guidelines path.

When adopting a project with an existing `CLAUDE.md`, move its agent-neutral instructions into `AGENTS.md` by hand.

### 10.3 `sync`

```text
sync <path> [--to vX.Y.Z] [--force] [--in-place] [--worktree-root <dir>]
     [--repo <owner/name>] [--no-commit]
```

- `<path>` must be the root of a Git working tree. Requires an adopted project (exit 2 otherwise). `--to` may name an older version to roll back.
- `--repo` changes `repo` in `.baseline.json` (after a repository rename or transfer), renders the templates with it and stages `.baseline.json`. The value is validated as in section 5. When it differs from the current `repo`, the run does not end early as already current. It applies the target release, so without `--to` it also updates to the latest one.
- Without `--repo`, a renamed project (section 10.4) gets the `renamed:` line, whether or not `sync` applies a version. The exit code is unchanged.
- `--no-commit` writes and stages the changes, then stops: no `scripts/check.sh`, no commit. It keeps the worktree and prints its path and the commands to finish. Use it when the change needs edits by hand in the same commit, such as `repository.url` in `package.json` after a rename.
- Default mode:
  1. Fetch `origin` in the project unless `--no-fetch`; a failed fetch prints a warning and continues. A local `dev` branch is required, and if `origin/dev` exists and is not an ancestor of `dev`, exit 1.
  2. Create branch `feature/baseline-<version>` from `dev` in a worktree at `<root>/<main worktree directory name>/feature/baseline-<version>`. `<root>` defaults to `.worktrees` beside the main worktree. An existing branch or path is an error.
- `--in-place`: use the working tree at `<path>`. It must be clean, on a branch other than `main` or `dev`. `--worktree-root` cannot be combined with it (exit 2).
- If the lock version equals the target version and `status` reports no state, or applying produces no change, remove the worktree and branch created by this run and exit 0. A target older than the lock version is applied, not treated as current.
- On conflict, remove the worktree and branch created by this run and exit 1.
- Otherwise write the files and lock, stage the changed paths by name, run `sh scripts/check.sh` in that tree, then commit `chore(baseline): sync <version>`. If the check fails, leave the tree uncommitted, print its path and exit 1. Hooks are never skipped.
- Print the commands to merge into `dev` and remove the worktree and branch. `sync` does not merge or push.
- On Windows, when `sh` is not on `PATH`, use the shell shipped with Git (located from `git --exec-path`).

### 10.4 `status`

```text
status <path> [--json]
```

Reads the working tree and changes nothing in the project.

| State | Meaning |
| --- | --- |
| `not-adopted` | `.baseline.json` or `baseline.lock` is missing |
| `modified` | A locked file or block is missing, malformed or differs from its lock hash |
| `stale` | The lock differs from what its commit and the current config produce, its commit is unknown, or the tag `version` no longer points at `commit` |
| `behind` | Lock version is lower than the latest release |
| `renamed` | `origin` is a GitHub repository other than `repo` in `.baseline.json`, ignoring case |

`renamed` has exit code 4, and in text mode the line `renamed: .baseline.json has <repo>, origin is <slug>; run sync --repo <slug>`. A project without `origin`, or whose `origin` is not a GitHub URL in one of the forms of section 10.2, is never `renamed`. A checkout whose `origin` still has the old URL is not detected; `fleet` and the maintenance workflow clone by the new name and do detect it.

No state means current. `unmanaged` paths are listed for information and do not affect the exit code.

`--json` prints exactly these keys:

```json
{ "version": "v0.1.0", "latest": "v0.2.0", "states": ["behind"], "modified": [], "stale": [], "unmanaged": [] }
```

`version` is `null` when not adopted. For a tag mismatch or unknown commit, `stale` is `["baseline.lock"]`. A renamed project has `renamed` in `states`; the two slugs are not in the JSON.

### 10.5 `settings`

```text
settings <owner/repo> [--apply] [--json]
```

Compares a GitHub repository with `settings.json` (section 15.5), using the `gh` login of the person running it. Without `--apply` it changes nothing. `--apply` applies the differences, reads the settings again and reports what GitHub accepted.

Each item is `{ key, status, expected, actual, reason }`. With `--apply` it also has `previous`, the value read before anything was changed. A ruleset item that is not `ok` also has `fields`: which of `target`, `enforcement`, `bypass_actors`, `conditions` and `rules` differ, compared in normalized form; for `applied`, the fields the run changed. A ruleset that does not exist lists all five. One that could not be read has an empty `fields`, and only its `reason` explains it. `previous` is `null` when the value could not be read or the ruleset did not exist.

| Status | Meaning | Exit |
| --- | --- | --- |
| `ok` | Matches | 0 |
| `applied` | Changed by this run and confirmed | 0 |
| `differs` | Does not match (check mode) | 4 |
| `unknown` | GitHub did not return the value (check mode) | 4 |
| `refused` | GitHub rejected the change or it did not take effect; `reason` says why | 1 |
| `skipped` | Deliberately not applied because a precondition is missing; `reason` says which | 1 |
| `advice` | Must be set by hand (empty description or topics) | 0 |

The exit code is the highest-priority one present: 1, then 4, then 0. Items that do not apply to the repository are not listed. `--json` prints `{ "repo": "owner/name", "items": [...] }`. Otherwise there is one line per item that is not `ok`:

```text
differs: repository.allow_squash_merge: expected false, actual true
applied: repository.allow_squash_merge: true -> false
differs: rulesets.baseline: protect main and dev: rules: expected [...], actual [...]
```

Lists and objects are printed as JSON, and a value that could not be read as `unknown`. A ruleset has one part per entry of `fields` (`<field>: expected <value>, actual <value>`, or `<field>: <previous> -> <actual>` when applied). One that does not exist says `does not exist`, one that the run created says `does not exist -> created`, and an unreadable one prints only the reason. When every item is `ok` or `advice`, the line `all settings match: <owner/repo>` is printed (after any `advice` lines).

### 10.6 `fleet`

```text
fleet [--owner <login>] [--exclude <owner/repo>]... [--enable-schedules] [--json]
```

Reports every repository of an owner. It runs only on the maintainer's machine: with `GITHUB_ACTIONS=true` it exits 2, because its output names private repositories. It never runs code from a repository it inspects.

- `--owner` defaults to the `gh` login. Repositories: `gh repo list <owner> --no-archived --source --limit 1000` (no forks). The baseline source repository (slug of its `origin`) and `--exclude` entries are skipped.
- Each repository is cloned into a temporary directory with `gh repo clone <slug> <dir> -- --quiet --depth 1 --branch dev --config core.hooksPath=/dev/null` and removed afterwards. Without a `dev` branch, the default branch is cloned, with the same `--config`, and `no-dev-branch` is reported. The `--config` option keeps hooks of an inspected repository from running: a relative global `core.hooksPath` would otherwise resolve inside the clone.
- The clone is inspected with `inspect` (section 11).
- For adopted repositories only: the settings are checked, and the workflows are read with `gh api repos/<slug>/actions/workflows`.

| State | Meaning | Affects exit |
| --- | --- | --- |
| `behind`, `modified`, `stale`, `renamed` | As in `status` | yes |
| `outdated-dependencies` | A pinned Git tag has a newer release | yes |
| `settings` | A settings item is `differs` or `unknown` | yes |
| `schedule-missing` | No `.github/workflows/maintenance.yml` on the default branch, and the path is not `unmanaged` | yes |
| `schedule-disabled` | That workflow is not `active` | yes |
| `no-dev-branch` | No `dev` branch | yes |
| `not-adopted`, `empty` | Not a baseline project, or no commits | no |
| `error` | The repository could not be inspected; the others still are | exit 1 |

No state means current. `--enable-schedules` runs `gh workflow enable maintenance.yml -R <slug>` where the state is `disabled_inactivity`, never where it was disabled by hand. Exit: 1 if any `error`, else 4 if any state that affects the exit, else 0. `--json` prints `[{ "repo", "version", "states", "details" }]`, where `details` is a list of strings. A `renamed` repository has the `renamed:` line of section 10.4 among its details.

### 10.7 `gate`

```text
gate <path>
```

The publish gate, run before any release or dev release tag, on the maintainer's machine with the local `npm` login. It publishes, configures and tags nothing.

1. Read `.baseline.json`; a missing or invalid one is an error (exit 2). With the type `node`, read the packages (`shared/node/scripts/packages.mjs`); a discovery problem is an error (exit 2). With no publishable package, print `no npm packages to publish` and exit 0 without running `npm`.
2. Every publishable name must match `^@pawells/[a-z0-9._-]+$` (exit 2). All names are checked before `npm` runs.
3. For a private project only, `npm whoami` must succeed (exit 1), because a private package is invisible without a login.
4. Warn on standard error when `.github/workflows/release.yml` is missing, and when `npm` is older than 11.15 or its version cannot be read. Warnings do not change the exit code.
5. Run `npm view <name> name` for each package.
   - **Exists:** print the two commands for the maintainer to run:

     ```sh
     npm trust github <name> --repo <repo> --file release.yml --allow-publish
     npm trust list <name>
     ```

     A package has one trusted publisher ([docs](https://docs.npmjs.com/cli/v11/commands/npm-trust)), so also print that one naming another repository or file is replaced: `npm trust revoke <name> --id <id>`, then `npm trust github` again. When the `repository.url` of the published package names a GitHub repository other than `repo` (ignoring case), print a warning with both.
   - **`E404`:** report it as not found, and that `npm` also answers 404 for a private package that the login cannot see or has no access to. Print the instruction to publish it once by hand: version `0.0.0` (suggested), or the next patch version after the highest old one if npm refuses it for a name whose versions were unpublished; `npm publish --access public` or `restricted` by visibility; then run `gate` again.
   - **Any other failure:** report it as not checked. `E401`, `E403`, `ENEEDAUTH` and `EOTP` are reported as refused access, with `npm login` as the remedy; anything else by its error code or exit status.
6. When at least one package exists, print once that `npm trust` needs 2FA and `npm` 11.15 or later, and that a new trusted publisher expires unless a publish succeeds within 2 days ([docs](https://docs.npmjs.com/trusted-publishers)).

Exit 0 when every package exists, 1 when one is missing or could not be checked. `gate` cannot see whether trusted publishing is configured (`npm trust list` asks for 2FA), so the maintainer confirms that step. The output of `npm` is never echoed, so that no token or registry URL reaches the log. On Windows `npm` is a `.cmd` file, so it runs through the shell; step 2 keeps the arguments safe.

## 11. Library modules

ES modules, named exports only. `read` is `(path) => string | null`, reading a project file as UTF-8. `Lock` is `{ version, commit, entries: [{ hash, category, path }] }`. `Config` is the object of section 5 with `unmanaged` always present. `Markers` is `{ begin, end }`.

### `scripts/lib/errors.mjs`

- `class BaselineError extends Error` with `constructor(message, exitCode = 1)` and property `exitCode`.

### `scripts/lib/config.mjs`

- `CONFIG_FILE = '.baseline.json'`, `TYPES = ['node', 'rust']`
- `parseConfig(text) -> Config` (`types` returned in `TYPES` order)
- `serializeConfig(config) -> string`

### `scripts/lib/manifest.mjs`

- `MANIFEST_FILE = 'manifest.json'`
- `parseManifest(text) -> { schema, files }`
- `selectEntries(manifest, config) -> [{ path, category, sources, seed, executable }]`: filtered by type and visibility, `unmanaged` removed, grouped by `dest`, sorted by path. `seed` is the accompanying seed source of a `block` file, else `null`. For a `seed`-only file, `category` is `seed` and `sources` holds it.

### `scripts/lib/lock.mjs`

- `LOCK_FILE = 'baseline.lock'`
- `blobId(content: string | Buffer) -> string` (section 6, CR removal included)
- `parseLock(text) -> Lock`
- `serializeLock(lock) -> string` (includes the comment line, sorts entries)

### `scripts/lib/blocks.mjs`

- `markersFor(path) -> Markers`
- `makeBlock(body, markers) -> string`: both markers around the LF-normalized body, ending in LF. A body containing a marker line is an error (exit 2).
- `readBlock(text, markers) -> string | null`: the block with markers, LF. `null` without markers; throws `BaselineError` when malformed.
- `writeBlock(text | null, block, markers) -> string`
- `removeBlock(text, markers) -> string`

### `scripts/lib/render.mjs`

- `templateValues(config, { version, commit, year }) -> object`; omit `year` for templates.
- `render(text, values) -> string`

### `scripts/lib/git.mjs`

- `git(cwd, args, { input, allowFailure = false } = {}) -> { status, stdout, stderr }`: synchronous, no shell, strings. A non-zero status throws `BaselineError` unless `allowFailure`.
- `latestTag(source) -> string | null`
- `tagCommit(source, tag) -> string | null`
- `showFile(source, commit, path) -> string`; a missing path is an error (exit 2).
- `fetchTags(source) -> boolean`: `false` only when a fetch failed.
- `compareVersions(a, b) -> -1 | 0 | 1` for `vX.Y.Z`, compared numerically.
- `findShell() -> string`: path of a usable `sh`.

### `scripts/lib/plan.mjs`

- `loadExpected({ source, commit, version, config, year }) -> { version, commit, files }`, where each file is `{ path, category, content, initial, hash, executable }`. `content` is the file text, or for `block` the block with markers. `initial` is the rendered seed of a `block` file, else `null`. `hash` is `null` for `seed`. Manifest and sources are read from `commit`.
- `planChanges({ expected, lock, unmanaged, read }) -> [{ path, category, op, content, executable, conflict }]` implementing section 10.1. `lock` may be `null`. `op` is `create`, `update`, `delete` or `refuse`; unchanged files yield no action. `content` is the full new file text (block already merged) or `null` for `delete` and `refuse`. A `refuse` action has `conflict: true` and must never be applied.
- `findLinks({ expected, lock, unmanaged, isLink }) -> string[]`: the managed paths of section 10.1 for which `isLink(path)` is true for the path or one of its parent directories. `lock` may be `null`.
- `nextLock(expected) -> Lock`
- `findModified(lock, read) -> string[]`
- `findStale(lock, expected) -> string[]`: paths whose `(hash, category, path)` differ between `lock` and `nextLock(expected)`.

### `scripts/lib/gh.mjs`

- `gh(args, { input, allowFailure = false } = {}) -> { status, stdout, stderr }`: the `gh` CLI, synchronous, no shell. A missing `gh` or, unless `allowFailure`, a non-zero status throws `BaselineError`.
- `api(run, path, { method = 'GET', body } = {}) -> { ok, httpStatus, data }`: calls `run(['api', '--method', method, path, ...], { input, allowFailure: true })`, sending `body` as JSON with `--input -`. `data` is the parsed JSON or `null`. `ok` is false for a non-zero status or a GraphQL response with `errors` (path `graphql`). `httpStatus` is `null` when `ok`, else the number in the `HTTP nnn` text of `stderr`, or `null`.

Every function that reaches GitHub takes the `gh` function as a parameter, so tests pass a fake.

### `scripts/lib/git-deps.mjs`

- `parseGitDeps(text, owner) -> [{ name, repo, tag }]`: dependencies in `Cargo.toml` text with `git = "https://github.com/<owner>/<repo>[.git]"` and a `tag`. Both the inline-table form and the `[...dependencies.<name>]` table form, including `workspace.dependencies`. Owner compared ignoring case; comment lines ignored; `rev` and `branch` pins ignored.
- `checkGitDeps(project, owner, { listTags } = {}) -> { outdated: [{ file, name, repo, tag, latest }], unchecked: [{ file, name, repo }] }`: reads every tracked `Cargo.toml`. `latest` is the highest `vX.Y.Z` tag of the repository. `listTags(url) -> string[] | null` defaults to `git ls-remote --tags --refs` with `GIT_TERMINAL_PROMPT=0` and `GCM_INTERACTIVE=never`; `null` (unreadable) puts the dependency in `unchecked`.

### `scripts/lib/report.mjs`

- `ISSUE_TITLE = 'Baseline drift'`
- `inspect({ project, source, latest }) -> { status, error, deps }`: `status` is the result of `evaluate`, or `null` with `error` set to the message when it throws. `deps` is the result of `checkGitDeps` for the owner in `.baseline.json`, empty when that file cannot be read.
- `hasFindings(report) -> boolean`: any state, an error, or an outdated dependency. `unchecked` alone is not a finding.
- `renderIssue(report) -> string`: Markdown without timestamps, so an unchanged report gives identical text.
- `syncIssue({ gh, repo, report }) -> 'created' | 'updated' | 'unchanged' | 'closed' | 'none'` (section 15.3).

### `scripts/lib/settings.mjs`

- `parseDesired(text) -> object`: validates `settings.json`; unknown keys are errors (exit 2).
- `checkSettings({ gh, repo, desired }) -> Item[]`
- `applySettings({ gh, repo, desired }) -> Item[]`
- `options`, `run` (command module).

### `scripts/lib/fleet.mjs`

- `survey({ gh, source, latest, owner, exclude, desired, enableSchedules }) -> [{ repo, version, states, details }]`
- `options`, `run` (command module).

### `scripts/lib/gate.mjs`

- `options`, `run(positionals, values, { npm } = {}) -> number` (command module). `npm(args) -> { status, stdout, stderr }` is injected, as `gh` is.

### `shared/node/scripts/packages.mjs`

Copied to projects as `scripts/packages.mjs`; also imported by `release.mjs` and `gate.mjs`. No dependencies, and nothing runs on import.

- `readPackages(root) -> { packages: [{ file, pkg }], problems: [{ file, field }] }`: the root `package.json` first, then the workspaces (section 12). It reads nothing outside the project. A workspace pattern with `..`, a leading `/`, a drive letter or a backslash is unsupported; a directory or `package.json` that resolves, through links, outside the project is a problem and is not read.
- `isInside(root, path) -> boolean`: whether the existing `path`, with every link resolved, is in the real `root`.
- `isPublishable(pkg) -> boolean`: `private` is not `true`.
- `cargoVersions(metadataText, root) -> [{ file, version }]`: the workspace members in `cargo metadata --no-deps --format-version 1` output, `file` being the member's `Cargo.toml` relative to `root`.
- `versionProblems(packages, cargo) -> [{ file, field }]`: the lockstep rule of section 12.
- `npmAlias(range) -> RegExpExecArray | null`: the match of an `npm:` range, with the aliased name, if any, and the range.
- `namesRepository(url, repo, { ignoreCase = false } = {}) -> boolean`: whether `url` is a URL of the GitHub repository `repo` (`owner/name`) and of nothing else. Accepted are `github.com` with or without a scheme (`http`, `https`, `ssh`, `git`, also `git+`) or a user, `github.com:`, `.git`, a trailing `/` and a `#` fragment.
- `publishProblems(packages, visibility) -> [{ file, field }]`: a `publishConfig` that is not an object or has a key other than `access`, an `access` that does not match `visibility`, and a runtime dependency of a publishable package on a private workspace package.

### `scripts/release.mjs`, `scripts/lib/release.mjs` (verify, stamp, pack) and `scripts/lib/release-publish.mjs` (publish, github-release, cleanup)

`scripts/release.mjs` has one subcommand per step of section 15.6:

```text
verify         --project <dir> --repo <owner/name> --private <true|false> --tag <tag> --sha <commit>
               [--cargo-metadata <file>] [--dry-run]
stamp          --project <dir> --version <X.Y.Z[-dev.N]>
pack           --project <dir> --out <dir>
publish        --packages <dir> --version <X.Y.Z[-dev.N]> --repo <owner/name> --access <public|restricted>
               [--dry-run]
github-release --project <dir> --repo <owner/name> --tag <tag> --notes <file> [--dry-run]
cleanup        --project <dir> --repo <owner/name> --tag <tag> [--dry-run]
```

- `--cargo-metadata` is required when the project has a root `Cargo.toml`.
- `verify` prints `version`, `channel`, `access`, `dry-run` and `pack` as `name=value` lines and appends them to `$GITHUB_OUTPUT`, only when all checks pass.
- `publish` reads the manifests through `node scripts/lib/npm-manifests.mjs <npm folder> <tarball>...`, which uses the `pacote` in that npm's own `node_modules` and prints the manifests as a JSON array.
- With `--dry-run`, `publish` runs `npm publish --dry-run`, and `github-release` and `cleanup` only read from GitHub.
- The library functions take `gh`, `npm`, `yarn` and `git` runners as parameters, so tests pass fakes. `parseTag(name) -> { version, base, dev } | null` accepts exactly `vX.Y.Z` and `vX.Y.Z-dev.N`, with no leading zeros.

### Command modules

`scripts/lib/init.mjs`, `sync.mjs`, `status.mjs`, `settings.mjs` and `fleet.mjs` each export `options` (a `node:util` `parseArgs` option map for their own options) and `async run(positionals, values) -> number` (the exit code). They also hold the helpers the commands share. `status.mjs` also exports:

- `evaluate({ project, source, latest })`: the `--json` object, plus `renamed: { repo, origin }` for a renamed project, which `status --json` omits.
- `originSlug(project) -> string | null`: the `owner/name` of a GitHub `origin` (forms of section 10.2; a trailing `/` and an `ssh://` port are accepted).
- `findRename(project, repo) -> { repo, origin } | null`: set when `originSlug` differs from `repo`, ignoring case.
- `renamedLine({ repo, origin }) -> string`: the `renamed:` line of section 10.4.

 `scripts/baseline.mjs` parses arguments, dispatches, and turns a `BaselineError` into its message and exit code.

## 12. Check scripts

### `scripts/check.sh`

Run as `sh scripts/check.sh` from any directory; it changes to the repository root. CI, the release workflow and the `pre-push` hook run the same script.

1. `README.md`, `AGENTS.md`, `CHANGELOG.md` and `LICENSE` exist. Neither `README.md` nor `AGENTS.md` has a seeded placeholder line, `^TODO: (description|installation steps|usage|one-line description)\.` (CR removed): `FAIL: unfilled placeholder: <path>: <line>`, where `<line>` is the text of the line. A test asserts that every `TODO:` line of those seeds matches. Other `TODO` text is allowed.
2. Lock verification:
   - Neither `.baseline.json` nor `baseline.lock` present: skip (this repository).
   - Exactly one present: `FAIL: .baseline.json and baseline.lock must both exist`.
   - Unparseable lock, missing header or no entries: `FAIL: baseline.lock is malformed`.
   - Per entry: `FAIL: missing shared file: <path>`, `FAIL: bad baseline markers: <path>` or `FAIL: modified shared file: <path>`.
3. Agent instructions:
   - `AGENTS.md` over 150 lines or 8192 bytes: `FAIL: AGENTS.md exceeds 150 lines or 8192 bytes`.
   - An `@` at the start of a line or after whitespace, outside backtick spans and fenced blocks: `FAIL: AGENTS.md must not use @ imports`.
   - `.junie/AGENTS.md` exists: `FAIL: .junie/AGENTS.md shadows AGENTS.md`.
4. Every tracked or untracked, not ignored file: CRLF in a text file fails; shell scripts (`*.sh`, or a `sh` shebang) must pass `sh -n`. Zero files checked fails. The message for a `yarn.lock`, at the root or nested, adds `(Yarn on Windows writes a new lockfile with CRLF; convert it to LF once)`.
5. If steps 1 to 4 failed, exit 1. Otherwise run, when present and in this order, `sh scripts/check.node.sh`, `sh scripts/check.rust.sh`, `sh scripts/check.project.sh`. The first failure ends the run with a non-zero status. With `BASELINE_CHECK_ONLY=node`, only `check.node.sh` runs; any other non-empty value is `FAIL: unsupported BASELINE_CHECK_ONLY: <value>`, reported with the failures of steps 1 to 4. Only `checks.yml` sets it (section 15.1).

All failures of steps 1 to 4 are reported before exiting. Type scripts change to the repository root themselves.

### `scripts/check.node.sh`

In order, stopping at the first failure: `node scripts/check-manifest.mjs`, `yarn install --immutable`, then `yarn run` of `format:check`, `lint`, `build` and `test`. When the project has a root `Cargo.toml`, the output of `cargo metadata --no-deps --format-version 1` is piped to `node scripts/check-manifest.mjs --cargo-metadata`; a failing `cargo` fails the check. With `BASELINE_CHECK_ONLY=node`, `cargo` is not called and the manifest check runs without Cargo versions.

### `scripts/check-manifest.mjs`

Reads `.baseline.json` and `package.json`. Prints one `FAIL: <package.json path>: <field>` line per problem and exits 1 if any.

- Root: `license` is `MIT` (public) or `UNLICENSED` (private); `funding` is `https://github.com/sponsors/PhillipAWells`; `packageManager` is `yarn@` version 2 or later; `scripts` has `format:check`, `lint`, `build`, `test`.
- Every publishable package (root or workspace without `"private": true`): `name` starts with `@pawells/`; `license` and `funding` as above; `repository` (string or `url`) names `github.com/<repo>`, the whole `owner/name` slug and nothing else, ignoring case (`namesRepository`, section 11).
- A workspace package listed in `.baseline.json` `licenses` must instead have that exact `license`. It must have its own regular file `LICENSE`, not a link (`LICENSE missing`). When its directory has a `NOTICE`, that must be a regular file (`NOTICE is not a file`) and, if `package.json` has `files`, listed in it as `NOTICE` (`files must list NOTICE`). The declaration is the only way to another licence: nothing in the package selects one. An entry that names no publishable workspace package, the root included, fails (`.baseline.json: licenses.<dir>: not a publishable workspace package`). The root `license` is unaffected. Cargo licences are not checked.
- A publishable package also fails for any `publishConfig` key other than an `access` that matches the visibility (`publishConfig.<key> is not allowed`, `publishConfig.access must be <access>`), and for a `dependencies`, `peerDependencies` or `optionalDependencies` entry on a private workspace package, `npm:` aliases included (`publishProblems`, section 11).
- Workspaces come from `workspaces` (array, or object with `packages`). Path segments may be literal or `*`. Other patterns (`**`, `!`, braces) and patterns that could leave the project (section 11) fail with a message. Directories without `package.json` are skipped.
- One version per repository. These must all be equal: the `version` of every publishable package (which must have one), of the root `package.json` if it has one, and, with `--cargo-metadata` (read from standard input), of every Cargo workspace member. Each that differs from the first is reported as `FAIL: <path>: version <found>, expected <first>`. Private workspace packages are ignored. A repository with only Rust has this checked by the release (section 15.6), not by `check.sh`. `cargo metadata` input that is not JSON is `FAIL: cargo metadata: invalid JSON`; JSON of the wrong shape is `FAIL: cargo metadata: not the output of cargo metadata`.
- Package discovery and the version rule are in `scripts/packages.mjs`.

### `scripts/check.rust.sh`

Sources `scripts/check.env` when present, then runs:

```sh
cargo fmt --all --check
cargo clippy --workspace --all-targets --locked $CARGO_FEATURES -- -D warnings
cargo test --workspace --locked $CARGO_FEATURES
```

`CARGO_FEATURES` defaults to `--all-features`; an empty value set in `check.env` means no flag.

Extra targets and components are declared in the project's `rust-toolchain.toml` (with `channel = "stable"`), which `rustup` applies both locally and in CI:

```toml
[toolchain]
channel = "stable"
targets = ["wasm32-unknown-unknown"]
```

### `.githooks/pre-push`

Fails when the working tree is not clean, then runs `scripts/check.sh`. Before the checks it unsets the variables that point Git at the pushing repository (`git rev-parse --local-env-vars`, such as `GIT_DIR`), so that no test of a project can read or write that repository through them. Each clone needs `git config core.hooksPath .githooks` once, run by the user. Every project type uses `.githooks`; Husky is not used.

## 13. Shared file content

| Source | Content |
| --- | --- |
| `shared/common/agents/rules.md` | Core shared rules (section 16), block body without markers, starting `## Shared rules`, ending with the pointer to `docs/CONVENTIONS.md` |
| `shared/node/agents/rules.md`, `shared/rust/agents/rules.md` | A blank line, `### Node` or `### Rust`, then that type's core rules |
| `shared/common/agents/import.md` | The single line `@AGENTS.md` |
| `shared/seed/AGENTS.seed.md` | `# @@name@@`; an empty marker pair; `## Project` with a one-line description placeholder, commands (`sh scripts/check.sh`) and `## Read on demand` with project doc paths. Within the budget; no rationale. |
| `shared/seed/CLAUDE.seed.md` | Private projects: an empty marker pair, a blank line, `Memory workspace: @@name@@` |
| `shared/seed/CLAUDE.seed.public.md` | Public projects: the empty marker pair only |
| `shared/common/docs/CONVENTIONS.md` | The detail of section 16 |
| `shared/common/editorconfig` | LF, UTF-8, 2 spaces; 4 spaces for `*.rs`; no trailing-space trimming in Markdown |
| `shared/common/gitattributes` | `* text=auto eol=lf` (block body) |
| `shared/common/gitignore` | Editor, OS, `.env*` except `.env.example`, logs, `git-cliff/` (block body) |
| `shared/node/gitignore` | `node_modules/`, build and coverage output, `*.tsbuildinfo`, Nx caches, Yarn Berry state (keeping `.yarn/patches`, `plugins`, `releases`, `sdks`, `versions`) |
| `shared/rust/gitignore` | `target/` |
| `shared/common/cliff.toml` | git-cliff config; no contributor or thank-you sections; a `Dependencies` group for `chore(deps)`, `build(deps)`, `chore(deps-dev)` and `build(deps-dev)` placed before the skip rule; `@name` and `@scope/name` wrapped in backticks so release notes mention no GitHub users |
| `shared/templates/SECURITY.md` | Latest release supported; private vulnerability reporting link for `@@repo@@` |
| `shared/templates/ci/{header,node,rust}.yml` | `.github/workflows/ci.yml` (section 15.2) |
| `shared/templates/maintenance.yml` | `.github/workflows/maintenance.yml` (section 15.2) |
| `shared/templates/release.yml` | `.github/workflows/release.yml`, followed by the same `ci/node.yml` and `ci/rust.yml` fragments as `ci.yml` (section 15.2) |
| `shared/templates/dependabot/{header,node,rust}.yml` | `.github/dependabot.yml` (section 15.2) |
| `shared/seed/README.public.md` | Title, description, badges (native workflow badges plus shields.io), installation, usage, license |
| `shared/seed/README.private.md` | Same sections; native workflow badges and static badges only |
| `shared/seed/CHANGELOG.md` | The `cliff.toml` header |
| `shared/seed/LICENSE.mit`, `LICENSE.private` | MIT, or all rights reserved; year `@@year@@`; the copyright holder of this repository's `LICENSE` |

Templates contain no year.

The release badge of both README seeds is `release.yml/badge.svg?event=push`, so that dry runs do not show in it. Every adopted project receives `release.yml`, so a seeded badge always has its workflow; a test enforces this. An existing README is not changed.

This repository uses its own files: root copies of verbatim files are identical to their sources, and the blocks in `.gitignore`, `.gitattributes`, `AGENTS.md`, `CLAUDE.md` and `GEMINI.md` equal the common sources. `scripts/check.project.sh` enforces this and runs `node --test`. This repository has no `.baseline.json` or lock, because a lock cannot name the commit that contains it.

## 14. Testing

- `node --test`, no test dependencies.
- Each test creates its own repositories under a unique `fs.mkdtemp` directory, including any `.worktrees`, and removes it.
- Git runs isolated from user configuration: `GIT_CONFIG_GLOBAL` set to an empty temporary file, `GIT_CONFIG_NOSYSTEM=1`, and author and committer variables set to test values.
- Tests run on Windows and Linux, and CI runs them on both (section 15.7). No test needs the network.
- Tools run by shell scripts (`yarn`, `cargo`) are replaced by stubs on `PATH`. `gh`, and `npm` and `yarn` where Node calls them, are injected as functions (section 11), because Node on Windows cannot start a script stub. `cargo metadata` output is passed to Node as text.
- No test publishes, creates a release or needs a registry. The workflow wiring is tested by the dry run of section 15.7; what neither can show is listed in section 18.
- `test/fixtures/` contains no `.js`, `.mjs` or `.cjs` file, because `node --test` would run it.
- `test/fixtures/release-app/` is the project of the release dry run (section 15.7): a public mixed project with `.baseline.json`, a private root package, the workspace package `@pawells/baseline-release-fixture`, one crate and a stub `scripts/check.sh`, all versions `99.0.0`. It has the only `.baseline.json` in this repository.

## 15. CI, drift, repository setup and release

### 15.1 Reusable checks workflow

`.github/workflows/checks.yml` (`on: workflow_call`) serves every project type, so that a project with both types sets up both toolchains in one job. A public reusable workflow can be called from private repositories ([docs](https://docs.github.com/en/actions/reference/workflows-and-actions/reusing-workflow-configurations)).

| Input | Type | Default | Effect |
| --- | --- | --- | --- |
| `node` | boolean | `false` | Set up Node and Corepack; one job per entry of `node-versions` |
| `rust` | boolean | `false` | Set up latest stable Rust with `rustfmt` and `clippy` |
| `node-versions` | string (JSON array) | `'["22","24","26"]'` | All LTS lines not end-of-life |
| `working-directory` | string | `.` | Project root within the repository |
| `cache` | boolean | `true` | Cache Cargo downloads and dependency builds; releases pass `false` |

- `permissions: contents: read`. `runs-on: ubuntu-latest`. `fail-fast: false`.
- Matrix: `node: ${{ fromJSON(inputs.node && inputs.node-versions || '[""]') }}`, so without `node` there is one job and no Node setup.
- With both `node` and `rust`, Rust runs once: the entry for the first Node version is the full run. The others set `BASELINE_CHECK_ONLY: node` and skip the Rust setup and cache, so `check.rust.sh` and `check.project.sh` do not run in them. `check.node.sh` does not call `cargo` in those entries, so Cargo versions are compared only in the full run. Tests that must run on every Node version belong in the package `test` scripts. A project with one type runs everything in every entry.
- Steps: checkout with `persist-credentials: false`; `setup-node` with `package-manager-cache: false`; `npm install -g corepack@0.37.0` and `corepack enable`; `rustup toolchain install stable --profile minimal --component rustfmt,clippy` and `rustup default stable`; when the working directory has `rust-toolchain.toml`, `rustup toolchain install` there, which adds its targets and components ([changelog](https://github.com/rust-lang/rustup/blob/master/CHANGELOG.md), 1.28.0); [`Swatinem/rust-cache@v2`](https://github.com/Swatinem/rust-cache) with `workspaces: <working-directory>` when `rust` and `cache`; `sh scripts/check.sh` in the working directory.
- A cache saved by a pull request is visible only to that pull request, so it cannot reach `dev` or a release ([docs](https://docs.github.com/en/actions/reference/workflows-and-actions/dependency-caching)). Yarn is not cached: the gain is small and `setup-node` caching needs Corepack before Node setup.
- Node 25 and later do not ship Corepack ([release notes](https://nodejs.org/blog/release/v25.0.0)). Corepack 0.37.0 requires Node `^22.22.2 || ^24.15.0 || >=26.0.0` ([registry](https://registry.npmjs.org/corepack/latest)).
- Node 22 reaches end of life on 2027-04-30 ([schedule](https://raw.githubusercontent.com/nodejs/Release/main/schedule.json)).

**Action versions.** In every workflow of this repository, third-party actions are used by major version tag (`uses: owner/action@vN`), not by commit SHA, so that updates apply as soon as they are released. Local `./` references need no version. A test enforces this.

**Write access.** No job with a write permission or `id-token` uses a third-party action other than `actions/*`. A job with no `permissions` of its own or of its workflow counts as able to write. A test enforces this.

### 15.2 Caller and Dependabot templates

All are `template` entries in `manifest.json`, built by concatenating a header with one fragment per type. Every file starts with `# Managed by baseline. Do not edit.` They contain **no third-party `uses:`**: a project's Dependabot would change such a line in a locked file. A baseline reference is written `uses: PhillipAWells/baseline/.github/workflows/<file>@@@commit@@ # @@version@@`.

`ci.yml` (`ci/header.yml`, `ci/node.yml`, `ci/rust.yml`):

- `name: CI`; push to `dev`, pull requests to `dev` and `main`, `workflow_dispatch`.
- `permissions: contents: read`; `concurrency` group `ci-${{ github.ref }}` with `cancel-in-progress: true`.
- One job, `check`, calling `checks.yml`. The header ends with `with:` and `working-directory: .`; the type fragments add `node: true` and `rust: true`.

`maintenance.yml`:

- `name: Maintenance`; weekly `schedule` and `workflow_dispatch`.
- `permissions: contents: read, issues: write`.
- One job, `drift`, calling `baseline-maintenance.yml`.

`release.yml` (sources `shared/templates/release.yml`, `ci/node.yml`, `ci/rust.yml`), for every project:

```yaml
# Managed by baseline. Do not edit.
name: Release

on:
  push:
    tags:
      - 'v[0-9]+.[0-9]+.[0-9]+'
      - 'v[0-9]+.[0-9]+.[0-9]+-dev.[0-9]+'
  workflow_dispatch:
    inputs:
      tag:
        description: Dry run of this tag. Publishes nothing.
        required: true
        type: string

permissions:
  contents: read

concurrency:
  group: release-${{ github.ref }}
  cancel-in-progress: false

jobs:
  release:
    permissions:
      contents: write
      id-token: write
    uses: PhillipAWells/baseline/.github/workflows/project-release.yml@@@commit@@ # @@version@@
    with:
      tag: ${{ inputs.tag }}
      working-directory: .
      node: true
      rust: true
```

The last two lines are the type fragments. Both permissions are granted for every project, because a run fails at startup when a called job asks for more than its caller grants, even a job that would be skipped.

`dependabot.yml` (`dependabot/header.yml`, `node.yml`, `rust.yml`):

- Header: `version: 2`, `updates:` and the `github-actions` entry, which ignores `dependency-name: "PhillipAWells/baseline/*"` so that only `sync` changes the pin. Dependabot names a reusable workflow with its path ([source](https://github.com/dependabot/dependabot-core/blob/main/github_actions/lib/dependabot/github_actions/file_parser.rb)).
- Fragments: one `npm` entry and one `cargo` entry.
- Every entry: `directory: /`, weekly, `target-branch: dev`, `commit-message` with `prefix: chore` and `include: scope`, and one group of minor and patch updates.

Adopted projects receive these files on their next `sync`. An existing, different file is a conflict: use `--force`, or add the path to `unmanaged`. A project that needs other CI (another runner, system packages) makes `ci.yml` unmanaged and maintains its own pin.

### 15.3 Drift and updates

| Check | Where | Token |
| --- | --- | --- |
| Hand edit | `check.sh` (pre-push and CI) | none |
| Behind or stale | Weekly `maintenance.yml` in each project | `GITHUB_TOKEN` with `issues: write` |
| All repositories, missing workflows, settings | `fleet` on the maintainer's machine | existing `gh` login |

- No new token is needed. There is no central checker: here its public logs would expose private repository names, and elsewhere it would need a long-lived token over every repository.
- Scheduled workflows run only from the default branch, and public repositories have them disabled after 60 days without activity ([docs](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule)). `fleet` detects and re-enables them.
- Updates are applied locally with `sync`, not by a bot: a bot would likely need a long-lived token to change workflow files and to run CI on its pull requests.
- Routine: release baseline, run `fleet`, `sync` each outdated project, merge into `dev`.

**`.github/workflows/baseline-maintenance.yml`** (`on: workflow_call`):

- Inputs: `ref` (string, default `dev`), `dry-run` (boolean, default `false`).
- No `permissions` block: it uses what the caller grants, so a dry run needs only `contents: read`.
- Steps: check out the project at `ref` into `project/`; fail when `job.workflow_repository` or `job.workflow_sha` is empty, because an empty value would check out a default branch; check out baseline into `baseline/` from them with `fetch-depth: 0` ([contexts](https://docs.github.com/en/actions/reference/workflows-and-actions/contexts)); set up Node 22; run `node baseline/scripts/maintenance.mjs --project project --repo "$GITHUB_REPOSITORY"` with `GH_TOKEN: ${{ github.token }}`, adding `--dry-run` when set.

**`scripts/maintenance.mjs`**, `--project <dir> --repo <owner/name> [--dry-run]`:

- The source is the checkout containing the script; `latest` is its highest release tag, without fetching.
- Runs `inspect`, then `syncIssue`. With `--dry-run` it prints the report instead and never calls `gh`.
- Exit 1 when the report has an `error` (after posting or printing it) or the issue cannot be written; otherwise 0, also with findings.
- The code is the pinned release, so it evaluates locks written by older releases. If `dev` is synced to a newer release than the workflow on `main` pins and it cannot be read, that appears as `error` in the issue.

**The issue:** only open issues created by `github-actions[bot]` with the exact title `Baseline drift` are touched (`repos/<repo>/issues?state=open&creator=github-actions%5Bbot%5D`, excluding pull requests). With findings: create it, or update the body if it changed. Without findings: comment that the project is current and close it.

### 15.4 Dependency checks

- Dependabot per type, as in section 15.2. Yarn 2 to 4 are supported ([docs](https://docs.github.com/en/code-security/reference/supply-chain-security/supported-ecosystems-and-repositories)).
- Dependabot alerts are on; security-update pull requests are off, because they do not follow `target-branch` and would target `main` ([docs](https://docs.github.com/en/code-security/reference/supply-chain-security/dependabot-options-reference)). Fix through `dev`, or a hotfix when urgent.
- Cargo Git dependencies on the maintainer's repositories: Dependabot updates version-like tags ([source](https://github.com/dependabot/dependabot-core/blob/main/cargo/lib/dependabot/cargo/update_checker.rb)), but not reliably in workspace-root manifests ([issue](https://github.com/dependabot/dependabot-core/issues/13219)). The maintenance workflow also compares pinned tags with `git ls-remote`, including `workspace.dependencies`. Unreadable private repositories are reported as not checked.

### 15.5 Repository settings and bootstrap

`settings.json` at the root of this repository is the desired state (command: section 10.5). It is read from the source directory's working tree, not from a tag.

```json
{
  "branches": ["main", "dev"],
  "repository": {
    "default_branch": "main",
    "allow_merge_commit": true,
    "allow_squash_merge": false,
    "allow_rebase_merge": false,
    "has_issues": true,
    "pull_request_creation_policy": "collaborators_only",
    "delete_branch_on_merge": true
  },
  "sponsorships": true,
  "actions": { "default_workflow_permissions": "read", "can_approve_pull_request_reviews": false, "sha_pinning_required": false },
  "vulnerabilityAlerts": true,
  "automatedSecurityFixes": false,
  "public": { "secretScanning": true, "pushProtection": true, "privateVulnerabilityReporting": true },
  "organizationPrivate": { "allowForking": false },
  "rulesets": [
    {
      "name": "baseline: protect main and dev",
      "target": "branch",
      "enforcement": "active",
      "bypass_actors": [],
      "conditions": { "ref_name": { "include": ["refs/heads/main", "refs/heads/dev"], "exclude": [] } },
      "rules": [{ "type": "deletion" }, { "type": "non_fast_forward" }]
    },
    {
      "name": "baseline: protect version tags",
      "target": "tag",
      "enforcement": "active",
      "bypass_actors": [],
      "conditions": { "ref_name": { "include": ["refs/tags/v*"], "exclude": [] } },
      "rules": [{ "type": "deletion" }, { "type": "update", "parameters": { "update_allows_fetch_and_merge": false } }]
    }
  ]
}
```

| Item | API (REST paths are under `repos/{owner}/{repo}`) |
| --- | --- |
| `repository.*` | `GET` and `PATCH` on the repository ([docs](https://docs.github.com/en/rest/repos/repos#update-a-repository)) |
| `sponsorships` | GraphQL: read `repository { id hasSponsorshipsEnabled }`; write `updateRepository(input: { repositoryId, hasSponsorshipsEnabled })` ([schema](https://docs.github.com/public/fpt/schema.docs.graphql)). |
| `public.secretScanning`, `public.pushProtection` | `PATCH` on the repository, `security_and_analysis.{secret_scanning,secret_scanning_push_protection}.status` |
| `organizationPrivate.allowForking` | `PATCH` on the repository, `allow_forking`; only organization-owned private repositories |
| `actions.default_workflow_permissions`, `actions.can_approve_pull_request_reviews` | `GET`/`PUT actions/permissions/workflow` ([docs](https://docs.github.com/en/rest/actions/permissions#set-default-workflow-permissions-for-a-repository)) |
| `actions.sha_pinning_required` | `GET`/`PUT actions/permissions`; `PUT` requires `enabled`, so send the current `enabled` and `allowed_actions` with it ([docs](https://docs.github.com/en/rest/actions/permissions#set-github-actions-permissions-for-a-repository)) |
| `vulnerabilityAlerts` | `GET` (204 on, 404 off), `PUT`/`DELETE vulnerability-alerts` ([docs](https://docs.github.com/en/rest/repos/repos#enable-vulnerability-alerts)) |
| `automatedSecurityFixes` | `GET`, `PUT`/`DELETE automated-security-fixes` (404 off) |
| `public.privateVulnerabilityReporting` | `GET`, `PUT`/`DELETE private-vulnerability-reporting` |
| `rulesets` | `GET`/`POST rulesets`, `GET`/`PUT rulesets/{id}`, matched by name, else by equivalent content; other rulesets are left alone ([docs](https://docs.github.com/en/rest/repos/rules)) |
| `branches` | `GET branches/{branch}`; a missing branch is reported, not created |

Rules:

- Visibility and owner type come from the repository itself.
- Apply order: repository settings except `delete_branch_on_merge`, sponsorships, actions, alerts, security fixes, public items, rulesets, then `delete_branch_on_merge`.
- A desired ruleset with no ruleset of its name is satisfied by an existing one under another name with the same target, enforcement, bypass list, conditions and rules (ignoring list order and `false` rule parameters). It is reported as `ok` with that name, and nothing is written. A ruleset of the same name is always the one compared and updated.
- `delete_branch_on_merge` is `skipped` unless the branch ruleset is in place afterwards, because a merged `dev` to `main` pull request would delete `dev`.
- `default_branch` is `skipped` while `main` does not exist.
- A refused setting is reported, never skipped silently, and the remaining items are still applied. If rulesets are refused, branch protection is set by hand.
- `sponsorships` shows the Sponsor button. `.github/FUNDING.yml` does not turn it on: the setting was off on this repository although the file exists.
- `actions.sha_pinning_required` is `false`: workflows use actions by major version tag (section 15.1), and required pinning makes such workflows fail.
- User-owned private repositories are not eligible for secret scanning ([docs](https://docs.github.com/en/code-security/secret-scanning/introduction/about-secret-scanning)).
- Description and topics are per project: empty ones are `advice`.

`--apply` changes a repository on GitHub, so an agent runs it only when the user asks.

Bootstrap: create the repository (private by default); run the official generator; `init`; fill in the `TODO:` placeholders; the user sets `core.hooksPath` and the Junie IDE guidelines path; commit on `main`, run `sh scripts/check.sh` and push `main` with the CI files; create `dev` from `main` and push it at once; `settings --apply`. Nothing here requires deleting a remote branch by hand.

The first commit is the one exception to "do not commit on `main` or `dev`". It is checked twice: by `check.sh` before the push (the `pre-push` hook), and by CI, because pushing the new `dev` branch runs `ci.yml` on that same commit. A failure there is fixed through a work branch before anything else is merged.

### 15.6 Release

One version per repository: all packages of a monorepo release in lockstep. git-cliff writes the notes for every type; Nx release is not used. Nothing is published to crates.io.

One reusable workflow, `.github/workflows/project-release.yml` (`on: workflow_call`), serves every project type; the Node steps are skipped where there is nothing to pack. Separate Node and Rust workflows would give a mixed repository two GitHub releases to coordinate. The caller is the `release.yml` template (section 15.2).

npm trusted publishing checks the file name of the **calling** workflow, so every package's trusted publisher names `release.yml`, although `npm publish` runs in the reusable workflow. `id-token: write` must be granted by both the caller job and the publishing job. A new trusted publisher expires unless a publish succeeds within 2 days, and provenance is generated automatically only for a public package from a public repository ([npm docs](https://docs.npmjs.com/trusted-publishers)). Trusted publishing needs a GitHub-hosted runner, `npm` 11.5.1 and Node 22.14.0 or later.

| Input | Type | Default | Effect |
| --- | --- | --- | --- |
| `node`, `rust` | boolean | `false` | As in `checks.yml` |
| `working-directory` | string | `.` | Project root within the repository |
| `tag` | string | `''` | Tag to assume in a dry run; ignored otherwise |
| `dry-run` | boolean | `false` | Force a dry run |

**Dry run.** A run is real only when the event is `push`, the ref is a tag and the `dry-run` value is exactly `false`. Everything else is a dry run: it publishes, creates and deletes nothing, but runs every job of its channel, with `npm publish --dry-run` and the notes and deletions printed instead. It takes the tag from `tag`. Branch ancestry and a missing npm package are warnings there; everything else fails as in a real run. A project starts one with `gh workflow run release.yml --ref dev -f tag=vX.Y.Z-dev.N` before it creates the tag, because `v*` tags cannot be moved or deleted (section 15.5). A manual run is possible only once `release.yml` is on the default branch ([docs](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflow_dispatch)), so a new adopter merges it into `main` first.

The channel comes from the tag: `vX.Y.Z` is a release, `vX.Y.Z-dev.N` a dev release, anything else fails, including numbers with leading zeros.

| Job | Needs | Permissions | Runs when | Does |
| --- | --- | --- | --- | --- |
| verify | none | `contents: read` | always | The checks below; outputs version, channel, access, dry run and whether there is anything to pack |
| test | verify | `contents: read` | verify succeeded | `./.github/workflows/checks.yml` with `cache: false` |
| pack | verify | `contents: read` | `node` and publishable packages | Node 24; `yarn install --immutable`; dev release: stamp (below); `yarn run build`; `yarn pack` each package; upload the tarballs and their list as the `release-packages` artifact |
| publish | verify, test, pack | `contents: read`, `id-token: write` | pack succeeded and nothing failed or was cancelled | Node `^24.5.0`, the first to bundle `npm` 11.5.1; download the packages by artifact ID; `npm publish <tarball>` for each, without installing or building anything |
| notes | verify | `contents: read` | verify succeeded | git-cliff writes the release notes; upload them as the `release-notes` artifact |
| github-release | verify, test, pack, publish, notes | `contents: write` | nothing failed or was cancelled | Download the notes by artifact ID; `gh release create` with them, unless the release exists |
| cleanup | verify, github-release | `contents: write` | release channel, github-release succeeded | Removes dev builds (below) |

`pack` and `notes` run alongside `test`; `publish` waits for `test` and `pack`. Jobs that follow `pack` and `publish` use `!failure() && !cancelled()`, so that a skipped job (a Rust-only project) does not skip them and a failed one does.

**Guards.** Every job that checks out the release tool, and the maintenance job (section 15.3), fails first when `job.workflow_repository` or `job.workflow_sha` is empty, because an empty value would check out a default branch instead of the pinned commit. Each job that downloads an artifact fails when it has no artifact ID, because an empty one would download every artifact of the run. Artifact names carry the run ID and attempt; artifacts are kept 7 days.

**Release tags.** Only release tags (`vX.Y.Z`) whose commit is contained in `main` count; a tag anywhere else decides nothing. `verify`, `github-release` and `cleanup` read them with `git tag --merged origin/main`, and `publish`, which has no checkout of the project, asks GitHub. There, a tag that shares no history with the branch (the compare API answers 404) counts as not contained in it, and any other API error fails the job. A 404 counts so only when the branch exists (`git/ref/heads/<branch>`); otherwise the job fails. When the tags cannot be read, the job fails; a `verify` dry run only warns.

**npm.** `verify`, `publish` and `cleanup` run `npm` in an empty project of its own, with `https://registry.npmjs.org/` as the registry (also for `@pawells`) on the command line, so that no configuration of the project applies.

git-cliff runs in its own job because its action downloads a binary without verifying it, and no job that can write may use it (section 15.1).

**verify** checks, and reports every failure:

- The tagged commit is an ancestor of `origin/main` (release) or `origin/dev` (dev release).
- The repository's visibility on GitHub equals `visibility` in `.baseline.json`.
- Release: every version of section 12 (publishable packages, root `package.json`, Cargo workspace members) equals `X.Y.Z`.
- Dev release: those versions are equal to each other (the tag is stamped over the npm ones), and no release tag is `X.Y.Z` or higher.
- Each publishable package has a name matching `^@pawells/[a-z0-9._-]+$` that no other one has.
- No publishable package names a private workspace package in `dependencies`, `peerDependencies` (optional ones too) or `optionalDependencies`, also through an `npm:` alias.
- Each publishable package: `publishConfig` holds nothing but `access`, matching the visibility, because `npm` applies every other key as its own setting (registry, proxy, TLS). Public: `repository.url` names `github.com/<owner>/<repo>` and nothing else, with the exact case of GitHub, which provenance requires.
- Public packages exist on npm (`npm view`), else the publish gate reminder (section 10.7). A private package cannot be seen without a token; a notice says so.

`verify` fails when there are npm packages and the `node` input is off.

**stamp** (dev releases)

- Writes `X.Y.Z-dev.N` into every publishable `package.json`.
- In every `package.json`, private ones included, rewrites the `dependencies`, `devDependencies`, `peerDependencies` and `optionalDependencies` ranges that name a publishable package, also through an `npm:` alias. A single version with `^` or `~` keeps the operator; any other version range becomes the exact version.
- Leaves `workspace:*`, `workspace:^` and `workspace:~`, which `yarn pack` fills in, and ranges that are not version ranges (paths, tags, URLs, other protocols). Cargo manifests are not changed.
- Writes no `package.json` outside the real project root, and `pack` runs `yarn` only in directories inside it.

**publish**

- Before anything is published, every entry of the packed list is checked: a plain tarball name of a regular file, a valid name, no duplicate, the verified version (the same for every package), a tarball as below, and a `package.json` in it with the same name and version and no `publishConfig` but a matching `access`.
- Every manifest is also read with the `pacote` of the npm that publishes, as `npm publish` reads it. Name, version, `publishConfig` and dependency order come from that reading, and the strict reader of the checks above must agree on the first three. For each package the log says that npm's own reader, with its version, confirmed the name, version and `publishConfig`. There is no fallback: when npm's `pacote` cannot be found or run, the job fails. Each file must be unchanged (SHA-512) just before it is published.
- A tarball may contain only regular files and directories below `package/`, in ustar format with correct checksums. Number fields are terminated octal; all but the size and checksum may instead be empty. No entry has a link name. A pax header has a name, is at most 64 KiB and may set only the path, times and ownership. Entry names have no `.`, `..` or empty segment, segment starting with a drive letter, backslash or control character; no two name the same file or directory, ignoring case and Unicode normalization; and no data follows the end of the archive. The manifest is `package/package.json`, spelled exactly so.
- Packages are published in dependency order (a dependency cycle is noted and published anyway) with `--ignore-scripts`, and the first failure stops the run.
- `npm publish` also gets `--strict-ssl=true`, `--proxy=false`, `--https-proxy=null` and `--noproxy=registry.npmjs.org`, so a runner that needs a proxy to reach npm cannot publish.
- `--access public` or `restricted` by visibility. The dist-tag is chosen when `publish` runs, from the repository's tags at that time, because the job may run long after `verify`: for a dev release `dev`, or `previous-dev` when a newer dev tag is contained in `dev`, so that running an older dev release again does not move `dev` back, and it fails when a release at or above `X.Y.Z` exists; for a release, `latest` when no release is higher than `X.Y.Z`, else `previous`. The decision uses Git tags, so it also works for private packages.
- A version that is already published is skipped, so a re-run completes a partial publish. A public package counts as published when `npm view` shows that version; `publish` warns when it shows neither a trusted publisher nor provenance, as for a version published by hand. `npm`'s "previously published versions" refusal counts only when it names exactly this version, and for a public package only when `npm view` then shows it. A refused version that is not shown fails the job: either the registry has not caught up (run the job again), or the version was unpublished and a higher one is needed. Any other failure fails the job and prints the gate reminder.
- `setup-node` is used without `registry-url`: the `.npmrc` it writes would replace OIDC with an empty token.
- The job fails early when `npm` is older than 11.5.1. It does not install another `npm`.
- Yarn installs, builds and packs; `npm` publishes. Yarn has an OIDC exchange ([source](https://github.com/yarnpkg/berry/blob/master/packages/plugin-npm/sources/npmHttpUtils.ts)) but cannot publish a prebuilt tarball, and the split keeps `id-token` away from dependency code.

**Notes and changelog.** `cliff.toml` matches only `vX.Y.Z` tags ([options](https://git-cliff.org/docs/usage/args)).

| Case | Command | Covers |
| --- | --- | --- |
| Release | `git cliff --current --strip header` | Since the previous release tag; the whole history for the first one |
| Dev release | `git cliff --unreleased --strip header` | Everything since the last release tag, so each dev release repeats the notes of the earlier ones; the whole history before the first release. `--current` would fail, as dev tags are not matched |
| Hotfix release | as a release | Since the previous release tag. The fast-forward of `dev` afterwards keeps later notes and `CHANGELOG.md` correct |
| `CHANGELOG.md`, before tagging | `git cliff --tag vX.Y.Z -o CHANGELOG.md` | Full history |

In a release dry run where `HEAD` does not carry the tag, the notes come from `--unreleased` with `GIT_CLIFF_TAG` set to the tag. The notes use `cliff.toml` in the working directory, else the one at the repository root; with neither, the job fails.

Notes contain commit subjects only: no authors, bodies or footers. GitHub releases are created with `--verify-tag`, and an existing one is left alone. `github-release` reads the release tags again, and fails for a dev release at or below a release. Dev ones are `--prerelease --latest=false`; the highest release is `--latest`, and a release lower than another release tag is `--latest=false`.

**cleanup** deletes the GitHub releases of dev tags whose `X.Y.Z` is at or below the released version, only those still marked pre-release, and keeps all Git tags and later dev releases. It reads at most 1000 releases. If the packages, tags or releases cannot be read, the summary says that nothing was cleaned up, with the reminder to fast-forward `dev`, and the job fails without deleting anything. A failed deletion does not stop the others, and the job fails after the summary is written. It writes to the job summary the `npm deprecate <name>@<version> "superseded by X.Y.Z"` command for each publishable package and each dev tag above the previous release and at or below this one (OIDC does not cover `deprecate`; a public package's versions that are not on npm are left out, unless the lookup fails), and the reminder to fast-forward `dev`. The maintainer, not an agent, runs both; no write token is stored.

**Implementation.** The steps are subcommands of `scripts/release.mjs` (section 11); every one masks credentials in its output. Each job that needs it checks out baseline at `job.workflow_sha` into `.baseline-release/`; the publish job checks out nothing else. No release job restores a cache. Actions are used by major version tag (`actions/upload-artifact`, `actions/download-artifact`, `orhun/git-cliff-action`); artifacts (tarballs and notes) are kept 7 days and downloaded by ID. A failed release is recovered as in section 19.

**Private repositories** use the same workflow: `--access restricted`, no provenance, no registry lookup, and their own Actions minutes. Installing private packages or private Git dependencies during the build needs a token and is deferred (section 17).

**Procedure** (in `docs/CONVENTIONS.md`):

1. On a work branch off `dev`: set the version everywhere (`Cargo.toml` and `cargo update --workspace`, each `package.json`), run `git cliff --tag vX.Y.Z -o CHANGELOG.md` and commit `chore(release): vX.Y.Z`. Merge into `dev`.
2. Before the first publish of a package: run `gate`, and the maintainer, not an agent, configures trusted publishing with the `npm trust` commands (section 10.7).
3. Optionally, a dev release: dry run, then tag `dev` with `vX.Y.Z-dev.N` when the user asks.
4. Merge `dev` into `main` once CI passes. Dry run, then tag `main` with `vX.Y.Z` when the user asks.
5. After publishing: fast-forward `dev` to `main` and push it; the maintainer, not an agent, runs the deprecate commands.

### 15.7 This repository's own CI

- `ci.yml` (push to `dev`, pull requests to `dev` and `main`, manual):
  - `check`: `scripts/check.sh` on `ubuntu-latest` with Node 22, 24 and 26.
  - `check-windows`: the same on `windows-latest` with Node 24, `shell: bash`. The tool runs on the maintainer's Windows machine, and some tests only run there. Standard runners are free for public repositories ([billing](https://docs.github.com/en/billing/concepts/product-billing/github-actions)).
  - `fixtures-node`, `fixtures-rust`: call `./.github/workflows/checks.yml` on `test/fixtures/node-app` and `rust-app`. A fixture is a minimal project with its own stub `scripts/check.sh` and no dependencies or shared files; the shared scripts are covered by the tests. `rust-app` has a `rust-toolchain.toml` with the `wasm32-unknown-unknown` target, and its check builds for it.
  - `release-dry-run` (skipped on pull requests, so that no pull request run gets write permissions): grants `contents: write` and `id-token: write` and calls `./.github/workflows/project-release.yml` with `tag: v99.0.0-dev.1` and `dry-run: true` on `test/fixtures/release-app` (section 14). It cannot publish: the `dry-run` input is set, `ci.yml` has no tag trigger, and the fixture's package name is not on npm, so it has no trusted publisher. That name must stay unpublished.
  - `maintenance-dry-run`: calls `./.github/workflows/baseline-maintenance.yml` with `dry-run: true`.
- `maintenance.yml` (weekly, manual): `node scripts/node-schedule.mjs` fails when the `node-versions` default of `checks.yml` or the matrix of `ci.yml` differs from the lines that have entered LTS (`lts` date reached) and not reached their end date in the [release schedule](https://raw.githubusercontent.com/nodejs/Release/main/schedule.json). `--schedule <file>` reads a local copy. It exports `supportedLts(schedule, date) -> number[]` and `declaredVersions(yamlText) -> number[]`.
- `dependabot.yml`: `github-actions` only, with scoped commit prefix and grouping as in section 15.2.
- `release.yml`: this repository's own release, on `vX.Y.Z` tags, in two jobs:
  - `notes` (`contents: read`): confirms that the tagged commit is on `main`, runs `scripts/check.sh` and generates the notes, uploaded as the `release-notes` artifact and kept 7 days.
  - `release` (`contents: write`): downloads that artifact by ID and creates the GitHub release with `gh`, without a checkout.

  It does not use `project-release.yml`, having no packages and no lock.

## 16. Repository rules

These apply to every project. Core rules are in the `AGENTS.md` block; detail is in `docs/CONVENTIONS.md`. Neither contains identities, email addresses, local paths or instructions for one agent product.

**Core (block), common:**

- Do not commit on `main` or `dev`, except the first commit of a new repository. Work on `feature/`, `fix/` or `hotfix/` branches in worktrees, off `dev` (`hotfix/` off `main`).
- Merge commits only. Merge hotfixes into `main` and `dev`. Remove merged branches and worktrees.
- Only a commit that passed CI goes into `main`, and only with the maintainer's explicit approval each time. Contributors other than code owners use pull requests.
- Conventional Commits. No AI attribution or contributor credits.
- `sh scripts/check.sh` passes before pushing. Never `--no-verify`, force-push or `git add -A`.
- Create release or dev release tags only when asked.
- Do not hand-edit `CHANGELOG.md`, files listed in `baseline.lock` or text between baseline markers.
- Update `README.md`, `SPEC.md` and `AGENTS.md` in the same change as the code they describe.
- Keep `AGENTS.md` to direct instructions; point to documents by path.
- Never commit secrets.
- Pointers: `docs/CONVENTIONS.md` before releasing, publishing, adding a dependency or changing licensing, badges or repository settings; `CHANGELOG.md` and `git log` for history; `SPEC.md`, if present, before changing public behaviour.

**Core (block), Node:** TypeScript strict mode and ESM; Yarn Berry only; support all LTS versions not end-of-life; publish only through CI.

**Core (block), Rust:** latest stable; `rustfmt`; Clippy warnings are errors; nothing is published to crates.io.

**Detail (`docs/CONVENTIONS.md`):**

- **Versions:** `vX.Y.Z` on `main`; `vX.Y.Z-dev.N` on `dev`, naming the release being worked toward. After a release tag is published, including a hotfix release, `dev` is fast-forwarded to `main`, or `main` is merged into `dev` if `dev` has diverged, and `dev` is pushed: the tag must be an ancestor of `dev` so that git-cliff keeps earlier releases as separate sections in `CHANGELOG.md`. While the major version is `0` (early alpha or beta development), in `0.x.y`, `x` increments for major breaking changes and `y` for minor additive changes and fixes. After a release, dev builds at or below it are removed (GitHub releases and container dev versions deleted, npm versions deprecated); tags are kept.
- **Release notes:** `CHANGELOG.md` and GitHub notes are generated from commits.
- **CI:** `dev` pushes and pull requests to `dev` or `main` run checks; tags run releases; other work-branch pushes run nothing. CI is the authority.
- **Publishing:** npm scope `@pawells`; public packages `--access public`, private `restricted`; trusted publishing only; publish gate before every tag.
- **Releasing:** the procedure of section 15.6, including the dry run before a tag.
- **First commit:** pushed to `main`, then `dev` is created from it and pushed at once, so that CI checks it (section 15.5).
- **Dependencies and security:** as in section 15.4; public repositories have `SECURITY.md`; secret scanning where available.
- **Files:** `.gitignore`, `.editorconfig`, `.gitattributes` (LF); `.github/FUNDING.yml`, with the repository's sponsorship button enabled; `README.md` with title, description, badges, installation, usage, license; badge rules for public and private; repository topics and matching npm `keywords`.
- **Licensing:** public `MIT`, except packages declared in `.baseline.json` `licenses` (section 5); private `UNLICENSED` with "All rights reserved".
- **Setup per clone:** `git config core.hooksPath .githooks`; Junie IDE guidelines path `AGENTS.md`. Never enable hooks through global Git config.
- **Shared files:** change them in baseline and `sync`, or list the path in `unmanaged`.

## 17. Deferred

Per-project CI options (runner, system packages) in `.baseline.json`; automatic branch-protection fallback; shared TypeScript and lint presets; asserting `Cargo.toml` fields; container registry cleanup automation; deployment; Rust binary assets; Yarn caching; Dependabot cooldown; CI and release tokens for private-to-private dependencies; automatic merge of syncs; scheduling `fleet`; a GitHub environment with approval in front of publishing.

Public crates go to the maintainer's static registry, [PhillipAWells/cargo-registry](https://github.com/PhillipAWells/cargo-registry). It builds them from the release tags on its own schedule and stamps dev versions itself, so the release workflow has no crate job. `docs/CONVENTIONS.md` has the rules for projects. Deferred: a registry for private crates, and checking these rules in `scripts/check-manifest.mjs`.

## 18. Not verified

- Rulesets on GitHub Pro private repositories. If refused, branch protection (included in Pro) is the fallback.
- Disabling forks on user-owned private repositories.
- That `GITHUB_TOKEN` cannot push workflow files (community reports only).
- That the Dependabot `ignore` wildcard matches the reusable workflow names in practice.
- Dependabot updating Cargo Git tags in practice.
- That `gh api` reports failures as `HTTP nnn` in its error text, that reading a repository returns `pull_request_creation_policy`, and that the sponsorship toggle can be set on private repositories.
- That `npm view` answers `E404` for a private package the login has no access to, and that the `npm trust` commands `gate` prints work as written (they follow the npm documentation).
- How `npm view` shows a trusted publisher (`_npmUser.trustedPublisher`, the OIDC e-mail of `_npmUser`, or `dist.attestations`), which decides the warning of `publish`.
- That `actions/download-artifact` with one artifact ID puts the files straight into the given path.

Shown only by the first real dev release of an adopter (no dry run reaches them):

- npm accepting the OIDC token when `release.yml` calls a reusable workflow of another repository (npm documents the caller rule, not this case), with `--tag dev` and only the publish permission (dist-tag permission is separate and off by default).
- Provenance for `npm publish <tarball>` from a separate job of such a workflow.

Shown only by later runs:

- `--current` notes, the `latest` dist-tag and cleanup: the first release.
- A private adopter: restricted publishing without provenance, and the exact text of `npm`'s refusal to publish a version again.

Shown only by the release dry run of this repository's CI:

- The jobs of `project-release.yml` running on GitHub: `job.workflow_sha` and `job.workflow_repository`, the job conditions, the artifacts passed between jobs and `npm publish --dry-run` on a packed tarball.
- git-cliff output for a dev tag, and `gh release view` saying `release not found` for a missing release, which `github-release` relies on.

Shown by an adopter's dry run, not by this repository's:

- `./.github/workflows/checks.yml` inside `project-release.yml` resolving to this repository when the caller is another repository (GitHub documents `./` for the workflow that uses it, not this nesting).

Shown by this repository's CI or an adopter's runs:

- `rustup toolchain install` adding the targets of `rust-toolchain.toml` to an already installed stable toolchain.
- git-cliff output with no release tag, and its postprocessor wrapping `@` names.

Other:

- A release badge with `?event=push` showing tag runs.
- Junie and Air handling of nested instruction files, imports and size limits; Cursor's official behaviour (section 9).

## 19. Failure handling

| Failure | Handling |
| --- | --- |
| Bad baseline release | Projects stay pinned; `sync --to <older>` rolls back |
| File and lock edited together | `status` reports stale (weekly maintenance, `fleet`) |
| Lock or config deleted | `check.sh` fails; if both are deleted, `fleet` reports not adopted |
| Partial monorepo publish | Re-run the release; published versions are skipped |
| Release run fails for a passing reason | Re-run the failed jobs within 7 days, while the artifacts exist; after that, re-run all jobs |
| Wrong version tag on `main` | It counts as a release and can only be removed by lifting the tag ruleset, which only the user can do |
| Release run fails because of the tagged files (versions, workflow pin) | The tag cannot be moved or deleted: fix and use the next `-dev.N` or patch version. Only the user can lift the tag ruleset. A dry run first avoids this |
| Schedule disabled by inactivity | `fleet` re-enables it |
| Trusted publisher expired | Delete and create it again |
