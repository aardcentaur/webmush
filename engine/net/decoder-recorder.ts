// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// A decoder whose events are written down, for tests here and in other
// folders: every call the decoder makes becomes one line of text in `log`
// (`lineOpen` calls go to `opens` instead, because they depend on how the
// input was chunked), and the finished lines, replies and subnegotiations
// are also kept as data.

import type { Bytes } from "../../protocol/envelope.ts";
import type { Run } from "../../protocol/lines.ts";
import type {
  DecodedLine,
  Decoder,
  DecoderEvents,
  DecoderSettings,
  LineEnd,
  TelnetRequest,
} from "../api/net.ts";
import { defaultDecoderSettings } from "./colours.ts";
import { createDecoder } from "./decoder.ts";

/** Bytes as a JSON string of one character per byte. */
export function show(bytes: Bytes): string {
  return JSON.stringify(String.fromCharCode(...bytes));
}

/** Bytes in hex, space-separated. */
export function hex(bytes: Bytes): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(" ");
}

/** A run as `length:fore/back/flags`, colours and flags in hex. */
export function showRun(r: Run): string {
  const h = (n: number, w: number) => n.toString(16).padStart(w, "0");
  return `${r.length}:${h(r.fore, 6)}/${h(r.back, 6)}/${h(r.flags, 3)}`;
}

export function showLine(line: DecodedLine): string {
  return `${show(line.text)} [${line.runs.map(showRun).join(" ")}]`;
}

export interface Recording {
  readonly decoder: Decoder;
  /** Every event but `lineOpen`, in order. */
  readonly log: string[];
  /** Every `lineOpen`, in order. */
  readonly opens: DecodedLine[];
  readonly lines: { line: DecodedLine; end: LineEnd }[];
  readonly sent: Uint8Array[];
  readonly subnegotiations: { option: number; data: Uint8Array }[];
  /** Everything sent, joined. */
  sentBytes(): Uint8Array;
  /** The text of every finished line joined with line feeds, then the open line's text if any. */
  text(): Uint8Array;
}

/**
 * Makes a recorded decoder. `agree` answers `telnetRequest` for "WILL" and
 * "DO" (default: agree to nothing); `extra` may add or replace events.
 */
export function recordDecoder(
  settings: Partial<DecoderSettings> = {},
  agree: (option: number, request: TelnetRequest) => boolean = () => false,
  extra: Partial<DecoderEvents> = {},
): Recording {
  const log: string[] = [];
  const opens: DecodedLine[] = [];
  const lines: { line: DecodedLine; end: LineEnd }[] = [];
  const sent: Uint8Array[] = [];
  const subnegotiations: { option: number; data: Uint8Array }[] = [];
  let open: DecodedLine | null = null;
  const events: DecoderEvents = {
    lineOpen(line) {
      opens.push(line);
      open = line;
    },
    lineFinished(line, end) {
      open = null;
      lines.push({ line, end });
      log.push(`line ${end} ${showLine(line)}`);
    },
    goAhead(kind) {
      log.push(`goahead ${kind}`);
    },
    negotiation(verb, option) {
      log.push(`recv ${verb} ${option}`);
    },
    telnetRequest(option, request) {
      const answer = request === "WILL" || request === "DO" ? agree(option, request) : false;
      log.push(`request ${option} ${request}${answer ? " yes" : ""}`);
      return answer;
    },
    subnegotiation(option, data) {
      subnegotiations.push({ option, data });
      log.push(`sb ${option} ${hex(data)}`);
    },
    send(bytes) {
      sent.push(bytes);
      log.push(`send ${hex(bytes)}`);
    },
    echo(on) {
      log.push(`echo ${on ? "on" : "off"}`);
    },
    bell() {
      log.push("bell");
    },
    compressionStarted(version) {
      log.push(`compress start ${version}`);
    },
    compressionEnded() {
      log.push("compress end");
    },
    streamError(error) {
      log.push(`error ${error.kind} ${error.message}`);
    },
    ...extra,
  };
  const decoder = createDecoder({ ...defaultDecoderSettings(), ...settings }, events);
  const join = (parts: Uint8Array[]) => {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let p = 0;
    for (const x of parts) {
      out.set(x, p);
      p += x.length;
    }
    return out;
  };
  return {
    decoder,
    log,
    opens,
    lines,
    sent,
    subnegotiations,
    sentBytes: () => join(sent),
    text() {
      const parts: Uint8Array[] = [];
      for (const { line } of lines) parts.push(line.text, new Uint8Array([10]));
      if (open) parts.push(open.text);
      return join(parts);
    },
  };
}

/**
 * Decodes `input` whole, one byte at a time, and split in two at every
 * position. Returns the log of the whole run, and a description of the first
 * chunking whose log differed (null if none did).
 */
export function decodeEveryWay(
  input: Uint8Array,
  settings: Partial<DecoderSettings> = {},
  agree?: (option: number, request: TelnetRequest) => boolean,
): { log: string[]; mismatch: string | null } {
  const whole = recordDecoder(settings, agree);
  whole.decoder.feed(input);
  const same = (log: string[]) =>
    log.length === whole.log.length && log.every((x, i) => x === whole.log[i]);
  const bytewise = recordDecoder(settings, agree);
  for (let i = 0; i < input.length; i++) bytewise.decoder.feed(input.subarray(i, i + 1));
  if (!same(bytewise.log)) return { log: whole.log, mismatch: "one byte at a time" };
  for (let cut = 1; cut < input.length; cut++) {
    const r = recordDecoder(settings, agree);
    r.decoder.feed(input.subarray(0, cut));
    r.decoder.feed(input.subarray(cut));
    if (!same(r.log)) return { log: whole.log, mismatch: `split at byte ${cut}` };
  }
  return { log: whole.log, mismatch: null };
}
