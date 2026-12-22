// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The page's plugin requests on the real VM and core while a plugin's script
// is running.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Storage } from "./api/storage.ts";
import { pluginXml, type TestWorld, testWorld, worldXml } from "./script/world-testing.test.ts";
import { loadVmHost } from "./vm-host/host.ts";
import { reloadPlugin, removePlugin } from "./worker-requests.ts";

const A = "aaaaaaaaaaaaaaaaaaaaaaa1";
const B = "bbbbbbbbbbbbbbbbbbbbbbb2";

const files = {
  "worlds\\w.mcl": worldXml({ plugins: ["a.xml", "b.xml"] }),
  "worlds\\plugins\\a.xml": pluginXml({
    name: "Alpha",
    id: A,
    script: "function me () return GetPluginID () end",
  }),
  "worlds\\plugins\\b.xml": pluginXml({ name: "Beta", id: B, script: "" }),
};

test("the page's remove and reload requests are refused while the plugin's script runs", async () => {
  let world: TestWorld | null = null;
  const answers: unknown[] = [];
  world = await testWorld({
    files: files,
    worldFile: "worlds\\w.mcl",
    loadHost: (storage: Storage) =>
      loadVmHost({
        storage,
        onOutput: () => {
          const w = world;
          if (w !== null)
            answers.push(
              removePlugin(w, A),
              reloadPlugin(w, A, () => null),
            );
        },
      }),
  });
  world.lua(A, `print ("running")`);
  assert.deepEqual(answers, [
    {
      error: {
        code: "rejected",
        message:
          "The plugin is running a script, so it was not removed. Try again when the script has finished.",
      },
    },
    {
      error: {
        code: "rejected",
        message:
          "The plugin is running a script, so it was not loaded again. Try again when the script has finished.",
      },
    },
  ]);
  assert.deepEqual(world.lua(B, `return CallPlugin ("${A}", "me")`), [0, A]);
});
