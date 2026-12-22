// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The order of work, scenario by scenario, each with a clock the test
// controls, a stand-in script host and the stand-in regular expressions (see
// testing.test.ts: not PCRE), compared as a trace of events.

import assert from "node:assert/strict";
import { test } from "node:test";
import { harness, PLAIN, str } from "./testing.test.ts";

const SHOW = process.env["WEBMUSH_SHOW_TRACES"] === "1";

function expectTrace(actual: string[], expected: string[]): void {
  if (SHOW) console.log(JSON.stringify(actual, null, 2));
  assert.deepEqual(actual, expected);
}

test("two lines with two triggers each that write notes and call Simulate run in MUSHclient's order", () => {
  const h = harness({
    world(core) {
      core.model.triggers.add({
        name: "first",
        match: "^line (\\d+)$",
        regexp: true,
        keep_evaluating: true,
        sequence: 10,
        send_to: 12,
        send: "chunk %1",
        script: "first",
      });
      core.model.triggers.add({
        name: "second",
        match: "^line (\\d+)$",
        regexp: true,
        sequence: 20,
        send_to: 2,
        send: "output %1",
        script: "second",
      });
      core.model.triggers.add({ name: "echo", match: "simulated *", script: "echo" });
    },
    plugins: [
      {
        id: "p1",
        setup(_core, _plugin, scripts, trace) {
          scripts.define("p1", "OnPluginLineReceived", () => [true]);
          void trace;
        },
      },
    ],
  });
  for (const name of ["first", "second"]) {
    h.scripts.define(null, name, ({ args }) => {
      const n = str(args[1]).slice(5);
      h.core.note(`${name} note ${n}`, PLAIN);
      h.core.simulate(`simulated by ${name} ${n}\n`);
      h.trace.push(`${name} returns`);
    });
  }
  h.scripts.define(null, "echo", ({ args }) => {
    h.core.note(`echo saw ${str(args[1])}`, PLAIN);
  });
  h.scripts.onChunk(null, (source) => {
    h.core.note(`send-to-script ${source}`, PLAIN);
  });
  h.take();
  h.mud("line 1\nline 2\n");
  expectTrace(h.take(), [
    // Line 1: plugins hear it, then triggers match; send-to-script runs now.
    'call p1 OnPluginLineReceived("line 1")',
    "run world [Trigger: first] chunk 1",
    "log line 1",
    // Script functions run after matching, logging and the output text.
    'call world first("first", "line 1", {…}, {…})',
    'call p1 OnPluginLineReceived("simulated by first 1")',
    "log simulated by first 1",
    'call world echo("echo", "simulated by first 1", {…}, {…})',
    "first returns",
    'call world second("second", "line 1", {…}, {…})',
    'call p1 OnPluginLineReceived("simulated by second 1")',
    "log simulated by second 1",
    'call world echo("echo", "simulated by second 1", {…}, {…})',
    "second returns",
    'call p1 OnPluginLineReceived("line 2")',
    "run world [Trigger: first] chunk 2",
    "log line 2",
    'call world first("first", "line 2", {…}, {…})',
    'call p1 OnPluginLineReceived("simulated by first 2")',
    "log simulated by first 2",
    'call world echo("echo", "simulated by first 2", {…}, {…})',
    "first returns",
    'call world second("second", "line 2", {…}, {…})',
    'call p1 OnPluginLineReceived("simulated by second 2")',
    "log simulated by second 2",
    'call world echo("echo", "simulated by second 2", {…}, {…})',
    "second returns",
    // What the page sees, in id order: the line, the send-to-script note
    // (written while matching), the send-to-output text, then the scripts'
    // notes, each simulated line, and its trigger's note.
    "finish 3 mud: line 1",
    "finish 4 note: send-to-script chunk 1",
    "finish 5 note: output 1",
    "finish 6 note: first note 1",
    "finish 7 mud: simulated by first 1",
    "finish 8 note: echo saw simulated by first 1",
    "finish 9 note: second note 1",
    "finish 10 mud: simulated by second 1",
    "finish 11 note: echo saw simulated by second 1",
    "finish 12 mud: line 2",
    "finish 13 note: send-to-script chunk 2",
    "finish 14 note: output 2",
    "finish 15 note: first note 2",
    "finish 16 mud: simulated by first 2",
    "finish 17 note: echo saw simulated by first 2",
    "finish 18 note: second note 2",
    "finish 19 mud: simulated by second 2",
    "finish 20 note: echo saw simulated by second 2",
  ]);
});

test("an error and a stop in the first of two triggers: the second still runs and the line is shown", () => {
  const h = harness({
    world(core) {
      core.model.triggers.add({
        name: "bad",
        match: "^hit$",
        regexp: true,
        keep_evaluating: true,
        sequence: 1,
        script: "bad",
      });
      core.model.triggers.add({
        name: "good",
        match: "^hit$",
        regexp: true,
        sequence: 2,
        script: "good",
      });
    },
  });
  let mode: "error" | "stop" | "stop-disable" = "error";
  h.scripts.define(null, "bad", () => {
    if (mode === "error") {
      return { kind: "error", message: '[string "Script file"]:3: boom', traceback: null };
    }
    return { kind: "stopped", disable: mode === "stop-disable" };
  });
  h.scripts.define(null, "good", () => {
    h.trace.push("good ran");
  });
  h.take();
  h.mud("hit\n");
  expectTrace(h.take(), [
    "log hit",
    'call world bad("bad", "hit", {…}, {…})',
    "notice scriptError world trigger bad",
    'call world good("good", "hit", {…}, {…})',
    "good ran",
    "finish 3 mud: hit",
  ]);
  // A function that failed is not called again; the trigger goes on firing
  // with a note each time.
  h.mud("hit\n");
  expectTrace(h.take(), [
    "log hit",
    'call world good("good", "hit", {…}, {…})',
    "good ran",
    "finish 4 mud: hit",
    'finish 5 note: Trigger function "bad" not found or had a previous error.',
  ]);

  // A stop: the second trigger still runs; the first is called again next time.
  const h2 = harness({
    world(core) {
      core.model.triggers.add({
        name: "bad",
        match: "^hit$",
        regexp: true,
        keep_evaluating: true,
        sequence: 1,
        script: "bad",
      });
      core.model.triggers.add({
        name: "good",
        match: "^hit$",
        regexp: true,
        sequence: 2,
        script: "good",
      });
    },
  });
  h2.scripts.define(null, "bad", () =>
    mode === "stop" ? { kind: "stopped", disable: false } : { kind: "stopped", disable: true },
  );
  h2.scripts.define(null, "good", () => {
    h2.trace.push("good ran");
  });
  mode = "stop";
  h2.take();
  h2.mud("hit\nhit\n");
  expectTrace(h2.take(), [
    "log hit",
    'call world bad("bad", "hit", {…}, {…})',
    "notice stopped world trigger bad",
    'call world good("good", "hit", {…}, {…})',
    "good ran",
    "log hit",
    'call world bad("bad", "hit", {…}, {…})',
    "notice stopped world trigger bad",
    'call world good("good", "hit", {…}, {…})',
    "good ran",
    "finish 3 mud: hit",
    "finish 4 mud: hit",
  ]);
  // Stop and disable: the trigger that ran is switched off.
  mode = "stop-disable";
  h2.mud("hit\nhit\n");
  expectTrace(h2.take(), [
    "log hit",
    'call world bad("bad", "hit", {…}, {…})',
    "notice stopped world trigger bad",
    "notice disabled world trigger bad",
    'call world good("good", "hit", {…}, {…})',
    "good ran",
    "log hit",
    'call world good("good", "hit", {…}, {…})',
    "good ran",
    "finish 5 mud: hit",
    "finish 6 mud: hit",
  ]);
  assert.equal(h2.core.model.triggers.get("bad")?.fields.enabled, false);
});

test("timers: several due together fire in byte order, world first; an overdue one fires once; a one-shot is disabled before its script and gone after", () => {
  const h = harness({
    world(core) {
      for (const name of ["b", "a", "c"]) {
        core.model.timers.add({ name, every_second: 1, script: "tick", active_closed: true });
      }
    },
    plugins: [
      {
        id: "p1",
        setup(_core, plugin, scripts, trace) {
          plugin.timers.add({ name: "a", every_second: 1, script: "ptick", active_closed: true });
          scripts.define("p1", "ptick", ({ args }) => {
            trace.push(`p1 timer ${str(args[0])}`);
          });
        },
      },
    ],
  });
  h.scripts.define(null, "tick", ({ args }) => {
    h.trace.push(`world timer ${str(args[0])}`);
  });
  h.scripts.quiet.add("tick").add("ptick");
  h.take();
  h.loop.advance(1100, 10);
  assert.deepEqual(h.take(), ["world timer a", "world timer b", "world timer c", "p1 timer a"]);

  // Overdue by many intervals (a frozen tab): fires once, then keeps a
  // one-second rhythm from now.
  h.clock.time += 30_000;
  h.loop.advance(10, 10);
  assert.deepEqual(h.take(), ["world timer a", "world timer b", "world timer c", "p1 timer a"]);
  h.loop.advance(900, 10);
  assert.deepEqual(h.take(), []);
  h.loop.advance(200, 10);
  assert.deepEqual(h.take(), ["world timer a", "world timer b", "world timer c", "p1 timer a"]);

  // A one-shot (DoAfter's kind): disabled while its script runs, removed after.
  const h2 = harness({});
  h2.scripts.define(null, "once", ({ args }) => {
    const name = str(args[0]);
    h2.trace.push(`once runs, enabled ${String(h2.core.model.timers.get(name)?.fields.enabled)}`);
  });
  h2.core.model.timers.add({ name: "once", every_second: 2, one_shot: true, script: "once" });
  h2.take();
  h2.loop.advance(2100, 10);
  assert.deepEqual(h2.take(), ['call world once("once")', "once runs, enabled false"]);
  assert.equal(h2.core.model.timers.get("once"), undefined);
});

test("no timer fires inside a running task", () => {
  const h = harness({
    world(core) {
      core.model.timers.add({ name: "t", every_second: 1, script: "tick", active_closed: true });
      core.model.aliases.add({ name: "slow", match: "slow", script: "slow" });
    },
  });
  h.scripts.define(null, "tick", () => {
    h.trace.push(`tick at ${h.clock.time}`);
  });
  h.scripts.define(null, "slow", () => {
    // Five seconds of work inside one task.
    h.trace.push("slow begins");
    h.clock.time += 5000;
    h.loop.fireDue();
    h.trace.push("slow ends");
  });
  h.scripts.quiet.add("tick").add("slow");
  h.take();
  const start = h.clock.time;
  h.type("slow");
  h.loop.advance(50, 10);
  const trace = h.take();
  assert.deepEqual(trace.slice(0, 2), ["slow begins", "slow ends"]);
  // The tick that came due during the task waits for it, then fires once.
  assert.deepEqual(
    trace.filter((t) => t.startsWith("tick")),
    [`tick at ${start + 5000}`],
  );
  assert.equal(trace.indexOf(`tick at ${start + 5000}`), 2);
});

test("a flood of lines with a command arriving in the middle: the command runs between slices", () => {
  const h = harness({ sliceLines: 50 });
  h.output.traceLines = false;
  h.take();
  const lines = Array.from({ length: 500 }, (_, i) => `flood ${i}\n`).join("");
  h.core.submit({ kind: "data", bytes: new TextEncoder().encode(lines) });
  h.loop.step(); // the first slice
  h.core.submit({ kind: "command", text: "look", origin: "typed" });
  h.loop.run();
  const trace = h.take().filter((t) => t.startsWith("log ") || t.startsWith("mud "));
  const sent = trace.indexOf('mud "look\\r\\n"');
  assert.equal(sent, 50, "the command goes out after the first slice of 50 lines");
  assert.equal(trace.filter((t) => t.startsWith("log flood")).length, 500);
  assert.equal(trace[trace.length - 1], "log flood 499");
});

test("Execute nests to its limit of 20, the script errors, and the engine carries on", () => {
  const h = harness({
    world(core) {
      core.model.aliases.add({ name: "again", match: "again", script: "again" });
    },
  });
  const codes: number[] = [];
  h.scripts.quiet.add("again");
  h.scripts.define(null, "again", () => {
    const code = h.core.execute("again");
    codes.push(code);
    if (code !== 0) return { kind: "error", message: "C stack overflow", traceback: null };
    return undefined;
  });
  h.take();
  h.type("again");
  assert.equal(codes[0], 30041, "the 21st Execute is refused");
  assert.equal(codes.length, 20);
  // Only the innermost script failed; the alias's function is not called again.
  assert.deepEqual(
    h.take().filter((t) => t.startsWith("notice")),
    ["notice scriptError world alias again"],
  );
  h.type("again");
  assert.deepEqual(
    h.take().filter((t) => !t.startsWith("open")),
    ['finish 3 note: Alias function "again" not found or had a previous error.'],
  );
  h.type("say hi");
  assert.deepEqual(h.take(), ['mud "say hi\\r\\n"', "finish 4 input: say hi"]);
});

test("the module dies in the middle of a line: shown once, later lines plain, the item disabled and named", () => {
  const world = (
    core: Parameters<NonNullable<Parameters<typeof harness>[0]>["world"] & object>[0],
  ) => {
    core.model.triggers.add({
      name: "killer",
      match: "^boom$",
      regexp: true,
      keep_evaluating: true,
      sequence: 1,
      script: "killer",
    });
    core.model.triggers.add({
      name: "after",
      match: "^boom$",
      regexp: true,
      sequence: 2,
      script: "after",
    });
    core.model.triggers.add({
      name: "any",
      match: "^(.*)$",
      regexp: true,
      sequence: 3,
      script: "any",
    });
  };
  const h = harness({ world });
  h.scripts.define(null, "killer", () => {
    h.scripts.die();
  });
  h.scripts.define(null, "after", () => {
    h.trace.push("after ran");
  });
  h.scripts.define(null, "any", ({ args }) => {
    h.trace.push(`any saw ${str(args[1])}`);
  });
  h.take();
  h.mud("before\nboom\nlater 1\nlater 2\n");
  expectTrace(h.take(), [
    "log before",
    'call world any("any", "before", {…}, {…})',
    "any saw before",
    "log boom",
    'call world killer("killer", "boom", {…}, {…})',
    "module died (world trigger killer): test death",
    "rebuild",
    // The line being processed is shown as it was, once; later lines are
    // plain text: no triggers, no callbacks.
    "log later 1",
    "log later 2",
    "finish 3 mud: before",
    "finish 4 mud: boom",
    "finish 5 mud: later 1",
    "finish 6 mud: later 2",
  ]);
  // The engine is back: the world is loaded again, the item disabled.
  h.scripts.revive();
  h.core.restored(null);
  h.loop.run();
  expectTrace(h.take(), [
    "notice disabled world trigger killer",
    "module restored, disabled world trigger killer, saved null",
  ]);
  h.mud("boom\n");
  expectTrace(h.take(), [
    // "killer" is off; "after" matches and ends the world's pass.
    "log boom",
    'call world after("after", "boom", {…}, {…})',
    "after ran",
    "finish 7 mud: boom",
  ]);
  assert.equal(h.core.model.triggers.get("killer")?.fields.enabled, false);
});

test("start, connect, disconnect and close run their callbacks in order, with state saved at each save point", () => {
  const trace: string[] = [];
  const callbacks = [
    "OnPluginInstall",
    "OnPluginListChanged",
    "OnPluginConnect",
    "OnPluginDisconnect",
    "OnPluginWorldSave",
    "OnPluginSaveState",
    "OnPluginClose",
  ];
  const h = harness({
    start: false,
    connect: false,
    world(core) {
      core.model.options.setAlpha("on_world_open", "world_open");
      core.model.options.setAlpha("on_world_connect", "world_connect");
      core.model.options.setAlpha("on_world_disconnect", "world_disconnect");
      core.model.options.setAlpha("on_world_save", "world_save");
      core.model.options.setAlpha("on_world_close", "world_close");
      core.model.options.setNumber("show_connect_disconnect", 0);
    },
    plugins: ["p1", "p2"].map((id, i) => ({
      id,
      sequence: 100 - i,
      saveState: id === "p1",
      setup(_core, _plugin, scripts) {
        for (const name of callbacks) scripts.define(id, name, () => {});
      },
    })),
  });
  for (const name of [
    "world_open",
    "world_connect",
    "world_disconnect",
    "world_save",
    "world_close",
  ]) {
    h.scripts.define(null, name, () => {});
  }
  h.output.traceLines = false;
  h.core.submit({ kind: "start" });
  h.core.submit({ kind: "connected" });
  h.core.submit({ kind: "disconnected" });
  h.core.submit({ kind: "close" });
  h.loop.run();
  trace.push(...h.take().filter((t) => !t.startsWith("log ")));
  expectTrace(trace, [
    // p2 has the lower sequence, so it is first in the list; each plugin's
    // install callback runs as it loads.
    "call p1 OnPluginInstall()",
    "call p2 OnPluginInstall()",
    "call p2 OnPluginListChanged()",
    "call p1 OnPluginListChanged()",
    "call world world_open()",
    "call world world_connect()",
    "call p2 OnPluginConnect()",
    "call p1 OnPluginConnect()",
    "call world world_disconnect()",
    "call p2 OnPluginDisconnect()",
    "call p1 OnPluginDisconnect()",
    // WebMUSH saves at disconnect.
    "call p1 OnPluginSaveState()",
    "save state 0123456789abcdef01234567-p1",
    // Close: the world saved, its close handler, then each plugin closed and saved.
    "call world world_save()",
    "call p2 OnPluginWorldSave()",
    "call p1 OnPluginWorldSave()",
    "save world 0123456789abcdef01234567",
    "call p1 OnPluginSaveState()",
    "save state 0123456789abcdef01234567-p1",
    "call world world_close()",
    "call p2 OnPluginClose()",
    "call p1 OnPluginClose()",
    "call p1 OnPluginSaveState()",
    "save state 0123456789abcdef01234567-p1",
  ]);
});

/**
 * A plugin's script opens dialogs while the plugin has a timer, run on the core
 * with a fake clock. MUSHclient's CheckTimers fires no timer while a plugin's
 * script runs.
 */
function dialogScenario(dialogs: readonly { openForSeconds: number }[], observeAfter: number) {
  const events: { kind: "timer" | "trigger"; n: number; t: number }[] = [];
  const closes: number[] = [];
  let n = 0;
  let t0 = 0;
  let now = (): number => 0;
  const h = harness({
    connect: false,
    plugins: [
      {
        id: "oracle",
        setup(core, plugin, scripts) {
          plugin.timers.add({ name: "tick", every_second: 1, active_closed: true, script: "tick" });
          plugin.triggers.add({
            name: "seen",
            match: "^webmush-oracle-tick (\\d+)",
            regexp: true,
            script: "seen",
          });
          plugin.aliases.add({ name: "dialogs", match: "dialogs", script: "dialogs" });
          scripts.define("oracle", "tick", () => {
            n++;
            events.push({ kind: "timer", n, t: (now() - t0) / 1000 });
            core.simulate(`webmush-oracle-tick ${n}\n`);
          });
          scripts.define("oracle", "seen", ({ args }) => {
            const wild = args[2];
            const k =
              wild !== null &&
              typeof wild === "object" &&
              !(wild instanceof Uint8Array) &&
              wild.kind === "table"
                ? Number(str(wild.array[0]))
                : -1;
            events.push({ kind: "trigger", n: k, t: (now() - t0) / 1000 });
          });
          scripts.define("oracle", "dialogs", () => {
            // The worker sleeps while each dialog is open: the clock moves, nothing runs.
            for (const d of dialogs) {
              clock.time += Math.round(d.openForSeconds * 1000);
              closes.push((now() - t0) / 1000);
            }
          });
        },
      },
    ],
  });
  const clock = h.clock;
  now = () => clock.time;
  t0 = h.clock.time;
  h.type("dialogs");
  h.loop.advance(Math.round(observeAfter * 1000), 10);
  return { events, closes };
}

test("dialogs opened by a plugin's script: no timer during the wait, one just after, no burst", () => {
  const dialogs = [{ openForSeconds: 12.09 }, { openForSeconds: 11.41 }];
  const { events, closes } = dialogScenario(dialogs, 3.2);
  const lastClose = closes[closes.length - 1] ?? 0;
  const timers = events.filter((e) => e.kind === "timer");
  assert.ok(timers.length >= 3, "the timer goes on after the dialogs");
  assert.ok(
    timers.every((e) => e.t >= lastClose),
    "no timer fired while a dialog was open",
  );
  assert.ok(
    (timers[0]?.t ?? Infinity) - lastClose <= 1,
    "the first firing came within one interval of the close",
  );
  for (let i = 1; i < timers.length; i++) {
    assert.ok((timers[i]?.t ?? 0) - (timers[i - 1]?.t ?? 0) >= 0.5, "no burst of catch-up firings");
  }
  // Each firing's Simulate runs the trigger before the timer's script returns.
  for (const t of timers) {
    const trig = events.find((e) => e.kind === "trigger" && e.n === t.n);
    assert.ok(trig !== undefined && trig.t === t.t);
  }
});
