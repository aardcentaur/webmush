// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Start-up, the page's state, and opening a world.

import type { SingleSettings } from "./client-settings.ts";
import type { Bytes, MessageBase } from "./envelope.ts";
import { envelopeFields } from "./envelope.ts";
import * as s from "./schema.ts";

/**
 * Facts the engine must hold so that it never has to ask the page
 * (the engine may be asleep in a dialog, and miniwindow scripts read these
 * sizes synchronously). Sent in `start` and, whole, in
 * `pageState` whenever any of it changes.
 */
export interface PageState {
  /** The output area: its size in CSS pixels (one miniwindow pixel each) and in characters of the output font. */
  readonly output: {
    readonly width: number;
    readonly height: number;
    readonly columns: number;
    readonly rows: number;
  };
  /** The output font in use and its metrics, in CSS pixels. */
  readonly font: {
    readonly family: string;
    readonly size: number;
    readonly charWidth: number;
    readonly lineHeight: number;
  };
  /** Whether the page has the keyboard focus. */
  readonly focused: boolean;
  /** The colour scheme the player's system asks for. */
  readonly colourScheme: "light" | "dark";
  /** CSS pixels to device pixels. */
  readonly devicePixelRatio: number;
  /**
   * The screen, in CSS pixels (`screen.width`, `screen.height`): what a
   * program that is not DPI-aware, as MUSHclient is, is told the screen
   * measures. Absent from a page that does not report it.
   */
  readonly screen?: { readonly width: number; readonly height: number };
  /**
   * The world window's client area in CSS pixels: the output area and the
   * input line together (MUSHclient's child frame, which holds its output
   * view and its command window). Absent from a page that does not report it.
   */
  readonly frame?: { readonly width: number; readonly height: number };
  /**
   * The input line's font: the width of an average character and the height
   * of a line, in CSS pixels. Absent from a page that does not report it.
   */
  readonly inputFont?: { readonly charWidth: number; readonly lineHeight: number };
  /**
   * The width of the input line's text area in whole CSS pixels, as last
   * seen while the line was shown. Absent from a page that does not report it.
   */
  readonly inputWidth?: number;
  /**
   * The info bar (MUSHclient's, docked below the world window), in CSS
   * pixels: its size while shown, and while hidden the size it would have
   * (Windows keeps a hidden bar's size). Absent from a page that does not
   * report it.
   */
  readonly infoBar?: { readonly width: number; readonly height: number };
  /**
   * Where the output is scrolled: `top`, the pixel row of the whole output at
   * the top of the view (MUSHclient's scroll position), and `frozen`, whether
   * the view has stopped following new lines (MUSHclient's paused view: the
   * player scrolled up, or a script called `Pause`). `atEnd`, when present,
   * says whether the view shows the end of the output (scrolled as far down
   * as it goes, or following the newest line): the page's pixel rows need
   * not add up to MUSHclient's whole lines, so the engine answers MUSHclient's
   * last scroll position then, whatever `top` is. Sent again whenever any of
   * them changes. Absent from a page that does not report it.
   */
  readonly scroll?: { readonly top: number; readonly frozen: boolean; readonly atEnd?: boolean };
  /**
   * The browser window's client area (MUSHclient's main window's), in CSS
   * pixels. Absent from a page that does not report it.
   */
  readonly window?: { readonly width: number; readonly height: number };
  /** Whether the page fills the screen. Absent from a page that does not report it. */
  readonly fullScreen?: boolean;
  /**
   * The page's bars as MUSHclient's main window has them, each its size in
   * CSS pixels: `status`, the bar with the status line, the world's name,
   * the connection and the line count; `main`, `game` and `activity`, the
   * three toolbars, 0 by 0 while the page has none of them. Absent from a
   * page that does not report them.
   */
  readonly bars?: {
    readonly status: { readonly width: number; readonly height: number };
    readonly main: { readonly width: number; readonly height: number };
    readonly game: { readonly width: number; readonly height: number };
    readonly activity: { readonly width: number; readonly height: number };
  };
  /**
   * The page's own fixed-pitch font (its input line's and editors'): the
   * family the browser draws it in and its size in whole points. Absent
   * from a page that does not report it.
   */
  readonly fixedFont?: { readonly name: string; readonly points: number };
  /**
   * Where the pointer last moved over the output area, in CSS pixels from its
   * top left corner; -1, -1 once it left. Sent at most ten times a second
   * while it moves (a move over a miniwindow also travels in `pointer`).
   * Absent until the pointer has been over the output area.
   */
  readonly mouse?: { readonly x: number; readonly y: number };
  /**
   * The keys and mouse buttons held and the lock keys' states, as Windows'
   * key state bits MUSHclient reports them: Shift 0x01, Ctrl 0x02, Alt 0x04,
   * left and right Shift 0x08 and 0x10, left and right Ctrl 0x20 and 0x40,
   * left and right Alt 0x80 and 0x100, Caps Lock, Num Lock and Scroll Lock
   * held 0x200, 0x400 and 0x800 and on 0x2000, 0x4000 and 0x8000, the left,
   * right and middle buttons 0x10000, 0x20000 and 0x40000. Absent from a
   * page that does not report it.
   */
  readonly keys?: number;
  /**
   * Where the last Ctrl+click on the output's text was: the line's id and a
   * byte offset into its text, at the character under the pointer. Absent
   * until there has been one.
   */
  readonly menuPoint?: { readonly line: number; readonly offset: number };
  /**
   * The page's setting for aliases in a UTF-8 world: true matches alias
   * patterns as UTF-8 text (`.` is one character, ignoring case covers
   * letters beyond A to Z); false or absent matches them against the
   * command's bytes, as MUSHclient does. Kept in the player's browser, never
   * in the world file. The engine compiles the open world's aliases again
   * when it changes.
   */
  readonly aliasesUtf8?: boolean;
}

/** What the page found the browser offers, before starting the engine. */
export interface PageFindings {
  /** The page is cross-origin isolated, so shared memory exists. */
  readonly crossOriginIsolated: boolean;
  /** The browser's private file system is available. */
  readonly privateFileSystem: boolean;
  /**
   * The browser offers module workers. Always true when the engine receives
   * this (it is running in one); kept so the engine's log records what the
   * page found.
   */
  readonly workers: boolean;
}

/**
 * Page to engine, first: start. Carries the protocol
 * version, the two blocks of shared memory (null each when the page is not
 * cross-origin isolated), the address the client was served from (the wire
 * opens `ws` relative to it), what the page found, and its
 * state. The engine replies `ready` or `failed`.
 */
export interface StartMessage extends MessageBase<"start"> {
  /**
   * The stop signal (stop.ts), at least `STOP_SIGNAL.BYTES` (12) bytes; the
   * worker refuses a smaller one and runs the session without the stop control.
   */
  readonly stopSignal: SharedArrayBuffer | null;
  /** The answer window (ask.ts, `ANSWER_WINDOW`). */
  readonly answerWindow: SharedArrayBuffer | null;
  /** The page's own address (`location.href`). */
  readonly servedFrom: string;
  readonly found: PageFindings;
  readonly page: PageState;
  /**
   * Present when the page was told the client is built for one MUD (the
   * server's client settings say "single"). The engine does not act on it:
   * it reads the server's settings itself and holds to those (`ready.settings`);
   * a difference is logged. Absent: the page was told any number of worlds.
   */
  readonly client?: ClientSetup;
}

/**
 * A client for one MUD, as the page was told it is configured.
 *
 * - `target`: the proxy's name for the MUD; every connection goes there;
 * - `world`: the world file the client opens, relative to the install
 *   folder (`worlds\Amethyst.mcl`); the player may choose another world
 *   file in its place (`useWorld`), and this one stays the fallback;
 * - `skipPlugins`: plugin files of the world that are not loaded, by file
 *   name alone, compared without regard to case.
 */
export interface ClientSetup {
  readonly target: string;
  readonly world: Bytes;
  readonly skipPlugins: readonly Bytes[];
}

/**
 * The world file a client for one MUD opens: the one the player chose
 * (`chosen`), or else the configured one; `exists` says whether that file
 * is in the store (a build without the MUD's files has none until the
 * player imports one).
 */
export interface ClientWorld {
  readonly world: Bytes;
  readonly exists: boolean;
  readonly chosen: boolean;
}

/**
 * Something that works less well than it should, for the whole session. The page shows each prominently.
 *
 * - `no-storage`: the private file system is unavailable; the engine runs on
 *   memory and nothing will be saved;
 * - `not-persistent`: the browser did not agree to keep the site's data
 *   (the page shows whether persistent storage was granted);
 * - `no-dialogs`: no answer window; a function that must wait raises a Lua
 *   error at once;
 * - `no-stop`: no stop signal; the page cannot stop a running script.
 */
export type Degradation = "no-storage" | "not-persistent" | "no-dialogs" | "no-stop";

/**
 * A world the player can open: its file in the store (relative to the install
 * folder, `worlds\name.mcl`), its name, and its target: the proxy's target
 * name it connects to (empty when the file names none). The page can flag a
 * world whose target the proxy does not offer.
 *
 * The target is the world's `site`, unless the player chose a target for
 * the world in WebMUSH (`chooseTarget`): then `site` and `port` are present,
 * the address the world file itself names (kept as it was, so the file
 * still works in MUSHclient), and `target` is the choice.
 */
export interface WorldEntry {
  readonly file: Bytes;
  readonly name: Bytes;
  readonly target: Bytes;
  readonly site?: Bytes;
  readonly port?: number;
}

/**
 * Engine to page: the module and storage loaded.
 */
export interface ReadyMessage extends MessageBase<"ready"> {
  readonly worlds: readonly WorldEntry[];
  readonly degraded: readonly Degradation[];
  /**
   * Which of `degraded` a test hook of the worker forced (the store kept in
   * memory although the browser offers its private file system, say), so a
   * test page can tell a forced result from the browser's own. Absent
   * unless a test hook was asked for; a production page never asks.
   */
  readonly forced?: readonly Degradation[];
  /** For a client for one MUD: the world file it opens. */
  readonly client?: ClientWorld;
  /**
   * For a client for one MUD: the server's settings as the engine read them
   * itself (client-settings.ts) and holds to them. The engine never takes
   * the page's word for them (`start.client` is only compared and logged);
   * a page that was told otherwise draws itself again by these. Present
   * exactly when `client` is; absent, the engine keeps any number of worlds.
   */
  readonly settings?: SingleSettings;
}

/**
 * Why the engine could not start.
 *
 * - `version`: the page and the engine were written for different protocol
 *   versions: a stale cached file;
 * - `elsewhere`: the site is already open in another tab, which holds the
 *   store;
 * - `module`: the VM module did not load;
 * - `storage`: the store could not be opened.
 */
export type StartFailure = "version" | "elsewhere" | "module" | "storage";

/**
 * Engine to page: start-up failed, with a reason the page can show.
 *
 * On a version mismatch the engine sends this with its own version in the
 * envelope, which is not the page's: a page that receives any message whose
 * `version` is not its own shows a version mismatch and trusts
 * nothing else in it.
 */
export interface FailedMessage extends MessageBase<"failed"> {
  readonly reason: StartFailure;
  /** For the player. */
  readonly message: string;
}

/**
 * Engine to page, in place of `ready`: WebMUSH could not get a handle on
 * every one of its files in this browser now (another tab or window of the
 * site holds places, a page has only just been reloaded, or, rarely, WebMUSH
 * holds more files than the browser lets a site have open), so the store is
 * open only to be copied out. Nothing in it is changed or lost; no world
 * opens, no plugin loads, no script runs and nothing connects in this
 * session. The engine answers only `listFiles` and `exportEverything`;
 * every other request is `failed`.
 *
 * `files` and `folders`: how many files and folders of the player's own the
 * store holds (what the player would recognise, not the browser's files).
 *
 * `unreadable`: true where the store is open only to be copied out for
 * another reason. WebMUSH met an error reading the player's files, so some
 * of them cannot be read and are not counted. Closing tabs or reloading
 * does not help then.
 */
export interface ExportOnlyMessage extends MessageBase<"exportOnly"> {
  readonly files: number;
  readonly folders: number;
  readonly unreadable?: boolean;
}

/** Page to engine: the page's state changed. The whole state, every time. */
export interface PageStateMessage extends MessageBase<"pageState"> {
  readonly page: PageState;
}

/**
 * Page to engine: open a world. The engine loads it
 * and reports progress and the result in `status`.
 */
export interface OpenWorldMessage extends MessageBase<"openWorld"> {
  readonly file: Bytes;
}

/** Page to engine: close the open world, saving it. Reported in `status`. */
export type CloseWorldMessage = MessageBase<"closeWorld">;

export const worldEntrySchema = s.object({
  file: s.bytes,
  name: s.bytes,
  target: s.bytes,
  site: s.optional(s.bytes),
  port: s.optional(s.integer),
});
export const pageStateFieldsSchema = s.object({
  output: s.object({ width: s.number, height: s.number, columns: s.integer, rows: s.integer }),
  font: s.object({ family: s.string, size: s.number, charWidth: s.number, lineHeight: s.number }),
  focused: s.boolean,
  colourScheme: s.oneOf("light", "dark"),
  devicePixelRatio: s.number,
  screen: s.optional(s.object({ width: s.number, height: s.number })),
  frame: s.optional(s.object({ width: s.number, height: s.number })),
  inputFont: s.optional(s.object({ charWidth: s.number, lineHeight: s.number })),
  inputWidth: s.optional(s.integer),
  infoBar: s.optional(s.object({ width: s.number, height: s.number })),
  scroll: s.optional(s.object({ top: s.number, frozen: s.boolean, atEnd: s.optional(s.boolean) })),
  window: s.optional(s.object({ width: s.number, height: s.number })),
  fullScreen: s.optional(s.boolean),
  bars: s.optional(
    s.object({
      status: s.object({ width: s.number, height: s.number }),
      main: s.object({ width: s.number, height: s.number }),
      game: s.object({ width: s.number, height: s.number }),
      activity: s.object({ width: s.number, height: s.number }),
    }),
  ),
  fixedFont: s.optional(s.object({ name: s.string, points: s.integer })),
  mouse: s.optional(s.object({ x: s.number, y: s.number })),
  keys: s.optional(s.integer),
  menuPoint: s.optional(s.object({ line: s.integer, offset: s.integer })),
  aliasesUtf8: s.optional(s.boolean),
});
export const startSchema = s.object({
  ...envelopeFields("start"),
  stopSignal: s.nullable(s.shared),
  answerWindow: s.nullable(s.shared),
  servedFrom: s.string,
  found: s.object({
    crossOriginIsolated: s.boolean,
    privateFileSystem: s.boolean,
    workers: s.boolean,
  }),
  page: pageStateFieldsSchema,
  client: s.optional(
    s.object({
      target: s.string,
      world: s.bytes,
      skipPlugins: s.array(s.bytes),
    }),
  ),
});
export const clientWorldSchema = s.object({
  world: s.bytes,
  exists: s.boolean,
  chosen: s.boolean,
});
const degradationSchema = s.oneOf("no-storage", "not-persistent", "no-dialogs", "no-stop");
export const readySchema = s.object({
  ...envelopeFields("ready"),
  worlds: s.array(worldEntrySchema),
  degraded: s.array(degradationSchema),
  forced: s.optional(s.array(degradationSchema)),
  client: s.optional(clientWorldSchema),
  settings: s.optional(
    s.object({
      mode: s.literal("single"),
      target: s.string,
      world: s.string,
      title: s.string,
      knownSites: s.array(s.string),
      skipPlugins: s.array(s.string),
      maskTypingDefault: s.boolean,
      webAccess: s.array(s.string),
    }),
  ),
});
export const failedSchema = s.object({
  ...envelopeFields("failed"),
  reason: s.oneOf("version", "elsewhere", "module", "storage"),
  message: s.string,
});
export const exportOnlySchema = s.object({
  ...envelopeFields("exportOnly"),
  files: s.integer,
  folders: s.integer,
  unreadable: s.optional(s.boolean),
});
export const pageStateSchema = s.object({
  ...envelopeFields("pageState"),
  page: pageStateFieldsSchema,
});
export const openWorldSchema = s.object({ ...envelopeFields("openWorld"), file: s.bytes });
export const closeWorldSchema = s.object({ ...envelopeFields("closeWorld") });

export const startupAgree: [
  s.Equal<s.Infer<typeof worldEntrySchema>, WorldEntry>,
  s.Equal<s.Infer<typeof pageStateFieldsSchema>, PageState>,
  s.Equal<s.Infer<typeof startSchema>, StartMessage>,
  s.Equal<s.Infer<typeof readySchema>, ReadyMessage>,
  s.Equal<s.Infer<typeof failedSchema>, FailedMessage>,
  s.Equal<s.Infer<typeof exportOnlySchema>, ExportOnlyMessage>,
  s.Equal<s.Infer<typeof pageStateSchema>, PageStateMessage>,
  s.Equal<s.Infer<typeof openWorldSchema>, OpenWorldMessage>,
  s.Equal<s.Infer<typeof closeWorldSchema>, CloseWorldMessage>,
  s.Equal<s.Infer<typeof clientWorldSchema>, ClientWorld>,
] = [true, true, true, true, true, true, true, true, true, true];
