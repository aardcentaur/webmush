// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// A new state has every function name, in the globals and in `world` and
// `utils`: the signature table's 443 world and 37 utils functions, and the 11
// utils functions the module provides in C.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  WORLD_AARDWOLF_ONLY,
  WORLD_CONSTANTS,
  WORLD_IN_MODULE,
  WORLD_SIGNATURES,
} from "./world-table.ts";
import { b, boundHost, ok, plain, t } from "./testing.test.ts";

test("every world and utils name but the absent ones is a function in a new state", async () => {
  const { host, binding } = await boundHost([]);
  const s = host.createState("world");
  // of the nine of the Aardwolf build only, those no registry of WebMUSH's builds or stubs
  // are absent (not names at all); the rest, and every stock name, are present
  const absent = [...binding.absent].map((n) => n.replace("world.", ""));
  assert.equal(WORLD_AARDWOLF_ONLY.length, 9);
  assert.equal(absent.length, 2);
  assert.ok(absent.every((n) => WORLD_AARDWOLF_ONLY.includes(`world.${n}`)));
  const all = WORLD_SIGNATURES.filter((x) => x.table === "world").map((x) => x.name);
  const world = all.filter((n) => !absent.includes(n));
  const utils = [
    ...WORLD_SIGNATURES.filter((x) => x.table === "utils").map((x) => x.name),
    ...WORLD_IN_MODULE.map((n) => n.replace("utils.", "")),
  ];
  assert.equal(world.length, 441);
  assert.equal(all.length, 443);
  assert.equal(utils.length, 48);
  const list = (names: string[]) => `{${names.map((n) => JSON.stringify(n)).join(",")}}`;
  const r = ok(
    host.run(
      s,
      b(`local bad = {}
for _, n in ipairs(${list(world)}) do
  local f = rawget(world, n)
  -- in world; reached as a global through _G's metatable, not a raw global
  if type(f) ~= "function" or _G[n] ~= f or rawget(_G, n) ~= nil then bad[#bad + 1] = "world." .. n end
end
for _, n in ipairs(${list(utils)}) do
  if type(rawget(utils, n)) ~= "function" then bad[#bad + 1] = "utils." .. n end
end
return #bad, table.concat(bad, " "), getmetatable(_G).__index == world, package.loaded.world == world`),
      b("=names"),
    ),
  );
  assert.deepEqual(plain(r), [0, "", true, true]);
});

test("the constant tables are in every new state, equal to the world table's", async () => {
  const { host } = await boundHost([]);
  const s1 = host.createState("world");
  const s2 = host.createState("plugin");
  for (const s of [s1, s2]) {
    for (const [name, pairs] of WORLD_CONSTANTS) {
      const v = ok(
        host.run(
          s,
          b(`local n, bad = 0, 0
local want = ...
for k, v in pairs(${name}) do n = n + 1 end
return n`),
          b("=c"),
        ),
      );
      assert.equal(v[0], pairs.length, name);
      // every pair, looked up in Lua
      const src =
        `local t, bad = ${name}, {}\n` +
        pairs
          .map(
            ([k, val]) =>
              `if t[${JSON.stringify(k)}] ~= ${JSON.stringify(val)} then bad[#bad + 1] = ${JSON.stringify(
                String(k),
              )} end`,
          )
          .join("\n") +
        "\nreturn #bad, table.concat(bad, ' ')";
      assert.deepEqual(plain(ok(host.run(s, b(src), b("=c")))), [0, ""], name);
    }
  }
});

test("enumerating _G finds Lua's and MUSHclient's names only: world and the constant tables added", async () => {
  const { host } = await boundHost([]);
  const s = host.createState("world");
  const got = t(
    ok(
      host.run(
        s,
        b(
          `local t = {} for k in pairs(_G) do t[#t + 1] = k end table.sort(t) return table.concat(t, " ")`,
        ),
        b("=g"),
      ),
    )[0] as Uint8Array,
  ).split(" ");
  const added = got.filter((n) => n === "world" || WORLD_CONSTANTS.some(([c]) => c === n));
  assert.deepEqual(added.sort(), ["world", ...WORLD_CONSTANTS.map(([c]) => c)].sort());
  assert.ok(!got.includes("_webmush"));
  // nothing else beyond the globals of a bare state (checked in engine/vm-host's
  // tests: Lua's 39 and MUSHclient's bc, bit, lpeg, rex, sqlite3 and utils)
  // plus these
  assert.equal(got.length, 39 + 6 + added.length);
});
