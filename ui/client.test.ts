// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// How the page reads the server's client settings, what it tells the engine
// in `start`, the warning for a world file for another host, and which of an
// import's world files it offers as a one-MUD client's world.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { SingleClient } from "./client.ts";
import {
  clientSetup,
  configFromSetup,
  installRelative,
  MANY,
  maskTypingDefault,
  samePath,
  siteWarning,
  worldOffer,
} from "./client.ts";
import { decodeBytes } from "./text.ts";

const SINGLE = {
  mode: "single",
  target: "amethyst",
  world: "worlds\\Amethyst.mcl",
  title: "Amethyst",
  knownSites: ["amethystmud.example", "amethyst.example"],
  skipPlugins: ["Automatic_Backup.xml"],
  maskTypingDefault: false,
  webAccess: [],
};

test("start carries the MUD, the world file and the plugins left out, as bytes; nothing for many", () => {
  assert.equal(clientSetup(MANY), undefined);
  const setup = clientSetup(SINGLE as SingleClient);
  assert.ok(setup !== undefined);
  assert.equal(setup.target, "amethyst");
  assert.equal(decodeBytes(setup.world, "windows-1252"), "worlds\\Amethyst.mcl");
  assert.deepEqual(
    setup.skipPlugins.map((p) => decodeBytes(p, "windows-1252")),
    ["Automatic_Backup.xml"],
  );
  assert.deepEqual(configFromSetup(setup, "Amethyst"), { ...SINGLE, knownSites: [] });
  assert.equal(configFromSetup(undefined), MANY);
});

test("masking typing while echo is off: the server's default for one MUD, off for many", () => {
  assert.equal(maskTypingDefault(MANY), false);
  assert.equal(maskTypingDefault({ ...SINGLE, maskTypingDefault: false } as SingleClient), false);
  assert.equal(maskTypingDefault({ ...SINGLE, maskTypingDefault: true } as SingleClient), true);
});

test("a world file for a host the client does not know: a warning naming both, never for a known one", () => {
  const c = SINGLE as SingleClient;
  assert.equal(
    siteWarning(c, "mud.example.org"),
    "This world file is for mud.example.org; this client connects to Amethyst. " +
      "Its settings will be used with Amethyst.",
  );
  assert.equal(siteWarning(c, "AMETHYSTMUD.Example."), null);
  assert.equal(siteWarning(c, ""), null);
  assert.equal(siteWarning(c, null), null);
  assert.equal(siteWarning(MANY, "mud.example.org"), null);
});

test("the world file offered after an import: the configured one wins, else the only one, else a choice", () => {
  const c = SINGLE as SingleClient;
  const w = (n: string) => `C:\\MUSHclient\\worlds\\${n}`;
  assert.deepEqual(worldOffer(c, [w("plugins\\x.xml"), "C:\\MUSHclient\\notes.txt"]), {
    candidates: [],
    preferred: null,
  });
  assert.deepEqual(worldOffer(c, [w("Mine.mcl")]), {
    candidates: ["worlds\\Mine.mcl"],
    preferred: "worlds\\Mine.mcl",
  });
  assert.deepEqual(worldOffer(c, [w("Mine.mcl"), w("AMETHYST.MCL")]), {
    candidates: ["worlds\\AMETHYST.MCL"],
    preferred: "worlds\\AMETHYST.MCL",
  });
  assert.deepEqual(worldOffer(c, [w("One.mcl"), w("Two.mcl")]), {
    candidates: ["worlds\\One.mcl", "worlds\\Two.mcl"],
    preferred: null,
  });
  assert.equal(installRelative("C:\\Other\\worlds\\x.mcl"), null);
  assert.ok(samePath("worlds/A.mcl", "WORLDS\\a.MCL"));
});
