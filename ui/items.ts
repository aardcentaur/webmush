// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The fields of a trigger, alias, timer and variable as the editors show
// them, without the DOM: each field's MUSHclient label and grouping, how an
// item's attributes (as the engine gives them, by the world file's names)
// become the editor's values, and how the player's edits become the fields a
// request carries: only those that changed, each checked first where
// MUSHclient's own dialog checks it.
//
// Where MUSHclient packs several controls into one attribute the editor
// shows the controls and packs them as MUSHclient's dialog does: a
// trigger's style conditions are `match_style` (text colour << 4 and back
// colour << 8 with "match" flags), and the styles it sets are `new_style`
// (bold 1, underline 2, italic 4). A packed field is sent only when one of
// its controls changed, so bits the dialog does not show are kept.

import type { Encoding } from "../protocol/envelope.ts";
import type { ItemFields, ItemType } from "../protocol/requests.ts";
import { cssToRgb, decodeBytes, encodeText, rgbToCss } from "./text.ts";

export type FieldKind = "text" | "multiline" | "flag" | "number" | "choice" | "tristate" | "colour";

export interface FieldSpec {
  /** The attribute's name, or for a packed attribute the control's own name. */
  readonly key: string;
  /** MUSHclient's label for the control. */
  readonly label: string;
  readonly kind: FieldKind;
  /** The group of controls it sits with in MUSHclient's dialog. */
  readonly section: string;
  /** For numbers: MUSHclient's range, and whether fractions are allowed. */
  readonly min?: number;
  readonly max?: number;
  readonly fraction?: boolean;
  /** For choices: the labels, by value. */
  readonly choices?: readonly string[];
  /** Set when the field is given when the item is added and fixed after (a variable's name). */
  readonly fixed?: boolean;
  /** A short explanation shown beside the control. */
  readonly hint?: string;
}

/**
 * Where a trigger, alias or timer sends its text, by MUSHclient's numbers
 * (the send-to list in OtherTypes.h).
 */
export const SEND_TO_CHOICES: readonly string[] = [
  "World",
  "Command window",
  "Output",
  "Status line",
  "Notepad (new)",
  "Notepad (append)",
  "Log file",
  "Notepad (replace)",
  "Command queue",
  "Variable",
  "Execute",
  "Speedwalk",
  "Script",
  "World (immediate)",
  "Script (after omit)",
];

/** The eight ANSI colours, in MUSHclient's order, after "any" for a style condition. */
const MATCH_COLOURS = [
  "(any)",
  "Black",
  "Red",
  "Green",
  "Yellow",
  "Blue",
  "Magenta",
  "Cyan",
  "White",
];

/** "Change colour to": no change, the sixteen custom colours, or another colour. */
const CHANGE_COLOURS = [
  "(no change)",
  ...Array.from({ length: 16 }, (_, i) => `Custom${i + 1}`),
  "Other ...",
];

const TRISTATE_HINT = "Ticked: must be; unticked: must not be; neither: either.";

const S = (key: string, label: string, section: string, more: Partial<FieldSpec> = {}) =>
  ({ key, label, kind: "text", section, ...more }) as FieldSpec;
const flag = (key: string, label: string, section: string) =>
  ({ key, label, kind: "flag", section }) as FieldSpec;

const TRIGGER_FIELDS: readonly FieldSpec[] = [
  S("match", "Trigger:", "Trigger"),
  flag("regexp", "Regular expression", "Trigger"),
  flag("ignore_case", "Ignore case", "Trigger"),
  flag("multi_line", "Multi-line", "Trigger"),
  S("lines_to_match", "Lines to match:", "Trigger", { kind: "number", min: 0, max: 200 }),
  S("match_text_colour", "Text colour:", "Match", { kind: "choice", choices: MATCH_COLOURS }),
  S("match_back_colour", "Background colour:", "Match", {
    kind: "choice",
    choices: MATCH_COLOURS,
  }),
  S("match_bold", "Bold", "Match", { kind: "tristate", hint: TRISTATE_HINT }),
  S("match_italic", "Italic", "Match", { kind: "tristate" }),
  S("match_inverse", "Inverse", "Match", { kind: "tristate" }),
  S("send", "Send:", "Send", { kind: "multiline" }),
  S("send_to", "Send to:", "Send", { kind: "choice", choices: SEND_TO_CHOICES }),
  S("variable", "Variable:", "Send", { hint: "For Send to: Variable." }),
  S("sequence", "Sequence:", "Send", { kind: "number", min: 0, max: 10000 }),
  S("name", "Label:", "Send"),
  S("script", "Script:", "Send", { hint: "The name of a script function to call." }),
  S("group", "Group:", "Send"),
  flag("enabled", "Enabled", "Options"),
  flag("keep_evaluating", "Keep evaluating", "Options"),
  flag("omit_from_output", "Omit from output", "Options"),
  flag("omit_from_log", "Omit from log file", "Options"),
  flag("repeat", "Repeat on same line", "Options"),
  flag("expand_variables", "Expand variables", "Options"),
  flag("one_shot", "One-shot", "Options"),
  flag("temporary", "Temporary", "Options"),
  flag("lowercase_wildcard", "Lower-case wildcard", "Options"),
  S("clipboard_arg", "Copy wildcard:", "Options", {
    kind: "choice",
    choices: ["(none)", ...Array.from({ length: 10 }, (_, i) => String(i + 1))],
  }),
  S("custom_colour", "Change colour to:", "Change colour and style", {
    kind: "choice",
    choices: CHANGE_COLOURS,
  }),
  S("colour_change_type", "Change:", "Change colour and style", {
    kind: "choice",
    choices: ["Both", "Foreground", "Background"],
  }),
  S("other_text_colour", "Other text colour:", "Change colour and style", {
    kind: "colour",
    hint: "Used when the colour is Other.",
  }),
  S("other_back_colour", "Other background colour:", "Change colour and style", {
    kind: "colour",
  }),
  flag("make_bold", "Bold", "Change colour and style"),
  flag("make_italic", "Italic", "Change colour and style"),
  flag("make_underline", "Underline", "Change colour and style"),
  S("sound", "Sound:", "Sound", { hint: "A sound file's path." }),
  flag("sound_if_inactive", "Only if inactive", "Sound"),
];

const ALIAS_FIELDS: readonly FieldSpec[] = [
  S("match", "Alias:", "Alias"),
  flag("regexp", "Regular expression", "Alias"),
  flag("ignore_case", "Ignore case", "Alias"),
  S("send", "Send:", "Send", { kind: "multiline" }),
  S("send_to", "Send to:", "Send", { kind: "choice", choices: SEND_TO_CHOICES }),
  S("variable", "Variable:", "Send", { hint: "For Send to: Variable." }),
  S("sequence", "Sequence:", "Send", { kind: "number", min: 0, max: 10000 }),
  S("name", "Label:", "Send"),
  S("script", "Script:", "Send", { hint: "The name of a script function to call." }),
  S("group", "Group:", "Send"),
  flag("enabled", "Enabled", "Options"),
  flag("keep_evaluating", "Keep evaluating", "Options"),
  flag("echo_alias", "Echo alias", "Options"),
  flag("expand_variables", "Expand variables", "Options"),
  flag("omit_from_output", "Omit from output", "Options"),
  flag("omit_from_log", "Omit from log file", "Options"),
  flag("omit_from_command_history", "Omit from command history", "Options"),
  flag("menu", "Menu", "Options"),
  flag("one_shot", "One-shot", "Options"),
  flag("temporary", "Temporary", "Options"),
];

const hours = { kind: "number", min: 0, max: 23 } as const;
const minutes = { kind: "number", min: 0, max: 59 } as const;
const seconds = { kind: "number", min: 0, max: 59.99999, fraction: true } as const;

const TIMER_FIELDS: readonly FieldSpec[] = [
  S("at_time", "Fire:", "Time", { kind: "choice", choices: ["Every interval", "At the time"] }),
  S("every_hour", "Every hours:", "Time", hours),
  S("every_minute", "minutes:", "Time", minutes),
  S("every_second", "seconds:", "Time", seconds),
  S("at_hour", "At hour:", "Time", hours),
  S("at_minute", "minute:", "Time", minutes),
  S("at_second", "second:", "Time", seconds),
  S("offset_hour", "Offset hours:", "Time", hours),
  S("offset_minute", "minutes:", "Time", minutes),
  S("offset_second", "seconds:", "Time", seconds),
  S("send", "Send:", "Send", { kind: "multiline" }),
  S("send_to", "Send to:", "Send", { kind: "choice", choices: SEND_TO_CHOICES }),
  S("variable", "Variable:", "Send", { hint: "For Send to: Variable." }),
  S("name", "Label:", "Send"),
  S("script", "Script:", "Send", { hint: "The name of a script function to call." }),
  S("group", "Group:", "Send"),
  flag("enabled", "Enabled", "Options"),
  flag("one_shot", "One-shot", "Options"),
  flag("temporary", "Temporary", "Options"),
  flag("active_closed", "Active when disconnected", "Options"),
  flag("omit_from_output", "Omit from output", "Options"),
  flag("omit_from_log", "Omit from log file", "Options"),
];

const VARIABLE_FIELDS: readonly FieldSpec[] = [
  S("name", "Name:", "Variable", { fixed: true }),
  S("contents", "Contents:", "Variable", { kind: "multiline" }),
];

/** Each kind's fields, in the order the editor shows them. */
export const ITEM_FIELDS: Readonly<Record<ItemType, readonly FieldSpec[]>> = {
  trigger: TRIGGER_FIELDS,
  alias: ALIAS_FIELDS,
  timer: TIMER_FIELDS,
  variable: VARIABLE_FIELDS,
};

/** The singular and plural words for each kind, as the page says them. */
export const ITEM_WORDS: Readonly<Record<ItemType, { one: string; many: string }>> = {
  trigger: { one: "trigger", many: "Triggers" },
  alias: { one: "alias", many: "Aliases" },
  timer: { one: "timer", many: "Timers" },
  variable: { one: "variable", many: "Variables" },
};

/** A control's value: text (and numbers as typed), a flag, a choice's index, a tri-state, a colour. */
export type EditorValue = string | boolean | number;
export type EditorValues = Record<string, EditorValue>;

// `iMatch` and `iStyle` bits (OtherTypes.h).
const HILITE = 0x0001;
const UNDERLINE = 0x0002;
const BLINK = 0x0004;
const INVERSE = 0x0008;
const MATCH_TEXT = 0x0080;
const MATCH_BACK = 0x0800;
const MATCH_HILITE = 0x1000;
const MATCH_BLINK = 0x4000;
const MATCH_INVERSE = 0x8000;

/** The controls packed into `match_style`, and into `new_style`. */
const MATCH_KEYS = [
  "match_text_colour",
  "match_back_colour",
  "match_bold",
  "match_italic",
  "match_inverse",
];
const STYLE_KEYS = ["make_bold", "make_italic", "make_underline"];

const num = (v: unknown, fallback = 0): number =>
  typeof v === "number" && Number.isFinite(v) ? v : typeof v === "boolean" ? (v ? 1 : 0) : fallback;

const tristate = (m: number, match: number, bit: number): string =>
  (m & match) === 0 ? "any" : (m & bit) !== 0 ? "on" : "off";

/** The number as the field shows it: seconds keep their fraction, others are whole. */
function showNumber(n: number): string {
  return Number.isInteger(n) ? String(n) : String(Math.round(n * 100000) / 100000);
}

/** An item's attributes as the editor's values. Absent attributes take MUSHclient's defaults. */
export function editorValues(type: ItemType, item: ItemFields, encoding: Encoding): EditorValues {
  const out: EditorValues = {};
  for (const f of ITEM_FIELDS[type]) {
    const v = item[f.key];
    switch (f.kind) {
      case "text":
      case "multiline":
        out[f.key] = v instanceof Uint8Array ? decodeBytes(v, encoding) : "";
        break;
      case "flag":
        out[f.key] =
          typeof v === "boolean" ? v : typeof v === "number" ? v !== 0 : f.key === "enabled";
        break;
      case "number":
        out[f.key] = showNumber(num(v, f.key === "sequence" ? 100 : 0));
        break;
      case "choice":
        out[f.key] = num(v);
        break;
      case "colour":
        out[f.key] = rgbToCss(num(v));
        break;
      case "tristate":
        break;
    }
  }
  if (type === "trigger") {
    const m = num(item["match_style"]);
    out["match_text_colour"] = (m & MATCH_TEXT) === 0 ? 0 : ((m >> 4) & 7) + 1;
    out["match_back_colour"] = (m & MATCH_BACK) === 0 ? 0 : ((m >> 8) & 7) + 1;
    out["match_bold"] = tristate(m, MATCH_HILITE, HILITE);
    out["match_italic"] = tristate(m, MATCH_BLINK, BLINK);
    out["match_inverse"] = tristate(m, MATCH_INVERSE, INVERSE);
    const s = num(item["new_style"]);
    out["make_bold"] = (s & HILITE) !== 0;
    out["make_italic"] = (s & BLINK) !== 0;
    out["make_underline"] = (s & UNDERLINE) !== 0;
  }
  return out;
}

/** The values of a new item: MUSHclient's defaults. */
export function newItemValues(type: ItemType, encoding: Encoding): EditorValues {
  return editorValues(type, type === "variable" ? {} : { enabled: true, sequence: 100 }, encoding);
}

/** `match_style` as MUSHclient's trigger dialog packs it from its controls. */
function packMatch(v: EditorValues): number {
  let m = 0;
  const text = num(v["match_text_colour"]);
  if (text > 0) m |= MATCH_TEXT | (((text - 1) & 7) << 4);
  const back = num(v["match_back_colour"]);
  if (back > 0) m |= MATCH_BACK | (((back - 1) & 7) << 8);
  const tri = (key: string, match: number, bit: number) => {
    const t = v[key];
    if (t === "on") m |= match | bit;
    else if (t === "off") m |= match;
  };
  tri("match_bold", MATCH_HILITE, HILITE);
  tri("match_italic", MATCH_BLINK, BLINK);
  tri("match_inverse", MATCH_INVERSE, INVERSE);
  return m;
}

function packStyle(v: EditorValues): number {
  return (
    (v["make_bold"] === true ? HILITE : 0) |
    (v["make_italic"] === true ? BLINK : 0) |
    (v["make_underline"] === true ? UNDERLINE : 0)
  );
}

/** A label, variable or script name as MUSHclient's dialogs require it. */
const LABEL_RE = /^[A-Za-z][A-Za-z0-9_]*$/;

/** The first problem MUSHclient's own dialog would refuse the values for, or null. */
function problemWith(type: ItemType, v: EditorValues, adding: boolean): string | null {
  for (const f of ITEM_FIELDS[type]) {
    if (f.kind !== "number") continue;
    const text = String(v[f.key] ?? "").trim();
    const n = Number(text);
    const min = f.min ?? -Infinity;
    const max = f.max ?? Infinity;
    if (
      text === "" ||
      !Number.isFinite(n) ||
      (!f.fraction && !Number.isInteger(n)) ||
      n < min ||
      n > max
    ) {
      const what = f.fraction ? "a number" : "a whole number";
      return `${f.label.replace(/:$/, "")}: give ${what} from ${min} to ${max}.`;
    }
  }
  const text = (k: string) => String(v[k] ?? "").trim();
  if (type === "variable") {
    if (adding && !LABEL_RE.test(text("name"))) {
      return "The name must start with a letter and hold only letters, numbers and underscores.";
    }
    return null;
  }
  if (adding && text("name") !== "" && !LABEL_RE.test(text("name"))) {
    return "The label must start with a letter and hold only letters, numbers and underscores.";
  }
  if (type !== "timer" && String(v["match"] ?? "") === "") {
    return `The ${type === "trigger" ? "trigger" : "alias"} text cannot be empty.`;
  }
  if (num(v["send_to"]) === 9) {
    if (text("variable") === "") return "When sending to a variable, give the variable's name.";
    if (!LABEL_RE.test(text("variable"))) {
      return "The variable name must start with a letter and hold only letters, numbers and underscores.";
    }
  }
  if (text("script") !== "" && !/^[A-Za-z_][A-Za-z0-9_.:]*$/.test(text("script"))) {
    return "The script name must start with a letter and hold only letters, numbers, underscores, dots and colons.";
  }
  if (type === "timer" && num(v["at_time"]) === 0) {
    const secs = (h: string, m: string, s: string) =>
      (Number(v[h]) * 60 + Number(v[m])) * 60 + Number(v[s]);
    const every = secs("every_hour", "every_minute", "every_second");
    if (every <= 0) return "The timer interval must be greater than zero.";
    if (secs("offset_hour", "offset_minute", "offset_second") >= every) {
      return "The timer offset must be less than the timer interval.";
    }
  }
  if (type === "timer" && String(v["send"] ?? "") === "" && text("script") === "") {
    return "The timer's Send text cannot be blank unless you name a script function.";
  }
  return null;
}

/** One value as the engine takes it. */
function fieldValue(
  f: FieldSpec,
  v: EditorValue | undefined,
  encoding: Encoding,
): ItemFields[string] {
  switch (f.kind) {
    case "text":
    case "multiline":
      return encodeText(String(v ?? ""), encoding);
    case "flag":
      return v === true;
    case "number":
      return Number(String(v ?? "0").trim());
    case "choice":
      return f.key === "at_time" ? num(v) === 1 : num(v);
    case "colour":
      return cssToRgb(String(v ?? "#000000"));
    case "tristate":
      return 0;
  }
}

const same = (a: EditorValue | undefined, b: EditorValue | undefined, f: FieldSpec): boolean =>
  f.kind === "number" ? Number(String(a).trim()) === Number(String(b).trim()) : a === b;

/**
 * The fields to send for what the player set. Adding: every field the
 * editor shows (a label left empty is left out, so the engine names the
 * item). Changing: only those that differ from `before`, and never the
 * label. Returns the fields, or a sentence saying what MUSHclient's dialog
 * would refuse.
 */
export function itemChanges(
  type: ItemType,
  values: EditorValues,
  before: EditorValues | null,
  encoding: Encoding,
): { readonly fields: ItemFields } | { readonly problem: string } {
  const adding = before === null;
  const problem = problemWith(type, values, adding);
  if (problem !== null) return { problem };
  const fields: Record<string, ItemFields[string]> = {};
  for (const f of ITEM_FIELDS[type]) {
    if (MATCH_KEYS.includes(f.key) || STYLE_KEYS.includes(f.key)) continue;
    if (f.fixed && !adding) continue;
    // An item added without a label gets none; an edit may clear one, as
    // MUSHclient's dialog allows.
    if (
      adding &&
      f.key === "name" &&
      type !== "variable" &&
      String(values["name"] ?? "").trim() === ""
    ) {
      continue;
    }
    if (!adding && same(values[f.key], before[f.key], f)) continue;
    const value = f.key === "name" ? String(values[f.key] ?? "").trim() : values[f.key];
    fields[f.key] = fieldValue(f, value, encoding);
  }
  if (type === "trigger") {
    const changed = (keys: string[]) => adding || keys.some((k) => values[k] !== before[k]);
    if (changed(MATCH_KEYS)) fields["match_style"] = packMatch(values);
    if (changed(STYLE_KEYS)) fields["new_style"] = packStyle(values);
  }
  return { fields };
}

// ---------------------------------------------------------------------------
// Trying a line against a pattern

/** The fields a pattern test sends: the pattern and its flags, as the editor holds them now. */
export function patternFields(
  type: "trigger" | "alias",
  values: EditorValues,
  encoding: Encoding,
): ItemFields {
  return {
    match: encodeText(String(values["match"] ?? ""), encoding),
    regexp: values["regexp"] === true,
    ignore_case: values["ignore_case"] === true,
    ...(type === "trigger" ? { multi_line: values["multi_line"] === true } : {}),
  };
}

/** What a pattern test found, in words: whether it matched, each wildcard, or why not. */
export function describeTest(
  result: {
    readonly matched: boolean;
    readonly wildcards: readonly Uint8Array[];
    readonly named: readonly { readonly name: Uint8Array; readonly value: Uint8Array }[];
    readonly problem: string | null;
  },
  encoding: Encoding,
): string[] {
  if (result.problem !== null) {
    return [`No match: the matcher gave up (${result.problem}), which counts as no match.`];
  }
  if (!result.matched) return ["No match."];
  const out = ["Matched."];
  result.wildcards.forEach((w, i) => {
    if (i > 0) out.push(`%${i} = “${decodeBytes(w, encoding)}”`);
  });
  for (const n of result.named) {
    out.push(`%<${decodeBytes(n.name, encoding)}> = “${decodeBytes(n.value, encoding)}”`);
  }
  return out;
}

/**
 * Where PCRE stopped in a pattern, for the player: the pattern with a
 * caret under the byte it stopped at (for a pattern that is not a regular
 * expression, the offset is into the expression made from it, so no caret).
 */
export function patternErrorText(
  message: string,
  offset: number,
  pattern: string,
  regexp: boolean,
): string[] {
  const head = `The pattern does not compile: ${message} (at character ${offset + 1}).`;
  if (!regexp || offset > pattern.length) return [head];
  return [head, pattern, `${" ".repeat(offset)}^`];
}
