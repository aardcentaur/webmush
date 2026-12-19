// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The page's part in managing worlds and their data, against a scripted
// engine that answers each request: making a world and listing them again,
// deleting one, asking the browser to keep the data, the store's level, and
// the world's options (read, changed, saved) and what they change on the page.

import assert from "node:assert/strict";
import { test } from "node:test";
import { PROTOCOL_VERSION } from "../protocol/envelope.ts";
import type { Line } from "../protocol/lines.ts";
import type { PageToEngine } from "../protocol/messages.ts";
import type { RequestMessage, RequestOp } from "../protocol/requests.ts";
import type { WorldEntry } from "../protocol/startup.ts";
import { PageCore } from "./core.ts";
import { FakeEnv } from "./fakes.test.ts";
import { keypadCommand } from "./history.ts";
import { asciiBytes } from "./text.ts";

const V = PROTOCOL_VERSION;
const b = asciiBytes;
const A: WorldEntry = { file: b("worlds\\Alpha.mcl"), name: b("Alpha"), target: b("amethyst") };

type Answer =
  | { ok: unknown }
  | {
      error: { code: "not-found" | "rejected" | "failed"; message: string };
    };

/** An engine that answers each request at once from `answers`, by op. */
class ScriptedEnv extends FakeEnv {
  core: PageCore | null = null;
  answers: Partial<Record<RequestOp, (m: RequestMessage) => Answer>> = {};
  requests: RequestMessage[] = [];

  override post(message: PageToEngine, transfer: ArrayBuffer[]): void {
    super.post(message, transfer);
    if (message.kind !== "request") return;
    this.requests.push(message);
    const answer = this.answers[message.request.op]?.(message);
    if (answer === undefined) return;
    queueMicrotask(() =>
      this.core?.receive({
        version: V,
        kind: "reply",
        id: message.id,
        op: message.request.op,
        ...("ok" in answer
          ? { outcome: "ok", result: answer.ok }
          : { outcome: "error", error: answer.error }),
      }),
    );
  }

  ops(): string[] {
    return this.requests.map((r) => r.request.op);
  }
}

function ready(worlds: WorldEntry[] = [A], degraded: "not-persistent"[] = []) {
  const env = new ScriptedEnv();
  const core = new PageCore(env);
  env.core = core;
  core.start(
    { crossOriginIsolated: true, privateFileSystem: true, workers: true },
    { stopSignal: null, answerWindow: null },
    {
      output: { width: 800, height: 600, columns: 100, rows: 35 },
      font: { family: "monospace", size: 14, charWidth: 8, lineHeight: 17 },
      focused: true,
      colourScheme: "dark",
      devicePixelRatio: 1,
    },
    "http://127.0.0.1:8400/ui/",
  );
  core.receive({ version: V, kind: "ready", worlds, degraded });
  env.take();
  return { env, core };
}

test("the list carries each world's target from ready", () => {
  const { core } = ready();
  assert.deepEqual(
    core.view.worlds.map((w) => [w.name, w.target]),
    [["Alpha", "amethyst"]],
  );
});

test("making a world asks the engine, then lists the worlds again", async () => {
  const { env, core } = ready();
  const made: WorldEntry = { file: b("worlds\\Beta.mcl"), name: b("Beta"), target: b("skeleton") };
  env.answers.createWorld = () => ({ ok: { world: made } });
  env.answers.listWorlds = () => ({ ok: { worlds: [A, made] } });
  assert.equal(await core.makeWorld("Beta", "skeleton"), null);
  assert.deepEqual(env.ops(), ["createWorld", "listWorlds"]);
  const create = env.requests[0]?.request;
  assert.ok(create?.op === "createWorld");
  assert.deepEqual(
    [create.name, create.target, create.encoding],
    [b("Beta"), b("skeleton"), undefined],
  );
  assert.deepEqual(
    core.view.worlds.map((w) => [w.name, w.target]),
    [
      ["Alpha", "amethyst"],
      ["Beta", "skeleton"],
    ],
  );
});

test("a world the engine refuses to make says why, and the list is not asked for", async () => {
  const { env, core } = ready();
  env.answers.createWorld = () => ({
    error: { code: "rejected", message: "a world with that name exists" },
  });
  assert.equal(await core.makeWorld("alpha", "amethyst"), "a world with that name exists");
  assert.deepEqual(env.ops(), ["createWorld"]);
});

test("a made world is shown even if the list then cannot be read", async () => {
  const { env, core } = ready();
  const made: WorldEntry = { file: b("worlds\\Beta.mcl"), name: b("Beta"), target: b("x") };
  env.answers.createWorld = () => ({ ok: { world: made } });
  env.answers.listWorlds = () => ({ error: { code: "failed", message: "busy" } });
  assert.equal(await core.makeWorld("Beta", "x"), null);
  assert.deepEqual(
    core.view.worlds.map((w) => w.name),
    ["Alpha", "Beta"],
  );
});

test("deleting a world asks the engine and lists again; a refusal is passed on as said", async () => {
  const { env, core } = ready();
  env.answers.deleteWorld = () => ({
    error: { code: "rejected", message: "close the world before deleting it" },
  });
  assert.equal(await core.deleteWorld(A.file), "close the world before deleting it");
  assert.deepEqual(core.view.worlds.length, 1);
  env.answers.deleteWorld = () => ({ ok: {} });
  env.answers.listWorlds = () => ({ ok: { worlds: [] } });
  assert.equal(await core.deleteWorld(A.file), null);
  assert.deepEqual(env.ops(), ["deleteWorld", "deleteWorld", "listWorlds"]);
  assert.deepEqual(core.view.worlds, []);
});

test("asked to keep the data, the page asks the browser on the player's click and tells the engine", async () => {
  const { env, core } = ready([A], ["not-persistent"]);
  assert.deepEqual(
    core.view.warnings.map((w) => w.id),
    ["not-persistent"],
  );
  core.receive({ version: V, kind: "requestPersistence" });
  assert.deepEqual(core.view.persistence, { state: "ask" });
  assert.deepEqual(core.view.warnings, [], "the question stands in for the warning");
  assert.deepEqual(env.take(), [], "nothing is asked before the click");
  await core.askPersistence(() => Promise.resolve(true));
  assert.deepEqual(core.view.persistence, { state: "granted" });
  assert.deepEqual(env.take(), [{ version: V, kind: "persistenceResult", granted: true }]);
  core.dismissPersistence();
  assert.equal(core.view.persistence, null);
  assert.deepEqual(core.view.warnings, [], "granted: the warning does not come back");
});

test("a false answer closes the notice and shows no warning", async () => {
  const { env, core } = ready([A], ["not-persistent"]);
  core.receive({ version: V, kind: "requestPersistence" });
  await core.askPersistence(() => Promise.resolve(false));
  assert.equal(core.view.persistence, null);
  assert.deepEqual(core.view.warnings, []);
  assert.deepEqual(env.take(), [{ version: V, kind: "persistenceResult", granted: false }]);
});

test("a browser with no way to ask, and an error, are each reported as not granted", async () => {
  for (const [persist, state] of [
    [null, "unavailable"],
    [() => Promise.reject(new Error("blocked")), "failed"],
  ] as const) {
    const { env, core } = ready([A], ["not-persistent"]);
    core.receive({ version: V, kind: "requestPersistence" });
    await core.askPersistence(persist);
    assert.equal(core.view.persistence?.state, state);
    assert.deepEqual(env.take(), [{ version: V, kind: "persistenceResult", granted: false }]);
    // Closed once read, the answer does not come back by itself as a session warning.
    core.dismissPersistence();
    assert.deepEqual(core.view.warnings, []);
    core.receive({ version: V, kind: "requestPersistence" });
    assert.equal(core.view.persistence, null, "the question is asked once a session");
  }
});

test("Not now brings the session warning back, and it can be closed for the session", () => {
  const { core } = ready([A], ["not-persistent"]);
  core.receive({ version: V, kind: "requestPersistence" });
  core.dismissPersistence();
  assert.deepEqual(
    core.view.warnings.map((w) => w.id),
    ["not-persistent"],
  );
  core.dismissWarning("not-persistent");
  assert.deepEqual(core.view.warnings, []);
});

test("the store's level is kept while low or full and forgotten at ok", () => {
  const { env, core } = ready();
  core.receive({ version: V, kind: "storageSpace", used: 50, quota: 60, level: "low" });
  assert.deepEqual(core.view.space, { level: "low", used: 50, quota: 60 });
  core.receive({ version: V, kind: "storageSpace", used: 60, quota: 60, level: "full" });
  assert.equal(core.view.space?.level, "full");
  core.receive({ version: V, kind: "storageSpace", used: 10, quota: 60, level: "ok" });
  assert.equal(core.view.space, null);
  assert.ok(env.parts.filter((p) => p === "space").length >= 3);
});

const line = (id: number): Line => ({
  id,
  kind: "mud",
  text: b(`line ${id}`),
  runs: [{ length: 6, fore: 0xc0c0c0, back: 0, flags: 0, link: null }],
  ended: true,
  time: 0,
});

test("a world's own options change the input line, the keypad and the scrollback", async () => {
  const { env, core } = ready();
  const keypadOf =
    () =>
    (code: string, key: string, ctrl = false) =>
      keypadCommand(core.history.options, { code, key, modified: false, ctrl });
  // With MUSHclient's defaults.
  let pad = keypadOf();
  assert.equal(pad("Numpad5", "5"), "WHO");
  assert.equal(pad("Numpad8", "8", true), null, "an empty Ctrl string is left to the browser");
  assert.equal(core.history.options.autoRepeat, false);
  assert.equal(core.output.limit, 5000);
  env.answers.getOptions = () => ({
    ok: {
      options: {
        auto_repeat: 1,
        max_output_lines: 200,
        "keypad:5": b("glance"),
        "keypad:Ctrl+8": b("run north"),
      },
    },
  });
  core.receive({
    version: V,
    kind: "lines",
    changes: Array.from({ length: 300 }, (_, i) => ({ op: "finish" as const, line: line(i + 1) })),
  });
  await core.loadWorldOptions();
  pad = keypadOf();
  assert.equal(pad("Numpad5", "5"), "glance");
  assert.equal(pad("Numpad8", "8", true), "run north");
  assert.equal(pad("Numpad8", "8"), "north", "a key the world does not set keeps its default");
  assert.deepEqual(core.sendCommand("kill rat"), {
    kind: "set",
    text: "kill rat",
    selectAll: true,
  });
  assert.equal(core.output.limit, 200);
  assert.equal(core.output.size, 200, "the oldest lines beyond the world's limit are dropped");
  assert.equal(core.output.lines[0]?.line.id, 101);
});

test("a scrollback the page fixed is not changed by the world", async () => {
  const env = new ScriptedEnv();
  const core = new PageCore(env, { scrollback: 100000 });
  env.core = core;
  env.answers.getOptions = () => ({ ok: { options: { max_output_lines: 200 } } });
  await core.loadWorldOptions();
  assert.equal(core.output.limit, 100000);
});

test("changing options sends only the change, applies the engine's answer, then saves the world", async () => {
  const { env, core } = ready();
  env.answers.setOptions = (m) => {
    assert.ok(m.request.op === "setOptions");
    assert.deepEqual(m.request.options, { auto_repeat: 1 });
    return { ok: { options: { auto_repeat: 1 } } };
  };
  env.answers.saveWorld = () => ({ ok: { savedAt: 1 } });
  assert.deepEqual(await core.changeOptions({ auto_repeat: 1 }), { problem: null, saved: true });
  assert.deepEqual(env.ops(), ["setOptions", "saveWorld"]);
  assert.equal(core.history.options.autoRepeat, true);
  assert.deepEqual(core.view.notices, []);
});

test("a failed save is said in the notices; a refused change is not saved", async () => {
  const { env, core } = ready();
  env.answers.setOptions = () => ({ ok: { options: {} } });
  env.answers.saveWorld = () => ({ error: { code: "failed", message: "disk is full" } });
  assert.deepEqual(await core.changeOptions({ auto_repeat: 1 }), { problem: null, saved: false });
  assert.match(core.view.notices.at(-1)?.text ?? "", /could not be saved: disk is full/);
  env.requests = [];
  env.answers.setOptions = () => ({ error: { code: "rejected", message: "no option frog" } });
  assert.deepEqual(await core.changeOptions({ frog: 1 }), {
    problem: "no option frog",
    saved: false,
  });
  assert.deepEqual(env.ops(), ["setOptions"]);
});

test("the world's options are forgotten when it closes", async () => {
  const { env, core } = ready();
  env.answers.getOptions = () => ({ ok: { options: { auto_repeat: 1 } } });
  await core.loadWorldOptions();
  assert.notEqual(core.view.worldOptions, null);
  core.receive({
    version: V,
    kind: "status",
    world: { state: "none" },
    connection: { state: "disconnected" },
    lines: 0,
  });
  assert.equal(core.view.worldOptions, null);
});

// --- A client for one MUD --------------------------------------------------------------------

const ACME = {
  mode: "single" as const,
  target: "amethyst",
  world: "worlds\\Amethyst.mcl",
  title: "Amethyst",
  knownSites: ["amethystmud.example"],
  skipPlugins: ["Automatic_Backup.xml"],
  maskTypingDefault: false,
  webAccess: [],
};

function single(exists: boolean) {
  const env = new ScriptedEnv();
  const core = new PageCore(env);
  env.core = core;
  core.start(
    { crossOriginIsolated: true, privateFileSystem: true, workers: true },
    { stopSignal: null, answerWindow: null },
    {
      output: { width: 800, height: 600, columns: 100, rows: 35 },
      font: { family: "monospace", size: 14, charWidth: 8, lineHeight: 17 },
      focused: true,
      colourScheme: "dark",
      devicePixelRatio: 1,
    },
    "http://127.0.0.1:8400/ui/",
    ACME,
  );
  const start = env.take()[0];
  core.receive({
    version: V,
    kind: "ready",
    worlds: [],
    degraded: [],
    client: { world: b("worlds\\Amethyst.mcl"), exists, chosen: false },
  });
  return { env, core, start };
}

test("a client for one MUD tells the engine its MUD at start, opens its world by itself and connects", () => {
  const { env, core, start } = single(true);
  assert.ok(start?.kind === "start");
  assert.equal(start.client?.target, "amethyst");
  const opened = env.take();
  assert.deepEqual(
    opened.map((m) => m.kind),
    ["openWorld"],
  );
  const file = b("worlds\\Amethyst.mcl");
  const status = (world: unknown, connection: unknown) =>
    core.receive({ version: V, kind: "status", world, connection, lines: 0 });
  status({ state: "opening", file, progress: "x" }, { state: "disconnected" });
  assert.deepEqual(env.take(), []);
  status(
    { state: "open", file, name: b("Amethyst"), encoding: "windows-1252" },
    { state: "disconnected" },
  );
  assert.deepEqual(
    env.take().map((m) => m.kind),
    ["connect"],
  );
  // Only once: a later disconnect is the player's, and stays.
  status(
    { state: "open", file, name: b("Amethyst"), encoding: "windows-1252" },
    { state: "closed", reason: { kind: "client-closed", code: 1000 }, at: 1 },
  );
  assert.deepEqual(env.take(), []);
});

test("a client for one MUD whose world file is missing opens nothing; a chosen file opens", async () => {
  const { env, core } = single(false);
  assert.deepEqual(env.take(), []);
  assert.equal(core.view.clientWorld?.exists, false);
  env.answers.useWorld = () => ({
    ok: { world: b("worlds\\Mine.mcl"), exists: true, chosen: true },
  });
  assert.equal(await core.useWorld(b("worlds\\Mine.mcl")), null);
  core.openClientWorld();
  const sent = env.take().filter((m) => m.kind !== "request");
  assert.deepEqual(
    sent.map((m) => m.kind),
    ["openWorld"],
  );
  env.answers.useWorld = () => ({ error: { code: "rejected", message: "Not a world." } });
  assert.deepEqual(await core.useWorld(b("x")), { problem: "Not a world.", detail: null });
});

test("SetCommandWindowHeight's height reaches the page's input line", () => {
  const { env, core } = ready();
  core.receive({
    version: V,
    kind: "effect",
    effect: { effect: "commandWindow", action: { op: "height", height: 0 } },
  });
  assert.deepEqual(env.controlled, ["input height 0"]);
});

test("the store's file figures read into the view", async () => {
  const { env, core } = ready([A]);
  assert.equal(core.view.files, null);
  env.answers.storageUsage = () => ({
    ok: {
      used: 1,
      quota: null,
      persistent: true,
      evictionProtected: null,
      ownFiles: 300,
      fileBudget: 221,
      handleLimit: 253,
    },
  });
  assert.equal(await core.checkFiles(), null);
  assert.deepEqual(core.view.files, { own: 300, budget: 221, limit: 253 });
  // an engine that does not give the figures
  env.answers.storageUsage = () => ({
    ok: { used: 1, quota: null, persistent: true, evictionProtected: null },
  });
  assert.equal(await core.checkFiles(), null);
  assert.equal(core.view.files, null);
  env.answers.storageUsage = () => ({ error: { code: "failed", message: "no store" } });
  assert.equal(await core.checkFiles(), "no store");
});

test("a keypad string changed on the Keypad page is what the key sends at once; the switch off stops it", async () => {
  const { env, core } = ready();
  const pad = (code: string, key: string, ctrl = false) =>
    keypadCommand(core.history.options, { code, key, modified: false, ctrl });
  assert.equal(pad("Numpad8", "8"), "north");
  let sent: Record<string, unknown> = {};
  env.answers.saveWorld = () => ({ ok: { savedAt: 1 } });
  env.answers.setOptions = (m) => {
    sent = (m.request as { options: Record<string, unknown> }).options;
    return {
      ok: {
        options: {
          keypad_enable: sent["keypad_enable"] ?? 1,
          "keypad:8": sent["keypad:8"] ?? b("north"),
          "keypad:Ctrl+8": sent["keypad:Ctrl+8"] ?? b(""),
        },
      },
    };
  };
  const changed = await core.changeOptions({ "keypad:8": b("run north") });
  assert.equal(changed.problem, null);
  assert.equal(pad("Numpad8", "8"), "run north", "no reopening of the world");
  await core.changeOptions({ "keypad:Ctrl+8": b("look north") });
  assert.equal(pad("Numpad8", "8", true), "look north");
  await core.changeOptions({ keypad_enable: 0 });
  assert.equal(pad("Numpad8", "8"), null);
});
