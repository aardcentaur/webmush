#!/usr/bin/env bash
# Copyright (c) 2026 aardcentaur
# SPDX-License-Identifier: MIT

# vm/build.sh -- the production build of WebMUSH's WebAssembly module.
#
#   vm/build.sh            build if any input changed, else say "up to date"
#   vm/build.sh --force    build even if nothing changed
#   vm/build.sh --apicheck also link vm/build/apicheck/webmush-vm.{js,wasm}:
#                          the module with Lua's API checks on (lapi.c and
#                          ldebug.c compiled with LUA_USE_APICHECK), for the
#                          lpeg regression's packed mode (vm/test/lpeg-regress.mjs).
#                          Tests only, never shipped; not built by default.
#   vm/build.sh --warm-cache
#                          let Emscripten build any system library missing
#                          from its cache (`make toolchain` runs this once
#                          after installing Emscripten); otherwise the cache
#                          is used frozen
#
# Writes
#   vm/dist/webmush-vm.js, vm/dist/webmush-vm.wasm   the module (ignored by git),
#       whose `bc` library is MUSHclient's on bc 7.1.0's number code
#       (src/lbc_bcl.c and bcl, bc's library form)
#   vm/dist/BUILD.json                             versions, checksums, sizes
#   vm/build/webmush-vm.map                        the linker's map of the
#       module, read by the test of which bc objects it holds
#   vm/build/probe/webmush-vm.{js,wasm}             TEST BUILD (the same sources
#       and patches plus the depth-probe hooks; see vm/test/c/probe.c). Used
#       by the tests only, never shipped.
#   vm/build/...                                   scratch (ignored by git)
#
# Steps, each of which stops the build on failure:
#   1. Emscripten must be exactly $EXPECTED_EMSCRIPTEN (from .toolchain/emsdk,
#      which `make toolchain` installs). Its cache is used frozen
#      (EM_FROZEN_CACHE=1) unless --warm-cache: nothing under .toolchain/ is
#      written; a missing system library is an error, not a rebuild.
#   2. Every pristine input in vm/sources.sha256 must match its checksum.
#   3. If the hash of all inputs equals the last build's, stop: up to date.
#   4. The pristine files are copied to vm/build/src (a fresh copy every time).
#   5. vm/patches/NN-*.patch are applied in order with `patch -p1 -F0`; any
#      patch that does not apply exactly (failed hunk, fuzz, offset, already
#      applied) stops the build.
#   6. Compile (objects are reused only if their source, flags and headers are
#      unchanged), link the module and the test build from the one set of
#      objects. The sources are C and C++, and the link takes Emscripten's
#      C++ library with its C library.
#
# Works offline: it reads only this repository (including the public-domain
# sources kept in third_party/), .toolchain/ and the folders of external/ that
# vm/sources.list names.
#
# Every change to third-party source is a patch in vm/patches/, whose header
# says what it changes and why. The changes that are not source edits are build
# settings, marked below with "Build setting:".
set -euo pipefail

EXPECTED_EMSCRIPTEN="7.0.3"

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
BUILD="$HERE/build"
DIST="$HERE/dist"
JOBS="${JOBS:-6}"
FORCE=0
APICHECK=0
WARM_CACHE=0
for a in "$@"; do
  case "$a" in
    --force) FORCE=1 ;;
    --apicheck) APICHECK=1 ;;
    --warm-cache) WARM_CACHE=1 ;;
    *) echo "vm-build: unknown option $a" >&2; exit 2 ;;
  esac
done

say() { echo "vm-build: $*"; }
die() { echo "vm-build: ERROR: $*" >&2; exit 1; }
# SHA-256 with whichever tool the system has: sha256sum where there is one
# (GNU coreutils; some Linux systems have no shasum), else shasum. Both print
# the same "<hex>  <name>" lines and accept -c --quiet, so hashes and cache
# keys come out the same with either.
if command -v sha256sum >/dev/null 2>&1; then SHA256_TOOL="sha256sum"; else SHA256_TOOL="shasum -a 256"; fi
sha256() { $SHA256_TOOL "$@"; }

# ---------------------------------------------------------------- 1. toolchain
EMSDK="$ROOT/.toolchain/emsdk"
[[ -f "$EMSDK/emsdk_env.sh" ]] || die "no Emscripten at $EMSDK: run make toolchain"
# shellcheck disable=SC1091
. "$EMSDK/emsdk_env.sh" >/dev/null 2>&1
if (( WARM_CACHE )); then unset EM_FROZEN_CACHE; else export EM_FROZEN_CACHE=1; fi
command -v emcc >/dev/null || die "emcc not found after sourcing $EMSDK/emsdk_env.sh"
have="$(emcc --version 2>/dev/null | head -1 | sed -E 's/.* ([0-9]+\.[0-9]+\.[0-9]+)( .*)?$/\1/')"
[[ "$have" == "$EXPECTED_EMSCRIPTEN" ]] ||
  die "Emscripten $EXPECTED_EMSCRIPTEN required, found '$have' (first line of emcc --version: $(emcc --version 2>&1 | head -1))"

# ------------------------------------------------------------- 2. checksums
[[ -s "$HERE/sources.sha256" ]] || die "vm/sources.sha256 missing"
if ! (cd "$ROOT" && sha256 -c --quiet "$HERE/sources.sha256"); then
  die "pristine sources do not match vm/sources.sha256 (see the lines above; make external fetches them)"
fi
nsrc=$(wc -l < "$HERE/sources.sha256" | tr -d ' ')

# per-library digests: SHA-256 of that library's lines of sources.sha256
lib_of() {
  case "$1" in
    external/lua-5.1.4/*) echo lua-5.1.4 ;;
    external/LuaBitOp-1.0.3/*) echo LuaBitOp-1.0.3 ;;
    external/luasocket-3.1.0/*) echo luasocket-3.1.0 ;;
    external/lua5.1-tests/*) echo lua5.1-tests ;;
    external/mushclient-fiendish/pcre/*) echo pcre-8.45 ;;
    external/mushclient-fiendish/sqlite3/*) echo sqlite-3.50.1 ;;
    external/mushclient-fiendish/zlib/*) echo zlib-1.3.1 ;;
    external/mushclient-fiendish/png/*) echo libpng-1.6.37 ;;
    external/mushclient-fiendish/scripting/lpeg/*) echo lpeg-1.0.0 ;;
    external/mushclient-fiendish/*) echo mushclient-fiendish-50882fa ;;
    third_party/openwall-md5/*) echo openwall-md5 ;;
    third_party/crypto-algorithms/*) echo crypto-algorithms-sha256 ;;
    external/gavinhoward-bc/*) echo bc-7.1.0 ;;
    *) echo other ;;
  esac
}
digests() {
  local line f lib
  while IFS= read -r line; do
    f="${line#*  }"; lib="$(lib_of "$f")"
    printf '%s\t%s\n' "$lib" "$line"
  done < "$HERE/sources.sha256" | LC_ALL=C sort -t$'\t' -k1,1 -s |
  awk -F'\t' -v sum="$SHA256_TOOL" '{ if ($1 != cur) { if (cur != "") close(cmd); cur = $1; cmd = sum " | cut -c1-64 | sed \"s/^/" $1 " /\"" } print $2 | cmd } END { close(cmd) }'
}

# ------------------------------------------------------------- 3. up to date?
hash_files() { # sha256 of the names and contents of the given files, in order
  local f
  for f in "$@"; do printf '%s\n' "${f#"$HERE"/}"; sha256 < "$f"; done | sha256 | cut -c1-64
}
VM_INPUTS=("$HERE/build.sh" "$HERE/sources.sha256")
while IFS= read -r f; do VM_INPUTS+=("$f"); done < <(
  cd "$HERE" && find patches src test/c -type f \( -name '*.patch' -o -name '*.c' -o -name '*.cpp' -o -name '*.h' \) | LC_ALL=C sort | sed "s|^|$HERE/|")
INPUT_HASH="$( { echo "emscripten $have"; hash_files "${VM_INPUTS[@]}"; } | sha256 | cut -c1-64)"

OUTPUTS=("$DIST/webmush-vm.js" "$DIST/webmush-vm.wasm"
  "$DIST/BUILD.json" "$BUILD/probe/webmush-vm.js" "$BUILD/probe/webmush-vm.wasm")
uptodate=1
for f in "${OUTPUTS[@]}"; do [[ -f "$f" ]] || uptodate=0; done
[[ -f "$BUILD/input.hash" && "$(cat "$BUILD/input.hash")" == "$INPUT_HASH" ]] || uptodate=0
if (( APICHECK )); then
  [[ -f "$BUILD/apicheck/webmush-vm.js" && -f "$BUILD/apicheck/input.hash" &&
     "$(cat "$BUILD/apicheck/input.hash")" == "$INPUT_HASH" ]] || uptodate=0
fi
if (( uptodate && !FORCE )); then
  say "up to date (Emscripten $have, $nsrc pristine files verified, inputs $INPUT_HASH)"
  exit 0
fi
t0=$(date +%s)
say "Emscripten $have; $nsrc pristine files verified; building (inputs $INPUT_HASH)"
rm -f "$BUILD/input.hash"

# ----------------------------------------------------- 4. scratch source tree
S="$BUILD/src"
rm -rf "$S"
mkdir -p "$S"
while IFS= read -r line; do
  f="${line#*  }"
  case "$f" in
    external/lua5.1-tests/*) continue ;;            # read by the tests in place
    external/lua-5.1.4/*|external/LuaBitOp-1.0.3/*|external/luasocket-3.1.0/*) d="${f#external/}" ;;
    external/mushclient-fiendish/*) d="mushclient-fiendish/${f#external/mushclient-fiendish/}" ;;
    third_party/openwall-md5/*|third_party/crypto-algorithms/*) d="${f#third_party/}" ;;
    external/gavinhoward-bc/*) d="bc-7.1.0/${f#external/gavinhoward-bc/}" ;;
    *) die "unexpected path in sources.sha256: $f" ;;
  esac
  mkdir -p "$S/$(dirname "$d")"
  cp "$ROOT/$f" "$S/$d"
done < "$HERE/sources.sha256"
chmod -R u+w "$S"

# ------------------------------------------------------------ 5. the patches
shopt -s nullglob
PATCHES=("$HERE"/patches/[0-9][0-9]-*.patch)
shopt -u nullglob
(( ${#PATCHES[@]} > 0 )) || die "no patches in vm/patches"
for p in "${PATCHES[@]}"; do
  name="$(basename "$p")"
  # --verbose: Apple's patch reports an offset only in verbose mode. Lines
  # starting with "|" quote the patch's own header and are not checked.
  if ! out="$(cd "$S" && patch -p1 -F0 -N --dry-run --verbose -i "$p" 2>&1)"; then
    die "patch $name does not apply:"$'\n'"$out"
  fi
  if grep -v '^|' <<<"$out" | grep -Eiq 'offset|fuzz|fail|reversed|malformed|ignor|garbage'; then
    die "patch $name does not apply cleanly:"$'\n'"$out"
  fi
  (cd "$S" && patch -p1 -F0 -N --no-backup-if-mismatch -s -i "$p") || die "patch $name failed"
  say "applied $name"
done

# --------------------------------------------------------------- 6. compile
LUA="$S/lua-5.1.4/src"
M="$S/mushclient-fiendish"
SRC="$HERE/src"
TC="$HERE/test/c"
OBJ="$BUILD/obj"
mkdir -p "$OBJ" "$BUILD/probe" "$DIST"

# Build setting: optimisation level 2, never -Os (the size setting
# miscomputes two Lua test cases); native WebAssembly exceptions in the
# original (legacy) encoding for setjmp/longjmp, which work in every browser
# engine and keep nesting depth about twice that of JavaScript emulation.
CFLAGS=(-O2 -w -fwasm-exceptions -sSUPPORT_LONGJMP=wasm -sWASM_LEGACY_EXCEPTIONS=1)
# Build setting: C++ files are compiled as C++14. MUSHclient's project sets no
# language standard, and C++14 is its compiler's default.
CXX="-std=c++14"
MS="-fms-extensions"   # MUSHclient's C files: backslash includes, __int64
PCREF="-DHAVE_CONFIG_H -I$M/pcre"
# Build setting: PCRE's nested-group limit (PARENS_NEST_LIMIT, stock 250)
# lowered to 50, because PCRE's compiler exhausts Safari's stack at about 190
# to 220 nested groups. A definition, so PCRE's source is not edited.
PARENS="-DPARENS_NEST_LIMIT=50"

LUA_CORE="lapi lcode ldebug ldo ldump lfunc lgc llex lmem lobject lopcodes
  lparser lstate lstring ltable ltm lundump lvm lzio
  lauxlib lbaselib ldblib liolib lmathlib loslib ltablib lstrlib loadlib linit"
PCRE_SRC="pcre_chartables pcre_compile pcre_config pcre_dfa_exec
  pcre_fullinfo pcre_get pcre_globals pcre_maketables pcre_newline
  pcre_ord2utf8 pcre_refcount pcre_study pcre_tables pcre_ucd
  pcre_valid_utf8 pcre_version pcre_xclass"
ZLIB_SRC="adler32 compress crc32 deflate gzclose gzlib gzread gzwrite inffast
  inflate inftrees trees uncompr zutil"
PNG_SRC="png pngerror pngget pngmem pngpread pngread pngrio pngrtran pngrutil
  pngset pngtrans pngwio pngwrite pngwtran pngwutil"
LPEG_SRC="lpcap lpcode lptree lpvm"
BCL_SRC="data library num rand vector vm"
BCL="$S/bc-7.1.0"
LSOCK="$S/luasocket-3.1.0"
# bc's library build (bcl), as bc's configure.sh --library and Makefile.in
# compile it: a release build (NDEBUG), bc and dc on, extra math on (the
# library build always has it), history and NLS off, no line library.
# Build setting: bcl.h uses ssize_t without including <sys/types.h>, which
# glibc's <stdlib.h> pulls in and the C library here does not, so it is
# forced in. Build setting: bcl and its binding (src/lbc_bcl.c) are built for
# size (-Os, which overrides -O2 for these files only): they are the one
# place in the module where size matters more than speed, and their results
# were checked to be the same as at -O2.
BCLF="-Os -include sys/types.h -DNDEBUG -D_POSIX_C_SOURCE=200809L -D_XOPEN_SOURCE=700
  -DBC_ENABLED=1 -DDC_ENABLED=1 -I$BCL/include -DBUILD_TYPE=A -DEXECPREFIX= -DMAINEXEC=bc
  -DBC_NUM_KARATSUBA_LEN=32 -DBC_ENABLE_NLS=0 -DBC_ENABLE_EXTRA_MATH=1 -DBC_ENABLE_HISTORY=0
  -DBC_ENABLE_LIBRARY=1 -DBC_ENABLE_MEMCHECK=0 -DBC_ENABLE_AFL=0 -DVERSION=7.1.0
  -DBC_ENABLE_OSSFUZZ=0 -DBC_DEFAULT_BANNER=0 -DBC_DEFAULT_SIGINT_RESET=1
  -DBC_DEFAULT_TTY_MODE=1 -DBC_DEFAULT_PROMPT=1 -DBC_DEFAULT_EXPR_EXIT=1
  -DBC_DEFAULT_DIGIT_CLAMP=0 -DDC_DEFAULT_SIGINT_RESET=1 -DDC_DEFAULT_TTY_MODE=0
  -DDC_DEFAULT_PROMPT=0 -DDC_DEFAULT_EXPR_EXIT=1 -DDC_DEFAULT_DIGIT_CLAMP=0"
BCLF="$(echo $BCLF)"

# One line per object: "<set>|<object>|<flags>|<source>|<extra dependency>"
#   set: both = in the module and the test build; prod = module only;
#        probe = test build only (replaces the prod object of the same role);
#        api = the API-check build only (replaces the object of the same
#        source in the module's set; linked only with --apicheck).
sources() {
  local f zx
  for f in $LUA_CORE; do
    if [[ $f == lparser ]]; then
      echo "prod|lua_lparser||$LUA/lparser.c|"
      echo "probe|lua_lparser_probe|-include $TC/parse_probe.h|$LUA/lparser.c|$TC/parse_probe.h"
    else
      case $f in
        # Build setting: Lua's file calls go to the module's file layer
        # (src/store_io.c), which uses the host's store once one is attached.
        liolib|lauxlib|loslib|loadlib)
          echo "both|lua_$f|-include $SRC/compat/store_stdio.h|$LUA/$f.c|" ;;
        *) echo "both|lua_$f||$LUA/$f.c|" ;;
      esac
    fi
    # Lua's API checks (luai_apicheck -> assert) live in lapi.c and ldebug.c
    case $f in lapi|ldebug) echo "api|lua_${f}_apicheck|-DLUA_USE_APICHECK|$LUA/$f.c|" ;; esac
  done
  echo "both|bitop||$S/LuaBitOp-1.0.3/bit.c|"
  # LuaSocket 3.1.0's `socket.core` and `mime.core`, unchanged; the network
  # modules that luasocket.c opens are src/luasocket_standins.c. compat.c has
  # the Lua 5.2 functions they use.
  # Build setting: timeout.c's nanosleep is named webmush_nanosleep
  # (src/luasocket_standins.c), which asks the host to sleep and sees a stop.
  for f in luasocket auxiliar except mime compat; do echo "both|luasocket_$f||$LSOCK/$f.c|"; done
  echo "both|luasocket_timeout|-Dnanosleep=webmush_nanosleep|$LSOCK/timeout.c|"
  echo "both|luasocket_standins|-I$LSOCK|$SRC/luasocket_standins.c|"
  for f in $PCRE_SRC; do
    case $f in
      pcre_compile|pcre_config)
        echo "prod|$f|$PCREF $PARENS|$M/pcre/$f.c|"
        echo "probe|${f}_probe|$PCREF -DPARENS_NEST_LIMIT=webmush_pcre_parens_limit -include $TC/parens_limit.h|$M/pcre/$f.c|$TC/parens_limit.h" ;;
      *) echo "both|$f|$PCREF|$M/pcre/$f.c|" ;;
    esac
  done
  # The hybrid PCRE matcher (patch 05) as webmush_pcre_exec_hybrid, its added
  # file, and the single entry point.
  echo "both|pcre_exec_hybrid|$PCREF -DWEBMUSH_HYBRID -Dpcre_exec=webmush_pcre_exec_hybrid|$M/pcre/pcre_exec.c|"
  echo "both|pcre_match_heap|$PCREF|$SRC/pcre_match_heap.c|$M/pcre/pcre_exec.c"
  echo "prod|pcre_glue|-I$M/pcre|$SRC/pcre_glue.c|"
  echo "probe|pcre_glue_probe|-I$M/pcre -DWEBMUSH_PROBE|$SRC/pcre_glue.c|"
  # Exactly as MUSHclient builds SQLite: through its options wrapper.
  # Build setting: SQLite's JSON nesting limit (stock 1,000, a constant) is
  # a variable the module sets from the expression depth (src/sqlite_service.c),
  # because the safe depth differs by browser engine.
  SQJ="-DSQLITE_JSON_MAX_DEPTH=webmush_json_max_depth -include $SRC/compat/sqlite_json_depth.h"
  echo "prod|sqlite3|$SQJ|$M/sqlite3/sqlite3_wrapper.c|$M/sqlite3/sqlite3.c"
  echo "probe|sqlite3_probe|-DSQLITE_MAX_EXPR_DEPTH=100000 $SQJ|$M/sqlite3/sqlite3_wrapper.c|$M/sqlite3/sqlite3.c"
  # HAVE_UNISTD_H is zlib's own configure switch (MUSHclient's zconf.h is set
  # up for Windows). gz*.c also need compat/zlib_crt.h.
  for f in $ZLIB_SRC; do
    case $f in
      gz*) zx="-DHAVE_UNISTD_H -include $SRC/compat/zlib_crt.h" ;;
      *)   zx="-DHAVE_UNISTD_H" ;;
    esac
    echo "both|z_$f|$zx|$M/zlib/$f.c|"
  done
  for f in $PNG_SRC; do echo "both|$f||$M/png/$f.c|"; done
  # Scaled alpha blending for miniwindow images: the file from Fiendish's
  # MUSHclient unchanged, and its entry point for the host.
  echo "both|miniwindow_alpha_blend|$CXX|$M/miniwindow_alpha_blend.cpp|"
  echo "both|alpha_blend|$CXX -I$M|$SRC/alpha_blend.cpp|"
  # Image decoding from Fiendish's MUSHclient, compiled unchanged against the
  # shim for the Windows headers in compat/windows, with the shim's
  # definitions and the entry point for the host.
  WIN="-I$SRC/compat/windows"
  echo "both|image_loaders|$CXX $MS $WIN|$M/image_loaders.cpp|"
  echo "both|windows_standins|$CXX|$SRC/compat/windows_standins.cpp|"
  echo "both|image_decode|$CXX $WIN -I$M|$SRC/image_decode.cpp|"
  # MUSHclient's Double Metaphone, compiled unchanged against the stand-in for
  # its MFC header in compat/mfc, and its entry point for the host. $M comes
  # first so that compat/mfc/dmetaph.h finds MUSHclient's Dmetaph.h.
  MFC="-I$M -I$SRC/compat/mfc"
  echo "both|dmetaph|$CXX $MFC|$M/Dmetaph.cpp|"
  echo "both|metaphone|$CXX $MFC|$SRC/metaphone.cpp|"
  # MUSHclient's blend modes and color conversion, from Fiendish's MUSHclient
  # unchanged, and the entry points for the host.
  # MUSHclient's project compiles with /fp:fast, which lets Microsoft's
  # compiler turn a division into a multiplication by the reciprocal. The
  # last bit of a hue or a saturation depends on it, so these are built with
  # -freciprocal-math.
  echo "both|color|$CXX $WIN -freciprocal-math|$M/Color.cpp|"
  echo "both|blend|$CXX $WIN -I$M -freciprocal-math|$SRC/blend.cpp|"
  echo "both|adjust_colour|$CXX $WIN -I$M|$SRC/adjust_colour.cpp|"
  for f in $LPEG_SRC; do echo "both|lpeg_$f|$MS|$M/scripting/lpeg/$f.c|"; done
  echo "both|lsqlite3|$MS|$M/lsqlite/lsqlite3.c|"
  # lrexlib unchanged; its pcre_exec calls go to vm/src/pcre_glue.c
  echo "both|lrexlib|$MS -Dpcre_exec=webmush_pcre_exec|$M/scripting/lrexlib.c|"
  echo "both|bits|$MS -include $SRC/compat/mswin.h|$M/scripting/bits.c|"
  # MUSHclient's `bc` library on bc 7.1.0's library (bcl).
  for f in $BCL_SRC; do echo "both|bcl_$f|$BCLF|$BCL/src/$f.c|"; done
  echo "both|lbc_bcl|-Os -I$BCL/include|$SRC/lbc_bcl.c|"
  # utils.md5 and utils.sha256 (patch 16) on the public-domain MD5 and
  # SHA-256 sources, whose headers lua_compress.c finds by include path.
  echo "both|lua_compress|$MS -I$SRC/compat -I$S/openwall-md5 -I$S/crypto-algorithms|$M/scripting/lua_compress.c|"
  echo "both|md5_openwall||$S/openwall-md5/md5.c|"
  # Build setting: the SHA-256 source says it uses little-endian byte order;
  # a forced header stops a build for any other byte order (WebAssembly is
  # little-endian).
  echo "both|sha256_conte|-include $SRC/compat/little_endian.h|$S/crypto-algorithms/sha256.c|"
  echo "both|shs|$MS|$M/scripting/shs.c|"
  echo "both|mt19937ar|$MS|$M/scripting/mt19937ar.c|"
  echo "both|mswin_compat||$SRC/compat/mswin_compat.c|"
  # files on the host's store: Lua's file layer, SQLite's file layer
  echo "both|store_io||$SRC/store_io.c|"
  echo "both|sqlite_vfs|-I$M/sqlite3|$SRC/sqlite_vfs.c|"
  # the regular-expression service for the host
  echo "both|regex_service|-I$M/pcre|$SRC/regex_service.c|"
  # SQLite's C interface for the host
  echo "both|sqlite_service|-I$M/sqlite3|$SRC/sqlite_service.c|"
  echo "prod|vm||$SRC/vm.c|"
  echo "both|world||$SRC/world.c|"
  echo "probe|vm_probe|-DWEBMUSH_PROBE|$SRC/vm.c|"
  echo "probe|probe|-I$M/pcre -I$M/sqlite3|$TC/probe.c|"
}

# Headers anywhere in the scratch tree or vm/ count for every object.
HDR_HASH="$(find "$S" "$SRC" "$TC" -name '*.h' | LC_ALL=C sort | while IFS= read -r f; do sha256 "$f"; done | sha256 | cut -c1-64)"

PROD_OBJS=(); PROBE_OBJS=(); API_SWAP=(); pids=(); nbuilt=0
while IFS='|' read -r set oname extra src dep; do
  o="$OBJ/$oname.o"
  case $set in
    both) PROD_OBJS+=("$o"); PROBE_OBJS+=("$o") ;;
    prod) PROD_OBJS+=("$o") ;;
    probe) PROBE_OBJS+=("$o") ;;
    api) API_SWAP+=("$o") ;;
  esac
  key="$( { echo "$have ${CFLAGS[*]} -I$LUA $extra"; echo "$HDR_HASH"; sha256 < "$src"; if [[ -n "$dep" ]]; then sha256 < "$dep"; fi; } | sha256 | cut -c1-64)"
  if [[ -f "$o" && -f "$o.inputs" && "$(cat "$o.inputs")" == "$key" ]]; then continue; fi
  rm -f "$o" "$o.inputs"
  # shellcheck disable=SC2086
  ( emcc "${CFLAGS[@]}" -I"$LUA" $extra -c "$src" -o "$o" && echo "$key" > "$o.inputs" ) &
  pids+=($!); nbuilt=$((nbuilt + 1))
  if (( ${#pids[@]} >= JOBS )); then wait "${pids[0]}" || die "compile failed"; pids=("${pids[@]:1}"); fi
done < <(sources)
for p in ${pids[@]+"${pids[@]}"}; do wait "$p" || die "compile failed"; done
for o in "${PROD_OBJS[@]}" "${PROBE_OBJS[@]}"; do [[ -f "$o" ]] || die "missing object $o"; done
say "compiled $nbuilt objects (${#PROD_OBJS[@]} in the module, ${#PROBE_OBJS[@]} in the test build)"

# ------------------------------------------------------------------ 7. link
# The module's exports (the host in engine/vm-host calls them; a change here
# changes the module's interface). The limit setters of patches 08, 09 and 13
# are not exported from the module: limits are set through
# vm_set_depth_limits and vm_set_lpeg_limit, which refuse once a state
# exists. The test build exports them for its probes and tests.
EXPORTS="_vm_version,_vm_world_load,_vm_world_loaded,_vm_world_reserve,_vm_new,_vm_new_plain,_vm_close,_vm_run,_vm_run_setup,_vm_call,_vm_has,_vm_lookup,_vm_result_ptr,_vm_result_len,\
_vm_charge,_vm_uncharge,_vm_nesting,_vm_set_depth_limits,_vm_set_lpeg_limit,_vm_state_bytes,\
_vm_alpha_blend_scaled,_vm_blend,_vm_adjust_colour,_vm_image_decode,_vm_metaphone,\
_vm_set_hook_count,_vm_set_calls_per_poll,_vm_storage_attach,_vm_regex_compile,_vm_regex_exec,_vm_regex_free,\
_vm_sqlite_open,_vm_sqlite_close,_vm_sqlite_prepare,_vm_sqlite_finalize,_vm_sqlite_reset,_vm_sqlite_step,\
_vm_sqlite_exec,_vm_sqlite_column_count,_vm_sqlite_column_type,_vm_sqlite_column_int,_vm_sqlite_column_double,\
_vm_sqlite_column_text,_vm_sqlite_column_name,_vm_sqlite_errcode,_vm_sqlite_errmsg,_vm_sqlite_changes,\
_vm_sqlite_total_changes,_vm_sqlite_last_insert_rowid,\
_webmush_get_maxccalls,_webmush_get_parselimit,_webmush_get_cbweight,_webmush_get_sqlite_exprdepth,\
_webmush_get_lpeg_maxreclevel,_malloc,_free"
RUNTIME="FS,UTF8ToString,stringToUTF8,lengthBytesUTF8,HEAPU8"
PROBE_EXPORTS="$EXPORTS,_webmush_set_maxccalls,_webmush_set_parselimit,_webmush_set_cbweight,_webmush_set_sqlite_exprdepth,\
_webmush_set_lpeg_maxreclevel,\
_vm_probe_area,_vm_probe_reset,_vm_set_limits,_vm_get_maxccalls,_vm_pcre_direct,\
_vm_patdepth_max_ptr,_vm_stack_base,_vm_stack_end,_vm_r2_init,_vm_r2_set_limits,_vm_r3_set_limits,\
_vm_r3_parens_limit,_vm_r3_compile_nested"
PROBE_RUNTIME="$RUNTIME,HEAP32,stackSave,stackRestore"

LINK=(
  "${CFLAGS[@]}"
  -sMODULARIZE=1 -sEXPORT_ES6=1 -sEXPORT_NAME=createWebmushVM
  -sENVIRONMENT=web,worker,node
  -sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY=16MB
  # Build setting: the data stack placed first in memory and raised to 4 MB,
  # so that an overflow traps at once instead of silently overwriting static
  # data.
  -sSTACK_SIZE=4MB -Wl,--stack-first
  -sFORCE_FILESYSTEM=1 -sEXIT_RUNTIME=0
)
# Linked with em++, which adds the C++ library.
# The linker's map of the module lists every object and function it took,
# for the test of which bc objects the module holds.
em++ "${PROD_OBJS[@]}" -o "$BUILD/webmush-vm.js" "${LINK[@]}" -Wl,-Map="$BUILD/webmush-vm.map" \
  -sEXPORTED_FUNCTIONS="$EXPORTS" -sEXPORTED_RUNTIME_METHODS="$RUNTIME" &
lp1=$!
em++ "${PROBE_OBJS[@]}" -o "$BUILD/probe/webmush-vm.js" "${LINK[@]}" \
  -sEXPORTED_FUNCTIONS="$PROBE_EXPORTS" -sEXPORTED_RUNTIME_METHODS="$PROBE_RUNTIME" &
lp2=$!
lp3=""
if (( APICHECK )); then
  # the module's objects with lapi.o and ldebug.o swapped for their API-check builds
  API_OBJS=()
  for o in "${PROD_OBJS[@]}"; do
    case "$(basename "$o")" in
      lua_lapi.o) API_OBJS+=("$OBJ/lua_lapi_apicheck.o") ;;
      lua_ldebug.o) API_OBJS+=("$OBJ/lua_ldebug_apicheck.o") ;;
      *) API_OBJS+=("$o") ;;
    esac
  done
  mkdir -p "$BUILD/apicheck"
  rm -f "$BUILD/apicheck/input.hash"
  em++ "${API_OBJS[@]}" -o "$BUILD/apicheck/webmush-vm.js" "${LINK[@]}" \
    -sEXPORTED_FUNCTIONS="$EXPORTS" -sEXPORTED_RUNTIME_METHODS="$RUNTIME" &
  lp3=$!
fi
wait $lp1 || die "link of the module failed"
wait $lp2 || die "link of the test build failed"
if [[ -n "$lp3" ]]; then wait "$lp3" || die "link of the API-check build failed"; fi
cp "$BUILD/webmush-vm.js" "$BUILD/webmush-vm.wasm" "$DIST/"

# --------------------------------------------------------------- 8. record
node - "$DIST" "$have" "$INPUT_HASH" "$(cd "$HERE" && ls patches/[0-9][0-9]-*.patch | tr '\n' ' ')" "$(digests | tr '\n' ';')" <<'EOF'
const fs = require('fs'), zlib = require('zlib'), crypto = require('crypto'), path = require('path');
const [dist, emver, inputs, patches, dig] = process.argv.slice(2);
const one = (f) => {
  const b = fs.readFileSync(path.join(dist, f));
  return { bytes: b.length, gzip9: zlib.gzipSync(b, { level: 9 }).length,
    brotli11: zlib.brotliCompressSync(b, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 } }).length,
    sha256: crypto.createHash('sha256').update(b).digest('hex') };
};
const sources = Object.fromEntries(dig.split(';').filter(Boolean).map((l) => l.split(' ')));
const info = {
  emscripten: emver, inputs, builtAt: new Date().toISOString(),
  patches: patches.trim().split(/\s+/),
  sources,
  files: { 'webmush-vm.wasm': one('webmush-vm.wasm'), 'webmush-vm.js': one('webmush-vm.js') },
};
fs.writeFileSync(path.join(dist, 'BUILD.json'), JSON.stringify(info, null, 1) + '\n');
const w = info.files['webmush-vm.wasm'], j = info.files['webmush-vm.js'];
console.log(`vm-build: webmush-vm.wasm ${w.bytes} B (gzip ${w.gzip9}, brotli ${w.brotli11}); webmush-vm.js ${j.bytes} B (gzip ${j.gzip9}, brotli ${j.brotli11})`);
EOF
echo "$INPUT_HASH" > "$BUILD/input.hash"
if (( APICHECK )); then echo "$INPUT_HASH" > "$BUILD/apicheck/input.hash"; say "linked the API-check build in vm/build/apicheck"; fi
say "built vm/dist/webmush-vm.{js,wasm} and the test build in $(( $(date +%s) - t0 )) s"
