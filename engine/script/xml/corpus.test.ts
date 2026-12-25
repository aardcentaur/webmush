// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Every plugin file MUSHclient ships (external/mushclient-fiendish/plugins,
// read at run time; skipped without it) loads, except the four its own source
// rejects, each rejected for the same reason at the same line.

import assert from "node:assert/strict";
import { test } from "node:test";
import { loadPlugin } from "./loader.ts";
import { findCaseless, fs, path, readFileOrNull, ROOT } from "./node-support.test.ts";
import { luaScriptHost } from "./testing.test.ts";

const P = "C:\\MUSHclient\\worlds\\plugins\\";

/** The files MUSHclient refuses, why, and the line it names. */
const REJECTED: Record<string, [string, number]> = {
  // An include file, not a plugin: it has no <plugin> element.
  "include_test.xml": ["no-plugin", 1],
  // A template whose id holds x's; the line is the last attribute read.
  "sample_plugin.xml": ["plugin-bad-id", 119],
  // Its Lua script does not compile (a bare name on a line of its own).
  "test.xml": ["script-parse", 26],
  // UTF-16 whose checkout put a CR byte before every LF byte, so the text
  // after the first line is no longer aligned UTF-16.
  "unicodetest.xml": ["root-content", 1],
};

test("MUSHclient's own plugins load, or are rejected as MUSHclient rejects them", async () => {
  const dir = path.join(ROOT, "external/mushclient-fiendish/plugins");
  if (!fs.existsSync(dir)) {
    console.log("SKIP: external/mushclient-fiendish is not on this machine");
    return;
  }
  const scriptHost = await luaScriptHost();
  const names = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(".xml"))
    .map((e) => e.name)
    .sort();
  assert.ok(names.length >= 95);
  const readFile = (p: string) => {
    if (!p.toLowerCase().startsWith(P.toLowerCase())) return null;
    const f = findCaseless(dir, p.slice(P.length));
    return f ? readFileOrNull(f) : null;
  };
  for (const name of names) {
    const r = loadPlugin(P + name, {
      readFile,
      worldId: "0123456789abcdef01234567",
      ...(scriptHost ? { scriptHost } : {}),
    });
    const want = REJECTED[name];
    if (want && (scriptHost || want[0] !== "script-parse")) {
      assert.equal(r.code, 30031, name);
      assert.deepEqual([r.failure?.code, r.failure?.line], want, name);
    } else if (!want) {
      assert.equal(r.code, 0, `${name}: ${r.failure?.message}`);
    }
  }
});
