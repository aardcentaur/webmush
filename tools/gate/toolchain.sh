#!/bin/sh
# Copyright (c) 2026 aardcentaur
# SPDX-License-Identifier: MIT

# First stage of `make check`: the tools the gate needs, at usable versions.
# Prints what it found; fails naming anything missing or too old.
#   node >= 24.12  type stripping, node:module stripTypeScriptTypes, import.meta.main
#   cargo, rustup  the proxy; the pinned toolchain is proxy/rust-toolchain.toml
#   npm packages   typescript, biome and the rest, installed from
#                  package-lock.json by `make deps`
fail=0
if node_version=$(node --version 2>/dev/null); then
  echo "node $node_version"
  node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>24||(a===24&&b>=12)?0:1)' \
    || { echo "node 24.12 or later is needed"; fail=1; }
else
  echo "node is not installed"; fail=1
fi
if cargo_version=$(cd proxy && cargo --version 2>/dev/null); then echo "$cargo_version (in proxy/)"; else echo "cargo is not installed"; fail=1; fi
if [ -x node_modules/.bin/tsc ] && [ -x node_modules/.bin/biome ]; then
  echo "typescript $(node_modules/.bin/tsc --version)"
  echo "$(node_modules/.bin/biome --version)"
else
  echo "the npm packages are not installed: run make deps"; fail=1
fi
exit $fail
