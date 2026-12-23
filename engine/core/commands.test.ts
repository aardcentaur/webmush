// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The path of a typed line and what each send function includes, one rule
// per test (stand-in regular expressions: testing.test.ts).

import assert from "node:assert/strict";
import { test } from "node:test";
import { bufferTexts, type Harness, harness, str } from "./testing.test.ts";

function mudSent(trace: readonly string[]): string[] {
  return trace.filter((t) => t.startsWith("mud ")).map((t) => JSON.parse(t.slice(4)) as string);
}

test("OnPluginCommandEntered may replace a typed line; a tab discards it", () => {
  const h = harness({
    plugins: [
      {
        id: "p",
        setup: (_c, _p, s) =>
          s.define("p", "OnPluginCommandEntered", ({ args }) => {
            const text = str(args[0]);
            return [new TextEncoder().encode(text === "drop" ? "\t" : text.toUpperCase())];
          }),
      },
    ],
  });
  h.take();
  h.type("look");
  h.type("drop");
  assert.deepEqual(mudSent(h.take()), ["LOOK\r\n"]);
  assert.deepEqual(h.core.commandHistory(), ["look"]);
});

test("command stacking splits on the stack character; doubled it is literal; leading it switches stacking off", () => {
  const h = harness({
    world(core) {
      core.model.options.setNumber("enable_command_stack", 1);
    },
  });
  h.take();
  h.type("n;e;;w");
  h.type(";say a;b");
  assert.deepEqual(mudSent(h.take()), ["n\r\n", "e;w\r\n", "say a;b\r\n"]);
});

test("OnPluginCommand is asked for every line and can skip one; every plugin is asked", () => {
  const h = harness({
    world(core) {
      core.model.options.setNumber("enable_command_stack", 1);
    },
    plugins: [
      {
        id: "a",
        setup: (_c, _p, s) =>
          s.define("a", "OnPluginCommand", ({ args }) => [str(args[0]) !== "secret"]),
      },
      { id: "b", setup: (_c, _p, s) => s.define("b", "OnPluginCommand", () => [true]) },
    ],
  });
  h.take();
  h.type("one;secret;two");
  const trace = h.take();
  assert.deepEqual(mudSent(trace), ["one\r\n", "two\r\n"]);
  assert.equal(trace.filter((t) => t.startsWith("call b OnPluginCommand")).length, 3);
});

test("a speedwalk is evaluated before aliases and queued at the speedwalk delay", () => {
  const h = harness({
    world(core) {
      core.model.options.setNumber("enable_speed_walk", 1);
      core.model.options.setNumber("speed_walk_delay", 500);
      core.model.aliases.add({ name: "hash", match: "#*", send: "alias saw it" });
    },
  });
  h.take();
  h.type("#2n (ne/sw) w");
  assert.deepEqual(mudSent(h.take()), []);
  h.loop.advance(500, 10);
  assert.deepEqual(mudSent(h.take()), ["north\r\n"]);
  h.loop.advance(1500, 10);
  assert.deepEqual(mudSent(h.take()), ["north\r\n", "ne\r\n", "west\r\n"]);
});

test("aliases: negative-sequence plugins, world, other plugins; keep evaluating off ends only that owner's pass", () => {
  const h = harness({
    world(core) {
      core.model.aliases.add({ name: "w1", match: "go", send: "world one", sequence: 1 });
      core.model.aliases.add({ name: "w2", match: "go", send: "world two", sequence: 2 });
    },
    plugins: [
      {
        id: "neg",
        sequence: -1,
        setup: (_c, p) =>
          p.aliases.add({ name: "a", match: "go", send: "negative", keep_evaluating: true }),
      },
      {
        id: "pos",
        sequence: 10,
        setup: (_c, p) => p.aliases.add({ name: "a", match: "go", send: "positive" }),
      },
    ],
  });
  h.take();
  h.type("go");
  assert.deepEqual(mudSent(h.take()), ["negative\r\n", "world one\r\n", "positive\r\n"]);
});

test("an alias that echoes shows the typed line once; one that omits from history keeps it out", () => {
  const h = harness({
    world(core) {
      core.model.aliases.add({
        name: "e",
        match: "^k (.*)$",
        regexp: true,
        send: "kill %1",
        echo_alias: true,
        keep_evaluating: true,
      });
      core.model.aliases.add({
        name: "e2",
        match: "^k (.*)$",
        regexp: true,
        send: "",
        echo_alias: true,
        sequence: 200,
        omit_from_command_history: true,
      });
    },
  });
  h.take();
  h.type("k orc");
  assert.deepEqual(
    bufferTexts(h.core).filter((t) => t === "k orc" || t === "kill orc"),
    ["k orc", "kill orc"],
  );
  assert.deepEqual(h.core.commandHistory(), []);
  h.type("look");
  h.type("look");
  assert.deepEqual(h.core.commandHistory(), ["look"]);
});

test("alias script functions run after every alias's send-to action, in match order", () => {
  const h = harness({
    world(core) {
      core.model.aliases.add({
        name: "a",
        match: "x",
        send: "first",
        script: "f",
        keep_evaluating: true,
        sequence: 1,
      });
      core.model.aliases.add({ name: "b", match: "x", send: "second", script: "f", sequence: 2 });
    },
  });
  h.scripts.define(null, "f", ({ args }) => {
    h.trace.push(`script ${str(args[0])}`);
  });
  h.take();
  h.type("x");
  assert.deepEqual(
    h.take().filter((t) => t.startsWith("mud") || t.startsWith("script")),
    ['mud "first\\r\\n"', 'mud "second\\r\\n"', "script a", "script b"],
  );
});

test("an alias with an undefined variable in its send text is refused with a note", () => {
  const h = harness({
    world(core) {
      core.model.aliases.add({
        name: "v",
        match: "x",
        send: "say @nothing",
        expand_variables: true,
      });
    },
  });
  h.take();
  h.type("x");
  assert.deepEqual(mudSent(h.take()), []);
  assert.ok(bufferTexts(h.core).includes("Variable 'nothing' is not defined."));
});

test("what Send, SendNoEcho, SendImmediate, LogSend and Queue include", () => {
  const h = harness({
    world(core) {
      core.model.options.setNumber("log_input", 1);
      core.model.options.setNumber("speed_walk_delay", 1000);
    },
    plugins: [{ id: "p", setup: (_c, _p, s) => s.define("p", "OnPluginSend", () => [true]) }],
  });
  h.output.traceLines = false;
  h.take();
  const run = (f: () => void): string[] => {
    h.core.submit({ kind: "page", run: f });
    h.loop.run();
    return h.take();
  };
  // Send: echoed, not logged, callbacks.
  assert.deepEqual(
    run(() => h.core.send("a")),
    ['call p OnPluginSend("a")', 'mud "a\\r\\n"'],
  );
  assert.ok(bufferTexts(h.core).includes("a"));
  // SendNoEcho: not echoed.
  run(() => h.core.sendNoEcho("b"));
  assert.ok(!bufferTexts(h.core).includes("b"));
  // SendImmediate: logged.
  assert.deepEqual(
    run(() => h.core.sendImmediate("c")),
    ['call p OnPluginSend("c")', "log c", 'mud "c\\r\\n"'],
  );
  // LogSend: `Send`, then the message logged as a command (methods_sending.cpp `LogSend`).
  assert.deepEqual(
    run(() => h.core.logSend("d")),
    ['call p OnPluginSend("d")', 'mud "d\\r\\n"', "log d"],
  );
  // Queue: waits for the speedwalk delay; Send then waits behind it; SendImmediate does not.
  assert.deepEqual(
    run(() => h.core.queue("e", true)),
    [],
  );
  assert.deepEqual(
    run(() => h.core.send("f")),
    [],
  );
  assert.deepEqual(
    run(() => h.core.sendImmediate("g")),
    ['call p OnPluginSend("g")', "log g", 'mud "g\\r\\n"'],
  );
  // Each tick sends waiting lines up to and including one queued one.
  h.loop.advance(1000, 10);
  assert.deepEqual(mudSent(h.take()), ["e\r\n"]);
  h.loop.advance(1000, 10);
  assert.deepEqual(mudSent(h.take()), ["f\r\n"]);
});

test("OnPluginSend can stop a line; during OnPluginSent every send is refused as in use", () => {
  const codes: number[] = [];
  const h = harness({
    plugins: [
      {
        id: "p",
        setup(core, _p, s) {
          s.define("p", "OnPluginSend", ({ args }) => [str(args[0]) !== "no"]);
          s.define("p", "OnPluginSent", () => {
            codes.push(core.send("again"));
          });
        },
      },
    ],
  });
  h.take();
  h.type("no");
  h.type("yes");
  assert.deepEqual(mudSent(h.take()), ["yes\r\n"]);
  assert.deepEqual(codes, [30063]);
});

/** A world that logs input, with one plugin that disconnects it from `callback` for the line "bye". */
function disconnectsFrom(callback: "OnPluginSend" | "OnPluginSent", reconnect = false) {
  const h = harness({
    world(core) {
      core.model.options.setNumber("log_input", 1);
    },
    plugins: [
      {
        id: "p",
        setup(core, _p, s) {
          for (const name of ["OnPluginSend", "OnPluginSent"] as const) {
            s.define("p", name, ({ args }) => {
              if (name === callback && str(args[0]) === "bye") {
                core.disconnect();
                if (reconnect) core.connect();
              }
              return [true];
            });
          }
        },
      },
    ],
  });
  h.type("hello");
  h.output.traceLines = false;
  h.take();
  return h;
}

/** The parts of the trace that sending a line can add. */
function sendTrace(trace: readonly string[]): string[] {
  return trace.filter((t) => /^(mud|log bye|call p OnPluginSen[dt])/.test(t));
}

for (const reconnect of [false, true]) {
  test(`a line is abandoned when OnPluginSend disconnects the world${reconnect ? " and connects it again" : ""}`, () => {
    const h = disconnectsFrom("OnPluginSend", reconnect);
    const { bytesSent } = h.core.facts;
    h.type("bye");
    assert.deepEqual(sendTrace(h.take()), ['call p OnPluginSend("bye")']);
    assert.ok(!bufferTexts(h.core).includes("bye"), "not echoed");
    assert.equal(h.core.facts.linesSent, 1);
    assert.equal(h.core.facts.bytesSent, bytesSent);
    assert.equal(h.core.facts.packetsSent, reconnect ? 0 : 1);
    assert.equal(h.core.facts.lastCommandSent, "hello\r\n");
    // The player typed it, so it stays in the command history.
    assert.deepEqual(h.core.commandHistory(), ["hello", "bye"]);
  });
}

test("a line is abandoned when OnPluginSent disconnects the world", () => {
  const h = disconnectsFrom("OnPluginSent");
  h.type("bye");
  assert.deepEqual(sendTrace(h.take()), [
    'call p OnPluginSend("bye")',
    'call p OnPluginSent("bye")',
  ]);
  assert.ok(!bufferTexts(h.core).includes("bye"), "not echoed");
  assert.equal(h.core.facts.linesSent, 1);
  assert.equal(h.core.facts.packetsSent, 1);
});

test("a line is abandoned when sending the spam prevention text disconnects the world", () => {
  const h = disconnectsFrom("OnPluginSend");
  h.core.model.options.setNumber("enable_spam_prevention", 1);
  h.core.model.options.setNumber("spam_line_count", 5);
  h.core.model.options.setAlpha("spam_message", "bye");
  for (let i = 0; i < 5; i++) h.type("again");
  h.take();
  h.type("again");
  assert.deepEqual(sendTrace(h.take()), [
    'call p OnPluginSend("again")',
    'call p OnPluginSend("bye")',
  ]);
  assert.equal(h.core.facts.linesSent, 6);
});

test("a line is not sent when the echo runs a trigger that disconnects the world", () => {
  const h = harness({
    world(core) {
      core.model.triggers.add({ name: "p", match: "> ", script: "f" });
    },
  });
  h.scripts.define(null, "f", () => {
    h.core.disconnect();
  });
  h.mud("> ");
  h.take();
  h.type("look");
  assert.deepEqual(mudSent(h.take()), []);
  assert.equal(h.core.facts.packetsSent, 0);
});

test("Send refuses when not connected; Execute of an empty line too", () => {
  const h = harness({ connect: false });
  assert.equal(h.core.send("x"), 30002);
  assert.equal(h.core.execute(""), 30002);
});

test("a command's echo ends a waiting prompt and runs its triggers first", () => {
  const h = harness({
    world(core) {
      core.model.triggers.add({ name: "p", match: "> ", script: "f" });
    },
  });
  h.scripts.define(null, "f", () => {
    h.trace.push("prompt matched");
  });
  h.take();
  h.mud("> ");
  h.type("look");
  const trace = h.take().filter((t) => t === "prompt matched" || t.startsWith("mud"));
  assert.deepEqual(trace, ["prompt matched", 'mud "look\\r\\n"']);
  assert.deepEqual(bufferTexts(h.core).slice(-3), ["> ", "look", ""]);
});

test("0xFF in a command is doubled on the wire", () => {
  const h = harness({});
  h.take();
  h.type("say \xff");
  assert.deepEqual(mudSent(h.take()), ["say \xff\xff\r\n"]);
});

test("the script prefix runs the rest in the world's script", () => {
  const h = harness({
    world(core) {
      core.model.options.setAlpha("script_prefix", "/");
    },
  });
  h.take();
  h.type("/print(1)");
  assert.deepEqual(
    h.take().filter((t) => t.startsWith("run")),
    ["run world [Command line] print(1)"],
  );
});

test("spam prevention sends the spam message after too many repeats", () => {
  const h = harness({
    world(core) {
      core.model.options.setNumber("enable_spam_prevention", 1);
      core.model.options.setNumber("spam_line_count", 5);
    },
  });
  h.take();
  for (let i = 0; i < 7; i++) h.type("x");
  assert.deepEqual(mudSent(h.take()), [
    "x\r\n",
    "x\r\n",
    "x\r\n",
    "x\r\n",
    "x\r\n",
    "look\r\n",
    "x\r\n",
    "x\r\n",
  ]);
});

test("an alias sending to Execute runs the whole pipeline again, aliases included", () => {
  const h = harness({
    world(core) {
      core.model.aliases.add({ name: "outer", match: "outer", send: "inner", send_to: 10 });
      core.model.aliases.add({ name: "inner", match: "inner", send: "done" });
    },
  });
  h.take();
  h.type("outer");
  assert.deepEqual(mudSent(h.take()), ["done\r\n"]);
});

test("a clicked link on a line from the MUD is sent as it is, past the aliases", () => {
  const h = harness({
    world(core) {
      core.model.aliases.add({ name: "a", match: "look", send: "aliased" });
    },
  });
  h.take();
  h.core.submit({ kind: "command", text: "look", origin: "link" });
  h.loop.run();
  assert.deepEqual(mudSent(h.take()), ["look\r\n"]);
});

test("changing the speedwalk delay restarts the queue's timer; at 0 everything queued goes at once", () => {
  const h = harness({
    world(core) {
      core.model.options.setNumber("speed_walk_delay", 1000);
    },
  });
  h.take();
  const run = (f: () => void): string[] => {
    h.core.submit({ kind: "page", run: f });
    h.loop.run();
    return h.take();
  };
  run(() => {
    h.core.queue("a", true);
    h.core.queue("b", true);
    h.core.queue("c", true);
  });
  h.loop.advance(1000, 10);
  assert.deepEqual(mudSent(h.take()), ["a\r\n"]);
  // A new rate: the next tick is a whole new interval away (`ChangeTimerRate`).
  run(() => h.core.setSpeedWalkDelay(5000));
  h.loop.advance(4000, 10);
  assert.deepEqual(mudSent(h.take()), []);
  h.loop.advance(1000, 10);
  assert.deepEqual(mudSent(h.take()), ["b\r\n"]);
  // At 0 the rest is sent now.
  assert.deepEqual(mudSent(run(() => h.core.setSpeedWalkDelay(0))), ["c\r\n"]);
  // A negative delay still queues, and no timer ever sends it.
  run(() => {
    h.core.setSpeedWalkDelay(-1);
    h.core.queue("d", true);
  });
  h.loop.advance(60_000, 100);
  assert.deepEqual(mudSent(h.take()), []);
  assert.deepEqual(h.core.facts.queue, ["d"]);
});

for (const [how, send] of [
  ["the queue's timer", (h: Harness) => h.loop.advance(4000, 10)],
  ["a speedwalk delay of 0", (h: Harness) => h.core.setSpeedWalkDelay(0)],
] as const) {
  test(`queued commands sent by ${how} are echoed and logged only as asked`, () => {
    const h = harness({
      world(core) {
        core.model.options.setNumber("speed_walk_delay", 1000);
        core.model.options.setNumber("log_input", 1);
      },
    });
    h.core.sendSpecial("both", true, true, true, false);
    h.core.sendSpecial("echo only", true, true, false, false);
    h.core.sendSpecial("log only", false, true, true, false);
    h.core.sendSpecial("neither", false, true, false, false);
    const before = bufferTexts(h.core).length;
    h.take();
    send(h);
    const trace = h.take();
    assert.deepEqual(mudSent(trace), ["both\r\n", "echo only\r\n", "log only\r\n", "neither\r\n"]);
    assert.deepEqual(
      trace.filter((t) => t.startsWith("log ")),
      ["log both", "log log only"],
    );
    assert.deepEqual(
      bufferTexts(h.core)
        .slice(before - 1)
        .filter((t) => t !== ""),
      ["both", "echo only"],
    );
  });
}

test("SetOption of the speedwalk delay changes the queue's rate too", () => {
  const h = harness({
    world(core) {
      core.model.options.setNumber("speed_walk_delay", 1000);
    },
  });
  h.take();
  h.core.submit({ kind: "page", run: () => h.core.queue("a", false) });
  h.loop.run();
  h.core.submit({ kind: "page", run: () => h.core.model.options.setNumber("speed_walk_delay", 0) });
  h.loop.run();
  assert.deepEqual(mudSent(h.take()), ["a\r\n"]);
});

test("SendPkt's bytes go as they are: no callbacks, no echo, no log, 0xFF not doubled", () => {
  const h = harness({
    world(core) {
      core.model.options.setNumber("log_input", 1);
    },
    plugins: [{ id: "p", setup: (_c, _p, s) => s.define("p", "OnPluginSend", () => [true]) }],
  });
  h.take();
  let code = -1;
  h.core.submit({
    kind: "page",
    run: () => (code = h.core.sendPacket(new Uint8Array([0xff, 0x41]))),
  });
  h.loop.run();
  assert.equal(code, 0);
  assert.deepEqual(h.take(), [`mud ${JSON.stringify("\xffA")}`]);
});

test("while the MUD has echo off a sent line is kept nowhere: not echoed, logged, remembered or queued in view", () => {
  const seen: string[] = [];
  const h = harness({
    world(core) {
      core.model.options.setNumber("log_input", 1);
      core.model.options.setNumber("display_my_input", 1);
      core.model.options.setNumber("always_record_command_history", 1);
    },
    plugins: [
      {
        id: "p",
        setup: (_c, _p, s) => {
          s.define("p", "OnPluginSend", ({ args }) => {
            seen.push(`send ${str(args[0])}`);
            return [true];
          });
          s.define("p", "OnPluginSent", ({ args }) => {
            seen.push(`sent ${str(args[0])}`);
            return [];
          });
        },
      },
    ],
  });
  const d = h.decoders[0]!;
  h.type("north");
  d.setEcho(false);
  assert.equal(h.core.facts.noEcho, true);
  h.take();
  h.type("hunter2");
  // sent to the MUD, and plugins still hear it, as in MUSHclient
  assert.deepEqual(mudSent(h.take()), ["hunter2\r\n"]);
  assert.deepEqual(seen.slice(-2), ["send hunter2", "sent hunter2"]);
  // kept nowhere
  assert.deepEqual(h.core.commandHistory(), ["north"]);
  assert.equal(h.core.facts.lastCommandSent, "");
  assert.ok(!bufferTexts(h.core).some((l) => l.includes("hunter2")));
  const log = h.logWriter.files.get("harness.log") ?? "";
  assert.ok(log.includes("north"), log);
  assert.ok(!log.includes("hunter2"), log);
  // a script's push into the history is refused too
  h.core.sendPush("hunter2");
  assert.deepEqual(h.core.commandHistory(), ["north"]);
  // a line queued behind a speedwalk delay is not listed, and not logged when it goes
  h.core.model.options.setNumber("speed_walk_delay", 100);
  h.core.sendSpecial("hunter2", true, true, true, false);
  assert.deepEqual(h.core.facts.queue, []);
  d.setEcho(true);
  h.loop.advance(200);
  h.loop.run();
  assert.ok(mudSent(h.take()).includes("hunter2\r\n"));
  assert.ok(!(h.logWriter.files.get("harness.log") ?? "").includes("hunter2"));
  assert.equal(h.core.facts.lastCommandSent, "");
  // echo back on: as usual again
  h.core.model.options.setNumber("speed_walk_delay", 0);
  h.type("south");
  assert.deepEqual(h.core.commandHistory(), ["north", "south"]);
  assert.equal(h.core.facts.lastCommandSent, "south\r\n");
  assert.ok((h.logWriter.files.get("harness.log") ?? "").includes("south"));
});

const HELPER = "abcdef0123456789abcdef01";

function linkWorld(connect = true) {
  const seen: string[] = [];
  const h = harness({
    connect,
    plugins: [
      {
        id: HELPER,
        name: "Helper",
        setup: (_c, p, s) => {
          p.aliases.add({ name: "h", match: "helper topics", send: "help from the alias" });
          s.define(HELPER, "show", ({ args }) => {
            seen.push(str(args[0]));
          });
          s.define(HELPER, "broken", () => ({
            kind: "error",
            message: "oops",
            traceback: null,
          }));
        },
      },
    ],
  });
  const click = (text: string, noteLine: boolean): string[] => {
    h.take();
    h.core.submit({ kind: "command", text, origin: "link", ...(noteLine ? { noteLine } : {}) });
    h.loop.run();
    return h.take();
  };
  return { h, seen, click };
}

test("a link on a note line runs as Execute runs it: a plugin's alias fires", () => {
  const { h, click } = linkWorld();
  assert.deepEqual(mudSent(click("helper topics", true)), ["help from the alias\r\n"]);
  // no alias: sent as Execute sends it; never added to the history
  assert.deepEqual(mudSent(click("look|examine", true)), ["look\r\n"]);
  assert.deepEqual(h.core.commandHistory(), []);
});

test("a link on a note line of the form !!id:routine(argument) calls the plugin's routine", () => {
  const { h, seen, click } = linkWorld(false);
  assert.deepEqual(mudSent(click(`!!${HELPER}:show(a (b) c)`, true)), []);
  click(`!!${HELPER.toUpperCase()}:show()`, true);
  assert.deepEqual(seen, ["a (b) c", ""]);
  click(`!!000000000000000000000000:show(x)`, true);
  click(`!!${HELPER}:missing(x)`, true);
  click(`!!${HELPER}:broken(x)`, true);
  const notes = bufferTexts(h.core);
  assert.ok(notes.includes('Plugin "000000000000000000000000" is not installed'), notes.join("|"));
  assert.ok(notes.includes('Script routine "missing" is not in plugin Helper'), notes.join("|"));
  assert.ok(notes.includes("An error occurred calling plugin Helper"), notes.join("|"));
  // not the form (no closing bracket, a short id): run as a command instead
  const { click: c2 } = linkWorld();
  assert.deepEqual(mudSent(c2(`!!${HELPER}:show(x`, true)), [`!!${HELPER}:show(x\r\n`]);
  assert.deepEqual(mudSent(c2("!!abc:show(x)", true)), ["!!abc:show(x)\r\n"]);
});

test("a link on a line from the MUD: its first action sent, into the history, refused when closed", () => {
  const { h, click } = linkWorld();
  assert.deepEqual(mudSent(click("north|south", false)), ["north\r\n"]);
  assert.deepEqual(h.core.commandHistory(), ["north"]);
  assert.deepEqual(mudSent(click("a &text; b", false)), []);
  const closed = linkWorld(false);
  assert.deepEqual(mudSent(closed.click("north", false)), []);
  assert.ok(bufferTexts(closed.h.core).some((l) => /is not open/.test(l)));
});

test("in a UTF-8 world an alias still matches the command's bytes, as MUSHclient's does", () => {
  const h = harness({
    world(core) {
      core.model.options.setNumber("utf_8", 1);
      // "é" is two bytes in UTF-8: one "." does not cover it, two do.
      core.model.aliases.add({ name: "one", match: "^caf.$", regexp: true, send: "one character" });
      core.model.aliases.add({ name: "two", match: "^caf..$", regexp: true, send: "two bytes" });
    },
  });
  h.take();
  h.type(String.fromCharCode(...new TextEncoder().encode("café")));
  assert.deepEqual(mudSent(h.take()), ["two bytes\r\n"]);
});

/** "café" as a UTF-8 world's commands carry it: one byte per character of the string. */
const CAFE = String.fromCharCode(...new TextEncoder().encode("café"));

/** A world with the two aliases of the tests above, in the world and in a plugin, the setting read from `on`. */
function aliasWorld(on: { value: boolean }, utf8 = true) {
  return harness({
    aliasesUtf8: () => on.value,
    world(core) {
      core.model.options.setNumber("utf_8", utf8 ? 1 : 0);
      core.model.aliases.add({ name: "one", match: "^caf.$", regexp: true, send: "one character" });
      core.model.aliases.add({ name: "two", match: "^caf..$", regexp: true, send: "two bytes" });
      core.model.triggers.add({
        name: "t",
        match: "^caf.$",
        regexp: true,
        send: "trigger matched",
      });
    },
    plugins: [
      {
        id: "p",
        sequence: -1,
        setup: (_c, plugin) => {
          plugin.aliases.add({
            name: "loud",
            match: "^CAF.!$",
            regexp: true,
            ignore_case: true,
            send: "plugin",
          });
        },
      },
    ],
  });
}

test("the setting for aliases in a UTF-8 world is off unless the page says so", () => {
  const h = harness({
    world(core) {
      core.model.options.setNumber("utf_8", 1);
    },
  });
  assert.equal(h.core.patternsUtf8("alias"), false);
  assert.equal(h.core.patternsUtf8("trigger"), true);
});

test("with the setting on, a UTF-8 world's aliases match characters; off, bytes", () => {
  const on = { value: true };
  const h = aliasWorld(on);
  h.take();
  h.type(CAFE);
  h.type(String.fromCharCode(...new TextEncoder().encode("CAFÉ!")));
  assert.deepEqual(mudSent(h.take()), ["one character\r\n", "plugin\r\n"]);
  const off = aliasWorld({ value: false });
  off.take();
  off.type(CAFE);
  assert.deepEqual(mudSent(off.take()), ["two bytes\r\n"]);
});

test("a change of the setting while the world is open compiles every alias again, the plugins' too", () => {
  const on = { value: false };
  const h = aliasWorld(on);
  h.take();
  h.type(CAFE);
  assert.deepEqual(mudSent(h.take()), ["two bytes\r\n"]);
  on.value = true;
  h.core.aliasesUtf8Changed();
  h.type(CAFE);
  h.type(String.fromCharCode(...new TextEncoder().encode("CAFÉ!")));
  assert.deepEqual(mudSent(h.take()), ["one character\r\n", "plugin\r\n"]);
  on.value = false;
  h.core.aliasesUtf8Changed();
  h.type(CAFE);
  assert.deepEqual(mudSent(h.take()), ["two bytes\r\n"]);
});

test("an alias that no longer compiles by the new rule matches nothing, and the player is told", () => {
  const on = { value: false };
  const h = harness({
    aliasesUtf8: () => on.value,
    world(core) {
      core.model.options.setNumber("utf_8", 1);
      // A lone byte above 0x7F is not UTF-8, so PCRE refuses it with the UTF-8 option.
      core.model.aliases.add({ name: "bad", match: "^x\xe9$", regexp: true, send: "bad" });
    },
  });
  h.take();
  h.type("x\xe9");
  assert.deepEqual(mudSent(h.take()), ["bad\r\n"]);
  on.value = true;
  h.core.aliasesUtf8Changed();
  assert.equal(h.core.model.aliases.get("bad")?.regex, null);
  assert.ok(
    bufferTexts(h.core).some((l) => /The alias bad no longer compiles/.test(l)),
    bufferTexts(h.core).join("|"),
  );
  h.type("x\xe9");
  assert.deepEqual(mudSent(h.take()), ["x\xe9\r\n"]);
});

test("the setting changes nothing in a world that is not UTF-8", () => {
  const on = { value: true };
  const h = aliasWorld(on, false);
  h.take();
  h.type(CAFE);
  assert.deepEqual(mudSent(h.take()), ["two bytes\r\n"]);
  on.value = false;
  h.core.aliasesUtf8Changed();
  h.type(CAFE);
  assert.deepEqual(mudSent(h.take()), ["two bytes\r\n"]);
  assert.equal(h.core.patternsUtf8("alias"), false);
});

test("triggers match a UTF-8 world's characters with the setting on or off", () => {
  for (const value of [false, true]) {
    const on = { value: !value };
    const h = aliasWorld(on);
    on.value = value;
    h.core.aliasesUtf8Changed();
    h.take();
    h.mud(`${CAFE}\r\n`);
    assert.deepEqual(mudSent(h.take()), ["trigger matched\r\n"], `setting ${value}`);
    assert.equal(h.core.patternsUtf8("trigger"), true);
  }
});
