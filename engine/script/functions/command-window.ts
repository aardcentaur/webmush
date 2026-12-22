// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The input line's world functions (methods_commands.cpp): `GetCommand`,
// `SetCommand`, `SetCommandSelection`, `SelectCommand`, `PasteCommand`,
// `PushCommand`, `GetCommandList`, `DeleteCommandHistory`,
// `SetCommandWindowHeight`, and `DoCommand`.
//
// MUSHclient's command window is the page's input line. The page reports its
// text, selection and history whenever they change (`PageMirror`), so a
// script reads them without waiting; a function that changes the line
// changes that record at once and sends the change to the page.
//
// Positions on the line count its bytes, as MUSHclient's edit control
// counts them. A position a script gives inside a character of a UTF-8 world
// is that character's start, as the page cannot place the caret inside one.
//
// `DoCommand` takes MUSHclient's names for its menu and key commands
// (`CommandIDs`, accelerators.cpp, matched without regard to case). Those
// that mean something here are carried out (the engine's own after the
// script's task, as MUSHclient posts the command to its frame; the page's
// by the page). Every other name in MUSHclient's table returns eOK and does
// nothing, as a command MUSHclient posts and then ignores; only a name not in
// the table returns eNoSuchCommand.
//
// `SetCommandWindowHeight` sizes the input line in CSS pixels (0 hides it)
// and gives the output the rest of the world window. MUSHclient refuses a
// negative height, and one that leaves its output pane less than 20 pixels
// of its splitter window; the page has no splitter, borders or bar, so the
// output's room here is the world window's height (the page's `frame`) less
// the input line's.

import type { ByteString } from "../../api/model.ts";
import type { Effect, PageMenuCommand } from "../../../protocol/session.ts";
import { commandEntry } from "../../../protocol/commands.ts";
import type { ScriptSession } from "../session.ts";
import { bytes } from "../bytes.ts";
import {
  ctx,
  done,
  E,
  listOrNil,
  lstr,
  num,
  type Registry,
  str,
  toLong,
  toShort,
} from "./common.ts";
import { caretOf, type LineSelection, type PageMirror } from "./page-view.ts";

/** The engine's own commands `DoCommand` carries out, by MUSHclient's name. */
export const ENGINE_MENU_COMMANDS = [
  "Connect",
  "Disconnect",
  "ClearOutput",
  "Save",
  "DiscardQueuedCommands",
  "StopSoundPlaying",
  // View > Info Bar, and the world's notes area (a new notepad): the page's
  // controls for them reach the same code.
  "InfoBar",
  "NotesWorkArea",
  // Game > Wrap Output and Display > No Command Echo, the page's ticked items.
  "WrapOutput",
  "NoCommandEcho",
] as const;
export type EngineMenuCommand = (typeof ENGINE_MENU_COMMANDS)[number];

/** What the input line's functions need from the worker. */
export interface CommandWindowDeps {
  readonly mirror: PageMirror;
  /** Sends an effect to the page. */
  post(effect: Effect): void;
  /** Runs an engine command after the current task (the session it is for is given). */
  later(command: EngineMenuCommand, session: ScriptSession): void;
  /**
   * The world window (output and input line together) as the page last
   * reported it, in CSS pixels; null when the page has not reported it.
   */
  frame?(): { readonly width: number; readonly height: number } | null;
}

/** The least height MUSHclient leaves its output when sizing the command window. */
export const LEAST_OUTPUT_HEIGHT = 20;

/** Whether a name is one of the engine's own commands. */
function isEngineCommand(name: string): name is EngineMenuCommand {
  return (ENGINE_MENU_COMMANDS as readonly string[]).includes(name);
}

/** The functions of `createCommandWindowRegistry`, by the name a script sees. */
export const COMMAND_WINDOW_FUNCTIONS: readonly string[] = [
  "GetCommand",
  "SetCommand",
  "SetCommandSelection",
  "SelectCommand",
  "PasteCommand",
  "PushCommand",
  "GetCommandList",
  "DeleteCommandHistory",
  "SetCommandWindowHeight",
  "DoCommand",
];

/** Whether a world's text is UTF-8 (its `utf_8` option). */
function utf8Of(s: ScriptSession): boolean {
  return s.core.model.options.getNumber("utf_8") === 1;
}

/** The start of the character holding byte `offset` of a line (each byte is one unless UTF-8). */
function charStart(line: ByteString, offset: number, utf8: boolean): number {
  if (!utf8) return offset;
  let at = offset;
  while (at > 0 && at < line.length && (line.charCodeAt(at) & 0xc0) === 0x80) at--;
  return at;
}

/**
 * Windows' `SetSel (start, end)` on an edit control holding `length`
 * characters: an end of -1 is the end of the text, a start of -1 removes
 * the selection and leaves the caret where it was, and both are kept within
 * the text. The caret goes to `end`, so the selection is backward when
 * `end` is the lower.
 */
export function editSelection(
  start: number,
  end: number,
  length: number,
  caret: number,
): LineSelection {
  if (start === -1) return { start: caret, end: caret, backward: false };
  const clamp = (x: number): number => (x < 0 || x > length ? length : x);
  const a = clamp(start);
  const b = clamp(end);
  return a <= b ? { start: a, end: b, backward: false } : { start: b, end: a, backward: true };
}

/** The input line's functions, made for one session. */
export function createCommandWindowRegistry(deps: CommandWindowDeps): {
  readonly owner: string;
  readonly functions: Registry;
} {
  const m = deps.mirror;
  const set = (line: ByteString, caret: number): void => {
    m.commandText = line;
    const at = Math.min(caret, line.length);
    m.commandSelection = { start: at, end: at, backward: false };
  };
  return {
    owner: "ui",
    functions: {
      "world.GetCommand": done(() => lstr(m.commandText)),
      // Only an empty line is filled; otherwise eCommandNotEmpty.
      "world.SetCommand": done((_c, a) => {
        if (m.commandText !== "") return E.CommandNotEmpty;
        const t = str(a[0]);
        set(t, t.length);
        deps.post({ effect: "commandWindow", action: { op: "set", text: bytes(t) } });
        return E.OK;
      }),
      // SetSel (First - 1, Last); always eOK.
      "world.SetCommandSelection": done((c, a) => {
        const { s } = ctx(c);
        const start = toLong(num(a[0])) - 1;
        const end = toLong(num(a[1]));
        const line = m.commandText;
        const utf8 = utf8Of(s);
        const at = (x: number): number => (x < 0 ? x : charStart(line, x, utf8));
        m.commandSelection = editSelection(
          at(start),
          at(end),
          line.length,
          caretOf(m.commandSelection),
        );
        deps.post({ effect: "commandWindow", action: { op: "select", start, end } });
        return E.OK;
      }),
      "world.SelectCommand": done(() => {
        m.commandSelection = { start: 0, end: m.commandText.length, backward: false };
        deps.post({ effect: "commandWindow", action: { op: "select", start: 0, end: -1 } });
        return undefined;
      }),
      // The text replaces the selection (or goes in at the caret); the
      // selection that was replaced is returned, "" when there was none.
      "world.PasteCommand": done((_c, a) => {
        const line = m.commandText;
        const { start, end } = m.commandSelection;
        const insert = str(a[0]);
        const replaced = end > start ? line.slice(start, end) : "";
        set(line.slice(0, start) + insert + line.slice(end), start + insert.length);
        deps.post({
          effect: "commandWindow",
          action: { op: "replaceSelection", text: bytes(insert) },
        });
        return lstr(replaced);
      }),
      // The line goes into the history (AddToCommandHistory: not when empty
      // or the same as the last; the MUD's no-echo does not stop it here, as
      // PushCommand clears it for the call) and is emptied; it is returned.
      "world.PushCommand": done(() => {
        const line = m.commandText;
        if (line !== "" && line !== m.history[m.history.length - 1]) m.history.push(line);
        set("", 0);
        deps.post({ effect: "commandWindow", action: { op: "push", text: bytes(line) } });
        return lstr(line);
      }),
      // The newest `count` commands, newest first (all for 0 or less); nil when there are none.
      "world.GetCommandList": done((_c, a) => {
        const count = toLong(num(a[0]));
        const h = m.history;
        const n = count <= 0 ? h.length : Math.min(count, h.length);
        return listOrNil(h.slice(h.length - n).reverse());
      }),
      "world.DeleteCommandHistory": done(() => {
        m.history = [];
        deps.post({ effect: "commandWindow", action: { op: "clearHistory" } });
        return undefined;
      }),
      // SetCommandWindowHeight (short Height): eBadParameter when negative,
      // when there is no world window, or when the output would keep less
      // than 20 pixels.
      "world.SetCommandWindowHeight": done((_c, a) => {
        const height = toShort(num(a[0]));
        if (height < 0) return E.BadParameter;
        const frame = deps.frame?.() ?? null;
        if (frame === null) return E.BadParameter;
        if (frame.height - height < LEAST_OUTPUT_HEIGHT) return E.BadParameter;
        deps.post({ effect: "commandWindow", action: { op: "height", height } });
        return E.OK;
      }),
      "world.DoCommand": done((c, a) => {
        const { s } = ctx(c);
        const entry = commandEntry(str(a[0]));
        if (entry === undefined) return E.NoSuchCommand;
        if (entry.carrier === "page") {
          pageCommand(m, entry.name);
          deps.post({ effect: "menuCommand", command: entry.name });
        } else if (entry.carrier === "engine" && isEngineCommand(entry.name)) {
          deps.later(entry.name, s);
        }
        return E.OK;
      }),
    },
  };
}

/** What the engine's own record changes at once for a command the page carries out. */
function pageCommand(m: PageMirror, command: PageMenuCommand): void {
  switch (command) {
    case "ClearCommandHistory":
      m.history = [];
      return;
    case "FreezeOutput":
      m.frozen = !m.frozen;
      return;
    case "End":
      m.frozen = false;
      return;
    default:
      return;
  }
}
