// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// MUSHclient's notepad windows (methods_notepad.cpp, and the Lua wrappers in
// lua_methods.cpp): `ActivateNotepad`, `AppendToNotepad`, `CloseNotepad`,
// `GetNotepadLength`, `GetNotepadList`, `GetNotepadText`,
// `GetNotepadWindowPosition`, `MoveNotepadWindow`, `NotepadColour`,
// `NotepadFont`, `NotepadReadOnly`, `NotepadSaveMethod`, `ReplaceNotepad`,
// `SaveNotepad` and `SendToNotepad`; and the send-to targets 4, 5 and 7 of
// triggers, aliases, timers and keys (`SendTo` in doc.cpp).
//
// A notepad is a window of the program, not of a world, but it remembers the
// world that made it, and a world's scripts find only their own world's
// notepads: by title, the first made, ASCII letters compared without regard
// to case (`FindNotepad`). Titles may repeat: `SendToNotepad` always makes a
// new notepad. A world opened again is another world, so it does not find
// the notepads the closed one made; `GetNotepadList (true)` lists every
// notepad, whoever made it.
//
// - `SendToNotepad` makes a notepad holding the text (in the world's input
//   font and colours) and brings it to the front.
// - `AppendToNotepad` adds the text at the end of the first notepad of that
//   title, or makes one (which stays behind the world, as MUSHclient
//   activates the world again); `ReplaceNotepad` replaces all its text, or
//   makes one. Both use the edit control's selection, so the caret ends up
//   after the new text; the limit on what an edit control takes cuts what
//   does not fit. `ReplaceNotepad`'s Lua wrapper returns nothing.
// - Text is kept as given: MUSHclient converts no line endings.
// - `GetNotepadText` and `GetNotepadLength` read the text (bytes) as it is now,
//   including what the player has typed and the page has reported.
// - `NotepadColour` takes two colour names or `#rrggbb` values, refusing the
//   pair (0) if either is unknown; an empty name passes the check but sets
//   nothing on Windows (an unset variable), so here it keeps that colour.
// - `NotepadFont`: a non-empty name and a size above 0 change those; the
//   style bits always set bold (1), italic (2), underline (4) and strike-out
//   (8); the character set is always set.
// - `NotepadSaveMethod`: 0 the default, 1 always, 2 never; anything else 0.
//   Closing a notepad with changes (not when it is empty) asks "Save changes
//   to <name>?" under 0 and 1 alike: MUSHclient's "always" falls through to
//   the same question. Under 2 it closes without asking. Under 0 only, the
//   packet debugging notepad closes without asking.
// - `CloseNotepad (title, true)` asks that question (Yes, No, Cancel) when it
//   applies, then on Yes saves where the notepad was last saved, or asks for
//   a file name; Cancel, a dismissed question or a dismissed name keep it
//   open and give 0. Without `true` it closes at once, changes discarded.
// - `SaveNotepad (title, file, replace)`: writes the text, bytes as they are,
//   to `file` (relative to the current folder); `replace` true makes `file`
//   the notepad's own path, as MFC's "Save As" does (its name is misleading:
//   an existing file is overwritten either way). The notepad is then
//   unchanged. An empty file name asks the player for one.
// - `GetNotepadWindowPosition` returns a table of left, top, width and height
//   (nothing for no such notepad); `MoveNotepadWindow` sets them. Nothing
//   on the page moves: the notepads are tabs in a docked panel.
//
// The asking goes through the page's asker, as `utils.msgbox` does: the
// engine sleeps until the player answers, and the stop control ends the
// script as it ends any script waiting in a dialog.

import type { ByteString } from "../../api/model.ts";
import type { WorldContext, WorldReturn } from "../../api/world.ts";
import type { PageAnswer } from "../../api/script.ts";
import type { AskRequest } from "../../../protocol/ask.ts";
import type { NotepadPlace } from "../../../protocol/notepads.ts";
import { parseColour } from "../xml/loader.ts";
import { bytes, text } from "../bytes.ts";
import { markStopping } from "../script-host.ts";
import { cannotWait } from "./asks.ts";
import {
  bool,
  ctx,
  done,
  keyedTable,
  listOrNil,
  lstr,
  num,
  raise,
  type Registry,
  str,
  toLong,
  toShort,
} from "./common.ts";

/** The functions of `createNotepadRegistry`, by the name a script sees. */
export const NOTEPAD_FUNCTIONS: readonly string[] = [
  "ActivateNotepad",
  "AppendToNotepad",
  "CloseNotepad",
  "GetNotepadLength",
  "GetNotepadList",
  "GetNotepadText",
  "GetNotepadWindowPosition",
  "MoveNotepadWindow",
  "NotepadColour",
  "NotepadFont",
  "NotepadReadOnly",
  "NotepadSaveMethod",
  "ReplaceNotepad",
  "SaveNotepad",
  "SendToNotepad",
];

/**
 * What made a notepad, which decides only whether closing it asks under the
 * default save method: MUSHclient's notepad types `eNotepadNormal`
 * (`AppendToNotepad`, `ReplaceNotepad`), `eNotepadScript` (`SendToNotepad`),
 * `eNotepadTrigger` (send-to targets) and `eNotepadPacketDebug`.
 */
export type NotepadKind = "normal" | "script" | "trigger" | "packetDebug";

/** A new notepad's font and colours: the world's input font and colours. */
export interface NotepadLook {
  readonly fontName: ByteString;
  readonly fontSize: number;
  readonly fontWeight: number;
  readonly textColour: number;
  readonly backColour: number;
}

/** `NotepadFont`'s changes: null leaves the name or size as it is. */
export interface NotepadFontChange {
  readonly name: ByteString | null;
  readonly size: number | null;
  readonly bold: boolean;
  readonly italic: boolean;
  readonly underline: boolean;
  readonly strikeout: boolean;
  readonly charset: number;
}

/**
 * The engine's notepads, as the world functions use them. Notepads are
 * numbered; `world` numbers the world that made one (each opening of a world
 * is a new number).
 */
export interface NotepadBook {
  /** The first notepad `world` made titled `title` (ASCII letters in any case), or null. */
  find(world: number, title: ByteString): number | null;
  /** A new notepad; `front` brings it to the front. */
  create(
    world: number,
    title: ByteString,
    text: ByteString,
    kind: NotepadKind,
    look: NotepadLook,
    front: boolean,
  ): number;
  /** Adds `text` at the end, or replaces all the text with it, up to the edit control's limit. */
  append(id: number, text: ByteString, replace: boolean): void;
  /** Brings it to the front with the keyboard in it. */
  activate(id: number): void;
  text(id: number): ByteString;
  /** Titles in the order made: `world`'s, or every notepad's for null. */
  titles(world: number | null): ByteString[];
  place(id: number): NotepadPlace;
  move(id: number, place: NotepadPlace): void;
  /** Colours to set; null keeps one. */
  colours(id: number, text: number | null, back: number | null): void;
  font(id: number, change: NotepadFontChange): void;
  readOnly(id: number, on: boolean): void;
  saveMethod(id: number, method: 0 | 1 | 2): void;
  /**
   * Closing it asks to save: the name the question gives (the file's name
   * once saved, else the title as a file name), or null when closing does
   * not ask (no changes, no text, or a method or kind that does not ask).
   */
  saveQuestion(id: number): ByteString | null;
  /** The full path it was last saved under, or null. */
  path(id: number): ByteString | null;
  /** The file name a save dialog offers for it. */
  saveName(id: number): ByteString;
  /**
   * Writes the text to `file`; `replace` makes it the notepad's path. True
   * when written; a failure is told to the page and the log by the book.
   */
  save(id: number, file: ByteString, replace: boolean): boolean;
  close(id: number): void;
  /** Sends what is waiting to the page now (before the engine sleeps in an ask). */
  flush(): void;
}

/** What `createNotepadRegistry` needs. */
export interface NotepadDeps {
  readonly book: NotepadBook;
  /** The number of the world whose scripts call. */
  world(): number;
}

/** `NotepadFont`'s style bits. */
const STYLE_BOLD = 1;
const STYLE_ITALIC = 2;
const STYLE_UNDERLINE = 4;
const STYLE_STRIKEOUT = 8;

/** A colour name `SetColour` treats as no colour at all: empty once C's white space is trimmed. */
const blankName = (name: ByteString): boolean => /^[ \t\n\v\f\r]*$/.test(name);

/** A new notepad's look from the world's options (`m_input_font_*`, `m_input_*_colour`). */
export function worldLook(options: {
  getNumber(name: string): number | null;
  getAlpha(name: string): ByteString | null;
}): NotepadLook {
  return {
    fontName: options.getAlpha("input_font_name") ?? "FixedSys",
    fontSize: options.getNumber("input_font_height") ?? 12,
    fontWeight: options.getNumber("input_font_weight") ?? 0,
    textColour: options.getNumber("input_text_colour") ?? 0,
    backColour: options.getNumber("input_background_colour") ?? 0xffffff,
  };
}

/**
 * `AppendToTheNotepad`: adds to (or replaces) the first notepad of `world`
 * with this title, or makes one, which stays behind (MUSHclient activates
 * the world again). True when done.
 */
export function appendToTheNotepad(
  book: NotepadBook,
  world: number,
  title: ByteString,
  text: ByteString,
  replace: boolean,
  kind: NotepadKind,
  look: NotepadLook,
): boolean {
  const id = book.find(world, title);
  if (id !== null) {
    book.append(id, text, replace);
    return true;
  }
  book.create(world, title, text, kind, look, false);
  return true;
}

/** The title packet debugging writes under (doc.cpp `Debug_Packets`). */
const PACKET_DEBUG_PREFIX = "Packet debug - ";

/**
 * The send-to targets 4 (a new notepad, brought to the front), 5 (append)
 * and 7 (replace), as the core asks for them: `title` is the item's
 * description (`Trigger: <name>`, `Alias: <label>`, `Timer: <label>`,
 * `Accelerator: <key>`) and the text already ends in CR LF. Packet
 * debugging's dump comes the same way, appended under its own title.
 */
export function notepadFromCore(
  book: NotepadBook,
  world: number,
  look: NotepadLook,
  mode: "new" | "append" | "replace",
  title: ByteString,
  text: ByteString,
): void {
  if (mode === "new") {
    book.create(world, title, text, "trigger", look, true);
    return;
  }
  const kind = title.startsWith(PACKET_DEBUG_PREFIX) ? "packetDebug" : "trigger";
  appendToTheNotepad(book, world, title, text, mode === "replace", kind, look);
}

/** The page's answer, or a raise (no asker) or a stop, as the other asking functions end. */
function asked(
  c: WorldContext,
  book: NotepadBook,
  request: AskRequest,
): PageAnswer | { readonly end: WorldReturn } {
  // A stop asked for since the last poll (pressed just after the close
  // question's answer was complete, say) ends the call rather than showing
  // the next dialog.
  if (c.host.stopDetail() !== null) {
    markStopping(c.host);
    return { end: raise("stopped") };
  }
  const { s, owner } = ctx(c);
  if (s.asker === null) return { end: raise(cannotWait(c.name)) };
  book.flush();
  const plugin = owner === null ? undefined : s.core.model.plugin(owner);
  const answer = s.asker.ask(request, {
    plugin: plugin === undefined ? null : { id: plugin.id, name: bytes(plugin.header.name) },
  });
  if (answer.status === "stopped") {
    if (c.host.stopDetail() === null) c.host.requestStop();
    markStopping(c.host);
    return { end: raise("stopped") };
  }
  return answer;
}

/** The file name a save dialog gives, or null when it was dismissed. */
function askFileName(
  c: WorldContext,
  book: NotepadBook,
  title: string,
  suggested: ByteString,
): ByteString | null | { readonly end: WorldReturn } {
  const a = asked(c, book, {
    type: "file",
    title: bytes(title),
    defaultName: bytes(suggested),
    defaultExtension: bytes("txt"),
    filters: [
      { suffix: bytes("txt"), description: bytes("Text files") },
      { suffix: bytes("*"), description: bytes("All files") },
    ],
    save: true,
  });
  if ("end" in a) return a;
  if (a.status !== "answered" || !(a.value instanceof Uint8Array)) return null;
  const name = text(a.value);
  return name === "" ? null : name;
}

/** The notepad functions, for one world (`deps.world`) on the engine's notepads. */
export function createNotepadRegistry(deps: NotepadDeps): {
  readonly owner: string;
  readonly functions: Registry;
} {
  const book = deps.book;
  const find = (title: ByteString): number | null => book.find(deps.world(), title);
  const look = (c: WorldContext): NotepadLook => worldLook(ctx(c).s.core.model.options);
  return {
    owner: "ui",
    functions: {
      "world.ActivateNotepad": done((_c, a) => {
        const id = find(str(a[0]));
        if (id === null) return false;
        book.activate(id);
        return true;
      }),
      "world.AppendToNotepad": done((c, a) =>
        appendToTheNotepad(book, deps.world(), str(a[0]), str(a[1]), false, "normal", look(c)),
      ),
      "world.ReplaceNotepad": done((c, a) => {
        appendToTheNotepad(book, deps.world(), str(a[0]), str(a[1]), true, "normal", look(c));
        // MUSHclient's Lua wrapper pushes the result and then returns no values.
        return undefined;
      }),
      "world.SendToNotepad": done((c, a) => {
        book.create(deps.world(), str(a[0]), str(a[1]), "script", look(c), true);
        return true;
      }),
      "world.CloseNotepad": done((c, a) => {
        const id = find(str(a[0]));
        if (id === null) return 0;
        if (bool(a[1])) {
          const name = book.saveQuestion(id);
          if (name !== null) {
            const answer = asked(c, book, {
              type: "msgbox",
              message: bytes(`Save changes to ${name}?`),
              title: bytes("WebMUSH"),
              buttons: "yesnocancel",
              icon: "question",
              defaultButton: 1,
              utf8: false,
            });
            if ("end" in answer) return answer.end;
            const word =
              answer.status === "answered" && answer.value instanceof Uint8Array
                ? text(answer.value)
                : "cancel";
            if (word !== "yes" && word !== "no") return 0;
            if (word === "yes") {
              let path = book.path(id);
              if (path === null) {
                const picked = askFileName(c, book, "Save As", book.saveName(id));
                if (picked !== null && typeof picked === "object") return picked.end;
                if (picked === null) return 0;
                path = picked;
              }
              if (!book.save(id, path, true)) return 0;
            }
          }
        }
        book.close(id);
        return 1;
      }),
      "world.GetNotepadLength": done((_c, a) => {
        const id = find(str(a[0]));
        return id === null ? 0 : book.text(id).length;
      }),
      "world.GetNotepadList": done((_c, a) =>
        listOrNil(book.titles(bool(a[0]) ? null : deps.world())),
      ),
      "world.GetNotepadText": done((_c, a) => {
        const id = find(str(a[0]));
        return lstr(id === null ? "" : book.text(id));
      }),
      "world.GetNotepadWindowPosition": done((_c, a) => {
        const id = find(str(a[0]));
        if (id === null) return undefined;
        const p = book.place(id);
        return keyedTable([
          ["left", p.left],
          ["top", p.top],
          ["width", p.width],
          ["height", p.height],
        ]);
      }),
      "world.MoveNotepadWindow": done((_c, a) => {
        const id = find(str(a[0]));
        if (id === null) return false;
        book.move(id, {
          left: toLong(num(a[1])),
          top: toLong(num(a[2])),
          width: toLong(num(a[3])),
          height: toLong(num(a[4])),
        });
        return true;
      }),
      "world.NotepadColour": done((_c, a) => {
        const id = find(str(a[0]));
        if (id === null) return 0;
        const textName = str(a[1]);
        const backName = str(a[2]);
        const fore = parseColour(textName);
        const back = parseColour(backName);
        // SetColour fails for a name it does not know; an empty one passes.
        if (fore === undefined && !blankName(textName)) return 0;
        if (back === undefined && !blankName(backName)) return 0;
        book.colours(id, fore ?? null, back ?? null);
        return 1;
      }),
      "world.NotepadFont": done((_c, a) => {
        const id = find(str(a[0]));
        if (id === null) return 0;
        const name = str(a[1]);
        const size = toShort(num(a[2]));
        const style = toShort(num(a[3]));
        book.font(id, {
          name: name.length > 0 ? name : null,
          size: size > 0 ? size : null,
          bold: (style & STYLE_BOLD) !== 0,
          italic: (style & STYLE_ITALIC) !== 0,
          underline: (style & STYLE_UNDERLINE) !== 0,
          strikeout: (style & STYLE_STRIKEOUT) !== 0,
          charset: toShort(num(a[4])),
        });
        return 1;
      }),
      "world.NotepadReadOnly": done((_c, a) => {
        const id = find(str(a[0]));
        if (id === null) return 0;
        book.readOnly(id, bool(a[1]));
        return 1;
      }),
      "world.NotepadSaveMethod": done((_c, a) => {
        const id = find(str(a[0]));
        if (id === null) return 0;
        const method = toShort(num(a[1]));
        if (method !== 0 && method !== 1 && method !== 2) return 0;
        book.saveMethod(id, method);
        return 1;
      }),
      "world.SaveNotepad": done((c, a) => {
        const id = find(str(a[0]));
        if (id === null) return 0;
        let file = str(a[1]);
        const replace = bool(a[2]);
        if (file === "") {
          // MFC's DoSave with no name: the save dialog, offering the notepad's
          // path, or (saving as) its title as a file name.
          const suggested = book.path(id) ?? (replace ? book.saveName(id) : "");
          const picked = askFileName(c, book, replace ? "Save As" : "Save a Copy As", suggested);
          if (picked !== null && typeof picked === "object") return picked.end;
          if (picked === null) return 0;
          file = picked;
        }
        return book.save(id, file, replace) ? 1 : 0;
      }),
    },
  };
}
