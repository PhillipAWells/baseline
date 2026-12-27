#!/bin/sh
# Stub checks of the Rust fixture: shows that Rust, rustfmt and Clippy are set up.
set -eu

cd "$(dirname "$0")/.."

cargo fmt --all --check
cargo clippy --all-targets --locked -- -D warnings
cargo test --locked
