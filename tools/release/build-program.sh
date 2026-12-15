#!/bin/sh
# Copyright (c) 2026 aardcentaur
# SPDX-License-Identifier: MIT

# Builds one of the proxy's programs in release mode, offline and locked:
#
#   tools/release/build-program.sh [--target <triple>] [webmush-single | webmush-proxy]
#
# The program is webmush-single (the single-MUD program) when none is named.
#
# Without --target it builds for the machine it runs on:
# - on macOS, the plain native build (cargo build --release);
# - on Linux, a static program for this machine's CPU,
#   x86_64-unknown-linux-musl or aarch64-unknown-linux-musl by `uname -m`.
#   A static program carries its own C library, so it runs on any Linux
#   distribution for that CPU whatever C library version the system has,
#   and linking it needs no C compiler on the build machine;
# - on any other system it stops.
# With --target x86_64-unknown-linux-musl or aarch64-unknown-linux-musl it
# builds that static Linux program, from macOS or from Linux. No other
# triple is accepted.
#
# The environment is passed through to the build: WEBMUSH_SINGLE_WEB_DIR and
# WEBMUSH_SINGLE_DEFAULTS for webmush-single, WEBMUSH_WEB_DIR for
# webmush-proxy, and CARGO_TARGET_DIR (an absolute path) for where cargo puts
# its output. Prints the built file's path on the last line; everything else
# goes to standard error.
#
# A static Linux program is linked by the toolchain's own rust-lld with the C
# runtime (musl) that comes with the target's standard library, so no C
# toolchain is needed. The proxy's toolchain file pins one compiler version;
# the target's standard library may be installed under another toolchain of
# the same version (such as `stable`), which is used only if its rustc is the
# very same release, so the program is built by the compiler the gate checks.
# The result is checked to be a static 64-bit ELF executable for that CPU (no
# program interpreter), read from its ELF header with od, so no `file`
# command is needed. Nothing is downloaded: when the target's standard
# library is missing it says which command installs it.
set -eu

say() { echo "build-program: $*" >&2; }
stop() {
  say "$@"
  exit "${STATUS:-1}"
}

TARGET=""
BIN=webmush-single
while [ $# -gt 0 ]; do
  case "$1" in
    --target)
      [ $# -ge 2 ] || STATUS=2 stop "--target needs a target triple"
      TARGET="$2"
      shift 2
      ;;
    webmush-single | webmush-proxy)
      BIN="$1"
      shift
      ;;
    *)
      STATUS=2 stop "usage: tools/release/build-program.sh [--target <triple>]" \
        "[webmush-single | webmush-proxy]; unexpected '$1'"
      ;;
  esac
done

os=$(uname -s)
case "$os" in
  Darwin | Linux) ;;
  *) STATUS=2 stop "builds on macOS and Linux only; this system is $os" ;;
esac

case "$TARGET" in
  "")
    if [ "$os" = Linux ]; then
      cpu=$(uname -m)
      case "$cpu" in
        x86_64 | amd64) TARGET=x86_64-unknown-linux-musl ;;
        aarch64 | arm64) TARGET=aarch64-unknown-linux-musl ;;
        *) STATUS=2 stop "no static Linux target for this CPU ($cpu)" ;;
      esac
    fi
    ;;
  x86_64-unknown-linux-musl | aarch64-unknown-linux-musl) ;;
  *)
    STATUS=2 stop "the target is x86_64-unknown-linux-musl or aarch64-unknown-linux-musl" \
      "(a static Linux executable); asked for '$TARGET'"
    ;;
esac

cd "$(dirname "$0")/../../proxy"
out_dir="${CARGO_TARGET_DIR:-$(pwd)/target}"

# The native build on macOS.
if [ -z "$TARGET" ]; then
  say "$BIN for this machine with $(rustc --version)"
  cargo build --offline --locked --release -p "$BIN" >&2
  echo "$out_dir/release/$BIN"
  exit 0
fi

command -v rustup >/dev/null 2>&1 ||
  stop "rustup is not on PATH; it is needed to find the $TARGET standard library"
pinned=$(rustc --version)
toolchain=""
for t in $(rustup toolchain list | awk '{print $1}'); do
  if rustup +"$t" target list --installed 2>/dev/null | grep -qx "$TARGET" &&
    [ "$(rustc +"$t" --version 2>/dev/null)" = "$pinned" ]; then
    toolchain="$t"
    break
  fi
done
if [ -z "$toolchain" ]; then
  say "no installed toolchain has the $TARGET standard library with the pinned"
  say "compiler ($pinned). To install it (a download; this script downloads"
  say "nothing), run in proxy/: rustup target add $TARGET"
  exit 1
fi
host=$(rustc +"$toolchain" -vV | sed -n 's/^host: //p')
lld="$(rustc +"$toolchain" --print sysroot)/lib/rustlib/$host/bin/rust-lld"
[ -x "$lld" ] || stop "the toolchain has no rust-lld at $lld"
say "$BIN for $TARGET with toolchain $toolchain ($pinned), linker rust-lld"

# CARGO_TARGET_<TRIPLE>_LINKER, the triple in capitals with `_` for `-`.
linker_var="CARGO_TARGET_$(echo "$TARGET" | tr 'a-z-' 'A-Z_')_LINKER"
env "$linker_var=$lld" \
  cargo +"$toolchain" build --offline --locked --release -p "$BIN" --target "$TARGET" >&2

bin="$out_dir/$TARGET/release/$BIN"
[ -f "$bin" ] || stop "cargo made no $bin"

# The bytes of $bin from offset $1, $2 of them, as one little-endian number.
le() {
  od -An -tu1 -j "$1" -N "$2" "$bin" | awk '
    { for (i = 1; i <= NF; i++) b[n++] = $i }
    END { v = 0; for (i = n - 1; i >= 0; i--) v = v * 256 + b[i]; printf "%d\n", v }'
}
case "$TARGET" in
  x86_64-*) machine=62 cpu_name=x86-64 ;;
  aarch64-*) machine=183 cpu_name=aarch64 ;;
esac
magic=$(od -An -tx1 -N 4 "$bin" | tr -d ' \n')
# ELF magic, 64-bit class (byte 4 is 2), little-endian (byte 5 is 1), an
# executable or position-independent executable (type 2 or 3), that CPU.
if [ "$magic" != 7f454c46 ] || [ "$(le 4 1)" != 2 ] || [ "$(le 5 1)" != 1 ] ||
  { [ "$(le 16 2)" != 2 ] && [ "$(le 16 2)" != 3 ]; } || [ "$(le 18 2)" != "$machine" ]; then
  stop "$bin is not a 64-bit ELF executable for $cpu_name"
fi
# A program that needs a dynamic loader names it in a PT_INTERP (type 3)
# program header; a static one has none.
phoff=$(le 32 8)
phentsize=$(le 54 2)
phnum=$(le 56 2)
i=0
while [ "$i" -lt "$phnum" ]; do
  if [ "$(le $((phoff + i * phentsize)) 4)" = 3 ]; then
    stop "$bin is not static: it names a program interpreter (dynamic loader)"
  fi
  i=$((i + 1))
done
say "a static 64-bit ELF executable for $cpu_name ($phnum program headers, no interpreter)"
echo "$bin"
