// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The rest of a session's messages: status, commands, notices, restarts, the
// small page-level effects, sound and log.

import type { Bytes, Encoding, MessageBase, Rgb } from "./envelope.ts";
import { encodingSchema, envelopeFields, rgbSchema } from "./envelope.ts";
import type { InputFontEffect, SendProgressEffect } from "./input.ts";
import { inputFontSchema, sendProgressSchema } from "./input.ts";
import type { PluginLoadReport } from "./requests.ts";
import { loadReportSchema } from "./requests.ts";
import * as s from "./schema.ts";

// ---------------------------------------------------------------------------
// Status

/** The reason words of close code 4002. */
export type ConnectFailureReason = "refused" | "timed out" | "no such host" | "unreachable";

/**
 * How a connection ended: one case per way the proxy can close it, with the
 * WebSocket close code as received. The same cases as the engine's own
 * `WireClose` (engine/api/wire.ts), restated because the page may not import
 * the engine.
 *
 * - `client-closed`: this side closed it (the player disconnected, or the
 *   world closed);
 * - `mud-closed` (4000): the MUD closed it; everything before was delivered;
 * - `unknown-target` (4001): the proxy has no world of that name;
 * - `connect-failed` (4002): the proxy could not reach the MUD; `reason` is
 *   "unknown" for a word this version does not know;
 * - `mud-error` (4003): the MUD connection failed after it was made;
 * - `too-many-connections` (4004): refused by the proxy's policy;
 * - `ping-timeout` (4005): the proxy heard no answer to its pings;
 * - `proxy-shutdown` (1001): the proxy is shutting down;
 * - `text-refused` (1003), `message-too-big` (1009): this side broke the
 *   wire's rules (a bug);
 * - `connection-lost`: any other code, or none (1006).
 */
export type CloseReason =
  | { readonly kind: "client-closed"; readonly code: number }
  | { readonly kind: "mud-closed"; readonly code: 4000 }
  | { readonly kind: "unknown-target"; readonly code: 4001 }
  | {
      readonly kind: "connect-failed";
      readonly code: 4002;
      readonly reason: ConnectFailureReason | "unknown";
    }
  | { readonly kind: "mud-error"; readonly code: 4003 }
  | { readonly kind: "too-many-connections"; readonly code: 4004 }
  | { readonly kind: "ping-timeout"; readonly code: 4005 }
  | { readonly kind: "proxy-shutdown"; readonly code: 1001 }
  | { readonly kind: "text-refused"; readonly code: 1003 }
  | { readonly kind: "message-too-big"; readonly code: 1009 }
  | { readonly kind: "connection-lost"; readonly code: number };

/**
 * The connection to the MUD. `connected` is the wire's `connected`
 * (the proxy has reached the MUD). `since` and `at` are milliseconds since 1970.
 */
export type ConnectionStatus =
  | { readonly state: "disconnected" }
  | { readonly state: "connecting" }
  | { readonly state: "connected"; readonly since: number }
  | { readonly state: "closed"; readonly reason: CloseReason; readonly at: number };

/**
 * The world. `opening` reports progress as a line the page may show;
 * `open` names the world and its encoding, the one place the encoding is
 * named; `failed` says why it did not open.
 */
export type WorldStatus =
  | { readonly state: "none" }
  | { readonly state: "opening"; readonly file: Bytes; readonly progress: string }
  | {
      readonly state: "open";
      readonly file: Bytes;
      readonly name: Bytes;
      readonly encoding: Encoding;
    }
  | { readonly state: "failed"; readonly file: Bytes; readonly reason: string };

/**
 * Engine to page: connection state and reason, the world, and the counters
 * the status bar shows. Sent whole whenever any of it changes.
 */
export interface StatusMessage extends MessageBase<"status"> {
  readonly world: WorldStatus;
  readonly connection: ConnectionStatus;
  /** Lines in the engine's buffer (MUSHclient's status bar shows this count). */
  readonly lines: number;
}

// ---------------------------------------------------------------------------
// Commands

/**
 * Page to engine: connect the open world to its MUD. The
 * engine does it through the wire and reports by `status`.
 */
export type ConnectMessage = MessageBase<"connect">;

/** Page to engine: disconnect. Reported by `status`. */
export type DisconnectMessage = MessageBase<"disconnect">;

/**
 * Page to engine: a line the player typed, or a UI action that stands for one
 * . The text is in the world's encoding.
 *
 * - `typed`: runs through aliases and command processing, as MUSHclient's
 *   command box does;
 * - `link`: a link whose action is `send` was clicked, handled as
 *   MUSHclient's output window handles the click: on a note line
 *   (`noteLine`; every link a script writes with `Hyperlink` is on one) the
 *   action runs through command processing as `Execute` runs it, aliases
 *   included, or calls a plugin's routine when it reads
 *   `!!<plugin id>:<routine>(<argument>)`; on a line from the MUD it is sent
 *   to the MUD as it is, without alias processing.
 * - `macro`: a macro key whose type is "send now" was pressed (MUSHclient's
 *   `SendMacro`): processed as a typed line, without auto-say, and kept out
 *   of the command history when the world's
 *   `do_not_add_macros_to_command_history` is on. The page never sends one
 *   while its line is masked.
 *
 * A command is a task: the engine runs it between other tasks.
 */
export interface CommandMessage extends MessageBase<"command"> {
  readonly text: Bytes;
  readonly origin: "typed" | "link" | "macro";
  /** For `link`: true when the link is on a note line; absent otherwise. */
  readonly noteLine?: boolean;
  /**
   * For `typed`: true when the page's line was masked (the MUD had turned
   * echo off) as the player pressed Enter; absent otherwise. The engine
   * takes the line as secret (a password: sent as one literal line, kept
   * nowhere) when this says so or when the MUD has echo off as it takes
   * the line, whichever says so.
   */
  readonly secret?: boolean;
}

// ---------------------------------------------------------------------------
// Notices

/**
 * What a script was running for, as MUSHclient names it in its messages:
 * the plugin (null for the world's own script) and the trigger, alias, timer
 * or callback, or `script` for the script itself (at load, or run directly).
 */
export interface ScriptSource {
  readonly plugin: { readonly id: string; readonly name: Bytes } | null;
  readonly item: {
    readonly type: "trigger" | "alias" | "timer" | "callback" | "script";
    readonly name: Bytes;
  };
}

/**
 * Something the player should be told outside the output:
 *
 * - `scriptError`: a Lua error ended a script; the task went on;
 * - `stopped`: a script was stopped from the page;
 * - `disabled`: the engine disabled an item: after a stop with "disable", or
 *   because it was running when the module died;
 * - `regexLimit`: a trigger's regular expression hit its limit and was
 *   treated as not matching; told once per trigger;
 * - `storageNearlyFull`: the store is close to the browser's quota;
 * - `passwordDropped`: a world file held a password, which WebMUSH does not
 *   keep; told once;
 * - `pluginNotLoaded`: a plugin the world names did not load when the world
 *   opened, with the loader's report (the output also has MUSHclient's
 *   lines about it);
 * - `worldWarnings`: the world file gave warnings as it opened (a trigger
 *   skipped because its pattern does not compile, an attribute not used),
 *   with the loader's report; MUSHclient shows these in a message box.
 */
export type Notice =
  | {
      readonly notice: "scriptError";
      readonly source: ScriptSource;
      readonly message: Bytes;
      readonly traceback: Bytes | null;
    }
  | { readonly notice: "stopped"; readonly source: ScriptSource }
  | {
      readonly notice: "disabled";
      readonly source: ScriptSource;
      readonly because: "stopped" | "module-died";
    }
  | { readonly notice: "regexLimit"; readonly source: ScriptSource }
  | { readonly notice: "storageNearlyFull"; readonly used: number; readonly quota: number }
  | { readonly notice: "passwordDropped"; readonly file: Bytes }
  | { readonly notice: "pluginNotLoaded"; readonly report: PluginLoadReport }
  | { readonly notice: "worldWarnings"; readonly report: PluginLoadReport };

/** Engine to page: a notice. */
export interface NotifyMessage extends MessageBase<"notify"> {
  readonly notice: Notice;
}

/**
 * Engine to page: the module died and the world is being reloaded. The connection stays open; lines keep arriving as plain styled
 * text meanwhile. Pending requests will be answered "restarted".
 */
export interface EngineRestartingMessage extends MessageBase<"engineRestarting"> {
  /** What was running when it died, if anything. */
  readonly running: ScriptSource | null;
  /** A one-line description of the death, for the debug view. */
  readonly description: string;
}

/**
 * Engine to page: the world and its plugins are loaded again:
 * what was disabled, and what was lost (everything changed since `lastSaved`,
 * milliseconds since 1970, or null if it had never been saved).
 */
export interface EngineRestartedMessage extends MessageBase<"engineRestarted"> {
  readonly disabled: ScriptSource | null;
  readonly lastSaved: number | null;
}

// ---------------------------------------------------------------------------
// Small page-level effects

/** One piece of the info bar's text, with the colour and font it was written in. */
export interface InfoRun {
  readonly text: Bytes;
  readonly colour: Rgb;
  /** The face as the script named it; empty for the bar's own font. */
  readonly font: Bytes;
  /** Points; 0 for the bar's own size. */
  readonly size: number;
  /** MUSHclient's `InfoFont` style bits: 1 bold, 2 italic, 4 underline, 8 strike-out. */
  readonly style: number;
}

/**
 * A small page-level effect of a world function (one message
 * kind with a named effect, so adding one does not change the protocol's
 * shape). Sources are MUSHclient 5.07's scripting/lua_methods.cpp.
 *
 * - `title`: `SetTitle` (line 5490): the world window's title.
 * - `mainTitle`: `SetMainTitle` (5380): the application's title.
 * - `statusText`: `SetStatus` (5465): the status bar's message.
 * - `infoBar`: the info bar's whole state after `Info`, `InfoClear`,
 *   `InfoColour`, `InfoBackground`, `InfoFont` or `ShowInfoBar` (4158 to
 *   4203, 5573); the engine keeps the state and sends it whole, at most
 *   once per turn of its event loop. There is one bar for the whole engine,
 *   as MUSHclient has one for the program: opening and closing worlds
 *   leaves it as it is. `background` is the whole bar's colour.
 * - `textRectangle`: `TextRectangle` (5705): the rectangle the output text
 *   occupies, resolved by the engine to output-area pixels (right and bottom
 *   exclusive), and its border settings. Re-sent when the
 *   output area's size changes.
 * - `clipboard`: `SetClipboard` (5275): put this text on the clipboard. The
 *   text is the world's bytes (its encoding, as `status` names it), the
 *   arguments joined as MUSHclient joins them. The world function returns
 *   at once and waits for nothing, as MUSHclient's does; the page writes the
 *   clipboard when it can (a browser may refuse without a recent user
 *   gesture, and nothing reports that back to the script).
 * - `accelerators`: the keys scripts have bound with `Accelerator` and
 *   `AcceleratorTo` (methods_accelerators.cpp), the whole set after each
 *   change and when a world opens or closes. The page catches these keys
 *   and sends `accelerator`; the engine does what the key is bound to.
 * - `cursor`: `SetCursor` (methods_output.cpp): MUSHclient's cursor number,
 *   -1 (none) to 12 (help), shown over the output at once. As Windows does,
 *   the page keeps it while a mouse button is held and puts back the
 *   hotspot's or the output's own cursor at the next move with no button
 *   held.
 * - `openUrl`: `OpenBrowser` (methods_utilities.cpp): an address the engine
 *   has checked starts `http://`, `https://` or `mailto:`, in any case. The
 *   page opens it in a new tab while the browser still counts the player's
 *   last click or key press as recent; otherwise it shows the address for
 *   the player to click.
 * - `outputImage`: `SetBackgroundImage` or `SetForegroundImage`
 *   (methods_output.cpp): the file's own bytes (a PNG or a Windows bitmap,
 *   checked by the engine as MUSHclient checks it) and the mode 0 to 13; no
 *   image when it was removed. The page decodes it and draws it behind the
 *   text or over it as MUSHclient's view does (`Blit_Bitmap`, mushview.cpp).
 *   Sent for both layers when a world opens.
 * - `commandWindow`: a script changed the input line (methods_commands.cpp).
 * - `outputView`: a script scrolled, paused or selected in the output.
 * - `menuCommand`: `DoCommand` with one of the command names the page
 *   carries out (MUSHclient's own spelling, matched without regard to case
 *   by the engine).
 * - `outputFont`: the open world's output font as its options name it
 *   (`output_font_name`, as written; `output_font_height` in points;
 *   `output_font_weight`, 0 for the font's own), `pixel_offset` (the pixels
 *   between the output's left edge and the text) and `line_spacing` (0: the
 *   font's own height). Sent when a world opens and whenever one of them
 *   changes; the page draws the output in that font, measures it, and
 *   counts the columns as MUSHclient does (the width less the offset, over
 *   the font's character width). A world that names no font has an empty
 *   name. Engines that do not send it leave the page's own font.
 * - `noEcho`: the two causes of MUSHclient's one echo-off flag
 *   (`m_bNoEcho`), kept apart. `on`: the MUD has turned the client's echo
 *   off (telnet's WILL ECHO, honoured unless the world's `no_echo_off` is
 *   set) while connected, typically for a password; off again when the MUD
 *   turns it back on, the connection closes or the world closes, or the
 *   player chooses Display > No Command Echo. While it is on, the page
 *   masks the input line, marks what is typed secret, keeps it out of its
 *   history and clears the line after sending. `player` (present only when
 *   true): the player chose Display > No Command Echo while echo was on
 *   (also while not connected); cleared by choosing it again, by the MUD
 *   turning echo on, and by a new connection. It changes nothing about the
 *   input line but what MUSHclient's flag does: a line sent is kept out of
 *   the history unless the world's `always_record_command_history` is on,
 *   and auto-repeat does not keep it. The menu item is ticked while either
 *   holds. Sent when either changes. Echo turning off is sent as soon as
 *   the engine hears of it, even in the middle of a task; any other
 *   change, when the task ends.
 * - `forgetCommand`: the engine took the most recent typed line the page
 *   sent without `secret` as secret, because the MUD had turned echo off
 *   before the page heard. The page removes that line from its history and
 *   from what it recalls, and clears it from the input line if it is still
 *   there. It carries no text. Sent at once, while the line is handled.
 * - `inputFont`, `sendProgress`: the input line's font, and how a paste or a
 *   file sent to the world is going (input.ts).
 * - `window`: a script acted on MUSHclient's main window or world window
 *   (methods_output.cpp, methods_utilities.cpp); see `WindowAction`.
 * - `logFile`: the world's log file opened (`open`) or closed, whoever did
 *   it (File > Log Session, `OpenLog`, `CloseLog`, the automatic log at
 *   connect and disconnect, a write that failed, the world closing). `path`
 *   is the file as the store names it in full (`C:\...`), kept after the log
 *   closes so the page can still fetch the file; empty when no log has been
 *   opened since the world opened. Sent once per change as it happens, and
 *   when a world opens. File > Log Session's tick, the world toolbar's
 *   button and the status bar's LOG follow it.
 * - `wrapOutput`: the world's `wrap` option ("Wrap output at column
 *   number"), whoever changed it (Game > Wrap Output, a script's
 *   `SetOption`, the Output page). Sent when a world opens and whenever it
 *   changes; Game > Wrap Output's tick follows it.
 * - `unseenLines`: the open world's count of lines the player has not seen
 *   (`GetInfo (202)`), as MUSHclient counts them for a world that is not in
 *   front: every line added while the page is hidden or lacks the focus
 *   adds one, the page getting the focus back clears it, and a script's
 *   `SetUnseenLines` sets it (to any whole number, so it may be 0 or less).
 *   Sent when it changes, at most four times a second however fast lines
 *   arrive (the last count always follows), and 0 when the world closes
 *   with some unseen. A world opens with none. The page may show it on
 *   the tab's icon.
 * - `menuFont`: `utils.menufontsize` set the height in pixels (5 to 30) of
 *   the font the page draws script menus in (`WindowMenu`, `Menu`): the
 *   program's, kept while the page is open. Sent only when a script sets it;
 *   until then the page's menus keep their own size.
 */
export type Effect =
  | { readonly effect: "title"; readonly title: Bytes }
  | { readonly effect: "mainTitle"; readonly title: Bytes }
  | { readonly effect: "statusText"; readonly text: Bytes }
  | {
      readonly effect: "infoBar";
      readonly visible: boolean;
      readonly background: Rgb;
      readonly runs: readonly InfoRun[];
    }
  | {
      readonly effect: "textRectangle";
      readonly left: number;
      readonly top: number;
      readonly right: number;
      readonly bottom: number;
      readonly borderOffset: number;
      readonly borderColour: Rgb;
      readonly borderWidth: number;
      readonly outsideFillColour: Rgb;
      /** MUSHclient's brush style number for the area outside the rectangle. */
      readonly outsideFillStyle: number;
    }
  | { readonly effect: "clipboard"; readonly text: Bytes }
  | { readonly effect: "accelerators"; readonly accelerators: readonly AcceleratorBinding[] }
  | { readonly effect: "cursor"; readonly cursor: number }
  | { readonly effect: "openUrl"; readonly url: Bytes }
  | {
      readonly effect: "outputImage";
      readonly layer: "background" | "foreground";
      /** 0 to 13, MUSHclient's modes: 0 stretch, 1 stretch keeping the aspect ratio, 2 and 3 the
       * same over the whole world window, 4 to 12 placed at a side or corner unscaled, 13 tiled. */
      readonly mode: number;
      readonly image: OutputImageFile | null;
    }
  | { readonly effect: "commandWindow"; readonly action: CommandWindowAction }
  | { readonly effect: "outputView"; readonly action: OutputViewAction }
  | { readonly effect: "menuCommand"; readonly command: PageMenuCommand }
  | { readonly effect: "noEcho"; readonly on: boolean; readonly player?: boolean }
  | { readonly effect: "forgetCommand" }
  | { readonly effect: "menuFont"; readonly size: number }
  | { readonly effect: "logFile"; readonly open: boolean; readonly path: Bytes }
  | { readonly effect: "wrapOutput"; readonly on: boolean }
  | { readonly effect: "unseenLines"; readonly count: number }
  | InputFontEffect
  | SendProgressEffect
  | {
      readonly effect: "outputFont";
      readonly name: Bytes;
      readonly points: number;
      readonly weight: number;
      readonly pixelOffset: number;
      readonly lineSpacing: number;
    }
  | { readonly effect: "window"; readonly action: WindowAction };

/**
 * What a script did to MUSHclient's windows that the page shows:
 *
 * - `outputBackground`: `SetBackgroundColour`: the colour the output area is
 *   filled with behind its text, images and miniwindows; null for the world's
 *   own (`NO_COLOUR`). The world's: it goes when the world closes.
 * - `frameBackground`: `SetFrameBackgroundColour`: the colour of the page
 *   behind the world (MUSHclient's main window's client area, seen where no
 *   world window covers it); null for the page's own. The program's: it
 *   stays when the world closes.
 * - `flash`: `FlashIcon`: draw the player's eye to the page while it does
 *   not have the focus; stop when it gets it.
 * - `activate`: `ActivateClient` or `Activate`: bring the page forward and
 *   put the focus in the input line, as far as the browser lets a page.
 * - `toolbar`: `SetToolBarPosition`, checked: where a bar (1 main, 2 game,
 *   3 activity, 4 info) is to float (`float`, `side` 1 top or 3 left) or dock
 *   (`side` 0 where it is, 1 top, 2 bottom, 3 left, 4 right), at `left`,
 *   `top` in the main window's client pixels. Kept for when the page has
 *   such a bar to place.
 */
export type WindowAction =
  | { readonly op: "outputBackground"; readonly colour: Rgb | null }
  | { readonly op: "frameBackground"; readonly colour: Rgb | null }
  | { readonly op: "flash" }
  | { readonly op: "activate" }
  | {
      readonly op: "toolbar";
      readonly which: number;
      readonly float: boolean;
      readonly side: number;
      readonly top: number;
      readonly left: number;
    };

/** An image file for the output, as the script named it. */
export interface OutputImageFile {
  readonly data: Bytes;
  readonly format: "png" | "bmp";
}

/**
 * A script's change to the input line (MUSHclient's command window). Text
 * is the world's bytes; positions count characters of the line as shown.
 *
 * - `set`: the line becomes `text` (`SetCommand`, which only fills an empty line);
 * - `replaceSelection`: `text` replaces the selection, or goes in at the
 *   caret (`PasteCommand`);
 * - `select`: Windows' `SetSel (start, end)` on the line
 *   (`SetCommandSelection (first, last)` sends `first - 1` and `last`;
 *   `SelectCommand` sends 0 and -1): `end` -1 is the end of the line, and
 *   `start` -1 removes the selection;
 * - `push`: `text` (what the line held) goes into the history, as a typed
 *   command does, and the line is emptied (`PushCommand`);
 * - `clearHistory`: the history is emptied (`DeleteCommandHistory`);
 * - `height`: the input line becomes `height` CSS pixels tall, 0 hiding it,
 *   and the output takes the rest of the world window
 *   (`SetCommandWindowHeight`; the engine has already refused a height
 *   that would leave the output less than 20 pixels). The page reports the
 *   new sizes in its next `pageState`. At 0 the line is only hidden from
 *   sight: it keeps the focus and takes typing, as MUSHclient's hidden
 *   command window does;
 * - `width`: the line wraps its text at `width` CSS pixels, 0 at its own
 *   width (`SetCommandWindowWidth`, of the Aardwolf build of MUSHclient). The
 *   page reports the new wrap points in its next `commandLine`.
 */
export type CommandWindowAction =
  | { readonly op: "set"; readonly text: Bytes }
  | { readonly op: "replaceSelection"; readonly text: Bytes }
  | { readonly op: "select"; readonly start: number; readonly end: number }
  | { readonly op: "push"; readonly text: Bytes }
  | { readonly op: "clearHistory" }
  | { readonly op: "height"; readonly height: number }
  | { readonly op: "width"; readonly width: number };

/** A place in the output: a line by its id, and a byte offset into its text. */
export interface OutputPoint {
  readonly line: number;
  readonly offset: number;
}

/**
 * A script's change to the output view.
 *
 * - `scroll`: `SetScroll (position, visible)`: `position` is the pixel row
 *   to show at the top (-1 the end, -2 where it is); `visible` whether the
 *   scroll bar is shown;
 * - `pause`: `Pause`: the view stops following new lines, or follows them again;
 * - `select`: `SetSelection`, resolved by the engine from line numbers and
 *   columns to lines by id and byte offsets (the end exclusive).
 */
export type OutputViewAction =
  | { readonly op: "scroll"; readonly position: number; readonly visible: boolean }
  | { readonly op: "pause"; readonly paused: boolean }
  | { readonly op: "select"; readonly start: OutputPoint; readonly end: OutputPoint };

/**
 * MUSHclient's command names (its `DoCommand` table) that the page carries
 * out: the input line's focus, caret and history, scrolling the output,
 * freezing it, and find.
 */
export const PAGE_MENU_COMMANDS = [
  "ActivateInputArea",
  "ClearCommandHistory",
  "CommandEnd",
  "CommandHome",
  "End",
  "Find",
  "FindAgain",
  "FreezeOutput",
  "LineDown",
  "LineUp",
  "NextCommand",
  "PageDown",
  "Pageup",
  "PreviousCommand",
  "RepeatLastCommand",
  "Start",
  // Macros: the function keys, Alt with a letter, and the named ones of the
  // game toolbar and the Connection menu (only while connected).
  "MacroF1",
  "MacroF2",
  "MacroF3",
  "MacroF4",
  "MacroF5",
  "MacroF6",
  "MacroF7",
  "MacroF8",
  "MacroF9",
  "MacroF10",
  "MacroF11",
  "MacroF12",
  "MacroShiftF1",
  "MacroShiftF2",
  "MacroShiftF3",
  "MacroShiftF4",
  "MacroShiftF5",
  "MacroShiftF6",
  "MacroShiftF7",
  "MacroShiftF8",
  "MacroShiftF9",
  "MacroShiftF10",
  "MacroShiftF11",
  "MacroShiftF12",
  "MacroCtrlF1",
  "MacroCtrlF2",
  "MacroCtrlF3",
  "MacroCtrlF5",
  "MacroCtrlF6",
  "MacroCtrlF7",
  "MacroCtrlF8",
  "MacroCtrlF9",
  "MacroCtrlF10",
  "MacroCtrlF11",
  "MacroCtrlF12",
  "AltA",
  "AltB",
  "AltJ",
  "AltK",
  "AltL",
  "AltM",
  "AltN",
  "AltO",
  "AltP",
  "AltQ",
  "AltR",
  "AltS",
  "AltT",
  "AltU",
  "AltX",
  "AltY",
  "AltZ",
  "Up",
  "North",
  "South",
  "East",
  "West",
  "Examine",
  "Look",
  "Take",
  "Whisper",
  "Quit",
  // Paste to World, Send File, the Shift+Tab menu of function names, and
  // packet debugging.
  "PasteToMush",
  "PasteFile",
  "CompleteFunction",
  "DebugIncomingPackets",
  // File > Log Session: the page shows its dialog, as MUSHclient's command does.
  "LogSession",
  // The page's own windows and controls: its About box, import, the plugins
  // list, the world's settings and item lists, saving, the clipboard, the
  // bars, full screen, the notepads, and addresses in the selected output.
  "About",
  "Import",
  "Plugins",
  "Preferences",
  "GlobalPreferences",
  "ConfigureTriggers",
  "ConfigureAliases",
  "ConfigureTimers",
  "ConfigureVariables",
  "ConfigureMacros",
  "ConfigureCommands",
  "SaveAs",
  "SaveSelection",
  "Copy",
  "Cut",
  "Paste",
  "SelectAll",
  "Undo",
  "ViewToolbar",
  "ViewWorldToolbar",
  "ViewStatusbar",
  "ResetToolbars",
  "FullScreenMode",
  "FlipToNotepad",
  "GoToURL",
  "SendMailTo",
  "New",
  "Open",
  "Close",
  // The world toolbar's Connect / Disconnect: disconnects while connected or
  // connecting, otherwise connects.
  "Connect_Or_Reconnect",
] as const;
export type PageMenuCommand = (typeof PAGE_MENU_COMMANDS)[number];

/**
 * A key a script bound. `key` is MUSHclient's name for it as
 * `AcceleratorList` writes it: modifiers in the order `Shift+`, `Ctrl+`,
 * `Alt+`, then the key's name from MUSHclient's table (`F5`, `A`,
 * `Numpad7`, `PageUp`, `;`). `send` is what it sends, `sendTo` where
 * (MUSHclient's send-to number; 10 is execute, as typed), `plugin` the
 * plugin that bound it, or null for the world.
 */
export interface AcceleratorBinding {
  readonly key: string;
  readonly send: Bytes;
  readonly sendTo: number;
  readonly plugin: string | null;
}

/**
 * Page to engine: the player pressed a key bound in the last `accelerators`
 * effect, named as that effect names it. The engine does what it is bound
 * to as a task, with the plugin that bound it as the current plugin.
 */
export interface AcceleratorMessage extends MessageBase<"accelerator"> {
  readonly key: string;
}

/**
 * Page to engine: the input line as it stands, sent when its text or
 * selection changes (at most once a frame while the player types) and when
 * its history changes. A script reads these without waiting for the page
 * (`GetCommand`, `GetCommandList`, `GetInfo` 236 and 237). `text` is the
 * world's bytes; `selectionStart` and `selectionEnd` count characters from 0
 * (equal when nothing is selected); `history`, the commands oldest first, is
 * present only when it changed since the last report.
 *
 * `wrap`, from a page that reports it: the line as a multi-line edit control
 * would wrap it at the width in force (the line's own, or the one
 * `SetCommandWindowWidth` set), in byte offsets of `text` from 0: where each
 * wrapped line starts (the first is 0), the caret (the selection's end), and
 * the wrapped line the caret is on, from 0. Sent again when the width
 * changes. While the MUD has echo off it describes the empty line.
 *
 * `shown`: the player sees what is typed even while the MUD has echo off
 * (the page shows typing as MUSHclient does, not as dots), so scripts may
 * read it as they read any line. Absent or false: while echo is off the
 * engine takes the line to be empty, whatever `text` holds. What is sent
 * while echo is off stays a secret line either way.
 */
export interface CommandLineMessage extends MessageBase<"commandLine"> {
  readonly text: Bytes;
  readonly selectionStart: number;
  readonly selectionEnd: number;
  readonly history?: readonly Bytes[];
  readonly wrap?: {
    readonly starts: readonly number[];
    readonly caret: number;
    readonly caretLine: number;
  };
  readonly shown?: boolean;
}

/**
 * Page to engine: what is selected in the output, sent when it changes;
 * null when nothing is. The end is exclusive. The engine turns it into
 * MUSHclient's line numbers and columns for `GetSelectionStartLine` and its
 * siblings.
 */
export interface SelectionMessage extends MessageBase<"selection"> {
  readonly selection: { readonly start: OutputPoint; readonly end: OutputPoint } | null;
}

/**
 * Page to engine: the sound in a buffer (1 to 10) stopped by itself (it
 * ended, could not be decoded, or the browser would not play it), so
 * `GetSoundStatus` says it is no longer playing.
 */
export interface SoundEndedMessage extends MessageBase<"soundEnded"> {
  readonly buffer: number;
}

/** Engine to page: a small page-level effect, with the meaning of the world function named. */
export interface EffectMessage extends MessageBase<"effect"> {
  readonly effect: Effect;
}

// ---------------------------------------------------------------------------
// Sound and log

/**
 * Play or stop a sound, from MUSHclient's `PlaySound`, `Sound`, `StopSound`
 * and a trigger's sound (methods_sounds.cpp, `PlaySoundFile` in doc.cpp).
 * The engine has read the file from the store and checked it as MUSHclient
 * does; it chooses the buffer and keeps each buffer's state for
 * `GetSoundStatus`.
 *
 * - `play`: `buffer` 1 to 10 (`PlaySound`'s buffers), or 0 for the one
 *   sound `Sound` and a trigger play outside them, which a new one replaces;
 *   `file` is the name the script gave (for messages); `data` the file's
 *   bytes; `volume` in decibels, 0 (full) down to -100; `pan` -100 (left) to
 *   100 (right), the decibels the other side is lowered by;
 * - `adjust`: `PlaySound` with no file name: a playing buffer's volume, pan
 *   and looping changed;
 * - `stop`: `buffer` 1 to 10, or 0 for all ten (`StopSound`);
 * - `cancel`: every sound, the ten buffers and `Sound`'s (the "stop sound
 *   playing" command).
 */
export type SoundCommand =
  | {
      readonly op: "play";
      readonly buffer: number;
      readonly file: Bytes;
      readonly data: Bytes;
      readonly loop: boolean;
      readonly volume: number;
      readonly pan: number;
    }
  | {
      readonly op: "adjust";
      readonly buffer: number;
      readonly volume: number;
      readonly pan: number;
      readonly loop: boolean;
    }
  | { readonly op: "stop"; readonly buffer: number }
  | { readonly op: "cancel" };

/** Engine to page: play or stop a sound. */
export interface SoundMessage extends MessageBase<"sound"> {
  readonly sound: SoundCommand;
}

/**
 * Engine to page: a diagnostic line for the page's debug view; never shown to
 * the player by default.
 */
export interface LogMessage extends MessageBase<"log"> {
  readonly level: "debug" | "info" | "warning" | "error";
  readonly text: string;
}

// ---------------------------------------------------------------------------
// Schemas

const closeReasonSchema = s.union(
  s.object({ kind: s.literal("client-closed"), code: s.integer }),
  s.object({ kind: s.literal("mud-closed"), code: s.literal(4000) }),
  s.object({ kind: s.literal("unknown-target"), code: s.literal(4001) }),
  s.object({
    kind: s.literal("connect-failed"),
    code: s.literal(4002),
    reason: s.oneOf("refused", "timed out", "no such host", "unreachable", "unknown"),
  }),
  s.object({ kind: s.literal("mud-error"), code: s.literal(4003) }),
  s.object({ kind: s.literal("too-many-connections"), code: s.literal(4004) }),
  s.object({ kind: s.literal("ping-timeout"), code: s.literal(4005) }),
  s.object({ kind: s.literal("proxy-shutdown"), code: s.literal(1001) }),
  s.object({ kind: s.literal("text-refused"), code: s.literal(1003) }),
  s.object({ kind: s.literal("message-too-big"), code: s.literal(1009) }),
  s.object({ kind: s.literal("connection-lost"), code: s.integer }),
);
const connectionSchema = s.union(
  s.object({ state: s.literal("disconnected") }),
  s.object({ state: s.literal("connecting") }),
  s.object({ state: s.literal("connected"), since: s.number }),
  s.object({ state: s.literal("closed"), reason: closeReasonSchema, at: s.number }),
);
const worldSchema = s.union(
  s.object({ state: s.literal("none") }),
  s.object({ state: s.literal("opening"), file: s.bytes, progress: s.string }),
  s.object({ state: s.literal("open"), file: s.bytes, name: s.bytes, encoding: encodingSchema }),
  s.object({ state: s.literal("failed"), file: s.bytes, reason: s.string }),
);
export const statusSchema = s.object({
  ...envelopeFields("status"),
  world: worldSchema,
  connection: connectionSchema,
  lines: s.integer,
});
export const connectSchema = s.object({ ...envelopeFields("connect") });
export const disconnectSchema = s.object({ ...envelopeFields("disconnect") });
export const commandSchema = s.object({
  ...envelopeFields("command"),
  text: s.bytes,
  origin: s.oneOf("typed", "link", "macro"),
  noteLine: s.optional(s.boolean),
  secret: s.optional(s.boolean),
});
const scriptSourceSchema = s.object({
  plugin: s.nullable(s.object({ id: s.string, name: s.bytes })),
  item: s.object({
    type: s.oneOf("trigger", "alias", "timer", "callback", "script"),
    name: s.bytes,
  }),
});
const noticeSchema = s.union(
  s.object({
    notice: s.literal("scriptError"),
    source: scriptSourceSchema,
    message: s.bytes,
    traceback: s.nullable(s.bytes),
  }),
  s.object({ notice: s.literal("stopped"), source: scriptSourceSchema }),
  s.object({
    notice: s.literal("disabled"),
    source: scriptSourceSchema,
    because: s.oneOf("stopped", "module-died"),
  }),
  s.object({ notice: s.literal("regexLimit"), source: scriptSourceSchema }),
  s.object({ notice: s.literal("storageNearlyFull"), used: s.number, quota: s.number }),
  s.object({ notice: s.literal("passwordDropped"), file: s.bytes }),
  s.object({ notice: s.literal("pluginNotLoaded"), report: loadReportSchema }),
  s.object({ notice: s.literal("worldWarnings"), report: loadReportSchema }),
);
export const notifySchema = s.object({ ...envelopeFields("notify"), notice: noticeSchema });
export const engineRestartingSchema = s.object({
  ...envelopeFields("engineRestarting"),
  running: s.nullable(scriptSourceSchema),
  description: s.string,
});
export const engineRestartedSchema = s.object({
  ...envelopeFields("engineRestarted"),
  disabled: s.nullable(scriptSourceSchema),
  lastSaved: s.nullable(s.number),
});
const outputPointSchema = s.object({ line: s.integer, offset: s.integer });
const infoRunSchema = s.object({
  text: s.bytes,
  colour: rgbSchema,
  font: s.bytes,
  size: s.number,
  style: s.integer,
});
const effectSchema = s.union(
  s.object({ effect: s.literal("title"), title: s.bytes }),
  s.object({ effect: s.literal("mainTitle"), title: s.bytes }),
  s.object({ effect: s.literal("statusText"), text: s.bytes }),
  s.object({
    effect: s.literal("infoBar"),
    visible: s.boolean,
    background: rgbSchema,
    runs: s.array(infoRunSchema),
  }),
  s.object({
    effect: s.literal("textRectangle"),
    left: s.number,
    top: s.number,
    right: s.number,
    bottom: s.number,
    borderOffset: s.number,
    borderColour: rgbSchema,
    borderWidth: s.number,
    outsideFillColour: rgbSchema,
    outsideFillStyle: s.integer,
  }),
  s.object({ effect: s.literal("clipboard"), text: s.bytes }),
  s.object({
    effect: s.literal("accelerators"),
    accelerators: s.array(
      s.object({
        key: s.string,
        send: s.bytes,
        sendTo: s.integer,
        plugin: s.nullable(s.string),
      }),
    ),
  }),
  s.object({ effect: s.literal("cursor"), cursor: s.integer }),
  s.object({ effect: s.literal("openUrl"), url: s.bytes }),
  s.object({
    effect: s.literal("outputImage"),
    layer: s.oneOf("background", "foreground"),
    mode: s.integer,
    image: s.nullable(s.object({ data: s.bytes, format: s.oneOf("png", "bmp") })),
  }),
  s.object({
    effect: s.literal("commandWindow"),
    action: s.union(
      s.object({ op: s.literal("set"), text: s.bytes }),
      s.object({ op: s.literal("replaceSelection"), text: s.bytes }),
      s.object({ op: s.literal("select"), start: s.integer, end: s.integer }),
      s.object({ op: s.literal("push"), text: s.bytes }),
      s.object({ op: s.literal("clearHistory") }),
      s.object({ op: s.literal("height"), height: s.integer }),
      s.object({ op: s.literal("width"), width: s.integer }),
    ),
  }),
  s.object({
    effect: s.literal("outputView"),
    action: s.union(
      s.object({ op: s.literal("scroll"), position: s.integer, visible: s.boolean }),
      s.object({ op: s.literal("pause"), paused: s.boolean }),
      s.object({ op: s.literal("select"), start: outputPointSchema, end: outputPointSchema }),
    ),
  }),
  s.object({ effect: s.literal("menuCommand"), command: s.oneOf(...PAGE_MENU_COMMANDS) }),
  s.object({ effect: s.literal("noEcho"), on: s.boolean, player: s.optional(s.boolean) }),
  s.object({ effect: s.literal("forgetCommand") }),
  s.object({ effect: s.literal("menuFont"), size: s.integer }),
  s.object({ effect: s.literal("logFile"), open: s.boolean, path: s.bytes }),
  s.object({ effect: s.literal("wrapOutput"), on: s.boolean }),
  s.object({ effect: s.literal("unseenLines"), count: s.integer }),
  inputFontSchema,
  sendProgressSchema,
  s.object({
    effect: s.literal("outputFont"),
    name: s.bytes,
    points: s.integer,
    weight: s.integer,
    pixelOffset: s.integer,
    lineSpacing: s.integer,
  }),
  s.object({
    effect: s.literal("window"),
    action: s.union(
      s.object({ op: s.literal("outputBackground"), colour: s.nullable(rgbSchema) }),
      s.object({ op: s.literal("frameBackground"), colour: s.nullable(rgbSchema) }),
      s.object({ op: s.literal("flash") }),
      s.object({ op: s.literal("activate") }),
      s.object({
        op: s.literal("toolbar"),
        which: s.integer,
        float: s.boolean,
        side: s.integer,
        top: s.integer,
        left: s.integer,
      }),
    ),
  }),
);
export const effectMessageSchema = s.object({ ...envelopeFields("effect"), effect: effectSchema });
const soundCommandSchema = s.union(
  s.object({
    op: s.literal("play"),
    buffer: s.integer,
    file: s.bytes,
    data: s.bytes,
    loop: s.boolean,
    volume: s.number,
    pan: s.number,
  }),
  s.object({
    op: s.literal("adjust"),
    buffer: s.integer,
    volume: s.number,
    pan: s.number,
    loop: s.boolean,
  }),
  s.object({ op: s.literal("stop"), buffer: s.integer }),
  s.object({ op: s.literal("cancel") }),
);
export const soundSchema = s.object({ ...envelopeFields("sound"), sound: soundCommandSchema });
export const acceleratorSchema = s.object({ ...envelopeFields("accelerator"), key: s.string });
export const commandLineSchema = s.object({
  ...envelopeFields("commandLine"),
  text: s.bytes,
  selectionStart: s.integer,
  selectionEnd: s.integer,
  history: s.optional(s.array(s.bytes)),
  wrap: s.optional(
    s.object({ starts: s.array(s.integer), caret: s.integer, caretLine: s.integer }),
  ),
  shown: s.optional(s.boolean),
});
export const selectionSchema = s.object({
  ...envelopeFields("selection"),
  selection: s.nullable(s.object({ start: outputPointSchema, end: outputPointSchema })),
});
export const soundEndedSchema = s.object({ ...envelopeFields("soundEnded"), buffer: s.integer });
export const logSchema = s.object({
  ...envelopeFields("log"),
  level: s.oneOf("debug", "info", "warning", "error"),
  text: s.string,
});

export const sessionAgree: [
  s.Equal<s.Infer<typeof closeReasonSchema>, CloseReason>,
  s.Equal<s.Infer<typeof statusSchema>, StatusMessage>,
  s.Equal<s.Infer<typeof connectSchema>, ConnectMessage>,
  s.Equal<s.Infer<typeof disconnectSchema>, DisconnectMessage>,
  s.Equal<s.Infer<typeof commandSchema>, CommandMessage>,
  s.Equal<s.Infer<typeof notifySchema>, NotifyMessage>,
  s.Equal<s.Infer<typeof engineRestartingSchema>, EngineRestartingMessage>,
  s.Equal<s.Infer<typeof engineRestartedSchema>, EngineRestartedMessage>,
  s.Equal<s.Infer<typeof effectMessageSchema>, EffectMessage>,
  s.Equal<s.Infer<typeof soundSchema>, SoundMessage>,
  s.Equal<s.Infer<typeof logSchema>, LogMessage>,
  s.Equal<s.Infer<typeof acceleratorSchema>, AcceleratorMessage>,
  s.Equal<s.Infer<typeof commandLineSchema>, CommandLineMessage>,
  s.Equal<s.Infer<typeof selectionSchema>, SelectionMessage>,
  s.Equal<s.Infer<typeof soundEndedSchema>, SoundEndedMessage>,
] = [true, true, true, true, true, true, true, true, true, true, true, true, true, true, true];
