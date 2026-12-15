// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Lines of output: the line and style-run record, and the `lines` message
// that carries them to the page.

import type { Bytes, MessageBase, Rgb } from "./envelope.ts";
import { envelopeFields, rgbSchema } from "./envelope.ts";
import * as s from "./schema.ts";

/**
 * MUSHclient's style bits, with MUSHclient's values, from
 * `OtherTypes.h` lines 243 to 268 of MUSHclient 5.07. Scripts receive and
 * test these numbers, so a run's `flags` is the whole 16-bit `iFlags` value,
 * colour-type bits included as MUSHclient holds them (ANSI, custom or RGB).
 * A run's `fore` and `back` are always resolved to RGB and are the colours as
 * displayed, so the page reads neither the colour-type bits nor `INVERSE`;
 * it needs only the other `TEXT_STYLE` bits (and the link, which also says
 * its action type).
 */
export const STYLE = {
  /** Bold. */
  HILITE: 0x0001,
  UNDERLINE: 0x0002,
  /** MUSHclient's comment says "italic??"; scripts call it blink or italic. */
  BLINK: 0x0004,
  /**
   * Inverse video. Informational: a run's colours are already swapped when
   * it is set, so nothing swaps them again.
   */
  INVERSE: 0x0008,
  /** A trigger changed this run's colour. */
  CHANGED: 0x0010,
  STRIKEOUT: 0x0020,
  /**
   * Mask: where the colour came from, as MUSHclient records it: ANSI 0x0000,
   * custom 0x0100, RGB 0x0200. Kept for scripts; `fore` and `back` are RGB
   * whatever it says.
   */
  COLOURTYPE: 0x0300,
  /** Mask: the link's action type (`ACTION_*`). */
  ACTIONTYPE: 0x0c00,
  ACTION_NONE: 0x0000,
  /** Send the action to the MUD. */
  ACTION_SEND: 0x0400,
  /** Open the action as a web address. */
  ACTION_HYPERLINK: 0x0800,
  /** Put the action in the command box. */
  ACTION_PROMPT: 0x0c00,
  /** Every bit but START_TAG. */
  STYLE_BITS: 0x0fff,
  /** MXP only (MXP is not supported yet). */
  START_TAG: 0x1000,
  /** Bold, underline, italic, inverse and strike-out together. */
  TEXT_STYLE: 0x002f,
} as const;

/**
 * What a link does when clicked, from its action type (MUSHclient's `ACTION_SEND`, `ACTION_HYPERLINK`, `ACTION_PROMPT`, and its
 * click handling in `mushview.cpp` lines 5630 to 5667):
 *
 * - `send`: the action is sent to the MUD as MUSHclient sends a hyperlink's
 *   action (the page sends a `command` with `origin: "link"`);
 * - `url`: the action is a web address the page opens (MUSHclient allows only
 *   `http://` and `mailto:`);
 * - `prompt`: the action is put in the command box for the player to edit.
 */
export type LinkAction = "send" | "url" | "prompt";

/** A hyperlink on a run: what MUSHclient's hyperlinks carry. */
export interface Link {
  readonly action: Bytes;
  /** The tooltip; empty for none. */
  readonly hint: Bytes;
  readonly type: LinkAction;
}

/** One style run of a line. */
export interface Run {
  /** How many bytes of the line's text this run covers. Runs are in order and cover the text exactly. */
  readonly length: number;
  /** Text colour as displayed (already swapped for an inverse run). */
  readonly fore: Rgb;
  /** Background colour as displayed (already swapped for an inverse run). */
  readonly back: Rgb;
  /** MUSHclient's style bits (`STYLE`); `INVERSE` among them is informational. */
  readonly flags: number;
  readonly link: Link | null;
}

/**
 * Where a line came from: the MUD; a note written by a script
 * or by the client; the player's own input echoed.
 */
export type LineKind = "mud" | "note" | "input";

/** A line of output. */
export interface Line {
  /** Rises only; unique for the session. How both sides refer to this line. */
  readonly id: number;
  readonly kind: LineKind;
  /** The bytes of the line, without its line ending. */
  readonly text: Bytes;
  readonly runs: readonly Run[];
  /**
   * Where the engine wrapped the line at the world's wrap column: the byte
   * offsets into `text` at which each new piece starts, ascending, each
   * strictly between 0 and the text's length. Absent when the line is one
   * piece. Scripts, the log and the line counts see each piece as a line of
   * its own; the page draws a row break at each offset, and copying still
   * gives the line as one.
   */
  readonly breaks?: readonly number[];
  /** Whether the line ended with a real line ending from the MUD (false while open). */
  readonly ended: boolean;
  /** When it arrived: milliseconds since 1970 by the worker's clock. */
  readonly time: number;
}

/**
 * The four line changes, as entries in a batch.
 *
 * - `open`: text has arrived with no line ending yet (a prompt). Show it at
 *   once. The same id arrives again with more text as more arrives.
 * - `finish`: the line ended and every trigger has run. Carries the final
 *   text and runs, which a trigger may have recoloured. Replaces any open
 *   copy with the same id.
 * - `drop`: a trigger marked the line to be left out of the output. If the
 *   page showed it open, it removes it.
 * - `delete`: `DeleteLines`: remove every line whose id is `from` or above
 *   (the most recent lines). `clear`: `DeleteOutput`: remove every line.
 */
export type LineChange =
  | { readonly op: "open"; readonly line: Line }
  | { readonly op: "finish"; readonly line: Line }
  | { readonly op: "drop"; readonly id: number }
  | { readonly op: "delete"; readonly from: number }
  | { readonly op: "clear" };

/**
 * Engine to page: a batch of line changes, one per slice of work, in id
 * order. The page keeps its own copy and never asks for a line again.
 */
export interface LinesMessage extends MessageBase<"lines"> {
  readonly changes: readonly LineChange[];
}

// Schemas, checked against the types above.

const linkSchema = s.object({
  action: s.bytes,
  hint: s.bytes,
  type: s.oneOf("send", "url", "prompt"),
});
const runSchema = s.object({
  length: s.integer,
  fore: rgbSchema,
  back: rgbSchema,
  flags: s.integer,
  link: s.nullable(linkSchema),
});

/** What is wrong with a line's breaks, against its text (its fields already fit). */
function breakProblems(value: Record<string, unknown>, path: string): string[] {
  const line = value as unknown as Line;
  const breaks = line.breaks;
  if (breaks === undefined) return [];
  const out: string[] = [];
  let previous = 0;
  breaks.forEach((at, i) => {
    if (at <= 0 || at >= line.text.length) {
      out.push(`${path}.breaks[${i}]: ${at} is not inside the text of ${line.text.length} bytes`);
    } else if (at <= previous) {
      out.push(`${path}.breaks[${i}]: ${at} does not come after ${previous}`);
    }
    previous = Math.max(previous, at);
  });
  return out;
}

export const lineSchema = s.refined(
  s.object({
    id: s.integer,
    kind: s.oneOf("mud", "note", "input"),
    text: s.bytes,
    runs: s.array(runSchema),
    breaks: s.optional(s.array(s.integer)),
    ended: s.boolean,
    time: s.number,
  }),
  breakProblems,
);
const lineChangeSchema = s.union(
  s.object({ op: s.literal("open"), line: lineSchema }),
  s.object({ op: s.literal("finish"), line: lineSchema }),
  s.object({ op: s.literal("drop"), id: s.integer }),
  s.object({ op: s.literal("delete"), from: s.integer }),
  s.object({ op: s.literal("clear") }),
);
export const linesSchema = s.object({
  ...envelopeFields("lines"),
  changes: s.array(lineChangeSchema),
});

export const linesAgree: [
  s.Equal<s.Infer<typeof linkSchema>, Link>,
  s.Equal<s.Infer<typeof runSchema>, Run>,
  s.Equal<s.Infer<typeof lineSchema>, Line>,
  s.Equal<s.Infer<typeof lineChangeSchema>, LineChange>,
  s.Equal<s.Infer<typeof linesSchema>, LinesMessage>,
] = [true, true, true, true, true];
