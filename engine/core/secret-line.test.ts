// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// A line typed while the MUD has echo off (a password) is a secret line: sent
// to the MUD as one literal line and kept, shown and dumped nowhere else,
// whichever way the echo state moves between typing and sending.

import assert from "node:assert/strict";
import { test } from "node:test";
import { bufferTexts, harness, str } from "./testing.test.ts";
import type { Harness } from "./testing.test.ts";

const PASSWORD = "hunter2";

function mudSent(trace: readonly string[]): string[] {
  return trace.filter((t) => t.startsWith("mud ")).map((t) => JSON.parse(t.slice(4)) as string);
}

/** True when the password is anywhere but on the wire: buffer, log, notes, notepads. */
function keptSomewhere(h: Harness, trace: readonly string[], secret = PASSWORD): string[] {
  const where: string[] = [];
  if (bufferTexts(h.core).some((l) => l.includes(secret))) where.push("buffer");
  if ((h.logWriter.files.get("harness.log") ?? "").includes(secret)) where.push("log");
  if (trace.some((t) => !t.startsWith("mud ") && t.includes(secret))) where.push("trace");
  if (h.core.commandHistory().includes(secret)) where.push("history");
  if (h.core.facts.lastCommandSent.includes(secret)) where.push("last command");
  return where;
}

test("an alias with echo alias set neither shows nor logs a secret line", () => {
  const h = harness({
    world(core) {
      core.model.options.setNumber("log_input", 1);
      core.model.options.setNumber("display_my_input", 1);
      core.model.aliases.add({ name: "all", match: "*", send: "%1", echo_alias: true });
    },
  });
  h.decoders[0]!.setEcho(false);
  h.take();
  h.type(PASSWORD);
  const t = h.take();
  assert.deepEqual(mudSent(t), [`${PASSWORD}\r\n`], "the alias still matches and sends");
  assert.deepEqual(keptSomewhere(h, t), []);
});

test("a secret line queued behind a speedwalk delay is not dumped once echo is back on", () => {
  const h = harness({});
  const d = h.decoders[0]!;
  h.core.model.options.setNumber("speed_walk_delay", 100);
  h.core.setDebugPackets(true);
  h.core.queue("n", false);
  d.setEcho(false);
  h.type(PASSWORD);
  d.setEcho(true);
  h.take();
  h.loop.advance(500);
  h.loop.run();
  const t = h.take();
  assert.ok(mudSent(t).includes(`${PASSWORD}\r\n`), "sent");
  const pads = t.filter((x) => x.startsWith("notepad"));
  assert.ok(pads.length > 0, "the packets are dumped");
  assert.ok(!pads.some((x) => x.includes(PASSWORD) || x.includes("68 75 6e")), pads.join("\n"));
  // the secret packet's heading gives no byte count (it would give the length away)
  const headings = pads.filter((x) => x.includes("Sent  packet"));
  assert.equal(headings.length, 2, headings.join("\n"));
  assert.match(headings[0]!, /\(3 bytes\)/, "the speedwalk's own packet as usual");
  assert.match(headings[1]!, /\(not shown: echo was off\)/);
  assert.ok(!/\(9 bytes\)/.test(headings[1]!));
});

test("a secret line gets no auto-say", () => {
  const h = harness({
    world(core) {
      core.model.options.setNumber("enable_auto_say", 1);
    },
  });
  h.decoders[0]!.setEcho(false);
  h.take();
  h.type(PASSWORD);
  assert.deepEqual(mudSent(h.take()), [`${PASSWORD}\r\n`]);
});

test("a secret line is not split by the command stack", () => {
  const h = harness({
    world(core) {
      core.model.options.setNumber("enable_command_stack", 1);
    },
  });
  h.decoders[0]!.setEcho(false);
  h.take();
  h.type("abc;def");
  assert.deepEqual(mudSent(h.take()), ["abc;def\r\n"]);
});

test("a secret line is not a speedwalk, and a bad one gets no note quoting it", () => {
  const h = harness({
    world(core) {
      core.model.options.setNumber("enable_speed_walk", 1);
      core.model.options.setAlpha("speed_walk_prefix", "#");
    },
  });
  h.decoders[0]!.setEcho(false);
  h.take();
  h.type("#3n");
  h.type("#3q");
  const t = h.take();
  assert.deepEqual(mudSent(t), ["#3n\r\n", "#3q\r\n"]);
  assert.deepEqual(keptSomewhere(h, t, "#3q"), []);
  assert.ok(!bufferTexts(h.core).some((l) => l.includes("q")), bufferTexts(h.core).join("|"));
});

test("a secret line starting with the script prefix is sent, not run as a script", () => {
  const h = harness({
    world(core) {
      core.model.options.setAlpha("script_prefix", "/");
      core.model.options.setNumber("enable_scripts", 1);
    },
  });
  h.decoders[0]!.setEcho(false);
  h.take();
  h.type("/pass word");
  const t = h.take();
  assert.deepEqual(mudSent(t), ["/pass word\r\n"]);
  assert.deepEqual(
    t.filter((x) => x.startsWith("run")),
    [],
  );
});

test("an alias that matched a secret line forgets the match once its script has run", () => {
  const during: string[] = [];
  const h = harness({
    world(core) {
      core.model.aliases.add({ name: "pw", match: "*", send: "%1", script: "f" });
    },
  });
  const item = () => h.core.model.aliases.ordered()[0]!;
  h.scripts.define(null, "f", ({ args }) => {
    during.push(str(args[1]));
    during.push(item().lastMatch === null ? "no match" : "match kept");
  });
  h.decoders[0]!.setEcho(false);
  h.take();
  h.type(PASSWORD);
  assert.deepEqual(during, [PASSWORD, "match kept"], "the script gets the line during its call");
  assert.equal(item().lastMatch, null);
  assert.equal(item().kept, null);
  // a line typed with echo on is remembered as before
  h.decoders[0]!.setEcho(true);
  h.type("look");
  assert.notEqual(item().lastMatch, null);
});

test("plugins' command callbacks still receive a secret line, as documented", () => {
  const seen: string[] = [];
  const h = harness({
    plugins: [
      {
        id: "p",
        setup: (_c, _p, s) => {
          for (const name of ["OnPluginCommand", "OnPluginSend"]) {
            s.define("p", name, ({ args }) => {
              seen.push(`${name} ${str(args[0])}`);
              return [true];
            });
          }
          s.define("p", "OnPluginCommandEntered", ({ args }) => {
            seen.push(`OnPluginCommandEntered ${str(args[0])}`);
            return [args[0]!];
          });
        },
      },
    ],
  });
  h.decoders[0]!.setEcho(false);
  h.take();
  h.type(PASSWORD);
  assert.deepEqual(seen, [
    `OnPluginCommandEntered ${PASSWORD}`,
    `OnPluginCommand ${PASSWORD}`,
    `OnPluginSend ${PASSWORD}`,
  ]);
  assert.deepEqual(mudSent(h.take()), [`${PASSWORD}\r\n`]);
});

test("a line the page marked secret is secret though echo is already back on", () => {
  const h = harness({
    world(core) {
      core.model.options.setNumber("log_input", 1);
      core.model.options.setNumber("display_my_input", 1);
      core.model.aliases.add({ name: "all", match: "*", send: "%1", echo_alias: true });
    },
  });
  h.core.setDebugPackets(true);
  h.take();
  // typed while masked, sent after WONT ECHO reached the core
  h.type(PASSWORD, true);
  const t = h.take();
  assert.deepEqual(mudSent(t), [`${PASSWORD}\r\n`]);
  assert.deepEqual(keptSomewhere(h, t), []);
  assert.deepEqual(h.output.forgotten, [], "the page knew: nothing to forget");
});

test("a line the page did not mark, taken while echo is off, is secret and the page told to forget it", () => {
  const h = harness({
    world(core) {
      core.model.options.setNumber("log_input", 1);
      core.model.options.setNumber("display_my_input", 1);
    },
  });
  // typed before the page heard of WILL ECHO
  h.decoders[0]!.setEcho(false);
  h.take();
  h.type(PASSWORD);
  const t = h.take();
  assert.deepEqual(mudSent(t), [`${PASSWORD}\r\n`]);
  assert.deepEqual(keptSomewhere(h, t), []);
  assert.deepEqual(h.output.forgotten, [PASSWORD]);
  // a marked line is not forgotten again
  h.type(PASSWORD, true);
  assert.deepEqual(h.output.forgotten, [PASSWORD]);
});

test("the core reports each change of echo as it happens, a second WILL ECHO not again", () => {
  const h = harness({});
  const d = h.decoders[0]!;
  d.setEcho(false);
  d.setEcho(false);
  assert.deepEqual(h.output.echoes, [true]);
  h.type(PASSWORD);
  assert.deepEqual(h.output.forgotten, [PASSWORD], "still secret after the second");
  d.setEcho(true);
  assert.deepEqual(h.output.echoes, [true, false]);
});

test("echo off ends with the connection: after a disconnect nothing is taken as secret", () => {
  const h = harness({
    world(core) {
      core.model.options.setNumber("display_my_input", 1);
    },
  });
  h.decoders[0]!.setEcho(false);
  h.core.submit({ kind: "disconnected" });
  h.loop.run();
  assert.equal(h.core.facts.noEcho, false);
  assert.deepEqual(h.output.echoes, [true, false]);
  // reconnected: a line typed is echoed as usual
  h.core.submit({ kind: "connected" });
  h.loop.run();
  h.take();
  h.type("look");
  assert.ok(bufferTexts(h.core).some((l) => l.includes("look")));
  assert.deepEqual(h.output.forgotten, []);
});

test("a secret line typed while the module is being rebuilt is still sent unechoed", () => {
  const h = harness({
    world(core) {
      core.model.options.setNumber("display_my_input", 1);
      core.model.options.setNumber("log_input", 1);
    },
  });
  h.decoders[0]!.setEcho(false);
  h.scripts.die();
  h.core.submit({
    kind: "page",
    run: () => h.core.execute("x"),
  });
  h.loop.run();
  h.take();
  h.type(PASSWORD);
  const t = h.take();
  assert.ok(mudSent(t).includes(`${PASSWORD}\r\n`), t.join("\n"));
  assert.deepEqual(keptSomewhere(h, t), []);
});
