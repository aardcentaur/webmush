// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// A missing function exists, raises a Lua error that
// names it, and is counted; a stub returns its fixed value and is logged
// the first time.

import assert from "node:assert/strict";
import { test } from "node:test";
import { b, boundHost, ok, plain, t } from "./testing.test.ts";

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

test("a stub returns its fixed value and is logged the first time", async () => {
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
