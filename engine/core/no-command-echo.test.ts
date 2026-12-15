// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Display > No Command Echo chosen by the player stops only what MUSHclient's
// flag stops (the echo of what is sent, and typed lines in the history);
// the MUD turning echo off keeps the secret-line rules. One menu item
// toggles both causes as MUSHclient's one flag.

import assert from "node:assert/strict";
import { test } from "node:test";
import { bufferTexts, harness, type HarnessOptions } from "./testing.test.ts";

function mudSent(trace: readonly string[]): string[] {
  return trace.filter((t) => t.startsWith("mud ")).map((t) => JSON.parse(t.slice(4)) as string);
}

const WORLD: HarnessOptions = {
  world(core) {
    const o = core.model.options;
    o.setNumber("display_my_input", 1);
    o.setNumber("log_input", 1);
    o.setNumber("enable_command_stack", 1);
    o.setNumber("enable_speed_walk", 1);
    o.setAlpha("script_prefix", "/");
    o.setNumber("enable_scripts", 1);
    core.model.aliases.add({ name: "a", match: "zz", send: "sent by alias" });
  },
};

test("the player's No Command Echo: lines are handled as usual, sent and logged, not echoed", () => {
  const h = harness(WORLD);
  h.core.toggleNoEcho();
  assert.equal(h.core.facts.playerNoEcho, true);
  assert.equal(h.core.facts.noEcho, false);
  h.take();
  h.type("zz");
  h.type("one;two");
  h.type("#2n");
  h.type("/print(1)");
  const t = h.take();
  assert.deepEqual(mudSent(t), [
    "sent by alias\r\n",
    "one\r\n",
    "two\r\n",
    "north\r\n",
    "north\r\n",
  ]);
  assert.deepEqual(
    t.filter((x) => x.startsWith("run")),
    ["run world [Command line] print(1)"],
  );
  const shown = bufferTexts(h.core);
  for (const text of ["sent by alias", "one", "two", "zz"]) {
    assert.ok(!shown.some((l) => l.includes(text)), `${text} not echoed: ${shown.join("|")}`);
  }
  // Logged as the options say (MUSHclient writes what it sends when input is logged).
  const log = h.logWriter.files.get("harness.log") ?? "";
  assert.match(log, /sent by alias/);
  assert.match(log, /one/);
  // The last command sent is remembered as usual.
  assert.equal(h.core.facts.lastCommandSent, "north\r\n");
});

test("the player's No Command Echo keeps typed lines out of the history unless always recorded", () => {
  const h = harness(WORLD);
  h.type("first");
  h.core.toggleNoEcho();
  h.type("hidden");
  assert.deepEqual(h.core.commandHistory(), ["first"]);
  // SendPush adds whatever the echo, as MUSHclient's document-level history does.
  h.core.sendPush("pushed");
  assert.deepEqual(h.core.commandHistory(), ["first", "pushed"]);
  h.core.model.options.setNumber("always_record_command_history", 1);
  h.type("kept");
  assert.deepEqual(h.core.commandHistory(), ["first", "pushed", "kept"]);
  h.core.toggleNoEcho();
  h.core.model.options.setNumber("always_record_command_history", 0);
  h.type("back");
  assert.deepEqual(h.core.commandHistory(), ["first", "pushed", "kept", "back"]);
  assert.ok(
    bufferTexts(h.core).some((l) => l === "back"),
    "echoed again",
  );
});

test("SendImmediate is echoed under the player's No Command Echo, as DoSendMsg does not test it", () => {
  const h = harness(WORLD);
  h.core.toggleNoEcho();
  h.core.sendImmediate("straight");
  h.core.send("queued");
  h.loop.run();
  const shown = bufferTexts(h.core);
  assert.ok(
    shown.some((l) => l === "straight"),
    shown.join("|"),
  );
  assert.ok(!shown.some((l) => l === "queued"), shown.join("|"));
});

test("the MUD's echo off keeps every password rule, the player's cause or not", () => {
  const h = harness(WORLD);
  const d = h.decoders[0]!;
  h.core.toggleNoEcho();
  d.setEcho(false);
  assert.equal(h.core.facts.noEcho, true);
  assert.equal(h.core.facts.playerNoEcho, true);
  h.take();
  h.type("one;two");
  h.type("/print(2)");
  h.type("zz");
  const t = h.take();
  // One literal line each: no command stack, no script prefix. Aliases are
  // still matched, as on any secret line, and what they send is secret too.
  assert.deepEqual(mudSent(t), ["one;two\r\n", "/print(2)\r\n", "sent by alias\r\n"]);
  assert.deepEqual(
    t.filter((x) => x.startsWith("run")),
    [],
  );
  assert.deepEqual(h.core.commandHistory(), []);
  const log = h.logWriter.files.get("harness.log") ?? "";
  assert.ok(!/one;two|print|sent by alias/.test(log), log);
  assert.ok(!bufferTexts(h.core).some((l) => /one;two|print|sent by alias/.test(l)));
});

test("choosing No Command Echo while either cause holds clears both; the MUD's clearing is reported", () => {
  const h = harness(WORLD);
  const d = h.decoders[0]!;
  // the MUD's cause alone
  d.setEcho(false);
  assert.deepEqual(h.output.echoes, [true]);
  h.core.toggleNoEcho();
  assert.equal(h.core.facts.noEcho, false);
  assert.equal(h.core.facts.playerNoEcho, false);
  assert.deepEqual(h.output.echoes, [true, false]);
  // the password rules end with it: stacking works and the line is echoed
  h.take();
  h.type("a;b");
  assert.deepEqual(mudSent(h.take()), ["a\r\n", "b\r\n"]);
  assert.ok(bufferTexts(h.core).some((l) => l === "a"));
  // both causes
  h.core.toggleNoEcho();
  d.setEcho(false);
  h.core.toggleNoEcho();
  assert.equal(h.core.facts.noEcho, false);
  assert.equal(h.core.facts.playerNoEcho, false);
  // unticked: sets only the player's
  h.core.toggleNoEcho();
  assert.equal(h.core.facts.noEcho, false);
  assert.equal(h.core.facts.playerNoEcho, true);
  assert.deepEqual(h.output.echoes, [true, false, true, false]);
});

test("the MUD turning echo on clears the player's cause too; a new connection starts with neither", () => {
  const h = harness(WORLD);
  const d = h.decoders[0]!;
  h.core.toggleNoEcho();
  d.setEcho(true);
  assert.equal(h.core.facts.playerNoEcho, false);
  h.core.toggleNoEcho();
  h.core.submit({ kind: "disconnected" });
  h.loop.run();
  assert.equal(h.core.facts.playerNoEcho, true, "kept while not connected, as MUSHclient keeps it");
  h.core.submit({ kind: "connected" });
  h.loop.run();
  assert.equal(h.core.facts.playerNoEcho, false);
});
