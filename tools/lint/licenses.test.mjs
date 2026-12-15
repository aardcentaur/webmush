// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { test } from "node:test";
import { checkLicenses, denyAllowList, spdxPermitted } from "./licenses.mjs";

const permitted = new Set(["MIT", "Apache-2.0", "Apache-2.0 WITH LLVM-exception"]);

test("SPDX expressions", () => {
  assert.equal(spdxPermitted("MIT", permitted), true);
  assert.equal(spdxPermitted("MIT OR GPL-3.0-only", permitted), true);
  assert.equal(spdxPermitted("MIT AND GPL-3.0-only", permitted), false);
  assert.equal(spdxPermitted("(MIT OR Apache-2.0) AND Unicode-3.0", permitted), false);
  assert.equal(spdxPermitted("Apache-2.0 WITH LLVM-exception", permitted), true);
  assert.equal(spdxPermitted("GPL-2.0 WITH Classpath-exception-2.0", permitted), false);
  assert.throws(() => spdxPermitted("MIT OR", permitted));
});

const allowed = new Set(["MIT", "Apache-2.0"]);
const entries = [
  { name: "zlib", license: "Zlib", approved: "accepted for this project" },
  { name: "lua", license: "MIT" },
  {
    name: "font",
    license: "OFL-1.1",
    approved: "accepted for this project",
    paths: ["ui/vendor/font"],
  },
];
const npmLock = (pkgs) => ({
  packages: {
    "": { name: "webmush" },
    ...Object.fromEntries(
      pkgs.map(([n, l]) => [
        `node_modules/${n}`,
        { version: "1.0.0", ...(l ? { license: l } : {}) },
      ]),
    ),
  },
});
const repo = (pkgs, files = []) => ({
  npmLocks: [{ path: "package-lock.json", lock: npmLock(pkgs) }],
  files,
});

test("deny.toml's allow list is read from its [licenses] table, comments left out", () => {
  const text =
    `[graph]\nallow = ["not this"]\n\n[licenses]\nallow = [\n    "MIT",\n` +
    `    # a comment with "quotes"\n    "Apache-2.0 WITH LLVM-exception",\n]\nexceptions = []\n` +
    `\n[bans]\ndeny = []\n`;
  assert.deepEqual(denyAllowList(text), ["MIT", "Apache-2.0 WITH LLVM-exception"]);
  assert.throws(() => denyAllowList("[bans]\n"), /no \[licenses\] allow list/);
});

test("a clean repository passes", () => {
  const r = repo([["typescript", "Apache-2.0"]], ["ui/vendor/font/a.woff2", "engine/core/x.ts"]);
  assert.deepEqual(checkLicenses(allowed, entries, r), []);
});

test("npm packages: no license, a license not allowed, or a malformed one fails", () => {
  const problems = checkLicenses(
    allowed,
    entries,
    repo([
      ["typescript", "Apache-2.0"],
      ["left-pad", "WTFPL"],
      ["anon", null],
      ["odd", "MIT OR"],
    ]),
  );
  assert.equal(problems.length, 3);
  assert.match(problems[0], /left-pad@1\.0\.0 declares WTFPL, which is not allowed/);
  assert.match(problems[1], /anon@1\.0\.0 declares no license/);
  assert.match(problems[2], /odd@1\.0\.0: bad SPDX expression/);
});

test("a vendored file no entry covers fails", () => {
  const problems = checkLicenses(allowed, entries, repo([], ["engine/third_party/thing.c"]));
  assert.equal(problems.length, 1);
  assert.match(problems[0], /third_party/);
});

test("an entry whose license is not allowed needs an approval", () => {
  const bad = [...entries, { name: "x", license: "GPL-3.0-only" }];
  const problems = checkLicenses(allowed, bad, repo([]));
  assert.equal(problems.length, 1);
  assert.match(problems[0], /allow-list entry x: license GPL-3.0-only is not allowed/);
});
