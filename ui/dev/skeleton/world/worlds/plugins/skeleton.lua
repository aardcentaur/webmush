-- Copyright (c) 2026 aardcentaur
-- SPDX-License-Identifier: MIT

-- The skeleton plugin's script: what each step of the self-running test page
-- asks of the world functions. Every result is written with Note, as one line
-- starting "skeleton: ", so that the page reads it from its own output.

local PLUGIN = GetPluginID()
local cmd = {}

local function say(...)
  Note("skeleton: " .. string.format(...))
end

-- The scripts of the alias "xx" and the trigger "boom": nothing, until a
-- kill attempt defines them (skeleton-attacks.lua).
function on_x() end
function on_t() end

-- The trigger on the MUD's coloured line: variables, then a note.
function on_dragon(name, line, wildcards)
  SetVariable("creature", wildcards[1])
  SetVariable("breath", wildcards[2])
  say("trigger=%s creature=%s breath=%s", name, GetVariable("creature"), GetVariable("breath"))
end

-- The one alias: "skel <verb> <argument>".
function on_skel(name, line, wildcards)
  local f = cmd[wildcards[1]]
  if f == nil then
    say("unknown verb %s", wildcards[1])
  else
    f(wildcards[2])
  end
end

-- A file and an SQLite row, written now and read back after the page reloads.
function cmd.store(token)
  local f = assert(io.open("logs\\skeleton-store.txt", "w"))
  f:write(token)
  f:close()
  local db = assert(sqlite3.open("logs\\skeleton.db"))
  assert(db:exec("CREATE TABLE IF NOT EXISTS rows (token TEXT)") == sqlite3.OK)
  assert(db:exec("INSERT INTO rows (token) VALUES ('" .. token .. "')") == sqlite3.OK)
  db:close()
  say("stored=%s", token)
end

function cmd.check()
  local file = "(none)"
  local f = io.open("logs\\skeleton-store.txt", "r")
  if f then
    file = f:read("*a")
    f:close()
  end
  local row = "(none)"
  local db = sqlite3.open("logs\\skeleton.db")
  if db then
    -- After a reload on a store kept in memory the database is new and
    -- empty: no table, so no row, rather than an error.
    local has = false
    for _ in db:nrows("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'rows'") do
      has = true
    end
    if has then
      for r in db:nrows("SELECT token FROM rows ORDER BY rowid DESC LIMIT 1") do row = r.token end
    end
    db:close()
  end
  say("file=%s row=%s", file, row)
end

-- An input box, with a timer that comes due while it waits.
local ticks = 0
function on_tick(name)
  ticks = ticks + 1
  say("tick=%d", ticks)
end

-- "skel ask <auto|hand> [flood]". The prompt depends on who is meant to
-- answer: in an automatic run the page answers the box itself, and the prompt
-- must not invite a person to type.
local PROMPTS = {
  auto = "Automatic test: this page answers this box by itself when its wait is over " ..
    "(the panel at the side counts it down). Please do not type here or press any button.",
  hand = "Type anything and press OK: it goes back to Lua.",
}

function cmd.ask(arg)
  local how, wait = string.match(arg or "", "^(%S*)%s*(%S*)")
  ticks = 0
  EnableTimer("skel_tick", true)
  ResetTimer("skel_tick")
  if wait == "flood" then Send("flood 70 1000") end
  local answer = utils.inputbox(PROMPTS[how] or PROMPTS.hand, "Skeleton", "")
  say("inputbox=[%s]", tostring(answer))
end

function cmd.tickoff()
  EnableTimer("skel_tick", false)
  say("ticks=%d", ticks)
end

-- A miniwindow: a filled rectangle, a line of text, and a hotspot.
local W = "skeleton_window"
function cmd.window()
  WindowCreate(W, 20, 30, 160, 60, 0, miniwin.create_absolute_location, 0x202020)
  WindowRectOp(W, miniwin.rect_fill, 10, 10, 70, 50, 0x0000FF)
  WindowFont(W, "f", "Arial", 10)
  local width = WindowText(W, "f", "Skeleton", 80, 20, 0, 0, 0x00FFFF)
  WindowAddHotspot(W, "hs", 10, 10, 70, 50, "", "", "on_hotspot_down", "", "on_hotspot_up",
    "Click me", miniwin.cursor_hand, 0)
  WindowShow(W, true)
  say("window=%s at=20,30 size=160x60 text_width=%d pixel_20_20=%06X pixel_5_5=%06X font=%s",
    W, width, WindowGetPixel(W, 20, 20), WindowGetPixel(W, 5, 5), WindowFontInfo(W, "f", 21))
end

function on_hotspot_down(flags, id)
  say("hotspot=%s event=down flags=%d", id, flags)
end

function on_hotspot_up(flags, id)
  say("hotspot=%s event=up flags=%d", id, flags)
end

-- A replacement module, found by name.
function cmd.module()
  local m = require "webmush.selftest"
  local ok, e = pcall(m.not_here)
  say("module=%s add=%d shout=%s unbuilt=%s", m.name, m.add(2, 3), m.shout("hi"), tostring(e))
end

-- A runaway script, and a command after it.
function cmd.spin()
  while true do end
end

function cmd.ping()
  say("pong")
end

-- The limits: nesting, CallPlugin into itself, nested lpeg captures.
local reached = 0
local function nest(n)
  if n > reached then reached = n end
  local ok, e = pcall(nest, n + 1)
  if not ok then error(e, 0) end
end

local calls = 0
local first_error = nil
function recurse(n)
  n = tonumber(n)
  if n > calls then calls = n end
  local ok, rc, msg = pcall(CallPlugin, PLUGIN, "recurse", tostring(n + 1))
  if not ok and first_error == nil then first_error = rc end
  return 0
end

local function lpeg_nest(k)
  local p = lpeg.P "x"
  for _ = 1, k do p = lpeg.C(p) end
  local ok, r = pcall(lpeg.match, p, "x")
  return tostring(ok) .. " " .. tostring(r)
end

-- "skel limits <k>": k is the engine's lpeg capture nesting limit; k nested
-- captures must match and k + 1 give the nesting error.
function cmd.limits(arg)
  local k = tonumber(arg) or 200
  reached = 0
  local ok, e = pcall(nest, 1)
  say("nesting=%d ok=%s error=%s", reached, tostring(ok), tostring(e))
  calls, first_error = 0, nil
  recurse(1)
  say("callplugin=%d error=%s", calls, tostring(first_error))
  say("lpeglimit=%d %s", k, lpeg_nest(k))
  say("lpegover=%d %s", k + 1, lpeg_nest(k + 1))
end

-- Runs f at `target` levels of Lua nesting, each level entered through pcall
-- exactly as nest enters its levels, so that the depth counts the same way.
local function at_depth(n, target, f)
  if n >= target then return f() end
  local ok, r = pcall(at_depth, n + 1, target, f)
  if not ok then error(r, 0) end
  return r
end

-- "skel deeplpeg <k> [raise]": k nested lpeg captures matched from deep in
-- Lua's nesting: first the depth nest can reach, then the match from five
-- levels above it. With "raise" (the VM's test build only), the lpeg limit is
-- first raised to k through the test build's _webmush.lpeg_limit, and put
-- back afterwards, so that the match can go past the engine's own limit:
-- the test page uses that to measure how many captures the browser's stack
-- holds, and to kill the module on purpose.
function cmd.deeplpeg(arg)
  local k, raise = string.match(arg or "", "^(%d+)%s*(%a*)")
  k = tonumber(k) or 200
  local before = nil
  if raise == "raise" then
    if type(_webmush) ~= "table" or type(_webmush.lpeg_limit) ~= "function" then
      say("deeplpeg captures=%d cannot raise the limit: not the VM's test build", k)
      return
    end
    before = _webmush.lpeg_limit(k)
  end
  reached = 0
  pcall(nest, 1)
  local reachable = reached
  local target = math.max(1, reachable - 5)
  local bottom = 0
  local ok, r = pcall(at_depth, 1, target, function()
    bottom = target
    return lpeg_nest(k)
  end)
  if before ~= nil then _webmush.lpeg_limit(before) end
  say("deeplpeg captures=%d reachable=%d target=%d bottom=%d ok=%s match=%s", k, reachable,
    target, bottom, tostring(ok), tostring(r))
end

-- "skel measurepcall <n>": Lua nested n levels deep through pcall, as nest
-- nests. On the VM's test build with its Lua nesting limit raised, a depth
-- the browser's stack cannot hold kills the module before the note.
function cmd.measurepcall(arg)
  local n = tonumber(arg) or 1
  local ok, r = pcall(at_depth, 1, n, function() return "bottom" end)
  say("measurepcall depth=%d ok=%s result=%s", n, tostring(ok), tostring(r))
end

-- Re-entry, then deep nesting at the bottom of it: the plugin calls itself
-- through CallPlugin as far as recurse found it could, one level short of
-- where it was refused, and from there nests until the nesting limit stops it.
local deep = {}
function reenter(n)
  n = tonumber(n)
  if n > deep.deepest then deep.deepest = n end
  if n < deep.target then
    local ok, rc = pcall(CallPlugin, PLUGIN, "reenter", tostring(n + 1))
    if deep.refused == nil then
      if not ok then
        deep.refused = tostring(rc)
      elseif rc ~= 0 then
        deep.refused = "CallPlugin returned " .. tostring(rc)
      end
    end
  else
    reached = 0
    local ok, e = pcall(nest, 1)
    deep.bottom, deep.ok, deep.error = reached, ok, tostring(e)
  end
  return 0
end

function cmd.deepreenter()
  calls, first_error = 0, nil
  recurse(1)
  deep = { deepest = 0, target = calls, bottom = -1, ok = nil, error = "(bottom not reached)" }
  reenter(1)
  say("deepreenter refused_at=%d target=%d reached=%d reentries=%d bottom=%d ok=%s error=%s " ..
    "refused=%s", calls + 1, deep.target, deep.deepest, deep.deepest - 1, deep.bottom,
    tostring(deep.ok), deep.error, tostring(deep.refused))
end

-- Nests with pcall until something gives. On the production module that is
-- the nesting limit, an ordinary error, and the note says so; on the VM's
-- test build with its limit raised (the test page's kill step) it is the
-- browser's stack, and the module dies before the note.
function cmd.kill()
  reached = 0
  local ok, e = pcall(nest, 1)
  say("kill survived: deepest=%d %s", reached, tostring(e))
end

-- ---------------------------------------------------------------------------
-- The browser measurement run: each command below nests one kind of thing
-- `v` deep and writes one note, "m <kind> v=<v> where=<where> depth=<d>
-- ok=<true|false> r=<result>". It runs on the VM's test build with that one
-- limit raised out of the way (by the test build's _webmush helpers, or by the
-- build the page asked the worker for) and every other limit as the engine
-- set it, so a value the browser's stack cannot hold kills the module before
-- the note. "where" is "shallow" (from the alias's own call) or "deep" (from
-- five levels short of the deepest Lua nesting the engine allows); depth is
-- the Lua nesting the thing ran from.

local function helper(name)
  return type(_webmush) == "table" and type(_webmush[name]) == "function"
end

-- f at the requested nesting; returns the depth used and pcall's results
local function from(where, f)
  if where == "deep" then
    reached = 0
    pcall(nest, 1)
    local target = math.max(1, reached - 5)
    local bottom = 0
    local ok, r = pcall(at_depth, 1, target, function()
      bottom = target
      return f()
    end)
    return bottom, ok, r
  end
  local ok, r = pcall(f)
  return 0, ok, r
end

-- One of Lua's sqlite3 connections with one limit lifted ("like", "expr")
local function lifted(which, n)
  local db = sqlite3.open_memory()
  _webmush.sqlite_limit(db, which, n)
  return db
end

-- The result of one statement on a connection: "rc message"
local function exec(db, sql)
  local rc = db:exec(sql)
  return tostring(rc) .. (rc == sqlite3.OK and "" or (" " .. tostring(db:errmsg())))
end

local MEASURE = {}

-- LIKE and GLOB: v wildcards, each a recursion level in SQLite's matcher;
-- the pattern ("%a" or "*a" v times, then "b") is 2v + 1 bytes and never
-- matches the subject of v + 10 "a"s, so every level is entered.
function MEASURE.like(v, where)
  local db = lifted("like", 50000)
  local sql = "SELECT '" .. string.rep("a", v + 10) .. "' LIKE '" .. string.rep("%a", v) .. "b'"
  return from(where, function() return exec(db, sql) end)
end

function MEASURE.glob(v, where)
  local db = lifted("like", 50000)
  local sql = "SELECT '" .. string.rep("a", v + 10) .. "' GLOB '" .. string.rep("*a", v) .. "b'"
  return from(where, function() return exec(db, sql) end)
end

-- SQLite's JSON parser: v nested arrays, parsed and written out again.
function MEASURE.json(v, where)
  local db = sqlite3.open_memory()
  local sql = "SELECT json('" .. string.rep("[", v) .. string.rep("]", v) .. "')"
  return from(where, function() return exec(db, sql) end)
end

-- SQLite's expression depth: abs() nested v deep, on one of Lua's sqlite3
-- connections with only its expression depth lifted.
function MEASURE.expr(v, where)
  local db = lifted("expr", 100000)
  local sql = "SELECT " .. string.rep("abs(", v) .. "1" .. string.rep(")", v)
  return from(where, function() return exec(db, sql) end)
end

-- The same through the Database* functions (the host's SQLite, with the
-- world-function binding's frames between Lua and SQLite): the depth new
-- connections get is raised for this one open and put back at once.
function MEASURE.dbexpr(v, where)
  local before = _webmush.sqlite_exprdepth(100000)
  local rc = DatabaseOpen("measure", ":memory:", 6)
  _webmush.sqlite_exprdepth(before)
  if rc ~= 0 then return 0, false, "DatabaseOpen returned " .. tostring(rc) end
  local sql = "SELECT " .. string.rep("abs(", v) .. "1" .. string.rep(")", v)
  local d, ok, r = from(where, function()
    local code = DatabaseExec("measure", sql)
    return tostring(code) .. (code == 0 and "" or (" " .. tostring(DatabaseError("measure"))))
  end)
  DatabaseClose("measure")
  return d, ok, r
end

-- Views stacked on views: v views, each "SELECT x FROM" the one below, in a
-- new database of the Database* functions, whose expression depth (which
-- also bounds nesting through views) is raised for this one open; the top
-- view is queried once. The query works out every view's columns by a
-- recursion through all the views below it, the deepest path.
function MEASURE.views(v, where)
  local before = _webmush.sqlite_exprdepth(100000)
  local rc = DatabaseOpen("views", ":memory:", 6)
  _webmush.sqlite_exprdepth(before)
  if rc ~= 0 then return 0, false, "DatabaseOpen returned " .. tostring(rc) end
  DatabaseExec("views", "CREATE VIEW v0 AS SELECT 1 AS x")
  for i = 1, v do DatabaseExec("views", "CREATE VIEW v" .. i .. " AS SELECT x FROM v" .. (i - 1)) end
  local d, ok, r = from(where, function()
    local code = DatabaseExec("views", "SELECT * FROM v" .. v)
    return tostring(code) .. (code == 0 and "" or (" " .. tostring(DatabaseError("views"))))
  end)
  DatabaseClose("views")
  return d, ok, r
end

-- The parser: v nested function definitions compiled, with the parser's
-- limit lifted for the compile and put back afterwards.
function MEASURE.parser(v, where)
  local src = string.rep("function f() ", v) .. string.rep(" end", v)
  local before = _webmush.parse_limit(50000)
  local d, ok, r = from(where, function()
    local f, e = loadstring(src)
    return f and "compiled" or tostring(e)
  end)
  _webmush.parse_limit(before)
  return d, ok, r
end

local NEEDS = {
  like = "sqlite_limit", glob = "sqlite_limit", expr = "sqlite_limit",
  dbexpr = "sqlite_exprdepth", parser = "parse_limit", views = "sqlite_exprdepth",
}

-- "skel m <kind> <v> <shallow|deep>"
function cmd.m(arg)
  local kind, v, where = string.match(arg or "", "^(%a+) (%d+) ?(%a*)")
  v = tonumber(v)
  where = (where == "deep") and "deep" or "shallow"
  local f = MEASURE[kind or ""]
  if f == nil or v == nil then
    say("m %s untested=no such measurement", tostring(kind))
    return
  end
  if NEEDS[kind] and not helper(NEEDS[kind]) then
    say("m %s untested=_webmush.%s is missing: not the VM's test build", kind, NEEDS[kind])
    return
  end
  local d, ok, r = f(v, where)
  say("m %s v=%d where=%s depth=%d ok=%s r=%s", kind, v, where, d, tostring(ok), tostring(r))
end

-- Re-entry: the plugin calls itself through CallPlugin v times, each call
-- running at k levels of Lua nesting below the last (k = 0: the call and
-- nothing else). On the VM's test build with the Lua nesting limit and the
-- re-entry cap lifted (the page's killable build), a chain the browser's
-- stack cannot hold kills the module before the note.
local chain = {}
function reent(n, k)
  n, k = tonumber(n), tonumber(k)
  if n > chain.deepest then chain.deepest = n end
  if n >= chain.target then return 0 end
  local call = function() return CallPlugin(PLUGIN, "reent", tostring(n + 1), tostring(k)) end
  local rc
  if k > 0 then
    local ok, r = pcall(at_depth, 1, k, call)
    if not ok then error(r, 0) end
    rc = r
  else
    rc = call()
  end
  if rc ~= 0 and chain.refused == nil then chain.refused = "CallPlugin returned " .. tostring(rc) end
  return 0
end

-- "skel reent <v> <k>"
function cmd.reent(arg)
  local v, k = string.match(arg or "", "^(%d+) (%d+)")
  v, k = tonumber(v), tonumber(k)
  chain = { deepest = 0, target = v, refused = nil }
  local ok, e = pcall(reent, 1, k)
  say("reent v=%d k=%d reached=%d ok=%s error=%s refused=%s", v, k, chain.deepest, tostring(ok),
    tostring(ok and "none" or e), tostring(chain.refused))
end

-- ---------------------------------------------------------------------------
-- The kill attempts: attacks on the production module through the real
-- world functions (skeleton-attacks.lua). Each is installed in this plugin
-- and in the second one (which some of them call through CallPlugin), run,
-- and reported in one note; the databases an attack opened are closed.

local SECOND = "5ce1e7005ce1e7005ce1e701"

function cmd.attacks()
  local A = dofile("worlds\\plugins\\skeleton-attacks.lua")
  say("attacks=%s", table.concat(A.names, ","))
end

-- "skel attack <name> <sqlite expression depth> <parser nesting>"
function cmd.attack(arg)
  local name, depth, pnest = string.match(arg or "", "^(%S+) (%d+) (%d+)")
  local A = dofile("worlds\\plugins\\skeleton-attacks.lua")
  local loaded, e = A.install(name, tonumber(depth), tonumber(pnest))
  if not loaded then
    say("attack name=%s outcome=not-installed %s", tostring(name), tostring(e))
    return
  end
  local rc = CallPlugin(SECOND, "install_attack", name, depth, pnest)
  local t0 = os.clock()
  local ok, err = pcall(attack)
  local ms = math.floor((os.clock() - t0) * 1000 + 0.5)
  local _, second_closed = CallPlugin(SECOND, "close_attack_databases")
  local closed = A.close_databases() + (tonumber(second_closed) or 0)
  say("attack name=%s outcome=%s second=%s after=%d deepest=%d ms=%d closed=%d", name,
    ok and "ok" or ("error " .. string.sub(tostring(err), 1, 80):gsub("%s+", " ")),
    tostring(rc), 1 + 1, DEEPEST or -1, ms, closed)
end
