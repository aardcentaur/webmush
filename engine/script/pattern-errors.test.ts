// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// A regular expression PCRE refuses, wherever the engine meets one: a
// plugin's or a world's file (the load message carries PCRE's message and
// offset, worded as MUSHclient words it), and the script functions (the
// result code alone, as in MUSHclient, which discards the message).

import assert from "node:assert/strict";
import { test } from "node:test";
import type { PluginLoadResult } from "../api/loader.ts";
import { pluginXml, testWorld, worldXml } from "./world-testing.test.ts";

const P = "abababababababababababab";
const BAD_TRIGGER = `<triggers>
<trigger enabled="y" match="a(b" regexp="y" sequence="100" />
</triggers>`;

test("a plugin's trigger that does not compile is skipped with PCRE's reason, as MUSHclient words it", async () => {
  const loads: PluginLoadResult[] = [];
  const w = await testWorld({
    files: {
      "worlds\\w.mcl": worldXml({
        plugins: ["p.xml"],
        items: `<triggers>
<trigger name="good" enabled="y" match="fine" sequence="100" />
<trigger name="bad" enabled="y" match="a(b" regexp="y" sequence="100" />
</triggers>`,
      }),
      "worlds\\plugins\\p.xml": pluginXml({ name: "Pee", id: P, items: BAD_TRIGGER }),
    },
    worldFile: "worlds\\w.mcl",
    setup: { onPluginLoad: (_path, result) => loads.push(result) },
  });
  // the plugin loads without the trigger (Load_Triggers_XML goes on to the next)
  assert.equal(loads[0]?.code, 0);
  assert.equal(w.core.model.plugin(P)?.triggers.names().length, 0);
  const warning = loads[0]?.warnings.find((m) => m.code === "bad-regexp");
  assert.deepEqual(
    { type: warning?.type, message: warning?.message },
    {
      type: "trigger not loaded",
      message: 'Error "Failed: missing ) at offset 3" processing regular expression "a(b"',
    },
  );
  // the world's own trigger likewise
  assert.deepEqual(w.core.model.triggers.names(), ["good"]);
});

test("scripts get the result code alone, and the item is not made or changed", async () => {
  const w = await testWorld({
    files: { "worlds\\w.mcl": worldXml({}) },
    worldFile: "worlds\\w.mcl",
  });
  assert.deepEqual(
    w.lua(
      null,
      `return AddTrigger ("t", "a(b", "", trigger_flag.Enabled + trigger_flag.RegularExpression, -1, 0, "", "")`,
    ),
    [30021],
  );
  assert.deepEqual(w.lua(null, `return GetTriggerInfo ("t", 1)`), [null]);
  w.lua(
    null,
    `AddTrigger ("u", "fine", "", trigger_flag.Enabled + trigger_flag.RegularExpression, -1, 0, "", "")`,
  );
  assert.deepEqual(w.lua(null, `return SetTriggerOption ("u", "match", "(")`), [30021]);
  assert.deepEqual(w.lua(null, `return GetTriggerInfo ("u", 1)`), ["fine"]);
  assert.deepEqual(
    w.lua(
      null,
      `return AddAlias ("a", "[", "", alias_flag.Enabled + alias_flag.RegularExpression, "")`,
    ),
    [30021],
  );
});
