// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// Splits a recorded byte stream into what each byte was: text, a line feed,
// part of an escape sequence, a telnet command, negotiation or
// subnegotiation, the start or end of compressed data. It is a second,
// smaller reading of the same rules the decoder follows (MUSHclient's byte
// loop), kept apart from the decoder so that the two can check each other on
// a recorded session: the decoder's text, events and byte counts must equal
// what this finds. It keeps no colours, no lines and no replies.
//
// It reads with the settings under which the decoder's output is plain
// bytes: no UTF-8 handling, carriage returns ignored, go-ahead not turned
// into a line ending, tabs left in place.

import type { TelnetVerb } from "../api/net.ts";
import { Inflater } from "./inflate.ts";

const IAC = 255,
  DONT = 254,
  WILL = 251,
  SB = 250,
  SE = 240;
const LF = 10,
  CR = 13,
  ESC = 0x1b,
  BEL = 7;
const OPT_COMPRESS = 85,
  OPT_COMPRESS2 = 86;

export type Frame =
  | { readonly kind: "negotiation"; readonly chunk: number; verb: TelnetVerb; option: number }
  | { readonly kind: "subnegotiation"; readonly chunk: number; option: number; data: Uint8Array }
  | { readonly kind: "command"; readonly chunk: number; command: number }
  | { readonly kind: "compression-start"; readonly chunk: number; version: 1 | 2 }
  | { readonly kind: "compression-end"; readonly chunk: number }
  | { readonly kind: "compression-error"; readonly chunk: number; message: string }
  /** A start marker inside compressed data; the decoder ignores it. */
  | { readonly kind: "compression-start-ignored"; readonly chunk: number; version: 1 | 2 };

/** How many bytes went where. */
export interface FrameCounts {
  /** Bytes received, as they came off the wire. */
  wireBytes: number;
  /** Of those, compressed. */
  compressedBytes: number;
  /** What the compressed bytes inflated to. */
  inflatedBytes: number;
  /** Bytes of the plain stream (uncompressed wire bytes plus inflated bytes): */
  /** text added to lines (an `IAC IAC` pair counts one here and one under telnet) */
  textBytes: number;
  /** line feeds */
  lineFeeds: number;
  /** carriage returns, zero bytes and bells: not added to the line */
  ignoredBytes: number;
  /** escape sequences, including bytes they drop */
  escapeBytes: number;
  /** telnet commands, negotiations, subnegotiations and compression markers */
  telnetBytes: number;
}

export interface MudFrames {
  readonly frames: Frame[];
  /** The visible text: line bytes, with a line feed for each line ending. */
  readonly text: Uint8Array;
  readonly counts: FrameCounts;
  /** Whether the stream ended inside an escape sequence or telnet command (its name), or null. */
  readonly openSequence: string | null;
  /** Whether compressed data was still flowing at the end. */
  readonly compressing: boolean;
}

// Phases.
const NONE = 0,
  P_ESC = 1,
  P_CSI = 2,
  P_IAC = 3,
  P_VERB = 4,
  P_SB = 5,
  P_SBDATA = 6,
  P_SBIAC = 7,
  P_COMP = 8,
  P_COMPWILL = 9;
const PHASE_NAMES = [
  "",
  "escape",
  "escape sequence",
  "IAC",
  "negotiation",
  "IAC SB",
  "subnegotiation",
  "subnegotiation IAC",
  "IAC SB COMPRESS",
  "IAC SB COMPRESS WILL",
];
// Inside ESC [: plain SGR numbers, after 38 or 48, a 256-colour index, or r, g, b.
const SGR = 0,
  AFTER_38_48 = 1,
  INDEX_256 = 2,
  RGB = 3;
const VERBS: Record<number, TelnetVerb> = { 251: "WILL", 252: "WONT", 253: "DO", 254: "DONT" };

/** Frames the MUD-to-client direction, chunk by chunk, inflating compressed data. */
export function frameMud(chunks: readonly Uint8Array[]): MudFrames {
  const frames: Frame[] = [];
  const text: number[] = [];
  const counts: FrameCounts = {
    wireBytes: 0,
    compressedBytes: 0,
    inflatedBytes: 0,
    textBytes: 0,
    lineFeeds: 0,
    ignoredBytes: 0,
    escapeBytes: 0,
    telnetBytes: 0,
  };
  let phase = NONE;
  let csiMode = SGR;
  let csiLeft = 0;
  let code = 0;
  let verb = 0;
  let sbType = 0;
  let sb: number[] = [];
  let compressing = false;
  let started = false; // compression started inside the current piece
  let failed = false;
  let chunk = 0;
  let inflater: Inflater | null = null;

  const csiNumber = (): void => {
    // MUSHclient's Interpret256ANSIcode, reduced to how far through the sequence it is.
    if (csiMode === SGR) {
      if (code === 38 || code === 48) csiMode = AFTER_38_48;
    } else if (csiMode === AFTER_38_48) {
      if (code === 5) csiMode = INDEX_256;
      else if (code === 2) {
        csiMode = RGB;
        csiLeft = 3;
      } else phase = NONE; // the sequence is abandoned; what follows is text
    } else if (code < 0 || code > 255) {
      csiMode = SGR;
    } else if (csiMode === INDEX_256) {
      csiMode = SGR;
    } else if (--csiLeft === 0) {
      csiMode = SGR;
    }
  };

  const startCompression = (version: 1 | 2): void => {
    if (compressing) {
      frames.push({ kind: "compression-start-ignored", chunk, version });
      return;
    }
    frames.push({ kind: "compression-start", chunk, version });
    compressing = true;
    started = true;
    if (inflater) inflater.reset();
    else {
      inflater = new Inflater((out) => {
        counts.inflatedBytes += out.length;
        piece(out);
      });
    }
  };

  const byte = (c: number): void => {
    if (
      phase !== P_SB &&
      phase !== P_SBDATA &&
      phase !== P_SBIAC &&
      !(phase === P_IAC && c === IAC) &&
      (c === LF || c === CR || c === ESC || c === IAC || c === 0)
    ) {
      phase = NONE;
    }
    switch (phase) {
      case NONE:
        break;
      case P_ESC:
        counts.escapeBytes++;
        if (c === 0x5b) {
          phase = P_CSI;
          csiMode = SGR;
          code = 0;
        } else phase = NONE;
        return;
      case P_CSI:
        counts.escapeBytes++;
        if (c >= 0x30 && c <= 0x39) code = (code * 10 + (c - 0x30)) | 0;
        else if (c === 0x6d) {
          csiNumber();
          phase = NONE;
        } else if (c === 0x3b || c === 0x3a) {
          csiNumber();
          code = 0;
        } else phase = NONE;
        return;
      case P_IAC:
        if (c === IAC) {
          counts.textBytes++;
          text.push(IAC);
          phase = NONE;
          return;
        }
        counts.telnetBytes++;
        if (c === SB) phase = P_SB;
        else if (c >= WILL && c <= DONT) {
          verb = c;
          phase = P_VERB;
        } else {
          frames.push({ kind: "command", chunk, command: c });
          phase = NONE;
        }
        return;
      case P_VERB:
        counts.telnetBytes++;
        frames.push({ kind: "negotiation", chunk, verb: VERBS[verb]!, option: c });
        phase = NONE;
        return;
      case P_SB:
        counts.telnetBytes++;
        if (c === OPT_COMPRESS) phase = P_COMP;
        else {
          sbType = c;
          sb = [];
          phase = P_SBDATA;
        }
        return;
      case P_SBDATA:
        counts.telnetBytes++;
        if (c === IAC) phase = P_SBIAC;
        else sb.push(c);
        return;
      case P_SBIAC:
        counts.telnetBytes++;
        if (c === IAC) {
          sb.push(IAC);
          phase = P_SBDATA;
          return;
        }
        phase = NONE;
        if (sbType === OPT_COMPRESS2) startCompression(2);
        else {
          frames.push({
            kind: "subnegotiation",
            chunk,
            option: sbType,
            data: Uint8Array.from(sb),
          });
        }
        return;
      case P_COMP:
        counts.telnetBytes++;
        phase = c === WILL ? P_COMPWILL : NONE;
        return;
      case P_COMPWILL:
        counts.telnetBytes++;
        // As in MUSHclient, the phase stays after version 1 starts: the first
        // inflated byte is swallowed unless it ends every sequence.
        if (c === SE) startCompression(1);
        else phase = NONE;
        return;
    }
    switch (c) {
      case LF:
        counts.lineFeeds++;
        text.push(LF);
        return;
      case CR:
      case BEL:
      case 0:
        counts.ignoredBytes++;
        return;
      case ESC:
        counts.escapeBytes++;
        phase = P_ESC;
        return;
      case IAC:
        counts.telnetBytes++;
        phase = P_IAC;
        return;
      default:
        counts.textBytes++;
        text.push(c);
    }
  };

  /** One piece of plain bytes; returns where compression started in it, or -1. */
  const piece = (p: Uint8Array): number => {
    for (let i = 0; i < p.length; i++) {
      if (failed) return -1;
      byte(p[i]!);
      if (started) {
        started = false;
        return i + 1;
      }
    }
    return -1;
  };

  for (; chunk < chunks.length && !failed; chunk++) {
    let data = chunks[chunk]!;
    counts.wireBytes += data.length;
    while (data.length > 0 && !failed) {
      if (compressing) {
        const r = inflater!.push(data);
        counts.compressedBytes += r.next;
        if (r.status === "error") {
          frames.push({ kind: "compression-error", chunk, message: r.message ?? "corrupt" });
          failed = true;
          compressing = false;
          break;
        }
        if (r.status === "end") {
          compressing = false;
          frames.push({ kind: "compression-end", chunk });
          data = data.subarray(r.next);
          continue;
        }
        break;
      }
      const at = piece(data);
      if (at < 0) break;
      data = data.subarray(at);
    }
  }
  return {
    frames,
    text: Uint8Array.from(text),
    counts,
    openSequence: phase === NONE ? null : PHASE_NAMES[phase]!,
    compressing,
  };
}

/** One telnet sequence the client sent. */
export type ClientFrame =
  | { readonly kind: "negotiation"; readonly chunk: number; verb: TelnetVerb; option: number }
  | { readonly kind: "subnegotiation"; readonly chunk: number; option: number; data: Uint8Array }
  | { readonly kind: "command"; readonly chunk: number; command: number };

export interface ClientFrames {
  readonly frames: ClientFrame[];
  /** Bytes that were not telnet (typed text, masked in a recording, and line endings). */
  readonly textBytes: number;
  readonly telnetBytes: number;
}

/**
 * Frames the client-to-MUD direction: telnet sequences only (no compression
 * and no escape sequences go that way). Any byte after IAC in a
 * subnegotiation ends it, as the MUD side reads it.
 */
export function frameClient(chunks: readonly Uint8Array[]): ClientFrames {
  const frames: ClientFrame[] = [];
  let textBytes = 0;
  let telnetBytes = 0;
  let phase = NONE;
  let verb = 0;
  let sbType = 0;
  let sb: number[] = [];
  for (let chunk = 0; chunk < chunks.length; chunk++) {
    for (const c of chunks[chunk]!) {
      switch (phase) {
        case NONE:
          if (c === IAC) {
            telnetBytes++;
            phase = P_IAC;
          } else textBytes++;
          break;
        case P_IAC:
          if (c === IAC) {
            textBytes++; // a doubled 255 is a data byte
            phase = NONE;
          } else {
            telnetBytes++;
            if (c === SB) phase = P_SB;
            else if (c >= WILL && c <= DONT) {
              verb = c;
              phase = P_VERB;
            } else {
              frames.push({ kind: "command", chunk, command: c });
              phase = NONE;
            }
          }
          break;
        case P_VERB:
          telnetBytes++;
          frames.push({ kind: "negotiation", chunk, verb: VERBS[verb]!, option: c });
          phase = NONE;
          break;
        case P_SB:
          telnetBytes++;
          sbType = c;
          sb = [];
          phase = P_SBDATA;
          break;
        case P_SBDATA:
          telnetBytes++;
          if (c === IAC) phase = P_SBIAC;
          else sb.push(c);
          break;
        case P_SBIAC:
          telnetBytes++;
          if (c === IAC) {
            sb.push(IAC);
            phase = P_SBDATA;
          } else {
            frames.push({
              kind: "subnegotiation",
              chunk,
              option: sbType,
              data: Uint8Array.from(sb),
            });
            phase = NONE;
          }
          break;
      }
    }
  }
  return { frames, textBytes, telnetBytes };
}

/** Names of telnet options, where known. */
export const OPTION_NAMES: Readonly<Record<number, string>> = {
  0: "BINARY",
  1: "ECHO",
  3: "SGA",
  5: "STATUS",
  6: "TIMING-MARK",
  24: "TTYPE",
  25: "EOR",
  31: "NAWS",
  32: "TSPEED",
  33: "LFLOW",
  34: "LINEMODE",
  35: "XDISPLOC",
  36: "ENVIRON",
  39: "NEW-ENVIRON",
  42: "CHARSET",
  69: "MSDP",
  70: "MSSP",
  85: "MCCP1",
  86: "MCCP2",
  87: "MCCP3",
  90: "MSP",
  91: "MXP",
  93: "ZMP",
  102: "AARDWOLF",
  200: "ATCP",
  201: "GMCP",
};

export function optionName(option: number): string {
  return OPTION_NAMES[option] ?? "unknown";
}

/** Names of telnet commands after IAC, where known. */
export const COMMAND_NAMES: Readonly<Record<number, string>> = {
  239: "EOR",
  240: "SE",
  241: "NOP",
  242: "DM",
  243: "BRK",
  244: "IP",
  245: "AO",
  246: "AYT",
  247: "EC",
  248: "EL",
  249: "GA",
};

/**
 * A GMCP message's name: its bytes up to the first space (or the whole
 * message if it has none), as text. Never the payload.
 */
export function gmcpName(data: Uint8Array): string {
  let end = 0;
  while (end < data.length && end < 128) {
    const c = data[end]!;
    // A package name is letters, digits, dots, hyphens and underscores.
    const ok =
      (c >= 0x30 && c <= 0x39) ||
      (c >= 0x41 && c <= 0x5a) ||
      (c >= 0x61 && c <= 0x7a) ||
      c === 0x2e ||
      c === 0x2d ||
      c === 0x5f;
    if (!ok) break;
    end++;
  }
  return String.fromCharCode(...data.subarray(0, end));
}
