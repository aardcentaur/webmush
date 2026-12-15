// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// `ExportXML`, `ImportXML` and `Reset` (methods_xml.cpp).
//
// `ExportXML (type, name)` writes one item of the calling owner as MUSHclient
// writes it in a world file (xml_save_world.cpp's Save_One_* functions,
// between `<triggers>` and `</triggers>` and the like, with no prolog): type
// 0 a trigger, 1 an alias, 2 a timer, 4 a variable (each by label, trimmed and
// without regard to case), 3 a macro and 5 a keypad key (the world's, by
// their names in MUSHclient's tables, without regard to case). Anything
// else, or no such item, gives "".
//
// `ImportXML (xml)` loads triggers, aliases, timers, variables, and for the
// world's script macros, colours, keypad keys and print styles, as
// Load_World_XML loads them with ImportXML's mask: an item with the label of
// one the owner has replaces it, an unlabelled one identical to one the owner
// has is left out, and an item in error is skipped with a warning. It returns
// how many were loaded (left-out duplicates included), or -1 when the text is
// not MUSHclient XML or does not load; items loaded before the error stay.
// Warnings, and the reason it did not load, are written to the output as
// MUSHclient writes them (`[WARNING] Clipboard` and `Line n: message
// (type)`). Text has no file, so its includes are not loaded. Called by a
// plugin, macros, colours, keypad and printing are refused ("cannot be used
// inside a plugin") and the plugin's timers are reset afterwards; called by
// the world, every plugin's `OnPluginListChanged` runs afterwards.
//
// `Reset` is MUSHclient's soft reset of MXP: the style of MUD text that
// follows goes back to the default (ANSI code 0), and MXP is switched off.
// WebMUSH has no MXP, so only the style is reset; nothing happens while not
// connected.

import type { NoteStyle } from "../../api/core.ts";
import type {
  AliasDescription,
  ByteString,
  KeyDescription,
  MacroDescription,
  TimerDescription,
  TriggerDescription,
  VariableDescription,
  WorldDescription,
} from "../../api/loader.ts";
import type { OwnerModel } from "../../api/model.ts";
import type { WorldContext } from "../../api/world.ts";
import { bytes } from "../bytes.ts";
import type { ScriptSession } from "../session.ts";
import {
  aliasFields,
  describeAlias,
  describeTimer,
  describeTrigger,
  timerFields,
  triggerFields,
} from "../world-model.ts";
import { importXml } from "../xml/loader.ts";
import { KEYPAD_NAMES, MACRO_NAMES } from "../xml/tables.ts";
import { colourToName } from "../xml/writer.ts";
import { ctx, done, lstr, num, type Registry, str, toShort } from "./common.ts";

const NL = "\r\n";
const BLACK = 0x000000;
/** orangered and burlywood, as COLORREF. */
const ORANGE_RED = 0x0045ff;
const BURLYWOOD = 0x87b8de;

// ------------------------------------------------------------------ writing

/** `FixHTMLString`. */
function fixString(s: ByteString): ByteString {
  return s.replace(/[<>&"]/g, (c) =>
    c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === "&" ? "&amp;" : "&quot;",
  );
}

/** `FixHTMLMultilineString`: quotes left alone, tabs written as `&#9;`. */
function fixMultiline(s: ByteString): ByteString {
  return s.replace(/[<>&\t]/g, (c) =>
    c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === "&" ? "&amp;" : "&#9;",
  );
}

/** The Save_XML_* writers. */
class Out {
  s = "";
  write(t: string): void {
    this.s += t;
  }
  #attr(name: string, value: string, sameLine: boolean): void {
    this.s += sameLine ? `${name}="${value}" ` : `   ${name}="${value}"${NL}`;
  }
  number(name: string, n: number, sameLine = false): void {
    if (n) this.#attr(name, String(Math.trunc(n)), sameLine);
  }
  boolean(name: string, b: boolean, sameLine = false): void {
    if (b) this.#attr(name, "y", sameLine);
  }
  string(name: string, v: ByteString, sameLine = false): void {
    if (v !== "") this.#attr(name, fixString(v.split(NL).join(" ")), sameLine);
  }
  /** `Save_XML_double`: "%.2f", always written. */
  double(name: string, x: number, sameLine = false): void {
    this.string(name, x.toFixed(2), sameLine);
  }
  colour(name: string, c: number, sameLine = false): void {
    this.string(name, colourToName(c), sameLine);
  }
  multi(name: string, v: ByteString): void {
    if (v !== "") this.s += `  <${name}>${fixMultiline(v)}</${name}>${NL}`;
  }
}

function saveTrigger(o: Out, t: TriggerDescription): void {
  o.write(`  <trigger${NL}`);
  o.number("back_colour", t.back_colour);
  o.boolean("bold", t.bold);
  o.number("clipboard_arg", t.clipboard_arg);
  o.number("custom_colour", t.custom_colour);
  o.number("colour_change_type", t.colour_change_type);
  o.boolean("enabled", t.enabled);
  o.boolean("expand_variables", t.expand_variables);
  o.string("group", t.group);
  o.boolean("ignore_case", t.ignore_case);
  o.boolean("inverse", t.inverse);
  o.boolean("italic", t.italic);
  o.number("lines_to_match", t.lines_to_match);
  o.boolean("keep_evaluating", t.keep_evaluating);
  o.boolean("make_bold", t.make_bold);
  o.boolean("make_italic", t.make_italic);
  o.boolean("make_underline", t.make_underline);
  o.string("match", t.match);
  o.boolean("match_back_colour", t.match_back_colour);
  o.boolean("match_bold", t.match_bold);
  o.boolean("match_inverse", t.match_inverse);
  o.boolean("match_italic", t.match_italic);
  o.boolean("match_text_colour", t.match_text_colour);
  o.boolean("match_underline", t.match_underline);
  o.boolean("multi_line", t.multi_line);
  o.string("name", t.name);
  o.boolean("one_shot", t.one_shot);
  o.boolean("omit_from_log", t.omit_from_log);
  o.boolean("omit_from_output", t.omit_from_output);
  o.boolean("regexp", t.regexp);
  o.boolean("repeat", t.repeat);
  o.string("script", t.script);
  o.number("send_to", t.send_to);
  o.number("sequence", t.sequence);
  o.string("sound", t.sound);
  o.boolean("sound_if_inactive", t.sound_if_inactive);
  o.boolean("lowercase_wildcard", t.lowercase_wildcard);
  o.boolean("temporary", t.temporary);
  o.number("text_colour", t.text_colour);
  o.number("user", t.user);
  o.string("variable", t.variable);
  if (t.other_text_colour) o.colour("other_text_colour", t.other_text_colour);
  if (t.other_back_colour) o.colour("other_back_colour", t.other_back_colour);
  o.write(`  >${NL}`);
  o.multi("send", t.send);
  o.write(`  </trigger>${NL}`);
}

function saveAlias(o: Out, a: AliasDescription): void {
  o.write(`  <alias${NL}`);
  o.string("name", a.name);
  o.string("script", a.script);
  o.string("match", a.match);
  o.boolean("enabled", a.enabled);
  o.boolean("echo_alias", a.echo_alias);
  o.boolean("expand_variables", a.expand_variables);
  o.string("group", a.group);
  o.string("variable", a.variable);
  o.boolean("omit_from_command_history", a.omit_from_command_history);
  o.boolean("omit_from_log", a.omit_from_log);
  o.boolean("regexp", a.regexp);
  o.number("send_to", a.send_to);
  o.boolean("omit_from_output", a.omit_from_output);
  o.boolean("one_shot", a.one_shot);
  o.boolean("menu", a.menu);
  o.boolean("ignore_case", a.ignore_case);
  o.boolean("keep_evaluating", a.keep_evaluating);
  o.number("sequence", a.sequence);
  o.boolean("temporary", a.temporary);
  o.number("user", a.user);
  o.write(`  >${NL}`);
  o.multi("send", a.send);
  o.write(`  </alias>${NL}`);
}

function saveTimer(o: Out, t: TimerDescription): void {
  o.write("  <timer ");
  o.string("name", t.name, true);
  o.string("script", t.script, true);
  o.boolean("enabled", t.enabled, true);
  o.number("hour", t.hour, true);
  o.number("minute", t.minute, true);
  o.double("second", t.second, true);
  o.number("offset_hour", t.offset_hour, true);
  o.number("offset_minute", t.offset_minute, true);
  o.double("offset_second", t.offset_second, true);
  o.number("send_to", t.send_to);
  o.boolean("temporary", t.temporary);
  o.number("user", t.user);
  o.boolean("at_time", t.at_time, true);
  o.string("group", t.group, true);
  o.string("variable", t.variable);
  o.boolean("one_shot", t.one_shot, true);
  o.boolean("omit_from_output", t.omit_from_output, true);
  o.boolean("omit_from_log", t.omit_from_log, true);
  o.boolean("active_closed", t.active_closed, true);
  o.write(`>${NL}`);
  o.multi("send", t.send);
  o.write(`${NL}  </timer>${NL}`);
}

// What a world has before its file says otherwise (`setupstrings` and the
// document's constructor): the macros' texts and kinds, and the keypad.
const DEFAULT_MACROS: Readonly<Record<string, readonly [ByteString, string]>> = {
  up: ["up", "send_now"],
  down: ["down", "send_now"],
  north: ["north", "send_now"],
  south: ["south", "send_now"],
  east: ["east", "send_now"],
  west: ["west", "send_now"],
  examine: ["examine ", "replace"],
  look: ["look ", "replace"],
  page: ["page ", "replace"],
  say: ["say ", "replace"],
  whisper: ["whisper ", "replace"],
  doing: ["DOING", "send_now"],
  who: ["WHO", "send_now"],
  drop: ["drop ", "replace"],
  take: ["take ", "replace"],
  logout: ["LOGOUT", "send_now"],
  quit: ["QUIT", "send_now"],
};
const DEFAULT_KEYPAD: Readonly<Record<string, ByteString>> = {
  "0": "look",
  "1": "sw",
  "2": "south",
  "3": "se",
  "4": "west",
  "5": "WHO",
  "6": "east",
  "7": "nw",
  "8": "north",
  "9": "ne",
  ".": "hide",
  "/": "inventory",
  "*": "score",
  "-": "up",
  "+": "down",
};

/** The world's description as loaded (what the model does not hold), when there is one. */
function worldDescription(s: ScriptSession): WorldDescription | null {
  const p = s.plugins as { readonly worldDescription?: WorldDescription } | null;
  return p?.worldDescription ?? null;
}

function macroOf(s: ScriptSession, name: string): MacroDescription {
  const held = worldDescription(s)?.macros.find((m) => m.name === name);
  if (held !== undefined) return held;
  const [send, type] = DEFAULT_MACROS[name] ?? ["", "send_now"];
  return { name, type, send };
}

function keyOf(s: ScriptSession, name: string): KeyDescription {
  const held = worldDescription(s)?.keypad.find((k) => k.name === name);
  return held ?? { name, send: DEFAULT_KEYPAD[name] ?? "" };
}

/** CheckObjectName (not checked): trimmed, in lower case. */
function objectKey(name: ByteString): ByteString {
  return name
    .replace(/^[ \t\n\v\f\r]+|[ \t\n\v\f\r]+$/g, "")
    .replace(/[A-Z]+/g, (m) => m.toLowerCase());
}

/** CMUSHclientDoc::ExportXML. */
export function exportXml(
  s: ScriptSession,
  o: OwnerModel | undefined,
  type: number,
  label: ByteString,
): ByteString {
  const name = objectKey(label);
  const out = new Out();
  const section = (tag: string, body: () => void): void => {
    out.write(`<${tag}>${NL}`);
    body();
    out.write(`</${tag}>${NL}`);
  };
  switch (type) {
    case 0: {
      const t = o?.triggers.get(name);
      if (t) section("triggers", () => saveTrigger(out, describeTrigger(t.fields, false)));
      break;
    }
    case 1: {
      const a = o?.aliases.get(name);
      if (a) section("aliases", () => saveAlias(out, describeAlias(a.fields, false)));
      break;
    }
    case 2: {
      const t = o?.timers.get(name);
      if (t) section("timers", () => saveTimer(out, describeTimer(t.fields, false)));
      break;
    }
    case 3:
      for (const m of MACRO_NAMES) {
        if (m.toLowerCase() !== name) continue;
        const macro = macroOf(s, m);
        section("macros", () => {
          out.write(`${NL}  <macro `);
          out.string("name", m, true);
          out.string("type", macro.type, true);
          out.write(`>${NL}`);
          out.multi("send", macro.send);
          out.write(`${NL}  </macro>${NL}`);
        });
      }
      break;
    case 4: {
      const v = o?.variables.get(name);
      if (v !== undefined) {
        section("variables", () => {
          out.write(`  <variable name="${name}">${fixMultiline(v)}</variable>${NL}`);
        });
      }
      break;
    }
    case 5:
      for (const k of KEYPAD_NAMES) {
        if (k.toLowerCase() !== name) continue;
        const key = keyOf(s, k);
        section("keypad", () => {
          out.write(`${NL}  <key `);
          out.string("name", k, true);
          out.write(`>${NL}`);
          out.multi("send", key.send);
          out.write(`  </key>${NL}`);
        });
      }
      break;
  }
  return out.s;
}

// ------------------------------------------------------------------ reading

/** Replaces entries of `list` by `name`, keeping their places, and adds new ones. */
function merge<T extends { readonly name: string }>(list: readonly T[], add: readonly T[]): T[] {
  const out = list.slice();
  for (const item of add) {
    const i = out.findIndex((x) => x.name === item.name);
    if (i >= 0) out[i] = item;
    else out.push(item);
  }
  return out;
}

function mergeStyles<T extends { readonly seq: number }>(
  list: readonly T[],
  add: readonly T[],
): T[] {
  const out = list.slice();
  for (const item of add) {
    const i = out.findIndex((x) => x.seq === item.seq);
    if (i >= 0) out[i] = { ...out[i], ...item };
    else out.push(item);
  }
  return out.sort((a, b) => a.seq - b.seq);
}

/** CMUSHclientDoc::ImportXML for the owner of `c`. */
export function importXmlText(c: WorldContext, xml: ByteString): number {
  const { s, owner } = ctx(c);
  const o = s.core.model.owner(owner);
  if (o === undefined) return -1;
  const regex = c.host.regex;
  const r = importXml(bytes(xml), {
    readFile: () => null,
    inPlugin: owner !== null,
    utf8: (s.core.model.options.getNumber("utf_8") ?? 0) !== 0,
    compilePattern: (pattern, options) => {
      const compiled = regex.compile(pattern, options);
      if (compiled.kind === "ok") {
        regex.free(compiled.regex);
        return { kind: "ok" };
      }
      return { kind: "error", message: compiled.message, offset: compiled.offset };
    },
    existing: {
      triggers: new Map(
        o.triggers.ordered().map((t) => [t.internalName, describeTrigger(t.fields, false)]),
      ),
      aliases: new Map(
        o.aliases.ordered().map((a) => [a.internalName, describeAlias(a.fields, false)]),
      ),
      timers: new Map(
        o.timers.ordered().map((t) => [t.internalName, describeTimer(t.fields, false)]),
      ),
      variables: new Map(
        o.variables
          .names()
          .map((n): [string, VariableDescription] => [
            n,
            { name: n, contents: o.variables.get(n) ?? "" },
          ]),
      ),
    },
  });

  // What was loaded stays, even when a later part failed.
  for (const [, t] of r.triggers) o.triggers.add(triggerFields(t), { replace: true });
  for (const [, a] of r.aliases) o.aliases.add(aliasFields(a), { replace: true });
  for (const [, t] of r.timers) o.timers.add(timerFields(t), { replace: true });
  for (const v of r.variables) o.variables.set(v.name, v.contents);
  if (owner === null) {
    for (const col of r.colours.custom) {
      const change: { text?: number; back?: number; name?: ByteString } = {};
      if (col.text !== undefined) change.text = col.text;
      if (col.back !== undefined) change.back = col.back;
      if (col.name !== undefined) change.name = col.name;
      s.core.setCustomColour(col.seq - 1, change);
    }
    for (const [bold, list] of [
      [false, r.colours.normal],
      [true, r.colours.bold],
    ] as const) {
      for (const col of list) {
        if (col.rgb !== undefined) s.core.setAnsiColour(bold, col.seq - 1, col.rgb);
      }
    }
    const loader = s.plugins as {
      readonly worldDescription?: WorldDescription;
      setMacros?(m: readonly MacroDescription[]): void;
      setKeypadAndPrinting?(k: WorldDescription["keypad"], p: WorldDescription["printing"]): void;
    } | null;
    const base = loader?.worldDescription;
    if (base !== undefined) {
      if (r.macros.length > 0) loader?.setMacros?.(merge(base.macros, r.macros));
      if (r.keypad.length > 0 || r.printing.normal.length > 0 || r.printing.bold.length > 0) {
        loader?.setKeypadAndPrinting?.(merge(base.keypad, r.keypad), {
          normal: mergeStyles(base.printing.normal, r.printing.normal),
          bold: mergeStyles(base.printing.bold, r.printing.bold),
        });
      }
    }
  }

  const style = (fore: number): NoteStyle => ({ fore, back: BLACK, flags: 0 });
  for (const w of r.warnings) {
    s.core.note(`[WARNING] ${w.file}`, style(ORANGE_RED));
    s.core.note(`Line ${String(w.line).padStart(4)}: ${w.message} (${w.type})`, style(BURLYWOOD));
  }
  if (!r.ok) return -1;
  if (owner !== null) o.timers.resetAll();
  else s.core.pluginListChanged();
  const n = r.counts;
  return (
    n.triggers + n.aliases + n.timers + n.macros + n.variables + n.colours + n.keypad + n.printing
  );
}

export const XML_ITEM_FUNCTIONS: Registry = {
  "world.ExportXML": done((c, a) => {
    const { s, owner } = ctx(c);
    return lstr(exportXml(s, s.core.model.owner(owner), toShort(num(a[0])), str(a[1])));
  }),
  "world.ImportXML": done((c, a) => importXmlText(c, str(a[0]))),
  "world.Reset": done((c) => {
    ctx(c).s.core.resetStyle();
  }),
};
