// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The `utils` functions whose effect is on the page (lua_utils.cpp):
//
// - `utils.appendtonotepad (title, text [, replace])` and
//   `utils.activatenotepad (title)`: MUSHclient's program-wide forms of the
//   notepad functions (`CMUSHclientApp::AppendToTheNotepad`,
//   `ActivateNotepad`). They find and make notepads that belong to no world,
//   so a world's `AppendToNotepad` never finds them, nor they a world's;
//   `GetNotepadList (true)` lists them. Each "\n" in the text becomes CR LF; a
//   notepad they make has the program's default input font (WebMUSH's global
//   preferences: `DefaultInputFont`, `DefaultInputFontHeight`,
//   `DefaultInputFontWeight`), black on white, comes to the front, and
//   closes without asking to save under its default save method, as
//   MUSHclient's packet-debugging notepads do. Both return true when done,
//   `activatenotepad` false for no such notepad.
// - `utils.menufontsize ([points])`: returns the pop-up menu font's height in
//   pixels before the call and, for a size from 5 to 30, makes that the
//   height the page's script menus (`WindowMenu`, `Menu`) are drawn in. On
//   Windows it is the system's menu font; here it is the program's, kept
//   while the page is open. It starts at 12, Windows' default menu font
//   height at normal scaling; the page's menus keep their own size until a
//   script sets one.
// - `utils.setbackgroundcolour ([colour])`: the same as the world function
//   `SetFrameBackgroundColour` (both set `Frame.m_backgroundColour`), which
//   it calls; the colour defaults to 0, black.

import type { WorldImplementation } from "../../api/world.ts";
import type { Effect } from "../../../protocol/session.ts";
import { globalOption } from "../../storage/global-options.ts";
import type { NotepadBook, NotepadLook } from "./notepads.ts";
import { bool, done, num, type Registry, str } from "./common.ts";

/** The functions of `createUtilsPageRegistry`, by the name a script sees. */
export const UTILS_PAGE_FUNCTIONS: readonly string[] = [
  "activatenotepad",
  "appendtonotepad",
  "menufontsize",
  "setbackgroundcolour",
];

/** The number notepads that belong to no world are made under (worlds count from 1). */
export const NO_WORLD = 0;

/** The pop-up menu font's height in pixels, for the whole program. */
export interface MenuFont {
  size: number;
}

/** Windows' default menu font height (Segoe UI, 9 points at 96 dots per inch). */
export const DEFAULT_MENU_FONT_SIZE = 12;

/** What `createUtilsPageRegistry` needs. */
export interface UtilsPageDeps {
  readonly book: NotepadBook;
  readonly menuFont: MenuFont;
  /** Sends an effect to the page. */
  readonly post: (effect: Effect) => void;
  /** The world function `SetFrameBackgroundColour`'s implementation. */
  readonly setFrameBackground: WorldImplementation;
}

/** The look of a notepad made by `utils.appendtonotepad`: the program's default input font. */
export function programLook(): NotepadLook {
  const name = globalOption("DefaultInputFont");
  const height = globalOption("DefaultInputFontHeight");
  const weight = globalOption("DefaultInputFontWeight");
  return {
    fontName: typeof name === "string" ? name : "Courier New",
    fontSize: typeof height === "number" ? height : 9,
    fontWeight: typeof weight === "number" ? weight : 400,
    textColour: 0x000000,
    backColour: 0xffffff,
  };
}

/** The `utils` functions that act on the page, for one session. */
export function createUtilsPageRegistry(deps: UtilsPageDeps): {
  readonly owner: string;
  readonly functions: Registry;
} {
  const { book } = deps;
  return {
    owner: "ui",
    functions: {
      "utils.appendtonotepad": done((_c, a) => {
        const title = str(a[0]);
        const text = str(a[1]).replace(/\n/g, "\r\n");
        const id = book.find(NO_WORLD, title);
        if (id !== null) book.append(id, text, bool(a[2]));
        // A new one comes to the front: unlike the world's form, MUSHclient
        // does not bring the world back in front of it.
        else book.create(NO_WORLD, title, text, "packetDebug", programLook(), true);
        return true;
      }),
      "utils.activatenotepad": done((_c, a) => {
        const id = book.find(NO_WORLD, str(a[0]));
        if (id === null) return false;
        book.activate(id);
        return true;
      }),
      "utils.menufontsize": done((_c, a) => {
        const before = deps.menuFont.size;
        const points = num(a[0]);
        if (points >= 5 && points <= 30) {
          // `lfHeight = - points`: a LONG, so the fraction goes.
          const size = Math.trunc(points);
          deps.menuFont.size = size;
          deps.post({ effect: "menuFont", size });
        }
        return before;
      }),
      "utils.setbackgroundcolour": done((c, a) => {
        deps.setFrameBackground(c, [num(a[0])]);
        return undefined;
      }),
    },
  };
}
