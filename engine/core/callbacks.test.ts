// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Plugin callbacks: how each kind is dispatched across plugins, and what
// their return values do.

import assert from "node:assert/strict";
import { test } from "node:test";
import { PLUGIN_CALLBACKS } from "./callbacks.ts";
import { bufferTexts, harness, str } from "./testing.test.ts";

const enc = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0));

test("OnPluginTelnetRequest stops at the first plugin that agrees; agreement is followed by SENT_DO", () => {
  const h = harness({
    plugins: ["a", "b", "c"].map((id) => ({
      id,
      setup: (_c: unknown, _p: unknown, s: import("./testing.test.ts").StandInScripts) =>
        s.define(id, "OnPluginTelnetRequest", ({ args }) => [id !== "a" && args[0] === 201]),
    })),
  });
  h.take();
  h.mud("\xff\xfb\xc9");
  const trace = h.take();
  assert.deepEqual(
    trace.filter((t) => t.startsWith("call") || t.startsWith("mud")),
    [
      'call a OnPluginTelnetRequest(201, "WILL")',
      'call b OnPluginTelnetRequest(201, "WILL")',
      'mud "\xff\xfd\xc9"',
      'call a OnPluginTelnetRequest(201, "SENT_DO")',
      'call b OnPluginTelnetRequest(201, "SENT_DO")',
      'call c OnPluginTelnetRequest(201, "SENT_DO")',
    ],
  );
});

test("a subnegotiation of option 102 goes to OnPluginTelnetOption (cut at a zero byte), then OnPluginTelnetSubnegotiation", () => {
  const h = harness({
    plugins: [
      {
        id: "p",
        setup(_c, _p, s) {
          s.define("p", "OnPluginTelnetOption", () => {});
          s.define("p", "OnPluginTelnetSubnegotiation", () => {});
        },
      },
    ],
  });
  h.take();
  h.mud("\xff\xfa\x66ab\0cd\xff\xf0");
  assert.deepEqual(
    h.take().filter((t) => t.startsWith("call")),
    [
      'call p OnPluginTelnetOption("ab")',
      'call p OnPluginTelnetSubnegotiation(102, "ab\\u0000cd")',
    ],
  );
});

test("OnPluginPacketReceived passes the packet down the plugins; an empty result discards it", () => {
  const h = harness({
    plugins: [
      {
        id: "a",
        setup: (_c, _p, s) =>
          s.define("a", "OnPluginPacketReceived", ({ args }) => [enc(str(args[0]).toUpperCase())]),
      },
      {
        id: "b",
        setup: (_c, _p, s) =>
          s.define("b", "OnPluginPacketReceived", ({ args }) => [
            enc(str(args[0]).startsWith("DROP") ? "" : str(args[0]) + "!"),
          ]),
      },
    ],
  });
  h.mud("hello\n");
  h.mud("drop me\n");
  const texts = bufferTexts(h.core);
  assert.ok(texts.includes("HELLO"));
  assert.ok(texts.includes("!"), "the line ending was a packet of its own after the change");
  assert.ok(!texts.some((t) => t.includes("DROP")));
});

test("a callback that raises an error is never called again for that plugin", () => {
  const h = harness({
    plugins: [
      {
        id: "p",
        setup: (_c, _p, s) =>
          s.define("p", "OnPluginLineReceived", () => ({
            kind: "error",
            message: "oops",
            traceback: null,
          })),
      },
    ],
  });
  h.take();
  h.mud("one\ntwo\n");
  const trace = h.take();
  assert.equal(trace.filter((t) => t.startsWith("call p OnPluginLineReceived")).length, 1);
  assert.deepEqual(
    trace.filter((t) => t.startsWith("notice")),
    ["notice scriptError p callback OnPluginLineReceived"],
  );
});

test("BroadcastPlugin reaches every other enabled plugin that has OnPluginBroadcast and counts them", () => {
  let count = -1;
  const h = harness({
    plugins: [
      {
        id: "caller",
        setup(core, p, s) {
          p.aliases.add({ name: "b", match: "bc", script: "go" });
          s.define("caller", "go", () => {
            count = core.broadcastPlugin(7, "hi");
          });
          s.define("caller", "OnPluginBroadcast", () => {});
        },
      },
      { id: "x", name: "X", setup: (_c, _p, s) => s.define("x", "OnPluginBroadcast", () => {}) },
      { id: "y" },
    ],
  });
  h.take();
  h.type("bc");
  assert.equal(count, 1);
  assert.ok(h.take().includes('call x OnPluginBroadcast(7, "caller", "caller", "hi")'));
});

test("a disabled plugin gets no callbacks; EnablePlugin calls OnPluginEnable and OnPluginDisable", () => {
  const h = harness({
    plugins: [
      {
        id: "p",
        setup(_c, _p, s) {
          for (const name of ["OnPluginLineReceived", "OnPluginEnable", "OnPluginDisable"]) {
            s.define("p", name, () => {});
          }
        },
      },
    ],
  });
  h.take();
  h.core.submit({ kind: "page", run: () => h.core.enablePlugin("p", false) });
  h.loop.run();
  h.mud("x\n");
  h.core.submit({ kind: "page", run: () => h.core.enablePlugin("p", true) });
  h.loop.run();
  assert.deepEqual(
    h.take().filter((t) => t.startsWith("call")),
    ["call p OnPluginDisable()", "call p OnPluginEnable()"],
  );
});

test("OnPluginPartialLine hears the open line at the end of each piece of data and at each line ending", () => {
  const h = harness({
    plugins: [{ id: "p", setup: (_c, _p, s) => s.define("p", "OnPluginPartialLine", () => {}) }],
  });
  h.scripts.quiet.delete("OnPluginPartialLine");
  h.take();
  h.mud("pro");
  h.mud("mpt\n");
  assert.deepEqual(
    h.take().filter((t) => t.startsWith("call")),
    [
      'call p OnPluginPartialLine("pro")',
      'call p OnPluginPartialLine("prompt")',
      // The data ended on a new, empty line: that changed too, as in MUSHclient.
      'call p OnPluginPartialLine("")',
    ],
  );
});

test("IAC GA calls OnPlugin_IAC_GA, and ends the line only when the world converts it", () => {
  for (const convert of [false, true]) {
    const h = harness({
      world(core) {
        core.model.options.setNumber("convert_ga_to_newline", convert ? 1 : 0);
        core.model.triggers.add({ name: "p", match: "> ", script: "f" });
      },
      plugins: [{ id: "p", setup: (_c, _p, s) => s.define("p", "OnPlugin_IAC_GA", () => {}) }],
    });
    h.scripts.define(null, "f", () => {});
    h.take();
    h.mud("> \xff\xf9");
    const calls = h.take().filter((t) => t.startsWith("call"));
    assert.deepEqual(
      calls,
      convert
        ? ["call p OnPlugin_IAC_GA()", 'call world f("p", "> ", {…}, {…})']
        : ["call p OnPlugin_IAC_GA()"],
    );
  }
});

test("the callback table names every callback once, each with a dispatch kind", () => {
  const names = PLUGIN_CALLBACKS.map((c) => c.name);
  assert.equal(new Set(names).size, names.length);
  assert.ok(names.includes("OnPluginLineReceived") && names.includes("OnPluginTelnetRequest"));
});

test("OnPluginCommandSelectionChanged goes to every plugin, is not re-entered, and its value is ignored", () => {
  let core: { pageEvent(event: "commandSelectionChanged"): void } | null = null;
  const h = harness({
    plugins: ["a", "b"].map((id) => ({
      id,
      setup: (c: unknown, _p: unknown, s: import("./testing.test.ts").StandInScripts) => {
        core = c as typeof core;
        s.define(id, "OnPluginCommandSelectionChanged", () => {
          // A caret change reported while the callback runs starts no nested call.
          core?.pageEvent("commandSelectionChanged");
          return [false];
        });
      },
    })),
  });
  h.take();
  const event = (): void => {
    h.core.submit({ kind: "page", run: () => h.core.pageEvent("commandSelectionChanged") });
    h.loop.run();
  };
  event();
  event();
  const calls = h.take().filter((t) => t.startsWith("call"));
  assert.deepEqual(calls, [
    "call a OnPluginCommandSelectionChanged()",
    "call b OnPluginCommandSelectionChanged()",
    "call a OnPluginCommandSelectionChanged()",
    "call b OnPluginCommandSelectionChanged()",
  ]);
});
