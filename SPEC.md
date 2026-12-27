# baseline specification

`baseline` is the single source of the files, git hooks, agent instructions and reusable CI workflows shared by the maintainer's repositories. A command-line tool copies or renders the shared files into a project and records what it wrote, so that hand edits and outdated copies are detected.

This repository is public. It must never contain private information, private repository names, email addresses or machine-specific paths.

| Part | Iteration | Status |
| --- | --- | --- |
| Shared files, `init`, `sync`, `status`, hand-edit checks | 1 | Released in `v0.1.0` (sections 1 to 14) |
| CI and maintenance workflows, Dependabot, repository settings, `fleet` | 2 | Released in `v0.1.1` (sections 10, 11 and 15) |
| Release workflows, publish gate, cleanup | 3 | Planned (section 15.6) |

A planned section records the approved design. It is made exact when its iteration starts.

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
| (not listed) | no | Never written: source code, `package.json`, `Cargo.toml`, TypeScript and Nx config, lockfiles, `scripts/check.project.sh`, `scripts/check.env`. |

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

Unknown keys are errors. Every error names the field. Serialized with 2-space indentation, a trailing newline, and the key order shown.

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
node scripts/baseline.mjs <init|sync|status> <project-path> [options]
node scripts/baseline.mjs settings <owner/repo> [options]
node scripts/baseline.mjs fleet [options]
```

Options for all commands: `--source <dir>` (baseline repository, default the one containing the script), `--no-fetch`, `--help`.

Unless `--no-fetch` is given, tags are fetched in the source repository when it has an `origin` remote; a failed fetch prints a warning and continues. The latest version is the highest tag matching `^v\d+\.\d+\.\d+$`. No such tag is an error (exit 2).

Errors print `baseline: <message>` to stderr.

| Exit code | Meaning |
| --- | --- |
| 0 | Success; for `status`, current; for `settings` and `fleet`, nothing to report |
| 1 | Operation failed: conflict, failed check, Git or `gh` failure, refused setting, unexpected error |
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
- Otherwise `--visibility` is required, `--type` may repeat (default none), and `--repo` defaults to the slug parsed from the `origin` URL (`https://github.com/o/n[.git]` or `git@github.com:o/n[.git]`).
- Writes the files, `.baseline.json` and `baseline.lock`. It does not commit, and stages only executable files.
- Prints the steps left to the user: `git config core.hooksPath .githooks`, and the Junie IDE guidelines path.

When adopting a project with an existing `CLAUDE.md`, move its agent-neutral instructions into `AGENTS.md` by hand.

### 10.3 `sync`

```text
sync <path> [--to vX.Y.Z] [--force] [--in-place] [--worktree-root <dir>]
```

- `<path>` must be the root of a Git working tree. Requires an adopted project (exit 2 otherwise). `--to` may name an older version to roll back.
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

No state means current. `unmanaged` paths are listed for information and do not affect the exit code.

`--json` prints exactly these keys:

```json
{ "version": "v0.1.0", "latest": "v0.2.0", "states": ["behind"], "modified": [], "stale": [], "unmanaged": [] }
```

`version` is `null` when not adopted. For a tag mismatch or unknown commit, `stale` is `["baseline.lock"]`.

### 10.5 `settings`

```text
settings <owner/repo> [--apply] [--json]
```

Compares a GitHub repository with `settings.json` (section 15.5), using the `gh` login of the person running it. Without `--apply` it changes nothing. `--apply` applies the differences, reads the settings again and reports what GitHub accepted.

Each item is `{ key, status, expected, actual, reason }`:

| Status | Meaning | Exit |
| --- | --- | --- |
| `ok` | Matches | 0 |
| `applied` | Changed by this run and confirmed | 0 |
| `differs` | Does not match (check mode) | 4 |
| `unknown` | GitHub did not return the value (check mode) | 4 |
| `refused` | GitHub rejected the change or it did not take effect; `reason` says why | 1 |
| `skipped` | Deliberately not applied because a precondition is missing; `reason` says which | 1 |
| `advice` | Must be set by hand (empty description or topics) | 0 |

The exit code is the highest-priority one present: 1, then 4, then 0. Items that do not apply to the repository are not listed. `--json` prints `{ "repo": "owner/name", "items": [...] }`; otherwise one line per item that is not `ok`.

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
| `behind`, `modified`, `stale` | As in `status` | yes |
| `outdated-dependencies` | A pinned Git tag has a newer release | yes |
| `settings` | A settings item is `differs` or `unknown` | yes |
| `schedule-missing` | No `.github/workflows/maintenance.yml` on the default branch, and the path is not `unmanaged` | yes |
| `schedule-disabled` | That workflow is not `active` | yes |
| `no-dev-branch` | No `dev` branch | yes |
| `not-adopted`, `empty` | Not a baseline project, or no commits | no |
| `error` | The repository could not be inspected; the others still are | exit 1 |

No state means current. `--enable-schedules` runs `gh workflow enable maintenance.yml -R <slug>` where the state is `disabled_inactivity`, never where it was disabled by hand. Exit: 1 if any `error`, else 4 if any state that affects the exit, else 0. `--json` prints `[{ "repo", "version", "states", "details" }]`, where `details` is a list of strings.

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

### Command modules

`scripts/lib/init.mjs`, `sync.mjs`, `status.mjs`, `settings.mjs` and `fleet.mjs` each export `options` (a `node:util` `parseArgs` option map for their own options) and `async run(positionals, values) -> number` (the exit code). `status.mjs` also exports `evaluate({ project, source, latest })` returning the `--json` object. They also hold the helpers the commands share. `scripts/baseline.mjs` parses arguments, dispatches, and turns a `BaselineError` into its message and exit code.

## 12. Check scripts

### `scripts/check.sh`

Run as `sh scripts/check.sh` from any directory; it changes to the repository root. CI, the release workflow and the `pre-push` hook run the same script.

1. `README.md`, `AGENTS.md`, `CHANGELOG.md` and `LICENSE` exist.
2. Lock verification:
   - Neither `.baseline.json` nor `baseline.lock` present: skip (this repository).
   - Exactly one present: `FAIL: .baseline.json and baseline.lock must both exist`.
   - Unparseable lock, missing header or no entries: `FAIL: baseline.lock is malformed`.
   - Per entry: `FAIL: missing shared file: <path>`, `FAIL: bad baseline markers: <path>` or `FAIL: modified shared file: <path>`.
3. Agent instructions:
   - `AGENTS.md` over 150 lines or 8192 bytes: `FAIL: AGENTS.md exceeds 150 lines or 8192 bytes`.
   - An `@` at the start of a line or after whitespace, outside backtick spans and fenced blocks: `FAIL: AGENTS.md must not use @ imports`.
   - `.junie/AGENTS.md` exists: `FAIL: .junie/AGENTS.md shadows AGENTS.md`.
4. Every tracked or untracked, not ignored file: CRLF in a text file fails; shell scripts (`*.sh`, or a `sh` shebang) must pass `sh -n`. Zero files checked fails.
5. If steps 1 to 4 failed, exit 1. Otherwise run, when present and in this order, `sh scripts/check.node.sh`, `sh scripts/check.rust.sh`, `sh scripts/check.project.sh`. The first failure ends the run with a non-zero status.

All failures of steps 1 to 4 are reported before exiting. Type scripts change to the repository root themselves.

### `scripts/check.node.sh`

In order, stopping at the first failure: `node scripts/check-manifest.mjs`, `yarn install --immutable`, then `yarn run` of `format:check`, `lint`, `build` and `test`.

### `scripts/check-manifest.mjs`

Reads `.baseline.json` and `package.json`. Prints one `FAIL: <package.json path>: <field>` line per problem and exits 1 if any.

- Root: `license` is `MIT` (public) or `UNLICENSED` (private); `funding` is `https://github.com/sponsors/PhillipAWells`; `packageManager` is `yarn@` version 2 or later; `scripts` has `format:check`, `lint`, `build`, `test`.
- Every publishable package (root or workspace without `"private": true`): `name` starts with `@pawells/`; `license` and `funding` as above; `repository` (string or `url`) contains `github.com/<repo>`, ignoring case.
- Workspaces come from `workspaces` (array, or object with `packages`). Path segments may be literal or `*`. Other patterns (`**`, `!`, braces) fail with a message. Directories without `package.json` are skipped.

### `scripts/check.rust.sh`

Sources `scripts/check.env` when present, then runs:

```sh
cargo fmt --all --check
cargo clippy --workspace --all-targets --locked $CARGO_FEATURES -- -D warnings
cargo test --workspace --locked $CARGO_FEATURES
```

`CARGO_FEATURES` defaults to `--all-features`; an empty value set in `check.env` means no flag.

### `.githooks/pre-push`

Fails when the working tree is not clean, then runs `scripts/check.sh`. Each clone needs `git config core.hooksPath .githooks` once, run by the user. Every project type uses `.githooks`; Husky is not used.

## 13. Shared file content

| Source | Content |
| --- | --- |
| `shared/common/agents/rules.md` | Core shared rules (section 16), block body without markers, starting `## Shared rules`, ending with the pointer to `docs/CONVENTIONS.md` |
| `shared/node/agents/rules.md`, `shared/rust/agents/rules.md` | A blank line, `### Node` or `### Rust`, then that type's core rules |
| `shared/common/agents/import.md` | The single line `@AGENTS.md` |
| `shared/seed/AGENTS.seed.md` | `# @@name@@`; an empty marker pair; `## Project` with a one-line description placeholder, commands (`sh scripts/check.sh`) and `## Read on demand` with project doc paths. Within the budget; no rationale. |
| `shared/seed/CLAUDE.seed.md` | An empty marker pair, a blank line, `Memory workspace: @@name@@` |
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
| `shared/templates/dependabot/{header,node,rust}.yml` | `.github/dependabot.yml` (section 15.2) |
| `shared/seed/README.public.md` | Title, description, badges (native workflow badges plus shields.io), installation, usage, license |
| `shared/seed/README.private.md` | Same sections; native workflow badges and static badges only |
| `shared/seed/CHANGELOG.md` | The `cliff.toml` header |
| `shared/seed/LICENSE.mit`, `LICENSE.private` | MIT, or all rights reserved; year `@@year@@`; the copyright holder of this repository's `LICENSE` |

Templates contain no year.

This repository uses its own files: root copies of verbatim files are identical to their sources, and the blocks in `.gitignore`, `.gitattributes`, `AGENTS.md`, `CLAUDE.md` and `GEMINI.md` equal the common sources. `scripts/check.project.sh` enforces this and runs `node --test`. This repository has no `.baseline.json` or lock, because a lock cannot name the commit that contains it.

## 14. Testing

- `node --test`, no test dependencies.
- Each test creates its own repositories under a unique `fs.mkdtemp` directory, including any `.worktrees`, and removes it.
- Git runs isolated from user configuration: `GIT_CONFIG_GLOBAL` set to an empty temporary file, `GIT_CONFIG_NOSYSTEM=1`, and author and committer variables set to test values.
- Tests run on Windows and Linux, and CI runs them on both (section 15.7). No test needs the network.
- Tools run by shell scripts (`yarn`, `cargo`) are replaced by stubs on `PATH`. `gh` is injected as a function (section 11), because Node on Windows cannot start a script stub.
- `test/fixtures/` contains no `.js`, `.mjs` or `.cjs` file, because `node --test` would run it.

## 15. CI, drift, repository setup and release

### 15.1 Reusable checks workflow

`.github/workflows/checks.yml` (`on: workflow_call`) serves every project type, so that a project with both types sets up both toolchains in one job. A public reusable workflow can be called from private repositories ([docs](https://docs.github.com/en/actions/reference/workflows-and-actions/reusing-workflow-configurations)).

| Input | Type | Default | Effect |
| --- | --- | --- | --- |
| `node` | boolean | `false` | Set up Node and Corepack; one job per entry of `node-versions` |
| `rust` | boolean | `false` | Set up latest stable Rust with `rustfmt` and `clippy` |
| `node-versions` | string (JSON array) | `'["22","24","26"]'` | All LTS lines not end-of-life |
| `working-directory` | string | `.` | Project root within the repository |

- `permissions: contents: read`. `runs-on: ubuntu-latest`. `fail-fast: false`.
- Matrix: `node: ${{ fromJSON(inputs.node && inputs.node-versions || '[""]') }}`, so without `node` there is one job and no Node setup.
- Steps: checkout with `persist-credentials: false`; `setup-node` with `package-manager-cache: false`; `npm install -g corepack@0.37.0` and `corepack enable`; `rustup toolchain install stable --profile minimal --component rustfmt,clippy` and `rustup default stable`; `sh scripts/check.sh` in the working directory.
- Node 25 and later do not ship Corepack ([release notes](https://nodejs.org/blog/release/v25.0.0)). Corepack 0.37.0 requires Node `^22.22.2 || ^24.15.0 || >=26.0.0` ([registry](https://registry.npmjs.org/corepack/latest)).
- Node 22 reaches end of life on 2027-04-30 ([schedule](https://raw.githubusercontent.com/nodejs/Release/main/schedule.json)).

**Action versions.** In every workflow of this repository, third-party actions are used by major version tag (`uses: owner/action@vN`), not by commit SHA, so that updates apply as soon as they are released. Local `./` references need no version. A test enforces this.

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
- Steps: check out the project at `ref` into `project/`; check out baseline into `baseline/` from `job.workflow_repository` at `job.workflow_sha` with `fetch-depth: 0` ([contexts](https://docs.github.com/en/actions/reference/workflows-and-actions/contexts)); set up Node 22; run `node baseline/scripts/maintenance.mjs --project project --repo "$GITHUB_REPOSITORY"` with `GH_TOKEN: ${{ github.token }}`, adding `--dry-run` when set.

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

Bootstrap: create the repository (private by default); run the official generator; `init`; push `main` with CI files; create `dev`; `settings --apply`; the user sets `core.hooksPath` and the Junie IDE guidelines path. Nothing here requires deleting a remote branch by hand.

### 15.6 Release (planned, iteration 3)

One version per repository: all packages of a monorepo release in lockstep. git-cliff writes notes for both types; Nx release is not used. Reusable workflows `node-release.yml` and `rust-release.yml`, with a templated caller.

One caller, `release.yml`, triggers on exactly `v[0-9]+.[0-9]+.[0-9]+` and `v[0-9]+.[0-9]+.[0-9]+-dev.[0-9]+`; the reusable workflow takes the channel from the tag. It grants `contents: write` and `id-token: write`. One file is used because npm trusted publishing validates the caller's file name, and a new trusted publisher expires unless used within 2 days ([npm docs](https://docs.npmjs.com/trusted-publishers)). The release badge therefore also reflects dev releases. Workflows accept a `dry-run` input.

| Job | Permissions | Does |
| --- | --- | --- |
| verify | read | Tagged commit is on `main` (release) or `dev` (dev release). Release: manifest versions equal the tag. Public npm packages exist, else fail with the publish-gate reminder. |
| test | read | Full checks on all supported versions |
| pack | read | Dev release: stamp the version from the tag. `yarn pack`; upload the tarballs. |
| publish | `id-token: write` | `npm publish <tarball>` with `--access public` or `restricted` and `--tag latest`, `dev`, or `previous` (release older than the current latest). Skips versions already published, so a re-run completes a partial publish. |
| github-release | `contents: write` | git-cliff notes (`--current`; dev: `--unreleased`); dev releases are `--prerelease --latest=false` |
| cleanup (release only) | `contents: write` | After publish and release succeed: delete dev GitHub releases at or below `X.Y.Z`, keep all tags and later dev builds; print the npm deprecate commands in the job summary |

- Yarn installs, builds and packs; `npm publish` publishes. Yarn has an OIDC exchange ([source](https://github.com/yarnpkg/berry/blob/master/packages/plugin-npm/sources/npmHttpUtils.ts)) but cannot publish a prebuilt tarball, and the split keeps `id-token` away from install and build.
- OIDC does not cover `npm view` or `npm deprecate` ([npm docs](https://docs.npmjs.com/trusted-publishers)). CI cannot check that a private package exists, so a failed publish prints the reminder. Deprecation is run locally with the maintainer's npm login, instead of storing write tokens. Private repositories get no provenance.
- Rust: version check, tests, GitHub release, cleanup. Nothing is published to crates.io.

**Publish gate**, `gate <path>`, run before any release or dev tag:

1. Check each publishable package exists, using the local npm login. A missing package is first published manually (suggested version `0.0.0`).
2. Print the `npm trust github` command for `release.yml` with publish permission.
3. The maintainer runs it and `npm trust list`; both need 2FA and npm 11.15 or later ([docs](https://docs.npmjs.com/cli/v11/commands/npm-trust)).
4. Tag within 2 days. `gate` itself publishes and tags nothing.

### 15.7 This repository's own CI

- `ci.yml` (push to `dev`, pull requests to `dev` and `main`, manual):
  - `check`: `scripts/check.sh` on `ubuntu-latest` with Node 22, 24 and 26.
  - `check-windows`: the same on `windows-latest` with Node 24, `shell: bash`. The tool runs on the maintainer's Windows machine, and some tests only run there. Standard runners are free for public repositories ([billing](https://docs.github.com/en/billing/concepts/product-billing/github-actions)).
  - `fixtures-node`, `fixtures-rust`: call `./.github/workflows/checks.yml` on `test/fixtures/node-app` and `rust-app`. A fixture is a minimal project with its own stub `scripts/check.sh` and no dependencies or shared files; the shared scripts are covered by the tests.
  - `maintenance-dry-run`: calls `./.github/workflows/baseline-maintenance.yml` with `dry-run: true`.
- `maintenance.yml` (weekly, manual): `node scripts/node-schedule.mjs` fails when the `node-versions` default of `checks.yml` or the matrix of `ci.yml` differs from the lines that have entered LTS (`lts` date reached) and not reached their end date in the [release schedule](https://raw.githubusercontent.com/nodejs/Release/main/schedule.json). `--schedule <file>` reads a local copy. It exports `supportedLts(schedule, date) -> number[]` and `declaredVersions(yamlText) -> number[]`.
- `dependabot.yml`: `github-actions` only, with scoped commit prefix and grouping as in section 15.2.
- `release.yml`: unchanged except for action versions.

## 16. Repository rules

These apply to every project. Core rules are in the `AGENTS.md` block; detail is in `docs/CONVENTIONS.md`. Neither contains identities, email addresses, local paths or instructions for one agent product.

**Core (block), common:**

- Do not commit on `main` or `dev`. Work on `feature/`, `fix/` or `hotfix/` branches in worktrees, off `dev` (`hotfix/` off `main`).
- Merge commits only. Merge hotfixes into `main` and `dev`. Remove merged branches and worktrees.
- Only a commit that passed CI goes into `main`. Contributors other than code owners use pull requests.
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
- **Dependencies and security:** as in section 15.4; public repositories have `SECURITY.md`; secret scanning where available.
- **Files:** `.gitignore`, `.editorconfig`, `.gitattributes` (LF); `.github/FUNDING.yml`, with the repository's sponsorship button enabled; `README.md` with title, description, badges, installation, usage, license; badge rules for public and private; repository topics and matching npm `keywords`.
- **Licensing:** public `MIT`; private `UNLICENSED` with "All rights reserved".
- **Setup per clone:** `git config core.hooksPath .githooks`; Junie IDE guidelines path `AGENTS.md`. Never enable hooks through global Git config.
- **Shared files:** change them in baseline and `sync`, or list the path in `unmanaged`.

## 17. Deferred

Per-project CI options (runner, system packages) in `.baseline.json`; automatic branch-protection fallback; shared TypeScript and lint presets; asserting `Cargo.toml` fields; container registry cleanup automation; deployment; Rust binary assets; CI build caching; Dependabot cooldown; CI tokens for private-to-private dependencies; automatic merge of syncs; scheduling `fleet`; releasing repositories with both Node and Rust.

## 18. Not verified

- Rulesets on GitHub Pro private repositories. If refused, branch protection (included in Pro) is the fallback.
- Disabling forks on user-owned private repositories.
- That `GITHUB_TOKEN` cannot push workflow files (community reports only).
- That the Dependabot `ignore` wildcard matches the reusable workflow names in practice.
- Dependabot updating Cargo Git tags in practice.
- `job.workflow_sha` and `job.workflow_repository` in a run of the maintenance workflow, installing the pinned Corepack over a bundled one on hosted runners, and the Windows runner passing the tests. The first CI run shows these.
- That `gh api` reports failures as `HTTP nnn` in its error text, that reading a repository returns `pull_request_creation_policy`, and that the sponsorship toggle can be set on private repositories.
- OIDC and provenance with `npm publish <tarball>` from a separate job.
- npm refusing an implicit `latest` for an older version, and provenance needing a matching `repository` field.
- git-cliff output for dev tags, and its postprocessor wrapping `@` names.
- Junie and Air handling of nested instruction files, imports and size limits; Cursor's official behaviour (section 9).

## 19. Failure handling

| Failure | Handling |
| --- | --- |
| Bad baseline release | Projects stay pinned; `sync --to <older>` rolls back |
| File and lock edited together | `status` reports stale (weekly maintenance, `fleet`) |
| Lock or config deleted | `check.sh` fails; if both are deleted, `fleet` reports not adopted |
| Partial monorepo publish | Re-run the release; published versions are skipped |
| Schedule disabled by inactivity | `fleet` re-enables it |
| Trusted publisher expired | Delete and create it again |
