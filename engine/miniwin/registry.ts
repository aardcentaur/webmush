// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The miniwindow world functions, as a registry (engine/api/world.ts) for
// the world-function binding: every Window* function, BlendPixel,
// FilterPixel, TextRectangle, Repaint, BufferedRepaint,
// SetBufferedRepaintPaused, AddFont and utils.getfontfamilies.
// Each takes its arguments in the
// forms the binding hands them over (names as byte strings, other strings as
// bytes, numbers, booleans; optional arguments already given their
// defaults) and calls the miniwindow engine, with the calling plugin as
// the engine's current plugin (MUSHclient's m_CurrentPlugin), which it
// records as a window's creator and as its hotspots' plugin.
//
// Made per session (`createMiniwinRegistry`): the implementations act on
// that session's engine, page and mouse.

import type { ByteString, MiniwinValue } from "../api/miniwin.ts";
import type { LuaValue } from "../api/vm.ts";
import type {
  WorldArg,
  WorldContext,
  WorldEntry,
  WorldQualifiedName,
  WorldRegistry,
  WorldReturn,
} from "../api/world.ts";
import { E, fitsLong } from "./engine.ts";
import { menuResult, parseMenu } from "./menu.ts";
import { blendPixel, filterPixel } from "./pixelops.ts";
import type { MiniwinSession } from "./session.ts";

/** How each argument reaches the engine: n a name or other identifier (a
 * byte string), t text (bytes, or a byte string), # a number, b a boolean. */
const PLAIN: Record<string, string> = {
  WindowCreate: "n#######",
  WindowShow: "nb",
  WindowDelete: "n",
  WindowPosition: "n####",
  WindowSetZOrder: "n#",
  WindowResize: "n###",
  WindowInfo: "n#",
  WindowList: "",
  WindowWrite: "nt",
  WindowSetPixel: "n###",
  WindowGetPixel: "n##",
  WindowRectOp: "n#######",
  WindowCircleOp: "n##############",
  WindowLine: "n#######",
  WindowArc: "n###########",
  WindowBezier: "nt###",
  WindowPolygon: "nt#####bb",
  WindowGradient: "n#######",
  WindowFilter: "n######",
  WindowFont: "nnt#bbbb##",
  WindowFontInfo: "nn#",
  WindowFontList: "n",
  WindowText: "nnt#####b",
  WindowTextWidth: "nntb",
  WindowLoadImage: "nnt",
  WindowLoadImageMemory: "nntb",
  WindowCreateImage: "nn########",
  WindowImageFromWindow: "nnn",
  WindowImageList: "n",
  WindowImageInfo: "nn#",
  WindowDrawImage: "nn#########",
  WindowImageOp: "n#########n##",
  WindowTransformImage: "nn#######",
  WindowBlendImage: "nn##########",
  WindowMergeImageAlpha: "nnn##########",
  WindowDrawImageAlpha: "nn#######",
  WindowGetImageAlpha: "nn######",
  WindowDeleteHotspot: "nn",
  WindowDeleteAllHotspots: "n",
  WindowHotspotList: "n",
  WindowHotspotInfo: "nn#",
  WindowMoveHotspot: "nn####",
  WindowHotspotTooltip: "nnt",
  WindowAddHotspot: "nn####nnnnnt##",
  WindowDragHandler: "nnnn#",
  WindowScrollwheelHandler: "nnn",
  AddFont: "t",
};

/** The image functions' coordinate arguments (positions from 0): the
 * destination rectangle, then the source's. A coordinate that is not a
 * number a C long can hold is refused (eBadParameter) before anything else
 * is looked at. */
const COORDINATES: Record<string, readonly number[]> = {
  WindowDrawImage: [2, 3, 4, 5, 7, 8, 9, 10],
  WindowBlendImage: [2, 3, 4, 5, 8, 9, 10, 11],
  WindowMergeImageAlpha: [3, 4, 5, 6, 9, 10, 11, 12],
  WindowDrawImageAlpha: [2, 3, 4, 5, 7, 8],
  WindowGetImageAlpha: [2, 3, 4, 5, 6, 7],
};

/** Every function this registry implements, by the name a script sees. */
export const MINIWIN_FUNCTIONS: readonly string[] = [
  ...Object.keys(PLAIN),
  "WindowMenu",
  "BlendPixel",
  "FilterPixel",
  "TextRectangle",
  "Repaint",
  "BufferedRepaint",
  "SetBufferedRepaintPaused",
];

/** Every utils function this registry implements, by its name in the
 * utils table. */
export const MINIWIN_UTILS_FUNCTIONS: readonly string[] = ["getfontfamilies", "glyph_available"];

/** A string argument as a byte string. */
function name(a: WorldArg): ByteString {
  if (typeof a === "string") return a;
  if (a instanceof Uint8Array) {
    let s = "";
    for (let i = 0; i < a.length; i += 8192) s += String.fromCharCode(...a.subarray(i, i + 8192));
    return s;
  }
  return "";
}
const text = (a: WorldArg): Uint8Array | string =>
  a instanceof Uint8Array ? a : typeof a === "string" ? a : "";
const num = (a: WorldArg): number => (typeof a === "number" ? a : 0);
const bool = (a: WorldArg): boolean => a === true;

/** `lua_isnumber` and `lua_tonumber`: a number, or a string that reads as one. */
function luaNumber(a: WorldArg): number | null {
  if (typeof a === "number") return a;
  const s = a instanceof Uint8Array || typeof a === "string" ? name(a).trim() : null;
  if (s === null || s === "") return null;
  const n = /^0x[0-9a-f]+$/i.test(s) ? parseInt(s, 16) : Number(s);
  return Number.isNaN(n) ? null : n;
}

/** Lua's name for a value's type, as an argument error gives it. */
function luaType(a: WorldArg): string {
  if (a === undefined) return "no value";
  if (a === null) return "nil";
  if (typeof a === "boolean") return "boolean";
  if (typeof a === "number") return "number";
  if (typeof a === "string" || a instanceof Uint8Array) return "string";
  if (a.kind === "table") return "table";
  if (a.what === "cycle" || a.what === "deep") return "table";
  return a.what === "lightuserdata" ? "userdata" : a.what;
}

const bytes = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);

/** An engine value as the script sees it: a list is a table (1..n). */
function value(v: MiniwinValue): WorldReturn {
  if (Array.isArray(v)) {
    const array: LuaValue[] = (v as readonly string[]).map(bytes);
    return { kind: "table", array, keyed: [] };
  }
  return v as WorldReturn;
}

/** C's double to long and to short, as the source's parameters take them. */
const long = (d: number): number => (fitsLong(d) ? Math.trunc(d) | 0 : -2147483648);
const short = (d: number): number => (long(d) << 16) >> 16;

/** CMiniWindow's ValidateBrushStyle: brush styles 0..12. */
const validBrush = (style: number): boolean => style >= 0 && style <= 12;

/** The registry for one session. */
export function createMiniwinRegistry(session: MiniwinSession): WorldRegistry {
  const engine = session.engine;
  const methods = engine as unknown as Record<string, (...args: unknown[]) => MiniwinValue>;
  const functions: Partial<Record<WorldQualifiedName, WorldEntry>> = {};
  const done = (fn: string, run: (c: WorldContext, a: readonly WorldArg[]) => WorldReturn) => {
    functions[`world.${fn}`] = {
      status: "done",
      implementation: (c, a) => session.asPlugin(session.pluginOf(c.owner), () => run(c, a)),
    };
  };
  const plain = (fn: string, a: readonly WorldArg[]): MiniwinValue => {
    const kinds = PLAIN[fn]!;
    const args = [...kinds].map((k, i) =>
      k === "n" ? name(a[i]) : k === "t" ? text(a[i]) : k === "#" ? num(a[i]) : bool(a[i]),
    );
    return methods[fn]!.apply(engine, args);
  };

  /** Whether every coordinate argument of an image function fits a long. */
  const coordinatesFit = (fn: string, a: readonly WorldArg[]): boolean =>
    (COORDINATES[fn] ?? []).every((i) => fitsLong(num(a[i])));

  for (const fn of Object.keys(PLAIN)) {
    done(fn, (_c, a) => (coordinatesFit(fn, a) ? value(plain(fn, a)) : E.eBadParameter));
  }

  // WindowDrawImageAlpha: the source's right and bottom (arguments 10 and
  // 11) stay absent when a script leaves them out or gives nil, which is how
  // the engine tells a draw at the image's own size from a scaled one
  const given = (a: WorldArg): number | null => (typeof a === "number" ? a : null);
  done("WindowDrawImageAlpha", (_c, a) =>
    coordinatesFit("WindowDrawImageAlpha", a)
      ? engine.WindowDrawImageAlpha(
          name(a[0]),
          name(a[1]),
          num(a[2]),
          num(a[3]),
          num(a[4]),
          num(a[5]),
          num(a[6]),
          num(a[7]),
          num(a[8]),
          given(a[9]),
          given(a[10]),
        )
      : E.eBadParameter,
  );

  // WindowAddHotspot (methods_miniwindows.cpp line 532). A call nested in
  // another on the same window returns eItemInUse. After it, a hotspot under
  // the mouse is moused over at once. The mark belongs to the window object,
  // so a window deleted and created again under the same name starts without it.
  done("WindowAddHotspot", (_c, a) => {
    const w = engine.mouse(name(a[0]));
    if (w === null) return E.eNoSuchWindow;
    if (w.addingHotspot) return E.eItemInUse;
    w.addingHotspot = true;
    try {
      const status = plain("WindowAddHotspot", a) as number;
      if (status === E.eOK) {
        session.mouse.rememberWorldCallbacks(name(a[0]), name(a[1]), [
          "mouseOver",
          "cancelMouseOver",
          "mouseDown",
          "cancelMouseDown",
          "mouseUp",
        ]);
        session.mouse.hotspotAdded(name(a[0]), name(a[1]));
      }
      return status;
    } finally {
      w.addingHotspot = false;
    }
  });
  done("WindowDragHandler", (_c, a) => {
    const status = plain("WindowDragHandler", a) as number;
    if (status === E.eOK) {
      session.mouse.rememberWorldCallbacks(name(a[0]), name(a[1]), ["dragMove", "dragRelease"]);
    }
    return status;
  });
  done("WindowScrollwheelHandler", (_c, a) => {
    const status = plain("WindowScrollwheelHandler", a) as number;
    if (status === E.eOK) {
      session.mouse.rememberWorldCallbacks(name(a[0]), name(a[1]), ["scrollwheel"]);
    }
    return status;
  });

  // WindowMenu (CMiniWindow::Menu, miniwindow.cpp line 3587): an empty
  // string for no window, a hidden one, a point outside it, no items, a
  // cancelled menu
  done("WindowMenu", (c, a) => {
    const win = name(a[0]);
    const w = engine.mouse(win);
    const state = engine.state(win);
    if (!w || !state) return "";
    const info = engine.WindowInfo(win, 6);
    if (!state.show || info === true) return "";
    let left = long(num(a[1])),
      top = long(num(a[2]));
    if (left < 0 || left > state.width || top < 0 || top > state.height) return "";
    left += w.rect.left;
    top += w.rect.top;
    const menu = parseMenu(name(a[3]));
    if (!menu) return "";
    const asker = session.asker;
    if (!asker) return { kind: "raise", message: "WindowMenu: no way to ask the page" };
    // the menu lets Windows paint what the script drew before it
    session.surfaces.flush();
    const surface = session.surfaces.surfaceOf(win);
    if (surface === null) return "";
    const answer = asker.ask(
      {
        type: "menu",
        surface,
        x: left,
        y: top,
        align: menu.align,
        entries: menu.entries,
      },
      session.pluginOf(c.owner),
    );
    if (answer.status === "unavailable") return { kind: "raise", message: answer.message };
    // The player stopped the script instead of choosing: the binding ends
    // the run as stopped. A menu dismissed without a choice is "".
    if (answer.status === "stopped") return { kind: "raise", message: "stopped", stopped: true };
    if (answer.status !== "answered") return "";
    return menuResult(menu, answer.value);
  });

  // BlendPixel, FilterPixel (methods_miniwindows.cpp lines 1077, 805), with
  // the engine's random generator (MUSHclient's one Mersenne Twister)
  done("BlendPixel", (c, a) =>
    blendPixel(
      long(num(a[0])),
      long(num(a[1])),
      short(num(a[2])),
      num(a[3]),
      engine.random,
      (...args) => c.host.blendPixels(...args),
    ),
  );
  done("FilterPixel", (_c, a) =>
    filterPixel(long(num(a[0])), short(num(a[1])), num(a[2]), engine.random),
  );

  // TextRectangle (methods_output.cpp line 657): the outside fill's brush is
  // checked; the rest is kept as given and resolved against the output area
  // when sent; then the wrap column is worked out again (the session's hook)
  done("TextRectangle", (_c, a) => {
    const v = a.map((x) => long(num(x)));
    if (!validBrush(v[8]!)) return E.eBrushStyleNotValid;
    session.surfaces.setTextRectangle({
      left: v[0]!,
      top: v[1]!,
      right: v[2]!,
      bottom: v[3]!,
      borderOffset: v[4]!,
      borderColour: v[5]!,
      borderWidth: v[6]!,
      outsideFillColour: v[7]!,
      outsideFillStyle: v[8]!,
    });
    session.textRectangleCalled();
    return E.eOK;
  });

  // utils.getfontfamilies (lua_utils.cpp line 1565): a table whose keys are
  // the font families and whose values are true. Windows enumerates its
  // installed families; here they are the families the engine can measure
  // and draw: every font file it was given (shipped, or added with AddFont),
  // or, with none, the built-in fallback font's name
  functions["utils.getfontfamilies"] = {
    status: "done",
    implementation: () => ({
      kind: "table",
      array: [],
      keyed: engine.fontFamilies().map((f) => [bytes(f), true] as const),
    }),
  };

  // utils.glyph_available (lua_utils.cpp line 1942): the glyph index of a
  // UTF-16 code unit in the font a 5-point request for the face gets, or 0
  // for none. The second argument is checked after the first, as
  // luaL_checknumber reads it. A number that does not truncate to a code unit
  // is an error, as in Fiendish's MUSHclient.
  functions["utils.glyph_available"] = {
    status: "done",
    implementation: (_c, a) => {
      const n = luaNumber(a[1]);
      if (n === null) {
        return {
          kind: "raise",
          message: `bad argument #2 to 'glyph_available' (number expected, got ${luaType(a[1])})`,
        };
      }
      if (!(n > -1 && n < 65536)) {
        return {
          kind: "raise",
          message:
            "bad argument #2 to 'glyph_available' " +
            "(glyph value must truncate to a Unicode code unit from 0 to 65535)",
        };
      }
      return engine.glyphIndex(name(a[0]), Math.trunc(n));
    },
  };

  // Repaint (methods_output.cpp line 639): paints now, in the middle of the
  // script
  done("Repaint", () => {
    session.surfaces.repaint();
    return undefined;
  });

  // BufferedRepaint and SetBufferedRepaintPaused, which only Fiendish's
  // MUSHclient has (methods_output.cpp lines 554 and 561)
  done("BufferedRepaint", (c, a) => {
    const minInterval = num(a[0]);
    if (!Number.isFinite(minInterval) || minInterval < 0) {
      return {
        kind: "raise",
        message: `bad argument #1 to '${c.name}' (min_interval must be a finite nonnegative number)`,
      };
    }
    session.surfaces.requestRepaint(minInterval);
    return undefined;
  });
  done("SetBufferedRepaintPaused", (_c, a) => {
    session.surfaces.pauseRepaints(bool(a[0]));
    return undefined;
  });

  return { owner: "miniwin", functions };
}
