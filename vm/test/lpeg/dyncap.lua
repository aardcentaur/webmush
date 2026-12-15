-- Copyright (c) 2026 aardcentaur
-- SPDX-License-Identifier: MIT
local per, reps = tonumber((...)) or 50, tonumber(select(2, ...)) or 100
local vals = {} for i = 1, per do vals[i] = i end
local p = lpeg.Cmt(lpeg.P"a", function (s, i) return i, unpack(vals) end)^0
local ok, r = pcall(function () local t = { lpeg.match(p, string.rep("a", reps)) } return #t end)
print("per", per, "reps", reps, ok, r)
local p2 = lpeg.Ct(p)
local ok2, r2 = pcall(function () return #lpeg.match(p2, string.rep("a", reps)) end)
print("Ct", ok2, r2)
-- dyncap.lua -- match-time captures that return many values, many times
-- (values stay on the Lua stack until the match ends). The description is at
-- the end because error messages in the expected output carry line numbers.
