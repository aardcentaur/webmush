// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// vm/test/fixes.mjs -- the behaviour of rex, sqlite3 and utils (lrexlib.c,
// lsqlite3.c and lua_compress.c): empty matches in gmatch, errors from
// callbacks, a regular expression used inside its own callback, statements
// and row iterators that outlive their database variable, callbacks that use
// a running statement, released callbacks, column reads after a reset, and
// utils.decompress on bad data.
// Every test runs on a fresh instance of the module.
import { Instance, pass } from './lib.mjs';

async function fresh() {
  const inst = await Instance.create();
  return { inst, L: inst.newState() };
}
// run Lua that prints; returns { r, line }, the output's lines joined by " | "
// and its tabs as spaces
function lines(inst, L, code) {
  const r = inst.run(L, code, '=t.lua');
  return { r, line: r.out.trim().split('\n').join(' | ').replace(/\t/g, ' ') };
}
const shown = (x) => x.line || String(x.r.error).split('\n')[0];

// gmatch's count and matches as "n:m1,m2,...", each match quoted
const G = String.raw`local function g(re, s, ...)
  local t = {}
  local n = re:gmatch(s, function (m) t[#t + 1] = string.format("%q", m) end, ...)
  return n .. ":" .. table.concat(t, ",")
end
`;

export async function run() {
  const rows = [];
  const check = async (id, code, want, detail) => {
    const { inst, L } = await fresh();
    const x = lines(inst, L, code);
    rows.push(pass(id, x.r.ok && x.line === want, shown(x), detail));
  };

  // ---- rex: empty matches in gmatch
  await check('rex.gmatch-empty-matches', G + `print(g(rex.new("a*"), "baaac"))
print(g(rex.new("a*"), "baaac", 3))
print(g(rex.new(""), ""), g(rex.new(""), "abc"))`,
  '4:"","aaa","","" | 3:"","aaa","" | 1:"" 4:"","","",""',
  'a* on "baaac" matches "", "aaa", "" and "", and a limit of 3 stops after three. An empty pattern matches once in "" and four times in "abc".');
  await check('rex.gmatch-empty-match-steps', G + `local U = rex.flags().UTF8
print(g(rex.new("x*", U), "\\195\\169"), g(rex.new("x*"), "\\195\\169"), g(rex.new("x*", U), "a\\195\\169b"))
print(g(rex.new("x*"), "a\\r\\nb"), g(rex.new("(*CRLF)x*"), "a\\r\\nb"))
print(g(rex.new("\\\\b"), "ab cd"))`,
  '2:"","" 3:"","","" 4:"","","","" | 5:"","","","","" 4:"","","","" | 4:"","","",""',
  'After an empty match gmatch steps over a whole character. With the UTF8 flag "é" (2 bytes) gives 2 matches, without it 3, and "aéb" gives 4. With (*CRLF) a CR LF pair is one step, so "a\\r\\nb" gives 4 matches, else 5. \\b on "ab cd" gives 4.');

  // ---- rex: a regular expression used inside its own callback
  await check('rex.regex-in-own-callback', `local r = rex.new("\\\\w+")
print(r:gmatch("ab cd ef", function (m) r:match("zzzzzzzzzzzz") end))`, '3',
  'a gmatch callback that matches with the same regular expression leaves the outer gmatch its own offsets');

  // ---- rex: errors from callbacks
  await check('rex.callback-errors', `local E = {}
local r = rex.new("\\\\w+")
local ok1, e1 = pcall(function () return r:gmatch("ab", function () error(E) end) end)
local ok2, e2 = pcall(function () return r:gmatch("ab", function () error("s", 0) end) end)
print(ok1, e1 == E, ok2, e2, (r:match("xy zz")))
local c = rex.new("(?C1)a")
local ok3, e3 = pcall(function () return c:match("xa", 1, 0, function () error(E) end) end)
local ok4, e4 = pcall(function () return c:gmatch("xa", function () end, 0, 0, function () error("cs", 0) end) end)
print(ok3, e3 == E, ok4, e4, (c:match("xa")), c:gmatch("aa", function () end))`,
  'false true false s 1 | false true false cs 2 2',
  'an error raised in a gmatch callback or a callout function reaches the script with the same value, a table included, and the regular expression matches normally afterwards');

  // ---- sqlite3: statements and row iterators outlive their database variable
  await check('sqlite.rows-of-unreferenced-db', `do
  local db = sqlite3.open("/tmp/rows.db")
  db:exec("CREATE TABLE t (x); WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 500) INSERT INTO t SELECT x FROM c")
  db:close()
end
local n, sum = 0, 0
for row in sqlite3.open("/tmp/rows.db"):nrows("SELECT x FROM t ORDER BY x") do collectgarbage() n = n + 1 sum = sum + row.x end
print(n, sum)`, '500 125250',
  'a row iterator on a database no variable holds (a file in the module\'s own file system, filled first) reads all 500 rows with a full collection at each row');
  await check('sqlite.statement-outlives-db', `local stmt
do local db = sqlite3.open_memory() stmt = db:prepare("SELECT 42") end
collectgarbage() collectgarbage()
print(stmt:step(), stmt:get_value(0))`, '100 42',
  'a statement keeps its database open after the database\'s variable is gone and collected');

  // ---- sqlite3: a callback that uses the statement running it
  await check('sqlite.busy-statement-in-callback', `local db = sqlite3.open_memory()
db:exec("CREATE TABLE t (a); INSERT INTO t VALUES (1); INSERT INTO t VALUES (2)")
local s, seen
db:create_function("f", 0, function (ctx)
  if not seen then
    local ok, e = pcall(function () for r in s:nrows() do end end)
    seen = table.concat({ s:step(), s:reset(), s:finalize(), s:bind_values(), db:close(), tostring(ok), e }, " ")
  end
  ctx:result_int(7)
end)
s = db:prepare("SELECT a, f() FROM t")
local a = s:step() local v = s:get_value(1) local b, c = s:step(), s:step()
print(seen)
print(a, v, b, c, s:finalize(), db:close())`,
  '5 5 5 5 5 false t.lua:6: attempt to use busy sqlite virtual machine | 100 7 100 101 0 0',
  'inside an SQL function, while the statement that calls it steps, s:step, s:reset, s:finalize, s:bind_values and db:close return BUSY (5) and the statement\'s row iterator raises an error. The outer step finishes, and the statement and database close normally.');

  // ---- sqlite3: callbacks are released
  await check('sqlite.replaced-function-released', `local w = setmetatable({}, { __mode = "k" })
local db = sqlite3.open_memory()
local f1 = function (ctx) ctx:result_int(1) end
w[f1] = true
db:create_function("g", 0, f1)
f1 = nil
db:create_function("g", 0, function (ctx) ctx:result_int(2) end)
collectgarbage() collectgarbage()
local left = 0 for _ in pairs(w) do left = left + 1 end
local got for x in db:urows("SELECT g()") do got = x end
print(left, got)`, '0 2',
  'registering a function name again releases the first Lua function, which is collected, and the second one answers');
  await check('sqlite.db-in-own-callback-collected', `local w = setmetatable({}, { __mode = "k" })
do
  local d = sqlite3.open_memory()
  d:create_function("h", 0, function (ctx) ctx:result_int(d:isopen() and 1 or 0) end)
  w[d] = true
end
collectgarbage() collectgarbage()
local n = 0 for _ in pairs(w) do n = n + 1 end
print(n)`, '0',
  'a database whose own SQL function refers to it is collected once no variable holds it');

  // ---- sqlite3: column reads after reset
  await check('sqlite.reset-clears-row', `local db = sqlite3.open_memory()
db:exec("CREATE TABLE t (a, b); INSERT INTO t VALUES (1, 2)")
local q = db:prepare("SELECT a, b FROM t")
print(q:step())
q:reset()
for _, m in ipairs({ "get_value", "get_values", "get_named_values", "get_uvalues" }) do
  local ok, e = pcall(function () if m == "get_value" then return q:get_value(0) end return q[m](q) end)
  print(m, ok, e)
end`,
  '100 | get_value false t.lua:7: misuse of function | get_values false t.lua:7: misuse of function | get_named_values false t.lua:7: misuse of function | get_uvalues false t.lua:7: misuse of function',
  'stmt:reset after a step that returned a row leaves no row, so a column read raises "misuse of function"');

  // ---- utils.decompress on bad data
  {
    const { inst, L } = await fresh();
    inst.run(L, 'for i = 1, 200 do pcall(utils.decompress, "garbage") end collectgarbage()');
    const before = inst.M.HEAPU8.byteLength;
    const x = lines(inst, L, `local same = 0
for i = 1, 5000 do
  local ok, e = pcall(function () return utils.decompress("x\\156bad data") end)
  if not ok and e == "t.lua:3: error on decompression" then same = same + 1 end
end
collectgarbage()
print(same)`);
    const after = inst.M.HEAPU8.byteLength;
    rows.push(pass('utils.decompress-bad-data', x.r.ok && x.line === '5000' && after === before,
      `${shown(x)} of 5,000 failures gave the message with its position; module memory ${before} B before, ${after} B after`,
      'utils.decompress on corrupt data raises "error on decompression" with the caller\'s position every time, and frees zlib\'s state each time, so the module\'s memory does not grow'));
  }
  return rows;
}
