// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Starting up, opening a world, connecting and reading the MUD's lines, with
// the page and the engine running together.

import assert from "node:assert/strict";
import { test } from "node:test";
import { PAGE, together, worldFile } from "./harness.ts";

test("with the store in memory, the client starts, lists its worlds and warns that nothing will be saved", async () => {
  const t = await together();
  assert.equal(t.core.view.phase, "ready");
  assert.deepEqual(
    t.core.view.worlds.map((w) => [w.name, w.target]),
    [["Example MUD", "example"]],
  );
  assert.deepEqual(
    t.core.view.warnings.map((w) => w.id),
    ["no-storage"],
  );
  assert.match(t.core.view.warnings[0]?.text ?? "", /Nothing will be saved/);
  assert.equal(t.core.canStop, true);
});

test("there are no warnings when the store keeps its data", async () => {
  const t = await together({ kept: { persistent: true, evictionProtected: true } });
  assert.equal(t.core.view.phase, "ready");
  assert.deepEqual(t.core.view.warnings, []);
  assert.equal(t.core.canStop, true);
});

test("the page warns that nothing will be saved when storage is forced off", async () => {
  const t = await together({ forced: ["no-storage"] });
  assert.equal(t.core.view.phase, "ready");
  assert.deepEqual(t.engineSent("ready")[0]?.forced, ["no-storage"]);
  assert.deepEqual(
    t.core.view.warnings.map((w) => w.id),
    ["no-storage"],
  );
});

test("without shared memory the page warns before the engine answers, and scripts cannot be stopped", async () => {
  const t = await together({ found: { crossOriginIsolated: false }, manualStart: true });
  t.core.start(
    t.found,
    { stopSignal: null, answerWindow: null },
    PAGE,
    "http://127.0.0.1:8500/ui/index.html",
  );
  // These come from what the page found, before the engine has answered.
  assert.deepEqual(
    t.core.view.warnings.map((w) => w.id),
    ["no-dialogs", "no-stop"],
  );
  await t.until("the engine is ready", () => t.core.view.phase === "ready");
  assert.deepEqual(
    t.core.view.warnings.map((w) => w.id),
    ["no-storage", "no-dialogs", "no-stop"],
  );
  assert.match(
    t.core.view.warnings.find((w) => w.id === "no-dialogs")?.text ?? "",
    /Dialogs from scripts cannot work/,
  );
  assert.equal(t.core.canStop, false);
  const sent = t.env.sent.length;
  t.core.stop(true);
  assert.equal(t.env.sent.length, sent, "nothing is sent");
  assert.match(t.core.view.notices.at(-1)?.text ?? "", /cannot be stopped/);
});

test("the page follows a world as it opens, connects, disconnects and closes", async () => {
  const t = await together();
  const said: string[] = [];
  const world = t.core.view.worlds[0]?.file;
  assert.ok(world !== undefined);
  t.core.openWorld(world);
  await t.until("the world is opening or open", () => t.core.view.world.state !== "none");
  await t.until("the world is open", () => t.core.view.world.state === "open");
  assert.equal(t.core.view.worldText, "Example MUD");
  assert.equal(t.core.view.encoding, "windows-1252");
  assert.ok(
    t.engineSent("status").some((s) => s.world.state === "opening"),
    "the engine said it was opening first",
  );
  t.core.connect();
  await t.settle();
  said.push(t.core.view.connectionText);
  t.wires.last().connect();
  await t.settle();
  said.push(t.core.view.connectionText);
  assert.equal(t.wires.last().target, "example");
  t.core.disconnect();
  await t.settle();
  said.push(t.core.view.connectionText);
  assert.deepEqual(said, ["Connecting…", "Connected.", "Disconnected (code 1000)."]);
  t.core.closeWorld();
  await t.settle();
  assert.equal(t.core.view.worldText, "No world open.");
});

test("the MUD's lines show as they arrive, along with prompts, echoes and notes, and omitted lines are removed", async () => {
  const t = await together({
    files: {
      "worlds\\Example.mcl": worldFile({
        rest: `<triggers>
<trigger enabled="y" match="A dark room." send_to="12" sequence="100"><send>Note("[mapper] room 1234")</send></trigger>
<trigger enabled="y" match="^hidden" regexp="y" omit_from_output="y" sequence="100"></trigger>
</triggers>`,
      }),
    },
  });
  await t.open();
  await t.connect();
  const out = t.env.output;
  const before = out.order.length;
  const shown = (): string[] => t.lines().slice(before);

  await t.mud("Welcome to \x1b[1;32mthe Example MUD.\x1b[0m\r\n<100hp ");
  assert.deepEqual(shown(), ["Welcome to the Example MUD.", "<100hp "]);
  const [welcome, prompt] = out.order.slice(before) as [number, number];
  assert.deepEqual(
    out.views.get(welcome)?.segments.map((s) => [s.text, s.fore, s.bold]),
    [
      ["Welcome to ", "#c0c0c0", false],
      ["the Example MUD.", "#00ff00", true],
    ],
  );
  assert.equal(out.views.get(prompt)?.open, true, "the prompt shows before its line ends");

  await t.mud("50mn> ");
  assert.equal(out.text(prompt), "<100hp 50mn> ");
  assert.deepEqual(out.calls.slice(-1), [`replace ${prompt}`], "updated in place");

  await t.type("look");
  assert.equal(out.views.get(prompt)?.open, false, "the command ends the prompt's line");
  assert.equal(t.sentToMud(), "look\r\n");
  assert.deepEqual(shown(), ["Welcome to the Example MUD.", "<100hp 50mn> ", "look"]);

  await t.mud("A dark room.\r\nhidden thing");
  assert.deepEqual(shown().slice(-3), ["A dark room.", "[mapper] room 1234", "hidden thing"]);
  const hidden = out.order.at(-1);
  assert.equal(out.views.get(hidden ?? 0)?.open, true);

  // The line was already showing when it ended, so the trigger takes it away.
  await t.mud(" more\r\n");
  assert.deepEqual(out.calls.slice(-1), [`remove ${hidden}`]);
  assert.deepEqual(shown(), [
    "Welcome to the Example MUD.",
    "<100hp 50mn> ",
    "look",
    "A dark room.",
    "[mapper] room 1234",
  ]);
  assert.deepEqual(
    t.core.output.lines.map((l) => l.line.id),
    out.order,
    "the page's model holds the lines the output shows",
  );
});
