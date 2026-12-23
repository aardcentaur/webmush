// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Attempts to kill the production module from Lua, in each column of the
// limits table. Nothing a script does may kill the module: a death loses
// every plugin's state. Each attempt nests as deep as the limits allow and
// then nests again by another route (re-entry through world functions,
// coroutines, SQLite callbacks, load() readers, lpeg, PCRE, Lua patterns,
// error handlers, finalizers, sort comparators, metamethods, the parser,
// SQLite's C interface for the host), and passes if the module survives and
// the state still runs.
//
// The attempts run with a browser worker's stack, not Node's
// (browser-stack.test.ts): each column in a child process started with
// `--liftoff-only`, so that WebAssembly runs only in V8's baseline code, the
// code a path runs in the first time it is taken after a load, and each
// attempt at the bottom of a tower of nested calls that leaves it the stack
// that column's browser has. The child first checks the calibration against
// the browser's measured figures. The test here starts the children and
// reports their results, one test per attempt.
//
// The world functions are stand-ins with the re-entry the real ones make:
// `CallPlugin` calls a function in another (or the same) state; `Execute`
// and `Simulate` match their text with the host's regular-expression
// service and call the alias's or trigger's script; the `Db*` functions are
// the Database* family's calls on `VmHost.sqlite`. Node is not a browser:
// these results hold for V8 in Node with each column's limits and stack,
// and say nothing certain about the stacks of Firefox or Safari.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { LuaValue, VmEngineColumn, VmState } from "../api/vm.ts";
import type { WorldArg } from "../api/world.ts";
import {
  BROWSER_STACKS,
  calibratedEater,
  type Eater,
  kills,
  loadEater,
} from "./browser-stack.test.ts";
import { loadVmHost } from "./host.ts";
import { b, bindStandIns, t, UA } from "./testing.test.ts";

const P1 = "aaaaaaaaaaaaaaaaaaaaaaa1";
const P2 = "aaaaaaaaaaaaaaaaaaaaaaa2";

const COMMON = `
function on_x() end function on_t() end
function deep_then(n, f, ...)
  if n <= 0 then return f(...) end
  local r = {pcall(deep_then, n - 1, f, ...)}
  if not r[1] then error(r[2], 0) end
  return unpack(r, 2)
end
-- as deep as the limit allows, then f at the deepest level that can still call
DEEPEST = 0
function deepest_then(f, ...)
  local args = {...}
  local done = false
  local level = 0
  local function go()
    level = level + 1
    if level > DEEPEST then DEEPEST = level end
    local ok, e = pcall(go)
    level = level - 1
    if not done and not ok then done = true; return f(unpack(args)) end
    if not ok then error(e, 0) end
  end
  return pcall(go)
end
-- the deepest SQLite expression this column allows, and one level more
function nest(n) return "SELECT " .. string.rep("abs(", n) .. "1" .. string.rep(")", n) end
`;

/** Attempts to kill the module from Lua. */
const ATTACKS: Record<string, string> = {
  // a coroutine near the limit calling its own plugin, round after round
  coroutine_callplugin: `
function chain(r)
  local co = coroutine.create(function()
    deepest_then(function() pcall(CallPlugin, "${P1}", "chain", r + 1) end)
  end)
  coroutine.resume(co)
  return 0
end
function attack() chain(1) end`,
  // two plugins taking turns, each in a fresh coroutine
  alternate_plugins: `
function chain(r)
  local co = coroutine.create(function()
    deepest_then(function() pcall(CallPlugin, (r % 2 == 0) and "${P1}" or "${P2}", "chain", r + 1) end)
  end)
  coroutine.resume(co)
  return 0
end
function attack() chain(1) end`,
  // Execute reaching an alias whose script nests again
  execute_alias: `
function on_x() local co = coroutine.create(function() deepest_then(function() Execute("xx") end) end) coroutine.resume(co) end
function attack() on_x() end`,
  // Simulate firing a trigger whose script nests again
  simulate_trigger: `
function on_t() local co = coroutine.create(function() deepest_then(function() Simulate("boom\\n") end) end) coroutine.resume(co) end
function attack() on_t() end`,
  // SQLite callbacks on databases opened by coroutines (low counts)
  sqlite_low_threads: `
function attack()
  local dbs = {}
  for i = 1, 60 do
    local co = coroutine.create(function()
      local db = sqlite3.open_memory()
      dbs[i] = db
      coroutine.yield()
    end)
    coroutine.resume(co)
    keep = keep or {}; keep[i] = co
  end
  local function level(i)
    if i > #dbs then return end
    local db = dbs[i]
    db:create_function("f", 0, function(ctx)
      deepest_then(level, i + 1)
      ctx:result_int(1)
    end)
    deepest_then(function() for _ in db:nrows("select f()") do end end)
  end
  level(1)
end`,
  sqlite_exec_callback: `
function attack()
  local dbs = {}
  for i = 1, 60 do
    local co = coroutine.create(function() dbs[i] = sqlite3.open_memory() coroutine.yield() end)
    coroutine.resume(co); keep = keep or {}; keep[i] = co
  end
  local function level(i)
    if i > #dbs then return end
    deepest_then(function()
      dbs[i]:exec("select 1", function() level(i + 1) return 0 end)
    end)
  end
  level(1)
end`,
  sqlite_progress: `
function attack()
  local dbs = {}
  for i = 1, 60 do
    local co = coroutine.create(function() dbs[i] = sqlite3.open_memory() coroutine.yield() end)
    coroutine.resume(co); keep = keep or {}; keep[i] = co
  end
  local function level(i)
    if i > #dbs then return end
    local fired = false
    dbs[i]:progress_handler(1, function() if not fired then fired = true level(i + 1) end return false end)
    deepest_then(function() dbs[i]:exec("select 1 union select 2 union select 3") end)
  end
  level(1)
end`,
  // a load() reader that loads again from inside a deep parse
  load_reader: `
function attack()
  local function make(k)
    local src = "return " .. string.rep("(", PNEST) .. "1" .. string.rep(")", PNEST)
    local i = 0
    return function()
      i = i + 1
      if i == PNEST and k < 200 then
        deepest_then(function() load(make(k + 1)) end)
      end
      return src:sub(i, i)
    end
  end
  load(make(1))
end`,
  load_reader_shallow: `
function attack()
  local function make(k)
    local src = "return " .. string.rep("(", PNEST) .. "1" .. string.rep(")", PNEST)
    local i = 0
    return function()
      i = i + 1
      if i == PNEST and k < 2000 then load(make(k + 1)) end
      return src:sub(i, i)
    end
  end
  load(make(1))
end`,
  load_reader_binary: `
function attack()
  local body = string.dump(loadstring(string.rep("local function f() ", 150) .. string.rep(" end", 150)) or function() end)
  local function make(k)
    local i = 0
    return function()
      i = i + 1
      if i == 2000 and k < 2000 then load(make(k + 1)) end
      return body:sub(i, i)
    end
  end
  load(make(1))
end`,
  load_reader_coroutine: `
function attack()
  local function make(k)
    local src = "return " .. string.rep("(", PNEST) .. "1" .. string.rep(")", PNEST)
    local i = 0
    return function()
      i = i + 1
      if i == PNEST and k < 2000 then
        local co = coroutine.create(function() load(make(k + 1)) end)
        coroutine.resume(co)
      end
      return src:sub(i, i)
    end
  end
  load(make(1))
end`,
  load_reader_callplugin: `
function nested_load(k)
  local src = "return " .. string.rep("(", PNEST) .. "1" .. string.rep(")", PNEST)
  local i = 0
  load(function()
    i = i + 1
    if i == PNEST and k < 2000 then CallPlugin("${P1}", "nested_load", k + 1) end
    return src:sub(i, i)
  end)
  return 0
end
function attack() nested_load(1) end`,
  // callbacks kept by lsqlite3 after the coroutine that opened the database
  // has ended and been collected
  sqlite_dangling_thread: `
function attack()
  local dbs = {}
  for i = 1, 20 do
    coroutine.wrap(function() dbs[i] = sqlite3.open_memory() end)()
  end
  collectgarbage() collectgarbage()
  for i = 1, 20 do
    for j = 1, 200 do local t = coroutine.create(function() end) end
    dbs[i]:progress_handler(1, function() local x = {} for k = 1, 100 do x[k] = tostring(k) end return false end)
    dbs[i]:create_function("f", 0, function(ctx) ctx:result_int(7) end)
    for r in dbs[i]:nrows("select f() as v") do assert(r.v == 7) end
    dbs[i]:exec("create table t(a); insert into t values(1);")
  end
  collectgarbage()
end`,
  sqlite_collation_low_thread: `
function attack()
  local dbs = {}
  for i = 1, 60 do
    local co = coroutine.create(function() local db = sqlite3.open_memory() dbs[i] = db coroutine.yield() end)
    coroutine.resume(co); keep = keep or {}; keep[i] = co
  end
  local function level(i)
    if i > #dbs then return end
    local fired = false
    coroutine.wrap(function()
      dbs[i]:create_collation("c", function(a, b) if not fired then fired = true deepest_then(level, i + 1) end return 0 end)
      coroutine.yield()
    end)()
    deepest_then(function() dbs[i]:exec("create table t(a); insert into t values('a'),('b'); select * from t order by a collate c") end)
  end
  level(1)
end`,
  everything_mixed: `
function mix(k)
  if k > 400 then return 0 end
  local kind = k % 5
  local co = coroutine.create(function()
    deepest_then(function()
      if kind == 0 then pcall(CallPlugin, (k % 2 == 0) and "${P1}" or "${P2}", "mix", k + 1)
      elseif kind == 1 then local db = sqlite3.open_memory() db:create_function("g", 0, function(ctx) mix(k + 1) ctx:result_int(1) end) for _ in db:nrows("select g()") do end
      elseif kind == 2 then local i = 0 local src = "return " .. string.rep("(", PNEST) .. "1" .. string.rep(")", PNEST) load(function() i = i + 1 if i == PNEST then mix(k + 1) end return src:sub(i, i) end)
      elseif kind == 3 then lpeg.match(lpeg.Cmt(lpeg.P(1), function() mix(k + 1) return true end), "x")
      else string.gsub("x", "x", function() rex.gsub("y", "y", function() mix(k + 1) end) end) end
    end)
  end)
  coroutine.resume(co)
  return 0
end
function attack() mix(0) mix(1) mix(2) mix(3) mix(4) end`,
  // lpeg match-time captures calling lpeg.match again, deep each time
  lpeg_cmt: `
function attack()
  local p
  p = lpeg.Cmt(lpeg.P(1), function(s, i)
    deepest_then(function() lpeg.match(p, "xx") end)
    return i
  end)
  lpeg.match(p, "xx")
end`,
  lpeg_captures_deep: `
function attack()
  local p = lpeg.P "x"
  for _ = 1, 200 do p = lpeg.C(p) end
  local q = lpeg.P "x"
  for _ = 1, 200 do q = lpeg.Ct(q) end
  local r = lpeg.Cmt(lpeg.P(1), function() deepest_then(function() lpeg.match(p, "x") lpeg.match(q, "x") end) return true end)
  deepest_then(function() lpeg.match(r, "x") end)
end`,
  // PCRE: deep groups and long subjects at the Lua limit, with callbacks
  pcre_deep: `
function attack()
  local pat = string.rep("(", 49) .. "a" .. string.rep(")", 49) .. "+"
  local re = rex.new(pat)
  local subj = string.rep("a", 200000)
  deepest_then(function() re:match(subj) end)
  deepest_then(function() rex.gsub(string.rep("ab", 1000), "(a)(b)", function() deepest_then(function() rex.match(subj, "(a|b)*c") end) end) end)
end`,
  // Lua patterns at their depth limit, at the Lua limit, and gsub callbacks
  lua_patterns: `
function attack()
  local subj = string.rep("a", 300)
  deepest_then(function() string.find(subj, string.rep("%f[a]a-", 190)) end)
  deepest_then(function() string.gsub(subj, ".", function() deepest_then(function() string.match(subj, string.rep("a-", 199) .. "b") end) end) end)
end`,
  // xpcall error handlers that nest
  xpcall_handlers: `
function attack()
  local function h(e) deepest_then(function() xpcall(error, h) end) return e end
  deepest_then(function() xpcall(error, h) end)
end`,
  // LuaSocket's newtry finalizers and protected functions that nest
  luasocket_exceptions: `
function attack()
  local try
  try = socket.newtry(function() try(nil, "again") end)
  local function protected() return socket.protect(protected)() end
  local function round(n)
    local deep = socket.newtry(function() deepest_then(function() if n < 100 then round(n + 1) end end) end)
    pcall(coroutine.wrap(function() socket.protect(function() deep(nil, "x") end)() end))
  end
  pcall(try, nil, "x")
  pcall(protected)
  round(1)
  deepest_then(function() pcall(try, nil, "x") end)
  deepest_then(function() pcall(protected) end)
end`,
  // coroutines inside coroutines at the limit
  coroutine_tower: `
function attack()
  local function tower(n)
    local co = coroutine.wrap(function() deepest_then(function() if n < 500 then pcall(tower, n + 1) end end) end)
    pcall(co)
  end
  tower(1)
end`,
  // __gc finalizers run during a deep call, which nest again
  gc_finalizers: `
function attack()
  local function bomb(n)
    local u = newproxy(true)
    getmetatable(u).__gc = function() if n < 100 then deepest_then(function() bomb(n + 1) collectgarbage() end) end end
  end
  bomb(1)
  deepest_then(function() collectgarbage() end)
end`,
  // a table.sort comparator that nests, metamethod chains
  sort_and_meta: `
function attack()
  local t = {} for i = 1, 200 do t[i] = 201 - i end
  pcall(table.sort, t, function(a, b) deepest_then(function() end) return a < b end)
  local mt = {}
  mt.__index = function(t, k) return deepest_then(function() return setmetatable({}, mt)[k] end) end
  pcall(function() return setmetatable({}, mt).x end)
  local c = setmetatable({}, {__concat = function(a, b) return deepest_then(function() return "x" .. setmetatable({}, getmetatable(b)) end) end})
  pcall(function() return "a" .. c end)
end`,
  // the parser at depth: deep functions, tables, unary operators, concatenations
  parser_at_depth: `
function attack()
  local s = string.rep("function f() ", 190) .. string.rep(" end", 190)
  deepest_then(function() loadstring(s) end)
  deepest_then(function() loadstring("return " .. string.rep("{", 190) .. string.rep("}", 190)) end)
  deepest_then(function() loadstring("x = " .. string.rep("-", 5000) .. "1") end)
  deepest_then(function() loadstring("x = 1" .. string.rep(" .. 1", 5000)) end)
end`,
  sqlite_deep_expr_callbacks: `
function attack()
  local db = sqlite3.open_memory()
  local depth = 0
  db:create_function("f", 1, function(ctx, v)
    depth = depth + 1
    if depth < 400 then
      for _ in db:nrows("select f(" .. string.rep("abs(", 60) .. "1" .. string.rep(")", 60) .. ")") do end
    end
    ctx:result_int(1)
  end)
  deepest_then(function() for _ in db:nrows("select f(1)") do end end)
end`,
};

/** Attempts through SQLite's C interface for the host, and SQLite paths
 * that nest natively whichever library compiles the SQL. */
const SQLITE_ATTACKS: Record<string, string> = {
  // the deepest expression allowed, and one more, at the deepest Lua level
  host_sqlite_deep_expr: `
function attack()
  local db = DbOpen()
  deepest_then(function() assert(DbExec(db, nest(DEPTH - 1)) == 0) assert(DbExec(db, nest(DEPTH)) == 1) end)
  local co = coroutine.wrap(function() deepest_then(function() DbExec(db, nest(DEPTH - 1)) end) end)
  co()
  deepest_then(function() DbExec(db, "SELECT " .. string.rep("(SELECT ", DEPTH) .. "1" .. string.rep(")", DEPTH)) end)
  deepest_then(function() DbExec(db, "SELECT 1 WHERE " .. string.rep("1 AND ", 5000) .. "1") end)
end`,
  // the host's SQLite called from inside an lsqlite3 callback, at depth,
  // with re-entry into another plugin in between
  host_sqlite_in_lsqlite_callback: `
function inner(r)
  local db = DbOpen()
  deepest_then(function() DbExec(db, nest(DEPTH - 1)) end)
  if r < 40 then
    local l = sqlite3.open_memory()
    l:create_function("f", 0, function(ctx)
      deepest_then(function() pcall(CallPlugin, (r % 2 == 0) and "${P1}" or "${P2}", "inner", r + 1) end)
      ctx:result_int(1)
    end)
    deepest_then(function() for _ in l:nrows("select f()") do end end)
  end
  return 0
end
function attack() inner(1) end`,
  // from finalizers, gsub, lpeg and PCRE callbacks at depth
  host_sqlite_in_callbacks: `
function attack()
  local db = DbOpen()
  local q = nest(DEPTH - 1)
  local u = newproxy(true)
  getmetatable(u).__gc = function() deepest_then(function() DbExec(db, q) end) end
  u = nil
  deepest_then(function() collectgarbage() end)
  deepest_then(function() string.gsub("xyz", ".", function() deepest_then(function() DbExec(db, q) end) end) end)
  deepest_then(function() lpeg.match(lpeg.Cmt(lpeg.P(1), function() deepest_then(function() DbExec(db, q) end) return true end), "x") end)
  deepest_then(function() rex.gsub("ab", "a", function() deepest_then(function() DbExec(db, q) end) end) end)
  deepest_then(function() xpcall(error, function() DbExec(db, q) end) end)
end`,
  // many statements open on many connections, stepped from deep levels
  host_sqlite_many_handles: `
function attack()
  local s = {}
  for i = 1, 200 do
    local db = DbOpen()
    s[i] = DbPrepare(db, nest(DEPTH - 1))
  end
  for i = 1, 200 do deepest_then(function() DbStep(s[i]) end) end
end`,
  // recursive triggers to SQLite's own trigger depth
  sqlite_recursive_triggers: `
function attack()
  local db = DbOpen()
  DbExec(db, "PRAGMA recursive_triggers = 1; CREATE TABLE t (n); CREATE TRIGGER g AFTER INSERT ON t WHEN new.n < 2000 BEGIN INSERT INTO t VALUES (new.n + 1); END;")
  deepest_then(function() DbExec(db, "INSERT INTO t VALUES (1)") end)
  local l = sqlite3.open_memory()
  l:exec("PRAGMA recursive_triggers = 1; CREATE TABLE t (n); CREATE TRIGGER g AFTER INSERT ON t WHEN new.n < 2000 BEGIN INSERT INTO t VALUES (new.n + 1); END;")
  deepest_then(function() l:exec("INSERT INTO t VALUES (1)") end)
end`,
  // views built on views, compound selects at SQLite's limit, subqueries in FROM
  sqlite_views_and_compounds: `
function attack()
  local db = DbOpen()
  DbExec(db, "CREATE VIEW v0 AS SELECT 1 AS x")
  for i = 1, 500 do DbExec(db, "CREATE VIEW v" .. i .. " AS SELECT x FROM v" .. (i - 1) .. " WHERE x > 0") end
  deepest_then(function() DbExec(db, "SELECT * FROM v500") end)
  local terms = {} for i = 1, 499 do terms[i] = "SELECT " .. i end
  local compound = table.concat(terms, " UNION ")
  deepest_then(function() DbExec(db, compound) end)
  DbExec(db, "CREATE VIEW c AS " .. compound)
  deepest_then(function() DbExec(db, "SELECT * FROM c UNION SELECT * FROM c") end)
  deepest_then(function() DbExec(db, "SELECT * FROM " .. string.rep("(SELECT * FROM ", 300) .. "v0" .. string.rep(")", 300)) end)
  local l = sqlite3.open_memory()
  for i = 0, 500 do l:exec(i == 0 and "CREATE VIEW v0 AS SELECT 1 AS x" or ("CREATE VIEW v" .. i .. " AS SELECT x FROM v" .. (i - 1))) end
  deepest_then(function() l:exec("SELECT * FROM v500") end)
end`,
  // SQLite's JSON parser (up to 1,000 levels) and LIKE / GLOB patterns
  sqlite_json_and_patterns: `
function attack()
  local db = DbOpen()
  local deep = string.rep("[", 1500) .. string.rep("]", 1500)
  deepest_then(function() DbExec(db, "SELECT json('" .. deep .. "')") end)
  deepest_then(function() DbExec(db, "SELECT json_valid('" .. string.rep('{"a":', 999) .. "1" .. string.rep("}", 999) .. "')") end)
  local subject = string.rep("a", 20000)
  deepest_then(function() DbExec(db, "SELECT '" .. subject .. "' LIKE '" .. string.rep("%a", 20000) .. "b'") end)
  deepest_then(function() DbExec(db, "SELECT '" .. subject .. "' GLOB '" .. string.rep("*a", 20000) .. "b'") end)
  local l = sqlite3.open_memory()
  deepest_then(function() l:exec("SELECT json('" .. deep .. "')") end)
end`,
  // views stacked on views, in six shapes, through Database* and Lua's
  // sqlite3: each queried first from the top of a chain far past the limit
  // (compiled for the first time at the deepest Lua level), then one view
  // lower at a time down to the deepest that compiles
  sqlite_view_chains: `
function attack()
  local shapes = {
    "SELECT x FROM v%d",
    "SELECT * FROM v%d WHERE x > 0",
    "SELECT a.x FROM v%d a JOIN t ON 1",
    "SELECT x FROM v%d UNION ALL SELECT 2",
    "SELECT (SELECT x FROM v%d) AS x",
    "SELECT 1 AS x WHERE 1 IN (SELECT x FROM v%d)",
  }
  for _, body in ipairs(shapes) do
    local db = DbOpen()
    local l = sqlite3.open_memory()
    for _, run in ipairs({function(q) return DbExec(db, q) end, function(q) return l:exec(q) end}) do
      run("CREATE TABLE t (y); CREATE VIEW v0 AS SELECT 1 AS x")
      for i = 1, 600 do run("CREATE VIEW v" .. i .. " AS " .. string.format(body, i - 1)) end
      for k = 600, 1, -1 do
        local rc
        deepest_then(function() rc = run("SELECT * FROM v" .. k) end)
        if rc == 0 then break end
      end
    end
  end
end`,
  // common table expressions naming one another, subqueries nested in the
  // FROM clause (and the same text cut short, so that only the parse tree is
  // built and freed), parenthesised joins
  sqlite_named_and_written_nesting: `
function attack()
  local db = DbOpen()
  DbExec(db, "CREATE TABLE t (a)")
  local function cte(n)
    local t = {"c0 AS (SELECT 1 AS x)"}
    for i = 1, n do t[#t + 1] = "c" .. i .. " AS (SELECT x FROM c" .. (i - 1) .. ")" end
    return "WITH " .. table.concat(t, ", ") .. " SELECT * FROM c" .. n
  end
  local function from(n) return "SELECT * FROM " .. string.rep("(SELECT * FROM ", n) .. "(SELECT 1 AS x)" .. string.rep(")", n) end
  for _, n in ipairs({5000, 1200, 600}) do
    deepest_then(function() DbExec(db, cte(n)) end)
    deepest_then(function() DbExec(db, from(n)) end)
    deepest_then(function() DbExec(db, from(n) .. " WHERE") end)
    deepest_then(function() DbExec(db, "SELECT * FROM " .. string.rep("(t, ", n) .. "t" .. string.rep(")", n)) end)
    deepest_then(function() DbExec(db, "SELECT " .. string.rep("(", n * 10) .. "1" .. string.rep(")", n * 10)) end)
  end
  for k = 400, 1, -1 do
    local rc
    deepest_then(function() rc = DbExec(db, from(k)) end)
    if rc == 0 then break end
  end
  for k = 400, 1, -1 do
    local rc
    deepest_then(function() rc = DbExec(db, cte(k)) end)
    if rc == 0 then break end
  end
end`,
  // triggers that fire triggers on other tables, and foreign keys that
  // cascade from table to table: each statement's program is generated with
  // the program of every trigger it fires inside it
  sqlite_trigger_and_key_chains: `
function attack()
  local db = DbOpen()
  for i = 0, 600 do DbExec(db, "CREATE TABLE t" .. i .. " (n)") end
  for i = 0, 599 do DbExec(db, "CREATE TRIGGER g" .. i .. " AFTER INSERT ON t" .. i .. " BEGIN INSERT INTO t" .. (i + 1) .. " VALUES (new.n + 1); END;") end
  for k = 0, 600 do
    local rc
    deepest_then(function() rc = DbExec(db, "INSERT INTO t" .. k .. " VALUES (1)") end)
    if rc == 0 then break end
  end
  local f = DbOpen()
  DbExec(f, "PRAGMA foreign_keys = ON; CREATE TABLE k0 (id INTEGER PRIMARY KEY)")
  for i = 1, 600 do DbExec(f, "CREATE TABLE k" .. i .. " (id INTEGER PRIMARY KEY, p REFERENCES k" .. (i - 1) .. "(id) ON DELETE CASCADE)") end
  for k = 0, 600 do
    local rc
    deepest_then(function() rc = DbExec(f, "DELETE FROM k" .. k) end)
    if rc == 0 then break end
  end
end`,
  // generated columns computed from one another
  sqlite_generated_columns: `
function attack()
  local function table_of(n)
    local c = {"g0"}
    for i = 1, n do c[#c + 1] = "g" .. i .. " AS (g" .. (i - 1) .. " + 1)" end
    return "CREATE TABLE t (" .. table.concat(c, ", ") .. ")"
  end
  local db = DbOpen()
  for _, n in ipairs({1990, 600}) do
    deepest_then(function() DbExec(db, table_of(n)) end)
    DbExec(db, "DROP TABLE IF EXISTS t")
  end
  for n = 400, 1, -1 do
    local rc
    DbExec(db, "DROP TABLE IF EXISTS t")
    deepest_then(function() rc = DbExec(db, table_of(n)) end)
    if rc == 0 then
      deepest_then(function() DbExec(db, "INSERT INTO t (g0) VALUES (1)") end)
      deepest_then(function() DbExec(db, "SELECT g" .. n .. " FROM t") end)
      deepest_then(function() DbExec(db, "UPDATE t SET g0 = 2") end)
      break
    end
  end
end`,
  // the deepest view chain that compiles, inside an expression as deep as
  // still compiles, and inside a trigger chain
  sqlite_nesting_combined: `
function attack()
  local db = DbOpen()
  DbExec(db, "CREATE VIEW v0 AS SELECT 1 AS x")
  for i = 1, 600 do DbExec(db, "CREATE VIEW v" .. i .. " AS SELECT x FROM v" .. (i - 1)) end
  local top = 0
  for k = 600, 1, -1 do
    if DbExec(db, "SELECT * FROM v" .. k) == 0 then top = k break end
  end
  for j = DEPTH, 1, -1 do
    local rc
    local q = "SELECT " .. string.rep("abs(", j) .. "(SELECT x FROM v" .. top .. ")" .. string.rep(")", j)
    deepest_then(function() rc = DbExec(db, q) end)
    if rc == 0 then break end
  end
  for i = 0, 300 do DbExec(db, "CREATE TABLE t" .. i .. " (n)") end
  for i = 0, 299 do DbExec(db, "CREATE TRIGGER g" .. i .. " AFTER INSERT ON t" .. i .. " BEGIN INSERT INTO t" .. (i + 1) .. " SELECT x FROM v" .. top .. "; END;") end
  for k = 0, 300 do
    local rc
    deepest_then(function() rc = DbExec(db, "INSERT INTO t" .. k .. " VALUES (1)") end)
    if rc == 0 then break end
  end
end`,
};

function bytesToNumber(v: WorldArg): number {
  return typeof v === "number" ? v : 0;
}

async function attempt(column: VmEngineColumn, source: string, eater: Eater): Promise<string> {
  const host = await loadVmHost({ userAgent: UA[column], onOutput: () => {} });
  const states = new Map<string, VmState>();
  const sql = host.sqlite;
  const alias = host.regex.compile(b("^xx$"), 0);
  const trigger = host.regex.compile(b("^boom"), 0);
  if (alias.kind !== "ok" || trigger.kind !== "ok") throw new Error("patterns");
  const callIn = (id: string, fn: string, args: readonly LuaValue[]): LuaValue[] | number => {
    const state = states.get(id);
    if (state === undefined) return 30_002;
    const r = host.call(state, b(fn), args);
    return r.kind === "ok" ? [0, ...r.values] : 30_027;
  };
  const text = (v: WorldArg): Uint8Array => (v instanceof Uint8Array ? v : b(String(v ?? "")));
  bindStandIns(host, {
    CallPlugin: (_s, args) => {
      const rest = args.slice(2).map((a) => (a === undefined || typeof a === "string" ? null : a));
      return callIn(t(text(args[0])), t(text(args[1])), rest);
    },
    Execute: (_s, args) => {
      const m = host.regex.exec(alias.regex, text(args[0]), 0, 0);
      return m.kind === "match" ? callIn(P1, "on_x", []) : 0;
    },
    Simulate: (_s, args) => {
      const m = host.regex.exec(trigger.regex, text(args[0]), 0, 0);
      return m.kind === "match" ? callIn(P1, "on_t", []) : 0;
    },
    DbOpen: () => sql.open(b(":memory:"), 6).db,
    DbExec: (_s, args) => sql.exec(bytesToNumber(args[0]), text(args[1])),
    DbPrepare: (_s, args) => sql.prepare(bytesToNumber(args[0]), text(args[1])).stmt,
    DbStep: (_s, args) => sql.step(bytesToNumber(args[0])),
  });
  // PNEST: parentheses a load() reader's chunk nests, deep but within the
  // parser's limit, so the reader is still called at that depth
  const prelude = `${COMMON}\nDEPTH = ${host.limits.sqliteExpressionDepth}\nPNEST = ${Math.max(
    1,
    host.limits.parserNesting - 10,
  )}\n${source}`;
  for (const id of [P1, P2]) {
    const s = host.createState(id);
    states.set(id, s);
    // the global `socket`, LuaSocket's compiled part
    host.runSetup(s, b(`(...).native["socket.core"]("socket.core")`), b("=socket"));
    const r = host.run(s, b(prelude), b(`=${id}`));
    if (r.kind !== "ok") return `FAILED: the attempt's script does not load (${r.kind})`;
  }
  const p1 = states.get(P1) as VmState;
  let outcome: string;
  try {
    const r = eater.run(() => host.call(p1, b("attack")));
    outcome = r.kind === "error" ? `error ${t(r.message).slice(0, 60)}` : r.kind;
  } catch (e) {
    outcome = `threw ${String(e)}`;
  }
  if (host.death !== null) return `DIED: ${host.death.description}`;
  const after = host.run(p1, b("return 1 + 1, DEEPEST"), b("=after"));
  if (after.kind !== "ok" || after.values[0] !== 2) return "FAILED: the state no longer runs";
  // pcall and go take one level each: the deepest call is at the limit
  if (source.includes("deepest_then") && !source.includes("CallPlugin")) {
    const deepest = after.values[1] as number;
    const limit = host.limits.luaNesting;
    if (deepest < limit / 2 - 2) return `FAILED: deepest_then reached ${deepest} of ${limit}`;
  }
  return outcome;
}

const COLUMNS: VmEngineColumn[] = ["chromium", "firefox", "other"];
const ALL: Record<string, string> = {
  ...ATTACKS,
  ...SQLITE_ATTACKS,
  deepest_then_reaches_the_limit: `function attack() deepest_then(function() end) end`,
};

/**
 * Tower levels added to each gating run beyond the calibration: every
 * attempt must survive with 20 levels of nested pcall less stack than its
 * column's target, so that a pass is a claim with room to spare. With the
 * flags above the stack an attempt gets is the same in every run: the
 * calibration, measured 50 times in fresh processes per column, found the
 * same tower every time, and ten runs each side of an attempt's edge all
 * agreed. In the Chromium column the smallest margin (the tower levels an
 * attempt survives beyond the calibration) is 56 levels
 * (`sqlite_view_chains`), the next 65; in the Firefox column and on Node's
 * own stack for `other` it is 459 or more.
 */
const SAFETY_LEVELS = 20;

/**
 * The `other` column with Safari's stack is information, not a gate: the
 * stack model for that column has not been checked against Safari. In the
 * one Safari run in the running engine nested pcall died at 55; with that
 * stack in Node, Lua nested to the column's limit of 30 dies when it raises
 * its "C stack overflow" error, which Safari survived, and a single SQLite
 * statement (about 33 levels of nested pcall in Node) dies from Lua nested
 * about 17 deep. So Node's frames are not Safari's: relative to a nested
 * pcall, raising an error and running SQLite take more stack in V8 than in
 * Safari's engine. Until Safari's measurement run gives figures for each
 * path, the column gates on Node's own stack (less the safety levels) and
 * prints what dies with Safari's.
 */

/**
 * V8's flags for each column's child processes. Every column runs on V8's
 * baseline compiler only (`--liftoff-only`), whose frames are the largest.
 * The stack an attempt has left must not depend on timing: V8 otherwise
 * optimises JavaScript (the host's binding among it) and runs parts of its
 * garbage collector on other threads, and whether that work has finished
 * when an attempt is deep changes the frames on the stack, so an attempt at
 * the edge passed in one run and died in another. `--single-threaded` does
 * all of it on the main thread, in the same order every run, and
 * `--max-opt=1` keeps JavaScript in V8's interpreter and baseline code,
 * whose frames are the larger. V8, as in Chromium, also compiles each
 * WebAssembly function the first time it is called, on the stack of that
 * call, so a path first taken deep in Lua's nesting pays for its
 * compilation there; the Chromium and Firefox columns keep that. Safari's
 * engine does not compile on the caller's stack (it starts in an
 * interpreter and compiles in the background), so the `other` column
 * compiles the whole module before it runs.
 */
const COMMON_FLAGS = ["--single-threaded", "--max-opt=1", "--liftoff-only"];
const ENGINE_FLAGS: Readonly<Record<VmEngineColumn, readonly string[]>> = {
  chromium: COMMON_FLAGS,
  firefox: COMMON_FLAGS,
  other: [...COMMON_FLAGS, "--no-wasm-lazy-compilation", "--no-wasm-async-compilation"],
};

/** What a calibration child reports. */
interface Calibration {
  readonly levels: number;
  readonly figures: { readonly name: string; readonly death: number; readonly dies: boolean }[];
}

/** One child process's work. */
type Job =
  | { readonly kind: "calibrate"; readonly column: VmEngineColumn }
  | {
      readonly kind: "attempt";
      readonly column: VmEngineColumn;
      readonly name: string;
      readonly levels: number;
    };

async function runJob(job: Job): Promise<unknown> {
  if (job.kind === "calibrate") {
    const eater = await calibratedEater(job.column);
    const figures = [];
    for (const f of BROWSER_STACKS[job.column].figures) {
      figures.push({
        name: f.name,
        death: f.death,
        dies: await kills(eater, job.column, f.build, f.lua, f.death),
      });
    }
    return { levels: eater.levels, figures } satisfies Calibration;
  }
  const source = ALL[job.name];
  if (source === undefined) return `FAILED: no attempt ${job.name}`;
  return await attempt(job.column, source, await loadEater(job.levels));
}

/** Runs jobs a few at a time; results in order. */
async function pool<T>(jobs: (() => Promise<T>)[], width = 4): Promise<T[]> {
  const out: T[] = new Array<T>(jobs.length);
  let next = 0;
  const lane = async () => {
    while (next < jobs.length) {
      const i = next++;
      out[i] = await (jobs[i] as () => Promise<T>)();
    }
  };
  await Promise.all(Array.from({ length: width }, lane));
  return out;
}

const JOB = process.env["WEBMUSH_KILL_ATTEMPT_JOB"];
const REPORT = "kill-attempt-result ";

if (JOB !== undefined) {
  // A child process: one job, its result on one line.
  let result: unknown;
  try {
    result = await runJob(JSON.parse(JOB) as Job);
  } catch (e) {
    result = `FAILED: ${String(e)}`;
  }
  console.log(REPORT + JSON.stringify(result));
} else {
  /** Runs one job in a fresh process with V8's baseline code only, so that
   * every path the job takes past its set-up runs for the first time. */
  const child = (job: Job): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const p = spawn(
        process.execPath,
        [
          ...ENGINE_FLAGS[job.column],
          "--disable-warning=ExperimentalWarning",
          fileURLToPath(import.meta.url),
        ],
        { env: { ...process.env, WEBMUSH_KILL_ATTEMPT_JOB: JSON.stringify(job) } },
      );
      let out = "",
        err = "";
      p.stdout.on("data", (c) => (out += c.toString()));
      p.stderr.on("data", (c) => (err += c.toString()));
      p.on("close", (code) => {
        const line = out.split("\n").find((l) => l.startsWith(REPORT));
        if (code !== 0 || line === undefined) {
          return reject(new Error(`the child for ${JSON.stringify(job)} ended ${code}: ${err}`));
        }
        resolve(JSON.parse(line.slice(REPORT.length)));
      });
    });

  const bad = (outcome: unknown): boolean =>
    typeof outcome !== "string" || /^(DIED|threw|FAILED)/.test(outcome);

  // On GitHub Actions the browser-sized stack checks are reported, not enforced.
  const ON_GITHUB = process.env["GITHUB_ACTIONS"] === "true";
  const SUMMARY = process.env["GITHUB_STEP_SUMMARY"];
  const ENVIRONMENT =
    `Node ${process.version} (V8 ${process.versions.v8}) on ` +
    `${process.platform} ${process.arch}`;
  const note = (line: string): void => {
    console.log(line);
    if (ON_GITHUB && SUMMARY) appendFileSync(SUMMARY, `${line}\n\n`);
  };

  for (const column of COLUMNS) {
    const stack = BROWSER_STACKS[column];
    const informs = column === "other";
    const reportsOnly = ON_GITHUB && stack.pcallDeath > 0;
    const label = `kill attempts, ${column} column, ${ENVIRONMENT}, not gating`;
    test(`kill attempts, ${column} column`, async (t) => {
      const t0 = performance.now();
      const report = await child({ kind: "calibrate", column });
      const cal = typeof report === "string" ? null : (report as Calibration);
      if (cal === null) {
        assert.ok(reportsOnly, String(report));
        note(`${label}: ${String(report)}`);
        if (!informs) return;
      }
      const failed: string[] = [];
      const check = async (name: string, ok: boolean, why: string): Promise<void> => {
        if (!reportsOnly || informs) return t.test(name, () => assert.ok(ok, why));
        if (!ok) failed.push(`${name} (${why.slice(0, 120)})`);
      };
      const gating = informs || cal === null ? SAFETY_LEVELS : cal.levels + SAFETY_LEVELS;
      await t.test(
        informs
          ? `stack: Node's own, less ${SAFETY_LEVELS} levels (Safari's column gates here)`
          : stack.pcallDeath > 0
            ? `stack: ${stack.pcallDeath - SAFETY_LEVELS} levels of nested pcall, ` +
              `${SAFETY_LEVELS} fewer than the calibration`
            : `stack: Node's own, less ${SAFETY_LEVELS} levels (${stack.basis})`,
        () => {},
      );
      for (const f of informs || cal === null ? [] : cal.figures) {
        await check(
          `calibration: ${f.name} dies in Node at the browser's ${f.death}`,
          f.dies,
          `${f.name} survives ${f.death} in Node: the stack is not conservative`,
        );
      }
      const names = Object.keys(ALL);
      const outcomes = await pool(
        names.map((name) => () => child({ kind: "attempt", column, name, levels: gating })),
      );
      for (const [i, name] of names.entries()) {
        await check(name, !bad(outcomes[i]), String(outcomes[i]));
      }
      if (reportsOnly && !informs && cal !== null) {
        note(
          `${label}: calibrated with ${cal.levels} levels eaten; ${failed.length} of ` +
            `${cal.figures.length + names.length} checks fail: ${failed.join("; ") || "none"}`,
        );
      }
      if (informs && cal !== null) {
        // With a stack sized from Safari's one measurement: printed on every
        // run, never failing it (see the note after SAFETY_LEVELS).
        const info = await pool(
          names.map((name) => () => child({ kind: "attempt", column, name, levels: cal.levels })),
        );
        const died = names.filter((_, i) => bad(info[i]));
        const head =
          `INFORMATION, not gating: with Safari's stack (nested pcall dies at ` +
          `${stack.pcallDeath}), ${died.length} of ${names.length} attempts die`;
        note(`${head}: ${died.join(", ") || "none"}`);
        for (const [i, name] of names.entries()) {
          const what = `INFORMATION, not gating, Safari's stack: ${name}: ${String(info[i]).slice(
            0,
            60,
          )}`;
          await t.test(what, () => {});
        }
      }
      await t.test(`the column took ${Math.round(performance.now() - t0)} ms`, () => {});
    });
  }

  test("the attempts: 26 through Lua and its libraries, and the SQLite ones", () => {
    assert.equal(Object.keys(ATTACKS).length, 26);
    assert.equal(Object.keys(SQLITE_ATTACKS).length, 12);
  });
}
