// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Calls that wait for the page.
//
// A script calls a function that must wait for the player (a dialog, a
// pop-up menu, the clipboard). The worker posts an `ask` message and sleeps on
// the shared answer window; the page shows its own dialog, writes the answer
// into the window and wakes the worker. Nothing else in the engine runs
// meanwhile.
//
// The request kinds are a fixed list, kept here as data (`ASK_KINDS`), each
// with the shape of what the page is told, the shape of what it writes back,
// and the MUSHclient source the shapes were read from (MUSHclient 5.07 in
// external/mushclient-fiendish).

import type { Bytes, MessageBase, Rgb } from "./envelope.ts";
import { envelopeFields, rgbSchema } from "./envelope.ts";
import * as s from "./schema.ts";

// ---------------------------------------------------------------------------
// The value written back

/**
 * A Lua value in the form the VM uses (engine/api/vm.ts, `LuaValue`), without
 * placeholders: nil, boolean, number, bytes, or a table. The page writes one
 * of these into the answer window, encoded as `ANSWER_VALUE_TAG` says.
 */
export type AnswerValue = null | boolean | number | Bytes | AnswerTable;

/** A Lua table, as the VM's `LuaTable`: the array part (keys 1 to n) and every other pair. */
export interface AnswerTable {
  readonly kind: "table";
  readonly array: readonly AnswerValue[];
  readonly keyed: readonly (readonly [AnswerValue, AnswerValue])[];
}

/** Whether a value is an `AnswerValue` (checked all the way down). */
export function isAnswerValue(value: unknown): value is AnswerValue {
  if (value === null || typeof value === "boolean" || typeof value === "number") return true;
  if (value instanceof Uint8Array) return true;
  if (typeof value !== "object" || Array.isArray(value)) return false;
  const t = value as Record<string, unknown>;
  const array = t["array"];
  const keyed = t["keyed"];
  return (
    Object.keys(t).length === 3 &&
    t["kind"] === "table" &&
    Array.isArray(array) &&
    array.every(isAnswerValue) &&
    Array.isArray(keyed) &&
    keyed.every(
      (pair) =>
        Array.isArray(pair) &&
        pair.length === 2 &&
        isAnswerValue(pair[0]) &&
        isAnswerValue(pair[1]),
    )
  );
}

const isAnswerTable = (value: unknown): value is AnswerTable =>
  isAnswerValue(value) &&
  typeof value === "object" &&
  value !== null &&
  !(value instanceof Uint8Array);

const answerTableSchema = s.custom("a table (kind, array, keyed)", isAnswerTable);

/**
 * How an `AnswerValue` is written into the answer window as bytes (a small
 * format of this protocol's own). One tag byte, then:
 *
 * | Tag | Value  | Followed by                                                  |
 * |-----|--------|--------------------------------------------------------------|
 * | 0   | nil    | nothing                                                      |
 * | 1   | false  | nothing                                                      |
 * | 2   | true   | nothing                                                      |
 * | 3   | number | 8 bytes: an IEEE double, little-endian                       |
 * | 4   | bytes  | 4 bytes: the length n, unsigned little-endian; then n bytes  |
 * | 5   | table  | 4 bytes: n, the array part's length; n values; 4 bytes: m, the number of pairs; m keys and values, key first |
 *
 * A cancelled or stopped ask writes no value (`TOTAL` is 0).
 */
export const ANSWER_VALUE_TAG = {
  NIL: 0,
  FALSE: 1,
  TRUE: 2,
  NUMBER: 3,
  BYTES: 4,
  TABLE: 5,
} as const;

// ---------------------------------------------------------------------------
// The request kinds

/** Choices of a list dialog, in the order Lua's `next` gave them (the dialog sorts as MUSHclient's does). */
export interface Choice {
  /** The table key: a string (bytes) or a number. */
  readonly key: Bytes | number;
  /** What the player sees. */
  readonly value: Bytes;
}

/** `utils.msgbox`, `utils.umsgbox`. */
export interface MsgboxAsk {
  readonly type: "msgbox";
  readonly message: Bytes;
  readonly title: Bytes;
  /** Which buttons the box has. */
  readonly buttons:
    | "ok"
    | "abortretryignore"
    | "okcancel"
    | "retrycancel"
    | "yesno"
    | "yesnocancel";
  /** From the first character of MUSHclient's icon argument: `?`, `!`, `i`, `.`. */
  readonly icon: "question" | "warning" | "information" | "stop";
  /** Which button is the default, counting from 1. */
  readonly defaultButton: 1 | 2 | 3;
  /** True for `umsgbox`: the text is UTF-8 whatever the world's encoding. */
  readonly utf8: boolean;
}

/**
 * The extra settings of `utils.inputbox` and `utils.editbox` (their sixth
 * argument). 0 or empty means the dialog's own default, as in MUSHclient.
 * Sizes are in pixels.
 */
export interface InputboxExtra {
  readonly boxWidth: number;
  readonly boxHeight: number;
  readonly promptWidth: number;
  readonly promptHeight: number;
  readonly replyWidth: number;
  readonly replyHeight: number;
  /** The most characters the player may type; 0 for no limit. */
  readonly maxLength: number;
  readonly readOnly: boolean;
  readonly okLabel: Bytes;
  readonly cancelLabel: Bytes;
  readonly okWidth: number;
  readonly cancelWidth: number;
  /** No default button. */
  readonly noDefault: boolean;
}

/** What `utils.inputbox` and `utils.editbox` both take. */
export interface InputboxFields {
  readonly message: Bytes;
  readonly title: Bytes;
  /** The text the box starts with. */
  readonly default: Bytes;
  /** Font name for the reply; empty for the dialog's own. */
  readonly font: Bytes;
  /** Font size in points. */
  readonly fontSize: number;
  readonly extra: InputboxExtra;
  /**
   * Whether the script gave a `validate` function. The page cannot run it
   * (it is Lua, and the engine is asleep), so the function is not run: the
   * page tells the player the script checks answers itself.
   */
  readonly validate: boolean;
}

/** `utils.inputbox`: one line of text. */
export interface InputboxAsk extends InputboxFields {
  readonly type: "inputbox";
}

/** `utils.editbox`: several lines of text. */
export interface EditboxAsk extends InputboxFields {
  readonly type: "editbox";
}

/** What `utils.listbox` and `utils.choose` both take: pick one. */
export interface ChooseFields {
  readonly message: Bytes;
  readonly title: Bytes;
  readonly choices: readonly Choice[];
  /** The index in `choices` of the default, or null. */
  readonly default: number | null;
}

/** `utils.listbox`: pick one from a list. */
export interface ListboxAsk extends ChooseFields {
  readonly type: "listbox";
}

/** `utils.choose`: pick one from a drop-down. */
export interface ChooseAsk extends ChooseFields {
  readonly type: "choose";
}

/** `utils.multilistbox`: pick any number. */
export interface MultilistboxAsk {
  readonly type: "multilistbox";
  readonly message: Bytes;
  readonly title: Bytes;
  readonly choices: readonly Choice[];
  /** Indexes in `choices` that start selected. */
  readonly defaults: readonly number[];
}

/** `PickColour`. */
export interface ColourAsk {
  readonly type: "colour";
  /** The colour to start from, or null (MUSHclient's -1). */
  readonly suggested: Rgb | null;
}

/** `utils.fontpicker`. */
export interface FontAsk {
  readonly type: "font";
  readonly name: Bytes;
  /** Points. */
  readonly size: number;
  readonly colour: Rgb;
}

/** A file-type filter of `utils.filepicker`: a suffix without its dot, and a description. */
export interface FileFilter {
  readonly suffix: Bytes;
  readonly description: Bytes;
}

/** `utils.filepicker`: choose a path in WebMUSH's store. */
export interface FileAsk {
  readonly type: "file";
  readonly title: Bytes;
  readonly defaultName: Bytes;
  readonly defaultExtension: Bytes;
  readonly filters: readonly FileFilter[];
  /** True to choose a name to save as; false to choose a file that exists. */
  readonly save: boolean;
}

/** `utils.directorypicker`: choose a folder in WebMUSH's store. */
export interface FolderAsk {
  readonly type: "folder";
  readonly title: Bytes;
  readonly defaultName: Bytes;
}

/**
 * One entry of a pop-up menu, from `WindowMenu`'s item string, which the
 * engine parses (`CMiniWindow::Menu` in `miniwindow.cpp`): `-` or empty is a
 * separator, `>label` opens a sub-menu, `<` closes it, a leading `+` ticks an
 * item and `^` greys it out.
 */
export type MenuEntry =
  | {
      readonly type: "item";
      readonly label: Bytes;
      readonly checked: boolean;
      readonly disabled: boolean;
    }
  | { readonly type: "separator" }
  | { readonly type: "submenu"; readonly label: Bytes }
  | { readonly type: "end" };

/** `WindowMenu`: a pop-up menu at a point of a miniwindow. */
export interface MenuAsk {
  readonly type: "menu";
  /** The surface the menu belongs to. */
  readonly surface: number;
  /** Where, in the output area's pixels (the engine adds the window's position, as MUSHclient does). */
  readonly x: number;
  readonly y: number;
  /** From the `~XY` prefix of the item string. */
  readonly align: {
    readonly horizontal: "left" | "centre" | "right";
    readonly vertical: "top" | "centre" | "bottom";
  };
  /** Entries in order; a `submenu` holds what follows until its `end`. */
  readonly entries: readonly MenuEntry[];
  /**
   * `input` for the world function `Menu`, whose list MUSHclient puts at the
   * command window's caret: the page shows the menu by the input line, and
   * `surface`, `x`, `y` and `align` are not used. Absent: at the point.
   */
  readonly place?: "input";
  /** The number of the item that has the focus first (`Menu`'s default); absent for none. */
  readonly selected?: number;
}

/** `GetClipboard`: the clipboard's text, which the browser gives only asynchronously. */
export interface ClipboardAsk {
  readonly type: "clipboard";
}

/**
 * Picking a file from the player's own computer (one of the things only
 * the page may do, which the browser makes asynchronous). The page shows the browser's file chooser and
 * hands back the file's name and bytes. MUSHclient has no such function: which
 * world function uses this kind is the script host's decision.
 */
export interface LocalFileAsk {
  readonly type: "localFile";
  readonly title: Bytes;
  readonly filters: readonly FileFilter[];
}

/**
 * `utils.filterpicker`: a list narrowed by what the player types in a filter
 * box above it. With no filter of the script's own (`shown` null) the page
 * narrows the list itself: the choices whose text holds the filter box's
 * text, trimmed of spaces at both ends, ASCII letters compared without regard
 * to case (all of them for an empty filter). With one (`shown` a list), only
 * Lua can say what the filter keeps: each change of the filter box is
 * answered with the box's text, and the engine asks again with the same
 * choices, the new `shown` and `round` one higher, for the page to show in
 * the same place.
 *
 * As in MUSHclient, the choice whose text equals the trimmed filter is
 * selected, as is the only choice when one is left; OK needs a selection.
 */
export interface FilterAsk {
  readonly type: "filter";
  readonly title: Bytes;
  /** What the filter box holds. */
  readonly filter: Bytes;
  readonly choices: readonly Choice[];
  /** Keep the choices in the order given; otherwise sorted as the other lists sort. */
  readonly noSort: boolean;
  /** Indexes in `choices` the script's filter keeps, in order; null when the page filters. */
  readonly shown: readonly number[] | null;
  /** 0 when the dialog opens; one more each time it is asked again for a new filter. */
  readonly round: number;
}

/** One request header as the script gave it. */
export interface WebHeader {
  readonly name: Bytes;
  readonly value: Bytes;
}

/** A script's HTTP request, which the page makes with its own `fetch`, never a dialog. */
export interface WebAsk {
  readonly type: "web";
  readonly url: string;
  readonly method: string;
  readonly headers: readonly WebHeader[];
  readonly body: Bytes | null;
  readonly timeoutMs: number;
  /** False when the script asked not to follow redirects. */
  readonly redirect: boolean;
}

/** What a script is waiting for: one of the fixed request kinds. */
export type AskRequest =
  | MsgboxAsk
  | InputboxAsk
  | EditboxAsk
  | ListboxAsk
  | ChooseAsk
  | MultilistboxAsk
  | ColourAsk
  | FontAsk
  | FileAsk
  | FolderAsk
  | MenuAsk
  | ClipboardAsk
  | LocalFileAsk
  | FilterAsk
  | WebAsk;

/** The name of a request kind. */
export type AskKind = AskRequest["type"];

const MSGBOX_WORDS = ["yes", "no", "ok", "retry", "ignore", "cancel", "abort", "other"];
const isMsgboxWord = (value: unknown): value is Bytes =>
  value instanceof Uint8Array && MSGBOX_WORDS.includes(String.fromCharCode(...value));

const choiceSchema = s.object({ key: s.union(s.bytes, s.number), value: s.bytes });
const filterSchema = s.object({ suffix: s.bytes, description: s.bytes });

const msgboxSchema = s.object({
  type: s.literal("msgbox"),
  message: s.bytes,
  title: s.bytes,
  buttons: s.oneOf("ok", "abortretryignore", "okcancel", "retrycancel", "yesno", "yesnocancel"),
  icon: s.oneOf("question", "warning", "information", "stop"),
  defaultButton: s.oneOf(1, 2, 3),
  utf8: s.boolean,
});
const inputboxExtraSchema = s.object({
  boxWidth: s.integer,
  boxHeight: s.integer,
  promptWidth: s.integer,
  promptHeight: s.integer,
  replyWidth: s.integer,
  replyHeight: s.integer,
  maxLength: s.integer,
  readOnly: s.boolean,
  okLabel: s.bytes,
  cancelLabel: s.bytes,
  okWidth: s.integer,
  cancelWidth: s.integer,
  noDefault: s.boolean,
});
const inputboxFields = {
  message: s.bytes,
  title: s.bytes,
  default: s.bytes,
  font: s.bytes,
  fontSize: s.number,
  extra: inputboxExtraSchema,
  validate: s.boolean,
} as const;
const chooseFields = {
  message: s.bytes,
  title: s.bytes,
  choices: s.array(choiceSchema),
  default: s.nullable(s.integer),
} as const;
const menuEntrySchema = s.union(
  s.object({ type: s.literal("item"), label: s.bytes, checked: s.boolean, disabled: s.boolean }),
  s.object({ type: s.literal("separator") }),
  s.object({ type: s.literal("submenu"), label: s.bytes }),
  s.object({ type: s.literal("end") }),
);

/**
 * The fixed list of request kinds, as data. For each:
 *
 * - `functions`: the MUSHclient functions that ask this way;
 * - `source`: where their arguments and results were read, in
 *   external/mushclient-fiendish (MUSHclient 5.07);
 * - `request`: the schema of what the page is told (the `ask` message's
 *   `request`);
 * - `answer`: the schema of the value the page writes when the player
 *   answers (status "answered");
 * - `returns`: what the function then returns to the script, made by the
 *   engine from the answer, and what it returns when cancelled, as
 *   MUSHclient's source does.
 *
 * Every kind can also end "stopped", which ends the script.
 */
export const ASK_KINDS = {
  msgbox: {
    functions: ["utils.msgbox", "utils.umsgbox"],
    source: "scripting/lua_utils.cpp (generic_msgbox; msgbox, umsgbox)",
    request: msgboxSchema,
    answer: s.custom(
      "the bytes of yes, no, ok, retry, ignore, cancel, abort or other",
      isMsgboxWord,
    ),
    returns:
      "the name of the button pressed, a string: yes, no, ok, retry, ignore, cancel, " +
      "abort or other. Dismissed: what Windows returns for that box closed without " +
      "a button, ok for a box with only OK, cancel for one with a Cancel button, else other",
  },
  inputbox: {
    functions: ["utils.inputbox"],
    source: "scripting/lua_utils.cpp (gen_inputbox; inputbox)",
    request: s.object({ type: s.literal("inputbox"), ...inputboxFields }),
    answer: s.bytes,
    returns: "what the player typed (a string, possibly empty); nil when cancelled",
  },
  editbox: {
    functions: ["utils.editbox"],
    source: "scripting/lua_utils.cpp (gen_inputbox; editbox)",
    request: s.object({ type: s.literal("editbox"), ...inputboxFields }),
    answer: s.bytes,
    returns: "what the player typed (a string, possibly empty); nil when cancelled",
  },
  listbox: {
    functions: ["utils.listbox"],
    source: "scripting/lua_utils.cpp (gen_choose; listbox)",
    request: s.object({ type: s.literal("listbox"), ...chooseFields }),
    answer: s.nullable(s.integer),
    returns:
      "the key of the chosen entry (string or number); the page answers with its " +
      "index in choices, or nil when nothing was chosen; nil when cancelled",
  },
  choose: {
    functions: ["utils.choose"],
    source: "scripting/lua_utils.cpp (gen_choose; choose)",
    request: s.object({ type: s.literal("choose"), ...chooseFields }),
    answer: s.nullable(s.integer),
    returns: "as listbox",
  },
  multilistbox: {
    functions: ["utils.multilistbox"],
    source: "scripting/lua_utils.cpp (multilistbox)",
    request: s.object({
      type: s.literal("multilistbox"),
      message: s.bytes,
      title: s.bytes,
      choices: s.array(choiceSchema),
      defaults: s.array(s.integer),
    }),
    answer: answerTableSchema,
    returns:
      "a table with key = true for each chosen entry (possibly empty); the page " +
      "answers with a table whose array part lists the chosen indexes in choices; nil when " +
      "cancelled",
  },
  colour: {
    functions: ["PickColour"],
    source:
      "scripting/lua_methods.cpp (L_PickColour); " +
      "scripting/methods/methods_colours.cpp (CMUSHclientDoc::PickColour)",
    request: s.object({ type: s.literal("colour"), suggested: s.nullable(rgbSchema) }),
    answer: rgbSchema,
    returns: "the colour chosen, as a number; -1 when cancelled",
  },
  font: {
    functions: ["utils.fontpicker"],
    source: "scripting/lua_utils.cpp (fontpicker)",
    request: s.object({
      type: s.literal("font"),
      name: s.bytes,
      size: s.number,
      colour: rgbSchema,
    }),
    answer: answerTableSchema,
    returns:
      "a table with name, style (strings), size, colour, charset (numbers), bold, " +
      "italic, underline, strikeout (booleans); the page answers with that table; nil when " +
      "cancelled",
  },
  file: {
    functions: ["utils.filepicker"],
    source: "scripting/lua_utils.cpp (filepicker)",
    request: s.object({
      type: s.literal("file"),
      title: s.bytes,
      defaultName: s.bytes,
      defaultExtension: s.bytes,
      filters: s.array(filterSchema),
      save: s.boolean,
    }),
    answer: s.bytes,
    returns: "the chosen path, a string; nil when cancelled",
  },
  folder: {
    functions: ["utils.directorypicker"],
    source: "scripting/lua_utils.cpp (directorypicker)",
    request: s.object({ type: s.literal("folder"), title: s.bytes, defaultName: s.bytes }),
    answer: s.bytes,
    returns: "the chosen folder, a string; nil when cancelled",
  },
  menu: {
    functions: ["WindowMenu", "Menu"],
    source:
      "scripting/lua_methods.cpp (L_WindowMenu); " +
      "scripting/methods/methods_miniwindows.cpp (CMUSHclientDoc::WindowMenu); " +
      "miniwindow.cpp (CMiniWindow::Menu); " +
      "scripting/lua_methods.cpp (L_Menu); " +
      "scripting/methods/methods_utilities.cpp (CMUSHclientDoc::Menu); " +
      "dialogs/CompleteWordDlg.cpp",
    request: s.object({
      type: s.literal("menu"),
      surface: s.integer,
      x: s.number,
      y: s.number,
      align: s.object({
        horizontal: s.oneOf("left", "centre", "right"),
        vertical: s.oneOf("top", "centre", "bottom"),
      }),
      entries: s.array(menuEntrySchema),
      place: s.optional(s.literal("input")),
      selected: s.optional(s.integer),
    }),
    answer: s.integer,
    returns:
      "the chosen item's label, or its number as a string when the item string began " +
      "with '!'; the page answers with the item's number, counting enabled items from 1 in " +
      "order, as MUSHclient numbers them; an empty string when cancelled",
  },
  clipboard: {
    functions: ["GetClipboard"],
    source:
      "scripting/lua_methods.cpp (L_GetClipboard); " +
      "scripting/methods/methods_clipboard.cpp (CMUSHclientDoc::GetClipboard)",
    request: s.object({ type: s.literal("clipboard") }),
    answer: s.bytes,
    returns:
      "the clipboard's text, in the world's encoding; what it returns when the browser " +
      "refuses is not settled yet",
  },
  localFile: {
    functions: [],
    source: "none: a browser-only kind",
    request: s.object({
      type: s.literal("localFile"),
      title: s.bytes,
      filters: s.array(filterSchema),
    }),
    answer: answerTableSchema,
    returns:
      "decided by the script host; the page answers with a table { name = bytes, " +
      "data = bytes }",
  },
  filter: {
    functions: ["utils.filterpicker"],
    source:
      "scripting/lua_utils.cpp (filterpicker); " +
      "dialogs/FunctionListDlg.cpp (CFunctionListDlg::ReloadList, OnOK)",
    request: s.object({
      type: s.literal("filter"),
      title: s.bytes,
      filter: s.bytes,
      choices: s.array(choiceSchema),
      noSort: s.boolean,
      shown: s.nullable(s.array(s.integer)),
      round: s.integer,
    }),
    answer: s.union(s.integer, s.bytes),
    returns:
      "the key of the chosen entry (string or number), or nil when the chosen entry's " +
      "text is empty; nil when cancelled. The page answers with the entry's index in " +
      "choices; when `shown` is not null it may instead answer with the filter box's new " +
      "text, and is asked again",
  },
  web: {
    functions: ["socket.http.request", "ssl.https.request"],
    source:
      "lua/socket/http.lua (LuaSocket 2.0.2); lua/ssl/https.lua (LuaSec 0.7, Aardwolf package)",
    request: s.object({
      type: s.literal("web"),
      url: s.string,
      method: s.string,
      headers: s.array(s.object({ name: s.bytes, value: s.bytes })),
      body: s.nullable(s.bytes),
      timeoutMs: s.number,
      redirect: s.boolean,
    }),
    answer: answerTableSchema,
    returns:
      "the body, status code, headers and status line, or nil and a message; the page " +
      "answers with the table protocol/web.ts describes",
  },
} as const satisfies {
  readonly [K in AskKind]: {
    readonly functions: readonly string[];
    readonly source: string;
    readonly request: s.Schema;
    readonly answer: s.Schema;
    readonly returns: string;
  };
};

// Each kind's request schema is exactly its type.
export const askKindsAgree: {
  readonly [K in AskKind]: s.Equal<
    s.Infer<(typeof ASK_KINDS)[K]["request"]>,
    Extract<AskRequest, { readonly type: K }>
  >;
} = {
  msgbox: true,
  inputbox: true,
  editbox: true,
  listbox: true,
  choose: true,
  multilistbox: true,
  colour: true,
  font: true,
  file: true,
  folder: true,
  menu: true,
  clipboard: true,
  localFile: true,
  filter: true,
  web: true,
};

/** The value the page writes for each kind when the player answers. */
export type AskAnswer<K extends AskKind> = s.Infer<(typeof ASK_KINDS)[K]["answer"]>;

export const askRequestSchema = s.union(
  ASK_KINDS.msgbox.request,
  ASK_KINDS.inputbox.request,
  ASK_KINDS.editbox.request,
  ASK_KINDS.listbox.request,
  ASK_KINDS.choose.request,
  ASK_KINDS.multilistbox.request,
  ASK_KINDS.colour.request,
  ASK_KINDS.font.request,
  ASK_KINDS.file.request,
  ASK_KINDS.folder.request,
  ASK_KINDS.menu.request,
  ASK_KINDS.clipboard.request,
  ASK_KINDS.localFile.request,
  ASK_KINDS.filter.request,
  ASK_KINDS.web.request,
);

// ---------------------------------------------------------------------------
// Messages

/** Who is asking: a plugin, or the world's own script (`null`). Every dialog says which. */
export interface Asker {
  readonly plugin: { readonly id: string; readonly name: Bytes } | null;
}

/**
 * Engine to page: a script is waiting for the player. The
 * worker posts this and then sleeps on the answer window; the page shows its
 * own dialog and answers through the window. One at a time.
 */
export interface AskMessage extends MessageBase<"ask"> {
  /** Unique for the session; written back in the window's `ASK` field. */
  readonly id: number;
  readonly from: Asker;
  readonly request: AskRequest;
}

/**
 * Engine to page: the engine is asleep in an ask: the page shows
 * that the engine is paused and keeps the stop control reachable. Sent right
 * after `ask`.
 */
export interface PausedMessage extends MessageBase<"paused"> {
  readonly ask: number;
}

/** How an ask ended. */
export type AskStatus = "answered" | "cancelled" | "stopped";

/**
 * Engine to page: the engine is running again after an ask, and how it ended.
 * Sent once the whole answer has been read.
 */
export interface ResumedMessage extends MessageBase<"resumed"> {
  readonly ask: number;
  readonly status: AskStatus;
}

/**
 * Engine to page: the worker has copied one piece of a large answer out of the
 * window and is waiting for the next. The page writes the next piece only after this.
 *
 * The acknowledgement goes engine to page because the worker is the side
 * that copies the piece, and a sleeping worker cannot read a message.
 */
export interface AskAckMessage extends MessageBase<"askAck"> {
  readonly ask: number;
  /** How many bytes of the answer the worker now holds. */
  readonly received: number;
}

export const askerSchema = s.object({
  plugin: s.nullable(s.object({ id: s.string, name: s.bytes })),
});
export const askSchema = s.object({
  ...envelopeFields("ask"),
  id: s.integer,
  from: askerSchema,
  request: askRequestSchema,
});
export const askStatusSchema = s.oneOf("answered", "cancelled", "stopped");
export const pausedSchema = s.object({ ...envelopeFields("paused"), ask: s.integer });
export const resumedSchema = s.object({
  ...envelopeFields("resumed"),
  ask: s.integer,
  status: askStatusSchema,
});
export const askAckSchema = s.object({
  ...envelopeFields("askAck"),
  ask: s.integer,
  received: s.integer,
});

// ---------------------------------------------------------------------------
// The answer window

/**
 * The shared answer window: one `SharedArrayBuffer` the page
 * creates at start and passes in `start`. A 64-byte header of Int32 fields,
 * then a 64 KiB window of answer bytes. The stop fields are not
 * here; they live in their own buffer (stop.ts).
 *
 * The exchange for one ask:
 *
 * 1. The worker posts `ask` (and `paused`), then waits:
 *    `Atomics.wait(i32, SIGNAL, SIGNAL_EMPTY)`.
 * 2. When the player answers, the page encodes the value (`ANSWER_VALUE_TAG`)
 *    and writes the first piece: at most `DATA_BYTES` bytes at `HEADER_BYTES`,
 *    then the header fields `ASK`, `STATUS`, `TOTAL`, `OFFSET`, `LENGTH`, and
 *    last `Atomics.store(i32, SIGNAL, SIGNAL_READY)` and
 *    `Atomics.notify(i32, SIGNAL)`.
 * 3. The worker checks `ASK`, copies the piece, and stores `SIGNAL_EMPTY`.
 *    If `OFFSET + LENGTH < TOTAL` it posts `askAck` and waits again; the page
 *    writes the next piece only after that `askAck`, so it never overwrites
 *    a piece the worker has not read.
 * 4. With the whole answer read, the worker posts `resumed`.
 *
 * Cancelled and stopped are written the same way with `TOTAL` and `LENGTH` 0.
 * The page writes the header only while `SIGNAL` is `SIGNAL_EMPTY`. To stop a
 * waiting script the page sets the stop signal (stop.ts) and
 * then writes the status "stopped" for the ask, at once if no piece is
 * outstanding, otherwise after the next `askAck`.
 */
export const ANSWER_WINDOW = {
  /** Bytes of header at the start of the buffer. */
  HEADER_BYTES: 64,
  /** Bytes of answer window after the header (one piece at most). */
  DATA_BYTES: 64 * 1024,
  /** The whole buffer. */
  BYTES: 64 + 64 * 1024,
  /** Int32 index: `SIGNAL_EMPTY` or `SIGNAL_READY`; the worker waits on it. */
  SIGNAL: 0,
  /** Int32 index: the id of the ask this piece answers. */
  ASK: 1,
  /** Int32 index: `ANSWER_STATUS` of the answer. */
  STATUS: 2,
  /** Int32 index: the length in bytes of the whole encoded answer. */
  TOTAL: 3,
  /** Int32 index: where this piece starts in the whole answer. */
  OFFSET: 4,
  /** Int32 index: the length of this piece. */
  LENGTH: 5,
  /** Nothing for the worker to read. */
  SIGNAL_EMPTY: 0,
  /** A piece (or a status) is ready. */
  SIGNAL_READY: 1,
} as const;

/** The numbers written in the `STATUS` field. */
export const ANSWER_STATUS = {
  answered: 1,
  cancelled: 2,
  stopped: 3,
} as const satisfies Record<AskStatus, number>;

export const askAgree: [
  s.Equal<s.Infer<typeof askRequestSchema>, AskRequest>,
  s.Equal<s.Infer<typeof askSchema>, AskMessage>,
  s.Equal<s.Infer<typeof pausedSchema>, PausedMessage>,
  s.Equal<s.Infer<typeof resumedSchema>, ResumedMessage>,
  s.Equal<s.Infer<typeof askAckSchema>, AskAckMessage>,
] = [true, true, true, true, true];
