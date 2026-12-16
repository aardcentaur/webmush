#!/bin/sh
# Copyright (c) 2026 aardcentaur
# SPDX-License-Identifier: MIT

# `make toolchain`: Emscripten in .toolchain/emsdk, which git ignores, for the
# VM build (vm/build.sh).
#
#   1. emsdk, Emscripten's installer, is checked out at EMSDK_COMMIT (its tag
#      for EMSCRIPTEN). emsdk checks what it downloads against the release
#      hashes in that commit, and brings its own Node and Python.
#   2. `emsdk install` and `emsdk activate` put that Emscripten in place
#      (about 1.5 GB).
#   3. The VM is built once with Emscripten's cache writable
#      (vm/build.sh --warm-cache), so that every system library it links is
#      in the cache. Every later build uses the cache frozen. This step reads
#      the sources `make external` fetches: run that first.
#
# What is already there and right is left alone: an emsdk whose emcc is
# EMSCRIPTEN is reported present and nothing is done. Anything else at
# .toolchain/emsdk stops the script with nothing changed. A failed install
# removes the folder it made.

set -eu

EMSCRIPTEN=7.0.3
EMSDK_COMMIT=6f5f24bb9f054458008a460357f4c012f5808513
EMSDK_GIT=https://github.com/emscripten-core/emsdk.git
DIR=.toolchain/emsdk

# Sourced from inside the emsdk: in dash, emsdk_env.sh cannot find its own folder.
emcc_version() {
  # shellcheck disable=SC1091
  (cd "$DIR" && . ./emsdk_env.sh >/dev/null 2>&1 && emcc --version 2>/dev/null | head -n 1 |
    sed -E 's/.* ([0-9]+\.[0-9]+\.[0-9]+)( .*)?$/\1/') || true
}

if [ -f "$DIR/emsdk_env.sh" ]; then
  have=$(emcc_version)
  if [ "$have" = "$EMSCRIPTEN" ]; then
    echo "emsdk: present (Emscripten $EMSCRIPTEN in $DIR)"
    exit 0
  fi
  echo "emsdk: $DIR holds Emscripten '${have:-none}', not $EMSCRIPTEN; nothing was changed"
  echo "emsdk: remove $DIR and run make toolchain again to install $EMSCRIPTEN"
  exit 1
fi
if [ -e "$DIR" ]; then
  echo "emsdk: $DIR exists and is not an emsdk; nothing was changed"
  exit 1
fi

mkdir -p .toolchain
mkdir "$DIR"
trap 'echo "emsdk: install failed; removing $DIR"; rm -rf "$DIR"' EXIT

echo "emsdk: checking out emsdk $EMSDK_COMMIT"
git -C "$DIR" init -q
git -C "$DIR" remote add origin "$EMSDK_GIT"
git -C "$DIR" fetch -q --depth 1 origin "$EMSDK_COMMIT"
git -C "$DIR" -c advice.detachedHead=false checkout -q --detach "$EMSDK_COMMIT"

echo "emsdk: installing Emscripten $EMSCRIPTEN"
(cd "$DIR" && ./emsdk install "$EMSCRIPTEN" && ./emsdk activate "$EMSCRIPTEN")
have=$(emcc_version)
if [ "$have" != "$EMSCRIPTEN" ]; then
  echo "emsdk: emcc reports '${have:-nothing}' after the install, not $EMSCRIPTEN"
  exit 1
fi
trap - EXIT

echo "emsdk: building the VM once to fill Emscripten's cache"
vm/build.sh --force --apicheck --warm-cache
echo "emsdk: Emscripten $EMSCRIPTEN installed in $DIR"
