# baseline

<!-- >>> baseline -->
## Shared rules

- Do not commit on `main` or `dev`, except the first commit of a new repository. Work in a worktree on a `feature/` or `fix/` branch off `dev`, or a `hotfix/` branch off `main`.
- Use merge commits only. Merge hotfixes into both `main` and `dev`. Remove merged branches and worktrees.
- Merge into `main` only a commit that passed CI, and only with the maintainer's explicit approval each time. Contributors who are not code owners use pull requests.
- Use Conventional Commits. Add no AI attribution or contributor credits.
- Run `sh scripts/check.sh` and pass it before pushing.
- Never use `--no-verify`, force-push or `git add -A`.
- Create release or dev release tags only when asked.
- Do not hand-edit `CHANGELOG.md`, files listed in `baseline.lock` or text between baseline markers.
- Update `README.md`, `SPEC.md` and `AGENTS.md` in the same change as the code they describe.
- Keep `AGENTS.md` to direct instructions. Point to documents by path.
- Never commit secrets.
- Read `CHANGELOG.md` and `git log` when you need history.
- Read `SPEC.md`, if present, before changing public behaviour.
- Read `docs/CONVENTIONS.md` before releasing, publishing, adding a dependency, or changing licensing, badges or repository settings.
<!-- <<< baseline -->

## Project

Single source of the files, git hooks, agent instructions and CI workflows shared across repositories.

- This repository is public. Never add private information, private repository names, email addresses or machine-specific paths.
- Check: `sh scripts/check.sh`
- Test only: `node --test`
- CLI: `node scripts/baseline.mjs <init|sync|status> <project-path> [options]`; `--help` lists the options.
- Publish gate, before a release or dev release tag in another project: `node scripts/baseline.mjs gate <project-path>`
- Repository settings: `node scripts/baseline.mjs settings <owner/repo>` checks only. Add `--apply` only when the user asks.
- All repositories: `node scripts/baseline.mjs fleet`. Its output names private repositories; never copy it into this repository.
- Use Node 22 or later. Add no npm dependencies.
- Edit shared files in `shared/`, never only in the root copy or block. Then update the root copy or block to match.
- Add no `.baseline.json` or `baseline.lock` to this repository, apart from `test/fixtures/release-app/.baseline.json`.
- Hook setup, once per clone, run by the user: `git config core.hooksPath .githooks`

To release `vX.Y.Z`:

1. On a work branch off `dev`, run `git cliff --tag vX.Y.Z -o CHANGELOG.md`.
2. Commit it as `chore(release): vX.Y.Z`, merge into `dev`, then merge `dev` into `main`.
3. Tag the commit on `main`.
4. After the tag is published, fast-forward `dev` to `main` (`--ff-only`) and push `dev`. If `dev` has diverged, merge `main` into `dev` instead, then push.

## Read on demand

- `README.md`: before changing installation or usage.
- `SPEC.md` sections 4 and 13: before changing `manifest.json` or `shared/`.
- `SPEC.md` sections 10 and 11: before changing `scripts/`.
- `SPEC.md` section 14: before writing tests in `test/`.
- `SPEC.md` section 15: before changing workflows, `shared/templates/`, `settings.json`, or the drift, release or settings code.
