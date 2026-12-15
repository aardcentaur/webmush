// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The input features that are neither a line typed nor a request:
//
// - Sending text to the world line by line, as MUSHclient's Edit > Paste to
//   World and File > Send File do (`SendToMushHelper`, doc.cpp): the page
//   reads the text (the clipboard, or a file the player picks), asks the
//   player to confirm when the world's option says so, and sends it with the
//   settings the player confirmed (`sendToWorld` `start`); the engine sends
//   it, waits its delays, reports its progress (the `sendProgress` effect)
//   and stops on `cancel`, on a disconnect, when the world closes and when
//   the MUD turns echo off.
// - Packet debugging switched on or off from the page (`debugPackets`).
// - The input line's font (the `inputFont` effect).
//
// `splitLines` is the one rule for what a line is, so the page's count of
// lines in its question and the engine's sending agree.

import type { Bytes, MessageBase } from "./envelope.ts";
import { envelopeFields } from "./envelope.ts";
import * as s from "./schema.ts";

/**
 * How the text is sent (MUSHclient's paste and send-file options, as the
 * player confirmed them): `preamble` before the first line and `postamble`
 * after the last, each sent as a line of its own when not empty;
 * `linePreamble` and `linePostamble` around each line; with
 * `commentedSoftcode`, MUSHclient's softcode rules (blank lines dropped,
 * lines joined until a line holding only `-`, `#` comments or `@@` to the
 * end of a line dropped); a wait of `delay` milliseconds after every
 * `perLines` lines; `echo` shows each line sent in the output.
 */
export interface SendSettings {
  readonly preamble: Bytes;
  readonly linePreamble: Bytes;
  readonly linePostamble: Bytes;
  readonly postamble: Bytes;
  readonly commentedSoftcode: boolean;
  /** Milliseconds, 0 to 100000. */
  readonly delay: number;
  /** 1 to 100000. */
  readonly perLines: number;
  readonly echo: boolean;
}

/** What is sent: the clipboard's text (`paste`) or a file's bytes (`file`). */
export type SendSource = "paste" | "file";

/**
 * Page to engine: send `text` (in the world's encoding, as the file holds it
 * or as the page encoded the clipboard) to the MUD, or stop the sending in
 * progress. A new `start` while one is in progress is refused (reported as
 * `stopped`). Never sent while the input line is masked for a password; the
 * engine refuses one that arrives while the MUD has echo off.
 */
export interface SendToWorldMessage extends MessageBase<"sendToWorld"> {
  readonly action: SendAction;
}

export type SendAction =
  | {
      readonly op: "start";
      readonly source: SendSource;
      readonly text: Bytes;
      readonly settings: SendSettings;
    }
  | { readonly op: "cancel" };

/**
 * Page to engine: packet debugging on or off (MUSHclient's "Debug Packets"
 * menu command): every piece of data from the MUD and every packet sent is
 * dumped to the first plugin with `OnPluginPacketDebug`, or else to the
 * notepad "Packet debug - <world>". A line sent while the MUD has echo off is
 * dumped by its heading alone. Off when a world opens.
 */
export interface DebugPacketsMessage extends MessageBase<"debugPackets"> {
  readonly on: boolean;
}

/**
 * Engine to page (an effect): how a sending is going. `sending` with the
 * lines sent so far of `total` (the lines MUSHclient counts, softcode lines
 * before joining); then one of `done`, `cancelled` (the player's Cancel) or
 * `stopped` with `reason` in plain words (not connected, the connection
 * closed, the MUD turned echo off, the world closed, one already in
 * progress).
 */
export interface SendProgressEffect {
  readonly effect: "sendProgress";
  readonly source: SendSource;
  readonly state: "sending" | "done" | "cancelled" | "stopped";
  readonly sent: number;
  readonly total: number;
  readonly reason: string | null;
}

/**
 * Engine to page (an effect): the input line's font, as the world's
 * `input_font_name`, `input_font_height` (points), `input_font_weight` (0:
 * the font's own) and `input_font_italic` name it, or as `SetInputFont` set
 * it until a script next sets one of those options. Sent when a world opens
 * and whenever it changes.
 */
export interface InputFontEffect {
  readonly effect: "inputFont";
  readonly name: Bytes;
  readonly points: number;
  readonly weight: number;
  readonly italic: boolean;
}

/**
 * The lines of a text as MUSHclient reads them (`CArchive::ReadString`):
 * each ends at a line feed, which is dropped with a carriage return just
 * before it; a last line without a line feed counts; nothing after the last
 * line feed is no line. Views into `text`, not copies.
 */
export function splitLines(text: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== 0x0a) continue;
    const end = i > start && text[i - 1] === 0x0d ? i - 1 : i;
    out.push(text.subarray(start, end));
    start = i + 1;
  }
  if (start < text.length) out.push(text.subarray(start));
  return out;
}

const settingsSchema = s.object({
  preamble: s.bytes,
  linePreamble: s.bytes,
  linePostamble: s.bytes,
  postamble: s.bytes,
  commentedSoftcode: s.boolean,
  delay: s.integer,
  perLines: s.integer,
  echo: s.boolean,
});

const sourceSchema = s.oneOf("paste", "file");

export const sendToWorldSchema = s.object({
  ...envelopeFields("sendToWorld"),
  action: s.union(
    s.object({
      op: s.literal("start"),
      source: sourceSchema,
      text: s.bytes,
      settings: settingsSchema,
    }),
    s.object({ op: s.literal("cancel") }),
  ),
});

export const debugPacketsSchema = s.object({ ...envelopeFields("debugPackets"), on: s.boolean });

export const sendProgressSchema = s.object({
  effect: s.literal("sendProgress"),
  source: sourceSchema,
  state: s.oneOf("sending", "done", "cancelled", "stopped"),
  sent: s.integer,
  total: s.integer,
  reason: s.nullable(s.string),
});

export const inputFontSchema = s.object({
  effect: s.literal("inputFont"),
  name: s.bytes,
  points: s.integer,
  weight: s.integer,
  italic: s.boolean,
});

export const inputAgree: [
  s.Equal<s.Infer<typeof settingsSchema>, SendSettings>,
  s.Equal<s.Infer<typeof sendToWorldSchema>, SendToWorldMessage>,
  s.Equal<s.Infer<typeof debugPacketsSchema>, DebugPacketsMessage>,
  s.Equal<s.Infer<typeof sendProgressSchema>, SendProgressEffect>,
  s.Equal<s.Infer<typeof inputFontSchema>, InputFontEffect>,
] = [true, true, true, true, true];
