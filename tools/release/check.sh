#!/bin/sh
# Copyright (c) 2026 aardcentaur
# SPDX-License-Identifier: MIT

# `make midgaardcheck HOST=<host>`: checks a single-MUD program installed
# from a service folder (tools/release/service.mjs), from this machine,
# after its DNS record and its service are up:
#
#   sh tools/release/check.sh <host> [<results folder>]
#
# Plain HTTPS requests only: nothing connects to the MUD, and the one
# WebSocket request is from another origin and must be refused before any
# session starts. The program has the client built in, so the bundle and the
# VM module must come gzip-encoded when gzip is offered (the same bytes as
# without, once decompressed) and be answered 304 when asked again with
# their ETag. One line per check, PASS or FAIL with what was seen; the
# lines are also saved to a file in the results folder (default
# dist/release-checks, which git ignores), whose full path is printed last.
# Exits 1 if any check fails.
#
# WEBMUSH_CHECK_BASE=http://127.0.0.1:<port> makes the same requests to a
# program on this machine over plain http instead (to try the checks); the
# redirect from http to https cannot be made that way and is reported as
# SKIP.
set -u
HOST="${1:-}"
OUT_DIR="${2:-dist/release-checks}"

case "$HOST" in
  "")
    echo "midgaardcheck: no host name given: make midgaardcheck HOST=<the public host name>" >&2
    exit 2
    ;;
  *[!a-z0-9.-]* | .* | *. | *..* | -* | *-)
    echo "midgaardcheck: '$HOST' is not a host name (lower-case letters, digits, hyphens and dots;" >&2
    echo "no scheme, no path, no port)" >&2
    exit 2
    ;;
esac
case "$HOST" in
  *.*) ;;
  *)
    echo "midgaardcheck: '$HOST' is not a full host name, such as webmush.example.org" >&2
    exit 2
    ;;
esac

BASE="${WEBMUSH_CHECK_BASE:-https://$HOST}"
ORIGIN="https://$HOST"
mkdir -p "$OUT_DIR" || exit 1
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
RESULTS="$(cd "$OUT_DIR" && pwd)/check-$STAMP.txt"
TMP=$(mktemp -d "${TMPDIR:-/tmp}/webmush-check.XXXXXX") || exit 1
trap 'rm -rf "$TMP"' EXIT

FAILED=0
line() {
  printf '%s\n' "$1"
  printf '%s\n' "$1" >>"$RESULTS"
}
pass() { line "PASS $1: $2"; }
fail() {
  line "FAIL $1: $2"
  FAILED=1
}

# get <name> <url> [curl options...]: headers into $TMP/<name>.h, body into
# $TMP/<name>.b; prints the status code (000 when there was no answer).
get() {
  n="$1"
  u="$2"
  shift 2
  curl -sS --max-time 20 -o "$TMP/$n.b" -D "$TMP/$n.h" -w '%{http_code}' "$@" "$u" \
    2>"$TMP/$n.e" || true
}

# The value of a header (lower-cased name), every copy on one line.
header() {
  tr -d '\r' <"$TMP/$1.h" | awk -v want="$2" '
    BEGIN { FS = ": *" }
    { name = tolower($1) }
    name == want { sub(/^[^:]*: */, ""); out = out (out == "" ? "" : " | ") $0 }
    END { print out }'
}

# The SHA-256 of standard input.
sha() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum; else shasum -a 256; fi | cut -c1-64
}

# Each isolation header present exactly once with the relay's value.
isolation() {
  n="$1"
  what="$2"
  seen=""
  ok=1
  for pair in "cross-origin-opener-policy=same-origin" \
    "cross-origin-embedder-policy=require-corp" \
    "cross-origin-resource-policy=same-origin"; do
    h="${pair%%=*}"
    v=$(header "$n" "$h")
    seen="$seen $h=${v:-(absent)};"
    [ "$v" = "${pair#*=}" ] || ok=0
  done
  if [ "$ok" = 1 ]; then pass "isolation headers on $what" "$seen"; else fail "isolation headers on $what" "$seen"; fi
}

line "midgaardcheck: $BASE ($(date -u +%Y-%m-%dT%H:%M:%SZ))"

# 1. The page.
code=$(get page "$BASE/ui/index.html")
if [ "$code" = 200 ]; then
  pass "page" "GET /ui/index.html answered 200, $(wc -c <"$TMP/page.b" | tr -d ' ') bytes"
else
  fail "page" "GET /ui/index.html answered $code $(head -c 200 "$TMP/page.e" 2>/dev/null)"
fi

# 2. The isolation headers on the page and on the VM module.
isolation page "the page"
code=$(get module "$BASE/vm/dist/webmush-vm.wasm")
if [ "$code" = 200 ]; then
  isolation module "the VM module (/vm/dist/webmush-vm.wasm)"
else
  fail "isolation headers on the VM module" "GET /vm/dist/webmush-vm.wasm answered $code"
fi

# 3. The bundle and the module: gzip when offered, the same bytes, 304 on
# revalidation, the isolation headers on each answer.
compressed() {
  n="$1"
  p="$2"
  code=$(get "$n-plain" "$BASE$p")
  gcode=$(get "$n-gz" "$BASE$p" -H "Accept-Encoding: gzip")
  enc=$(header "$n-gz" content-encoding)
  etag=$(header "$n-gz" etag)
  if [ "$code" = 200 ] && [ "$gcode" = 200 ] && [ "$enc" = gzip ]; then
    plain=$(sha <"$TMP/$n-plain.b")
    unz=$(gunzip -c <"$TMP/$n-gz.b" 2>/dev/null | sha)
    if [ "$plain" = "$unz" ]; then
      pass "gzip for $p" "$(wc -c <"$TMP/$n-gz.b" | tr -d ' ') bytes gzip-encoded, $(wc -c <"$TMP/$n-plain.b" | tr -d ' ') whole, the same sha256 ${plain%"${plain#????????????}"}..."
    else
      fail "gzip for $p" "the gzip body decompresses to other bytes than the whole one"
    fi
  else
    fail "gzip for $p" "whole: $code; with gzip offered: $gcode, Content-Encoding: ${enc:-(none)}"
  fi
  isolation "$n-gz" "$p with gzip"
  if [ -z "$etag" ]; then
    fail "304 for $p" "no ETag"
  else
    rcode=$(get "$n-304" "$BASE$p" -H "Accept-Encoding: gzip" -H "If-None-Match: $etag")
    if [ "$rcode" = 304 ]; then
      pass "304 for $p" "asked again with ETag $etag: 304"
    else
      fail "304 for $p" "asked again with ETag $etag: $rcode"
    fi
    isolation "$n-304" "$p's 304"
  fi
}
compressed bundle /bundle/webmush.bundle
compressed wasm /vm/dist/webmush-vm.wasm

# 4. The single-MUD settings.
code=$(get client "$BASE/client")
body=$(head -c 400 "$TMP/client.b")
case "$code $body" in
  "200 "*'"mode":"single"'*'"knownSites":["'"$HOST"'"]'*)
    pass "client settings" "GET /client: $body"
    ;;
  *) fail "client settings" "GET /client answered $code: $body" ;;
esac

# 5. A WebSocket upgrade from another origin is refused before it starts.
code=$(get ws "$BASE/ws" --http1.1 \
  -H "Connection: Upgrade" -H "Upgrade: websocket" \
  -H "Sec-WebSocket-Version: 13" -H "Sec-WebSocket-Key: d2VibXVzaC1jaGVja2tleQ==" \
  -H "Sec-WebSocket-Protocol: webmush.wire.1" -H "Origin: https://another-site.example")
if [ "$code" = 403 ]; then
  pass "WebSocket from another origin" "refused with 403 ($(head -c 60 "$TMP/ws.b" | tr -d '\n'))"
else
  fail "WebSocket from another origin" "answered $code, not 403"
fi

# 6. http is sent to https.
if [ -n "${WEBMUSH_CHECK_BASE:-}" ]; then
  line "SKIP http to https: only the real server has nginx on port 80"
else
  code=$(get http "http://$HOST/ui/index.html")
  loc=$(header http location)
  if { [ "$code" = 301 ] || [ "$code" = 308 ]; } && [ "$loc" = "$ORIGIN/ui/index.html" ]; then
    pass "http to https" "http://$HOST/ui/index.html answered $code to $loc"
  else
    fail "http to https" "http://$HOST/ui/index.html answered $code, Location: ${loc:-(none)}"
  fi
fi

# Which build is served (not a check).
version=$(curl -sS --max-time 20 "$BASE/build.json" 2>/dev/null | tr -d '\n ' |
  sed -nE 's/.*"version":("[^"]*"|null).*/\1/p')
line "INFO build.json version: ${version:-(not read)}"

if [ "$FAILED" = 0 ]; then line "midgaardcheck: every check passed"; else line "midgaardcheck: a check FAILED"; fi
echo "midgaardcheck: results saved in $RESULTS"
exit "$FAILED"
