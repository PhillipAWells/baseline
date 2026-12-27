#!/bin/sh
# Repository checks, shared by CI, the release workflow and the pre-push hook.
set -eu

cd "$(dirname "$0")/.."

status=0
fail() {
  printf 'FAIL: %s\n' "$1" >&2
  status=1
}

for f in \
  README.md CLAUDE.md CHANGELOG.md LICENSE SECURITY.md cliff.toml \
  .gitignore .editorconfig .gitattributes \
  .github/FUNDING.yml .github/dependabot.yml \
  .github/workflows/ci.yml .github/workflows/release.yml \
  .githooks/pre-push scripts/check.sh; do
  [ -f "$f" ] || fail "missing required file: $f"
done

list=$(mktemp)
trap 'rm -f "$list"' EXIT

# .git is a directory in a clone and a file in a worktree. Without it (before
# `git init`) every file is checked, because ignore rules cannot be applied.
if [ -e .git ]; then
  git -c core.quotePath=false ls-files --cached --others --exclude-standard >"$list"
else
  find . -type f ! -path './.git/*' >"$list"
fi

checked=0
shells=0
while IFS= read -r f; do
  # Tracked files deleted from the working tree are still listed.
  [ -f "$f" ] || continue
  checked=$((checked + 1))

  # grep -I treats binary files as non-matching; they may contain CR bytes.
  if grep -Iq . "$f" && [ "$(tr -dc '\r' <"$f" | wc -c)" -gt 0 ]; then
    fail "CRLF line endings: $f"
  fi

  first=$(head -n 1 "$f" | tr -d '\000\r')
  case "$f:$first" in
    *.sh:* | *:'#!/bin/sh'* | *:'#!/usr/bin/env sh'*)
      shells=$((shells + 1))
      sh -n "$f" || fail "shell syntax error: $f"
      ;;
  esac
done <"$list"

[ "$checked" -gt 0 ] || fail "no files were checked"

if [ "$status" -eq 0 ]; then
  printf 'OK: %s files checked, %s shell scripts parsed\n' "$checked" "$shells"
fi
exit "$status"
