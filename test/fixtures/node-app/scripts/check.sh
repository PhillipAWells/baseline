#!/bin/sh
# Stub checks of the Node fixture: shows that Node and Yarn are set up.
set -eu

cd "$(dirname "$0")/.."

node --version
yarn install --immutable
