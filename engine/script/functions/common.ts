// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// Shared by the world functions of this folder: MUSHclient's result codes,
// argument readers, Lua values to return, and the note colours every
// function that writes to the output uses.

import type { NoteStyle } from "../../api/core.ts";
import type { ByteString, OwnerId } from "../../api/model.ts";
import type { LuaTable, LuaValue } from "../../api/vm.ts";
import type {
  WorldArg,
  WorldContext,
  WorldEntry,
  WorldImplementation,
  WorldQualifiedName,
  WorldRaise,
} from "../../api/world.ts";
import { argText, bytes } from "../bytes.ts";
import { type ScriptSession, sessionFor } from "../session.ts";

/** MUSHclient's result codes (scripting/errors.h). */
export const E = {
  OK: 0,
  WorldOpen: 30001,
  WorldClosed: 30002,
  NoNameSpecified: 30003,
  CannotPlaySound: 30004,
  TriggerNotFound: 30005,
  TriggerAlreadyExists: 30006,
  TriggerCannotBeEmpty: 30007,
  InvalidObjectLabel: 30008,
  ScriptNameNotLocated: 30009,
  AliasNotFound: 30010,
  AliasAlreadyExists: 30011,
  AliasCannotBeEmpty: 30012,
  CouldNotOpenFile: 30013,
  LogFileNotOpen: 30014,
  LogFileAlreadyOpen: 30015,
  LogFileBadWrite: 30016,
  TimerNotFound: 30017,
  TimerAlreadyExists: 30018,
  VariableNotFound: 30019,
  CommandNotEmpty: 30020,
  BadRegularExpression: 30021,
  TimeInvalid: 30022,
  BadMapItem: 30023,
  NoMapItems: 30024,
  UnknownOption: 30025,
  OptionOutOfRange: 30026,
  TriggerSequenceOutOfRange: 30027,
  TriggerSendToInvalid: 30028,
  TriggerLabelNotSpecified: 30029,
  PluginFileNotFound: 30030,
  ProblemsLoadingPlugin: 30031,
  PluginCannotSetOption: 30032,
  PluginCannotGetOption: 30033,
  NoSuchPlugin: 30034,
  NotAPlugin: 30035,
  NoSuchRoutine: 30036,
  PluginDoesNotSaveState: 30037,
  PluginCouldNotSaveState: 30038,
  PluginDisabled: 30039,
  ErrorCallingPluginRoutine: 30040,
  CommandsNestedTooDeeply: 30041,
  BadParameter: 30046,
  ClipboardEmpty: 30050,
  FileNotFound: 30051,
  NoSuchCommand: 30054,
  KeyDoesNotExist: 30061,
  ItemInUse: 30063,
} as const;

/** A Lua error raised by a world function. */
export function raise(message: string): WorldRaise {
  return { kind: "raise", message };
}

/** A done entry. */
export function done(implementation: WorldImplementation): WorldEntry {
  return { status: "done", implementation };
}

export type Registry = Partial<Record<WorldQualifiedName, WorldEntry>>;

/** The text of a string argument (a byte string; "" if absent). */
export function str(a: WorldArg): ByteString {
  return argText(a);
}

/** A number argument. */
export function num(a: WorldArg): number {
  return typeof a === "number" ? a : 0;
}

/** A boolean argument. */
export function bool(a: WorldArg): boolean {
  return a === true;
}

/** A byte string as a Lua string value. */
export function lstr(s: ByteString): Uint8Array {
  return bytes(s);
}

/** A Lua array (keys 1..n) of strings. */
export function stringArray(items: readonly ByteString[]): LuaTable {
  return { kind: "table", array: items.map(bytes), keyed: [] };
}

/** A Lua table of string keys to values. */
export function keyedTable(pairs: readonly (readonly [ByteString, LuaValue])[]): LuaTable {
  return { kind: "table", array: [], keyed: pairs.map(([k, v]) => [bytes(k), v] as const) };
}

/**
 * A list MUSHclient returns from a `COleSafeArray`: a Lua array, or nil when
 * the list is empty (no array can be made with no elements).
 */
export function listOrNil(items: readonly ByteString[]): LuaTable | null {
  return items.length === 0 ? null : stringArray(items);
}

/** The session and owner of a call. */
export function ctx(context: WorldContext): { s: ScriptSession; owner: OwnerId } {
  const { session, owner } = sessionFor(context);
  return { s: session, owner };
}

/**
 * Runs `body` for a world function that the core carries out for its
 * current owner (`m_CurrentPlugin`: `DoAfter`, `BroadcastPlugin`). Script
 * code run through the core always has its owner current. A detached world's
 * scripts are run on the VM directly by whoever made it, outside the core,
 * so there the calling state's owner is made current for the call.
 */
export function asCaller<T>(c: WorldContext, body: (s: ScriptSession, owner: OwnerId) => T): T {
  const { s, owner } = ctx(c);
  if (s.detached && s.core.currentOwner !== owner) {
    return s.core.runAs(owner, () => body(s, owner));
  }
  return body(s, owner);
}

/** A C `short` from a Lua number, as the Windows compiler converts a double. */
export function toShort(x: number): number {
  const t = Math.trunc(x);
  if (!(t >= -2147483648 && t <= 2147483647)) return 0;
  return (t << 16) >> 16;
}

/** A C `long` from a Lua number, as the Windows compiler converts a double. */
export function toLong(x: number): number {
  const t = Math.trunc(x);
  return t >= -2147483648 && t <= 2147483647 ? t : -2147483648;
}

// ------------------------------------------------------------------ note colours

/** `SAMECOLOUR`: notes in the default white on black. */
export const SAMECOLOUR = 65535;

/**
 * The core's note colour state (`m_bNotesInRGB`, `m_iNoteColourFore`,
 * `m_iNoteColourBack`, `m_iNoteStyle`), as a record whose fields are
 * written through to the core, so that the core's own notes are written in
 * the same colours.
 */
export interface NoteColourFields {
  inRgb: boolean;
  fore: number;
  back: number;
  style: number;
}

export function noteColours(s: ScriptSession): NoteColourFields {
  const core = s.core;
  return {
    get inRgb() {
      return core.facts.noteColours.inRgb;
    },
    set inRgb(inRgb: boolean) {
      core.setNoteColours({ inRgb });
    },
    get fore() {
      return core.facts.noteColours.fore;
    },
    set fore(fore: number) {
      core.setNoteColours({ fore });
    },
    get back() {
      return core.facts.noteColours.back;
    },
    set back(back: number) {
      core.setNoteColours({ back });
    },
    get style() {
      return core.facts.noteColours.style;
    },
    set style(style: number) {
      core.setNoteColours({ style });
    },
  };
}

/** `m_iNoteTextColour`: the world option, as an index into the custom colours, or SAMECOLOUR. */
export function noteTextColour(s: ScriptSession): number {
  const v = s.core.model.options.getNumber("note_text_colour") ?? 0;
  return v >= 0 && v < 16 ? v : SAMECOLOUR;
}

/** The ANSI colour tables of the world: normal and bold, eight each. */
export function ansiColours(s: ScriptSession): { normal: number[]; bold: number[] } {
  return s.colours();
}

/** `GetNoteColourFore` (the core works it out, for its own notes too). */
export function noteFore(s: ScriptSession): number {
  return s.core.facts.noteStyle.fore;
}

/** `GetNoteColourBack`. */
export function noteBack(s: ScriptSession): number {
  return s.core.facts.noteStyle.back;
}

/** The style a note is written in now. */
export function currentNoteStyle(s: ScriptSession): NoteStyle {
  return s.core.facts.noteStyle;
}

/** `NoteColourName`'s first half: notes switch to RGB, from whatever they were. */
export function notesToRgb(s: ScriptSession): void {
  const n = noteColours(s);
  if (!n.inRgb) {
    n.fore = noteFore(s);
    n.back = noteBack(s);
  }
  n.inRgb = true;
}
