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
import { test } from "node:test";
import { INSTALL, testWorld } from "../script/world-testing.test.ts";
import { PRODUCTION_MODULES } from "./index.ts";
import { type ThreadPage, threadPage, withThreads } from "./thread-testing.test.ts";
import { NO_THREADS } from "./threads.ts";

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
    "socket.http",
    "ssl.https",
  ]);
  for (const name of ["jit", "jit.opt", "jit.util", "ltn12", "ssl", "luacom"]) {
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

test("a thread's request gets the page's answer through socket.http and ssl.https", async () => {
  const asked: string[] = [];
  await withThreads(
    async (page) => {
      const w = await threaded(page);
      w.lua(
        null,
        `local llthreads = require "llthreads2"
         local function fetch(u)
           local h = u:match("^https") and require "ssl.https" or require "socket.http"
           return h.request(u)
         end
         threads = {}
         for i, u in ipairs { "https://translate.example/x?q=bonjour", "http://translate.example/x" } do
           threads[i] = llthreads.new(string.dump(fetch), u)
           assert(threads[i]:start())
         end`,
      );
      const end = performance.now() + 10000;
      while (w.lua(null, `return threads[1]:alive() or threads[2]:alive()`)[0] === true) {
        assert.ok(performance.now() < end, "the threads did not finish");
        await new Promise((r) => setTimeout(r, 5));
      }
      const r = w.lua(
        null,
        `local a, b, c = threads[1]:join()
         local d, e, f = threads[2]:join()
         return a, b, c, d, e, f`,
      );
      assert.deepEqual(r, [true, "answer 1", 200, true, "answer 2", 200]);
      assert.deepEqual(asked.sort(), [
        "http://translate.example/x",
        "https://translate.example:443/x?q=bonjour",
      ]);
    },
    {
      web: (ask) => {
        asked.push(ask.url);
        return {
          ok: true,
          status: 200,
          statusLine: new TextEncoder().encode("HTTP/1.1 200 OK"),
          headers: [],
          body: new TextEncoder().encode(`answer ${ask.url.startsWith("https") ? 1 : 2}`),
        };
      },
    },
  );
});
