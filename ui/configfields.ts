// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The fields of the world's configuration pages, without the DOM: what kind
// of control each is, how it reads its value from the options the engine
// gives (`getOptions`), and how the player's edits become the options a
// `setOptions` request carries: only those that differ, each checked first,
// so a value the engine would refuse is refused here with a sentence naming
// the field.
//
// A field is one of three states. "live": the engine (or the page) acts on
// the option. "stored": the engine keeps the option and saves it with the
// world but does nothing with it yet, so the control is shown disabled, as
// MUSHclient shows a disabled control. "fixed": the control shows a value
// the player cannot change here (the engine's own value, or one given with
// the field), also disabled. Only a live field is ever sent. Nothing is
// written beside a field but MUSHclient's own words.
//
// Text options cross as bytes in the world's encoding, as the rest of the
// world's text does: decoded to show them, encoded back to send them.

import type { Encoding } from "../protocol/envelope.ts";
import type { ItemFields } from "../protocol/requests.ts";
import { cssToRgb, decodeBytes, encodeText, rgbToCss } from "./text.ts";

export type ConfigKind = "flag" | "number" | "text" | "multiline" | "choice" | "colour" | "font";

export type FieldState = "live" | "stored" | "fixed";

/** The options a font control sets, by part. Italic only where MUSHclient keeps it. */
export interface FontParts {
  readonly name: string;
  readonly height: string;
  readonly weight: string;
  readonly italic?: string;
  readonly charset: string;
}

/** A font as the control holds it: numbers as typed. */
export interface FontValue {
  readonly name: string;
  readonly height: string;
  readonly weight: string;
  readonly italic: boolean;
  readonly charset: string;
}

/**
 * A control's value: a flag as true or false, a number as typed, text,
 * a choice's index, a colour as `#rrggbb`, or a font.
 */
export type ConfigValue = boolean | string | number | FontValue;

/** One entry of a file dialog's list of file types: its words and the extensions it shows (null: every file). */
export interface FileFilter {
  readonly label: string;
  readonly extensions: readonly string[] | null;
}

/**
 * MUSHclient's "Browse..." beside a text field holding a file's path: the
 * title of the file dialog it opens, whether that dialog saves (a file that
 * need not exist yet) or opens one, the extension a saved name is given
 * when it has none, its list of file types, and whether a "No sound" button
 * sits beside it (it sets MUSHclient's "(No sound)").
 */
export interface BrowseSpec {
  readonly title: string;
  readonly save: boolean;
  readonly defaultExtension: string;
  readonly filters: readonly FileFilter[];
  readonly noSound?: boolean;
}

export interface ConfigField {
  /** Unique on its page: the option's name, or for a font its name option. */
  readonly key: string;
  /** MUSHclient's option names the field reads and sets (none for the password). */
  readonly options: readonly string[];
  /** MUSHclient's label for the control, without its accelerator mark. */
  readonly label: string;
  /** The group box it sits in on MUSHclient's page, or "" for none. */
  readonly group: string;
  readonly kind: ConfigKind;
  readonly state: FieldState;
  /** For a fixed field: the value shown; without it, the engine's value is shown. */
  readonly fixedValue?: ConfigValue;
  /** For numbers: the range MUSHclient's page accepts. */
  readonly min?: number;
  readonly max?: number;
  /** For choices: the labels in MUSHclient's order. */
  readonly choices?: readonly string[];
  /** For choices: the option's value for each choice, when it is not the choice's index. */
  readonly choiceValues?: readonly number[];
  /** For choices with `choiceValues`: the choice any other value shows as. */
  readonly otherChoice?: number;
  /** For fonts: the option behind each part. */
  readonly font?: FontParts;
  /** For text: the most bytes MUSHclient's page accepts. */
  readonly maxLength?: number;
  /** Text MUSHclient's page trims of spaces at both ends before keeping it. */
  readonly trim?: boolean;
  /** Shown on the same line as the field before it (the label may then be ""). */
  readonly inline?: boolean;
  /** MUSHclient's words after the control ("ms.", "lines."). */
  readonly suffix?: string;
  /** A name for assistive technology where MUSHclient's label is empty or shared. */
  readonly accessibleName?: string;
  /** The key of a flag on the same page that must be ticked for the control to be enabled. */
  readonly enabledWhen?: string;
  /** For text holding a file's path: MUSHclient's Browse button and its file dialog. */
  readonly browse?: BrowseSpec;
  /**
   * For choices: the list's first choice, then the sixteen custom colours
   * by the world's names for them, as MUSHclient fills its colour lists
   * from the Custom Colour page's names.
   */
  readonly customColourNames?: true;
}

/** The name a sentence uses for a field. */
export function fieldName(f: ConfigField): string {
  if (f.accessibleName !== undefined) return f.accessibleName;
  return (
    f.label
      .replace(/\.\.\.$/, "")
      .replace(/:$/, "")
      .trim() || f.key
  );
}

export type FieldRead =
  | { readonly ok: true; readonly value: ConfigValue }
  | { readonly ok: false; readonly problem: string };

const numberOf = (v: ItemFields[string] | undefined): number | null =>
  typeof v === "number" ? v : typeof v === "boolean" ? (v ? 1 : 0) : null;

/** Whether an option of the field is text (true), a number (false), or either (null). */
function expectsText(f: ConfigField, name: string): boolean | null {
  if (f.kind === "text" || f.kind === "multiline") return true;
  if (f.font !== undefined) return name === f.font.name;
  // A fixed value is shown whatever the engine holds.
  if (f.state === "fixed" && f.fixedValue !== undefined) return null;
  return false;
}

/** The options a field names that the engine's result does not hold, or holds as the wrong kind. */
export function missingOptions(options: ItemFields, f: ConfigField): string[] {
  const out: string[] = [];
  for (const name of f.options) {
    const v = options[name];
    const text = expectsText(f, name);
    if (v === undefined || (text !== null && text !== v instanceof Uint8Array)) out.push(name);
  }
  return out;
}

/**
 * A field's value as the engine holds it, or a sentence saying why it
 * cannot be shown (an option missing from the engine's result, or a value
 * no choice stands for). A fixed field with a value of its own shows that.
 */
export function readField(options: ItemFields, f: ConfigField, encoding: Encoding): FieldRead {
  if (f.state === "fixed" && f.fixedValue !== undefined) return { ok: true, value: f.fixedValue };
  const missing = missingOptions(options, f);
  if (missing.length > 0) {
    return {
      ok: false,
      problem: `${fieldName(f)}: the engine did not give the option ${missing.join(", ")}.`,
    };
  }
  const first = f.options[0] ?? "";
  const v = options[first];
  switch (f.kind) {
    case "flag":
      return { ok: true, value: numberOf(v) !== 0 };
    case "number":
      return { ok: true, value: String(numberOf(v) ?? 0) };
    case "text":
    case "multiline":
      return { ok: true, value: v instanceof Uint8Array ? decodeBytes(v, encoding) : "" };
    case "colour":
      return { ok: true, value: rgbToCss(numberOf(v) ?? 0) };
    case "choice": {
      const n = numberOf(v) ?? 0;
      const choices = f.choices ?? [];
      const index = f.choiceValues === undefined ? n : f.choiceValues.indexOf(n);
      if (Number.isInteger(index) && index >= 0 && index < choices.length) {
        return { ok: true, value: index };
      }
      if (f.otherChoice !== undefined) return { ok: true, value: f.otherChoice };
      return {
        ok: false,
        problem: `${fieldName(f)}: the engine gave ${n}, which is none of its choices.`,
      };
    }
    case "font": {
      const p = f.font;
      if (p === undefined) return { ok: false, problem: `${fieldName(f)}: no font parts.` };
      const name = options[p.name];
      return {
        ok: true,
        value: {
          name: name instanceof Uint8Array ? decodeBytes(name, encoding) : "",
          height: String(numberOf(options[p.height]) ?? 0),
          weight: String(numberOf(options[p.weight]) ?? 0),
          italic: p.italic === undefined ? false : numberOf(options[p.italic]) !== 0,
          charset: String(numberOf(options[p.charset]) ?? 0),
        },
      };
    }
  }
}

/** The font parts' options, in the order MUSHclient's page lists them. */
export function fontOptions(p: FontParts): string[] {
  return [p.name, p.height, p.weight, ...(p.italic === undefined ? [] : [p.italic]), p.charset];
}

export type FieldEdits = Readonly<Record<string, ConfigValue>>;

type Changes = Record<string, ItemFields[string]>;

/** A whole number from `min` to `max` as typed, or null. */
function wholeNumber(typed: string, min: number, max: number): number | null {
  const text = typed.trim();
  if (!/^[+-]?\d+$/.test(text)) return null;
  const n = Number(text);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
}

const isFont = (v: ConfigValue): v is FontValue =>
  typeof v === "object" &&
  v !== null &&
  typeof v.name === "string" &&
  typeof v.height === "string" &&
  typeof v.weight === "string" &&
  typeof v.italic === "boolean" &&
  typeof v.charset === "string";

const sameBytes = (a: Uint8Array, b: ItemFields[string] | undefined): boolean =>
  b instanceof Uint8Array && a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * A text value as it is kept: trimmed where MUSHclient trims it, checked
 * for line breaks in a one-line field and for MUSHclient's length limit.
 * Returns the text, or a sentence.
 */
function checkedText(
  f: ConfigField,
  label: string,
  edit: string,
  encoding: Encoding,
): { readonly text: string } | { readonly problem: string } {
  const text = f.trim === true ? edit.trim() : edit;
  if (f.kind === "text" && /[\r\n]/.test(text)) {
    return { problem: `${label}: give one line, with no line breaks.` };
  }
  if (f.maxLength !== undefined && encodeText(text, encoding).length > f.maxLength) {
    const what = f.maxLength === 1 ? "one character" : `${f.maxLength} characters`;
    return { problem: `${label}: give at most ${what}.` };
  }
  return { text };
}

/** Adds one text option's change, unless the edit is what the engine holds. */
function textChange(
  out: Changes,
  name: string,
  text: string,
  current: ItemFields,
  encoding: Encoding,
): void {
  const now = current[name];
  if (now instanceof Uint8Array && decodeBytes(now, encoding) === text) return;
  const bytes = encodeText(text, encoding);
  if (!sameBytes(bytes, now)) out[name] = bytes;
}

/** Adds one numeric option's change, unless it is what the engine holds. */
function numberChange(out: Changes, name: string, n: number, current: ItemFields): void {
  if (numberOf(current[name]) !== n) out[name] = n;
}

/**
 * The options to send for what the player set on some fields: only live
 * fields, only the options that differ from `current`, each value checked
 * first (a whole number in MUSHclient's range, a choice that exists, a
 * colour, one line of text where one is wanted). Returns the changes, or a
 * sentence naming the first value that is not allowed. An edit for a key
 * no field has, or for a stored or fixed field, is ignored.
 */
export function fieldChanges(
  fields: readonly ConfigField[],
  current: ItemFields,
  edits: FieldEdits,
  encoding: Encoding,
): { readonly changes: ItemFields } | { readonly problem: string } {
  const out: Changes = {};
  for (const f of fields) {
    const edit = edits[f.key];
    if (edit === undefined || f.state !== "live") continue;
    const label = fieldName(f);
    const name = f.options[0] ?? f.key;
    switch (f.kind) {
      case "flag":
        if (typeof edit !== "boolean") return { problem: `${label}: give on or off.` };
        numberChange(out, name, edit ? 1 : 0, current);
        break;
      case "number": {
        const min = f.min ?? 0;
        const max = f.max ?? 2147483647;
        const n = typeof edit === "string" ? wholeNumber(edit, min, max) : null;
        if (n === null) return { problem: `${label}: give a whole number from ${min} to ${max}.` };
        numberChange(out, name, n, current);
        break;
      }
      case "text":
      case "multiline": {
        if (typeof edit !== "string") return { problem: `${label}: give text.` };
        const t = checkedText(f, label, edit, encoding);
        if ("problem" in t) return t;
        textChange(out, name, t.text, current, encoding);
        break;
      }
      case "choice": {
        const count = f.choices?.length ?? 0;
        if (typeof edit !== "number" || !Number.isInteger(edit) || edit < 0 || edit >= count) {
          return { problem: `${label}: choose one of the ${count} choices.` };
        }
        const value = f.choiceValues?.[edit] ?? edit;
        // A value no choice stands for, shown as the "other" choice, is kept
        // while that choice stays chosen.
        if (f.choiceValues !== undefined && f.otherChoice === edit) {
          const now = numberOf(current[name]);
          if (now !== null && !f.choiceValues.includes(now)) break;
        }
        numberChange(out, name, value, current);
        break;
      }
      case "colour":
        if (typeof edit !== "string" || !/^#[0-9a-f]{6}$/i.test(edit.trim())) {
          return { problem: `${label}: give a colour as #rrggbb.` };
        }
        numberChange(out, name, cssToRgb(edit), current);
        break;
      case "font": {
        const p = f.font;
        if (p === undefined || !isFont(edit)) return { problem: `${label}: give a font.` };
        const fontName = edit.name.trim();
        if (fontName === "") return { problem: `${label}: give the font's name.` };
        const height = wholeNumber(edit.height, 1, 1000);
        if (height === null) {
          return { problem: `${label}: give a size from 1 to 1000 points.` };
        }
        const weight = wholeNumber(edit.weight, 0, 1000);
        if (weight === null) return { problem: `${label}: give a weight from 0 to 1000.` };
        const charset = wholeNumber(edit.charset, 0, 65536);
        if (charset === null) {
          return { problem: `${label}: give a character set from 0 to 65536.` };
        }
        textChange(out, p.name, fontName, current, encoding);
        numberChange(out, p.height, height, current);
        numberChange(out, p.weight, weight, current);
        if (p.italic !== undefined) numberChange(out, p.italic, edit.italic ? 1 : 0, current);
        numberChange(out, p.charset, charset, current);
        break;
      }
    }
  }
  return { changes: out };
}
