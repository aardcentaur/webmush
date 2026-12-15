// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The page's facts that MUSHclient's scripts read from its main window and
// its output view, without the DOM: the window and its bars, full-screen
// mode, the fixed-pitch font, the mouse's last position over the output, the
// keys and buttons held (as Windows' key states, `GetInfo (294)`), and the
// place of the last Ctrl+click on the text (`GetInfo (86)`'s word). Each goes
// in the page state, which is sent only when something in it changed; the
// mouse at most ten times a second.

import type { Encoding } from "../protocol/envelope.ts";
import type { PageState } from "../protocol/startup.ts";
import { charsToBytes } from "./scripted.ts";
import { decodeBytes } from "./text.ts";

/** The fields of the page state this module makes. */
export type PageFactsFields = Pick<
  PageState,
  "window" | "fullScreen" | "bars" | "fixedFont" | "mouse" | "keys" | "menuPoint"
>;

type Size = { readonly width: number; readonly height: number };

const NO_SIZE: Size = { width: 0, height: 0 };

/**
 * The three toolbars' sizes (`GetInfo` 251 to 256): the main toolbar's and
 * the world toolbar's as the page measures them (`KeptSize`), and the
 * Activity toolbar's 0 by 0, as the page has none (a tab holds one world).
 */
export function toolbarSizes(
  main: Size = NO_SIZE,
  game: Size = NO_SIZE,
): {
  readonly main: Size;
  readonly game: Size;
  readonly activity: Size;
} {
  return { main, game, activity: NO_SIZE };
}

/**
 * A bar's size as `GetInfo` reports it (MUSHclient asks Windows for the
 * bar's window rectangle): its size while shown, and while hidden the size
 * it had when last shown, as Windows keeps a hidden window's size; 0 by 0
 * until it has been shown.
 */
export class KeptSize {
  #last: Size = NO_SIZE;

  /** The size to report, given whether the bar is shown and its size as measured now. */
  read(shown: boolean, measured: Size): Size {
    if (shown) this.#last = wholeSize(measured.width, measured.height);
    return this.#last;
  }
}

/** Where a script asked a bar to be (`SetToolBarPosition`, as the engine checked it). */
export interface ToolbarPlace {
  /** Floating, or docked. */
  readonly float: boolean;
  /** Floating: 1 top, 3 left. Docked: 0 where it is, 1 top, 2 bottom, 3 left, 4 right. */
  readonly side: number;
  /** In the main window's client area, CSS pixels. */
  readonly top: number;
  readonly left: number;
}

/**
 * The places scripts asked for, by MUSHclient's bar number (1 main, 2 game,
 * 3 activity, 4 info), the latest for each. The main toolbar and the world
 * toolbar are placed by them (`barPlacement`); Reset Toolbar Locations
 * forgets them all.
 */
export class ToolbarPlaces {
  readonly #places = new Map<number, ToolbarPlace>();

  set(which: number, place: ToolbarPlace): void {
    this.#places.set(which, place);
  }

  get(which: number): ToolbarPlace | undefined {
    return this.#places.get(which);
  }

  /** Every bar back where it starts. */
  reset(): void {
    this.#places.clear();
  }
}

/** Where a bar is drawn. */
export interface BarPlacement {
  /**
   * Docked above the output (the top row, with the menu bar), below it (above
   * the input line), at its left or right, or floating over the page.
   */
  readonly dock: "top" | "bottom" | "left" | "right" | "float";
  /** Its buttons run down rather than across. */
  readonly vertical: boolean;
  /** Floating: where its top left corner is, in the page's CSS pixels. */
  readonly top: number;
  readonly left: number;
}

/**
 * A bar's placement from the place a script asked for (`SetToolBarPosition`
 * in methods_output.cpp): docked by side (0, "where it is", docks at the
 * top as MUSHclient's default dock bar does; left and right dock it
 * vertically), or floating at the point given, across for side 1 and down
 * for side 3. The order of two bars docked on one side, and a docked bar's
 * offset along its side, are not kept: the bars keep their own order.
 */
export function barPlacement(place: ToolbarPlace | undefined): BarPlacement {
  const at = { top: 0, left: 0 };
  if (place === undefined) return { dock: "top", vertical: false, ...at };
  if (place.float) {
    return {
      dock: "float",
      vertical: place.side === 3,
      top: Math.max(0, place.top),
      left: Math.max(0, place.left),
    };
  }
  switch (place.side) {
    case 2:
      return { dock: "bottom", vertical: false, ...at };
    case 3:
      return { dock: "left", vertical: true, ...at };
    case 4:
      return { dock: "right", vertical: true, ...at };
    default:
      return { dock: "top", vertical: false, ...at };
  }
}

/** A size in whole CSS pixels. */
export function wholeSize(width: number, height: number): Size {
  return { width: Math.max(0, Math.round(width)), height: Math.max(0, Math.round(height)) };
}

const sameSize = (a: Size, b: Size): boolean => a.width === b.width && a.height === b.height;

const sameOptional = <T>(a: T | undefined, b: T | undefined, same: (a: T, b: T) => boolean) =>
  a === undefined || b === undefined ? a === b : same(a, b);

/** Whether two page states have the same facts of this module. */
export function sameFacts(a: PageFactsFields, b: PageFactsFields): boolean {
  return (
    sameOptional(a.window, b.window, sameSize) &&
    a.fullScreen === b.fullScreen &&
    sameOptional(
      a.bars,
      b.bars,
      (x, y) =>
        sameSize(x.status, y.status) &&
        sameSize(x.main, y.main) &&
        sameSize(x.game, y.game) &&
        sameSize(x.activity, y.activity),
    ) &&
    sameOptional(a.fixedFont, b.fixedFont, (x, y) => x.name === y.name && x.points === y.points) &&
    sameOptional(a.mouse, b.mouse, (x, y) => x.x === y.x && x.y === y.y) &&
    a.keys === b.keys &&
    sameOptional(a.menuPoint, b.menuPoint, (x, y) => x.line === y.line && x.offset === y.offset)
  );
}

// --- The fixed-pitch font ------------------------------------------------------------

/** Generic families and keywords, which name no font a script could ask for. */
const GENERIC = new Set([
  "monospace",
  "ui-monospace",
  "serif",
  "sans-serif",
  "ui-serif",
  "ui-sans-serif",
  "system-ui",
  "cursive",
  "fantasy",
  "math",
  "emoji",
  "fangsong",
  "ui-rounded",
]);

/** The family names of a CSS `font-family` list, without quotes and generic families. */
export function namedFamilies(list: string): string[] {
  return list
    .split(",")
    .map((f) =>
      f
        .trim()
        .replace(/^(["'])(.*)\1$/, "$2")
        .trim(),
    )
    .filter((f) => f !== "" && !GENERIC.has(f.toLowerCase()));
}

/**
 * MUSHclient's choice when it finds no fixed-pitch font
 * (`CMUSHclientApp::WorkOutFixedFont` starts from it).
 */
export const FIXED_FONT_FALLBACK = "FixedSys";

/**
 * `GetInfo (71)` and `(243)`: the first family of the page's fixed-pitch
 * list the browser has, and the size in whole points (96 CSS pixels an inch).
 */
export function fixedFont(
  list: string,
  pixels: number,
  available: (name: string) => boolean,
): { readonly name: string; readonly points: number } {
  const name = namedFamilies(list).find(available) ?? FIXED_FONT_FALLBACK;
  return { name, points: Math.max(0, Math.round((pixels * 72) / 96)) };
}

// --- The keys and buttons held --------------------------------------------------------

/** Windows' key state bits as `GetInfo (294)` reports them (methods_info.cpp). */
export const KEY_BITS = {
  SHIFT: 0x01,
  CONTROL: 0x02,
  ALT: 0x04,
  LSHIFT: 0x08,
  RSHIFT: 0x10,
  LCONTROL: 0x20,
  RCONTROL: 0x40,
  LALT: 0x80,
  RALT: 0x100,
  CAPS_HELD: 0x200,
  NUM_HELD: 0x400,
  SCROLL_HELD: 0x800,
  CAPS_ON: 0x2000,
  NUM_ON: 0x4000,
  SCROLL_ON: 0x8000,
  LBUTTON: 0x10000,
  RBUTTON: 0x20000,
  MBUTTON: 0x40000,
} as const;

/**
 * The key a held code sets. Command (Meta) counts as Ctrl, as the page
 * counts it everywhere else for scripts.
 */
const HELD: Readonly<Record<string, number>> = {
  ShiftLeft: KEY_BITS.LSHIFT,
  ShiftRight: KEY_BITS.RSHIFT,
  ControlLeft: KEY_BITS.LCONTROL,
  ControlRight: KEY_BITS.RCONTROL,
  MetaLeft: KEY_BITS.LCONTROL,
  MetaRight: KEY_BITS.RCONTROL,
  AltLeft: KEY_BITS.LALT,
  AltRight: KEY_BITS.RALT,
  CapsLock: KEY_BITS.CAPS_HELD,
  NumLock: KEY_BITS.NUM_HELD,
  ScrollLock: KEY_BITS.SCROLL_HELD,
};

/** What a key or mouse event says about the modifiers and lock keys. */
export interface EventKeys {
  readonly shift: boolean;
  readonly ctrl: boolean;
  readonly alt: boolean;
  readonly meta: boolean;
  /** `getModifierState` for the three lock keys: whether each is on. */
  readonly capsOn: boolean;
  readonly numOn: boolean;
  readonly scrollOn: boolean;
}

/**
 * The keys and buttons held, kept from the page's key and pointer events.
 * Each event's own modifier flags are trusted over what was seen before: a
 * key released while the page did not have the focus sent no key-up.
 */
export class KeyState {
  readonly #held = new Set<string>();
  #mods = { shift: false, ctrl: false, alt: false };
  #locks = 0;
  #buttons = 0;

  /** A key went down (`code` as `KeyboardEvent.code`). */
  down(code: string, keys: EventKeys): void {
    if (code in HELD) this.#held.add(code);
    this.#event(keys);
  }

  /** A key came up. */
  up(code: string, keys: EventKeys): void {
    this.#held.delete(code);
    this.#event(keys);
  }

  /** A pointer event: `buttons` as `MouseEvent.buttons` (1 left, 2 right, 4 middle). */
  pointer(buttons: number, keys: EventKeys): void {
    this.#buttons = buttons;
    this.#event(keys);
  }

  /** The page lost the focus: nothing is held any more (the lock keys stay as they were). */
  blur(): void {
    this.#held.clear();
    this.#mods = { shift: false, ctrl: false, alt: false };
    this.#buttons = 0;
  }

  #event(k: EventKeys): void {
    const ctrl = k.ctrl || k.meta;
    this.#mods = { shift: k.shift, ctrl, alt: k.alt };
    const drop = (on: boolean, side: string): void => {
      if (on) return;
      this.#held.delete(`${side}Left`);
      this.#held.delete(`${side}Right`);
    };
    drop(k.shift, "Shift");
    drop(k.ctrl, "Control");
    drop(k.meta, "Meta");
    drop(k.alt, "Alt");
    this.#locks =
      (k.capsOn ? KEY_BITS.CAPS_ON : 0) |
      (k.numOn ? KEY_BITS.NUM_ON : 0) |
      (k.scrollOn ? KEY_BITS.SCROLL_ON : 0);
  }

  /** `GetInfo (294)`. */
  get bits(): number {
    let bits = this.#locks;
    if (this.#mods.shift) bits |= KEY_BITS.SHIFT;
    if (this.#mods.ctrl) bits |= KEY_BITS.CONTROL;
    if (this.#mods.alt) bits |= KEY_BITS.ALT;
    for (const code of this.#held) bits |= HELD[code] ?? 0;
    if (this.#buttons & 1) bits |= KEY_BITS.LBUTTON;
    if (this.#buttons & 2) bits |= KEY_BITS.RBUTTON;
    if (this.#buttons & 4) bits |= KEY_BITS.MBUTTON;
    return bits;
  }
}

// --- The mouse over the output ------------------------------------------------------

/** The least time between two page states sent for the mouse alone, in milliseconds. */
export const MOUSE_INTERVAL = 100;

/**
 * The mouse's last position over the output area, in whole CSS pixels
 * (MUSHclient's `m_lastMousePosition`, in the output view's client
 * coordinates; -1, -1 once it left, as `WM_MOUSELEAVE` sets it). A move asks
 * for the page state to be sent at once when none was sent for the mouse in
 * the last `MOUSE_INTERVAL`, otherwise once that time is up, with the
 * position as it is then: at most ten a second, and the last always sent.
 */
export class MouseReport {
  #at: { x: number; y: number } | null = null;
  #sent = -Infinity;
  #waiting = false;
  readonly #now: () => number;
  readonly #later: (run: () => void, ms: number) => void;
  readonly #send: () => void;

  constructor(now: () => number, later: (run: () => void, ms: number) => void, send: () => void) {
    this.#now = now;
    this.#later = later;
    this.#send = send;
  }

  /** The position the page state carries; undefined until the mouse was over the output. */
  get position(): { readonly x: number; readonly y: number } | undefined {
    return this.#at ?? undefined;
  }

  /** The mouse moved to (x, y) over the output area. */
  moved(x: number, y: number): void {
    const at = { x: Math.round(x), y: Math.round(y) };
    if (this.#at !== null && this.#at.x === at.x && this.#at.y === at.y) return;
    this.#at = at;
    if (this.#waiting) return;
    const wait = this.#sent + MOUSE_INTERVAL - this.#now();
    if (wait <= 0) {
      this.#fire();
      return;
    }
    this.#waiting = true;
    this.#later(() => {
      this.#waiting = false;
      this.#fire();
    }, wait);
  }

  /** The mouse left the output area. */
  left(): void {
    this.moved(-1, -1);
  }

  #fire(): void {
    this.#sent = this.#now();
    this.#send();
  }
}

// --- The word under the mouse -----------------------------------------------------------

/**
 * The page state's `menuPoint` for a character under the pointer: the line's
 * id and the byte offset of that character in the world's text. `shown` is
 * the character offset into the line as the page shows it.
 */
export function menuPoint(
  line: { readonly id: number; readonly text: Uint8Array },
  shown: number,
  encoding: Encoding,
): { readonly line: number; readonly offset: number } {
  return { line: line.id, offset: charsToBytes(decodeBytes(line.text, encoding), shown, encoding) };
}

// --- The tab's title ---------------------------------------------------------------------

/**
 * The browser tab's title as MUSHclient's main window title is made
 * (`CMainFrame::FixUpTitleBar`): `SetMainTitle`'s title when the open world
 * set one; otherwise the program's own title. MUSHclient's adds the active
 * world's name unless its window is maximised, which the world's window
 * here always is; the page names the open world instead, as a tab is
 * told apart from others by its title. A client for one MUD is called by
 * the MUD's name.
 */
export function tabTitle(o: {
  readonly mainTitle: string;
  readonly single: string | null;
  readonly world: string | null;
}): string {
  if (o.mainTitle !== "") return o.mainTitle;
  if (o.single !== null) return o.single;
  return o.world === null ? "WebMUSH" : `${o.world} – WebMUSH`;
}
