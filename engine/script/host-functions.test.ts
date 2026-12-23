// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The private host functions (table "host"), the plain state, and set-up
// chunks (`VmHost.runSetup`): a replacement module that asks for the host
// functions can call them, a script cannot find them, a plain state has stock
// Lua only, and a module compiled into the VM is registered as it is.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { WorldRegistry, WorldSignature } from "../api/world.ts";
import { loadVmHost } from "../vm-host/host.ts";
import { assembleRegistries, bindWorldFunctions } from "./binding.ts";
import { HOST_SIGNATURES } from "./host-table.ts";
import { type ReplacementModules, preloadSource, prepareState } from "./preload.ts";
import { b, ok, plain } from "./testing.test.ts";

const oneString = (table: WorldSignature["table"], name: string): WorldSignature => ({
  table,
  name,
  args: [{ kind: "string" }],
  order: [1],
  variadic: null,
});

/** A world function, a utils function and a private host function. */
const SIGNATURES: readonly WorldSignature[] = [
  oneString("world", "WorldEcho"),
  oneString("utils", "UtilsEcho"),
  oneString("host", "HostEcho"),
];

const REGISTRY: WorldRegistry = {
  owner: "test",
  functions: {
    "world.WorldEcho": { status: "done", implementation: (_c, a) => a[0] },
    "utils.UtilsEcho": { status: "done", implementation: (_c, a) => a[0] },
    "host.HostEcho": {
      status: "done",
      implementation: (c, a) => [a[0] as Uint8Array, c.name, c.owner],
    },
  },
};

async function bound() {
  const host = await loadVmHost();
  const binding = bindWorldFunctions(host, {
    registries: [REGISTRY],
    signatures: SIGNATURES,
    log: () => {},
  });
  return { host, binding };
}

const MODULES: ReplacementModules = {
  pinger: {
    source: `local name, host = ...
      return { name = name, echo = function (s) return host.HostEcho(s) end,
        keys = (function () local n = {} for k in pairs(host) do n[#n + 1] = k end table.sort(n) return table.concat(n, ",") end)() }`,
    host: true,
  },
  "socket.core": { native: "socket.core" },
  lua_only: { source: `return { args = select("#", ...), second = (select(2, ...)) }` },
};

test("a host function is callable from a module that asks for the host functions", async () => {
  const { host } = await bound();
  const state = host.createState("world");
  prepareState(host, state, MODULES);
  const run = (src: string) => host.run(state, b(src), b("=t"));
  assert.deepEqual(
    plain(ok(run(`local p = require "pinger" return p.name, p.keys, p.echo("hello")`))),
    ["pinger", "HostEcho", "hello", "host.HostEcho", "world"],
  );
  // a module that did not ask for them receives the name only
  assert.deepEqual(plain(ok(run(`local m = require "lua_only" return m.args, m.second`))), [
    1,
    null,
  ]);
  // the world and utils functions are there as always
  assert.deepEqual(plain(ok(run(`return WorldEcho("w"), utils.UtilsEcho("u")`))), ["w", "u"]);
});

test("a host function is in no table a script can reach", async () => {
  const { host } = await bound();
  const state = host.createState("world");
  prepareState(host, state, MODULES);
  const r = host.run(
    state,
    b(`
      require "pinger"
      local found = {}
      local function look(t, path)
        for k, v in pairs(t) do
          if k == "HostEcho" then found[#found + 1] = path .. "." .. tostring(k) end
        end
      end
      look(_G, "_G") look(world, "world") look(utils, "utils") look(package.loaded, "loaded")
      look(package.preload, "preload") look(package, "package")
      -- the registry, and every table in it one level deep
      local reg = debug.getregistry()
      look(reg, "registry")
      for k, v in pairs(reg) do
        if type(v) == "table" then look(v, "registry[" .. tostring(k) .. "]") end
      end
      -- through the global lookup too
      return #found, table.concat(found, " "), rawget(_G, "HostEcho"), HostEcho, world.HostEcho,
        utils.HostEcho, package.loaded.host`),
    b("=t"),
  );
  assert.deepEqual(plain(ok(r)), [0, "", null, null, null, null, null]);
});

test("registering the modules puts nothing in the globals", async () => {
  const { host } = await bound();
  const state = host.createState("world");
  const keys = `local t = {} for k in pairs(_G) do t[#t + 1] = tostring(k) end table.sort(t) return table.concat(t, " ")`;
  const before = plain(ok(host.run(state, b(keys), b("=t"))))[0];
  prepareState(host, state, MODULES);
  const after = plain(ok(host.run(state, b(keys), b("=t"))))[0];
  // prepareState adds MUSHclient's own `check` and the LuaJIT extensions, none of which is a module
  const added = String(after)
    .split(" ")
    .filter((k) => !String(before).split(" ").includes(k));
  assert.ok(
    !added.includes("socket") && !added.includes("pinger") && !added.includes("host"),
    added.join(" "),
  );
  const names = plain(
    ok(
      host.run(
        state,
        b(
          `local t = {} for k in pairs(package.preload) do t[#t + 1] = k end table.sort(t) return table.concat(t, " ")`,
        ),
        b("=t"),
      ),
    ),
  )[0];
  assert.equal(names, "lua_only pinger socket.core");
});

test("a native module is registered as the VM has it", async () => {
  const { host } = await bound();
  const state = host.createState("world");
  prepareState(host, state, MODULES);
  assert.deepEqual(
    plain(
      ok(
        host.run(
          state,
          b(`local before = rawget(_G, "socket")
             local s = require "socket.core"
             return before, s == socket, s == package.loaded.socket, s._VERSION,
               debug.getinfo(package.preload["socket.core"], "S").what`),
          b("=t"),
        ),
      ),
    ),
    [null, true, true, "LuaSocket 3.1.0", "C"],
  );
});

test("a native module the VM does not have fails clearly when the state is prepared", async () => {
  const { host } = await bound();
  const state = host.createState("world");
  assert.throws(
    () => prepareState(host, state, { nothing: { native: "no.such" } }),
    /the replacement modules did not register \(error\)/,
  );
  const r = host.runSetup(state, b(preloadSource({ nothing: { native: "no.such" } })), b("=t"));
  assert.equal(r.kind, "error");
  assert.match(
    String(
      (r as { message: Uint8Array }).message.length
        ? new TextDecoder().decode((r as { message: Uint8Array }).message)
        : "",
    ),
    /the VM has no compiled module "no\.such" \(replacement module "nothing"\)/,
  );
});

test("runSetup passes the table H and run does not", async () => {
  const { host } = await bound();
  const state = host.createState("world");
  const chunk = b(
    `return select("#", ...), type((...)), type((...) and (...).native), type((...) and (...).host)`,
  );
  assert.deepEqual(plain(ok(host.run(state, chunk, b("=t")))), [0, "nil", "nil", "nil"]);
  assert.deepEqual(plain(ok(host.runSetup(state, chunk, b("=t")))), [1, "table", "table", "table"]);
  // the registering chunk needs H: through run it fails, as the Lua error for indexing nil
  const r = host.run(state, b(preloadSource(MODULES)), b("=t"));
  assert.equal(r.kind, "error");
});

test("a plain state has stock Lua only, no MUSHclient libraries and no world functions", async () => {
  const { host } = await bound();
  const full = host.createState("full");
  const lean = host.createState("plain", { plain: true });
  const probe = b(`
    local names = { "string", "table", "io", "os", "math", "debug", "package", "coroutine", "print",
      "lpeg", "rex", "bit", "bc", "sqlite3", "utils", "world", "WorldEcho", "HostEcho" }
    local t = {}
    for i, n in ipairs(names) do t[i] = n .. "=" .. type(_G[n]) end
    return table.concat(t, " ")`);
  assert.equal(
    plain(ok(host.run(lean, probe, b("=t"))))[0],
    "string=table table=table io=table os=table math=table debug=table package=table " +
      "coroutine=table print=function lpeg=nil rex=nil bit=nil bc=nil sqlite3=nil utils=nil " +
      "world=nil WorldEcho=nil HostEcho=nil",
  );
  assert.match(
    String(plain(ok(host.run(full, probe, b("=t"))))[0]),
    /lpeg=table rex=table bit=table bc=table sqlite3=table utils=table world=table WorldEcho=function HostEcho=nil$/,
  );
  // the host's start-up script ran in it too: os.setlocale refuses a locale it cannot honour
  assert.deepEqual(plain(ok(host.run(lean, b(`return os.setlocale("pt_BR")`), b("=t")))), [null]);
  // it can be set up: the modules register in it, and a plain state runs socket.core
  const r = host.runSetup(lean, b(preloadSource(MODULES)), b("=preload"));
  assert.equal(r.kind, "ok");
  assert.deepEqual(
    plain(
      ok(
        host.run(
          lean,
          b(`local s = require "socket.core" return s._VERSION, type(s.gettime())`),
          b("=t"),
        ),
      ),
    ),
    ["LuaSocket 3.1.0", "number"],
  );
  // a plain state can call a host function through its set-up chunk
  assert.deepEqual(
    plain(ok(host.run(lean, b(`return require("pinger").echo("from a plain state")`), b("=t")))),
    ["from a plain state", "host.HostEcho", "plain"],
  );
});

test("the registries accept host.<name> entries, and the default signatures include the host table", () => {
  const map = assembleRegistries([REGISTRY], SIGNATURES);
  assert.deepEqual([...map.keys()].sort(), ["host.HostEcho", "utils.UtilsEcho", "world.WorldEcho"]);
  // an entry with no signature is refused as ever
  assert.throws(
    () =>
      assembleRegistries(
        [REGISTRY],
        SIGNATURES.filter((s) => s.table !== "host"),
      ),
    /host\.HostEcho \(test\) has no signature/,
  );
  // the default binding adds the private functions (the thread operations) to MUSHclient's, in table "host"
  assert.ok(HOST_SIGNATURES.length > 0);
  assert.ok(HOST_SIGNATURES.every((s) => s.table === "host"));
});
