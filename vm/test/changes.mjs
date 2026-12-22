// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// vm/test/changes.mjs -- one test (or more) per change to third-party source,
// proving it is in the build. Tests of a patch are named after its number in
// vm/patches/ (patch05.*); tests of a build setting are named build.*. The
// stop check (patch 02) is tested in stop.mjs, because it needs the main
// thread to set the stop flag; the lpeg patches (11 to 13) in lpeg.mjs; the
// patches to bc's library (17 and 18) in bc.mjs.
// Every test runs on a fresh instance of the production module, except where
// it says "test build".
import { Instance, PROBE_JS, pass, row } from './lib.mjs';

// fresh instance + state, optional limits set before the state is made
async function fresh(limits = {}, js) {
  const inst = await Instance.create(js);
  const M = inst.M;
  // vm_set_depth_limits sets all four; the ones not given keep the defaults
  if (Object.keys(limits).length) {
    const rc = M._vm_set_depth_limits(limits.maxccalls ?? 200, limits.parselimit ?? 200,
      limits.exprdepth ?? 249, limits.cbweight ?? 2);
    if (rc !== 0) throw new Error('vm_set_depth_limits refused');
  }
  return { inst, M, L: inst.newState() };
}
const firstLine = (s) => String(s || '').split('\n')[0];
// run Lua that prints exactly one line; returns { r, line }
function one(inst, L, code) {
  const r = inst.run(L, code);
  return { r, line: r.out.trim() };
}
// the state still works after the test (no damage, module alive)
function alive(inst, L) {
  const r = inst.run(L, 'local t = {} for i = 1, 1000 do t[i] = tostring(i) end print(#table.concat(t), pcall(error, "e"))');
  return r.ok && r.out === '2893\tfalse\te\n';
}

export async function run() {
  const rows = [];

  // ---- patch 01: lua_compress.c cast (in decompress_buffer, which utils.decompress runs)
  {
    const { inst, L } = await fresh();
    const { r, line } = one(inst, L, 'print(utils.decompress(utils.fromhex("789CCB48CDC9C957C84090003A2E067D")), utils.decompress(utils.compress(string.rep("WebMUSH ", 1000))) == string.rep("WebMUSH ", 1000))');
    rows.push(pass('patch01.lua_compress-cast', r.ok && line === 'hello hello hello\ttrue', line || firstLine(r.error),
      'utils.decompress, whose decompress_buffer holds the patched line, inflates a known stream and a round trip'));
  }

  // ---- patch 03: \x escapes
  {
    const { inst, L } = await fresh();
    const a = one(inst, L, 'print("\\x41" == "A", "\\x4a\\x4A" == "JJ", #"\\x00", ("\\xff"):byte(), "a\\x41b" == "aAb")');
    rows.push(pass('patch03.hex-escape', a.r.ok && a.line === 'true\ttrue\t1\t255\ttrue', a.line || firstLine(a.r.error), '"\\x41" is "A" (stock 5.1 reads "x41")'));
    const b = one(inst, L, 'local f1, e1 = loadstring([[return "\\xZZ"]]) local f2, e2 = loadstring([[return "\\x4"]]) print(f1 == nil and e1:find("invalid escape sequence") ~= nil, f2 == nil and e2:find("invalid escape sequence") ~= nil)');
    rows.push(pass('patch03.hex-escape-invalid', b.r.ok && b.line === 'true\ttrue', b.line || firstLine(b.r.error), '"\\xZZ" and "\\x4" are lexer errors, as in LuaJIT'));
  }

  // ---- patch 05: the hybrid PCRE matcher (and the recursion limit as a memory bound)
  {
    const { inst, L } = await fresh();
    const code = `local re = rex.new("(?:a|b)*c")
local s = string.rep("ab", 10000)
assert(#s == 20000)
local s1, e1 = re:match(s .. "c")
local s2 = re:match(s)
print(s1, e1, s2)`;
    const r = inst.run(L, code);
    const ok = r.ok && r.out === '1\t20001\tnil\n' && alive(inst, L);
    rows.push(pass('patch05.pcre-deep-match', ok, r.died ? r.error : r.out.trim().replace(/\t/g, ' '),
      'rex (?:a|b)*c on a 20,000-character subject: with a final "c" it matches 1..20001, without it there is no match; the module is alive afterwards (stock PCRE killed Chromium at about 940 characters)'));
    const r2 = inst.run(L, 'local re = rex.new("(?:a|b)*c") print(re:match(string.rep("ab", 100000) .. "c"))');
    rows.push(pass('patch05.pcre-recursion-limit', r2.ok && alive(inst, L), r2.died ? r2.error : `returns "${r2.out.trim()}"`,
      'a 200,001-character subject needs about 200,003 levels: the recursion limit (200,000) stops it; rex reports that as no match (as MUSHclient does; a known fault the trigger engine should report), and the module is alive'));
  }
  {
    // test build: the same objects for PCRE, with a counter of heap-tier entries
    const { inst, L } = await fresh({}, PROBE_JS);
    const { r, line } = one(inst, L, 'local e0 = _webmush.hybrid() rex.new("(?:a|b)*c"):match(string.rep("ab", 10000) .. "c") local e1 = _webmush.hybrid() rex.new("(a)b"):match("xab") print(e1 - e0, _webmush.hybrid() - e1)');
    const [deep, shallow] = line.split('\t').map(Number);
    rows.push(pass('patch05.pcre-hybrid-tier', r.ok && deep > 0 && shallow === 0, `heap tier entered ${deep} time(s) for the deep match, ${shallow} for a shallow one`,
      'test build: the deep match goes past 32 native levels into the heap tier; an ordinary match stays native'));
  }

  // ---- build setting: PCRE nested-group limit 50 (build-time definition)
  {
    const { inst, L } = await fresh();
    const { r, line } = one(inst, L, `local function nest(n) return string.rep("(", n) .. "a" .. string.rep(")", n) end
local ok50 = pcall(rex.new, nest(50))
local ok51, e51 = pcall(rex.new, nest(51))
print(ok50, ok51, e51)`);
    rows.push(pass('build.pcre-parens-limit', r.ok && /^true\tfalse\tparentheses are too deeply nested/.test(line), line.replace(/\t/g, ' '),
      '50 nested groups compile; 51 give PCRE\'s compile error (stock limit 250)'));
  }

  // ---- patch 07: Lua pattern-matcher depth 200
  {
    const { inst, L } = await fresh();
    const { r, line } = one(inst, L, `local function try(n) local ok, e = pcall(string.find, string.rep("a", n), string.rep("a?", n)) return ok and "ok" or e end
print(try(199), try(200), try(5000))`);
    rows.push(pass('patch07.pattern-depth', r.ok && line === 'ok\tpattern too complex\tpattern too complex' && alive(inst, L), line.replace(/\t/g, ' '),
      'a pattern of 199 items (200 match() levels) matches; 200 items and 5,000 items give "pattern too complex" (stock 5.1: no limit, dies at about 2,640 in Chromium)'));
  }

  // ---- patch 08: SQLite expression depth set at start-up
  for (const d of [undefined, 437, 79]) {
    const { inst, M, L } = await fresh(d === undefined ? {} : { exprdepth: d });
    const want = M._webmush_get_sqlite_exprdepth();
    const { r, line } = one(inst, L, `local db = sqlite3.open_memory()
local function try(n) local rc = db:exec("SELECT " .. string.rep("abs(", n) .. "1" .. string.rep(")", n)) return rc == sqlite3.OK and "ok" or db:errmsg() end
print(try(${want - 1}), try(${want}))`);
    const ok = r.ok && line === `ok\tExpression tree is too large (maximum depth ${want})` && (d !== undefined || want === 249);
    rows.push(pass(`patch08.sqlite-expr-depth-${d === undefined ? 'default-249' : d}`, ok, `limit ${want}: ${line.replace(/\t/g, ' | ')}`,
      `nested function calls: ${want - 1} compile, ${want} give SQLite's own error`));
  }

  // ---- patch 09: run-time nesting limit, as a Lua error ("C stack overflow")
  const NEST_PCALL = `local depth = 0
local function f(n) depth = math.max(depth, n); local ok, e = pcall(f, n + 1); if not ok then error(e, 0) end end
local ok, e = pcall(f, 1)
print(depth, ok, e)`;
  const NEST_GSUB = `local depth = 0
local function g(n) depth = math.max(depth, n); return (string.gsub("x", "x", function () return g(n + 1) end)) end
local ok, e = pcall(g, 1)
print(depth, ok, (e:gsub("^.-:%d+: ", "")))`;
  for (const lim of [200, 30]) {
    const { inst, M, L } = await fresh({ maxccalls: lim });
    const a = one(inst, L, NEST_PCALL);
    const b = one(inst, L, NEST_GSUB);
    const got = M._webmush_get_maxccalls();
    const ok = got === lim && a.r.ok && b.r.ok && a.line === `${lim - 2}\tfalse\tC stack overflow` && b.line === `${lim - 2}\tfalse\tC stack overflow` && alive(inst, L);
    rows.push(pass(`patch09.runtime-limit-${lim}`, ok, `pcall: ${a.line.replace(/\t/g, ' ')}; gsub: ${b.line.replace(/\t/g, ' ')}`,
      `run-time limit ${lim} (vm_set_depth_limits): nesting stops with a catchable "C stack overflow" at depth ${lim - 2}; the state works afterwards`));
  }
  {
    // the default is the stock 200 without any setter call
    const { inst, M, L } = await fresh();
    const a = one(inst, L, NEST_PCALL);
    rows.push(pass('patch09.runtime-limit-default', M._webmush_get_maxccalls() === 200 && a.line === '198\tfalse\tC stack overflow', `default ${M._webmush_get_maxccalls()}: ${a.line.replace(/\t/g, ' ')}`));
  }

  // ---- patch 09: the parser's own limit
  const PARENS = (n) => `local f, e = loadstring("return " .. string.rep("(", ${n}) .. "1" .. string.rep(")", ${n})) print(f ~= nil and "ok" or e:gsub("^.-:%d+: ", ""))`;
  for (const pl of [200, 79]) {
    const { inst, M, L } = await fresh({ parselimit: pl });
    const a = one(inst, L, PARENS(pl - 2));
    const b = one(inst, L, PARENS(pl - 1));
    const ok = M._webmush_get_parselimit() === pl && a.line === 'ok' && b.line === 'chunk has too many syntax levels';
    rows.push(pass(`patch09.parser-limit-${pl}`, ok, `${pl - 2} parentheses: ${a.line}; ${pl - 1}: ${b.line}`,
      `parser limit ${pl} (vm_set_depth_limits)`));
  }
  {
    // separate from the run-time limit: Safari's pair (30 run-time, 79 parser)
    const { inst, L } = await fresh({ maxccalls: 30, parselimit: 79 });
    const a = one(inst, L, PARENS(70));
    const b = one(inst, L, `local f = assert(loadstring("return " .. string.rep("(", 70) .. "1" .. string.rep(")", 70)))
local function deep(n) if n == 0 then return f() end local ok, v = pcall(deep, n - 1) return v end
print(deep(20))`);
    rows.push(pass('patch09.parser-limit-separate', a.line === 'ok' && b.line === '1', `run-time 30, parser 79: 70 nested parentheses compile (${a.line}) and run from 20 levels deep (${b.line})`,
      'with stock 5.1 counting, 70 syntax levels would exceed a shared limit of 30'));
  }

  // ---- patch 09: SQLite callbacks weigh two levels
  {
    const CB = `local db = sqlite3.open_memory() local depth = 0
db:create_function("f", 1, function (ctx, k) depth = math.max(depth, k) db:exec("SELECT f(" .. (k + 1) .. ")") ctx:result_int(1) end)
db:exec("SELECT f(1)") print(depth)`;
    const res = {};
    const dflt = (await fresh()).M._webmush_get_cbweight();
    for (const w of [1, 2]) for (const lim of [200, 30]) {
      const { inst, L } = await fresh({ cbweight: w, maxccalls: lim });
      res[`w${w}l${lim}`] = Number(one(inst, L, CB).line);
      if (!alive(inst, L)) res.dead = true;
    }
    const ok = dflt === 2 && !res.dead && res.w1l200 === 99 && res.w2l200 === 66 && res.w1l30 === 14 && res.w2l30 === 9;
    rows.push(pass('patch09.sqlite-callback-weight', ok,
      `default weight ${dflt}; SQL function recursion depth at limit 200: ${res.w1l200} (weight 1) vs ${res.w2l200} (weight 2); at limit 30: ${res.w1l30} vs ${res.w2l30}`,
      'each level of the recursion counts webmush_cbweight levels (set with vm_set_depth_limits) for the call from SQLite into Lua, and one more for the protected call around db:exec'));
  }

  // ---- patch 09: one budget for one stack
  {
    // a load() reader that loads again: the inner parse shares the outer
    // parse's syntax levels instead of starting from none
    const { inst, L } = await fresh({ parselimit: 200 });
    const a = one(inst, L, `local inner
local function make(depth, nest)
  local src = "return " .. string.rep("(", depth) .. "1" .. string.rep(")", depth)
  local i = 0
  return function()
    i = i + 1
    if nest and i == 7 + 150 then local f, e = load(make(60, false)) inner = f and "ok" or e:gsub("^.-:%d+: ", "") end
    return src:sub(i, i)
  end
end
local f = load(make(150, true))
print(f ~= nil, inner)`);
    const ok = a.line === 'true\tchunk has too many syntax levels' && alive(inst, L);
    rows.push(pass('patch09.parse-inside-parse', ok, a.line,
      'a parse begun 150 syntax levels deep (from a load() reader) has 50 left: 60 nested parentheses are refused, where alone they compile'));
  }
  {
    // lsqlite3 calls back on a thread kept when the database was opened; a
    // callback reached from a deeper thread starts from that thread's count
    const { inst, L } = await fresh({ maxccalls: 200 });
    const a = one(inst, L, `local db
local co = coroutine.create(function() db = sqlite3.open_memory() coroutine.yield() end)
coroutine.resume(co)
local seen
db:progress_handler(1, function() seen = seen or select(2, pcall(function() local d = 0 local function f() d = d + 1 local ok, e = pcall(f) if not ok then error(e, 0) end end local ok, e = pcall(f) return d end)) return false end)
local function at(n) if n == 0 then db:exec("select 1") return end local ok, e = pcall(at, n - 1) if not ok then error(e, 0) end end
at(150)
print(seen)`);
    const n = Number(a.line);
    const ok = n > 0 && n < 200 - 150 && alive(inst, L);
    rows.push(pass('patch09.sqlite-callback-from-deep-thread', ok, `a progress handler on the opening thread, reached from 150 levels deep, could nest ${a.line} more`,
      'the callback starts at the calling thread\'s count plus the weight, not at the count of the thread that opened the database'));
  }

  // ---- patch 14: lsqlite3 calls back on the state's main thread
  {
    const { inst, L } = await fresh();
    const a = one(inst, L, `local dbs = {}
for i = 1, 20 do coroutine.wrap(function() dbs[i] = sqlite3.open_memory() end)() end
collectgarbage() collectgarbage()
local n = 0
for i = 1, 20 do
  for j = 1, 200 do local t = coroutine.create(function() end) end
  dbs[i]:progress_handler(1, function() local x = {} for k = 1, 100 do x[k] = tostring(k) end return false end)
  dbs[i]:create_function("f", 0, function(ctx) ctx:result_int(coroutine.running() == nil and 7 or 0) end)
  for r in dbs[i]:nrows("select f() as v") do n = n + r.v end
end
collectgarbage()
print(n)`);
    const ok = a.line === '140' && alive(inst, L);
    rows.push(pass('patch14.main-thread', ok, a.line || firstLine(a.r.error),
      'databases opened in coroutines that have ended and been collected call back on the main thread (stock lsqlite3 writes into the freed coroutine and the module dies)'));
  }
  {
    const { inst, L } = await fresh();
    const a = one(inst, L, `local db
local co = coroutine.create(function() db = sqlite3.open_memory() local x = coroutine.yield() return "done", x end)
coroutine.resume(co)
db:create_function("f", 0, function(ctx)
  coroutine.resume(coroutine.create(function() return coroutine.resume(co, "hi") end))
  ctx:result_int(1)
end)
print(db:exec("select f()"), coroutine.status(co))`);
    const ok = a.line === '0\tdead' && alive(inst, L);
    rows.push(pass('patch14.suspended-thread', ok, a.line || firstLine(a.r.error),
      'a callback of a database opened in a suspended coroutine runs on the main thread, so the callback can resume that coroutine'));
  }

  // ---- patch 15: SQLite's nesting through names held to the expression depth
  for (const d of [undefined, 79]) {
    const { inst, M, L } = await fresh(d === undefined ? {} : { exprdepth: d });
    const want = M._webmush_get_sqlite_exprdepth();
    const a = one(inst, L, `local db = sqlite3.open_memory()
local function largest(make, from)
  for k = from, 1, -1 do if db:exec(make(k)) == sqlite3.OK then return k end end
  return 0
end
local msg = "Expression tree is too large (maximum depth ${want})"
db:exec("CREATE VIEW v0 AS SELECT 1 AS x")
for i = 1, 600 do db:exec("CREATE VIEW v" .. i .. " AS SELECT x FROM v" .. (i - 1)) end
local views = largest(function(k) return "SELECT * FROM v" .. k end, 600)
db:exec("SELECT * FROM v600") local e1 = db:errmsg()
local from = largest(function(k) return "SELECT * FROM " .. string.rep("(SELECT * FROM ", k) .. "(SELECT 1)" .. string.rep(")", k) end, 400)
db:exec("SELECT * FROM " .. string.rep("(SELECT * FROM ", 5000) .. "(SELECT 1)" .. string.rep(")", 5000)) local e2 = db:errmsg()
local cte = largest(function(k)
  local t = {"c0 AS (SELECT 1 AS x)"}
  for i = 1, k do t[#t + 1] = "c" .. i .. " AS (SELECT x FROM c" .. (i - 1) .. ")" end
  return "WITH " .. table.concat(t, ", ") .. " SELECT * FROM c" .. k end, 400)
for i = 0, 300 do db:exec("CREATE TABLE t" .. i .. " (n)") end
for i = 0, 299 do db:exec("CREATE TRIGGER g" .. i .. " AFTER INSERT ON t" .. i .. " BEGIN INSERT INTO t" .. (i + 1) .. " VALUES (1); END;") end
local trig = 0
for k = 0, 300 do if db:exec("INSERT INTO t" .. k .. " VALUES (1)") == sqlite3.OK then trig = 300 - k break end end
local gen = largest(function(k)
  local c = {"g0"} for i = 1, k do c[#c + 1] = "g" .. i .. " AS (g" .. (i - 1) .. " + 1)" end
  db:exec("DROP TABLE IF EXISTS gc")
  return "CREATE TABLE gc (" .. table.concat(c, ", ") .. ")" end, 400)
print(views, from, cte, trig, gen, e1 == msg, e2)`);
    // the outer SELECT costs 1 (its result column); each view costs 2 (the
    // heights of a view's own expressions are not kept in the schema's
    // copy), each FROM subquery or CTE 3 (its result column, and 2), each
    // trigger 2, each generated column 4 (g + 1, and 2); a chain of k views,
    // subqueries or CTEs expands k + 1 of them (down to v0, c0, the last
    // subquery)
    const exp = [Math.floor((want - 1) / 2) - 1, Math.floor((want - 1) / 3) - 1,
      Math.floor((want - 1) / 3) - 1,
      Math.floor((want - 1) / 2), Math.floor(want / 4)].join('\t') + '\ttrue\tparser stack overflow';
    const ok = a.r.ok && a.line === exp && alive(inst, L);
    rows.push(pass(`patch15.sql-nesting-${d === undefined ? 'default-249' : d}`, ok,
      `limit ${want}: views, FROM subqueries, CTEs, triggers, generated columns: ${a.line.replace(/\t/g, ' | ') || firstLine(a.r.error)} (expected ${exp.replace(/\t/g, ' | ')})`,
      'views on views, FROM subqueries, common table expressions, trigger chains and generated columns stop at the expression depth with SQLite\'s own error; 5,000 nested FROM subqueries stop the parser'));
  }

  // ---- patch 19: the position in utils.decompress's errors
  {
    const { inst, L } = await fresh();
    const r = inst.run(L, `local function try(f) local ok, e = pcall(f) return tostring(e) end
print(try(function () return utils.decompress("garbage") end))
print(try(function () return utils.decompress(utils.compress("ok")) .. nil end))
print(select(2, pcall(utils.decompress, "garbage")))`, '=t.lua');
    const line = r.out.trim().split('\n').join(' | ');
    const want = 't.lua:2: error on decompression | t.lua:3: attempt to concatenate a nil value | error on decompression';
    rows.push(pass('patch19.decompress-error-position', r.ok && line === want, line || firstLine(r.error),
      'utils.decompress on bad data raises "error on decompression" with the position of the Lua code that called it. Called straight from pcall it has no Lua caller and no position.'));
  }

  // ---- patch 20: the position in errors from lsqlite3's guarded methods
  {
    const { inst, L } = await fresh();
    const r = inst.run(L, `local db = sqlite3.open_memory()
db:exec("CREATE TABLE t (a); INSERT INTO t VALUES (1)")
local s = db:prepare("SELECT a FROM t")
local function try(f) local ok, e = pcall(f) return type(e) == "table" and "table" or tostring(e) end
print(try(function () return db:exec(nil) end))
print(try(function () return s:get_value() end))
print(try(function () s:step() s:reset() return s:get_value(0) end))
print(try(function () s:step() return s:get_value(5) end))
print(try(function () for r in db:rows("bogus sql") do end end))
print(try(function () return select(2, pcall(db.exec, db, nil)) end))
local b = db:prepare("SELECT :x")
print(try(function () return b:bind_names(setmetatable({}, { __index = function () error("lookup") end })) end))
print(try(function () return b:bind_names(setmetatable({}, { __index = function () error({}) end })) end))`, '=t.lua');
    const line = r.out.trim().split('\n').join(' | ');
    const want = ["t.lua:5: bad argument #2 to '?' (string expected, got nil)",
      "t.lua:6: bad argument #2 to '?' (number expected, got no value)",
      't.lua:7: misuse of function', 't.lua:8: index out of range [0..0]',
      'near "bogus": syntax error', "bad argument #2 to '?' (string expected, got nil)",
      't.lua:12: lookup', 'table'].join(' | ');
    rows.push(pass('patch20.guarded-error-position', r.ok && line === want, line || firstLine(r.error),
      'an error a guarded sqlite3 method raises itself has the position of the Lua code that called it, and none when called straight from pcall. SQLite\'s own message from db:rows, an error from Lua code the method called and a table error value are passed on as they are.'));
  }

  // ---- build setting: the compound SELECT and JSON limits follow the expression depth
  for (const d of [undefined, 79]) {
    const { inst, M, L } = await fresh(d === undefined ? {} : { exprdepth: d });
    const want = M._webmush_get_sqlite_exprdepth();
    const json = Math.min(1000, 2 * want);
    const a = one(inst, L, `local db = sqlite3.open_memory()
local function u(n) local t = {} for i = 1, n do t[i] = "SELECT " .. i end return db:exec(table.concat(t, " UNION ")) end
local function j(n) return db:exec("SELECT json('" .. string.rep("[", n) .. string.rep("]", n) .. "')") end
print(u(${want}), u(${want + 1}), j(${json}), j(${json + 1}))`);
    const ok = a.r.ok && a.line === '0\t1\t0\t1' && alive(inst, L);
    rows.push(pass(`build.sqlite-compound-and-json-${d === undefined ? 'default-249' : d}`, ok,
      `limit ${want}: ${a.line.replace(/\t/g, ' | ') || firstLine(a.r.error)}`,
      `a compound of ${want} SELECTs and JSON ${json} deep run; one more of either is an error`));
  }

  {
    // the limits are set before any state exists, never after
    const { inst, M } = await fresh({ maxccalls: 30 });
    const rc = M._vm_set_depth_limits(200, 200, 249, 2);
    const ok = rc === -1 && M._webmush_get_maxccalls() === 30;
    inst.close(inst.newState());
    rows.push(pass('patch09.limits-locked', ok, `vm_set_depth_limits after the first state: ${rc}; run-time limit still ${M._webmush_get_maxccalls()}`,
      'once a state exists in an instance, vm_set_depth_limits refuses and changes nothing, so that no limit changes under a running state'));
  }

  // ---- build setting: data stack, visible from inside (test build: same link settings)
  {
    const inst = await Instance.create(PROBE_JS);
    const M = inst.M;
    const base = M._vm_stack_base() >>> 0, end = M._vm_stack_end() >>> 0;
    const ok = base - end === 4 * 1024 * 1024 && end < 65536;
    rows.push(pass('build.data-stack', ok, `data stack [${end}, ${base}): ${(base - end) / 1048576} MB, starting at address ${end}`,
      'test build (same link settings as the module): -sSTACK_SIZE=4MB -Wl,--stack-first puts a 4 MB stack at the bottom of memory, so an overflow traps'));
  }

  // ---- patches 11 to 13 (lpeg): tested in lpeg.mjs
  rows.push(row('patch11-13.lpeg', 'INFO', 'patches 11, 12, 13 applied; tested by the lpeg group',
    'vm/test/lpeg.mjs: the nested-capture regression, dyncap, the nesting boundary, ordinary grammars'));
  // ---- patches 17 and 18 (bc's library, the ordinary module only): tested in bc.mjs
  rows.push(row('patch17-18.bcl', 'INFO', 'patches 17, 18 applied; tested by the bc group',
    'vm/test/bc.mjs: bc.no-memory (three failures inside bcl in a row, each unwinding to its call: patch 17), bc.math-random (patch 18)'));
  return rows;
}
