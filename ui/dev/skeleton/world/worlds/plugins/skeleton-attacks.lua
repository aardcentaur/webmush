-- Copyright (c) 2026 aardcentaur
-- SPDX-License-Identifier: MIT

-- Attempts to kill the production module from Lua, through the real world
-- functions of a running engine. Nothing a script does may kill the module:
-- a death loses every plugin's state. Each attempt nests as deep as the
-- limits allow and then nests again by another route (re-entry through
-- CallPlugin, Execute and Simulate; coroutines; SQLite callbacks; load()
-- readers; lpeg; PCRE; Lua patterns; error handlers; finalizers; sort
-- comparators; metamethods; the parser; the Database* functions), and
-- passes if the module survives and the plugin still answers.
--
-- The same attempts run in Node against the VM host with stand-ins for the
-- world functions (engine/vm-host/kill-attempts.test.ts); here they go
-- through the real binding, so each re-entry also carries the engine's own
-- frames. Loaded with dofile by both of the test page's plugins: install()
-- defines one attempt's globals in the plugin that calls it (P1, the
-- Skeleton plugin, runs attack(); P2, the second plugin, answers the calls
-- some attempts make to it). Execute("xx") reaches the Skeleton plugin's
-- alias "xx" and Simulate("boom") its trigger "^boom", whose scripts are the
-- attempt's on_x and on_t.

local A = {}

local P1 = "5ce1e7005ce1e7005ce1e700"
local P2 = "5ce1e7005ce1e7005ce1e701"

local COMMON = [==[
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
-- the Database* functions in the shape the attempts use: a connection is
-- its name, and so is its one prepared statement
function DbOpen()
  ATTACK_DBS = ATTACK_DBS or {}
  local name = "attack" .. string.sub(GetPluginID(), -1) .. "_" .. (#ATTACK_DBS + 1)
  ATTACK_DBS[#ATTACK_DBS + 1] = name
  DatabaseOpen(name, ":memory:", 6)
  return name
end
function DbExec(db, sql) return DatabaseExec(db, sql) end
function DbPrepare(db, sql) DatabasePrepare(db, sql) return db end
function DbStep(s) return DatabaseStep(s) end
]==]

local ATTACKS = {}
local ORDER = {}
local function attack(name, source)
  ATTACKS[name] = source
  ORDER[#ORDER + 1] = name
end

-- a coroutine near the limit calling its own plugin, round after round
attack("coroutine_callplugin", [==[
function chain(r)
  r = tonumber(r)
  local co = coroutine.create(function()
    deepest_then(function() pcall(CallPlugin, P1, "chain", r + 1) end)
  end)
  coroutine.resume(co)
  return 0
end
function attack() chain(1) end]==])

-- two plugins taking turns, each in a fresh coroutine
attack("alternate_plugins", [==[
function chain(r)
  r = tonumber(r)
  local co = coroutine.create(function()
    deepest_then(function() pcall(CallPlugin, (r % 2 == 0) and P1 or P2, "chain", r + 1) end)
  end)
  coroutine.resume(co)
  return 0
end
function attack() chain(1) end]==])

-- Execute reaching an alias whose script nests again
attack("execute_alias", [==[
function on_x() local co = coroutine.create(function() deepest_then(function() Execute("xx") end) end) coroutine.resume(co) end
function attack() on_x() end]==])

-- Simulate firing a trigger whose script nests again
attack("simulate_trigger", [==[
function on_t() local co = coroutine.create(function() deepest_then(function() Simulate("boom\n") end) end) coroutine.resume(co) end
function attack() on_t() end]==])

-- SQLite callbacks on databases opened by coroutines (low counts)
attack("sqlite_low_threads", [==[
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
end]==])

attack("sqlite_exec_callback", [==[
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
end]==])

attack("sqlite_progress", [==[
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
end]==])

-- a load() reader that loads again from inside a deep parse
attack("load_reader", [==[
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
end]==])

attack("load_reader_shallow", [==[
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
end]==])

attack("load_reader_binary", [==[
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
end]==])

attack("load_reader_coroutine", [==[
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
end]==])

attack("load_reader_callplugin", [==[
function nested_load(k)
  k = tonumber(k)
  local src = "return " .. string.rep("(", PNEST) .. "1" .. string.rep(")", PNEST)
  local i = 0
  load(function()
    i = i + 1
    if i == PNEST and k < 2000 then CallPlugin(P1, "nested_load", k + 1) end
    return src:sub(i, i)
  end)
  return 0
end
function attack() nested_load(1) end]==])

-- callbacks kept by lsqlite3 after the coroutine that opened the database
-- has ended and been collected
attack("sqlite_dangling_thread", [==[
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
end]==])

attack("sqlite_collation_low_thread", [==[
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
end]==])

attack("everything_mixed", [==[
function mix(k)
  k = tonumber(k)
  if k > 400 then return 0 end
  local kind = k % 5
  local co = coroutine.create(function()
    deepest_then(function()
      if kind == 0 then pcall(CallPlugin, (k % 2 == 0) and P1 or P2, "mix", k + 1)
      elseif kind == 1 then local db = sqlite3.open_memory() db:create_function("g", 0, function(ctx) mix(k + 1) ctx:result_int(1) end) for _ in db:nrows("select g()") do end
      elseif kind == 2 then local i = 0 local src = "return " .. string.rep("(", PNEST) .. "1" .. string.rep(")", PNEST) load(function() i = i + 1 if i == PNEST then mix(k + 1) end return src:sub(i, i) end)
      elseif kind == 3 then lpeg.match(lpeg.Cmt(lpeg.P(1), function() mix(k + 1) return true end), "x")
      else string.gsub("x", "x", function() rex.gsub("y", "y", function() mix(k + 1) end) end) end
    end)
  end)
  coroutine.resume(co)
  return 0
end
function attack() mix(0) mix(1) mix(2) mix(3) mix(4) end]==])

-- lpeg match-time captures calling lpeg.match again, deep each time
attack("lpeg_cmt", [==[
function attack()
  local p
  p = lpeg.Cmt(lpeg.P(1), function(s, i)
    deepest_then(function() lpeg.match(p, "xx") end)
    return i
  end)
  lpeg.match(p, "xx")
end]==])

attack("lpeg_captures_deep", [==[
function attack()
  local p = lpeg.P "x"
  for _ = 1, 200 do p = lpeg.C(p) end
  local q = lpeg.P "x"
  for _ = 1, 200 do q = lpeg.Ct(q) end
  local r = lpeg.Cmt(lpeg.P(1), function() deepest_then(function() lpeg.match(p, "x") lpeg.match(q, "x") end) return true end)
  deepest_then(function() lpeg.match(r, "x") end)
end]==])

-- PCRE: deep groups and long subjects at the Lua limit, with callbacks
attack("pcre_deep", [==[
function attack()
  local pat = string.rep("(", 49) .. "a" .. string.rep(")", 49) .. "+"
  local re = rex.new(pat)
  local subj = string.rep("a", 200000)
  deepest_then(function() re:match(subj) end)
  deepest_then(function() rex.gsub(string.rep("ab", 1000), "(a)(b)", function() deepest_then(function() rex.match(subj, "(a|b)*c") end) end) end)
end]==])

-- Lua patterns at their depth limit, at the Lua limit, and gsub callbacks
attack("lua_patterns", [==[
function attack()
  local subj = string.rep("a", 300)
  deepest_then(function() string.find(subj, string.rep("%f[a]a-", 190)) end)
  deepest_then(function() string.gsub(subj, ".", function() deepest_then(function() string.match(subj, string.rep("a-", 199) .. "b") end) end) end)
end]==])

-- xpcall error handlers that nest
attack("xpcall_handlers", [==[
function attack()
  local function h(e) deepest_then(function() xpcall(error, h) end) return e end
  deepest_then(function() xpcall(error, h) end)
end]==])

-- coroutines inside coroutines at the limit
attack("coroutine_tower", [==[
function attack()
  local function tower(n)
    local co = coroutine.wrap(function() deepest_then(function() if n < 500 then pcall(tower, n + 1) end end) end)
    pcall(co)
  end
  tower(1)
end]==])

-- __gc finalizers run during a deep call, which nest again
attack("gc_finalizers", [==[
function attack()
  local function bomb(n)
    local u = newproxy(true)
    getmetatable(u).__gc = function() if n < 100 then deepest_then(function() bomb(n + 1) collectgarbage() end) end end
  end
  bomb(1)
  deepest_then(function() collectgarbage() end)
end]==])

-- a table.sort comparator that nests, metamethod chains
attack("sort_and_meta", [==[
function attack()
  local t = {} for i = 1, 200 do t[i] = 201 - i end
  pcall(table.sort, t, function(a, b) deepest_then(function() end) return a < b end)
  local mt = {}
  mt.__index = function(t, k) return deepest_then(function() return setmetatable({}, mt)[k] end) end
  pcall(function() return setmetatable({}, mt).x end)
  local c = setmetatable({}, {__concat = function(a, b) return deepest_then(function() return "x" .. setmetatable({}, getmetatable(b)) end) end})
  pcall(function() return "a" .. c end)
end]==])

-- the parser at depth: deep functions, tables, unary operators, concatenations
attack("parser_at_depth", [==[
function attack()
  local s = string.rep("function f() ", 190) .. string.rep(" end", 190)
  deepest_then(function() loadstring(s) end)
  deepest_then(function() loadstring("return " .. string.rep("{", 190) .. string.rep("}", 190)) end)
  deepest_then(function() loadstring("x = " .. string.rep("-", 5000) .. "1") end)
  deepest_then(function() loadstring("x = 1" .. string.rep(" .. 1", 5000)) end)
end]==])

attack("sqlite_deep_expr_callbacks", [==[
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
end]==])

-- The Database* functions (SQLite's C interface for the host), and SQLite
-- paths that nest natively whichever library compiles the SQL.

-- the deepest expression allowed, and one more, at the deepest Lua level
attack("host_sqlite_deep_expr", [==[
function attack()
  local db = DbOpen()
  deepest_then(function() assert(DbExec(db, nest(DEPTH - 1)) == 0) assert(DbExec(db, nest(DEPTH)) == 1) end)
  local co = coroutine.wrap(function() deepest_then(function() DbExec(db, nest(DEPTH - 1)) end) end)
  co()
  deepest_then(function() DbExec(db, "SELECT " .. string.rep("(SELECT ", DEPTH) .. "1" .. string.rep(")", DEPTH)) end)
  deepest_then(function() DbExec(db, "SELECT 1 WHERE " .. string.rep("1 AND ", 5000) .. "1") end)
end]==])

-- the host's SQLite called from inside an lsqlite3 callback, at depth,
-- with re-entry into another plugin in between
attack("host_sqlite_in_lsqlite_callback", [==[
function inner(r)
  r = tonumber(r)
  local db = DbOpen()
  deepest_then(function() DbExec(db, nest(DEPTH - 1)) end)
  if r < 40 then
    local l = sqlite3.open_memory()
    l:create_function("f", 0, function(ctx)
      deepest_then(function() pcall(CallPlugin, (r % 2 == 0) and P1 or P2, "inner", r + 1) end)
      ctx:result_int(1)
    end)
    deepest_then(function() for _ in l:nrows("select f()") do end end)
  end
  return 0
end
function attack() inner(1) end]==])

-- from finalizers, gsub, lpeg and PCRE callbacks at depth
attack("host_sqlite_in_callbacks", [==[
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
end]==])

-- many statements open on many connections, stepped from deep levels
attack("host_sqlite_many_handles", [==[
function attack()
  local s = {}
  for i = 1, 200 do
    local db = DbOpen()
    s[i] = DbPrepare(db, nest(DEPTH - 1))
  end
  for i = 1, 200 do deepest_then(function() DbStep(s[i]) end) end
end]==])

-- recursive triggers to SQLite's own trigger depth
attack("sqlite_recursive_triggers", [==[
function attack()
  local db = DbOpen()
  DbExec(db, "PRAGMA recursive_triggers = 1; CREATE TABLE t (n); CREATE TRIGGER g AFTER INSERT ON t WHEN new.n < 2000 BEGIN INSERT INTO t VALUES (new.n + 1); END;")
  deepest_then(function() DbExec(db, "INSERT INTO t VALUES (1)") end)
  local l = sqlite3.open_memory()
  l:exec("PRAGMA recursive_triggers = 1; CREATE TABLE t (n); CREATE TRIGGER g AFTER INSERT ON t WHEN new.n < 2000 BEGIN INSERT INTO t VALUES (new.n + 1); END;")
  deepest_then(function() l:exec("INSERT INTO t VALUES (1)") end)
end]==])

-- views built on views, compound selects at SQLite's limit, subqueries in FROM
attack("sqlite_views_and_compounds", [==[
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
end]==])

-- SQLite's JSON parser (up to 1,000 levels) and LIKE / GLOB patterns
attack("sqlite_json_and_patterns", [==[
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
end]==])

-- views stacked on views, in six shapes, through Database* and Lua's
-- sqlite3: each queried first from the top of a chain far past the limit
-- (compiled for the first time at the deepest Lua level), then one view
-- lower at a time down to the deepest that compiles
attack("sqlite_view_chains", [==[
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
end]==])

-- common table expressions naming one another, subqueries nested in the
-- FROM clause (and the same text cut short, so that only the parse tree is
-- built and freed), parenthesised joins
attack("sqlite_named_and_written_nesting", [==[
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
end]==])

-- triggers that fire triggers on other tables, and foreign keys that
-- cascade from table to table: each statement's program is generated with
-- the program of every trigger it fires inside it
attack("sqlite_trigger_and_key_chains", [==[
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
end]==])

-- generated columns computed from one another
attack("sqlite_generated_columns", [==[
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
end]==])

-- the deepest view chain that compiles, inside an expression as deep as
-- still compiles, and inside a trigger chain
attack("sqlite_nesting_combined", [==[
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
end]==])

A.names = ORDER

-- Defines one attempt's globals in the calling plugin. Returns true, or
-- nil and the reason.
function A.install(name, depth, pnest)
  local source = ATTACKS[name or ""]
  if source == nil then return nil, "no attempt of that name" end
  if depth == nil or pnest == nil then return nil, "no limits given" end
  _G.P1, _G.P2, _G.DEPTH, _G.PNEST = P1, P2, depth, pnest
  ATTACK_DBS = {}
  local f, e = loadstring(COMMON .. "\n" .. source, "=" .. name)
  if f == nil then return nil, e end
  local ok, err = pcall(f)
  if not ok then return nil, err end
  return true
end

-- Closes the databases the attempt opened; returns how many.
function A.close_databases()
  local n = 0
  for _, name in ipairs(ATTACK_DBS or {}) do
    DatabaseClose(name)
    n = n + 1
  end
  ATTACK_DBS = {}
  return n
end

return A
