// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// `socket.core` and `mime.core` alone, then beneath LuaSocket's own Lua files
// as stock MUSHclient ships them (read from external/mushclient/lua at run
// time when that folder is present; those tests are skipped, with a message,
// when it is not): the clock and the sleep, the exception helpers, the
// network's failures in LuaSocket's documented form, Base64 against the
// RFC 4648 vectors, and through mime.lua's filters.

import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { testWorld } from "../script/world-testing.test.ts";
import { PRODUCTION_MODULES } from "./index.ts";
import { HOST_NOT_FOUND, MAX_SLEEP, SOCKET_CORE_MODULE, UNREACHABLE } from "./socket.ts";

const ROOT = new URL("../../", import.meta.url);
const STOCK = new URL("external/mushclient/lua/", ROOT);
const LUASOCKET_FILES = [
  "socket.lua",
  "ltn12.lua",
  "mime.lua",
  "socket/http.lua",
  "socket/url.lua",
  "socket/tp.lua",
  "socket/smtp.lua",
  "socket/ftp.lua",
];

/** LuaSocket's Lua files from a stock MUSHclient's lua folder, by store path; null when absent. */
function stockLuaSocket(): Record<string, string> | null {
  const out: Record<string, string> = {};
  for (const f of LUASOCKET_FILES) {
    const p = new URL(f, STOCK);
    if (!fs.existsSync(p)) return null;
    out["lua\\" + f.replace("/", "\\")] = fs.readFileSync(p, "latin1");
  }
  return out;
}

const stock = stockLuaSocket();
const SKIP_STOCK =
  stock === null
    ? `LuaSocket's Lua files are not in ${STOCK.pathname}: the tests through them are skipped`
    : false;
if (stock === null) console.log(SKIP_STOCK);

const world = (files: Record<string, string> = {}) =>
  testWorld({ files, setup: { modules: PRODUCTION_MODULES } });

test("socket.core registers as LuaSocket's C module does", async () => {
  const w = await world();
  assert.deepEqual(
    w.lua(
      null,
      `local s = require "socket.core"
       return s == socket, s == package.loaded.socket, s == package.loaded["socket.core"],
         s._VERSION, type(s.gettime), type(s.sleep), type(s.newtry), type(s.protect),
         type(s.skip), type(s.tcp), type(s.udp), type(s.dns), mime`,
    ),
    [
      true,
      true,
      true,
      "LuaSocket 2.0.2",
      "function",
      "function",
      "function",
      "function",
      "function",
      "function",
      "function",
      "table",
      null,
    ],
  );
});

test("gettime is calendar seconds with a fraction, and never goes backwards", async () => {
  const w = await world();
  const [t0, os0, t1, ok] = w.lua(
    null,
    `local s = require "socket.core"
     local a = s.gettime()
     local last, ok = a, true
     for i = 1, 2000 do local t = s.gettime() if t < last then ok = false end last = t end
     return a, os.time(), last, ok`,
  ) as number[];
  assert.ok(Math.abs(t0! - os0!) <= 1.5, `${t0} against ${os0}`);
  assert.ok(t1! >= t0!);
  assert.equal(ok, true);
});

test("sleep waits, returns at once for nothing, and checks its argument", async () => {
  const w = await world();
  const [slept, none] = w.lua(
    null,
    `local s = require "socket.core"
     local a = utils.timer() s.sleep(0.15) local b = utils.timer()
     s.sleep(0) s.sleep(-5) local c = utils.timer()
     return b - a, c - b`,
  ) as number[];
  assert.ok(slept! >= 0.15 && slept! < 1.5, `slept ${slept}`);
  assert.ok(none! < 0.05, `no sleep took ${none}`);
  const r = w.lua(null, `return pcall(require("socket.core").sleep)`);
  assert.equal(r[0], false);
  assert.match(String(r[1]), /bad argument #1 to 'sleep' \(number expected, got no value\)/);
  assert.equal(MAX_SLEEP, 10);
});

test("a long sleep is cut to the limit", async () => {
  // the same module with a limit of 0.2 s, so that the test does not wait ten seconds
  const source = SOCKET_CORE_MODULE.source.replace(
    `local MAX_SLEEP = ${MAX_SLEEP}`,
    "local MAX_SLEEP = 0.2",
  );
  assert.notEqual(source, SOCKET_CORE_MODULE.source);
  const w = await testWorld({
    setup: { modules: { ...PRODUCTION_MODULES, "socket.core": { source } } },
  });
  const [slept] = w.lua(
    null,
    `local a = utils.timer() require("socket.core").sleep(1e9) return utils.timer() - a`,
  ) as number[];
  assert.ok(slept! >= 0.2 && slept! < 1.5, `slept ${slept}`);
});

test("the page's stop control ends a sleep", async () => {
  const w = await world();
  const host = w.host()!;
  const signal = host.stopSignal;
  assert.ok(signal, "the host has a stop signal");
  // another thread asks for the stop after 200 ms, as the page does
  const stopper = new Worker(
    `const { workerData } = require("node:worker_threads");
     const i32 = new Int32Array(workerData);
     setTimeout(() => { Atomics.store(i32, 2, 0); Atomics.store(i32, 1, Atomics.load(i32, 0)); }, 200);`,
    { eval: true, workerData: signal },
  );
  await new Promise((r) => setTimeout(r, 50));
  const t0 = performance.now();
  const r = w.core.runAs(null, () =>
    w.scripts.run(null, `require("socket.core").sleep(8)`, "=test"),
  );
  const took = performance.now() - t0;
  await stopper.terminate();
  assert.equal(r.kind, "stopped");
  assert.ok(took < 4000, `the sleep went on for ${took} ms`);
});

test("newtry, protect and skip", async () => {
  const w = await world();
  assert.deepEqual(
    w.lua(
      null,
      `local s = require "socket.core"
       local try = s.newtry()
       local cleaned = 0
       local tidy = s.newtry(function () cleaned = cleaned + 1 end)
       local ok1 = { try(1, 2, 3) }
       local f = s.protect(function (x)
         if x == "fail" then tidy(nil, "it failed") end
         if x == "false" then try(false, "was false") end
         if x == "boom" then error("plain error", 0) end
         return "fine", x
       end)
       local a, b = f("fail")
       local c, d = f("false")
       local e, g = f("ok")
       local ok, err = pcall(f, "boom")
       local s1 = { s.skip(1, "a", "b", "c") }
       local s2 = { s.skip(3, "a", "b") }
       local s3 = select("#", s.skip(0, "a", "b"))
       return #ok1, a, b, cleaned, c, d, e, g, ok, err, table.concat(s1, ","), #s2, s3`,
    ),
    [3, null, "it failed", 1, null, "was false", "fine", "ok", false, "plain error", "b,c", 0, 2],
  );
  // an exception outside protect is a table, as LuaSocket's is
  assert.deepEqual(
    w.lua(
      null,
      `local ok, e = pcall(require("socket.core").newtry(), nil, "msg") return ok, type(e), e[1]`,
    ),
    [false, "table", "msg"],
  );
});

test("the network fails in LuaSocket's documented form; unbuilt parts raise", async () => {
  const w = await world();
  assert.deepEqual(
    w.lua(
      null,
      `local s = require "socket.core"
       local a, b = s.tcp()
       local c, d = s.udp()
       local e, f = s.dns.toip("example.com")
       local g, h = s.dns.tohostname("192.0.2.1")
       return a, b, c, d, e, f, g, h`,
    ),
    [null, UNREACHABLE, null, UNREACHABLE, null, HOST_NOT_FOUND, null, HOST_NOT_FOUND],
  );
  const unbuilt: [string, string][] = [
    ["select({}, {}, 0)", "select"],
    ["dns.gethostname()", "dns\\.gethostname"],
  ];
  for (const [call, name] of unbuilt) {
    const r = w.lua(null, `return pcall(function () return require("socket.core").${call} end)`);
    assert.equal(r[0], false);
    assert.match(
      String(r[1]),
      new RegExp(`socket\\.core\\.${name} is not implemented in WebMUSH yet$`),
    );
  }
});

// RFC 4648 section 10
const RFC4648: [string, string][] = [
  ["f", "Zg=="],
  ["fo", "Zm8="],
  ["foo", "Zm9v"],
  ["foob", "Zm9vYg=="],
  ["fooba", "Zm9vYmE="],
  ["foobar", "Zm9vYmFy"],
];

test("mime.core: Base64 against RFC 4648, with LuaSocket's filter convention", async () => {
  const w = await world();
  w.lua(null, `m = require "mime.core"`);
  for (const [plain, coded] of RFC4648) {
    assert.deepEqual(w.lua(null, `return m.b64("${plain}")`), [coded, null], plain);
    assert.deepEqual(w.lua(null, `return m.unb64("${coded}")`), [plain, null], coded);
  }
  assert.deepEqual(
    w.lua(
      null,
      `local function both(a, b) return tostring(a) .. "|" .. tostring(b) end
       return m == mime, m == package.loaded.mime, m._VERSION,
        both(m.b64("")), both(m.b64(nil)), both(m.unb64("")),
        both(m.b64("fo", "o")), both(m.b64("foob", "ar")), both(m.b64("f", "oob")),
        both(m.unb64("Zm9", "vYg")), both(m.unb64("Zm 9v\\r\\nYmFy*!")), both(m.unb64("Zm9vY"))`,
    ),
    [
      true,
      true,
      "MIME 1.0.2",
      "nil|nil",
      "nil|nil",
      "nil|nil",
      "Zm9v|",
      "Zm9vYmFy|",
      "Zm9v|b",
      "foo|Yg",
      "foobar|nil",
      "foo|nil",
    ],
  );
  // every byte value survives a round trip
  assert.equal(
    w.lua(
      null,
      `local t = {} for i = 0, 255 do t[#t + 1] = string.char(i) end
       local s = table.concat(t) return m.unb64(m.b64(s)) == s`,
    )[0],
    true,
  );
  for (const name of ["qp", "unqp", "qpwrp", "wrp", "eol", "dot"]) {
    const r = w.lua(null, `return pcall(m.${name}, "x")`);
    assert.equal(r[0], false);
    assert.match(
      String(r[1]),
      new RegExp(`mime\\.core\\.${name} is not implemented in WebMUSH yet$`),
    );
  }
});

test("LuaSocket's own files load on these modules", { skip: SKIP_STOCK }, async () => {
  const w = await world(stock!);
  assert.deepEqual(
    w.lua(
      null,
      `local socket = require "socket"
       local http = require "socket.http"
       local url = require "socket.url"
       local ltn12 = require "ltn12"
       local mime = require "mime"
       require "socket.smtp" require "socket.ftp"
       return socket == require "socket.core", type(socket.try), http.USERAGENT, http.TIMEOUT,
         url.escape("a b&c"), ltn12.BLOCKSIZE, type(mime.encode), type(jit)`,
    ),
    [true, "function", "LuaSocket 2.0.2", 60, "a%20b%26c", 2048, "function", "nil"],
  );
});

test("an HTTP request fails as with no network, never raising", { skip: SKIP_STOCK }, async () => {
  const w = await world(stock!);
  assert.deepEqual(
    w.lua(
      null,
      `local http = require "socket.http"
       local ltn12 = require "ltn12"
       local socket = require "socket"
       local a, b = http.request("http://www.example.com/page")
       local t = {}
       local c, d = http.request { url = "http://www.example.com/", sink = ltn12.sink.table(t) }
       local e, f = socket.connect("www.example.com", 80)
       local g, h = socket.bind("*", 4000)
       return a, b, c, d, e, f, g, h`,
    ),
    [null, UNREACHABLE, null, UNREACHABLE, null, UNREACHABLE, null, UNREACHABLE],
  );
});

test("mime.lua's Base64 and its filter chain", { skip: SKIP_STOCK }, async () => {
  const w = await world(stock!);
  w.lua(
    null,
    `mime = require "mime" ltn12 = require "ltn12"
     function through(source, filter)
       local t = {}
       ltn12.pump.all(ltn12.source.chain(source, filter), (ltn12.sink.table(t)))
       return table.concat(t)
     end
     -- 5,000 bytes, read in LuaSocket's blocks of 2,048, so the filter is called in pieces
     local parts = {} for i = 1, 5000 do parts[i] = string.char((i * 7) % 256) end
     data = table.concat(parts)`,
  );
  for (const [plain, coded] of RFC4648) {
    assert.deepEqual(w.lua(null, `return (mime.b64("${plain}")), (mime.unb64("${coded}"))`), [
      coded,
      plain,
    ]);
  }
  assert.deepEqual(
    w.lua(
      null,
      `local coded = through(ltn12.source.string(data), mime.encode("base64"))
       local back = through(ltn12.source.string(coded), mime.decode("base64"))
       return coded == (mime.b64(data)), back == data, #coded`,
    ),
    [true, true, 6668],
  );
});
