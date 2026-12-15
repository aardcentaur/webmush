// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The engine's notepads: one set for the whole engine, as MUSHclient's
// notepad windows belong to the program and outlive the world that made
// them. Each remembers the world that made it (a number given each time a
// world opens, kept through a restart of the module), which is the only
// world whose scripts find it by title.
//
// The engine holds each notepad's text (bytes, as written) and settings, so
// scripts read them at once; the page is sent what changed, batched once per
// turn of the event loop (several appends to one notepad as one), and sends
// back what the player typed, saved and closed. Nothing is kept across page
// loads: MUSHclient does not keep its notepads either.
//
// Limits: a script's append or replace makes a notepad hold at most
// `NOTEPAD_TEXT_LIMIT` bytes, the limit MFC's edit view gives its edit control,
// cutting what does not fit, as the control cuts a replaced selection. Text a
// notepad is made with is not limited (Windows sets it whole), nor is what
// the page reports the player typed (the page applies the limit to typing).

import type { Storage } from "./api/storage.ts";
import type { ByteString } from "./api/model.ts";
import type {
  NotepadAction,
  NotepadChange,
  NotepadFont,
  NotepadMessage,
  NotepadPlace,
  NotepadProperties,
} from "../protocol/notepads.ts";
import { NOTEPAD_TEXT_LIMIT } from "../protocol/notepads.ts";
import { PROTOCOL_VERSION } from "../protocol/envelope.ts";
import type {
  NotepadBook,
  NotepadFontChange,
  NotepadKind,
  NotepadLook,
} from "./script/functions/notepads.ts";
import { bytes, text } from "./script/bytes.ts";
import { isError, plainReason } from "./storage/errors.ts";

/** Windows' font weights. */
const FW_NORMAL = 400;
const FW_BOLD = 700;

interface Notepad {
  readonly id: number;
  /** The world that made it. */
  readonly world: number;
  readonly title: ByteString;
  readonly kind: NotepadKind;
  text: ByteString;
  /** 1 when made, one more for each append or replace sent to the page. */
  revision: number;
  /** The revision of the last replace: the player's edits made before it are dropped. */
  replaced: number;
  modified: boolean;
  readOnly: boolean;
  saveMethod: 0 | 1 | 2;
  path: ByteString | null;
  textColour: number;
  backColour: number;
  font: {
    name: ByteString;
    size: number;
    weight: number;
    italic: boolean;
    underline: boolean;
    strikeout: boolean;
    charset: number;
  };
  place: NotepadPlace;
}

/** What the engine's notepads need from the worker. */
export interface NotepadStoreDeps {
  post(message: NotepadMessage): void;
  /** Runs `run` after the current turn of the event loop. */
  later(run: () => void): void;
  /** The store, for saving; null before it starts. */
  storage(): Storage | null;
  /** Where a notepad is said to be before a script moves it. */
  defaultPlace(): NotepadPlace;
  log(level: "debug" | "info" | "warning" | "error", text: string): void;
  /** The number of the open world (`worldOf` its key), or null. */
  openWorld(): number | null;
}

/** A change waiting to be sent; text as a byte string until then. */
type Waiting =
  | { op: "create"; id: number; text: ByteString; front: boolean }
  | { op: "append" | "replace"; id: number; revision: number; text: ByteString }
  | { op: "activate"; id: number; focus: boolean }
  | { op: "close"; id: number }
  | { op: "saved"; id: number; path: ByteString | null; problem: string | null };

/** ASCII letters folded, as MFC's `CompareNoCase` compares in the C locale. */
const fold = (s: ByteString): string => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

/** The characters MUSHclient takes out of or changes in a title to make it a file name. */
function fileTitle(title: ByteString): ByteString {
  return title.replace(/[ #%;]/g, "").replace(/[/\\:]/g, "-");
}

export class NotepadStore implements NotepadBook {
  readonly #deps: NotepadStoreDeps;
  readonly #pads: Notepad[] = [];
  #nextId = 1;
  #nextWorld = 1;
  readonly #worlds = new WeakMap<object, number>();
  #waiting: Waiting[] = [];
  readonly #propsChanged = new Set<number>();
  #queued = false;
  /** The open world as the notepads' `related` last said. */
  #told: number | null = null;

  constructor(deps: NotepadStoreDeps) {
    this.#deps = deps;
  }

  /** The number of a world, by whatever the worker keeps for one opening of it. */
  worldOf(key: object): number {
    let n = this.#worlds.get(key);
    if (n === undefined) {
      n = this.#nextWorld++;
      this.#worlds.set(key, n);
    }
    return n;
  }

  /** How many notepads there are (for tests and the log). */
  get count(): number {
    return this.#pads.length;
  }

  #pad(id: number): Notepad {
    const p = this.#pads.find((n) => n.id === id);
    if (p === undefined) throw new Error(`no notepad ${id}`);
    return p;
  }

  // --- what the page is told -------------------------------------------------

  #queue(): void {
    if (this.#queued) return;
    this.#queued = true;
    this.#deps.later(() => this.flush());
  }

  #push(w: Waiting): void {
    const last = this.#waiting[this.#waiting.length - 1];
    if (
      w.op === "append" &&
      last !== undefined &&
      last.id === w.id &&
      (last.op === "append" || last.op === "replace")
    ) {
      last.text += w.text;
      last.revision = w.revision;
    } else {
      this.#waiting.push(w);
    }
    this.#queue();
  }

  #changed(p: Notepad): void {
    this.#propsChanged.add(p.id);
    this.#queue();
  }

  #properties(p: Notepad): NotepadProperties {
    const font: NotepadFont = {
      name: bytes(p.font.name),
      size: p.font.size,
      weight: p.font.weight,
      italic: p.font.italic,
      underline: p.font.underline,
      strikeout: p.font.strikeout,
      charset: p.font.charset,
    };
    return {
      readOnly: p.readOnly,
      modified: p.modified,
      path: p.path === null ? null : bytes(p.path),
      textColour: p.textColour,
      backColour: p.backColour,
      font,
      place: { ...p.place },
      asksToSave: asksToSave(p),
      // One no world made (`utils.appendtonotepad`'s, world 0) never loses its world.
      related: p.world === 0 || p.world === this.#deps.openWorld(),
    };
  }

  /** Sends what is waiting, in order, then the properties that changed. */
  flush(): void {
    this.#queued = false;
    if (this.#waiting.length === 0 && this.#propsChanged.size === 0) return;
    const changes: NotepadChange[] = [];
    const made = new Set<number>();
    for (const w of this.#waiting) {
      switch (w.op) {
        case "create": {
          const p = this.#pads.find((n) => n.id === w.id);
          if (p === undefined) break;
          made.add(w.id);
          changes.push({
            op: "create",
            id: w.id,
            title: bytes(p.title),
            text: bytes(w.text),
            properties: this.#properties(p),
            front: w.front,
          });
          break;
        }
        case "append":
        case "replace":
          changes.push({ op: w.op, id: w.id, revision: w.revision, text: bytes(w.text) });
          break;
        case "saved":
          changes.push({
            op: "saved",
            id: w.id,
            path: w.path === null ? null : bytes(w.path),
            problem: w.problem,
          });
          break;
        default:
          changes.push(w);
      }
    }
    for (const id of this.#propsChanged) {
      const p = this.#pads.find((n) => n.id === id);
      if (p !== undefined && !made.has(id)) {
        changes.push({ op: "properties", id, properties: this.#properties(p) });
      }
    }
    this.#waiting = [];
    this.#propsChanged.clear();
    if (changes.length > 0) {
      this.#deps.post({ version: PROTOCOL_VERSION, kind: "notepad", changes });
    }
  }

  /**
   * The open world changed (opened, closed, another opened): each notepad's
   * `related` is told again where it changed.
   */
  worldChanged(): void {
    const now = this.#deps.openWorld();
    if (now === this.#told) return;
    const before = this.#told;
    this.#told = now;
    for (const p of this.#pads) {
      if (p.world === before || p.world === now) this.#changed(p);
    }
  }

  // --- the world functions' view ---------------------------------------------

  find(world: number, title: ByteString): number | null {
    const want = fold(title);
    const p = this.#pads.find((n) => n.world === world && fold(n.title) === want);
    return p === undefined ? null : p.id;
  }

  create(
    world: number,
    title: ByteString,
    text: ByteString,
    kind: NotepadKind,
    look: NotepadLook,
    front: boolean,
  ): number {
    const p: Notepad = {
      id: this.#nextId++,
      world,
      title,
      kind,
      text,
      revision: 1,
      replaced: 1,
      // Made with text, a notepad is "modified" (CreateTextWindow); empty, it is not.
      modified: text.length > 0,
      readOnly: false,
      saveMethod: 0,
      path: null,
      textColour: look.textColour,
      backColour: look.backColour,
      font: {
        name: look.fontName,
        size: look.fontSize,
        weight: look.fontWeight,
        italic: false,
        underline: false,
        strikeout: false,
        charset: 0,
      },
      place: this.#deps.defaultPlace(),
    };
    this.worldChanged();
    this.#pads.push(p);
    this.#push({ op: "create", id: p.id, text, front });
    return p.id;
  }

  append(id: number, more: ByteString, replace: boolean): void {
    const p = this.#pad(id);
    if (replace) {
      const next = more.slice(0, NOTEPAD_TEXT_LIMIT);
      const changed = next !== "" || p.text !== "";
      p.text = next;
      p.revision++;
      p.replaced = p.revision;
      this.#push({ op: "replace", id, revision: p.revision, text: next });
      if (changed && !p.modified) {
        p.modified = true;
        this.#changed(p);
      }
      return;
    }
    const room = Math.max(0, NOTEPAD_TEXT_LIMIT - p.text.length);
    const added = more.slice(0, room);
    if (added === "") return;
    p.text += added;
    p.revision++;
    this.#push({ op: "append", id, revision: p.revision, text: added });
    if (!p.modified) {
      p.modified = true;
      this.#changed(p);
    }
  }

  activate(id: number): void {
    this.#pad(id);
    this.#push({ op: "activate", id, focus: true });
  }

  text(id: number): ByteString {
    return this.#pad(id).text;
  }

  titles(world: number | null): ByteString[] {
    return this.#pads.filter((p) => world === null || p.world === world).map((p) => p.title);
  }

  place(id: number): NotepadPlace {
    return { ...this.#pad(id).place };
  }

  move(id: number, place: NotepadPlace): void {
    const p = this.#pad(id);
    p.place = { ...place };
    this.#changed(p);
  }

  colours(id: number, fore: number | null, back: number | null): void {
    const p = this.#pad(id);
    if (fore !== null) p.textColour = fore;
    if (back !== null) p.backColour = back;
    this.#changed(p);
  }

  font(id: number, c: NotepadFontChange): void {
    const p = this.#pad(id);
    if (c.name !== null) p.font.name = c.name;
    if (c.size !== null) p.font.size = c.size;
    p.font.weight = c.bold ? FW_BOLD : FW_NORMAL;
    p.font.italic = c.italic;
    p.font.underline = c.underline;
    p.font.strikeout = c.strikeout;
    p.font.charset = c.charset;
    this.#changed(p);
  }

  readOnly(id: number, on: boolean): void {
    const p = this.#pad(id);
    p.readOnly = on;
    this.#changed(p);
  }

  saveMethod(id: number, method: 0 | 1 | 2): void {
    const p = this.#pad(id);
    p.saveMethod = method;
    this.#changed(p);
  }

  saveQuestion(id: number): ByteString | null {
    const p = this.#pad(id);
    if (p.text === "" || !asksToSave(p) || !p.modified) return null;
    return this.saveName(id);
  }

  path(id: number): ByteString | null {
    return this.#pad(id).path;
  }

  saveName(id: number): ByteString {
    const p = this.#pad(id);
    if (p.path !== null) return p.path.slice(p.path.lastIndexOf("\\") + 1);
    return fileTitle(p.title);
  }

  save(id: number, file: ByteString, replace: boolean): boolean {
    return this.#save(this.#pad(id), file, replace, false);
  }

  /** Writes the text; a failure (and, when the player asked, a success) is told to the page. */
  #save(p: Notepad, file: ByteString, replace: boolean, player: boolean): boolean {
    const storage = this.#deps.storage();
    const fail = (problem: string): false => {
      this.#deps.log("warning", `notepad "${p.title}" not saved to ${file}: ${problem}`);
      this.#push({ op: "saved", id: p.id, path: file, problem });
      return false;
    };
    if (storage === null) return fail("There is no storage to save it in.");
    const full = storage.fullPath(file);
    if (isError(full)) return fail(plainReason(full, file));
    const written = storage.writeFile(file, bytes(p.text));
    if (isError(written)) return fail(plainReason(written, file));
    // CDocument::OnSaveDocument marks it unchanged; a "save as" also makes
    // the file its path.
    p.modified = false;
    if (replace) p.path = full;
    this.#changed(p);
    if (player) this.#push({ op: "saved", id: p.id, path: full, problem: null });
    return true;
  }

  close(id: number): void {
    const i = this.#pads.findIndex((n) => n.id === id);
    if (i < 0) return;
    this.#pads.splice(i, 1);
    this.#propsChanged.delete(id);
    // Made and closed before the page heard of it: the page hears of neither.
    if (this.#waiting.some((w) => w.op === "create" && w.id === id)) {
      this.#waiting = this.#waiting.filter((w) => w.id !== id);
      return;
    }
    this.#push({ op: "close", id });
  }

  // --- the player's actions --------------------------------------------------

  /** What the player did, from the page. */
  fromPage(action: NotepadAction): void {
    const p = this.#pads.find((n) => n.id === action.id);
    if (p === undefined) return; // closed meanwhile
    switch (action.op) {
      case "edit": {
        // Made on text a script has since replaced: the replace came later.
        if (action.revision < p.replaced || action.revision > p.revision) {
          this.#deps.log(
            "debug",
            `notepad ${p.id}: an edit on revision ${action.revision} dropped`,
          );
          return;
        }
        const { start, end } = action;
        if (!(0 <= start && start <= end && end <= p.text.length)) {
          this.#deps.log("warning", `notepad ${p.id}: an edit outside its text was dropped`);
          return;
        }
        p.text = p.text.slice(0, start) + text(action.text) + p.text.slice(end);
        if (!p.modified) {
          p.modified = true;
          this.#changed(p);
        }
        return;
      }
      case "save":
        this.#save(p, text(action.path), true, true);
        return;
      case "close":
        if (action.save !== null && !this.#save(p, text(action.save), true, true)) return;
        this.close(p.id);
        return;
    }
  }
}

/** Whether closing with changes asks (`CTextDocument::SaveModified`). */
function asksToSave(p: Notepad): boolean {
  if (p.saveMethod === 2) return false;
  if (p.saveMethod === 0 && p.kind === "packetDebug") return false;
  return true;
}
