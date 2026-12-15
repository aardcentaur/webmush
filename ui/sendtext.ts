// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// Paste to World and Send File, without the DOM (MUSHclient's
// `OnEditPastetomush` and `OnGamePastefile`, doc.cpp, both through
// `SendToMushHelper`):
//
// - the world's settings for each: for a paste `paste_preamble`,
//   `paste_line_preamble`, `paste_line_postamble`, `paste_postamble`,
//   `paste_commented_softcode`, `paste_delay`, `paste_delay_per_lines`,
//   `paste_echo` and `confirm_on_paste`; for a file
//   `send_to_world_file_preamble`, `send_to_world_line_preamble`,
//   `send_to_world_line_postamble`, `send_to_world_file_postamble`,
//   `send_file_commented_softcode`, `send_file_delay`,
//   `send_file_delay_per_lines`, `send_echo` and `confirm_on_send`;
// - when the confirm option is on, MUSHclient's question ("About to send: N
//   characters, M lines to <world>.") with every setting open to change for
//   this sending alone (`CConfirmPreamble`: a delay of 0 to 10000
//   milliseconds, every 1 to 100000 lines);
// - both only while connected (MUSHclient disables the commands otherwise),
//   and never while the MUD has echo off: the input line is masked then and
//   nothing is sent in its place.
//
// The characters MUSHclient counts are the text's bytes in the world's
// encoding (a file's as it is); the lines are counted as the engine reads
// them (protocol/input.ts `splitLines`).

import type { Encoding } from "../protocol/envelope.ts";
import type { SendProgressEffect, SendSettings, SendSource } from "../protocol/input.ts";
import { splitLines } from "../protocol/input.ts";
import type { ItemFields } from "../protocol/requests.ts";
import { decodeBytes, encodeText } from "./text.ts";

/** The settings as the confirmation shows them: text decoded, numbers as numbers. */
export interface SendForm {
  readonly preamble: string;
  readonly linePreamble: string;
  readonly linePostamble: string;
  readonly postamble: string;
  readonly commentedSoftcode: boolean;
  readonly delay: number;
  readonly perLines: number;
  readonly echo: boolean;
}

const NAMES: Readonly<Record<SendSource, Readonly<Record<keyof SendForm | "confirm", string>>>> = {
  paste: {
    preamble: "paste_preamble",
    linePreamble: "paste_line_preamble",
    linePostamble: "paste_line_postamble",
    postamble: "paste_postamble",
    commentedSoftcode: "paste_commented_softcode",
    delay: "paste_delay",
    perLines: "paste_delay_per_lines",
    echo: "paste_echo",
    confirm: "confirm_on_paste",
  },
  file: {
    preamble: "send_to_world_file_preamble",
    linePreamble: "send_to_world_line_preamble",
    linePostamble: "send_to_world_line_postamble",
    postamble: "send_to_world_file_postamble",
    commentedSoftcode: "send_file_commented_softcode",
    delay: "send_file_delay",
    perLines: "send_file_delay_per_lines",
    echo: "send_echo",
    confirm: "confirm_on_send",
  },
};

/** The world's settings for a paste or a file, MUSHclient's defaults where the engine gave none. */
export function sendFormFrom(
  options: ItemFields | null,
  source: SendSource,
  encoding: Encoding,
): { readonly form: SendForm; readonly confirm: boolean } {
  const n = NAMES[source];
  const o = options ?? {};
  const textOf = (name: string): string => {
    const v = o[name];
    return v instanceof Uint8Array ? decodeBytes(v, encoding) : "";
  };
  const numberOf = (name: string, def: number): number => {
    const v = o[name];
    return typeof v === "number" ? v : typeof v === "boolean" ? (v ? 1 : 0) : def;
  };
  return {
    form: {
      preamble: textOf(n.preamble),
      linePreamble: textOf(n.linePreamble),
      linePostamble: textOf(n.linePostamble),
      postamble: textOf(n.postamble),
      commentedSoftcode: numberOf(n.commentedSoftcode, 0) !== 0,
      delay: numberOf(n.delay, 0),
      perLines: numberOf(n.perLines, 1),
      echo: numberOf(n.echo, 0) !== 0,
    },
    confirm: numberOf(n.confirm, 1) !== 0,
  };
}

/** MUSHclient's question: "About to send: N characters, M lines to <world>." */
export function aboutToSend(text: Uint8Array, world: string): string {
  const chars = text.length;
  const lines = splitLines(text).length;
  return `About to send: ${chars} character${chars === 1 ? "" : "s"}, ${lines} line${
    lines === 1 ? "" : "s"
  } to ${world}.`;
}

/** The confirmation's checks (`CConfirmPreamble`'s ranges); null when the form is fine. */
export function formProblem(f: SendForm): string | null {
  if (!Number.isInteger(f.delay) || f.delay < 0 || f.delay > 10000) {
    return "The delay must be a whole number of milliseconds from 0 to 10000.";
  }
  if (!Number.isInteger(f.perLines) || f.perLines < 1 || f.perLines > 100000) {
    return "The delay comes after a whole number of lines from 1 to 100000.";
  }
  return null;
}

/** The form as the engine takes it, the texts in the world's encoding. */
export function sendSettings(f: SendForm, encoding: Encoding): SendSettings {
  return {
    preamble: encodeText(f.preamble, encoding),
    linePreamble: encodeText(f.linePreamble, encoding),
    linePostamble: encodeText(f.linePostamble, encoding),
    postamble: encodeText(f.postamble, encoding),
    commentedSoftcode: f.commentedSoftcode,
    delay: f.delay,
    perLines: f.perLines,
    echo: f.echo,
  };
}

/** Why the page will not send now, or null when it may. */
export function cannotSend(state: {
  readonly connected: boolean;
  readonly masked: boolean;
}): string | null {
  if (state.masked) {
    return "Nothing is sent while the MUD has asked for what you type not to be shown.";
  }
  if (!state.connected) return "The world is not connected.";
  return null;
}

/** The progress line in words. */
export function progressText(p: SendProgressEffect): string {
  const what = p.source === "paste" ? "Pasting to the world" : "Sending the file to the world";
  switch (p.state) {
    case "sending":
      return `${what}: ${p.sent} of ${p.total} line${p.total === 1 ? "" : "s"}…`;
    case "done":
      return `${what}: done, ${p.total} line${p.total === 1 ? "" : "s"}.`;
    case "cancelled":
      return `${what}: cancelled after ${p.sent} of ${p.total} lines.`;
    case "stopped":
      return `${what}: stopped after ${p.sent} of ${p.total} lines. ${p.reason ?? ""}`.trim();
  }
}
