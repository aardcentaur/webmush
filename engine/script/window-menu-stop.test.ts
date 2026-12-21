// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// A stop pressed while a script waits in a miniwindow's menu (WindowMenu):
// the run ends as stopped even when the script catches the error and
// finishes, "stop and disable" switches off what started the run, and a
// dismissed menu is still an empty string.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { MiniwinAskResult } from "../api/miniwin.ts";
import { BoxGlyphSource } from "../miniwin/glyphs.ts";
import { MiniwinSession } from "../miniwin/session.ts";
import { pluginXml, type TestWorld, testWorld, worldXml } from "./world-testing.test.ts";

const MENU_PLUGIN = "dddddddddddddddddddddddd";

/** A world whose miniwindow menus are answered by `answer`. */
async function menuWorld(
  answer: (w: TestWorld) => MiniwinAskResult,
  files?: Record<string, string>,
): Promise<{ w: TestWorld; asked: () => number }> {
  let asked = 0;
  let world: TestWorld | null = null;
  const w = await testWorld({
    ...(files === undefined ? {} : { files, worldFile: "worlds\\w.mcl" }),
    setup: {
      sessionRegistries: (parts) => {
        const session = new MiniwinSession({
          page: { surface: () => undefined, effect: () => undefined },
          tasks: { onTaskEnd: () => () => undefined },
          scripts: parts.miniwinScripts,
          asker: {
            ask() {
              asked++;
              return answer(world!);
            },
          },
          files: { read: () => null, write: () => true },
          decodeImage: () => {
            throw new Error("no images here");
          },
          glyphs: new BoxGlyphSource(),
          worldOwner: "world",
        });
        session.setOutputArea({ width: 800, height: 600, columns: 100, rows: 40 });
        return [session.registry];
      },
    },
  });
  world = w;
  return { w, asked: () => asked };
}

const SHOW_AND_MENU = `WindowCreate ("w", 0, 0, 50, 50, 12, 0, 0) WindowShow ("w", true)
  local ok, v = pcall (WindowMenu, "w", 5, 5, "one|two")
  got = tostring (ok) .. " [" .. tostring (v) .. "]"`;

test("a stop while WindowMenu waits ends the run as stopped, even inside pcall", async () => {
  const { w, asked } = await menuWorld(() => ({ status: "stopped" }));
  const r = w.scripts.run(null, SHOW_AND_MENU, "=t");
  assert.equal(asked(), 1);
  assert.equal(r.kind, "stopped");
  assert.match(String(w.lua(null, `return got`)[0]), /^false \[.*stopped\]$/);
});

test("a dismissed WindowMenu still returns an empty string", async () => {
  const { w } = await menuWorld(() => ({ status: "cancelled" }));
  const r = w.scripts.run(null, SHOW_AND_MENU, "=t");
  assert.equal(r.kind, "ok");
  assert.deepEqual(w.lua(null, `return got`), ["true []"]);
});

test("stop and disable while WindowMenu waits switches off the alias that started the run", async () => {
  const { w, asked } = await menuWorld(
    (world) => {
      // the page writes its choice into the stop signal before it answers
      world.scripts.host!.requestStop(true);
      return { status: "stopped" };
    },
    {
      "worlds\\w.mcl": worldXml({ plugins: ["m.xml"] }),
      "worlds\\plugins\\m.xml": pluginXml({
        name: "Lantern",
        id: MENU_PLUGIN,
        items: `<aliases><alias name="menu" match="menu" enabled="y" script="menu" sequence="100" /></aliases>`,
        script: `function menu ()
  WindowCreate ("m", 0, 0, 50, 50, 12, 0, 0) WindowShow ("m", true)
  pcall (WindowMenu, "m", 5, 5, "one|two")
end`,
      }),
    },
  );
  w.type("menu");
  assert.equal(asked(), 1);
  assert.equal(w.core.model.plugin(MENU_PLUGIN)?.aliases.get("menu")?.fields.enabled, false);
  assert.ok(
    w.trace.some((l) => l.startsWith("notice stopped")),
    w.trace.join("|"),
  );
  assert.ok(
    w.trace.some((l) => l.startsWith("notice disabled")),
    w.trace.join("|"),
  );
});
