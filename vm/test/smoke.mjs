// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// vm/test/smoke.mjs -- a smoke test per library: lpeg, rex (PCRE), SQLite,
// zlib, the hashes and other utils helpers that are C (utils.md5/sha256/
// hash/base64/hex/split, utils.readdir), bc, bit; plus pcall/error/coroutine
// sanity and errors reaching JavaScript. libpng is
// tested through the export vm_image_decode (production states have no Lua
// helper for it), with a small generated image, and Double Metaphone through
// vm_metaphone.
// Every test runs on a fresh instance of the module.
import { Instance, pass } from './lib.mjs';

const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAYAAACddGYaAAAAH0lEQVR4nGP4z8DwHwwZ/v9n+P//fwMDAwODkElYBQCZDwqMCp7QRwAAAABJRU5ErkJggg==';
// 3x2 RGBA, generated with Node's zlib; pixels row by row:
// (255,0,0,255) (0,255,0,255) (0,0,255,255) / (255,255,255,128) (0,0,0,0) (18,52,86,120)

function luaBytes(u8) {
  let s = '"';
  for (const b of u8) s += '\\' + b;
  return s + '"';
}
function base64ToBytes(b64) {
  const bin = atob(b64);
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return u8;
}

const SMOKES = [
  ['lpeg', 'lpeg: arithmetic grammar with captures, named groups, folding', `
local P, R, S, V, C, Ct, Cg, Cp = lpeg.P, lpeg.R, lpeg.S, lpeg.V, lpeg.C, lpeg.Ct, lpeg.Cg, lpeg.Cp
local space = S" \\t"^0
local num = C(R"09"^1 * (P"." * R"09"^1)^-1) / tonumber * space
local function fold(t)
  local acc = t[1]
  for i = 2, #t, 2 do
    local op, v = t[i], t[i+1]
    if op == "+" then acc = acc + v elseif op == "-" then acc = acc - v
    elseif op == "*" then acc = acc * v else acc = acc / v end
  end
  return acc
end
local G = P{ "Exp",
  Exp    = Ct(V"Term" * (C(S"+-") * space * V"Term")^0) / fold,
  Term   = Ct(V"Factor" * (C(S"*/") * space * V"Factor")^0) / fold,
  Factor = num + P"(" * space * V"Exp" * P")" * space,
}
assert(G:match("2 + 3 * (4 - 1) / 3") == 5)
assert(G:match("((1.5))*4") == 6)
-- named groups into a table, plus a position capture
local name = C(R("az","AZ")^1)
local kv = Ct((Cg(name, "key") * space * "=" * space * Cg(name, "value"))) * Cp()
local t, pos = kv:match("hp = full rest")
assert(t.key == "hp" and t.value == "full" and pos == 10)
-- substitution (lpeg.Cs) and a split
local digits = R"09"^1
local masked = lpeg.Cs((digits / "#" + 1)^0):match("room 123 exit 45")
assert(masked == "room # exit #", masked)
print("lpeg_version=" .. lpeg.version())
`],
  ['rex', 'rex (PCRE): named groups, lookbehind; new/match/exec/gmatch', `
local re = rex.new("(?<=HP:)\\\\s*(?<hp>\\\\d+)/(?<max>\\\\d+)")
local s, e, caps = re:match("You have HP: 120/300 and MP: 5/10")
assert(s == 13 and e == 20, tostring(s) .. "," .. tostring(e))  -- \\s* takes the space
assert(caps[1] == "120" and caps[2] == "300")
assert(caps.hp == "120" and caps.max == "300")
-- negative lookbehind: "fox" not preceded by "red "
local r2 = rex.new("(?<!red )fox")
assert(r2:match("red fox") == nil)
assert(r2:match("blue fox") == 6)
-- exec returns offsets
local s2, e2, offs = re:exec("HP:7/9")
assert(s2 == 4 and e2 == 6 and offs[1] == 4 and offs[2] == 4 and offs[3] == 6 and offs[4] == 6)
-- gmatch with a callback
local words = {}
local n = rex.new("(\\\\w+)"):gmatch("north south east", function (m, t) words[#words+1] = t[1] end)
assert(n == 3 and words[3] == "east")
-- case-insensitive flag
local flags = rex.flags()
assert(rex.new("abc", flags.CASELESS):match("xABCx") == 2)
print("pcre_version=" .. rex.version())
`],
  ['sqlite', 'sqlite3 (lsqlite3): in-memory create/insert/select', `
local db = assert(sqlite3.open_memory())
assert(db:exec[[CREATE TABLE rooms (uid TEXT PRIMARY KEY, name TEXT, area TEXT);
               CREATE TABLE exits (dir TEXT, fromuid TEXT, touid TEXT)]] == sqlite3.OK)
local stmt = assert(db:prepare("INSERT INTO rooms VALUES (?, ?, ?)"))
for i = 1, 100 do
  stmt:bind_values(tostring(i), "Room " .. i, i % 2 == 0 and "even" or "odd")
  assert(stmt:step() == sqlite3.DONE)
  stmt:reset()
end
stmt:finalize()
local n = 0
for row in db:nrows("SELECT count(*) AS c FROM rooms WHERE area = 'even'") do n = row.c end
assert(n == 50, n)
local names = {}
for name in db:urows("SELECT name FROM rooms WHERE uid IN ('3','42') ORDER BY uid") do names[#names+1] = name end
assert(names[1] == "Room 3" and names[2] == "Room 42")
-- a failing statement reports an error code, not a crash
assert(db:exec("SELECT * FROM nowhere") ~= sqlite3.OK)
assert(db:errmsg():find("no such table"))
-- FTS3 and RTREE are compiled in, as MUSHclient's wrapper sets
assert(db:exec("CREATE VIRTUAL TABLE notes USING fts3(body)") == sqlite3.OK)
assert(db:exec("CREATE VIRTUAL TABLE boxes USING rtree(id, x0, x1)") == sqlite3.OK)
db:close()
print("sqlite_version=" .. sqlite3.version())
`],
  ['zlib', 'zlib: utils.compress / utils.decompress round trip', `
local parts = {}
for i = 1, 2000 do parts[#parts+1] = "line " .. i .. " of a fairly repetitive MUD output stream\\n" end
local text = table.concat(parts)
local z = utils.compress(text)
assert(#z < #text / 5, #z)
assert(z:byte(1) == 0x78)   -- zlib header
assert(utils.decompress(z) == text)
local z9 = utils.compress(text, 9)
assert(utils.decompress(z9) == text)
-- binary data, every byte value
local b = {} for i = 0, 255 do b[#b+1] = string.char(i) end
local bin = table.concat(b):rep(10)
assert(utils.decompress(utils.compress(bin)) == bin)
-- a known zlib stream produced elsewhere (Node's zlib, "hello hello hello")
assert(utils.decompress(utils.fromhex("789CCB48CDC9C957C84090003A2E067D")) == "hello hello hello")
print("ratio=" .. string.format("%.3f", #z / #text))
`],
  ['hashes', 'utils.md5 / sha256 / hash (SHA-1) / base64 / hex', `
assert(utils.tohex(utils.md5("abc")) == "900150983CD24FB0D6963F7D28E17F72")
assert(utils.tohex(utils.md5("")) == "D41D8CD98F00B204E9800998ECF8427E")
assert(utils.tohex(utils.sha256("abc")) == "BA7816BF8F01CFEA414140DE5DAE2223B00361A396177A9CB410FF61F20015AD")
-- utils.hash is MUSHclient's shs.c: the original 1993 SHS, i.e. SHA-0 (its
-- message expansion has no rotate), not SHA-1. These are the SHA-0 vectors.
assert(utils.hash("abc") == "0164b8a914cd2a5e74c4f7ff082c4d97f1edf880", utils.hash("abc"))
assert(utils.hash("") == "f96cea198ad1dd5617ac084a3d92c6107708c0ef", utils.hash(""))
assert(utils.base64encode("Hello, World!") == "SGVsbG8sIFdvcmxkIQ==")
assert(utils.base64decode("SGVsbG8sIFdvcmxkIQ==") == "Hello, World!")
local all = {} for i = 0, 255 do all[#all+1] = string.char(i) end
all = table.concat(all)
assert(utils.base64decode(utils.base64encode(all)) == all)
assert(utils.fromhex("414243") == "ABC")
local parts = utils.split("a,b,,c", ",")
assert(#parts == 4 and parts[3] == "" and parts[4] == "c")
`],
  ['readdir', 'utils.readdir (through the compat/io.h _findfirst stand-in), Windows-style path', `
do local f = assert(io.open("/tmp/a1.txt", "w")); f:write("12345"); f:close() end
do local f = assert(io.open("/tmp/B2.TXT", "w")); f:write("x"); f:close() end
do local f = assert(io.open("/tmp/c3.lua", "w")); f:write("x"); f:close() end
local t = assert(utils.readdir("\\\\tmp\\\\*.txt"))
assert(t["a1.txt"] and t["B2.TXT"] and not t["c3.lua"])
assert(t["a1.txt"].size == 5 and not t["a1.txt"].directory)
local none, msg = utils.readdir("/nonexistent/*.x")
assert(none == nil and type(msg) == "string")
`],
  ['bc', 'bc: arithmetic beyond 64 bits', `
local two = bc.number(2)
local big = two ^ 100
assert(tostring(big) == "1267650600228229401496703205376", tostring(big))
local f = bc.number(1)
for i = 2, 30 do f = f * i end
assert(tostring(f) == "265252859812191058636308480000000", tostring(f))
assert(tostring(big - bc.number("1267650600228229401496703205375")) == "1")
assert(tostring((big + 1) % 97) == tostring(bc.number("1267650600228229401496703205377") % 97))
assert(bc.number("18446744073709551616") == two ^ 64)
assert(bc.number(-5):isneg() and bc.iszero(bc.number(0)))
bc.digits(20)
assert(tostring(bc.sqrt(2)):sub(1, 12) == "1.4142135623", tostring(bc.sqrt(2)))
print("2^100=" .. tostring(big))
`],
  ['bit', 'bit: MUSHclient names and LuaBitOp names in one table', `
-- MUSHclient (scripting/bits.c)
assert(bit.band(0xFF0, 0x0FF) == 0x0F0)
assert(bit.bor(1, 2, 4) == 7)
assert(bit.xor(5, 3) == 6)
assert(bit.shl(1, 40) == 2^40)          -- 64-bit integer arithmetic, not 32
assert(bit.shr(2^40, 38) == 4)
assert(bit.tostring(255, 16) == "FF")
assert(bit.tostring(2^40, 2) == "1" .. string.rep("0", 40))
assert(bit.tonumber("FF", 16) == 255)
assert(bit.tonumber("-101", 2) == -5)
assert(bit.neg(0) == -1)
assert(bit.mod(17, 5) == 2)
assert(bit.test(0x42, 0x02) and not bit.test(0x02, 0x03))
assert(bit.clear(0x111, 0x01) == 0x110)
assert(bit.ashr(-16, 2) == -4)
-- LuaBitOp (LuaJIT-compatible, 32-bit)
assert(bit.rshift(-1, 28) == 15)
assert(bit.bxor(0xF0, 0xFF) == 0x0F)
assert(bit.bswap(0x12345678) == 0x78563412)
assert(bit.rol(0x12345678, 8) == 0x34567812)
assert(bit.ror(0x12345678, 8) == 0x78123456)
assert(bit.tohex(255) == "000000ff")
assert(bit.tohex(-1, -4) == "FFFF")
assert(bit.tobit(0xffffffff) == -1)
assert(bit.lshift(1, 31) == -2147483648)
assert(bit.arshift(-256, 4) == -16)
assert(bit.bnot(0) == -1)
-- shared names: MUSHclient's band/bor win (registered last, as in a
-- LuaJIT-based MUSHclient), so band/bor are NOT 32-bit-wrapping:
print("band_2^40=" .. string.format("%.0f", bit.band(2^40 + 5, 2^40 + 3)))
print("bor_neg=" .. bit.bor(0x80000000, 0))
`],
];

// pcall / error / coroutine sanity: pcall and error work across the module.
const ERROR_SANITY = `
-- plain string errors and positions
local ok, e = pcall(error, "boom")
assert(not ok and e == "boom")
ok, e = pcall(function () error("lvl") end)
assert(not ok and e:match("^chunk:%d+: lvl$"), e)
ok, e = pcall(function () error("lvl2", 2) end)
assert(not ok)
ok, e = pcall(error)
assert(not ok and e == nil)
-- runtime errors raised by the VM
ok, e = pcall(function () local x; return x.y end)
assert(not ok and e:find("attempt to index"), e)
ok, e = pcall(function () return 1 + {} end)
assert(not ok and e:find("arithmetic"), e)
-- table error objects keep their identity
local obj = { code = 42 }
ok, e = pcall(error, obj)
assert(not ok and rawequal(e, obj) and e.code == 42)
local mt = { __tostring = function (s) return "E" .. s.code end }
ok, e = pcall(error, setmetatable({ code = 7 }, mt))
assert(not ok and tostring(e) == "E7")
-- nested pcall
ok, e = pcall(function ()
  local ok2, e2 = pcall(error, "inner")
  assert(not ok2 and e2 == "inner")
  error({ again = true })
end)
assert(not ok and e.again)
-- xpcall with a traceback handler
ok, e = xpcall(function () local t = nil; return t.f end, debug.traceback)
assert(not ok and e:find("attempt to index") and e:find("stack traceback"), e)
-- error inside an error handler
ok, e = xpcall(function () error("a") end, function () error("b") end)
assert(not ok)
-- coroutines: yield/resume, an error object through resume, wrap rethrows
local co = coroutine.create(function (a)
  local b = coroutine.yield(a + 1)
  error({ b = b })
end)
local okr, v = coroutine.resume(co, 1)
assert(okr and v == 2)
okr, v = coroutine.resume(co, 7)
assert(not okr and v.b == 7 and coroutine.status(co) == "dead")
local w = coroutine.wrap(function () error("from wrap") end)
ok, e = pcall(w)
assert(not ok and e:find("from wrap"))
-- pcall inside a coroutine, error caught inside, then yield again
co = coroutine.create(function ()
  for i = 1, 3 do
    local ok2 = pcall(error, i)
    assert(not ok2)
    coroutine.yield(i)
  end
  return "done"
end)
for i = 1, 3 do local o, x = coroutine.resume(co); assert(o and x == i) end
assert(select(2, coroutine.resume(co)) == "done")
-- standard Lua 5.1: yield across pcall is an error (LuaJIT allows it)
co = coroutine.create(function () return pcall(coroutine.yield, 1) end)
local ok3, pok, msg = coroutine.resume(co)
assert(ok3 and pok == false and msg:find("yield across"), tostring(msg))
-- errors thrown from inside C library calls
ok, e = pcall(rex.new, "(unclosed")
assert(not ok and e:find("missing %)"), e)
ok, e = pcall(rex.new, "a{2,1}")
assert(not ok and e:find("out of order"), e)
ok, e = pcall(lpeg.P, { "A", A = lpeg.V"B" })
assert(not ok and e:find("rule 'B'"), e)
ok, e = pcall(lpeg.P, { "A", A = lpeg.V"A" * "x" })
assert(not ok and e:find("left recursive"), e)
ok, e = pcall(utils.decompress, "definitely not zlib")
assert(not ok and e:find("decompression"), e)
ok, e = pcall(bit.tostring, 2^60)
assert(not ok and e:find("Number too big"), e)
ok, e = pcall(string.rep)
assert(not ok and e:find("bad argument"), e)
ok, e = pcall(sqlite3.open_memory().exec)
assert(not ok)
-- an error from a Lua callback called by C (gmatch callback, sort comparator)
ok, e = pcall(function () rex.new("a"):gmatch("aaa", function () error({ cb = 1 }) end) end)
assert(not ok and e.cb == 1)
ok, e = pcall(table.sort, { 3, 2, 1 }, function () error("cmp") end)
assert(not ok and e:find("cmp"))
-- Lua stack overflow and C stack overflow are caught
local function rec () return 1 + rec() end
ok, e = pcall(rec)
assert(not ok and e:find("stack overflow"), e)
local t = setmetatable({}, {})
getmetatable(t).__index = function (s, k) return s[k] end
ok, e = pcall(function () return t.x end)
assert(not ok and (e:find("C stack overflow") or e:find("stack overflow")), e)
-- many errors in a row do not leak
collectgarbage(); local before = collectgarbage("count")
for i = 1, 20000 do pcall(error, { i }) end
collectgarbage(); local after = collectgarbage("count")
assert(after - before < 64, after - before)
-- the state is still healthy after all that
assert(select("#", pcall(print, "still alive")) == 1)
`;


function parseKV(out) {
  const kv = {};
  for (const line of out.split('\n')) {
    const m = line.match(/^([A-Za-z0-9_^.]+)=(.*)$/);
    if (m) kv[m[1]] = m[2];
  }
  return kv;
}

export async function run() {
  const rows = [];
  for (const [key, name, code] of SMOKES) {
    const inst = await Instance.create();
    const L = inst.newState();
    const r = inst.run(L, code, '=' + key);
    inst.close(L);
    const kv = parseKV(r.out);
    rows.push(pass('smoke.' + key, r.ok, Object.entries(kv).map(([k, v]) => `${k}=${v}`).join('; ') || (r.ok ? name : ''), r.ok ? '' : r.error));
  }
  {
    // libpng through vm_image_decode, with a 3x2 image and then a truncated one
    const inst = await Instance.create();
    const M = inst.M;
    const decode = (bytes) => {
      const p = M._malloc(bytes.length);
      M.HEAPU8.set(bytes, p);
      const rc = M._vm_image_decode(p, bytes.length, 0);
      M._free(p);
      if (rc !== 0) return { rc };
      const r = M._vm_result_ptr(), n = M._vm_result_len();
      const b = M.HEAPU8.slice(r, r + n);
      const dv = new DataView(b.buffer);
      const [w, h, depth, stride, colors] = [0, 4, 8, 12, 16].map((o) => dv.getUint32(o, true));
      return { rc, w, h, depth, stride, colors, pixels: [...b.subarray(20 + colors * 4)] };
    };
    const png = base64ToBytes(PNG_BASE64);
    const a = decode(png);
    // blue, green, red and alpha bytes, top row first, rows of 12 bytes
    const want = [0,0,255,255, 0,255,0,255, 255,0,0,255, 255,255,255,128, 0,0,0,0, 86,52,18,120];
    const b = decode(png.subarray(0, 40));
    const ok = a.rc === 0 && a.w === 3 && a.h === 2 && a.depth === 32 && a.stride === 12 &&
      a.colors === 0 && a.pixels.join() === want.join() && b.rc === 30067;
    rows.push(pass('smoke.png', ok, ok ? '3x2 decoded; a truncated PNG is 30067' : JSON.stringify({ a, b }).slice(0, 300),
      'vm_image_decode (libpng): BGRA of a 3x2 image; a truncated PNG is reported, not fatal'));
  }
  {
    // vm_metaphone gives the keys of a word with an alternative, of one
    // without, and of one whose primary key had to be shortened.
    const inst = await Instance.create();
    const M = inst.M;
    const keys = (word, length) => {
      const p = M._malloc(word.length + 1);
      M.HEAPU8.set([...word].map((c) => c.charCodeAt(0)), p);
      M.HEAPU8[p + word.length] = 0;
      const rc = M._vm_metaphone(p, length);
      M._free(p);
      const r = M._vm_result_ptr();
      return rc + ' ' + String.fromCharCode(...M.HEAPU8.subarray(r, r + M._vm_result_len())).replaceAll('\0', ';');
    };
    const got = [keys('Smith', 4), keys('Thomas', 4), keys('aglint', 4), keys('', 4)];
    const want = ['1 SM0,XMT;SM0;XMT;', '0 TMS;TMS;;', '1 AKLN;AKLN;ALNT;', '0 ;;;'];
    const ok = got.join() === want.join();
    rows.push(pass('smoke.metaphone', ok, ok ? 'keys of four words' : JSON.stringify(got),
      'vm_metaphone: the joined string, the primary key and the alternative key'));
  }
  {
    const inst = await Instance.create();
    const L = inst.newState();
    const r = inst.run(L, ERROR_SANITY, '=chunk');
    // uncaught errors reach JavaScript with their message
    const r2 = inst.run(L, 'rex.new("(")', '=toplevel');
    const r3 = inst.run(L, 'error({ code = 1 })', '=toplevel');
    const r4 = inst.run(L, 'this is not lua', '=syntax');
    const r5 = inst.run(L, 'print("after errors", 1, nil, true)', '=after');
    inst.close(L);
    const jsDelivery =
      r2.status === 2 && /missing \)/.test(r2.error) &&
      r3.status === 2 && /error object is a table value/.test(r3.error) &&
      r4.status === 3 && /syntax|near|expected/.test(r4.error) &&
      r5.ok && r5.out === 'after errors\t1\tnil\ttrue\n';
    rows.push(pass('smoke.errors', r.ok, r.ok ? 'pcall/error/xpcall/coroutines, table error objects, errors from inside C library calls' : '', r.ok ? '' : r.error));
    rows.push(pass('smoke.errors-to-js', jsDelivery, jsDelivery ? 'status codes 2/2/3, messages and print output delivered' : '',
      [r2, r3, r4, r5].map((x) => `status ${x.status}: ${(x.error || x.out).split('\n')[0]}`).join(' | ')));
  }
  return rows;
}
