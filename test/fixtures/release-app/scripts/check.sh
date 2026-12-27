#!/bin/sh
# Stub checks of the release fixture: shows that both toolchains are set up.
set -eu

cd "$(dirname "$0")/.."

node --version
yarn install --immutable
# A mixed project runs the Rust checks in one matrix entry only.
if [ "${BASELINE_CHECK_ONLY:-}" != node ]; then
  cargo fmt --all --check
  cargo test --locked
fi
