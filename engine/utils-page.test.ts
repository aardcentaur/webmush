// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The `utils` functions whose effect is on the page, through the real VM,
// core and store, each return value against lua_utils.cpp:
// utils.appendtonotepad and activatenotepad on the engine's notepads,
// menufontsize, setbackgroundcolour, and glyph_available on the miniwindow
// engine's fonts.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Effect } from "../protocol/session.ts";
import type { NotepadMessage } from "../protocol/notepads.ts";
import type { MiniwinScripts } from "./api/miniwin.ts";
import type { WorldArg } from "./api/world.ts";
import { MiniwinSession } from "./miniwin/session.ts";
import { buildTtf } from "./miniwin/ttf-build.test.ts";
import { NotepadStore } from "./worker-notepads.ts";
import { createNotepadRegistry } from "./script/functions/notepads.ts";
import { createUtilsPageRegistry, DEFAULT_MENU_FONT_SIZE } from "./script/functions/utils-page.ts";
import { type TestWorld, testWorld, worldXml } from "./script/world-testing.test.ts";

async function world(o: Parameters<typeof testWorld>[0] = {}): Promise<TestWorld> {
  return await testWorld({
    files: { "worlds\\w.mcl": worldXml({}) },
    worldFile: "worlds\\w.mcl",
    ...o,
  });
}

/** Runs Lua and gives its error message (with the position Lua adds), or fails if it ran. */
function luaError(w: TestWorld, source: string): string {
  try {
    w.lua(null, source);
  } catch (e) {
    const m = /"message":"((?:[^"\\]|\\.)*)"/.exec(String((e as Error).message));
    return m === null ? String(e) : JSON.parse(`"${m[1]}"`);
  }
  assert.fail("no error");
}

// ------------------------------------------------------------------ the page's utils

interface PageRig {
  readonly w: TestWorld;
  readonly effects: Effect[];
  readonly frame: WorldArg[][];
  readonly posted: NotepadMessage[];
  readonly store: NotepadStore;
}

async function pageWorld(): Promise<PageRig> {
  const effects: Effect[] = [];
  const frame: WorldArg[][] = [];
  const posted: NotepadMessage[] = [];
  let w: TestWorld | null = null;
  const store = new NotepadStore({
    post: (m) => posted.push(m),
    later: (run) => w?.loop.post(run),
    storage: () => null,
    defaultPlace: () => ({ left: 0, top: 0, width: 800, height: 600 }),
    log: () => {},
    openWorld: () => 1,
  });
  const menuFont = { size: DEFAULT_MENU_FONT_SIZE };
  w = await world({
    setup: {
      sessionRegistries: () => [
        createNotepadRegistry({ book: store, world: () => 1 }),
        createUtilsPageRegistry({
          book: store,
          menuFont,
          post: (e) => effects.push(e),
          setFrameBackground: (_c, a) => {
            frame.push([...a]);
            return undefined;
          },
        }),
      ],
    },
  });
  return { w, effects, frame, posted, store };
}

test("utils.appendtonotepad and activatenotepad: notepads that belong to no world", async () => {
  const { w, store, posted } = await pageWorld();
  assert.deepEqual(
    w.lua(
      null,
      `return utils.activatenotepad ("Log"), utils.appendtonotepad ("Log", "one\\ntwo"),
         utils.appendtonotepad ("log", " three"), utils.activatenotepad ("LOG"),
         AppendToNotepad ("Log", "world's"), GetNotepadText ("Log")`,
    ),
    [false, true, true, true, true, "world's"],
  );
  assert.deepEqual(store.titles(null), ["Log", "Log"]);
  const program = store.find(0, "Log");
  assert.ok(program !== null);
  assert.equal(store.text(program), "one\r\ntwo three");
  assert.equal(store.find(1, "Log") !== program, true, "the world's own is another notepad");
  // replace
  w.lua(null, `utils.appendtonotepad ("Log", "new", true)`);
  assert.equal(store.text(program), "new");
  w.loop.run();
  const made = posted.flatMap((m) => m.changes).find((c) => c.op === "create" && c.id === program);
  assert.ok(made !== undefined && made.op === "create");
  assert.equal(made.front, true, "a new one comes to the front");
  assert.equal(made.properties.textColour, 0);
  assert.equal(made.properties.backColour, 0xffffff);
  assert.equal(made.properties.asksToSave, false, "closes without asking, as packet debugging's");
  assert.equal(made.properties.related, true);
  assert.match(luaError(w, `utils.appendtonotepad ("x")`), /bad argument #2 to 'appendtonotepad'/);
  assert.match(luaError(w, `utils.activatenotepad ()`), /bad argument #1 to 'activatenotepad'/);
});

test("utils.menufontsize: the size before, set from 5 to 30, the page told", async () => {
  const { w, effects } = await pageWorld();
  assert.deepEqual(
    w.lua(
      null,
      `return utils.menufontsize (), utils.menufontsize (20.7), utils.menufontsize (4),
        utils.menufontsize (31), utils.menufontsize (5), utils.menufontsize ()`,
    ),
    [12, 12, 20, 20, 20, 5],
  );
  assert.deepEqual(effects, [
    { effect: "menuFont", size: 20 },
    { effect: "menuFont", size: 5 },
  ]);
});

test("utils.setbackgroundcolour calls SetFrameBackgroundColour; black when no colour", async () => {
  const { w, frame } = await pageWorld();
  assert.deepEqual(
    w.lua(
      null,
      `return select ("#", utils.setbackgroundcolour (ColourNameToRGB ("yellow"))),
      select ("#", utils.setbackgroundcolour ())`,
    ),
    [0, 0],
  );
  assert.deepEqual(frame, [[0x00ffff], [0]]);
});

// ------------------------------------------------------------------ glyph_available

test("utils.glyph_available: the glyph's index in the font a face gets, 0 for none", async () => {
  const w = await world({
    setup: {
      sessionRegistries: (parts) => {
        const m = new MiniwinSession({
          page: { surface: () => undefined, effect: () => undefined },
          scripts: parts.miniwinScripts as MiniwinScripts,
        });
        m.engine.addFont(buildTtf({ family: "Boxes" }));
        return [m.registry];
      },
    },
  });
  assert.deepEqual(
    w.lua(
      null,
      `return utils.glyph_available ("Boxes", 65), utils.glyph_available ("Boxes", 32),
        utils.glyph_available ("Boxes", 0x263A), utils.glyph_available ("Boxes", 65535.9),
        utils.glyph_available ("No Such Font", 66), utils.glyph_available ("Boxes", "65"),
        utils.glyph_available ("Boxes", -0.5)`,
    ),
    [1, 2, 0, 0, 1, 1, 0],
  );
  assert.equal(
    luaError(w, `utils.glyph_available ("Boxes")`),
    "test:1: bad argument #2 to 'glyph_available' (number expected, got no value)",
  );
  for (const n of ["65536", "0x1F600", "-1", "1/0", "0/0"]) {
    assert.equal(
      luaError(w, `utils.glyph_available ("Boxes", ${n})`),
      "test:1: bad argument #2 to 'glyph_available' " +
        "(glyph value must truncate to a Unicode code unit from 0 to 65535)",
    );
  }
  assert.match(luaError(w, `utils.glyph_available ()`), /bad argument #1 to 'glyph_available'/);
});
