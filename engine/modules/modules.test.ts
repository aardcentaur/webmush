// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The production module set as a whole (the preloaded list is exactly the
// set, requiring every module adds only the globals the real modules add,
// none is a file in the store), `llthreads2` and `openssl` on their own, and
// a module of this test's own writing shaped like a plugin helper that does
// web requests in a thread: it asks for the thread library, LuaSocket's HTTP
// and an HTTPS module built on lua-openssl, starts a request in a thread,
// polls it, joins it and hands the result to a callback.

import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { INSTALL, testWorld } from "../script/world-testing.test.ts";
import { PRODUCTION_MODULES } from "./index.ts";
import { type ThreadPage, threadPage, withThreads } from "./thread-testing.test.ts";
import { NO_THREADS } from "./threads.ts";

const ROOT = new URL("../../", import.meta.url);
const STOCK = new URL("external/mushclient/lua/", ROOT);

const world = (files: Record<string, string> = {}) =>
  testWorld({ files, setup: { modules: PRODUCTION_MODULES } });

/** A world whose threads run in real workers (thread-testing.test.ts). */
const threaded = (page: ThreadPage, files: Record<string, string> = {}) =>
  testWorld({ files, setup: { modules: PRODUCTION_MODULES, threads: page.manager } });

test("the preloaded list is exactly the set, and nothing else is offered", async () => {
  const w = await world();
  const names = w.lua(
    null,
    `local t = {} for k in pairs(package.preload) do t[#t + 1] = k end
     table.sort(t) return table.concat(t, " ")`,
  )[0];
  assert.equal(names, Object.keys(PRODUCTION_MODULES).sort().join(" "));
  assert.deepEqual(Object.keys(PRODUCTION_MODULES).sort(), [
    "ffi",
    "llthreads2",
    "mime.core",
    "openssl",
    "socket.core",
  ]);
  for (const name of ["jit", "jit.opt", "jit.util", "socket.http", "ltn12", "ssl", "luacom"]) {
    const r = w.lua(null, `return pcall(require, "${name}")`);
    assert.equal(r[0], false, name);
    assert.match(String(r[1]), new RegExp(`^module '${name.replace(".", "\\.")}' not found:`));
  }
});

test("requiring every module adds only the globals LuaSocket's C modules add", async () => {
  const w = await world();
  const added = w.lua(
    null,
    `local before = {} for k in pairs(_G) do before[k] = true end
     for name in pairs(package.preload) do require(name) end
     local t = {} for k in pairs(_G) do if not before[k] then t[#t + 1] = k end end
     table.sort(t) return table.concat(t, " ")`,
  )[0];
  assert.equal(added, "mime socket");
});

test("no module is a file in the store", async () => {
  const w = await world({ "lua\\placeholder.lua": "return 1" });
  const listing = w.storage.readdir(`${INSTALL}lua\\*`);
  assert.ok(Array.isArray(listing));
  assert.deepEqual(listing.map((e) => e.name).sort(), [".", "..", "placeholder.lua"]);
});

/**
 * `llthreads2` where no thread can run (no shared memory). Two ways to get
 * there: a world with no thread manager (a bare VM), and one whose manager
 * says threads are not supported.
 */
for (const how of ["no thread manager", "a manager without shared memory"] as const) {
  test(`llthreads2 without shared memory (${how}): a thread starts, is never alive, and its join reports failure`, async () => {
    const page = threadPage({ shared: false });
    try {
      const w = await testWorld({
        setup: {
          modules: PRODUCTION_MODULES,
          ...(how === "no thread manager" ? {} : { threads: page.manager }),
        },
      });
      assert.deepEqual(
        w.lua(
          null,
          `local llthreads = require "llthreads2"
           local code = string.dump(function (...) return "would have run", ... end)
           local th = llthreads.new(code, "url", 5)
           local started = th:start()
           local alive = th:alive()
           local ok, err = th:join()
           local ok2 = th:join(1)
           return started == th, alive, ok, err, ok2, llthreads.new("return 1"):start(true, false) ~= nil`,
        ),
        [true, false, false, NO_THREADS, false, true],
      );
      const bad = w.lua(null, `return pcall(require("llthreads2").new, nil)`);
      assert.equal(bad[0], false);
      assert.match(String(bad[1]), /bad argument #1 to 'new' \(string expected, got nil\)/);
      assert.deepEqual(page.starts, [], "no worker was asked for");
    } finally {
      await page.close();
    }
  });
}

test("llthreads2: the module's members and its errors", async () => {
  await withThreads(async (page) => {
    const w = await threaded(page);
    const bad = w.lua(null, `return pcall(require("llthreads2").new)`);
    assert.equal(bad[0], false);
    assert.match(String(bad[1]), /bad argument #1 to 'new' \(string expected, got no value\)/);
    const nil = w.lua(null, `return pcall(require("llthreads2").new, nil)`);
    assert.match(String(nil[1]), /bad argument #1 to 'new' \(string expected, got nil\)/);
    const tbl = w.lua(null, `return pcall(require("llthreads2").new, {})`);
    assert.match(String(tbl[1]), /bad argument #1 to 'new' \(string expected, got table\)/);
    const logger = w.lua(null, `return pcall(require("llthreads2").set_logger, print)`);
    assert.equal(logger[0], false);
    assert.match(String(logger[1]), /llthreads2\.set_logger is not implemented in WebMUSH yet$/);
    assert.deepEqual(
      w.lua(
        null,
        `local l = require "llthreads2"
         local t = {} for k in pairs(l) do t[#t + 1] = k end table.sort(t)
         return table.concat(t, " "), l._VERSION, l.interrupted_error, select("#", l.version()),
           (l.version())`,
      ),
      [
        "_VERSION interrupted_error new set_logger version",
        "0.1.7-dev",
        "llthreads2: thread was interrupted",
        4,
        0,
      ],
    );
  });
});

test("openssl: every member reads as a namespace, every call raises the named error", async () => {
  const w = await world();
  const r = w.lua(
    null,
    `local o = require "openssl"
     local ssl, x509 = o.ssl, o.x509
     local ok, e = pcall(ssl.ctx_new, "TLSv1_2")
     local ok2, e2 = pcall(o.x509.store.new)
     local ok3, e3 = pcall(o)
     o.ssl.mine = function () return "kept" end
     return type(o), type(ssl), ssl == o.ssl, ok, e, ok2, e2, ok3, e3, o.ssl.mine(), tostring(x509),
       openssl`,
  );
  assert.deepEqual(r.slice(0, 4), ["table", "table", true, false]);
  assert.match(String(r[4]), /openssl\.ssl\.ctx_new is not implemented in WebMUSH yet$/);
  assert.equal(r[5], false);
  assert.match(String(r[6]), /openssl\.x509\.store\.new is not implemented in WebMUSH yet$/);
  assert.equal(r[7], false);
  assert.match(String(r[8]), /openssl is not implemented in WebMUSH yet$/);
  assert.deepEqual(r.slice(9), ["kept", "openssl.x509 (not available in WebMUSH)", null]);
});

/** LuaSocket's Lua files from a stock MUSHclient's lua folder, by store path; null when absent. */
function stockLuaSocket(): Record<string, string> | null {
  const out: Record<string, string> = {};
  for (const f of ["socket.lua", "ltn12.lua", "mime.lua", "socket/http.lua", "socket/url.lua"]) {
    const p = new URL(f, STOCK);
    if (!fs.existsSync(p)) return null;
    out["lua\\" + f.replace("/", "\\")] = fs.readFileSync(p, "latin1");
  }
  return out;
}
const stock = stockLuaSocket();
const SKIP =
  stock === null
    ? `LuaSocket's Lua files are not in ${STOCK.pathname}: the request-in-a-thread test is skipped`
    : false;
if (stock === null) console.log(SKIP);

// Of this test's own writing: an ssl module on lua-openssl, an HTTPS module on it, and a helper
// that runs one request per thread and polls for it.
const SSL = `local openssl = require "openssl"
local M = {}
function M.wrap(sock, params) return openssl.ssl.ctx_new(params.protocol) end
return M`;
const HTTPS = `local socket = require "socket"
local ssl = require "ssl"
local ltn12 = require "ltn12"
local http = require "socket.http"
local url = require "socket.url"
local try = socket.try
local M = { PORT = 443, TIMEOUT = 60 }
function M.request(u, body) return nil, "would wrap with " .. tostring(ssl.wrap) end
return M`;
const HELPER = `local llthreads = require "llthreads2"
local http = require "socket.http"
local https = require "ssl.https"
local ltn12 = require "ltn12"
local M = {}
local function fetch(args)
  local h = args.protocol == "https" and require "ssl.https" or require "socket.http"
  return h.request(args.url, args.body)
end
function M.request(u, callback)
  local th = llthreads.new(string.dump(fetch), { url = u, protocol = u:match("^(%a+):") })
  assert(th:start())
  -- the plugin's timer polls; here the poll is a loop with a limit
  local limit = os.time() + 30
  while th:alive() and os.time() < limit do end
  if th:alive() then return callback(false, "timed out") end
  local ok, page, status = th:join()
  return callback(ok, page, status)
end
return M`;

// The thread runs, and fails where its code asks for a module: a thread has no
// file access, so the files in the store are not found.
test("a request helper that uses a thread loads, runs its thread, and gets the thread's error", {
  skip: SKIP,
}, async () => {
  await withThreads(async (page) => {
    const w = await threaded(page, {
      ...stock!,
      "lua\\ssl.lua": SSL,
      "lua\\ssl\\https.lua": HTTPS,
      "lua\\threaded_request.lua": HELPER,
    });
    const [ok, error] = w.lua(
      null,
      `local helper = require "threaded_request"
       local seen
       helper.request("https://translate.example/x?q=" .. require("socket.url").escape("bonjour"),
         function (ok, page) seen = { ok, page } end)
       return seen[1], seen[2]`,
    );
    assert.equal(ok, false);
    assert.match(String(error), /^Error from child thread: .*module 'ssl\.https' not found:/s);
    // a plain address asks for socket.http
    const [, plain] = w.lua(
      null,
      `local seen
       require("threaded_request").request("http://translate.example/x", function (ok, page) seen = { ok, page } end)
       return seen[1], seen[2]`,
    );
    assert.match(String(plain), /module 'socket\.http' not found:/);
    assert.equal(page.starts.length, 2, "a worker per thread");
  });
});
