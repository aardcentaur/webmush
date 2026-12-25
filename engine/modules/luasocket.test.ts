// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// `socket.core` and `mime.core` alone, then beneath LuaSocket's own Lua files
// as the stock bundle carries them (read from external/luasocket/src at run
// time when that folder is present; those tests are skipped, with a message,
// when it is not): the clock and the sleep, the exception helpers, the
// network's failures in LuaSocket's documented form, Base64 against the
// RFC 4648 vectors, and through mime.lua's filters.

import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { testWorld } from "../script/world-testing.test.ts";
import { loadVmHost, DEFAULT_MAX_SLEEP_MS } from "../vm-host/host.ts";
import { PRODUCTION_MODULES } from "./index.ts";
import { MIME_CORE_MODULE } from "./mime.ts";
import { HOST_NOT_FOUND, MAX_SLEEP, SOCKET_CORE_MODULE, UNREACHABLE } from "./socket.ts";

const ROOT = new URL("../../", import.meta.url);
const STOCK = new URL("external/luasocket/src/", ROOT);
const IN_LUA = ["socket", "ltn12", "mime"];
const IN_SOCKET = ["ftp", "headers", "http", "mbox", "smtp", "tp", "url"];

/** LuaSocket's Lua files, by the store path the stock bundle puts each at; null when absent. */
function stockLuaSocket(): Record<string, string> | null {
  const out: Record<string, string> = {};
  for (const name of [...IN_LUA, ...IN_SOCKET]) {
    const p = new URL(`${name}.lua`, STOCK);
    if (!fs.existsSync(p)) return null;
    const folder = IN_LUA.includes(name) ? "lua" : "socket";
    out[`${folder}\\${name}.lua`] = fs.readFileSync(p, "latin1");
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

test("socket.core registers as LuaSocket 2.0.2's C module does", async () => {
  // the loader is the one compiled into the VM, registered as it is
  assert.deepEqual(SOCKET_CORE_MODULE, { native: "socket.core" });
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
      "LuaSocket 3.1.0",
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
  // called through pcall there is no name to report: Lua words the error with '?'
  const r = w.lua(null, `return pcall(require("socket.core").sleep)`);
  assert.equal(r[0], false);
  assert.match(String(r[1]), /bad argument #1 to '\?' \(number expected, got no value\)/);
  const named = w.lua(
    null,
    `local s = require "socket.core"
     return pcall(function () local x = s.sleep() return x end)`,
  );
  assert.equal(named[0], false);
  assert.match(String(named[1]), /bad argument #1 to 'sleep' \(number expected, got no value\)/);
  assert.equal(MAX_SLEEP, 10);
});

test("a number string, a negative number, NaN and a huge number are sleeps that neither trap nor hang", async () => {
  const w = await testWorld({
    setup: { modules: PRODUCTION_MODULES },
    loadHost: (storage) => loadVmHost({ storage, onOutput: () => {}, maxSleepMs: 100 }),
  });
  const [text, negative, nan, huge, inf, hugeTime] = w.lua(
    null,
    `local s = require "socket.core"
     local t = utils.timer
     local a = t() s.sleep("0.05") local b = t()
     s.sleep(-1e300) local c = t()
     s.sleep(0/0) local d = t()
     s.sleep(1e300) local e = t()
     s.sleep(math.huge) local f = t()
     s.sleep(-math.huge) local g = t()
     return b - a, c - b, d - c, e - d, f - e, g - f`,
  ) as number[];
  assert.ok(text! >= 0.05 && text! < 1, `a string number slept ${text}`);
  assert.ok(negative! < 0.05, `a negative number slept ${negative}`);
  assert.ok(nan! < 0.05, `NaN slept ${nan}`);
  assert.ok(huge! >= 0.1 && huge! < 1, `1e300 slept ${huge} (the host's limit is 0.1 s here)`);
  assert.ok(inf! < 1, `math.huge slept ${inf}`);
  assert.ok(hugeTime! < 0.05, `-math.huge slept ${hugeTime}`);
});

test("a long sleep is cut to the host's limit, which is MAX_SLEEP seconds unless set", async () => {
  assert.equal(MAX_SLEEP * 1000, DEFAULT_MAX_SLEEP_MS);
  // the same module on a host with a limit of 0.2 s, so that the test does
  // not wait ten seconds
  const w = await testWorld({
    setup: { modules: PRODUCTION_MODULES },
    loadHost: (storage) => loadVmHost({ storage, onOutput: () => {}, maxSleepMs: 200 }),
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

test("protect, newtry and skip at their edges, as LuaSocket's C does", async () => {
  const w = await world();
  assert.deepEqual(
    w.lua(
      null,
      `local s = require "socket.core"
       -- protect checks nothing: any value gives a function, and calling one
       -- that is not callable raises Lua's own error (a string, rethrown as is)
       local p = s.protect(nil)
       local ok1, e1 = pcall(p)
       local ok2, e2 = pcall(s.protect(42))
       -- protect catches only newtry's exceptions: a table that a script
       -- raises itself is raised again, the same table
       local mine = { "mine" }
       local a, b = pcall(s.protect(function () error(mine) end))
       -- newtry's exception is {message}, with a metatable that reads as false
       local _, ex = pcall(s.newtry(), nil, "msg")
       local m = getmetatable(ex)
       local c, d = s.protect(function () error(ex) end)()
       -- an error in a finalizer takes the place of the exception, and so does
       -- the error of calling a finalizer that is not a function
       local ok4, e4 = pcall(s.newtry(function () error("late", 0) end), false, "first")
       local ok5, e5 = pcall(s.newtry(42), nil, "third")
       -- skip counts with luaL_checkint: a fraction is cut toward zero, a
       -- numeric string is a number
       local n1 = select("#", s.skip(1.9, "a", "b", "c"))
       local n2 = select("#", s.skip("2", "a", "b", "c"))
       local n3 = select("#", s.skip(-1, "a"))
       local ok3, e3 = pcall(function () local x = s.skip("x") return x end)
       return ok1, e1, ok2, e2, a, b == mine, ex[1], m, c, d, ok4, e4, ok5, e5, n1, n2, n3, ok3, e3`,
    ),
    [
      false,
      "attempt to call a nil value",
      false,
      "attempt to call a number value",
      false,
      true,
      "msg",
      false,
      null,
      "msg",
      false,
      "late",
      false,
      "attempt to call a number value",
      2,
      1,
      2,
      false,
      "test:24: bad argument #1 to 'skip' (number expected, got string)",
    ],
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
  for (const name of ["tcp4", "tcp6", "udp4", "udp6", "connect"]) {
    assert.deepEqual(
      w.lua(null, `return require("socket.core").${name}("example.com", 80)`),
      [null, UNREACHABLE],
      name,
    );
  }
  for (const name of ["getaddrinfo", "getnameinfo"]) {
    assert.deepEqual(
      w.lua(null, `return require("socket.core").dns.${name}("example.com")`),
      [null, HOST_NOT_FOUND],
      name,
    );
  }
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
  // the loader is the one compiled into the VM, registered as it is
  assert.deepEqual(MIME_CORE_MODULE, { native: "mime.core" });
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
      "MIME 1.0.3",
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
  // one argument, with more output than one of the library's buffers holds
  assert.equal(
    w.lua(
      null,
      `return m.b64(("abc"):rep(1000)) == ("YWJj"):rep(1000) and m.unb64(("YWJj"):rep(1000)) == ("abc"):rep(1000)`,
    )[0],
    true,
  );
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
    [true, "function", "LuaSocket 3.1.0", 60, "a%20b%26c", 2048, "function", "nil"],
  );
});

test("the stock socket.http file is replaced; connecting still fails as with no network", {
  skip: SKIP_STOCK,
}, async () => {
  const w = await world(stock!);
  assert.deepEqual(
    w.lua(
      null,
      `local socket = require "socket"
       local http = require "socket.http"
       local e, f = socket.connect("www.example.com", 80)
       local g, h = socket.bind("*", 4000)
       local i, j = socket.connect4("www.example.com", 80)
       local k, l = socket.connect6("www.example.com", 80)
       return http == socket.http, type(http.request), e, f, g, h, i, j, k, l`,
    ),
    [
      true,
      "function",
      null,
      UNREACHABLE,
      null,
      HOST_NOT_FOUND,
      null,
      UNREACHABLE,
      null,
      UNREACHABLE,
    ],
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

test("mime.lua's quoted-printable, line wrapping, line ends and dot stuffing", {
  skip: SKIP_STOCK,
}, async () => {
  const w = await world(stock!);
  assert.deepEqual(
    w.lua(
      null,
      `local mime, ltn12 = require "mime", require "ltn12"
       -- one byte at a time, so that every filter carries its state from chunk to chunk
       local function through(text, ...)
         local at, t = 0, {}
         local function source()
           at = at + 1
           if at <= #text then return text:sub(at, at) end
         end
         ltn12.pump.all(ltn12.source.chain(source, ltn12.filter.chain(...)), (ltn12.sink.table(t)))
         return table.concat(t)
       end
       return through("caf\\233 = 1 \\r\\nend", mime.encode("quoted-printable")),
         through("a\\r\\nb", mime.encode("quoted-printable", "binary")),
         through("caf=E9 =3D 1=20\\r\\nen=\\r\\nd", mime.decode("quoted-printable")),
         through(("x"):rep(80), mime.encode("quoted-printable"), mime.wrap("quoted-printable")),
         through("abcdefg", mime.wrap("text", 5)),
         through("abcdef", mime.encode("base64"), mime.wrap("base64", 4)),
         through("a\\nb\\r\\nc\\rd", mime.normalize()),
         through(".a\\r\\n.b", mime.stuff())`,
    ),
    [
      "caf=E9 =3D 1=20\r\nend",
      "a=0D=0Ab",
      "caf\xe9 = 1 \r\nend",
      `${"x".repeat(75)}=\r\nxxxxx=\r\n`,
      "abcde\r\nfg\r\n",
      "YWJj\r\nZGVm\r\n",
      "a\r\nb\r\nc\r\nd",
      "..a\r\n..b",
    ],
  );
});
