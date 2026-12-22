// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The world functions that act on the page's output view, and what the
// engine knows of the page between its reports (`PageMirror`): `SetCursor`,
// `SetScroll`, `Pause`, `SetSelection` and the four `GetSelection*`
// functions (methods_output.cpp, methods_utilities.cpp, methods_info.cpp),
// and `OpenBrowser` (methods_utilities.cpp).
//
// In MUSHclient these read and change its output window directly. Here the
// window is the page's: the engine keeps the latest facts the page reported
// (`PageMirror`), a setter changes that record at once (so a script that
// reads back what it just set sees it) and sends the change to the page,
// and the page's next report brings the record up to date with what the
// player did meanwhile.
//
// Made per session (`createPageViewRegistry`), because the changes leave
// through the engine's worker.

import type { OutputBufferView as BufferView } from "../../api/core.ts";
import type { ByteString } from "../../api/model.ts";
import { openableUrl } from "../../../protocol/openable.ts";
import type { Effect, OutputPoint } from "../../../protocol/session.ts";
import { bytes } from "../bytes.ts";
import { bool, ctx, done, E, num, type Registry, str, toLong } from "./common.ts";

/** A selection in the output as MUSHclient's view keeps it: physical line indexes and columns from 0. */
export interface ViewSelection {
  readonly startLine: number;
  readonly startColumn: number;
  readonly endLine: number;
  readonly endColumn: number;
}

/** A range of the input line's bytes, from 0 (end exclusive). */
export interface LineSelection {
  readonly start: number;
  readonly end: number;
  /** The caret is at the start (true) or at the end. */
  readonly backward: boolean;
}

/** The selection's active end, where the caret is. */
export function caretOf(sel: LineSelection): number {
  return sel.backward ? sel.start : sel.end;
}

/**
 * What the engine knows of the page's output view and input line, kept
 * between the page's reports. Each field starts as MUSHclient's own does
 * when a world opens.
 */
export class PageMirror {
  /** `m_strStatusMessage`: the status line's text, "Ready" until something sets it. */
  statusText: ByteString = "Ready";
  /** The output view is paused (MUSHclient's `m_freeze`). */
  frozen = false;
  /**
   * The scroll position `SetScroll` moved the view to, in MUSHclient's
   * pixels, until the page reports where it scrolled to; null otherwise.
   */
  scrollSet: number | null = null;
  /** `m_bScrollBarWanted`: whether the output's scroll bar is shown. */
  scrollBarWanted = true;
  /** The output's selection, or null when nothing is selected. */
  selection: ViewSelection | null = null;
  /** The input line's text (the world's bytes). */
  commandText: ByteString = "";
  /** The input line's selection; equal ends are the caret. */
  commandSelection: LineSelection = { start: 0, end: 0, backward: false };
  /** The input line has the keyboard. */
  commandFocused = false;
  /** The input line's history, oldest first. */
  history: ByteString[] = [];
  /** The width `SetCommandWindowWidth` set (`m_iCommandWindowWidth`), 0 for none. */
  commandWidth = 0;
  /** `SetCommandWindowAutoResizeSuppressed`. */
  autoResizeSuppressed = false;
}

/** The cursors `SetCursor` takes: -1 (none) to 12 (help). */
const CURSOR_MIN = -1;
const CURSOR_MAX = 12;

/**
 * The physical line and column (both from 0) of a place on the page: the
 * page names a logical line by its id and a byte offset into its whole
 * text, which the engine's buffer holds as one or more physical lines. Null
 * when the line has left the buffer.
 */
export function physicalPoint(
  buffer: BufferView,
  point: OutputPoint,
): { line: number; column: number } | null {
  const count = buffer.count();
  let first = -1;
  for (let n = count; n >= 1; n--) {
    const l = buffer.line(n);
    if (l === undefined) continue;
    if (l.id === point.line) first = n;
    else if (first !== -1) break;
    else if (l.id < point.line) return null;
  }
  if (first === -1) return null;
  let left = Math.max(0, point.offset);
  for (let n = first; n <= count; n++) {
    const l = buffer.line(n);
    if (l === undefined || l.id !== point.line) {
      const last = buffer.line(n - 1);
      return { line: n - 2, column: last === undefined ? 0 : last.text.length };
    }
    if (left <= l.text.length) {
      // A place at the very end of a piece belongs to the next piece's start
      // when there is one, as the view draws it there.
      const next = buffer.line(n + 1);
      if (left === l.text.length && next !== undefined && next.id === point.line) {
        left -= l.text.length;
        continue;
      }
      return { line: n - 1, column: left };
    }
    left -= l.text.length;
  }
  const last = buffer.line(count);
  return { line: count - 1, column: last === undefined ? 0 : last.text.length };
}

/** The page's place for a physical line and column (both from 0); null when out of range. */
export function pagePoint(buffer: BufferView, line: number, column: number): OutputPoint | null {
  const l = buffer.line(line + 1);
  if (l === undefined) return null;
  let offset = Math.max(0, Math.min(column, l.text.length));
  for (let n = line; n >= 1; n--) {
    const before = buffer.line(n);
    if (before === undefined || before.id !== l.id) break;
    offset += before.text.length;
  }
  return { line: l.id, offset };
}

/**
 * A selection as MUSHclient's `GetSelection*` read it: the columns are
 * limited to their lines' lengths, and an empty or reversed selection is
 * none (each function then returns 0).
 */
function readSelection(buffer: BufferView, sel: ViewSelection | null): ViewSelection | null {
  if (sel === null || buffer.count() === 0) return null;
  const start = buffer.line(sel.startLine + 1);
  const end = buffer.line(sel.endLine + 1);
  if (start === undefined || end === undefined) return null;
  const startColumn = Math.min(sel.startColumn, start.text.length);
  const endColumn = Math.min(sel.endColumn, end.text.length);
  const some =
    sel.endLine > sel.startLine || (sel.endLine === sel.startLine && endColumn > startColumn);
  return some ? { ...sel, startColumn, endColumn } : null;
}

/** What the page-view functions need from the worker. */
export interface PageViewDeps {
  readonly mirror: PageMirror;
  /** Sends an effect to the page. */
  post(effect: Effect): void;
  /**
   * The view's scroll arithmetic: where it is now (`GetInfo (296)`), and the
   * last position (`SetScroll`'s limit). Null before the page reports its size.
   */
  scroll?(): { readonly position: number | null; readonly highest: number } | null;
}

/** The functions of `createPageViewRegistry`, by the name a script sees. */
export const PAGE_VIEW_FUNCTIONS: readonly string[] = [
  "SetCursor",
  "SetScroll",
  "Pause",
  "SetSelection",
  "GetSelectionStartLine",
  "GetSelectionEndLine",
  "GetSelectionStartColumn",
  "GetSelectionEndColumn",
  "OpenBrowser",
];

/** The functions that act on the page's output view, made for one session. */
export function createPageViewRegistry(deps: PageViewDeps): {
  readonly owner: string;
  readonly functions: Registry;
} {
  const m = deps.mirror;
  return {
    owner: "ui",
    functions: {
      // CMUSHclientDoc::SetCursor: Windows' cursor for each number, set at once.
      "world.SetCursor": done((_c, a) => {
        const cursor = toLong(num(a[0]));
        if (cursor < CURSOR_MIN || cursor > CURSOR_MAX) return E.BadParameter;
        deps.post({ effect: "cursor", cursor });
        return E.OK;
      }),
      // CMUSHclientDoc::SetScroll: -1 scrolls to the end, -2 leaves the
      // position, anything else is kept between 0 and the last position; the
      // scroll bar is shown or hidden. Always eOK. The view moves as
      // CMUSHView::ScrollToPosition moves it: with `auto_pause` on, the view
      // is paused when it is left short of the end and runs on at the end
      // (with `keep_pause_at_bottom` on, it is only ever paused here). The
      // page is sent the end itself (-1) for the last position, since its
      // own pixels need not add up to MUSHclient's.
      "world.SetScroll": done((c, a) => {
        const asked = toLong(num(a[0]));
        const visible = bool(a[1]);
        m.scrollBarWanted = visible;
        const view = asked === -2 ? null : (deps.scroll?.() ?? null);
        if (view === null) {
          deps.post({ effect: "outputView", action: { op: "scroll", position: asked, visible } });
          return E.OK;
        }
        let y = asked === -1 ? view.highest : asked;
        if (y > view.highest) y = view.highest;
        if (y < 0) y = 0;
        if (y === view.position) {
          deps.post({ effect: "outputView", action: { op: "scroll", position: -2, visible } });
          return E.OK;
        }
        m.scrollSet = y;
        const options = ctx(c).s.core.model.options;
        if (options.getNumber("auto_pause") === 1) {
          const short = y < view.highest;
          m.frozen = options.getNumber("keep_pause_at_bottom") === 1 ? m.frozen || short : short;
        }
        const position = y >= view.highest ? -1 : y;
        deps.post({ effect: "outputView", action: { op: "scroll", position, visible } });
        return E.OK;
      }),
      // CMUSHclientDoc::Pause: every output view paused or not (default: paused).
      "world.Pause": done((_c, a) => {
        const paused = bool(a[0]);
        m.frozen = paused;
        deps.post({ effect: "outputView", action: { op: "pause", paused } });
        return undefined;
      }),
      // CMUSHclientDoc::SetSelection: line numbers and columns from 1, kept
      // as given (from 0); the page is sent the lines and offsets they name.
      "world.SetSelection": done((c, a) => {
        const { s } = ctx(c);
        const sel: ViewSelection = {
          startLine: toLong(num(a[0])) - 1,
          endLine: toLong(num(a[1])) - 1,
          startColumn: toLong(num(a[2])) - 1,
          endColumn: toLong(num(a[3])) - 1,
        };
        m.selection = sel;
        const buffer = s.core.buffer;
        const start = pagePoint(buffer, sel.startLine, sel.startColumn);
        const end = pagePoint(buffer, sel.endLine, sel.endColumn);
        if (start !== null && end !== null) {
          deps.post({ effect: "outputView", action: { op: "select", start, end } });
        }
        return undefined;
      }),
      "world.GetSelectionStartLine": done((c) => {
        const sel = readSelection(ctx(c).s.core.buffer, m.selection);
        return sel === null ? 0 : sel.startLine + 1;
      }),
      "world.GetSelectionEndLine": done((c) => {
        const sel = readSelection(ctx(c).s.core.buffer, m.selection);
        return sel === null ? 0 : sel.endLine + 1;
      }),
      "world.GetSelectionStartColumn": done((c) => {
        const sel = readSelection(ctx(c).s.core.buffer, m.selection);
        return sel === null ? 0 : sel.startColumn + 1;
      }),
      "world.GetSelectionEndColumn": done((c) => {
        const sel = readSelection(ctx(c).s.core.buffer, m.selection);
        return sel === null ? 0 : sel.endColumn + 1;
      }),
      // CMUSHclientDoc::OpenBrowser: only web and mail addresses, so a
      // script cannot slip in anything else. Whether the browser then opens
      // it is the page's to say; the script is told eOK, as MUSHclient's is
      // once the shell has taken it.
      "world.OpenBrowser": done((_c, a) => {
        const url = str(a[0]);
        if (url === "") return E.BadParameter;
        if (!openableUrl(url)) return E.BadParameter;
        deps.post({ effect: "openUrl", url: bytes(url) });
        return E.OK;
      }),
    },
  };
}
