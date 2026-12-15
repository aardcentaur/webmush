#!/usr/bin/env bash
# Copyright (c) 2026 aardcentaur
# SPDX-License-Identifier: MIT

# vm/tools/record-checksums.sh -- (re)write vm/sources.sha256, the pinned list
# of every pristine input file the VM build reads, with its SHA-256.
#
# Run this ONLY when a library is deliberately updated (and review the diff of
# vm/sources.sha256 in the same change). vm/build.sh refuses to build if any
# listed file is missing or differs.
#
# Paths are relative to the repository root. The file groups (one per library)
# are listed in vm/sources.list; this script expands that list.
set -euo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
cd "$ROOT"
out="$HERE/sources.sha256"
# sha256sum where the system has one, else shasum; both print "<hex>  <name>".
if command -v sha256sum >/dev/null 2>&1; then sha256() { sha256sum "$@"; }; else sha256() { shasum -a 256 "$@"; }; fi
tmp="$out.tmp"
# sources.list: "<group> <glob relative to the repo root>" per line
while read -r group glob; do
  [[ -z "$group" || "$group" == \#* ]] && continue
  # shellcheck disable=SC2086
  for f in $glob; do
    [[ -f "$f" ]] || { echo "record-checksums: no file matches $glob" >&2; exit 1; }
    printf '%s  %s\n' "$(sha256 "$f" | cut -d' ' -f1)" "$f"
  done
done < "$HERE/sources.list" | LC_ALL=C sort -k2 -u > "$tmp"
mv "$tmp" "$out"
echo "wrote $out ($(wc -l < "$out" | tr -d ' ') files)"
