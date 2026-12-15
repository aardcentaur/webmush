// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The core as world functions and the page-facing code use it: calling a
// script function as a plugin callback, the current owner, the end of a
// task, the session's facts, connecting and disconnecting, tabs and the
// decoder's settings, closing a connected world, and some of MUSHclient's
// smaller rules (result codes, recompiling, kept wildcards, trimming).

import assert from "node:assert/strict";
import { test } from "node:test";
import { bufferTexts, harness, PLAIN, str } from "./testing.test.ts";
import { cTrim } from "./text.ts";

const enc = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0));
const calls = (trace: readonly string[]): string[] => trace.filter((t) => t.startsWith("call"));

// ------------------------------------------------------------------ callFunction

test("callFunction: a Lua error is told and noted, and a failed callback is not called again", () => {
  const h = harness({
    world(core) {
      core.model.options.setNumber("script_errors_to_output_window", 1);
      core.model.options.setAlpha("name", "W");
    },
    plugins: [
      {
        id: "p",
        name: "P",
        setup: (_c, _p, s) =>
          s.define("p", "OnPluginLineReceived", () => ({
            kind: "error",
            message: "boom",
            traceback: null,
          })),
      },
    ],
  });
  h.take();
  let outcome = "";
  h.core.submit({
    kind: "page",
    run: () => (outcome = h.core.callFunction("p", "OnPluginLineReceived", [enc("x")]).kind),
  });
  h.loop.run();
  assert.equal(outcome, "error");
  const trace = h.take();
  assert.ok(trace.includes("notice scriptError p callback OnPluginLineReceived"), trace.join("\n"));
  const lines = bufferTexts(h.core);
  for (const want of [
    "Run-time error",
    "Plugin: P (called from world: W)",
    "Function/Sub: OnPluginLineReceived called by callback",
    'Reason: processing callback "OnPluginLineReceived"',
    "boom",
  ])
    assert.ok(lines.includes(want), `${want} in ${JSON.stringify(lines)}`);
  // The callback failed: a MUD line no longer reaches it.
  h.mud("a line\n");
  assert.deepEqual(calls(h.take()), []);
});

test("callFunction: a stop is told; stop-and-disable switches the plugin off; missing does nothing", () => {
  const h = harness({
    plugins: [
      {
        id: "p",
        setup(_c, _p, s) {
          s.define("p", "stop", () => ({ kind: "stopped", disable: false }));
          s.define("p", "stopAndDisable", () => ({ kind: "stopped", disable: true }));
        },
      },
    ],
  });
  h.take();
  const kinds: string[] = [];
  h.core.submit({
    kind: "page",
    run: () => {
      kinds.push(h.core.callFunction("p", "stop", []).kind);
      assert.equal(h.core.model.plugin("p")?.enabled, true);
      kinds.push(h.core.callFunction("p", "nothing", []).kind);
      kinds.push(h.core.callFunction("p", "stopAndDisable", []).kind);
    },
  });
  h.loop.run();
  assert.deepEqual(kinds, ["stopped", "missing", "stopped"]);
  assert.equal(h.core.model.plugin("p")?.enabled, false);
  assert.deepEqual(
    h.take().filter((t) => t.startsWith("notice")),
    [
      "notice stopped p callback stop",
      "notice stopped p callback stopAndDisable",
      "notice disabled p callback stopAndDisable",
    ],
  );
});

test("callFunction: the module dying abandons the task at once, or recovers at once outside a task", () => {
  const h = harness({
    plugins: [{ id: "p", setup: (_c, _p, s) => s.define("p", "f", () => h.scripts.die()) }],
  });
  h.take();
  let after = false;
  h.core.submit({
    kind: "page",
    run: () => {
      h.core.callFunction("p", "f", []);
      after = true;
    },
  });
  h.loop.run();
  assert.equal(after, false);
  assert.ok(h.take().includes("rebuild"));

  const g = harness({
    plugins: [{ id: "p", setup: (_c, _p, s) => s.define("p", "f", () => g.scripts.die()) }],
  });
  g.take();
  assert.equal(g.core.callFunction("p", "f", []).kind, "died");
  assert.ok(g.take().includes("rebuild"));
  // Recovery is done: the core is not left mid-call.
  assert.equal(g.core.currentOwner, null);
  assert.equal(g.core.facts.executionDepth, 0);
});

// ------------------------------------------------------------------ the current owner

test("runAs nests and restores the owner, also when the body throws; scripts see their owner", () => {
  const h = harness({
    plugins: [
      {
        id: "p",
        setup: (core, _p, s) => s.define("p", "who", () => [enc(String(core.currentOwner))]),
      },
    ],
  });
  const c = h.core;
  assert.equal(c.currentOwner, null);
  c.runAs("a", () => {
    assert.equal(c.currentOwner, "a");
    c.runAs("b", () => assert.equal(c.currentOwner, "b"));
    assert.equal(c.currentOwner, "a");
    assert.throws(() =>
      c.runAs(null, () => {
        throw new Error("x");
      }),
    );
    assert.equal(c.currentOwner, "a");
  });
  assert.equal(c.currentOwner, null);
  const r = c.callFunction("p", "who", []);
  assert.equal(r.kind === "ok" ? str(r.values[0]) : "", "p");
});

test("BroadcastPlugin names the owner run with runAs as the caller, and skips it", () => {
  const h = harness({
    plugins: ["a", "b"].map((id) => ({
      id,
      setup: (_c, _p, s) =>
        s.define(id, "OnPluginBroadcast", ({ args }) => {
          h.trace.push(`${id} heard ${str(args[1])}`);
        }),
    })),
  });
  h.take();
  assert.equal(
    h.core.runAs("a", () => h.core.broadcastPlugin(1, "hi")),
    1,
  );
  assert.deepEqual(
    h.take().filter((t) => t.includes("heard")),
    ["b heard a"],
  );
});

// ------------------------------------------------------------------ end of task

test("end-of-task listeners: in order, once per task, after errors and deaths, never re-entered", () => {
  const h = harness({
    plugins: [
      {
        id: "p",
        setup(_c, _p, s) {
          s.define("p", "bad", () => ({ kind: "error", message: "x", traceback: null }));
          s.define("p", "die", () => h.scripts.die());
        },
      },
    ],
  });
  const seen: string[] = [];
  h.core.onTaskEnd(() => seen.push("first"));
  const remove = h.core.onTaskEnd(() => {
    seen.push("second");
    // Work a listener causes does not call the listeners again.
    h.core.note("from a listener", PLAIN);
  });
  h.core.submit({ kind: "page", run: () => void h.core.callFunction("p", "bad", []) });
  h.loop.run();
  assert.deepEqual(seen, ["first", "second"]);
  h.core.submit({ kind: "page", run: () => void h.core.callFunction("p", "die", []) });
  h.loop.run();
  assert.deepEqual(seen, ["first", "second", "first", "second"]);
  remove();
  h.mud("x\n");
  assert.deepEqual(seen.slice(4), ["first"]);
});

// ------------------------------------------------------------------ facts

test("facts: bytes and lines each way, counts reset by a new connection, the queue, recent lines", () => {
  const h = harness();
  h.mud("one\ntwo\n");
  h.type("look");
  const f = h.core.facts;
  assert.equal(f.bytesReceived, 8);
  assert.equal(f.bytesSent, 6);
  assert.equal(f.linesReceived, 2);
  assert.equal(f.newlinesReceived, 2);
  assert.equal(f.linesSent, 1);
  assert.equal(f.lastCommandSent, "look\r\n");
  assert.deepEqual(f.recentLines, ["one", "two"]);
  h.core.model.options.setNumber("speed_walk_delay", 1000);
  h.core.queue("n", false);
  h.core.queue("e", false);
  assert.deepEqual(h.core.facts.queue, ["n", "e"]);
  h.core.discardQueue();
  h.core.submit({ kind: "disconnected" });
  h.core.submit({ kind: "connected" });
  h.loop.run();
  // Per connection: reset; for the session: kept.
  assert.equal(h.core.facts.linesSent, 0);
  assert.equal(h.core.facts.linesReceived, 0);
  assert.equal(h.core.facts.lastCommandSent, "");
  assert.deepEqual(h.core.facts.recentLines, []);
  assert.equal(h.core.facts.bytesReceived, 8);
  assert.equal(h.core.facts.bytesSent, 6);
});

test("facts: execution depth, connect time and duration, simulating", () => {
  const h = harness({
    world(core) {
      core.model.options.setAlpha("script_prefix", "/");
      core.model.options.setNumber("enable_scripts", 1);
    },
  });
  const depths: number[] = [];
  h.scripts.onChunk(null, () => {
    depths.push(h.core.facts.executionDepth);
    h.core.simulate("x\n");
  });
  h.core.model.triggers.add({ name: "t", match: "x", script: "t" });
  h.scripts.define(null, "t", () => void depths.push(h.core.facts.simulating ? 1 : 0));
  h.type("/anything");
  assert.deepEqual(depths, [1, 1]);
  assert.equal(h.core.facts.executionDepth, 0);
  assert.equal(h.core.facts.connectTime, h.clock.time);
  h.loop.advance(5000, 1000);
  assert.equal(h.core.facts.connectDuration, 5);
  h.core.disconnect();
  assert.equal(h.core.facts.connectDuration, 0);
});

test("facts: trigger and alias evaluations and matches, timers fired", () => {
  const h = harness({
    world(core) {
      core.model.triggers.add({ name: "a", match: "a*", send_to: 2, send: "" });
      core.model.triggers.add({ name: "b", match: "b*", send_to: 2, send: "" });
      core.model.aliases.add({ name: "x", match: "x", send_to: 2, send: "y" });
    },
  });
  h.mud("bbb\n");
  h.type("x");
  h.type("z");
  const f = h.core.facts;
  assert.equal(f.triggersEvaluated, 2);
  assert.equal(f.triggersMatched, 1);
  assert.equal(f.triggersMatchedThisConnection, 1);
  assert.equal(f.aliasesEvaluated, 2);
  assert.equal(f.aliasesMatched, 1);
});

test("note colours: RGB mode set by a script is honoured by the core's own notes", () => {
  const h = harness({
    world(core) {
      core.model.options.setNumber("show_connect_disconnect", 1);
    },
  });
  h.core.setNoteColours({ inRgb: true, fore: 0x123456, back: 0x654321, style: 1 });
  assert.deepEqual(h.core.facts.noteColours, {
    inRgb: true,
    fore: 0x123456,
    back: 0x654321,
    style: 1,
  });
  h.core.submit({ kind: "disconnected" });
  h.loop.run();
  let found = false;
  for (let i = 1; i <= h.core.buffer.count(); i++) {
    const line = h.core.buffer.line(i);
    if (line?.text.startsWith("--- Received")) {
      found = true;
      assert.equal(line.runs[0]?.fore, 0x123456);
      assert.equal(line.runs[0]?.back, 0x654321);
      assert.equal((line.runs[0]?.flags ?? 0) & 1, 1);
    }
  }
  assert.ok(found);
  // Back to the option's custom colour.
  h.core.setNoteColours({ inRgb: false });
  const c = h.core.model.options.num("note_text_colour");
  assert.equal(h.core.facts.noteStyle.fore, h.core.model.customText[c]);
});

// ------------------------------------------------------------------ connecting

test("connect and disconnect are requests to the wire; Disconnect runs its callbacks at once", () => {
  const h = harness({
    connect: false,
    plugins: [{ id: "p", setup: (_c, _p, s) => s.define("p", "OnPluginDisconnect", () => {}) }],
  });
  h.take();
  assert.equal(h.core.disconnect(), 30002);
  assert.equal(h.core.connect(), 0);
  assert.equal(h.core.facts.connecting, true);
  assert.equal(h.core.connect(), 30001);
  assert.deepEqual(h.take(), ["connect"]);
  h.core.submit({ kind: "connected" });
  h.loop.run();
  assert.equal(h.core.connected, true);
  assert.equal(h.core.facts.connecting, false);
  h.take();
  assert.equal(h.core.disconnect(), 0);
  const trace = h.take();
  assert.deepEqual(trace.slice(0, 2), ["disconnect", "call p OnPluginDisconnect()"]);
  // The wire's own event afterwards changes nothing.
  h.core.submit({ kind: "disconnected" });
  h.loop.run();
  assert.deepEqual(calls(h.take()), []);
  // A connection that could not be made: back to closed, no callbacks.
  h.core.submit({ kind: "connect" });
  h.core.submit({ kind: "disconnected" });
  h.loop.run();
  assert.deepEqual(calls(h.take()), []);
  assert.equal(h.core.facts.connecting, false);
  assert.equal(h.core.connect(), 0);
});

test("closing a connected world shuts the wire without the disconnect callbacks", () => {
  const h = harness({
    world(core) {
      core.model.options.setAlpha("on_world_disconnect", "gone");
      core.model.options.setNumber("enable_scripts", 1);
    },
    plugins: [
      {
        id: "p",
        setup(_c, _p, s) {
          s.define("p", "OnPluginDisconnect", () => {});
          s.define("p", "OnPluginClose", () => {});
        },
      },
    ],
  });
  h.scripts.define(null, "gone", () => {});
  h.take();
  h.core.submit({ kind: "close" });
  h.core.submit({ kind: "disconnected" });
  h.core.submit({ kind: "data", bytes: enc("late\n") });
  h.loop.run();
  const trace = h.take();
  assert.ok(trace.includes("disconnect"));
  assert.deepEqual(calls(trace), ["call p OnPluginClose()"]);
  assert.equal(h.core.connected, false);
  assert.ok(!bufferTexts(h.core).some((l) => l.startsWith("--- Disconnected")));
});

// ------------------------------------------------------------------ tabs and the decoder

test("tabs pass through the decoder and expand from the start of the wrapped screen line", () => {
  const h = harness({
    world(core) {
      core.model.options.setNumber("wrap_column", 20);
    },
  });
  assert.equal(h.decoders[0]?.settings.tabs, "pass");
  h.mud("abcdefghijklmnopqrstuvw\tx\n");
  assert.deepEqual(bufferTexts(h.core).slice(-3, -1), ["abcdefghijklmnopqrst", "uvw     x"]);
  // At or past the wrap column a tab only starts a new screen line.
  h.mud("abcdefghijklmnopqrst\ty\n");
  assert.deepEqual(bufferTexts(h.core).slice(-3, -1), ["abcdefghijklmnopqrst", "y"]);
});

test("a world option that is a decoder setting is passed on while connected", () => {
  const h = harness();
  const d = h.decoders[0];
  assert.equal(d?.settings.naws, false);
  h.core.model.options.setNumber("naws", 1);
  assert.equal(d?.settings.naws, true);
  h.core.model.options.setNumber("wrap_column", 100);
  assert.equal(d?.settings.wrapColumn, 100);
  h.core.model.options.setNumber("utf_8", 1);
  assert.equal(d?.settings.utf8, true);
});

// ------------------------------------------------------------------ smaller rules

test("SaveState while saving is refused with 30038 (could not save state)", () => {
  const codes: number[] = [];
  const h = harness({
    plugins: [
      {
        id: "p",
        saveState: true,
        setup: (core, _p, s) =>
          s.define("p", "OnPluginSaveState", () => void codes.push(core.saveState("p"))),
      },
    ],
  });
  assert.equal(h.core.saveState("p"), 0);
  assert.deepEqual(codes, [30038]);
});

test("only a change naming the pattern's fields compiles it again (SetTriggerOption)", () => {
  const h = harness({
    world(core) {
      core.model.triggers.add({ name: "slow", match: "^(a+)+$", regexp: true, script: "f" });
    },
  });
  h.scripts.define(null, "f", () => {});
  h.mud("a".repeat(26) + "!\n");
  const t = h.core.model.triggers.get("slow");
  assert.equal(t?.regex, null);
  assert.ok((t?.executionError ?? 0) < 0);
  assert.equal(t?.matchAttempts, 1);
  // Another field: the failure stays.
  h.core.model.triggers.update("slow", { enabled: true, sequence: 50 });
  assert.equal(h.core.model.triggers.get("slow")?.regex, null);
  // The same match text set again: compiled again, failure and counts cleared.
  h.core.model.triggers.update("slow", { match: "^(a+)+$" });
  const again = h.core.model.triggers.get("slow");
  assert.notEqual(again?.regex, null);
  assert.equal(again?.executionError, 0);
  assert.equal(again?.matchAttempts, 0);
});

test("a repeating trigger: the script sees the line's last match, the kept wildcards its first", () => {
  const seen: string[] = [];
  const h = harness({
    world(core) {
      core.model.triggers.add({
        name: "r",
        match: "(\\d)",
        regexp: true,
        repeat: true,
        custom_colour: 2,
        script: "f",
      });
    },
  });
  h.scripts.define(null, "f", ({ args }) => {
    const w = args[2];
    if (w !== null && typeof w === "object" && !(w instanceof Uint8Array) && w.kind === "table") {
      seen.push(str(w.array[0]));
    }
  });
  h.mud("1 2 3\n");
  assert.deepEqual(seen, ["3"]);
  const t = h.core.model.triggers.get("r");
  assert.equal(t?.lastMatch?.subject.slice(t.lastMatch.offsets[2], t.lastMatch.offsets[3]), "3");
  assert.equal(t?.kept?.subject.slice(t.kept.offsets[2], t.kept.offsets[3]), "1");
});

test("an alias's kept wildcards are emptied by a failed match; its pattern keeps the last match", () => {
  const h = harness({
    world(core) {
      core.model.aliases.add({ name: "a", match: "go *", send_to: 2, send: "%1" });
    },
  });
  h.type("go north");
  const a = h.core.model.aliases.get("a");
  assert.notEqual(a?.kept, null);
  h.type("look");
  assert.equal(h.core.model.aliases.get("a")?.kept, null);
  assert.notEqual(h.core.model.aliases.get("a")?.lastMatch, null);
  assert.equal(h.core.model.aliases.get("a")?.matchAttempts, 2);
});

test("names are trimmed of C white space only: byte 0xA0 stays", () => {
  assert.equal(cTrim(" \t\xa0x\xa0\r\n"), "\xa0x\xa0");
  const h = harness();
  h.core.model.variables.set("\xa0v", "1");
  assert.equal(h.core.model.variables.get("v"), undefined);
  assert.equal(h.core.model.variables.get(" \xa0v "), "1");
  assert.equal(h.core.model.options.getNumber(" wrap_column\xa0"), null);
  assert.equal(h.core.model.options.getNumber(" wrap_column "), 80);
});

// ------------------------------------------------------------------ wrapping at the window's width

const autoWrapWorld = (on: boolean) => ({
  world(core: { model: { options: { setNumber(n: string, v: number): unknown } } }) {
    core.model.options.setNumber("wrap_column", 80);
    core.model.options.setNumber("auto_wrap_window_width", on ? 1 : 0);
  },
});

test("auto wrap from the world file: a size reported before the world opens applies once it is open", () => {
  const h = harness({ ...autoWrapWorld(true), start: false, connect: false });
  h.core.setWindowSize(120, 40);
  h.core.submit({ kind: "start" });
  h.loop.run();
  const o = h.core.model.options;
  assert.equal(o.getNumber("wrap_column"), 120);
  // the world file's own value stays the loaded one
  assert.equal(o.valueOf("wrap_column", "loaded"), 80);
});

test("auto wrap from the world file: a size reported after the world opens applies at once", () => {
  const h = harness({ ...autoWrapWorld(true), connect: false });
  const o = h.core.model.options;
  assert.equal(o.getNumber("wrap_column"), 80);
  h.core.setWindowSize(130, 40);
  assert.equal(o.getNumber("wrap_column"), 130);
  h.core.setWindowSize(5, 40);
  assert.equal(o.getNumber("wrap_column"), 20);
  h.core.setWindowSize(900, 40);
  assert.equal(o.getNumber("wrap_column"), 500);
});

test("SetOption of auto wrap changes no column until the next size; turned off, the column stays", () => {
  const h = harness({ ...autoWrapWorld(false), connect: false });
  const o = h.core.model.options;
  h.core.setWindowSize(120, 40);
  assert.equal(o.getNumber("wrap_column"), 80);
  o.setNumber("auto_wrap_window_width", 1);
  assert.equal(o.getNumber("wrap_column"), 80);
  h.core.setWindowSize(121, 40);
  assert.equal(o.getNumber("wrap_column"), 121);
  o.setNumber("auto_wrap_window_width", 0);
  assert.equal(o.getNumber("wrap_column"), 121);
  h.core.setWindowSize(90, 40);
  assert.equal(o.getNumber("wrap_column"), 121);
});

test("auto wrap after the world is loaded again (a new module): the last size applies", () => {
  const h = harness({ ...autoWrapWorld(true), connect: false });
  h.core.setWindowSize(110, 40);
  assert.equal(h.core.model.options.getNumber("wrap_column"), 110);
  h.core.restored(null);
  h.loop.run();
  assert.equal(h.core.model.options.getNumber("wrap_column"), 110);
});
