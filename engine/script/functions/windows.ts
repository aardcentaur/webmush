// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// MUSHclient's main window and world window (methods_output.cpp,
// methods_utilities.cpp, methods_info.cpp; the Lua forms in lua_methods.cpp).
//
// A page is not a set of Windows windows, so each function does what the
// page can truthfully do:
//
// - `SetBackgroundColour` fills the output area behind its text with the
//   colour (`CMUSHView::OnDraw`'s brush) and returns the colour before;
//   `GetInfo (271)` answers it. -1 (`NO_COLOUR`) goes back to the world's own.
// - `SetFrameBackgroundColour` colours the page behind the world (the main
//   window's client area); 0xFFFFFFFF goes back to the page's own.
// - `FlashIcon` draws the player's eye to the page while it lacks the focus.
// - `ActivateClient` and `Activate` ask the page to come forward with the
//   focus in the input line. Browsers let a page move the focus within
//   itself but not take it from another tab or program.
// - `MoveMainWindow` and `MoveWorldWindow` move nothing: a page cannot move or
//   size the browser's window (only a window it opened itself), and the world
//   fills the page. The rectangle is kept, so `GetMainWindowPosition` and
//   `GetWorldWindowPosition` then answer what was set, as MUSHclient's would
//   after the move.
// - `GetMainWindowPosition` and `GetWorldWindowPosition` answer, until a move,
//   the browser window's client area and the world window as the page
//   reports them, at 0, 0: the page does not report where the browser window
//   is on the screen.
// - `SetToolBarPosition` checks its arguments as MUSHclient does and sends
//   the place to the page, which keeps it for its bars.
// - `SetUnseenLines` sets the count `GetInfo (202)` reads.
// - `Menu` is MUSHclient's word list (`CCompleteWordDlg`): the items, split
//   at `|`, trimmed, without repeats and in byte order, shown by the input
//   line; the one starting with `Default` (without regard to case) has the
//   focus first. It waits for the player as the dialogs do, the stop control
//   ends the wait, and it returns the item chosen, or "" when dismissed.
// - `SetWorldWindowStatus` changes nothing: the world window always fills the
//   page, as a maximised one does.
//
// Not built: `Transparency` (a page cannot see through to the desktop),
// `ResetStatusTime` (the page shows no time connected), `Help` (WebMUSH has no
// help file), `GetFrame` (a page has no Windows window handle).

import type { Effect } from "../../../protocol/session.ts";
import type { PageState } from "../../../protocol/startup.ts";
import type { MenuEntry } from "../../../protocol/ask.ts";
import type { LuaTable } from "../../api/vm.ts";
import type { WorldArg } from "../../api/world.ts";
import type { ByteString } from "../../api/model.ts";
import { bytes } from "../bytes.ts";
import { waited } from "./asks.ts";
import {
  bool,
  ctx,
  done,
  E,
  keyedTable,
  lstr,
  num,
  type Registry,
  str,
  toLong,
  toShort,
} from "./common.ts";

/** `NO_COLOUR` as the signed long a script is given. */
const NO_COLOUR = -1;

/** A window's rectangle as MUSHclient's Lua tables give it. */
export interface WindowRect {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

/** Where scripts moved the windows to; null until they did. */
export class WindowPlaces {
  main: WindowRect | null = null;
  world: WindowRect | null = null;
}

/** What the window functions need from the worker. */
export interface WindowDeps {
  /** The world's facts: `backgroundColour` is `GetInfo (271)`. */
  readonly facts: { backgroundColour: number };
  readonly places: WindowPlaces;
  /** The page's latest report; null before the first. */
  page(): PageState | null;
  /** Sends an effect to the page. */
  post(effect: Effect): void;
}

/** The functions of `createWindowRegistry`, by the name a script sees. */
export const WINDOW_FUNCTIONS: readonly string[] = [
  "SetBackgroundColour",
  "SetFrameBackgroundColour",
  "FlashIcon",
  "ActivateClient",
  "Activate",
  "MoveMainWindow",
  "MoveWorldWindow",
  "GetMainWindowPosition",
  "GetWorldWindowPosition",
  "SetToolBarPosition",
];

/** `luaWindowPositionHelper`: left, top, width, height. */
function rectTable(r: WindowRect): LuaTable {
  return keyedTable([
    ["left", r.left],
    ["top", r.top],
    ["width", r.width],
    ["height", r.height],
  ]);
}

/** A size the page reported, at 0, 0; 0 by 0 when it did not. */
function reported(size: { readonly width: number; readonly height: number } | undefined) {
  return {
    left: 0,
    top: 0,
    width: size === undefined ? 0 : Math.round(size.width),
    height: size === undefined ? 0 : Math.round(size.height),
  };
}

/** A COLORREF from a script as the page's colour; null for the "default" value. */
function colourOrDefault(colour: number): number | null {
  return colour === NO_COLOUR ? null : colour & 0xffffff;
}

/** The window functions that act on the page, made for one session. */
export function createWindowRegistry(deps: WindowDeps): {
  readonly owner: string;
  readonly functions: Registry;
} {
  const window = (action: Extract<Effect, { effect: "window" }>["action"]): void =>
    deps.post({ effect: "window", action });
  const rect = (a: readonly WorldArg[]): WindowRect => ({
    left: toLong(num(a[0])),
    top: toLong(num(a[1])),
    width: toLong(num(a[2])),
    height: toLong(num(a[3])),
  });
  return {
    owner: "ui",
    functions: {
      "world.SetBackgroundColour": done((_c, a) => {
        const before = deps.facts.backgroundColour;
        const colour = toLong(num(a[0]));
        deps.facts.backgroundColour = colour;
        window({ op: "outputBackground", colour: colourOrDefault(colour) });
        return before;
      }),
      "world.SetFrameBackgroundColour": done((_c, a) => {
        window({ op: "frameBackground", colour: colourOrDefault(toLong(num(a[0]))) });
        return undefined;
      }),
      "world.FlashIcon": done(() => {
        window({ op: "flash" });
        return undefined;
      }),
      "world.ActivateClient": done(() => {
        window({ op: "activate" });
        return undefined;
      }),
      "world.Activate": done(() => {
        window({ op: "activate" });
        return undefined;
      }),
      "world.MoveMainWindow": done((_c, a) => {
        deps.places.main = rect(a);
        return undefined;
      }),
      // Only the first world window (the only one here) is moved.
      "world.MoveWorldWindow": done((_c, a) => {
        if (toShort(num(a[4])) === 1) deps.places.world = rect(a);
        return undefined;
      }),
      // The optional argument chooses the window's rectangle over its normal
      // placement; the two are the same here.
      "world.GetMainWindowPosition": done(() =>
        rectTable(deps.places.main ?? reported(deps.page()?.window)),
      ),
      // Which window (only 1 exists), screen or client coordinates (the page
      // has no screen position to add), rectangle or placement (the same).
      "world.GetWorldWindowPosition": done((_c, a) => {
        if (toLong(num(a[0])) !== 1) return undefined;
        return rectTable(deps.places.world ?? reported(deps.page()?.frame));
      }),
      "world.SetToolBarPosition": done((_c, a) => {
        const which = toShort(num(a[0]));
        const float = bool(a[1]);
        const side = toShort(num(a[2]));
        const top = toLong(num(a[3]));
        const left = toLong(num(a[4]));
        if (which < 1 || which > 4) return E.BadParameter;
        if (float ? side !== 1 && side !== 3 : side < 0 || side > 4) return E.BadParameter;
        window({ op: "toolbar", which, float, side, top, left });
        return E.OK;
      }),
    },
  };
}

// --- Functions that need no page ---------------------------------------------------

/** `StringToVector (s, v, "|")`: split at `|`, each piece and the rest trimmed of " \t\r\n". */
export function menuItems(items: ByteString): ByteString[] {
  const trim = (s: string): string => s.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "");
  let rest = trim(items);
  if (rest === "") return [];
  const out: ByteString[] = [];
  while (rest !== "" && rest.includes("|")) {
    const i = rest.indexOf("|");
    out.push(trim(rest.slice(0, i)));
    rest = trim(rest.slice(i + 1));
  }
  out.push(rest);
  return out;
}

/** The list `Menu` shows: no repeats, in byte order (a `std::set<string>`). */
export function menuList(items: ByteString): ByteString[] {
  return [...new Set(menuItems(items))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * `SelectString (-1, Default)`: the first item that starts with `Default`,
 * without regard to case, numbered from 1; undefined for none or an empty
 * default.
 */
export function menuDefault(list: readonly ByteString[], def: ByteString): number | undefined {
  if (def === "") return undefined;
  const fold = (s: string): string => s.replace(/[A-Z]/g, (c) => c.toLowerCase());
  const i = list.findIndex((item) => fold(item).startsWith(fold(def)));
  return i < 0 ? undefined : i + 1;
}

/** The window functions that need no page, by the name a script sees. */
export const WINDOW_STATIC_FUNCTIONS: Registry = {
  "world.SetUnseenLines": done((c, a) => {
    ctx(c).s.core.setUnseenLines(toLong(num(a[0])));
    return undefined;
  }),
  "world.Menu": done((c, a) => {
    const list = menuList(str(a[0]));
    if (list.length === 0) return lstr("");
    const entries: MenuEntry[] = list.map((item) => ({
      type: "item",
      label: bytes(item),
      checked: false,
      disabled: false,
    }));
    const selected = menuDefault(list, str(a[1]));
    return waited(
      c,
      {
        type: "menu",
        surface: 0,
        x: 0,
        y: 0,
        align: { horizontal: "left", vertical: "top" },
        entries,
        place: "input",
        ...(selected === undefined ? {} : { selected }),
      },
      (answer) => {
        if (answer.status !== "answered") return lstr("");
        const n = answer.value;
        if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > list.length) {
          return lstr("");
        }
        return lstr(list[n - 1]!);
      },
    );
  }),
  // The world window fills the page and stays so: maximised (1) is what it
  // already is, and minimised, restored and normal have no meaning for it.
  "world.SetWorldWindowStatus": done(() => undefined),
};
