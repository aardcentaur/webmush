// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The page's dialogs for scripts that wait: for each request kind, what the
// dialog offers and the value it answers with. The DOM side (dom-dialogs.ts)
// only collects the player's choices and calls these.
//
// Cancelling is never an empty answer: a dismissed dialog ends with the status
// "cancelled" and no value, and the engine returns what MUSHclient returns for
// Cancel.

import type {
  AnswerTable,
  AnswerValue,
  Asker,
  AskMessage,
  Choice,
  MenuEntry,
  MsgboxAsk,
} from "../protocol/ask.ts";
import type { Encoding, Rgb } from "../protocol/envelope.ts";
import { asciiBytes, cssToRgb, decodeBytes, encodeText } from "./text.ts";

/** How a dialog ended: answered with a value, or dismissed. */
export type DialogResult =
  { readonly status: "answered"; readonly value: AnswerValue } | { readonly status: "cancelled" };

/** "Asked by plugin “X”" or "Asked by the world's script". */
export function askerLabel(from: Asker, encoding: Encoding): string {
  return from.plugin === null
    ? "Asked by the world's script"
    : `Asked by plugin “${decodeBytes(from.plugin.name, encoding)}”`;
}

/** The text of a dialog's own bytes: `umsgbox` text is UTF-8 whatever the world says. */
export function askText(ask: AskMessage, bytes: Uint8Array, encoding: Encoding): string {
  const utf8 = ask.request.type === "msgbox" && ask.request.utf8;
  return decodeBytes(bytes, utf8 ? "utf-8" : encoding);
}

// --- msgbox -----------------------------------------------------------------

export type MsgboxWord = "yes" | "no" | "ok" | "retry" | "ignore" | "cancel" | "abort";

/** The buttons of a message box, in order. */
export function msgboxButtons(buttons: MsgboxAsk["buttons"]): readonly MsgboxWord[] {
  return {
    ok: ["ok"],
    abortretryignore: ["abort", "retry", "ignore"],
    okcancel: ["ok", "cancel"],
    retrycancel: ["retry", "cancel"],
    yesno: ["yes", "no"],
    yesnocancel: ["yes", "no", "cancel"],
  }[buttons] as readonly MsgboxWord[];
}

/** A message box answered by a button: the button's word, as bytes. */
export function msgboxAnswer(word: MsgboxWord): DialogResult {
  return { status: "answered", value: asciiBytes(word) };
}

// --- inputbox, editbox, file, folder, clipboard --------------------------------

/**
 * Typed text in the world's encoding. `maxLength` (characters, 0 for none) is
 * also enforced here, in case the field let more through.
 */
export function textAnswer(text: string, encoding: Encoding, maxLength = 0): DialogResult {
  const kept = maxLength > 0 ? [...text].slice(0, maxLength).join("") : text;
  return { status: "answered", value: encodeText(kept, encoding) };
}

// --- listbox, choose, multilistbox ----------------------------------------------

/** The order a list shows its choices in: sorted by what the player sees, as MUSHclient's lists sort. */
export function choiceOrder(choices: readonly Choice[], encoding: Encoding): number[] {
  const text = choices.map((c) => decodeBytes(c.value, encoding));
  return choices
    .map((_, i) => i)
    .sort(
      (a, b) =>
        (text[a] ?? "").localeCompare(text[b] ?? "", undefined, { sensitivity: "base" }) || a - b,
    );
}

/** A single choice: its index in `choices`, or null for nothing chosen. */
export function choiceAnswer(index: number | null): DialogResult {
  return { status: "answered", value: index };
}

/** Several choices: a table whose array part lists the chosen indexes in `choices`. */
export function multiAnswer(indexes: readonly number[]): DialogResult {
  const sorted = [...new Set(indexes)].sort((a, b) => a - b);
  return { status: "answered", value: { kind: "table", array: sorted, keyed: [] } };
}

// --- colour ---------------------------------------------------------------------

/** A colour from a colour input (`#rrggbb`), as a MUSHclient colour number. */
export function colourAnswer(css: string): DialogResult {
  return { status: "answered", value: cssToRgb(css) };
}

// --- font -------------------------------------------------------------------------

export interface FontChoice {
  readonly name: string;
  readonly size: number;
  readonly colour: Rgb;
  readonly bold: boolean;
  readonly italic: boolean;
  readonly underline: boolean;
  readonly strikeout: boolean;
}

/**
 * The font picker's table: name, style, size, colour, charset, bold, italic,
 * underline, strikeout. Charset is 0 (the default character set), the only
 * one a browser font has.
 */
export function fontAnswer(font: FontChoice, encoding: Encoding): DialogResult {
  const style =
    font.bold && font.italic
      ? "Bold Italic"
      : font.bold
        ? "Bold"
        : font.italic
          ? "Italic"
          : "Regular";
  const key = (k: string): Uint8Array => asciiBytes(k);
  const table: AnswerTable = {
    kind: "table",
    array: [],
    keyed: [
      [key("name"), encodeText(font.name, encoding)],
      [key("style"), asciiBytes(style)],
      [key("size"), font.size],
      [key("colour"), font.colour],
      [key("charset"), 0],
      [key("bold"), font.bold],
      [key("italic"), font.italic],
      [key("underline"), font.underline],
      [key("strikeout"), font.strikeout],
    ],
  };
  return { status: "answered", value: table };
}

// --- menu -------------------------------------------------------------------------

/** A menu entry ready to show; items carry the number the answer uses (null when greyed out). */
export type MenuNode =
  | {
      readonly type: "item";
      readonly label: string;
      readonly checked: boolean;
      readonly number: number | null;
    }
  | { readonly type: "separator" }
  | { readonly type: "submenu"; readonly label: string; readonly children: readonly MenuNode[] };

/**
 * The menu as a tree. Enabled items are numbered from 1 in the order they
 * appear, sub-menus included, as MUSHclient numbers them.
 */
export function menuTree(entries: readonly MenuEntry[], encoding: Encoding): MenuNode[] {
  let number = 0;
  const root: MenuNode[] = [];
  const stack: MenuNode[][] = [root];
  for (const e of entries) {
    const into = stack[stack.length - 1] ?? root;
    switch (e.type) {
      case "item":
        into.push({
          type: "item",
          label: decodeBytes(e.label, encoding),
          checked: e.checked,
          number: e.disabled ? null : ++number,
        });
        break;
      case "separator":
        into.push({ type: "separator" });
        break;
      case "submenu": {
        const children: MenuNode[] = [];
        into.push({ type: "submenu", label: decodeBytes(e.label, encoding), children });
        stack.push(children);
        break;
      }
      case "end":
        if (stack.length > 1) stack.pop();
        break;
    }
  }
  return root;
}

/** A menu item chosen: its number among enabled items. */
export function menuAnswer(number: number): DialogResult {
  return { status: "answered", value: number };
}

// --- localFile ----------------------------------------------------------------------

/** A file from the player's computer: `{ name = bytes, data = bytes }`. */
export function localFileAnswer(name: string, data: Uint8Array, encoding: Encoding): DialogResult {
  return {
    status: "answered",
    value: {
      kind: "table",
      array: [],
      keyed: [
        [asciiBytes("name"), encodeText(name, encoding)],
        [asciiBytes("data"), data],
      ],
    },
  };
}

/** The `accept` attribute of a file input for a list of suffix filters ("" for anything). */
export function acceptFor(
  filters: readonly { readonly suffix: Uint8Array }[],
  encoding: Encoding,
): string {
  const suffixes = filters
    .map((f) => decodeBytes(f.suffix, encoding).replace(/^\*?\.?/, ""))
    .filter((s) => s !== "" && s !== "*");
  return suffixes.map((s) => `.${s}`).join(",");
}

/** A message box's icon kind, as the request names it. */
export type MsgboxIcon = MsgboxAsk["icon"];

/**
 * The parts of a message box's message row, left to right: the icon, when
 * the request carries one, then the message.
 */
export function msgboxRow(icon: MsgboxIcon | undefined): ("icon" | "message")[] {
  return icon === undefined ? ["message"] : ["icon", "message"];
}

const SVG_OPEN =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="32" height="32" focusable="false">';

/** The four icons, drawn as Windows draws them, in colours that read on light and dark pages. */
export const MSGBOX_ICON_SVG: Readonly<Record<MsgboxIcon, string>> = {
  information:
    `${SVG_OPEN}<circle cx="16" cy="16" r="15" fill="#1e6fd9"/>` +
    `<circle cx="16" cy="8.5" r="2.3" fill="#fff"/>` +
    `<rect x="13.8" y="13" width="4.4" height="12" rx="1" fill="#fff"/></svg>`,
  question:
    `${SVG_OPEN}<circle cx="16" cy="16" r="15" fill="#1e6fd9"/>` +
    `<path d="M11.5 12.5a4.5 4.5 0 1 1 6.6 4c-1.4.9-2.1 1.6-2.1 3.2" fill="none" stroke="#fff" ` +
    `stroke-width="3.2" stroke-linecap="round"/><circle cx="16" cy="25" r="2.1" fill="#fff"/></svg>`,
  warning:
    `${SVG_OPEN}<path d="M16 2.5 30 28.5H2z" fill="#f5c400" stroke="#8a6d00" ` +
    `stroke-width="1.5" stroke-linejoin="round"/>` +
    `<rect x="14.4" y="11" width="3.2" height="9" rx="1" fill="#000"/>` +
    `<circle cx="16" cy="23.6" r="1.9" fill="#000"/></svg>`,
  stop:
    `${SVG_OPEN}<circle cx="16" cy="16" r="15" fill="#d92b2b"/>` +
    `<path d="M10.5 10.5l11 11m0-11l-11 11" stroke="#fff" stroke-width="3.6" ` +
    `stroke-linecap="round"/></svg>`,
};
