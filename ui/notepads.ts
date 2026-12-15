// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The page's notepads, as state and rules, with nothing about how they are
// shown: which notepads there are and which is in front, each one's text,
// colours, font, read-only flag, changed flag, saved path and window place,
// and what the player's typing, saving and closing send to the engine. A
// presentation (dom-notepads.ts shows them as tabs of a docked panel) reads
// this, draws what `takeWork` gives it, and reports the player's actions.
//
// The engine owns the text; this is the page's copy. What a script writes
// arrives as `create`, `append` and `replace`; what the player types goes
// back as an edit in bytes, at most once a frame per notepad, and before
// anything the engine sends about that notepad is applied, so that the two
// never cross: an edit is made on the revision the page has, an append never
// moves text before it, and the engine drops an edit made on text a script
// has since replaced (the page drops it too, as the replacement overwrites
// the text box).
//
// Line endings: a notepad holds them as written (CR LF, or a lone LF or CR
// from a script). A browser's text box shows each as one line break and
// gives LF for each, so positions in the box are mapped to the text kept
// here, and a line break the player types is sent as CR LF, as a Windows edit
// control inserts it.
//
// Bytes: the text is decoded with the world's encoding when it arrives. When
// it decodes and encodes back to the same bytes (always so for Windows-1252;
// for UTF-8 when it is valid UTF-8), an edit is sent as the bytes changed;
// otherwise the player's edit sends the whole text, as it now reads.

import type { Encoding, Rgb } from "../protocol/envelope.ts";
import { PROTOCOL_VERSION } from "../protocol/envelope.ts";
import type { PageToEngine } from "../protocol/messages.ts";
import type { NotepadChange, NotepadPlace, NotepadProperties } from "../protocol/notepads.ts";
import { decodeBytes, encodeText } from "./text.ts";

/** A notepad's properties, decoded for the page. */
export interface NotepadLook {
  readonly readOnly: boolean;
  readonly modified: boolean;
  /** The full path it was last saved under, or null. */
  readonly path: string | null;
  readonly textColour: Rgb;
  readonly backColour: Rgb;
  readonly font: {
    readonly name: string;
    readonly size: number;
    readonly weight: number;
    readonly italic: boolean;
    readonly underline: boolean;
    readonly strikeout: boolean;
  };
  readonly place: NotepadPlace;
  readonly asksToSave: boolean;
  /** Made by the world open now. */
  readonly related: boolean;
}

/** One notepad as the page keeps it. */
export interface PageNotepad {
  readonly id: number;
  readonly title: string;
  /** The encoding its text was decoded with (the world's when it was made). */
  readonly encoding: Encoding;
  /** The text as the engine holds it, decoded, line endings as written. */
  text: string;
  look: NotepadLook;
  /** The last save the page heard of: where, or why not. */
  saved: { readonly path: string | null; readonly problem: string | null } | null;
}

/** What a presentation hears. */
export type NotepadEvent =
  | { readonly kind: "added"; readonly id: number }
  | { readonly kind: "removed"; readonly id: number }
  /** Its look changed (properties). */
  | { readonly kind: "look"; readonly id: number }
  /** Its text box has work waiting (`takeWork`): draw it in the next frame. */
  | { readonly kind: "text"; readonly id: number }
  /** The notepad in front changed; `focus`: the keyboard goes to it (`ActivateNotepad`). */
  | { readonly kind: "front"; readonly id: number | null; readonly focus: boolean }
  | { readonly kind: "saved"; readonly id: number };

/**
 * What a text box must do to show the text: put `value` in it whole, or add
 * `append` at its end; then put the caret at the start or the end (scrolled
 * into view), as the edit control's selection is left by what the script did.
 */
export type BoxWork =
  | { readonly kind: "set"; readonly value: string; readonly caret: "start" | "end" }
  | { readonly kind: "append"; readonly text: string };

/** What closing a notepad needs first, as MUSHclient's `SaveModified` decides. */
export type CloseStep =
  | { readonly kind: "close" }
  /** Ask "Save changes to <name>?" with Yes, No and Cancel. */
  | { readonly kind: "ask"; readonly name: string };

/** What the notepads need from the page. */
export interface NotepadsDeps {
  post(message: PageToEngine): void;
  /** The open world's encoding. */
  encoding(): Encoding;
  /** Runs a callback before the next drawn frame. */
  frame(run: () => void): void;
}

interface Entry {
  readonly pad: PageNotepad;
  /** The engine's revision the page has applied. */
  revision: number;
  /** The engine's length of the text in bytes. */
  bytes: number;
  /** The text decodes and encodes back to the engine's bytes. */
  exact: boolean;
  /** What the text box holds, as last drawn (LF line breaks), without the player's unsent typing. */
  box: string;
  /** Work waiting for the box. */
  set: "start" | "end" | null;
  append: string;
  /** The box's current value, from the presentation; null while none is shown. */
  read: (() => string) | null;
  /** The player typed since the last edit was sent. */
  typed: boolean;
}

/** Every line ending as one LF, as a browser's text box holds text. */
export function boxText(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

/** The index in `text` of the place `boxPos` LF-counted characters in. */
export function textIndex(text: string, boxPos: number): number {
  let shown = 0;
  let i = 0;
  while (shown < boxPos && i < text.length) {
    i += text[i] === "\r" && text[i + 1] === "\n" ? 2 : 1;
    shown++;
  }
  return i;
}

/** How many bytes `text` is in `encoding` (as `encodeText` writes it). */
export function byteLength(text: string, encoding: Encoding): number {
  if (encoding === "windows-1252") {
    let n = 0;
    for (const _ of text) n++;
    return n;
  }
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
      const d = text.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        n += 4;
        i++;
      } else n += 3;
    } else n += 3;
  }
  return n;
}

const strict = new TextDecoder("utf-8", { fatal: true });

/** Whether bytes decode and encode back unchanged. */
function roundTrips(bytes: Uint8Array, encoding: Encoding): boolean {
  if (encoding === "windows-1252") return true;
  try {
    strict.decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/** The characters MUSHclient takes out of or changes in a title to make it a file name. */
export function fileTitle(title: string): string {
  return title.replace(/[ #%;]/g, "").replace(/[/\\:]/g, "-");
}

function lookOf(p: NotepadProperties, encoding: Encoding): NotepadLook {
  return {
    readOnly: p.readOnly,
    modified: p.modified,
    path: p.path === null ? null : decodeBytes(p.path, encoding),
    textColour: p.textColour,
    backColour: p.backColour,
    font: {
      name: decodeBytes(p.font.name, encoding),
      size: p.font.size,
      weight: p.font.weight,
      italic: p.font.italic,
      underline: p.font.underline,
      strikeout: p.font.strikeout,
    },
    place: p.place,
    asksToSave: p.asksToSave,
    related: p.related,
  };
}

export class Notepads {
  readonly #deps: NotepadsDeps;
  readonly #entries: Entry[] = [];
  readonly #listeners = new Set<(e: NotepadEvent) => void>();
  #front: number | null = null;
  #flushQueued = false;

  constructor(deps: NotepadsDeps) {
    this.#deps = deps;
  }

  /** The notepads, oldest first. */
  get pads(): readonly PageNotepad[] {
    return this.#entries.map((e) => e.pad);
  }

  /** The notepad in front, or null when there is none. */
  get front(): number | null {
    return this.#front;
  }

  pad(id: number): PageNotepad | undefined {
    return this.#entry(id)?.pad;
  }

  listen(listener: (e: NotepadEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #emit(e: NotepadEvent): void {
    for (const l of this.#listeners) l(e);
  }

  #entry(id: number): Entry | undefined {
    return this.#entries.find((e) => e.pad.id === id);
  }

  // --- from the engine ---------------------------------------------------------

  /** Changes from the engine, in order. */
  receive(changes: readonly NotepadChange[]): void {
    for (const c of changes) {
      // The player's typing goes first, so it is made on the text it was typed into.
      this.#send(c.id);
      this.#apply(c);
    }
  }

  #apply(c: NotepadChange): void {
    switch (c.op) {
      case "create": {
        if (this.#entry(c.id) !== undefined) return;
        const encoding = this.#deps.encoding();
        const text = decodeBytes(c.text, encoding);
        const e: Entry = {
          pad: {
            id: c.id,
            title: decodeBytes(c.title, encoding),
            encoding,
            text,
            look: lookOf(c.properties, encoding),
            saved: null,
          },
          revision: 1,
          bytes: c.text.length,
          exact: roundTrips(c.text, encoding),
          box: "",
          set: "start",
          append: "",
          read: null,
          typed: false,
        };
        this.#entries.push(e);
        this.#emit({ kind: "added", id: c.id });
        this.#emit({ kind: "text", id: c.id });
        if (c.front || this.#front === null) this.#bringToFront(c.id, false);
        return;
      }
      case "append": {
        const e = this.#entry(c.id);
        if (e === undefined) return;
        const more = decodeBytes(c.text, e.pad.encoding);
        // A CR the text ended with and an LF that begins this are one line break.
        const joins = e.pad.text.endsWith("\r") && more.startsWith("\n");
        e.pad.text += more;
        // Appended through the edit control's selection: the caret ends at the end.
        if (e.set !== null) e.set = "end";
        else e.append += boxText(joins ? more.slice(1) : more);
        e.exact = e.exact && roundTrips(c.text, e.pad.encoding);
        e.bytes += c.text.length;
        e.revision = c.revision;
        this.#emit({ kind: "text", id: c.id });
        return;
      }
      case "replace": {
        const e = this.#entry(c.id);
        if (e === undefined) return;
        e.pad.text = decodeBytes(c.text, e.pad.encoding);
        e.exact = roundTrips(c.text, e.pad.encoding);
        e.bytes = c.text.length;
        e.revision = c.revision;
        e.set = "end";
        e.append = "";
        this.#emit({ kind: "text", id: c.id });
        return;
      }
      case "properties": {
        const e = this.#entry(c.id);
        if (e === undefined) return;
        e.pad.look = lookOf(c.properties, e.pad.encoding);
        this.#emit({ kind: "look", id: c.id });
        return;
      }
      case "activate":
        if (this.#entry(c.id) !== undefined) this.#bringToFront(c.id, c.focus);
        return;
      case "close": {
        const i = this.#entries.findIndex((e) => e.pad.id === c.id);
        if (i < 0) return;
        this.#entries.splice(i, 1);
        this.#emit({ kind: "removed", id: c.id });
        if (this.#front === c.id) {
          const next = this.#entries[i] ?? this.#entries[i - 1];
          this.#bringToFront(next === undefined ? null : next.pad.id, false);
        }
        return;
      }
      case "saved": {
        const e = this.#entry(c.id);
        if (e === undefined) return;
        e.pad.saved = {
          path: c.path === null ? null : decodeBytes(c.path, e.pad.encoding),
          problem: c.problem,
        };
        this.#emit({ kind: "saved", id: c.id });
        return;
      }
    }
  }

  #bringToFront(id: number | null, focus: boolean): void {
    this.#front = id;
    this.#emit({ kind: "front", id, focus });
  }

  // --- the text box ------------------------------------------------------------

  /** The presentation shows a box for this notepad: `read` gives its value. */
  attach(id: number, read: (() => string) | null): void {
    const e = this.#entry(id);
    if (e !== undefined) e.read = read;
  }

  /**
   * What the box must do now to show the text, or null; the box is taken to
   * have done it. Draw it before the player can type again (in the frame).
   */
  takeWork(id: number): BoxWork | null {
    const e = this.#entry(id);
    if (e === undefined) return null;
    if (e.set !== null) {
      const caret = e.set;
      e.set = null;
      e.append = "";
      e.box = boxText(e.pad.text);
      return { kind: "set", value: e.box, caret };
    }
    if (e.append === "") return null;
    const text = e.append;
    e.append = "";
    e.box += text;
    return { kind: "append", text };
  }

  /** The player changed the box's text: sent with the next frame (or sooner, before the engine's next change). */
  typed(id: number): void {
    const e = this.#entry(id);
    if (e === undefined) return;
    e.typed = true;
    if (!e.pad.look.modified) {
      e.pad.look = { ...e.pad.look, modified: true };
      this.#emit({ kind: "look", id });
    }
    if (this.#flushQueued) return;
    this.#flushQueued = true;
    this.#deps.frame(() => {
      this.#flushQueued = false;
      for (const x of this.#entries) this.#send(x.pad.id);
    });
  }

  /**
   * Sends what the player has typed in any notepad now: the page calls this
   * before it sends the engine anything else, so a command typed after
   * editing a notepad finds the edit there, as it would in MUSHclient.
   */
  sendTyping(): void {
    for (const x of this.#entries) this.#send(x.pad.id);
  }

  /** Sends the player's typing in one notepad, if any, as one edit. */
  #send(id: number): void {
    const e = this.#entry(id);
    if (e === undefined || !e.typed) return;
    e.typed = false;
    // The box will be overwritten by a replacement waiting to be drawn: what
    // was typed is lost, as the engine drops an edit on replaced text.
    if (e.set !== null || e.read === null) return;
    const value = e.read();
    const old = e.box;
    if (value === old) return;
    let start = 0;
    const most = Math.min(value.length, old.length);
    while (start < most && value.charCodeAt(start) === old.charCodeAt(start)) start++;
    let tail = 0;
    while (
      tail < most - start &&
      value.charCodeAt(value.length - 1 - tail) === old.charCodeAt(old.length - 1 - tail)
    )
      tail++;
    // In the kept text: from `from` to `to` becomes what was typed, with CR LF line breaks.
    const text = e.pad.text;
    const from = textIndex(text, start);
    const to = textIndex(text, old.length - tail);
    const typed = value.slice(start, value.length - tail).replace(/\n/g, "\r\n");
    const next = text.slice(0, from) + typed + text.slice(to);
    const enc = e.pad.encoding;
    let edit: { start: number; end: number; data: Uint8Array };
    if (e.exact) {
      const startByte = byteLength(text.slice(0, from), enc);
      edit = {
        start: startByte,
        end: startByte + byteLength(text.slice(from, to), enc),
        data: encodeText(typed, enc),
      };
      e.bytes += edit.data.length - (edit.end - edit.start);
    } else {
      edit = { start: 0, end: e.bytes, data: encodeText(next, enc) };
      e.bytes = edit.data.length;
      e.exact = true;
    }
    e.pad.text = next;
    e.box = value;
    this.#deps.post({
      version: PROTOCOL_VERSION,
      kind: "notepadAction",
      action: {
        op: "edit",
        id,
        revision: e.revision,
        start: edit.start,
        end: edit.end,
        text: edit.data,
      },
    });
  }

  // --- the player's choices ------------------------------------------------------

  /** The player brought a notepad to the front (chose its tab). */
  choose(id: number): void {
    if (this.#entry(id) !== undefined && this.#front !== id) this.#bringToFront(id, false);
  }

  /** The file name a save dialog offers. */
  saveName(id: number): string {
    const p = this.pad(id);
    if (p === undefined) return "";
    if (p.look.path !== null) return p.look.path.slice(p.look.path.lastIndexOf("\\") + 1);
    return fileTitle(p.title);
  }

  /**
   * What closing needs (`CTextDocument::SaveModified`): a notepad with no
   * text, no changes, or one whose save method or kind does not ask closes
   * at once; otherwise the player is asked.
   */
  closeStep(id: number): CloseStep {
    const e = this.#entry(id);
    if (e === undefined) return { kind: "close" };
    this.#send(id);
    const p = e.pad;
    if (p.text === "" || !p.look.modified || !p.look.asksToSave) return { kind: "close" };
    return { kind: "ask", name: this.saveName(id) };
  }

  /** Closes it, saving it first under `saveAs` (a path, relative or full) unless null. */
  close(id: number, saveAs: string | null): void {
    const e = this.#entry(id);
    if (e === undefined) return;
    this.#send(id);
    this.#deps.post({
      version: PROTOCOL_VERSION,
      kind: "notepadAction",
      action: {
        op: "close",
        id,
        save: saveAs === null ? null : encodeText(saveAs, e.pad.encoding),
      },
    });
  }

  /** Saves it under `path`, which becomes its path. */
  save(id: number, path: string): void {
    const e = this.#entry(id);
    if (e === undefined) return;
    this.#send(id);
    this.#deps.post({
      version: PROTOCOL_VERSION,
      kind: "notepadAction",
      action: { op: "save", id, path: encodeText(path, e.pad.encoding) },
    });
  }
}
