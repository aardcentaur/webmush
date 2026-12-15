// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Replays a session recording through the real decoder and checks it, for
// tests and for the `make replay` command:
//
// - `checkChunkings`: the MUD's bytes fed in the recorded chunks, and again
//   cut into chunks of fixed sizes, give the same decoder output every time
//   (lines with their styles, telnet events, subnegotiations including GMCP,
//   replies), and nothing throws.
// - `accountForBytes`: every byte is accounted for. A second, independent
//   reading of the stream (telnet-frames.ts) says what each byte was; the
//   decoder's text, events and compression counts must agree with it.
// - `compareAnswers`: the bytes the decoder would send back for the
//   recorded input, against the telnet bytes the recorded client really
//   sent, option by option and in order.

import type { DecodedLine, DecoderSettings, TelnetRequest } from "../api/net.ts";
import { hex, recordDecoder, type Recording } from "./decoder-recorder.ts";
import { type ClientFrame, frameClient, frameMud, gmcpName, optionName } from "./telnet-frames.ts";
import { chunksFrom, type SessionRecording } from "./session-recording.ts";

const GMCP = 201;

/** How the decoder is set up for a replay. */
export interface ReplaySetup {
  /** Settings over MUSHclient's defaults. */
  readonly settings?: Partial<DecoderSettings>;
  /**
   * Options the client's plugins agree to when the decoder asks
   * (`telnetRequest` "WILL" or "DO"). Default: GMCP (201) only.
   */
  readonly agree?: readonly number[];
}

/** A recorded decoder that keeps only the latest open line (not every one), and its text. */
function decoderFor(setup: ReplaySetup): { r: Recording; text: () => Uint8Array } {
  const agree = new Set(setup.agree ?? [GMCP]);
  let open: DecodedLine | null = null;
  let linesAtOpen = 0;
  const r = recordDecoder(
    setup.settings ?? {},
    (option: number, _request: TelnetRequest) => agree.has(option),
    {
      // Fed a byte at a time, a long session reports its open line very
      // often; keeping every report would hold the session many times over.
      lineOpen(line) {
        open = line;
        linesAtOpen = r.lines.length;
      },
    },
  );
  const text = (): Uint8Array => {
    const parts: Uint8Array[] = [];
    for (const { line } of r.lines) parts.push(line.text, Uint8Array.of(10));
    if (open !== null && linesAtOpen === r.lines.length) parts.push(open.text);
    return join(parts);
  };
  return { r, text };
}

/** What one replay produced. */
export interface ReplayOutput {
  /** Every decoder event but `lineOpen`, as text, in order. */
  readonly log: readonly string[];
  /** All text decoded, the open line at the end included. */
  readonly text: Uint8Array;
  readonly failed: boolean;
  /** An exception thrown by the decoder, or null. */
  readonly threw: string | null;
  /**
   * The recorded decoder, for its lines, replies and stats. Its `opens` stay
   * empty and its `text()` leaves out the open line; use `text` above.
   */
  readonly recording: Recording;
}

/** Feeds the chunks through a fresh decoder. */
export function replay(chunks: readonly Uint8Array[], setup: ReplaySetup = {}): ReplayOutput {
  const { r, text } = decoderFor(setup);
  let threw: string | null = null;
  try {
    for (const c of chunks) r.decoder.feed(c);
  } catch (e) {
    threw = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
  }
  return { log: r.log, text: text(), failed: r.decoder.failed, threw, recording: r };
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Cuts bytes into chunks of `size`. */
export function rechunk(bytes: Uint8Array, size: number): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let i = 0; i < bytes.length; i += size) out.push(bytes.subarray(i, i + size));
  return out;
}

export function join(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let p = 0;
  for (const x of parts) {
    out.set(x, p);
    p += x.length;
  }
  return out;
}

export interface ChunkingResult {
  /** The chunk sizes tried besides the recorded chunks. */
  readonly sizes: readonly number[];
  /** One entry per chunking whose output differed from the recorded chunks' output. */
  readonly differences: readonly string[];
  /** The output for the recorded chunks. */
  readonly reference: ReplayOutput;
}

/**
 * Feeds the MUD's chunks as recorded, then cut at every size in `sizes`,
 * and compares each output with the first.
 */
export function checkChunkings(
  mudChunks: readonly Uint8Array[],
  sizes: readonly number[],
  setup: ReplaySetup = {},
): ChunkingResult {
  const reference = replay(mudChunks, setup);
  const differences: string[] = [];
  if (reference.threw !== null) differences.push(`recorded chunks: threw ${reference.threw}`);
  const all = join(mudChunks);
  for (const size of sizes) {
    const out = replay(rechunk(all, size), setup);
    const d = firstDifference(reference, out);
    if (d !== null) differences.push(`chunks of ${size} bytes: ${d}`);
  }
  return { sizes, differences, reference };
}

function firstDifference(a: ReplayOutput, b: ReplayOutput): string | null {
  if (b.threw !== null) return `threw ${b.threw}`;
  if (a.failed !== b.failed) return `stream error ${b.failed ? "here only" : "missing"}`;
  const n = Math.max(a.log.length, b.log.length);
  for (let i = 0; i < n; i++) {
    if (a.log[i] !== b.log[i]) {
      return `event ${i + 1}: expected ${a.log[i] ?? "(nothing)"}, got ${b.log[i] ?? "(nothing)"}`;
    }
  }
  if (!sameBytes(a.text, b.text)) return "the text (with the open line at the end) differs";
  return null;
}

/** The sizes `make replay` and the tests try: every size up to `upTo`, then powers of two to `max`. */
export function chunkSizes(upTo: number, max: number): number[] {
  const sizes: number[] = [];
  for (let s = 1; s <= upTo; s++) sizes.push(s);
  for (let s = 1; s <= max; s *= 2) if (s > upTo) sizes.push(s);
  return sizes;
}

export interface Accounting {
  /** What each byte was, from the independent reading. */
  readonly counts: Readonly<Record<string, number>>;
  /** Where the decoder and the independent reading disagree; empty when every byte is accounted for. */
  readonly problems: readonly string[];
  /** The stream ended inside a sequence (named), or null. */
  readonly openSequence: string | null;
}

/** Settings under which the decoder's text is the stream's bytes, unchanged. */
export const PLAIN_SETTINGS: Partial<DecoderSettings> = {
  utf8: false,
  carriageReturnClearsLine: false,
  convertGaToNewline: false,
  tabs: "pass",
};

/**
 * Checks that every byte of the MUD's stream is accounted for: read
 * independently, its text, telnet events and compression counts must equal
 * what the decoder produced (with `PLAIN_SETTINGS`).
 */
export function accountForBytes(
  mudChunks: readonly Uint8Array[],
  agree?: readonly number[],
): Accounting {
  const frames = frameMud(mudChunks);
  const out = replay(mudChunks, { settings: PLAIN_SETTINGS, ...(agree ? { agree } : {}) });
  const r = out.recording;
  const problems: string[] = [];
  const c = frames.counts;
  const stats = r.decoder.stats;
  const sum = c.textBytes + c.lineFeeds + c.ignoredBytes + c.escapeBytes + c.telnetBytes;
  const plain = c.wireBytes - c.compressedBytes + c.inflatedBytes;
  if (sum !== plain) problems.push(`byte categories add up to ${sum}, the stream has ${plain}`);
  if (out.threw !== null) problems.push(`the decoder threw ${out.threw}`);
  const error = frames.frames.find((f) => f.kind === "compression-error");
  if (out.failed !== (error !== undefined)) {
    problems.push(
      `decoder ${out.failed ? "failed" : "did not fail"}; the reading found ${
        error ? "corrupt compressed data" : "no fault"
      }`,
    );
  }
  if (stats.compressedBytes !== c.compressedBytes) {
    problems.push(
      `compressed bytes: decoder ${stats.compressedBytes}, reading ${c.compressedBytes}`,
    );
  }
  if (stats.inflatedBytes !== c.inflatedBytes) {
    problems.push(`inflated bytes: decoder ${stats.inflatedBytes}, reading ${c.inflatedBytes}`);
  }
  if (!out.failed) {
    const text = out.text;
    if (!sameBytes(text, frames.text)) {
      let i = 0;
      while (i < text.length && text[i] === frames.text[i]) i++;
      problems.push(
        `text differs from byte ${i} (decoder ${text.length} bytes, reading ${frames.text.length})`,
      );
    }
  }
  // Telnet events in order: negotiations, subnegotiations the decoder passes
  // on, go-ahead and end-of-record, compression starting and ending.
  const fromDecoder = r.log.filter(
    (l) =>
      l.startsWith("recv ") ||
      l.startsWith("sb ") ||
      l.startsWith("goahead ") ||
      l.startsWith("compress "),
  );
  const answeredInside = new Set([24, 42, 86, 91]);
  const fromReading: string[] = [];
  for (const f of frames.frames) {
    if (f.kind === "negotiation") fromReading.push(`recv ${f.verb} ${f.option}`);
    else if (f.kind === "subnegotiation" && !answeredInside.has(f.option)) {
      fromReading.push(`sb ${f.option} ${hex(f.data)}`);
    } else if (f.kind === "command" && (f.command === 249 || f.command === 239)) {
      fromReading.push(`goahead ${f.command === 249 ? "GA" : "EOR"}`);
    } else if (f.kind === "compression-start") fromReading.push(`compress start ${f.version}`);
    else if (f.kind === "compression-end") fromReading.push("compress end");
  }
  const n = Math.max(fromDecoder.length, fromReading.length);
  for (let i = 0; i < n; i++) {
    if (fromDecoder[i] !== fromReading[i]) {
      problems.push(
        `telnet event ${i + 1}: decoder ${fromDecoder[i] ?? "(nothing)"}, reading ${
          fromReading[i] ?? "(nothing)"
        }`,
      );
      break;
    }
  }
  return {
    counts: {
      "wire bytes": c.wireBytes,
      compressed: c.compressedBytes,
      inflated: c.inflatedBytes,
      text: c.textBytes,
      "line feeds": c.lineFeeds,
      "CR, NUL, BEL": c.ignoredBytes,
      "escape sequences": c.escapeBytes,
      telnet: c.telnetBytes,
    },
    problems,
    openSequence: frames.openSequence,
  };
}

// ---- comparing the answers

export type Verdict =
  "same" | "differs" | "recorded has more" | "WebMUSH has more" | "recorded only" | "WebMUSH only";

/** One telnet sequence sent to the MUD, as compared. */
export interface Answer {
  /** Milliseconds since the recording started. */
  readonly t: number;
  /** `WILL`, `DO`, ..., or `SB <payload>` (payload as shown by `showPayload`). */
  readonly what: string;
}

export interface AnswerRow {
  readonly option: number;
  readonly name: string;
  readonly recorded: readonly Answer[];
  readonly ours: readonly Answer[];
  /**
   * "same"; "differs" (both sent something different at one position);
   * "recorded has more" or "WebMUSH has more" (one list is the other's
   * beginning); "recorded only" or "WebMUSH only".
   */
  readonly verdict: Verdict;
  /** The first position (1-based) where they differ, or 0. */
  readonly firstDifference: number;
}

/**
 * A subnegotiation's payload as it may be shown: GMCP by message name only;
 * the small structural options (terminal type, window size, CHARSET, MCCP,
 * Aardwolf's 102) in hex; anything else by length only, since it could
 * hold what a player typed or the character's data.
 */
export function showPayload(option: number, data: Uint8Array): string {
  if (option === GMCP) return `GMCP ${gmcpName(data) || "(no name)"}`;
  if ([24, 31, 42, 85, 86, 102].includes(option)) return hex(data);
  return `${data.length} bytes`;
}

function answerOf(f: ClientFrame, t: number): { option: number; answer: Answer } | null {
  if (f.kind === "negotiation") return { option: f.option, answer: { t, what: f.verb } };
  if (f.kind === "subnegotiation") {
    return { option: f.option, answer: { t, what: `SB ${showPayload(f.option, f.data)}` } };
  }
  return null;
}

/**
 * For the MUD's recorded bytes, what the decoder would answer (each answer
 * timed at the MUD chunk that caused it), against the telnet sequences the
 * recorded client sent. One row per option, in option order.
 */
export function compareAnswers(rec: SessionRecording, setup: ReplaySetup = {}): AnswerRow[] {
  const recorded = new Map<number, Answer[]>();
  const ours = new Map<number, Answer[]>();
  const add = (m: Map<number, Answer[]>, option: number, a: Answer) => {
    const list = m.get(option) ?? [];
    list.push(a);
    m.set(option, list);
  };

  const client = chunksFrom(rec, "client");
  for (const f of frameClient(client.map((c) => c.bytes)).frames) {
    const a = answerOf(f, client[f.chunk]!.t);
    if (a) add(recorded, a.option, a.answer);
  }

  const { r } = decoderFor(setup);
  const mud = chunksFrom(rec, "mud");
  let sentSoFar = 0;
  for (const chunk of mud) {
    try {
      r.decoder.feed(chunk.bytes);
    } catch {
      break;
    }
    const sent = r.sent.slice(sentSoFar);
    sentSoFar = r.sent.length;
    for (const f of frameClient(sent).frames) {
      const a = answerOf(f, chunk.t);
      if (a) add(ours, a.option, a.answer);
    }
  }

  const options = [...new Set([...recorded.keys(), ...ours.keys()])].sort((a, b) => a - b);
  return options.map((option) => {
    const rl = recorded.get(option) ?? [];
    const ol = ours.get(option) ?? [];
    let first = 0;
    for (let i = 0; i < Math.max(rl.length, ol.length); i++) {
      if (rl[i]?.what !== ol[i]?.what) {
        first = i + 1;
        break;
      }
    }
    const n = Math.min(rl.length, ol.length);
    const verdict: Verdict =
      ol.length === 0
        ? "recorded only"
        : rl.length === 0
          ? "WebMUSH only"
          : first === 0
            ? "same"
            : first <= n
              ? "differs"
              : rl.length > ol.length
                ? "recorded has more"
                : "WebMUSH has more";
    return {
      option,
      name: optionName(option),
      recorded: rl,
      ours: ol,
      verdict,
      firstDifference: first,
    };
  });
}

/** The comparison as a table of text. */
export function formatAnswers(rows: readonly AnswerRow[]): string {
  const out: string[] = [];
  const counts: Record<Verdict, number> = {
    same: 0,
    differs: 0,
    "recorded has more": 0,
    "WebMUSH has more": 0,
    "recorded only": 0,
    "WebMUSH only": 0,
  };
  for (const row of rows) counts[row.verdict]++;
  out.push(
    `Answers to the MUD, option by option: ${counts.same} same, ${counts.differs} differ, ` +
      `${counts["recorded has more"]} where the recorded client sent more, ` +
      `${counts["WebMUSH has more"]} where WebMUSH's decoder sent more, ` +
      `${counts["recorded only"]} sent only by the recorded client, ` +
      `${counts["WebMUSH only"]} sent only by WebMUSH's decoder.`,
  );
  out.push(
    "What the recorded client sent beyond WebMUSH's answers came from its plugins or the player",
  );
  out.push("(GMCP messages, a window resized); the decoder only answers what the MUD sends.");
  out.push(
    "Times are milliseconds from the start of the recording; WebMUSH's answer is timed at the",
  );
  out.push("MUD chunk that caused it. Timing differences are information, not failures.");
  for (const row of rows) {
    out.push("");
    out.push(`${row.option} ${row.name}: ${row.verdict}`);
    const n = Math.max(row.recorded.length, row.ours.length);
    const w = Math.max(16, ...row.recorded.map((a) => a.what.length));
    out.push(
      `  ${"#".padStart(3)}  ${"recorded client".padEnd(w)}  ${"ms".padStart(8)}  ${"WebMUSH".padEnd(
        w,
      )}  ${"ms".padStart(8)}`,
    );
    for (let i = 0; i < n; i++) {
      const a = row.recorded[i];
      const b = row.ours[i];
      const mark = a?.what === b?.what ? " " : "*";
      out.push(
        `${mark} ${String(i + 1).padStart(3)}  ${(a?.what ?? "-").padEnd(w)}  ${(
          a ? a.t.toFixed(0) : ""
        ).padStart(8)}  ${(b?.what ?? "-").padEnd(w)}  ${(b ? b.t.toFixed(0) : "").padStart(8)}`,
      );
    }
  }
  return out.join("\n");
}
