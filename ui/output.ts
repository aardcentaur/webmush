// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The output: the page's own copy of the lines, and what it takes to show them.
//
// `OutputModel` applies the engine's line changes at once (cheap: no DOM),
// keeps a bounded scrollback, and remembers which lines the view has not
// caught up with. `flush` then hands at most a budget of lines per drawn frame
// to an `OutputSink` (the DOM edge), so a batch of thousands of lines costs a
// few frames of bounded work instead of one long freeze; lines that fall out
// of the scrollback before they were drawn are never drawn at all.

import type { Encoding } from "../protocol/envelope.ts";
import type { Line, LineChange, LineKind, LinkAction } from "../protocol/lines.ts";
import { STYLE } from "../protocol/lines.ts";
import { decodeBytes, rgbToCss, streamingDecoder } from "./text.ts";

/** A link on a piece of text. `action` keeps the bytes for sending; `text` is for showing. */
export interface SegmentLink {
  readonly type: LinkAction;
  readonly action: Uint8Array;
  readonly text: string;
  readonly hint: string;
  /** On a note line (a script's `Hyperlink`), not on a line from the MUD. */
  readonly noteLine: boolean;
}

/** A piece of a line with one style, ready to show. Colours are CSS colours. */
export interface Segment {
  readonly text: string;
  readonly fore: string;
  readonly back: string;
  readonly bold: boolean;
  readonly italic: boolean;
  readonly underline: boolean;
  readonly strike: boolean;
  readonly link: SegmentLink | null;
}

/** A line as the view shows it. `open` while no line ending has arrived (a prompt). */
export interface LineView {
  readonly id: number;
  readonly kind: LineKind;
  readonly open: boolean;
  /** The line ended with a real line ending (a wrapped piece or a prompt did not). */
  readonly ended: boolean;
  readonly segments: readonly Segment[];
  /**
   * Where the engine wrapped the line at the world's wrap column: the
   * offsets into the decoded text (the segments' texts joined) at which a new
   * row starts, ascending, each strictly inside the text.
   */
  readonly breaks: readonly number[];
}

/** The colours used when a line's bytes are not covered by its runs. */
const PLAIN = { fore: 0xc0c0c0, back: 0x000000 } as const;

/** A line's text decoded and cut into styled segments. */
export function viewLine(line: Line, encoding: Encoding, open: boolean): LineView {
  const segments: Segment[] = [];
  const decoder = streamingDecoder(encoding);
  // The breaks are byte offsets; each becomes the number of characters
  // decoded before it, found by decoding up to it, as run lengths are.
  const byteBreaks = line.breaks ?? [];
  const breaks: number[] = [];
  let next = 0;
  let chars = 0;
  let at = 0;
  const decodeTo = (to: number, stream: boolean): string => {
    let text = "";
    while (next < byteBreaks.length && (byteBreaks[next] ?? 0) <= to) {
      const b = Math.max(at, byteBreaks[next] ?? 0);
      text += decoder.decode(line.text.subarray(at, b), { stream: true });
      at = b;
      const c = chars + text.length;
      if (c > 0 && c > (breaks[breaks.length - 1] ?? 0)) breaks.push(c);
      next++;
    }
    text += decoder.decode(line.text.subarray(at, to), { stream });
    at = to;
    chars += text.length;
    return text;
  };
  for (const run of line.runs) {
    const end = Math.min(at + Math.max(0, run.length), line.text.length);
    const text = decodeTo(end, true);
    // The colours arrive as they are to be displayed: for an inverse run the
    // engine has already swapped them, so the inverse bit is never acted on here.
    const fore = rgbToCss(run.fore);
    const back = rgbToCss(run.back);
    const link =
      run.link === null
        ? null
        : {
            type: run.link.type,
            action: run.link.action,
            text: decodeBytes(run.link.action, encoding),
            hint: decodeBytes(run.link.hint, encoding),
            noteLine: line.kind === "note",
          };
    segments.push({
      text,
      fore,
      back,
      bold: (run.flags & STYLE.HILITE) !== 0,
      italic: (run.flags & STYLE.BLINK) !== 0,
      underline: (run.flags & STYLE.UNDERLINE) !== 0,
      strike: (run.flags & STYLE.STRIKEOUT) !== 0,
      link,
    });
  }
  // Whatever the runs did not cover (a malformed line), shown plain.
  const rest = decodeTo(line.text.length, false);
  if (rest.length > 0) {
    const last = segments.pop();
    if (last !== undefined) segments.push({ ...last, text: last.text + rest });
    else {
      segments.push({
        text: rest,
        fore: rgbToCss(PLAIN.fore),
        back: rgbToCss(PLAIN.back),
        bold: false,
        italic: false,
        underline: false,
        strike: false,
        link: null,
      });
    }
  }
  return {
    id: line.id,
    kind: line.kind,
    open,
    ended: line.ended && !open,
    segments,
    breaks: breaks.filter((c) => c < chars),
  };
}

/** A segment as drawn: whether a row break comes before it, and its text cut at the breaks inside it. */
export interface DrawnSegment {
  readonly segment: Segment;
  readonly breakBefore: boolean;
  /** The segment's text in order; a row break comes between each two. */
  readonly parts: readonly string[];
}

/**
 * Where a line's row breaks fall among its segments. A break at the start
 * of a segment comes before it; one inside a segment cuts its text, so the
 * segment stays one element with the break inside it (a link cut in two is
 * still one link). An empty segment never takes a break.
 */
export function drawnSegments(view: LineView): DrawnSegment[] {
  const out: DrawnSegment[] = [];
  let next = 0;
  let start = 0;
  for (const segment of view.segments) {
    const end = start + segment.text.length;
    let breakBefore = false;
    const parts: string[] = [];
    let from = start;
    while (next < view.breaks.length && (view.breaks[next] ?? 0) < end) {
      const b = view.breaks[next] ?? 0;
      next++;
      if (b < from) continue;
      if (b === start) breakBefore = true;
      else {
        parts.push(segment.text.slice(from - start, b - start));
        from = b;
      }
    }
    parts.push(segment.text.slice(from - start));
    out.push({ segment, breakBefore, parts });
    start = end;
  }
  return out;
}

/** The length in characters of each row the engine made of a line (one for a line it did not wrap). */
export function pieceLengths(view: LineView): number[] {
  const total = view.segments.reduce((n, s) => n + s.text.length, 0);
  const out: number[] = [];
  let from = 0;
  for (const b of view.breaks) {
    out.push(b - from);
    from = b;
  }
  out.push(total - from);
  return out;
}

/** The DOM edge of the output: the few operations the model asks of it. */
export interface OutputSink {
  /** About to change; the sink notes whether the player is at the bottom. */
  begin(): void;
  /** Show a new line before the shown line `before`, or at the end when null. */
  insert(view: LineView, before: number | null): void;
  /** Replace a shown line in place. */
  replace(view: LineView): void;
  remove(id: number): void;
  clear(): void;
  /** Done for this frame; the sink keeps the player at the bottom if they were. */
  end(): void;
}

/** How much one frame may draw. */
export interface FrameBudget {
  /** At most this many lines made or replaced. */
  readonly lines: number;
  /** True once the frame's time is used up. */
  readonly expired: () => boolean;
}

/** Per frame: at most 300 lines drawn, and at most 8 ms of drawing. */
export const DEFAULT_LINES_PER_FRAME = 300;
export const DEFAULT_FRAME_MS = 8;

/** The scrollback the page keeps unless told otherwise. */
export const DEFAULT_SCROLLBACK = 5000;

interface Entry {
  line: Line;
  /** Shown open: finished lines are not open. */
  open: boolean;
  /** The line's text decoded, once asked for (find). */
  text?: string;
}

/** The page's copy of the output, and what the view has yet to draw. */
export class OutputModel {
  #limit: number;
  /** In id order (ids only rise; an update keeps its place in a Map). */
  #lines = new Map<number, Entry>();
  #shown = new Set<number>();
  /** The highest id ever held. */
  #lastId = -Infinity;
  #maxShown = -Infinity;
  #dirty = new Set<number>();
  #gone = new Set<number>();
  #cleared = false;
  /** How many lines the last `flush` drew. */
  lastDrawn = 0;

  constructor(limit = DEFAULT_SCROLLBACK) {
    this.#limit = Math.max(1, limit);
  }

  /** How many lines are kept. */
  get limit(): number {
    return this.#limit;
  }

  /** Keeps `limit` lines from now on, dropping the oldest at once if more are held. */
  setLimit(limit: number): void {
    this.#limit = Math.max(1, Math.floor(limit));
    this.#trim();
  }

  #trim(): void {
    while (this.#lines.size > this.#limit) {
      const oldest = this.#lines.keys().next();
      if (oldest.done === true) break;
      this.#remove(oldest.value);
    }
  }

  /** Applies a batch of changes. No drawing happens here. */
  apply(changes: readonly LineChange[]): void {
    for (const c of changes) {
      switch (c.op) {
        case "open":
          this.#put(c.line, true);
          break;
        case "finish":
          this.#put(c.line, false);
          break;
        case "drop":
          this.#remove(c.id);
          break;
        case "delete":
          for (const id of [...this.#lines.keys()]) if (id >= c.from) this.#remove(id);
          break;
        case "clear":
          this.#lines.clear();
          this.#dirty.clear();
          this.#gone.clear();
          this.#cleared = true;
          break;
      }
    }
    this.#trim();
  }

  #put(line: Line, open: boolean): void {
    const fresh = !this.#lines.has(line.id);
    this.#lines.set(line.id, { line, open });
    this.#dirty.add(line.id);
    if (!fresh) return;
    // Ids arrive in rising order, so a new line goes last; if one ever did
    // not, restore the order (rare, so the sort's cost does not matter).
    if (line.id < this.#lastId) {
      this.#lines = new Map([...this.#lines].sort((a, b) => a[0] - b[0]));
    } else {
      this.#lastId = line.id;
    }
  }

  #remove(id: number): void {
    this.#lines.delete(id);
    this.#dirty.delete(id);
    if (this.#shown.has(id)) this.#gone.add(id);
  }

  /** Whether the view has anything left to draw. */
  get pending(): boolean {
    return this.#cleared || this.#gone.size > 0 || this.#dirty.size > 0;
  }

  /** The lines held, oldest first, each with whether it is open. */
  get lines(): readonly { readonly line: Line; readonly open: boolean }[] {
    return [...this.#lines.values()];
  }

  get size(): number {
    return this.#lines.size;
  }

  /** The line with this id, if it is held. */
  byId(id: number): Line | undefined {
    return this.#lines.get(id)?.line;
  }

  /** Each line's id and decoded text, oldest first (decoded once per line and kept). */
  texts(encoding: Encoding): { readonly id: number; readonly text: string }[] {
    const out: { id: number; text: string }[] = [];
    for (const [id, e] of this.#lines) {
      e.text ??= decodeBytes(e.line.text, encoding);
      out.push({ id, text: e.text });
    }
    return out;
  }

  /**
   * Draws what has changed, within the budget: removals first (cheap), then
   * new and changed lines oldest first. Returns true if more remains for the
   * next frame.
   */
  flush(sink: OutputSink, encoding: Encoding, budget: FrameBudget): boolean {
    if (!this.pending) return false;
    sink.begin();
    if (this.#cleared) {
      sink.clear();
      this.#shown.clear();
      this.#maxShown = -Infinity;
      this.#cleared = false;
    }
    for (const id of this.#gone) {
      sink.remove(id);
      this.#shown.delete(id);
    }
    this.#gone.clear();
    let drawn = 0;
    const order = [...this.#dirty].sort((a, b) => a - b);
    for (const id of order) {
      if (drawn >= budget.lines || (drawn > 0 && budget.expired())) break;
      this.#dirty.delete(id);
      const entry = this.#lines.get(id);
      if (entry === undefined) continue;
      const view = viewLine(entry.line, encoding, entry.open);
      if (this.#shown.has(id)) sink.replace(view);
      else {
        sink.insert(view, this.#shownAfter(id));
        this.#shown.add(id);
        if (id > this.#maxShown) this.#maxShown = id;
      }
      drawn++;
    }
    this.lastDrawn = drawn;
    sink.end();
    return this.pending;
  }

  /** The smallest shown id above `id`, or null (the usual case: a new line goes last). */
  #shownAfter(id: number): number | null {
    if (id > this.#maxShown) return null;
    let best: number | null = null;
    for (const s of this.#shown) if (s > id && (best === null || s < best)) best = s;
    return best;
  }
}
