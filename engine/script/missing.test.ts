// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// A missing function exists, raises a Lua error that
// names it, and is counted; a stub returns its recorded value and is logged
// the first time.

import assert from "node:assert/strict";
import { test } from "node:test";
import { b, boundHost, ok, plain, t } from "./testing.test.ts";
import { WORLD_AARDWOLF_ONLY } from "./world-table.ts";
import { FUNCTION_ARGUMENTS, functionArguments } from "./functions/utilities-tables.ts";

test("a missing function exists, raises the named error, and is counted", async () => {
  const { host, binding, log } = await boundHost([]);
  const s = host.createState("world");
  // `if WindowCreate then` behaves as on MUSHclient
  assert.deepEqual(
    plain(ok(host.run(s, b(`return type(WindowCreate), type(utils.msgbox)`), b("=m")))),
    ["function", "function"],
  );
  const r = host.run(s, b(`WindowShow("w", true)`), b("=m"));
  assert.equal(r.kind, "error");
  assert.equal(
    t((r as { message: Uint8Array }).message),
    "m:1: WindowShow is not implemented in WebMUSH yet",
  );
  for (let i = 0; i < 4; i++) {
    host.run(s, b(`pcall(WindowShow, "w", true) pcall(utils.msgbox, "x")`), b("=m"));
  }
  assert.deepEqual([...binding.missingCalls()].sort(), [
    ["WindowShow", 5],
    ["utils.msgbox", 4],
  ]);
  // logged once per function, with the count so far
  assert.deepEqual(
    log.filter((e) => e.kind === "missing").map((e) => e.name),
    ["WindowShow", "utils.msgbox"],
  );
  assert.equal(binding.status("world.WindowShow"), "missing");
});

test("a function only the Aardwolf build has is absent unless built, and never counted", async () => {
  // no registries: the two that only the static registry stubs read as nil, in every place
  // a script can look; RestoreAccelerator and the six command-window functions, built per
  // session, are present (and raise here, with no session registry)
  const { host, binding } = await boundHost([]);
  const s = host.createState("world");
  const names = WORLD_AARDWOLF_ONLY.map((n) => n.replace("world.", ""));
  const perSession = [
    "RestoreAccelerator",
    "GetCommandCursorPosition",
    "GetCommandCursorLine",
    "GetCommandLineStarts",
    "SetCommandWindowWidth",
    "GetCommandWindowDesiredHeight",
    "SetCommandWindowAutoResizeSuppressed",
  ];
  const absent = names.filter((n) => !perSession.includes(n));
  assert.deepEqual(absent.sort(), ["BufferedRepaint", "SetBufferedRepaintPaused"]);
  const list = `{${absent.map((n) => JSON.stringify(n)).join(",")}}`;
  const r = ok(
    host.run(
      s,
      b(`local found = {}
for _, n in ipairs(${list}) do
  if _G[n] ~= nil or rawget(_G, n) ~= nil or world[n] ~= nil or rawget(world, n) ~= nil
    or package.loaded.world[n] ~= nil or getfenv(0)[n] ~= nil then
    found[#found + 1] = n
  end
end
-- an existence test as a plugin written for both builds writes it
local on = true
for _, n in ipairs { "GetCommandWindowDesiredHeight", "SetCommandWindowWidth",
  "SetCommandWindowAutoResizeSuppressed", "GetCommandCursorPosition",
  "GetCommandCursorLine", "GetCommandLineStarts" } do
  if type (_G [n]) ~= "function" then on = false end
end
local layout = on and "floating input bar" or "notice, feature off"
-- stock functions stay, including the one the command window plugin uses beside them
return table.concat (found, " "), layout, BufferedRepaint == nil, type (RestoreAccelerator),
  type (SetCommandWindowHeight), type (world.SetCommandWindowHeight)`),
      b("=absent"),
    ),
  );
  assert.deepEqual(plain(r), ["", "floating input bar", true, "function", "function", "function"]);
  // MUSHclient 5.07's function list names none of the nine. Where scripts have the six
  // command-window functions, utils.functionlist and utils.functionargs name those six too.
  for (const n of names) assert.ok(!FUNCTION_ARGUMENTS.some(([f]) => f === n), n);
  const listed = names.filter((n) => functionArguments(true).some(([f]) => f === n));
  assert.deepEqual(listed.sort(), perSession.filter((n) => n !== "RestoreAccelerator").sort());
  // calling one is Lua's own error for calling nil, and is not counted as a missing function
  const call = host.run(s, b(`BufferedRepaint()`), b("=m"));
  assert.equal(call.kind, "error");
  assert.equal(
    t((call as { message: Uint8Array }).message),
    "m:1: attempt to call global 'BufferedRepaint' (a nil value)",
  );
  assert.deepEqual([...binding.missingCalls()], []);
  // a stock function that is not built stays present and raising, and is counted
  const stock = host.run(s, b(`SetCommandWindowHeight (0)`), b("=m"));
  assert.equal(
    t((stock as { message: Uint8Array }).message),
    "m:1: SetCommandWindowHeight is not implemented in WebMUSH yet",
  );
  assert.deepEqual([...binding.missingCalls()], [["SetCommandWindowHeight", 1]]);
  for (const n of absent) assert.equal(binding.status(`world.${n}` as "world.x"), "missing", n);
  assert.deepEqual([...binding.absent].sort(), absent.map((n) => `world.${n}`).sort());
  // with the test registry (which stubs BufferedRepaint): a stubbed one is present
  const built = await boundHost();
  const s2 = built.host.createState("world");
  assert.deepEqual(
    plain(
      ok(
        built.host.run(
          s2,
          b(
            `return type (BufferedRepaint), type (world.BufferedRepaint), type (GetCommandLineStarts)`,
          ),
          b("=b"),
        ),
      ),
    ),
    ["function", "function", "function"],
  );
  assert.equal(built.binding.absent.has("world.BufferedRepaint"), false);
  assert.equal(built.binding.absent.has("world.GetCommandLineStarts"), false);
  // a registry that builds one makes it present and called
  const withOne = await boundHost([
    {
      owner: "t",
      functions: { "world.SetBufferedRepaintPaused": { status: "done", implementation: () => 0 } },
    },
  ]);
  const s3 = withOne.host.createState("world");
  assert.deepEqual(
    plain(ok(withOne.host.run(s3, b(`return SetBufferedRepaintPaused (true)`), b("=r")))),
    [0],
  );
  assert.equal(withOne.binding.absent.has("world.SetBufferedRepaintPaused"), false);
});

test("a stub returns its recorded value and is logged the first time", async () => {
  const { host, binding, log } = await boundHost();
  const s = host.createState("world");
  assert.deepEqual(
    plain(ok(host.run(s, b(`return Activate(), Activate(), Activate()`), b("=s")))),
    [0, 0, 0],
  );
  assert.deepEqual(
    log.filter((e) => e.kind === "stubbed"),
    [
      {
        kind: "stubbed",
        name: "Activate",
        reason: "a browser cannot bring the application to the front",
      },
    ],
  );
  assert.equal(binding.status("world.Activate"), "stubbed");
  assert.equal(binding.status("world.WindowCreate"), "done");
  assert.equal(binding.status("utils.md5" as "utils.x"), undefined, "C in the module, not bound");
});

test("the C utils functions stay as they were", async () => {
  const { host } = await boundHost([]);
  const s = host.createState("world");
  assert.deepEqual(
    plain(ok(host.run(s, b(`return utils.tohex("AB"), utils.md5("") ~= nil`), b("=u")))),
    ["4142", true],
  );
});

test("registries are refused when a name is implemented twice or has no signature", async () => {
  const impl = { status: "done", implementation: () => 0 } as const;
  await assert.rejects(
    boundHost([
      { owner: "a", functions: { "world.Note": impl } },
      {
        owner: "b",
        functions: { "world.Note": impl },
      },
    ]),
    /world\.Note is implemented twice \(a, b\)/,
  );
  await assert.rejects(
    boundHost([{ owner: "a", functions: { "world.NoSuch": impl } }]),
    /world\.NoSuch \(a\) has no signature/,
  );
  await assert.rejects(
    boundHost([{ owner: "a", functions: { "utils.md5": impl } }]),
    /utils\.md5 \(a\) has no signature \(it is C in the module\)/,
  );
});

test("binding twice, or after the first state, is refused", async () => {
  const { host } = await boundHost([]);
  const { bindWorldFunctions } = await import("./binding.ts");
  assert.throws(() => bindWorldFunctions(host, { registries: [] }), /already bound/);
  const { loadVmHost } = await import("../vm-host/host.ts");
  const h2 = await loadVmHost();
  h2.createState("world");
  assert.throws(() => bindWorldFunctions(h2, { registries: [] }), /before the first state/);
});
