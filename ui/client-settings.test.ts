// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The page and the engine read the server's settings each for itself; the
// engine's reading, carried in `ready`, wins where the two differ.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { SingleSettings } from "../protocol/client-settings.ts";
import { PROTOCOL_VERSION } from "../protocol/envelope.ts";
import type { ClientConfig } from "./client.ts";
import { MANY } from "./client.ts";
import { PageCore } from "./core.ts";
import { FakeEnv } from "./fakes.test.ts";
import { asciiBytes } from "./text.ts";

const SINGLE: SingleSettings = {
  mode: "single",
  target: "examplemud",
  world: "worlds\\Example.mcl",
  title: "Example MUD",
  knownSites: [],
  skipPlugins: ["Some_Plugin.xml"],
  maskTypingDefault: false,
  webAccess: [],
};

function started(client: ClientConfig) {
  const env = new FakeEnv();
  const core = new PageCore(env);
  core.start(
    { crossOriginIsolated: false, privateFileSystem: true, workers: true },
    { stopSignal: null, answerWindow: null },
    {
      output: { width: 800, height: 600, columns: 100, rows: 35 },
      font: { family: "monospace", size: 14, charWidth: 8, lineHeight: 17 },
      focused: true,
      colourScheme: "dark",
      devicePixelRatio: 1,
    },
    "http://127.0.0.1:8400/ui/",
    client,
  );
  env.take();
  return { env, core };
}

const world = { world: asciiBytes("worlds\\Example.mcl"), exists: false, chosen: false };

test("the page told many, the engine one MUD: the page becomes the engine's client", () => {
  const { core } = started(MANY);
  core.receive({
    version: PROTOCOL_VERSION,
    kind: "ready",
    worlds: [],
    degraded: [],
    client: world,
    settings: SINGLE,
  });
  assert.deepEqual(core.view.client, SINGLE);
  assert.deepEqual(core.view.clientWorld, world);
  assert.ok(core.view.log.some((l) => /now shows the engine's/.test(l.text)));
});

test("the page told one MUD, the engine many: the page keeps any number of worlds", () => {
  const { core } = started(SINGLE);
  core.receive({ version: PROTOCOL_VERSION, kind: "ready", worlds: [], degraded: [] });
  assert.deepEqual(core.view.client, MANY);
  assert.equal(core.view.clientWorld, null);
});

test("agreeing, nothing changes and nothing is said", () => {
  const { core } = started(SINGLE);
  core.receive({
    version: PROTOCOL_VERSION,
    kind: "ready",
    worlds: [],
    degraded: [],
    client: world,
    settings: SINGLE,
  });
  assert.equal(core.view.client, SINGLE);
  assert.ok(!core.view.log.some((l) => /engine's/.test(l.text)));
});

test("a different web access list is not a disagreement", () => {
  const page = { ...SINGLE, webAccess: ["https://example.org/"] };
  const { core } = started(page);
  core.receive({
    version: PROTOCOL_VERSION,
    kind: "ready",
    worlds: [],
    degraded: [],
    client: world,
    settings: SINGLE,
  });
  assert.equal(core.view.client, page);
  assert.ok(!core.view.log.some((l) => /engine's/.test(l.text)));
});
