// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The Windows path rules (winpath.ts), as a table.

import assert from "node:assert/strict";
import { test } from "node:test";
import { isError } from "./errors.ts";
import { compileWildcard, fold, INSTALL_SEGMENTS, joinPath, parsePath } from "./winpath.ts";

const CWD = INSTALL_SEGMENTS;

/** [path, expected full path or errno, device?, stream?] */
const TABLE: Array<[string, string | number, (string | undefined)?, string?]> = [
  ["C:\\a\\b.txt", "C:\\a\\b.txt"],
  ["c:/a/b.txt", "C:\\a\\b.txt"],
  ["Z:\\a", "C:\\a"],
  ["a.txt", "C:\\MUSHclient\\a.txt"],
  [".\\a.txt", "C:\\MUSHclient\\a.txt"],
  ["..\\a.txt", "C:\\a.txt"],
  ["..\\..\\..\\a.txt", "C:\\a.txt"],
  ["C:a.txt", "C:\\MUSHclient\\a.txt"],
  ["\\a.txt", "C:\\a.txt"],
  ["/a.txt", "C:\\a.txt"],
  ["a\\\\\\b//c", "C:\\MUSHclient\\a\\b\\c"],
  ["a.\\b", "C:\\MUSHclient\\a\\b"],
  ["a..\\b", "C:\\MUSHclient\\a..\\b"],
  ["dots.txt. . ", "C:\\MUSHclient\\dots.txt"],
  ["dir \\x", "C:\\MUSHclient\\dir \\x"],
  ["...", "C:\\MUSHclient\\..."],
  ["trail\\", "C:\\MUSHclient\\trail"],
  ["", 2],
  ["\\\\server\\share", 2],
  ["a<b", 22],
  ["a?b", 22],
  ["a*b", 22],
  ["a\x00b", 22],
  ["a\x7fb", "C:\\MUSHclient\\a\x7fb"],
  ["caf\xe9", "C:\\MUSHclient\\caf\xe9"],
  ["caf\u0101", 22],
  ["C:\\" + "x".repeat(255), "C:\\" + "x".repeat(255)],
  ["x".repeat(245), "C:\\MUSHclient\\" + "x".repeat(245)], // 259 characters
  ["x".repeat(246), 2], // 260: MAX_PATH
  ["x".repeat(256), 2],
  ["C:\\" + "y".repeat(255) + "\\z", 2],
  ["NUL", "C:\\MUSHclient\\NUL", "NUL"],
  ["logs\\nul.txt", "C:\\MUSHclient\\logs\\nul.txt", "NUL"],
  ["com1 .log", "C:\\MUSHclient\\com1 .log", "COM1"],
  ["nullify", "C:\\MUSHclient\\nullify"],
  ["COM0", "C:\\MUSHclient\\COM0"],
  ["a:b.txt", "C:\\MUSHclient\\b.txt"],
  ["dir\\a:b.txt", "C:\\MUSHclient\\dir\\a", undefined, "b.txt"],
  ["dir\\a:b:$DATA", "C:\\MUSHclient\\dir\\a", undefined, "b"],
  ["dir\\a::$DATA", "C:\\MUSHclient\\dir\\a"],
  ["dir\\a:b:c", 22],
  ["dir:x\\a", 22],
];

test("parsePath: the table", () => {
  for (const [path, want, device, stream] of TABLE) {
    const r = parsePath(path, CWD);
    if (typeof want === "number") {
      assert.ok(isError(r), `${JSON.stringify(path)} should fail`);
      assert.equal(r.errno, want, JSON.stringify(path));
      continue;
    }
    assert.ok(!isError(r), `${JSON.stringify(path)}: ${isError(r) ? r.detail : ""}`);
    assert.equal(joinPath(r.segs, false), want, JSON.stringify(path));
    assert.equal(r.device, device ?? null, JSON.stringify(path));
    assert.equal(r.stream, stream ?? null, JSON.stringify(path));
  }
  const t = parsePath("trail.txt\\", CWD);
  assert.ok(!isError(t) && t.trailingSep);
});

test('parsePath: no name is stored as "." or ".."', () => {
  // Removing an empty stream (`name:`) must not leave a name of dots that the
  // rules for "." and ".." have already passed over.
  for (const path of [".:", "..:", "x\\.:", "x\\..:", ".::$DATA", "..::$DATA"]) {
    const r = parsePath(path, CWD);
    assert.ok(isError(r), `${JSON.stringify(path)} should fail`);
    assert.equal(r.errno, 22, JSON.stringify(path));
  }
});

test("fold: ASCII letters only", () => {
  assert.equal(fold("aZ\xe9\xc9-1"), "AZ\xe9\xc9-1");
});

test("wildcards match as Windows' FindFirstFile does", () => {
  const cases: Array<[string, string[], string[]]> = [
    ["*", [".", "..", "a", "a.b", "a.b.c"], []],
    ["*.*", [".", "..", "a", "a.b"], []],
    ["*.", [".", "..", "a", "dir_a"], ["a.b", "x.txt"]],
    ["*.txt", ["a.txt", "CaseTest.TXT", "spaces .txt", "x.y.txt"], ["a.txtx", "txt", ".", ".."]],
    ["*.TXT", ["readme.txt"], ["readme.tx"]],
    ["x.*", ["x", "x.", "x.lua", "X.Y.Z"], ["xy", "y.x"]],
    ["pl?in.t?t", ["plain.txt"], ["plin.txt", "plaain.txt"]],
    ["a?", ["ab", "a"], ["abc"]],
    ["?", ["a"], ["ab"]],
    ["??.lua", ["ab.lua", "a.lua"], ["abc.lua"]],
    ["case*.txt", ["CaseTest.TXT", "case.txt"], ["case.lua"]],
    ["nul*", ["nul", "null.txt"], ["anul"]],
    ["st?i*.lua", ["string.lua"], ["serialize.lua"]],
    ["*a*b*", ["ab", "xaxbx"], ["ba"]],
  ];
  for (const [pattern, yes, no] of cases) {
    const m = compileWildcard(pattern);
    for (const n of yes) assert.ok(m(n), `${pattern} should match ${n}`);
    for (const n of no) assert.ok(!m(n), `${pattern} should not match ${n}`);
  }
});
