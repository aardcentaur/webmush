// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The private file system in memory (fake-opfs.ts) is test support: no
// module the browser loads may import it. Every source of protocol/,
// engine/ and ui/ that is not a test is read, and none may name it.

import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";

function sources(dir: URL, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const at = new URL(e.name + (e.isDirectory() ? "/" : ""), dir);
    if (e.isDirectory()) {
      if (e.name !== "node_modules") sources(at, out);
    } else if (/\.(ts|mts|js|mjs)$/.test(e.name) && !/\.test\.(ts|mjs)$|\.d\.ts$/.test(e.name)) {
      out.push(at.pathname);
    }
  }
  return out;
}

test("no module the browser loads imports the private file system in memory", () => {
  const root = new URL("../../", import.meta.url);
  const offenders: string[] = [];
  let read = 0;
  for (const top of ["protocol/", "engine/", "ui/"]) {
    for (const path of sources(new URL(top, root))) {
      if (path.endsWith("/engine/storage/fake-opfs.ts")) continue;
      read++;
      const text = fs.readFileSync(new URL(`file://${path}`), "utf8");
      if (/["'][^"']*fake-opfs(\.ts|\.js)?["']/.test(text)) offenders.push(path);
    }
  }
  assert.ok(read > 50, `only ${read} sources read`);
  assert.deepEqual(offenders, []);
});
