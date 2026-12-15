#!/bin/sh
# Copyright (c) 2026 aardcentaur
# SPDX-License-Identifier: MIT

# Runs one stage of `make check` and prints exactly one line for it:
#
#   PASS  <label>
#   FAIL  <label>            followed by the stage's output, indented
#   SKIP  <label> (<reason>) when the command exits 77; the reason is the
#                            last line it printed
#
# With STRICT=1 a SKIP is printed as FAIL and stops the gate. With VERBOSE=1
# the output of passing stages is shown too.
#
# Usage: tools/gate/stage.sh "<label>" <command> [args...]

label=$1
shift
log=$(mktemp "${TMPDIR:-/tmp}/webmush-stage.XXXXXX") || exit 2
trap 'rm -f "$log"' EXIT

"$@" >"$log" 2>&1
status=$?

show() { sed 's/^/      /' "$log"; }

if [ "$status" -eq 0 ]; then
  printf 'PASS  %s\n' "$label"
  [ "${VERBOSE:-0}" = 1 ] && show
  exit 0
fi
if [ "$status" -eq 77 ]; then
  reason=$(grep -v '^[[:space:]]*$' "$log" | tail -n 1)
  if [ "${STRICT:-0}" = 1 ]; then
    printf 'FAIL  %s (skipped, and STRICT=1 allows no skips: %s)\n' "$label" "$reason"
    exit 1
  fi
  printf 'SKIP  %s (%s)\n' "$label" "$reason"
  exit 0
fi
printf 'FAIL  %s (exit %s)\n' "$label" "$status"
show
exit 1
