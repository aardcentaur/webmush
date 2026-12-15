// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Notepads: MUSHclient's notepad windows, text windows a script fills
// (`SendToNotepad`, `AppendToNotepad`, `ReplaceNotepad`, a trigger's, alias's
// or timer's send-to targets 4, 5 and 7) and the player may read, edit, save
// and close.
//
// The engine owns each notepad's text and settings, so that a script reads
// them back at once (`GetNotepadText`, `GetNotepadLength`); the page shows a
// copy. The engine sends what changed in `notepad` messages, batched; the
// page sends what the player did in `notepadAction` messages. Text is the
// world's bytes, kept exactly as written: MUSHclient's notepad holds what a
// script gave it, line endings included (a typed line break is CR LF).
//
// Each notepad has a number given by the engine (titles may repeat) and a
// revision: 1 when made, one more for each `append` or `replace` the engine
// sends. The player's edit names the revision it was made on, so the engine
// can drop an edit made on text a script has since replaced.

import type { Bytes, MessageBase, Rgb } from "./envelope.ts";
import { envelopeFields, rgbSchema } from "./envelope.ts";
import * as s from "./schema.ts";

/**
 * The most bytes the player may type into a notepad, and the most a script's
 * append or replace makes it hold: the limit MFC's edit view gives its edit
 * control (1 MiB less one). A script's text that would pass it is cut at it
 * (as Windows cuts a replacement of the selection). Text a notepad is made
 * with is not limited, as Windows sets it without the check.
 */
export const NOTEPAD_TEXT_LIMIT = 1024 * 1024 - 1;

/** A notepad's font: MUSHclient's `NotepadFont` settings. */
export interface NotepadFont {
  /** The face as named; empty for the page's fixed-pitch font. */
  readonly name: Bytes;
  /** Points. */
  readonly size: number;
  /** Windows' weight: 400 normal, 700 bold; 0 for the font's own. */
  readonly weight: number;
  readonly italic: boolean;
  readonly underline: boolean;
  readonly strikeout: boolean;
  /** Windows' character set number, kept for scripts; the page does not use it. */
  readonly charset: number;
}

/** Where a notepad window is, in pixels: as `MoveNotepadWindow` set it. */
export interface NotepadPlace {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

/** Everything about a notepad but its title and text. */
export interface NotepadProperties {
  readonly readOnly: boolean;
  /** Changed since it was made or last saved. */
  readonly modified: boolean;
  /** The full path it was last saved under (so a plain save goes there); null when never. */
  readonly path: Bytes | null;
  readonly textColour: Rgb;
  readonly backColour: Rgb;
  readonly font: NotepadFont;
  /** As `MoveNotepadWindow` last set it; nothing on the page moves today. */
  readonly place: NotepadPlace;
  /**
   * Whether closing it with changes asks to save them: false for save
   * method 2 ("never"), and for packet debugging's notepad under the default
   * method, which MUSHclient closes without asking.
   */
  readonly asksToSave: boolean;
  /**
   * Made by the world that is open now (false once that world has closed), or
   * by no world (`utils.appendtonotepad`), which is always true.
   */
  readonly related: boolean;
}

/**
 * One change to the page's notepads.
 *
 * - `create`: a new notepad (`front`: it comes to the front, as a new window
 *   does, but the keyboard stays where it is);
 * - `append`: `text` added at the end; the caret and the selection go to the
 *   end, as the edit control's selection is used to append;
 * - `replace`: all the text replaced; the caret goes to the end;
 * - `properties`: any of its properties changed;
 * - `activate`: brought to the front (`ActivateNotepad`, with `focus` true:
 *   the keyboard goes to it);
 * - `close`: gone;
 * - `saved`: the outcome of a save the player asked for (`problem` null, and
 *   `path` the full path), or of any save that failed (`problem`, a plain
 *   sentence; `path` as asked, or null).
 */
export type NotepadChange =
  | {
      readonly op: "create";
      readonly id: number;
      readonly title: Bytes;
      readonly text: Bytes;
      readonly properties: NotepadProperties;
      readonly front: boolean;
    }
  | { readonly op: "append"; readonly id: number; readonly revision: number; readonly text: Bytes }
  | { readonly op: "replace"; readonly id: number; readonly revision: number; readonly text: Bytes }
  | { readonly op: "properties"; readonly id: number; readonly properties: NotepadProperties }
  | { readonly op: "activate"; readonly id: number; readonly focus: boolean }
  | { readonly op: "close"; readonly id: number }
  | {
      readonly op: "saved";
      readonly id: number;
      readonly path: Bytes | null;
      readonly problem: string | null;
    };

/** Engine to page: changes to the notepads, in order (several appends to one notepad sent as one). */
export interface NotepadMessage extends MessageBase<"notepad"> {
  readonly changes: readonly NotepadChange[];
}

/**
 * What the player did in a notepad.
 *
 * - `edit`: the player changed the text: bytes `start` to `end` (of the text
 *   as it stood at `revision`, with the player's edits since) became `text`.
 *   A typed line break is CR LF. Sent at most once a frame per notepad; the
 *   engine drops an edit whose revision is older than the last `replace`.
 * - `save`: save it under `path` (relative to the folder scripts have made
 *   current, as MUSHclient's save is), which becomes its path.
 * - `close`: close it; first save it under `save` when that is not null. A
 *   failed save leaves it open (the engine answers `saved` with the problem).
 *   The page asks the player first, as MUSHclient does, when it has changes
 *   that `asksToSave`.
 */
export type NotepadAction =
  | {
      readonly op: "edit";
      readonly id: number;
      readonly revision: number;
      readonly start: number;
      readonly end: number;
      readonly text: Bytes;
    }
  | { readonly op: "save"; readonly id: number; readonly path: Bytes }
  | { readonly op: "close"; readonly id: number; readonly save: Bytes | null };

/** Page to engine: something the player did in a notepad. */
export interface NotepadActionMessage extends MessageBase<"notepadAction"> {
  readonly action: NotepadAction;
}

const fontSchema = s.object({
  name: s.bytes,
  size: s.integer,
  weight: s.integer,
  italic: s.boolean,
  underline: s.boolean,
  strikeout: s.boolean,
  charset: s.integer,
});

const placeSchema = s.object({
  left: s.integer,
  top: s.integer,
  width: s.integer,
  height: s.integer,
});

const propertiesSchema = s.object({
  readOnly: s.boolean,
  modified: s.boolean,
  path: s.nullable(s.bytes),
  textColour: rgbSchema,
  backColour: rgbSchema,
  font: fontSchema,
  place: placeSchema,
  asksToSave: s.boolean,
  related: s.boolean,
});

export const notepadSchema = s.object({
  ...envelopeFields("notepad"),
  changes: s.array(
    s.union(
      s.object({
        op: s.literal("create"),
        id: s.integer,
        title: s.bytes,
        text: s.bytes,
        properties: propertiesSchema,
        front: s.boolean,
      }),
      s.object({ op: s.literal("append"), id: s.integer, revision: s.integer, text: s.bytes }),
      s.object({ op: s.literal("replace"), id: s.integer, revision: s.integer, text: s.bytes }),
      s.object({ op: s.literal("properties"), id: s.integer, properties: propertiesSchema }),
      s.object({ op: s.literal("activate"), id: s.integer, focus: s.boolean }),
      s.object({ op: s.literal("close"), id: s.integer }),
      s.object({
        op: s.literal("saved"),
        id: s.integer,
        path: s.nullable(s.bytes),
        problem: s.nullable(s.string),
      }),
    ),
  ),
});

export const notepadActionSchema = s.object({
  ...envelopeFields("notepadAction"),
  action: s.union(
    s.object({
      op: s.literal("edit"),
      id: s.integer,
      revision: s.integer,
      start: s.integer,
      end: s.integer,
      text: s.bytes,
    }),
    s.object({ op: s.literal("save"), id: s.integer, path: s.bytes }),
    s.object({ op: s.literal("close"), id: s.integer, save: s.nullable(s.bytes) }),
  ),
});

export const notepadsAgree: [
  s.Equal<s.Infer<typeof propertiesSchema>, NotepadProperties>,
  s.Equal<s.Infer<typeof notepadSchema>, NotepadMessage>,
  s.Equal<s.Infer<typeof notepadActionSchema>, NotepadActionMessage>,
] = [true, true, true];
