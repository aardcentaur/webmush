// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The output buffer as scripts read it back: physical lines broken at the
// world's wrap column (MUSHclient's `CLine` list), and the changes the page
// is told about, one logical line per page line, with the offsets where its
// pieces start so that the page breaks its rows exactly where the engine did.

import type { Line, LineChange, LineKind, Link, Run } from "../../protocol/lines.ts";
import type { BufferLine, BufferRun, OutputBufferView } from "../api/core.ts";
import type { ByteString } from "../api/model.ts";
import { toBytes } from "./text.ts";

/** `CLine` flags (OtherTypes.h). */
export const LINE = {
  COMMENT: 0x01,
  USER_INPUT: 0x02,
  LOG_LINE: 0x04,
  BOOKMARK: 0x08,
  HORIZ_RULE: 0x10,
  NOTE_OR_COMMAND: 0x03,
} as const;

/** Style bits the core uses (OtherTypes.h; the same values as protocol/lines.ts `STYLE`). */
export const STYLE_BIT = {
  HILITE: 0x0001,
  UNDERLINE: 0x0002,
  BLINK: 0x0004,
  INVERSE: 0x0008,
  CHANGED: 0x0010,
  STYLE_BITS: 0x0fff,
} as const;

function fromCodes(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += String.fromCharCode(b);
  return out;
}

/** One style run of a physical line. */
export interface Style {
  length: number;
  fore: number;
  back: number;
  flags: number;
  link: Link | null;
}

/** One physical line (MUSHclient's `CLine`). */
export interface PhysLine {
  /** The page's id for the logical line this piece belongs to. */
  id: number;
  /** MUSHclient's line number (`m_nLineNumber`). */
  number: number;
  flags: number;
  text: ByteString;
  styles: Style[];
  hardReturn: boolean;
  time: number;
  /** Changes every time the line is stamped; MUSHclient compares its high-resolution time. */
  stamp: number;
}

export function sameStyle(
  a: Style,
  fore: number,
  back: number,
  flags: number,
  link: Link | null,
): boolean {
  return a.fore === fore && a.back === back && a.flags === flags && a.link === link;
}

function kindOf(flags: number): LineKind {
  if ((flags & LINE.COMMENT) !== 0) return "note";
  if ((flags & LINE.USER_INPUT) !== 0) return "input";
  return "mud";
}

/** The runs of a set of physical lines, joined, without empty runs. */
function joinRuns(lines: readonly PhysLine[]): Run[] {
  const runs: Run[] = [];
  for (const line of lines) {
    for (const s of line.styles) {
      if (s.length === 0) continue;
      const last = runs[runs.length - 1];
      if (
        last !== undefined &&
        last.fore === s.fore &&
        last.back === s.back &&
        last.flags === s.flags &&
        last.link === s.link
      ) {
        runs[runs.length - 1] = { ...last, length: last.length + s.length };
      } else {
        runs.push({ length: s.length, fore: s.fore, back: s.back, flags: s.flags, link: s.link });
      }
    }
  }
  return runs;
}

/**
 * Where each piece after the first starts in the joined text of a logical
 * line: the page's row breaks. The text is one character per byte, so these
 * are byte offsets. An empty piece adds no break, and none falls at either
 * end of the text.
 */
function pieceStarts(pieces: readonly PhysLine[], length: number): number[] {
  const out: number[] = [];
  let at = 0;
  for (let i = 0; i < pieces.length - 1; i++) {
    at += pieces[i]?.text.length ?? 0;
    if (at > 0 && at < length && at !== out[out.length - 1]) out.push(at);
  }
  return out;
}

/** What the page last saw of a finished line: its text and where it was wrapped. */
function finishedKey(record: Line): string {
  return `finished:${(record.breaks ?? []).join(",")}:${fromCodes(record.text)}`;
}

/**
 * The physical lines and what the page has been told. The core's line
 * machinery (engine/core/core.ts) works on `lines` directly, as MUSHclient's
 * document works on its line list.
 */
export class OutputBuffer implements OutputBufferView {
  readonly lines: PhysLine[] = [];
  /** MUSHclient's `m_total_lines`. */
  total = 0;
  #nextId = 1;
  #stamp = 0;
  /** Logical ids the page has seen (open or finished), with the text it last saw. */
  readonly #shown = new Map<number, string>();
  #changes: LineChange[] = [];

  count(): number {
    return this.lines.length;
  }

  line(n: number): BufferLine | undefined {
    const l = this.lines[n - 1];
    if (l === undefined) return undefined;
    return {
      id: l.id,
      kind: kindOf(l.flags),
      text: l.text,
      // Every style is a run, a zero-length one included: a line always has at
      // least one (a new line's, or the colour changed and no text followed),
      // and scripts count and read them all as MUSHclient's style list.
      runs: l.styles.map(
        (s): BufferRun => ({
          length: s.length,
          fore: s.fore,
          back: s.back,
          flags: s.flags,
          link: s.link,
        }),
      ),
      hardReturn: l.hardReturn,
      time: l.time,
      logged: (l.flags & LINE.LOG_LINE) !== 0,
      bookmarked: (l.flags & LINE.BOOKMARK) !== 0,
      rule: (l.flags & LINE.HORIZ_RULE) !== 0,
    };
  }

  totalLines(): number {
    return this.total;
  }

  get current(): PhysLine | undefined {
    return this.lines[this.lines.length - 1];
  }

  nextStamp(): number {
    return ++this.#stamp;
  }

  /** A new physical line at the end; it continues the previous logical line if that one had no hard return and the same kind. */
  push(flags: number, style: Omit<Style, "length">, time: number): PhysLine {
    const previous = this.current;
    const continues =
      previous !== undefined &&
      !previous.hardReturn &&
      (previous.flags & LINE.NOTE_OR_COMMAND) === (flags & LINE.NOTE_OR_COMMAND);
    const line: PhysLine = {
      id: continues ? previous.id : this.#nextId++,
      number: ++this.total,
      flags,
      text: "",
      styles: [{ length: 0, ...style }],
      hardReturn: false,
      time,
      stamp: this.nextStamp(),
    };
    this.lines.push(line);
    return line;
  }

  /** Index of the first physical line of the logical line that ends at `last`. */
  logicalStart(last: number): number {
    const tail = this.lines[last];
    if (tail === undefined) return last;
    let i = last;
    while (i > 0) {
      const before = this.lines[i - 1];
      if (before === undefined || before.hardReturn || before.flags !== tail.flags) break;
      i--;
    }
    return i;
  }

  /** The physical lines of logical line `id`. */
  #pieces(id: number): PhysLine[] {
    return this.lines.filter((l) => l.id === id);
  }

  #record(id: number, ended: boolean): Line | null {
    const pieces = this.#pieces(id);
    const first = pieces[0];
    const last = pieces[pieces.length - 1];
    if (first === undefined || last === undefined) return null;
    const text = pieces.map((p) => p.text).join("");
    const breaks = pieceStarts(pieces, text.length);
    return {
      id,
      kind: kindOf(first.flags),
      text: toBytes(text),
      runs: joinRuns(pieces),
      ...(breaks.length > 0 ? { breaks } : {}),
      ended,
      time: last.time,
    };
  }

  /** Tells the page a logical line is finished (its last piece has its hard return). */
  finish(id: number): void {
    const record = this.#record(id, true);
    if (record === null) return;
    this.#changes.push({ op: "finish", line: record });
    this.#shown.set(id, finishedKey(record));
  }

  /**
   * A finished line changed afterwards (text written onto it, or the same
   * text wrapped differently): the page gets it again.
   */
  refresh(id: number): void {
    const shown = this.#shown.get(id);
    if (shown === undefined || !shown.startsWith("finished:")) return;
    const record = this.#record(id, true);
    if (record === null || shown === finishedKey(record)) return;
    this.finish(id);
  }

  /** Finishes a logical line unless the page already has it finished. */
  finishIfNew(id: number): void {
    if (!(this.#shown.get(id) ?? "").startsWith("finished:")) this.finish(id);
  }

  /** Tells the page about the current line if it is open, non-empty and changed. */
  openCurrent(): void {
    const current = this.current;
    if (current === undefined || current.hardReturn) return;
    const record = this.#record(current.id, false);
    if (record === null || record.text.length === 0) return;
    const key = `${record.text.length}:${record.runs.length}:${(record.breaks ?? []).join(
      ",",
    )}:${current.text}`;
    if (this.#shown.get(current.id) === key) return;
    this.#changes.push({ op: "open", line: record });
    this.#shown.set(current.id, key);
  }

  /** Lines were removed (an omitted line and what followed it). */
  dropped(ids: Iterable<number>): void {
    for (const id of new Set(ids)) {
      if (this.#shown.has(id)) {
        this.#changes.push({ op: "drop", id });
        this.#shown.delete(id);
      }
    }
  }

  /** `DeleteLines`: the page removes every line from `id` on. */
  deletedFrom(id: number): void {
    this.#changes.push({ op: "delete", from: id });
    for (const key of [...this.#shown.keys()]) if (key >= id) this.#shown.delete(key);
  }

  /** `DeleteOutput`. */
  cleared(): void {
    this.#changes.push({ op: "clear" });
    this.#shown.clear();
  }

  /** Lines removed from the front at the limit: the page keeps its own scrollback. */
  forgetBefore(id: number): void {
    for (const key of [...this.#shown.keys()]) if (key < id) this.#shown.delete(key);
  }

  /**
   * The changes since the last call, in id order between deletes and clears
   * (a note written while a line was being matched has a higher id than the
   * line but is finished first).
   */
  takeChanges(): LineChange[] {
    const all = this.#changes;
    this.#changes = [];
    const out: LineChange[] = [];
    let segment: LineChange[] = [];
    const idOf = (c: LineChange): number =>
      c.op === "open" || c.op === "finish" ? c.line.id : c.op === "drop" ? c.id : 0;
    const flush = (): void => {
      segment.sort((a, b) => idOf(a) - idOf(b));
      out.push(...segment);
      segment = [];
    };
    for (const change of all) {
      if (change.op === "delete" || change.op === "clear") {
        flush();
        out.push(change);
      } else {
        segment.push(change);
      }
    }
    flush();
    return out;
  }
}
