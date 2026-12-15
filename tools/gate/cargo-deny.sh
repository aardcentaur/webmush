#!/bin/sh
# Copyright (c) 2026 aardcentaur
# SPDX-License-Identifier: MIT

# The proxy's dependency gate: cargo-deny with proxy/deny.toml, offline
# (--frozen), so advisories are checked against the locally cached database.
# cargo-deny is optional: without it the stage is skipped (exit 77), which
# STRICT=1 counts as a failure, since this is the only license check on crates.
cd proxy || exit 2
if ! cargo deny --version >/dev/null 2>&1; then
  echo "cargo-deny is not installed (install it with: cargo install --locked cargo-deny)"
  exit 77
fi
exec cargo deny --frozen --color never check
