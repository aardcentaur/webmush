// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The regular-expression service (RegexEngine) on the module's PCRE: options,
// named groups (duplicates included), offsets, PCRE's two limits reported as
// errors, compile errors, freeing, and patterns dying with their instance.

import assert from "node:assert/strict";
import { test } from "node:test";
import { REGEX_COMPILE as C, REGEX_EXEC as X } from "../api/regex.ts";
import type { Regex, RegexExecResult } from "../api/regex.ts";
import { loadVmHost, loadVmHostWith, VmDeadError } from "./host.ts";
import { b, PROBE_FACTORY, t } from "./testing.test.ts";

const host = await loadVmHost();
const rx = host.regex;

function compile(pattern: string, options = 0): Regex {
  const r = rx.compile(b(pattern), options);
  if (r.kind !== "ok") throw new Error(`compile failed: ${t(r.message)}`);
  return r.regex;
}

function offsets(r: RegexExecResult): number[] {
  if (r.kind !== "match") throw new Error(`expected a match, got ${JSON.stringify(r)}`);
  return [...r.offsets];
}

const latin1 = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0));

test("a match gives start and end offsets per group; groups that did not take part are -1", () => {
  const re = compile("(a)|(b)(c)?(d)?");
  assert.equal(re.captureCount, 4);
  assert.deepEqual(offsets(rx.exec(re, b("xxb"), 0, 0)), [2, 3, -1, -1, 2, 3, -1, -1, -1, -1]);
  assert.deepEqual(offsets(rx.exec(re, b("a"), 0, 0)), [0, 1, 0, 1, -1, -1, -1, -1, -1, -1]);
  assert.deepEqual(rx.exec(re, b("zzz"), 0, 0), { kind: "no-match" });
  // offsets are bytes, and every byte value is a subject byte
  const hi = compile("\\xe9+");
  assert.deepEqual(offsets(rx.exec(hi, latin1("caf\xe9\xe9!"), 0, 0)), [3, 5]);
  // the start offset
  const d = compile("\\d+");
  assert.deepEqual(offsets(rx.exec(d, b("a1 b22"), 2, 0)), [4, 6]);
  assert.deepEqual(rx.exec(d, b("a1"), 2, 0), { kind: "no-match" });
});

test("compile options: caseless, multiline, dot-all, extended, anchored, ungreedy, UTF-8", () => {
  assert.equal(rx.exec(compile("hello"), b("HeLLo"), 0, 0).kind, "no-match");
  assert.deepEqual(offsets(rx.exec(compile("hello", C.caseless), b("HeLLo"), 0, 0)), [0, 5]);
  assert.equal(rx.exec(compile("^b"), b("a\nb"), 0, 0).kind, "no-match");
  assert.deepEqual(offsets(rx.exec(compile("^b", C.multiline), b("a\nb"), 0, 0)), [2, 3]);
  assert.equal(rx.exec(compile("a.b"), b("a\nb"), 0, 0).kind, "no-match");
  assert.deepEqual(offsets(rx.exec(compile("a.b", C.dotAll), b("a\nb"), 0, 0)), [0, 3]);
  assert.deepEqual(offsets(rx.exec(compile("a b # note", C.extended), b("ab"), 0, 0)), [0, 2]);
  assert.equal(rx.exec(compile("b", C.anchored), b("ab"), 0, 0).kind, "no-match");
  assert.deepEqual(offsets(rx.exec(compile("a+", C.ungreedy), b("aaa"), 0, 0)), [0, 1]);
  // UTF-8: a dot is one character of two bytes; without it, one byte
  const e = b("é");
  assert.deepEqual(offsets(rx.exec(compile("^.$", C.utf8), e, 0, 0)), [0, 2]);
  assert.equal(rx.exec(compile("^.$"), e, 0, 0).kind, "no-match");
  // a subject that is not UTF-8 is an error with PCRE's code, not "no match"
  const bad = rx.exec(compile("x", C.utf8), latin1("\xff"), 0, 0);
  assert.equal(bad.kind, "error");
  assert.equal(bad.kind === "error" && bad.code, -10);
  assert.equal(rx.exec(compile("x", C.utf8), latin1("\xff"), 0, X.noUtf8Check).kind, "no-match");
  // bits outside the interface are refused before anything runs
  assert.throws(() => rx.compile(b("x"), 0x40000000), RangeError);
  assert.throws(() => rx.exec(compile("x"), b("x"), 0, 0x40000000), RangeError);
});

test("exec options: anchored, not-BOL, not-EOL, not-empty", () => {
  assert.equal(rx.exec(compile("b"), b("ab"), 0, X.anchored).kind, "no-match");
  assert.equal(rx.exec(compile("^a"), b("a"), 0, X.notBol).kind, "no-match");
  assert.equal(rx.exec(compile("a$"), b("a"), 0, X.notEol).kind, "no-match");
  assert.deepEqual(offsets(rx.exec(compile("a*"), b("baa"), 0, 0)), [0, 0]);
  assert.deepEqual(offsets(rx.exec(compile("a*"), b("baa"), 0, X.notEmpty)), [1, 3]);
});

test("named groups, with their group numbers, in the pattern's order; duplicates with dupNames", () => {
  const re = compile("(?<who>\\w+) says (?<what>.+)");
  assert.equal(re.captureCount, 2);
  assert.deepEqual(re.names, [
    { name: "who", groups: [1] },
    { name: "what", groups: [2] },
  ]);
  assert.deepEqual(offsets(rx.exec(re, b("Bob says hello there"), 0, 0)), [0, 20, 0, 3, 9, 20]);

  const dup = compile("(?<n>a)|(?<n>b)|(?<m>c)", C.dupNames);
  assert.equal(dup.captureCount, 3);
  assert.deepEqual(dup.names, [
    { name: "n", groups: [1, 2] },
    { name: "m", groups: [3] },
  ]);
  assert.deepEqual(offsets(rx.exec(dup, b("b"), 0, 0)), [0, 1, -1, -1, 0, 1, -1, -1]);

  // the same name twice without dupNames is a compile error
  const r = rx.compile(b("(?<n>a)|(?<n>b)"), 0);
  assert.equal(r.kind, "error");
  assert.equal(compile("(a)(b)").names.length, 0);
});

test("a compile error gives PCRE's code, offset and message as bytes", () => {
  const r = rx.compile(b("(unclosed"), 0);
  assert.equal(r.kind, "error");
  if (r.kind !== "error") return;
  assert.equal(r.code, 14);
  assert.equal(r.offset, 9);
  assert.ok(r.message instanceof Uint8Array);
  assert.equal(t(r.message), "missing )");
  // a pattern ends at its first zero byte, as a C string does
  assert.equal(compile("ab\0(").captureCount, 0);
});

test("PCRE's match limit is an error with code -8, never a no-match", () => {
  const re = compile("(a+)+$");
  const r = rx.exec(re, b("a".repeat(26) + "!"), 0, 0);
  assert.deepEqual(r, { kind: "error", code: -8, description: "match limit exceeded" });
});

test("PCRE's recursion limit is an error with code -21, never a no-match", () => {
  const re = compile("(?:a|b)*c");
  const r = rx.exec(re, b("ab".repeat(100000)), 0, 0);
  assert.deepEqual(r, { kind: "error", code: -21, description: "recursion limit exceeded" });
  // the same pattern below the limit
  assert.deepEqual(offsets(rx.exec(re, b("ab".repeat(1000) + "c"), 0, 0)), [0, 2001]);
});

test("a freed pattern cannot be used or freed again; another engine's pattern is refused", async () => {
  const re = compile("x");
  rx.free(re);
  assert.throws(() => rx.exec(re, b("x"), 0, 0), /freed/);
  assert.throws(() => rx.free(re), /already been freed/);
  const other = (await loadVmHost()).regex;
  const theirs = other.compile(b("x"), 0);
  assert.equal(theirs.kind, "ok");
  if (theirs.kind !== "ok") return;
  assert.throws(() => rx.exec(theirs.regex, b("x"), 0, 0), TypeError);
  assert.throws(() => rx.free(theirs.regex), TypeError);
});

test("patterns die with their module instance: every call then throws VmDeadError", async () => {
  const h = await loadVmHostWith(
    PROBE_FACTORY,
    {},
    {
      limitsOverride: { luaNesting: 50000, parserNesting: 50000 },
    },
  );
  const engine = h.regex;
  const r = engine.compile(b("a+"), 0);
  assert.equal(r.kind, "ok");
  if (r.kind !== "ok") return;
  assert.deepEqual(offsets(engine.exec(r.regex, b("baa"), 0, 0)), [1, 3]);
  const s = h.createState("world");
  assert.throws(
    () =>
      h.run(
        s,
        b(`local function g(n) return (string.gsub("x", "x", function () return g(n + 1) end)) end
return g(1)`),
        b("=deep"),
      ),
    VmDeadError,
  );
  assert.throws(() => engine.exec(r.regex, b("baa"), 0, 0), VmDeadError);
  assert.throws(() => engine.compile(b("a"), 0), VmDeadError);
  assert.throws(() => engine.free(r.regex), VmDeadError);
  // a fresh instance's engine compiles the pattern again
  const fresh = (await loadVmHost()).regex;
  const again = fresh.compile(b("a+"), 0);
  assert.equal(again.kind, "ok");
  if (again.kind === "ok") {
    assert.deepEqual(offsets(fresh.exec(again.regex, b("baa"), 0, 0)), [1, 3]);
  }
});
