// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Reads a session recording: what a MUD and a MUD client sent each other,
// with timing, as the relay in tools/record writes it. The format is JSON
// Lines (one JSON object per line, UTF-8):
//
//   {"format":"webmush-session-recording","version":1,"started":"<ISO time>",
//    "mud":"<host:port as typed>","clientText":"masked","mask":42}
//   {"t":<ms>,"from":"mud","b64":"<bytes in base64>"}
//   {"t":<ms>,"from":"client","b64":"<bytes in base64>"}
//   {"t":<ms>,"event":"<what happened>"}
//
// The first line is the header; every later line is one chunk as it arrived
// or one event. `t` is milliseconds since the recording started. The file is
// written line by line while the session runs, so a recording cut short (the
// machine stopped) is still readable: an incomplete last line is ignored and
// the recording is reported as not complete.
//
// Browser-safe: no Node built-ins. Used by the replay checks here and by the
// report tool.

export const RECORDING_FORMAT = "webmush-session-recording";
export const RECORDING_VERSION = 1;

/** Who sent a chunk: the MUD (to the client) or the client (to the MUD). */
export type RecordedSender = "mud" | "client";

export interface RecordingHeader {
  readonly format: string;
  readonly version: number;
  /** When the recording started, as an ISO 8601 time. */
  readonly started: string;
  /** The MUD's address as it was typed to the relay. */
  readonly mud: string;
  /** Always "masked": text the player typed is replaced by `mask` bytes. */
  readonly clientText: string;
  /** The byte that replaces each typed byte. */
  readonly mask: number;
}

export interface RecordedChunk {
  /** Milliseconds since the recording started. */
  readonly t: number;
  readonly from: RecordedSender;
  readonly bytes: Uint8Array;
}

export interface RecordedEvent {
  readonly t: number;
  readonly event: string;
}

export interface SessionRecording {
  readonly header: RecordingHeader;
  /** Every chunk, both directions, in the order they were recorded. */
  readonly chunks: readonly RecordedChunk[];
  readonly events: readonly RecordedEvent[];
  /** False when the last line was cut short. */
  readonly complete: boolean;
}

function fromBase64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function fail(line: number, why: string): never {
  throw new Error(`session recording, line ${line}: ${why}`);
}

/** Parses a recording. Throws, naming the line, if it is not one. */
export function parseRecording(text: string): SessionRecording {
  const lines = text.split("\n");
  let complete = true;
  // A file being written, or cut short, may end in the middle of a line.
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  else if (lines.length > 1) {
    const last = lines[lines.length - 1]!;
    try {
      JSON.parse(last);
    } catch {
      lines.pop();
      complete = false;
    }
  }
  if (lines.length === 0) fail(1, "empty file");
  let header: RecordingHeader;
  try {
    header = JSON.parse(lines[0]!) as RecordingHeader;
  } catch {
    fail(1, "the header is not JSON");
  }
  if (header.format !== RECORDING_FORMAT) fail(1, `not a ${RECORDING_FORMAT} file`);
  if (header.version !== RECORDING_VERSION) fail(1, `unknown version ${header.version}`);
  const chunks: RecordedChunk[] = [];
  const events: RecordedEvent[] = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === "") continue;
    let rec: { t?: unknown; from?: unknown; b64?: unknown; event?: unknown };
    try {
      rec = JSON.parse(line) as typeof rec;
    } catch {
      fail(i + 1, "not JSON");
    }
    if (typeof rec.t !== "number") fail(i + 1, "no time");
    if (typeof rec.event === "string") {
      events.push({ t: rec.t, event: rec.event });
    } else if ((rec.from === "mud" || rec.from === "client") && typeof rec.b64 === "string") {
      chunks.push({ t: rec.t, from: rec.from, bytes: fromBase64(rec.b64) });
    } else {
      fail(i + 1, "neither a chunk nor an event");
    }
  }
  return { header, chunks, events, complete };
}

/** The chunks one side sent, in order. */
export function chunksFrom(rec: SessionRecording, from: RecordedSender): RecordedChunk[] {
  return rec.chunks.filter((c) => c.from === from);
}
