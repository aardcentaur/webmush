// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// For each column of the limits table, nesting beyond
// the limit gives a Lua error and the state survives; the limits cannot be
// changed after the first state exists. Plus the engine detection that picks
// the column.

import assert from "node:assert/strict";
import { test } from "node:test";
import createWebmushVM from "../../vm/dist/webmush-vm.js";
import type { VmEngineColumn, VmHost, VmState } from "../api/vm.ts";
import { detectEngine } from "./engine.ts";
import { loadVmHostWith } from "./host.ts";
import { LIMITS } from "./limits.ts";
import type { WebmushVmFactory, WebmushVmModule } from "./module.ts";
import { b, t, UA, values } from "./testing.test.ts";

const NEST_PCALL = `local depth = 0
local function f(n) depth = math.max(depth, n); local ok, e = pcall(f, n + 1); if not ok then error(e, 0) end end
local ok, e = pcall(f, 1)
return depth, ok, e`;
const PARENS = (n: number) =>
  `local f, e = loadstring("return " .. string.rep("(", ${n}) .. "1" .. string.rep(")", ${n}))
return f ~= nil and "ok" or (e:gsub("^.-:%d+: ", ""))`;
const LPEG = (n: number) =>
  `local p = lpeg.P"x"
for _ = 1, ${n} do p = lpeg.C(p) end
local r = { pcall(lpeg.match, p, "x") }
return tostring(r[1]) .. " " .. #r - 1 .. " " .. tostring(r[2])`;
const LIKE = (n: number) =>
  `local db = sqlite3.open_memory()
local rc = db:exec("SELECT '" .. string.rep("a", ${n} + 10) .. "' LIKE '" .. string.rep("%a", ${
    n >> 1
  }) .. "${n & 1 ? "b" : ""}'")
return rc == sqlite3.OK and "ok" or db:errmsg()`;
const SQLITE = (n: number) =>
  `local db = sqlite3.open_memory()
local rc = db:exec("SELECT " .. string.rep("abs(", ${n}) .. "1" .. string.rep(")", ${n}))
return rc == sqlite3.OK and "ok" or db:errmsg()`;

// The same expression and pattern run together, as a script can, from the
// deepest level at which a sqlite3 method can run. That is one level above
// the deepest level Lua nesting allows. There a method's own protected call
// raises "C stack overflow" as an ordinary Lua error, returned second.
const SQLITE_FROM_DEEP_LUA = (n: number, like: number) =>
  `local db = sqlite3.open_memory()
local q = "SELECT " .. string.rep("abs(", ${n}) .. "1" .. string.rep(")", ${n})
local p = "SELECT '" .. string.rep("a", ${like} + 10) .. "' LIKE '" .. string.rep("%a", ${
    like >> 1
  }) .. "'"
local deepest, r, e1 = false, nil, nil
local function go()
  local ok, e = pcall(go)
  if ok or r then return end
  if not deepest then deepest = true db:exec(q) end
  e1 = e
  local a, b = db:exec(q), db:exec(p)
  r = (a == sqlite3.OK and "ok" or db:errmsg()) .. " " .. (b == sqlite3.OK and "ok" or db:errmsg())
end
pcall(go)
return r, e1`;

function one(h: VmHost, s: VmState, src: string): string {
  return values(h.run(s, b(src), b("=limits")))
    .map((v) => (v instanceof Uint8Array ? t(v) : String(v)))
    .join(" ");
}

const COLUMNS: VmEngineColumn[] = ["chromium", "firefox", "other"];

for (const column of COLUMNS) {
  test(`${column} column: the table's limits, enforced as Lua errors`, async () => {
    let M: WebmushVmModule | null = null;
    const h = await loadVmHostWith(
      createWebmushVM as WebmushVmFactory,
      { userAgent: UA[column] },
      {
        onModule: (m) => (M = m),
      },
    );
    const row = LIMITS[column];
    assert.deepEqual(
      { ...h.limits },
      { column, detected: column, ...row, sqliteExpressionDepth: row.sqliteExpressionDepth },
    );
    const s = h.createState("world");
    const lim = row.luaNesting;
    assert.equal(one(h, s, NEST_PCALL), `${lim - 2} false C stack overflow`);
    assert.equal(one(h, s, PARENS(row.parserNesting - 2)), "ok");
    assert.equal(one(h, s, PARENS(row.parserNesting - 1)), "chunk has too many syntax levels");
    const d = row.sqliteExpressionDepth;
    assert.equal(one(h, s, SQLITE(d - 1)), "ok");
    assert.equal(one(h, s, SQLITE(d)), `Expression tree is too large (maximum depth ${d})`);
    assert.equal(one(h, s, SQLITE_FROM_DEEP_LUA(d - 1, 2 * d)), "ok ok C stack overflow");
    assert.equal(one(h, s, "return 1 + 1"), "2");
    // LIKE and GLOB patterns: at most twice the expression depth, in bytes
    assert.equal(one(h, s, LIKE(2 * d)), "ok");
    assert.equal(one(h, s, LIKE(2 * d + 1)), "LIKE or GLOB pattern too complex");
    const k = row.lpegCaptureNesting;
    assert.equal(one(h, s, LPEG(k)), `true ${k} x`);
    assert.equal(one(h, s, LPEG(k + 1)), "false 1 subcapture nesting too deep");
    // the state survives and still works
    assert.equal(one(h, s, "return 1 + 1"), "2");

    // the limits cannot be changed once a state exists: not through the
    // host (no setter, frozen), not through the module (refused)
    assert.ok(Object.isFrozen(h.limits));
    assert.throws(() => {
      (h.limits as { luaNesting: number }).luaNesting = 50000;
    }, TypeError);
    assert.ok(M !== null);
    const mod: WebmushVmModule = M;
    assert.equal(mod._vm_set_depth_limits(50000, 50000, 1000, 1), -1);
    assert.equal(mod._webmush_get_maxccalls(), lim);
    assert.equal(mod._vm_set_lpeg_limit(200), -1);
    assert.equal(mod._webmush_get_lpeg_maxreclevel(), k);
    const s2 = h.createState("plugin");
    assert.equal(one(h, s2, NEST_PCALL), `${lim - 2} false C stack overflow`);
  });
}

test("the lpeg limit: never above 200 on the module; the test build takes more when asked", async () => {
  await assert.rejects(
    loadVmHostWith(
      createWebmushVM as WebmushVmFactory,
      {},
      {
        limitsOverride: { lpegCaptureNesting: 1000 },
      },
    ),
    /only in the test build/,
  );
  // the module itself refuses a limit above 200
  const M = (await (createWebmushVM as WebmushVmFactory)({})) as WebmushVmModule;
  assert.equal(M._vm_set_lpeg_limit(201), -2);
  assert.equal(M._webmush_get_lpeg_maxreclevel(), 200);
  const probe = await import("../../vm/build/probe/webmush-vm.js");
  const h = await loadVmHostWith(
    probe.default as WebmushVmFactory,
    { userAgent: UA.other },
    {
      limitsOverride: { lpegCaptureNesting: 1000 },
    },
  );
  assert.equal(h.limits.lpegCaptureNesting, 1000);
  assert.equal(h.limits.luaNesting, LIMITS.other.luaNesting);
  const s = h.createState("world");
  assert.equal(one(h, s, LPEG(1001)), "false 1 subcapture nesting too deep");
});

test("engine detection picks the column from the browser's description", () => {
  const cases: [string, VmEngineColumn, string][] = [
    [UA.chromium, "chromium", "chromium"],
    [
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0",
      "chromium",
      "chromium",
    ],
    [
      "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Mobile Safari/537.36",
      "chromium",
      "chromium",
    ],
    [
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Ladybird/2026.52.1 AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36",
      "chromium",
      "chromium",
    ],
    [UA.firefox, "firefox", "firefox"],
    ["Mozilla/5.0 (Android 14; Mobile; rv:161.0) Gecko/161.0 Firefox/161.0", "firefox", "firefox"],
    [UA.other, "other", "other"],
    [
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/140.0.0.0 Mobile/15E148 Safari/604.1",
      "other",
      "other",
    ],
    [
      "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/140.0 Mobile/15E148 Safari/605.1.15",
      "other",
      "other",
    ],
    ["Node.js/24", "chromium", "node"],
    ["", "other", "other"],
    ["SomethingNew/1.0", "other", "other"],
  ];
  for (const [ua, column, detected] of cases) {
    assert.deepEqual(detectEngine(ua), { column, detected }, ua);
  }
});

test("in Node, without a user agent given, the host takes the Chromium column and says so", async () => {
  const h = await loadVmHostWith(createWebmushVM as WebmushVmFactory);
  assert.equal(h.limits.column, "chromium");
  assert.equal(h.limits.detected, "node");
});
