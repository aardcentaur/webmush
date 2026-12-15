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
// Positions on the line count characters as the page shows them. MUSHclient
// counts the edit control's characters, which in a UTF-8 world are bytes; a
// script that selects by position in a line of plain ASCII sees no
// difference.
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
import { bytes, text } from "../bytes.ts";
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
import type { PageMirror } from "./page-view.ts";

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

/** The line's bytes as the characters the page shows (one byte each unless UTF-8). */
function chars(line: ByteString, utf8: boolean): string {
  if (!utf8) return line;
  return new TextDecoder("utf-8").decode(bytes(line));
}

/** Characters back to the world's bytes. */
function unchars(shown: string, utf8: boolean): ByteString {
  if (!utf8) return shown;
  return text(new TextEncoder().encode(shown));
}

/**
 * Windows' `SetSel (start, end)` on an edit control holding `length`
 * characters: an end of -1 is the end of the text, a start of -1 removes
 * the selection (the caret stays where the selection ended), and both are
 * kept within the text, the lower first.
 */
export function editSelection(
  start: number,
  end: number,
  length: number,
  caret: number,
): { start: number; end: number } {
  if (start === -1) return { start: caret, end: caret };
  const clamp = (x: number): number => (x < 0 || x > length ? length : x);
  const a = clamp(start);
  const b = clamp(end);
  return a <= b ? { start: a, end: b } : { start: b, end: a };
}

/** The input line's functions, made for one session. */
export function createCommandWindowRegistry(deps: CommandWindowDeps): {
  readonly owner: string;
  readonly functions: Registry;
} {
  const m = deps.mirror;
  const set = (s: ScriptSession, line: ByteString, start: number, end: number): void => {
    m.commandText = line;
    // The page reports how the changed line wraps once it has it.
    m.commandWrap = null;
    const length = chars(line, utf8Of(s)).length;
    m.commandSelection = {
      start: Math.min(start, length),
      end: Math.min(end, length),
    };
  };
  return {
    owner: "ui",
    functions: {
      "world.GetCommand": done(() => lstr(m.commandText)),
      // Only an empty line is filled; otherwise eCommandNotEmpty.
      "world.SetCommand": done((c, a) => {
        const { s } = ctx(c);
        if (m.commandText !== "") return E.CommandNotEmpty;
        const t = str(a[0]);
        const length = chars(t, utf8Of(s)).length;
        set(s, t, length, length);
        deps.post({ effect: "commandWindow", action: { op: "set", text: bytes(t) } });
        return E.OK;
      }),
      // SetSel (First - 1, Last); always eOK.
      "world.SetCommandSelection": done((c, a) => {
        const { s } = ctx(c);
        const start = toLong(num(a[0])) - 1;
        const end = toLong(num(a[1]));
        const length = chars(m.commandText, utf8Of(s)).length;
        m.commandSelection = editSelection(start, end, length, m.commandSelection.end);
        deps.post({ effect: "commandWindow", action: { op: "select", start, end } });
        return E.OK;
      }),
      "world.SelectCommand": done((c) => {
        const { s } = ctx(c);
        m.commandSelection = { start: 0, end: chars(m.commandText, utf8Of(s)).length };
        deps.post({ effect: "commandWindow", action: { op: "select", start: 0, end: -1 } });
        return undefined;
      }),
      // The text replaces the selection (or goes in at the caret); the
      // selection that was replaced is returned, "" when there was none.
      "world.PasteCommand": done((c, a) => {
        const { s } = ctx(c);
        const utf8 = utf8Of(s);
        const shown = chars(m.commandText, utf8);
        const { start, end } = m.commandSelection;
        const insert = chars(str(a[0]), utf8);
        const replaced = end > start ? shown.slice(start, end) : "";
        const after = shown.slice(0, start) + insert + shown.slice(Math.max(start, end));
        const caret = start + insert.length;
        set(s, unchars(after, utf8), caret, caret);
        deps.post({
          effect: "commandWindow",
          action: { op: "replaceSelection", text: bytes(str(a[0])) },
        });
        return lstr(unchars(replaced, utf8));
      }),
      // The line goes into the history (AddToCommandHistory: not when empty
      // or the same as the last; the MUD's no-echo does not stop it here, as
      // PushCommand clears it for the call) and is emptied; it is returned.
      "world.PushCommand": done((c) => {
        const { s } = ctx(c);
        const line = m.commandText;
        if (line !== "" && line !== m.history[m.history.length - 1]) m.history.push(line);
        set(s, "", 0, 0);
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
