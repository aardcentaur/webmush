-- Copyright (c) 2026 aardcentaur
-- SPDX-License-Identifier: MIT
-- ordinary.lua -- ordinary lpeg use (no deep capture nesting), printed in a
-- fixed, deterministic form so the output of two builds (pristine and patched
-- lpeg) can be compared byte for byte. Line numbers appear in the expected
-- output, so keep this header's length. Run: host ordinary.lua <path of
-- MUSHclient's re.lua> (or set package.preload.re before running it)
local repath = ...
if not package.preload.re and repath then package.preload.re = assert(loadfile(repath)) end
local re = require "re"
local m = lpeg
local P, S, R, C, Ct, Cc, Cs, Cf, Cg, Cb, Cp, Carg, Cmt, V, B =
  m.P, m.S, m.R, m.C, m.Ct, m.Cc, m.Cs, m.Cf, m.Cg, m.Cb, m.Cp, m.Carg, m.Cmt, m.V, m.B

-- deterministic serialiser
local function ser(v, seen)
  local t = type(v)
  if t == "string" then return string.format("%q", v)
  elseif t == "number" or t == "boolean" or t == "nil" then return tostring(v)
  elseif t == "table" then
    seen = seen or {}
    if seen[v] then return "<cycle>" end
    seen[v] = true
    local keys = {}
    for k in pairs(v) do keys[#keys + 1] = k end
    table.sort(keys, function (a, b)
      local ta, tb = type(a), type(b)
      if ta ~= tb then return ta < tb end
      return a < b
    end)
    local out = {}
    for _, k in ipairs(keys) do out[#out + 1] = "[" .. ser(k) .. "]=" .. ser(v[k], seen) end
    return "{" .. table.concat(out, ",") .. "}"
  else return "<" .. t .. ">" end
end

local function pack(...) return { n = select("#", ...), ... } end

local count = 0
-- run f in pcall without passing its results through pcall itself (stock
-- Lua 5.1.4's luaB_pcall pushes one value past its API limit when a callee
-- returns many results; that would trip the API-check builds for a reason
-- that has nothing to do with lpeg)
local function case(name, f)
  count = count + 1
  local ok, r = pcall(function () return pack(f()) end)
  local s
  if ok then
    local parts = {}
    for i = 1, r.n do parts[i] = ser(r[i]) end
    s = "n=" .. r.n .. " " .. table.concat(parts, " ")
  else
    s = "error: " .. tostring(r)
  end
  if #s > 300 then s = s:sub(1, 200) .. " ...(" .. #s .. " chars, sum " .. (function ()
    local h = 0; for i = 1, #s do h = (h * 31 + s:byte(i)) % 2147483647 end; return h end)() .. ")" end
  print(string.format("%-28s %s", name, s))
end

-- 1. basic matching
case("literal", function () return m.match(P"hello", "hello world") end)
case("literal fail", function () return m.match(P"hello", "help") end)
case("any n", function () return m.match(P(3), "abcd"), m.match(P(5), "abcd") end)
case("neg n", function () return m.match(P(-3), "ab"), m.match(P(-1), "") end)
case("set range", function () return m.match((S"+-"^-1 * R"09"^1), "-1234x") end)
case("ordered choice", function () return m.match(P"ab" + P"a", "ab"), m.match(P"a" + P"ab", "ab") end)
case("predicates", function () return m.match(#P"a" * P(1), "ab"), m.match(-P"a" * P(1), "ab") end)
case("lookbehind", function () return m.match(P(1) * B"a" * C(P(1)), "ab") end)
case("init position", function () return m.match(C(P"b"^1), "aabbb", 3), m.match(Cp(), "abc", -1) end)
case("type", function () return m.type(P"a"), m.type({}), m.version() end)

-- 2. captures of every kind
case("simple C", function () return m.match(C(P"a"^1) * C(P"b"^1), "aaabbc") end)
case("nested C", function () return m.match(C(C(P"a") * C(P"b")), "ab") end)
case("Cc multi", function () return m.match(Cc(1, "two", true) * P"x", "x") end)
case("Cp", function () return m.match(Cp() * P"ab" * Cp(), "abc") end)
case("Carg", function () return m.match(Carg(2) * Carg(1), "x", 1, "A", "B") end)
case("Carg absent", function () return m.match(Carg(3), "x", 1, "A") end)
case("Ct list", function () return m.match(Ct(C(R"az"^1) * (P"," * C(R"az"^1))^0), "ab,cd,ef") end)
case("Ct named", function () return m.match(Ct(Cg(R"az"^1, "k") * P"=" * Cg(R"09"^1 / tonumber, "v")), "x=42") end)
case("Cs subst", function () return m.match(Cs((P"cat" / "dog" + 1)^0), "a cat and a cat") end)
case("string cap", function () return m.match((C"a" * C"b") / "%2-%1-%0", "ab") end)
case("num cap", function () return m.match((C"a" * C"b" * C"c") / 2, "abc") end)
case("num cap 0", function () return m.match((C"a" * C"b") / 0 * Cc"z", "ab") end)
case("query cap", function () return m.match(C(R"az"^1) / { one = 1, two = 2 }, "two") end)
case("query miss", function () return m.match(C(R"az"^1) / { one = 1 }, "zzz") end)
case("func cap", function () return m.match(C(R"09"^1) / function (s) return s * 2, "x" end, "21") end)
case("func cap none", function () return m.match(C"a" / function () end * Cc"after", "a") end)
case("fold sum", function ()
  local num = R"09"^1 / tonumber
  return m.match(Cf(num * (P"+" * num)^0, function (a, b) return a + b end), "1+2+3+40") end)
case("fold to table", function ()
  local pair = Cg(C(R"az"^1) * P"=" * C(R"az"^1)) * P","^-1
  return m.match(Cf(Ct"" * pair^0, rawset), "a=b,c=d,e=f") end)
case("anon group", function () return m.match(Cg(C"a" * C"b") * C"c", "abc") end)
case("named group no value", function () return m.match(Cg(C"a", "g") * C"b", "ab") end)
case("back ref", function ()
  local open = P"[" * Cg(P"="^0, "eq") * P"["
  local close = P"]" * C(P"="^0) * P"]"
  local closeeq = Cmt(close * Cb"eq", function (s, i, a, b) return a == b end)
  local str = open * C((P(1) - closeeq)^0) * closeeq / 1
  return m.match(str, "[==[ a ]] ]=] b ]==] rest") end)
case("back ref missing", function () return m.match(Cb"nope", "x") end)
case("Cmt values", function () return m.match(Cmt(C(R"09"^1), function (s, i, d) return i, d * 10, "m" end), "12x") end)
case("Cmt false", function () return m.match(Cmt(P"a", function () return false end) + Cc"alt", "a") end)
case("Cmt true", function () return m.match(Cmt(P"a", function () return true end) * Cp(), "ab") end)
case("Cmt position", function () return m.match(Cmt(P"", function (s, i) return 3 end) * C(1), "abcd") end)
case("Cmt bad pos", function () return m.match(Cmt(P"", function () return 99 end), "ab") end)
case("Cmt nested Cmt", function ()
  local p = Cmt(Cmt(C"a", function (s, i, a) return i, a .. "1" end) * C"b", function (s, i, x, y) return i, x .. y end)
  return m.match(p, "ab") end)
case("fold no initial", function () return m.match(Cf(P"x", print), "x") end)
case("invalid cap index", function () return m.match(C"a" / "%3", "a") end)
case("no capture n", function () return m.match(C"a" / 4, "a") end)

-- 3. grammars
case("balanced", function ()
  local bal = P{ "(" * ((1 - S"()") + V(1))^0 * ")" }
  return m.match(bal, "(a(b)(c(d)))e"), m.match(bal, "(a(b") end)
case("find anywhere", function ()
  local function anywhere (p) return P{ Cp() * p * Cp() + 1 * V(1) } end
  return m.match(anywhere(P"world"), "hello world!") end)
case("arith eval", function ()
  local space = S" \n\t"^0
  local num = C(P"-"^-1 * R"09"^1) * space / tonumber
  local addop = C(S"+-") * space
  local mulop = C(S"*/") * space
  local open, close = P"(" * space, P")" * space
  local function eval (v1, op, v2)
    if op == "+" then return v1 + v2 elseif op == "-" then return v1 - v2
    elseif op == "*" then return v1 * v2 else return v1 / v2 end
  end
  local G = P{ "Exp",
    Exp = Cf(V"Term" * Cg(addop * V"Term")^0, eval),
    Term = Cf(V"Factor" * Cg(mulop * V"Factor")^0, eval),
    Factor = num + open * V"Exp" * close }
  return m.match(space * G * -1, " 3 + 5*9 / (1+1) - 12"), m.match(space * G * -1, "3 + ") end)
case("csv", function ()
  local field = P'"' * Cs(((P(1) - P'"') + P'""' / '"')^0) * P'"' + C((1 - S',\n"')^0)
  local record = Ct(field * (P"," * field)^0) * (P"\n" + -1)
  return m.match(record, 'a,"b ""q"" c",,d\n') end)
case("utf8 decode", function ()
  local cont = R"\128\191"
  local utf8 = R"\0\127" / string.byte
    + R"\194\223" * cont / function (c) local a, b = c:byte(1, 2); return (a - 192) * 64 + (b - 128) end
    + R"\224\239" * cont * cont / function (c) local a, b, d = c:byte(1, 3); return ((a - 224) * 64 + (b - 128)) * 64 + (d - 128) end
  return m.match(Ct(utf8^0) * -1, "a\195\169\226\130\172") end)
case("split", function ()
  local function split (s, sep)
    local elem = C((1 - P(sep))^0)
    return m.match(Ct(elem * (P(sep) * elem)^0), s)
  end
  return split("a,,b,c,", ",") end)
case("left recursion err", function () return pcall(P, { V"A", A = V"A" * "a" + "b" }) end)
case("grammar rules", function ()
  local g = P{ "S", S = V"A" * V"B", A = C"a"^1, B = C"b"^1 }
  return m.match(g, "aabbb") end)
case("undefined rule", function () return pcall(P, { "S", S = V"T" }) end)

-- 4. wide (flat) captures: many values at one level, no deep nesting
case("wide Ct 10000", function ()
  local t = m.match(Ct((C(R"az") * P","^-1)^0), string.rep("a,", 10000))
  return #t, t[1], t[10000] end)
case("wide values 300", function ()
  local p = P(true); for i = 1, 300 do p = p * C(P(1)) end
  local r = pack(m.match(p, string.rep("y", 300)))
  return r.n, r[1], r[300] end)
case("wide gsub 5000", function ()
  local s = m.match(Cs((P"ab" / "X" + 1)^0), string.rep("ab-", 5000))
  return #s, s:sub(1, 12) end)
case("long Cs pieces", function ()
  local s = m.match(Cs((P"a" / string.rep("z", 3000) + 1)^0), string.rep("ab", 300))
  return #s end)
case("backtrack deep grammar", function ()
  local G = P{ "S", S = "(" * V"S" * ")" + "x" }
  return m.match(G, string.rep("(", 150) .. "x" .. string.rep(")", 150)) end)
case("backtrack overflow", function ()
  local G = P{ "S", S = "(" * V"S" * ")" + "x" }
  return m.match(G, string.rep("(", 100000) .. "x" .. string.rep(")", 100000)) end)
case("setmaxstack", function () m.setmaxstack(400); return true end)

-- 5. re.lua (MUSHclient's copy)
case("re.match", function () return re.match("hello world", "{%w+} ' ' {%w+}") end)
case("re.find", function () return re.find("the number 423 is odd", "[0-9]+") end)
case("re.gsub", function () return re.gsub("hello world", "'o'", "0") end)
case("re.compile grammar", function ()
  local p = re.compile([[
    list <- {| item (',' item)* |}
    item <- {:key: [a-z]+ :} '=' {:val: [0-9]+ -> tonumber :} / {[a-z]+}
  ]], { tonumber = tonumber })
  return p:match("a=1,b,c=3") end)
case("re back ref", function () return re.match("[==[x]==]", "'[' {:e: '='* :} '[' {(!(']' =e ']') .)*} ']' =e ']'") end)
case("re fold", function ()
  return re.match("1 2 3 4", "{~ (%d+ -> '<%0>' / .)* ~}") end)
case("re string cap", function () return re.match("ab", "({'a'} {'b'}) -> '%2%1'") end)
case("re func cap", function () return re.compile("{%d+} -> f", { f = function (s) return #s end }):match("12345") end)
case("re error", function () return pcall(re.compile, "a <- (") end)

print("cases " .. count)
