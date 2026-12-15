// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// Writes world files and plugin state files in MUSHclient's own XML, as
// xml/xml_save_world.cpp writes them (Save_World_XML and the Save_*
// functions), so MUSHclient can open what WebMUSH saves and WebMUSH reads its
// own files back to the same description.
//
// Where this differs from MUSHclient's writer, it is so that loading what was
// saved gives back exactly the description that was saved; MUSHclient reads
// every one of these forms:
// - a tab in an attribute value is written as &#9; (MUSHclient writes the tab,
//   which its own parser turns into a space);
// - a numeric option of 0 is written when its default is not 0 (MUSHclient
//   leaves out every 0, and an absent numeric option loads as its default);
// - a timer's seconds are written with two decimals, as MUSHclient writes
//   them, unless that would change the value; then with as many as it needs;
// - items, variables and macros are written in the description's order
//   (MUSHclient sorts triggers and aliases, which it sorts again on loading);
// - colours, keypad, macros and print styles: what the description holds
//   (MUSHclient writes its whole tables), with `defaults="y"` on an entry
//   that leaves a field to MUSHclient's default;
// - the header comments do not claim MUSHclient's author wrote the file.
//
// No password is ever written: the description holds none, and the password
// options are skipped here whatever they hold.

import type {
  AliasDescription,
  ByteString,
  ColourDescription,
  PrintStyleDescription,
  TimerDescription,
  TriggerDescription,
  VariableDescription,
  WorldDescription,
} from "../../api/loader.ts";
import { MUSHCLIENT_VERSION, WORLD_FILE_VERSION } from "./loader.ts";
import { byteStringToBytes } from "./parser.ts";
import { ALPHA_OPTIONS, COLOUR_NAMES, NUMERIC_OPTIONS } from "./tables.ts";

const NL = "\r\n";
const OPT_MULTLINE = 0x1;
const OPT_PASSWORD = 0x4;

export interface SaveOptions {
  /** The time to record as the save time; null to write no dates (MUSHclient's
   * `omit_date_from_save_files` also does that). Default: no dates. */
  readonly now?: Date | null;
  /** The plugins folder (Windows style), stripped from the front of plugin
   * paths, as MUSHclient does. Default: C:\MUSHclient\worlds\plugins\. */
  readonly pluginsDir?: ByteString;
}

// ---- values ------------------------------------------------------------------------------

/** FixHTMLString, and a tab as &#9;. */
function fixAttribute(s: ByteString): ByteString {
  return s.replace(/[<>&"\t]/g, (c) =>
    c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === "&" ? "&amp;" : c === '"' ? "&quot;" : "&#9;",
  );
}

/** FixHTMLMultilineString: quotes left alone, tabs as &#9;. */
function fixContent(s: ByteString): ByteString {
  return s.replace(/[<>&\t]/g, (c) =>
    c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === "&" ? "&amp;" : "&#9;",
  );
}

/** ColourToName: a colour's name if it has one, else #RRGGBB. */
export function colourToName(colour: number): ByteString {
  for (const [name, value] of COLOUR_NAMES) if (value === colour) return name;
  const hex = (n: number) => n.toString(16).toUpperCase().padStart(2, "0");
  return `#${hex(colour & 0xff)}${hex((colour >> 8) & 0xff)}${hex((colour >> 16) & 0xff)}`;
}

/** Save_XML_double's "%.2f", or more places when two would change the value. */
function formatDouble(x: number): string {
  for (let places = 2; places <= 20; places++) {
    const s = x.toFixed(places);
    if (parseFloat(s) === x) return s;
  }
  return x.toFixed(20);
}

class Out {
  private s = "";
  write(t: string): void {
    this.s += t;
  }
  /** Save_XML_number: nothing for zero. */
  number(name: string, n: number, sameLine = false): void {
    if (n) this.attr(name, String(n), sameLine);
  }
  /** A zero written out (MUSHclient's writer never does). */
  zero(name: string): void {
    this.attr(name, "0", false);
  }
  /** Save_XML_boolean: nothing for false. */
  boolean(name: string, b: boolean | number, sameLine = false): void {
    if (b) this.attr(name, "y", sameLine);
  }
  /** Save_XML_string: nothing for empty; CR LF becomes a space. */
  string(name: string, v: ByteString, sameLine = false): void {
    if (v !== "") this.attr(name, fixAttribute(v.split("\r\n").join(" ")), sameLine);
  }
  double(name: string, x: number, sameLine = false): void {
    this.attr(name, formatDouble(x), sameLine);
  }
  colour(name: string, c: number, sameLine = false): void {
    this.attr(name, colourToName(c), sameLine);
  }
  private attr(name: string, value: string, sameLine: boolean): void {
    this.s += sameLine ? `${name}="${value}" ` : `   ${name}="${value}"${NL}`;
  }
  /** Save_XML_multi: `  <name>text</name>`, nothing for empty. */
  multi(name: string, v: ByteString): void {
    if (v !== "") this.s += `  <${name}>${fixContent(v)}</${name}>${NL}`;
  }
  bytes(): Uint8Array {
    return byteStringToBytes(this.s);
  }
}

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];
const p2 = (n: number) => String(n).padStart(2, "0");

/** "%Y-%m-%d %H:%M:%S", local time. */
function dateSaved(d: Date): string {
  return (
    `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ` +
    `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`
  );
}

/** "%A, %B %d, %Y, %#I:%M %p", local time. */
function longDate(d: Date): string {
  const h = d.getHours() % 12 === 0 ? 12 : d.getHours() % 12;
  return (
    `${DAYS[d.getDay()]}, ${MONTHS[d.getMonth()]} ${p2(d.getDate())}, ${d.getFullYear()}, ` +
    `${h}:${p2(d.getMinutes())} ${d.getHours() < 12 ? "AM" : "PM"}`
  );
}

// ---- sections ------------------------------------------------------------------------------

function versionAndDate(o: Out, now: Date | null): void {
  o.string("muclient_version", MUSHCLIENT_VERSION);
  o.number("world_file_version", WORLD_FILE_VERSION);
  if (now) o.string("date_saved", dateSaved(now));
}

function prolog(o: Out, now: Date | null, comment: ByteString): void {
  o.write(`<?xml version="1.0" encoding="iso-8859-1"?>${NL}`);
  o.write(`<!DOCTYPE muclient>${NL}`);
  if (now) o.write(`<!-- Saved on ${fixAttribute(longDate(now))} -->${NL}`);
  o.write(`<!-- MuClient version ${MUSHCLIENT_VERSION} -->${NL}`);
  if (comment !== "") {
    let c = comment;
    while (c.includes("--")) c = c.split("--").join("-");
    o.write(`${NL}<!-- ${c} -->${NL}${NL}`);
  }
  o.write(`<muclient>${NL}`);
}

function header(o: Out, name: string, now: Date | null): void {
  o.write(`${NL}<!-- ${name} -->${NL}`);
  o.write(`${NL}<${name}${NL}`);
  versionAndDate(o, now);
  o.write(`  >${NL}`);
}

function saveWorldOptions(o: Out, w: WorldDescription, now: Date | null): void {
  o.write(`<world${NL}`);
  versionAndDate(o, now);
  o.write(NL);
  for (const opt of ALPHA_OPTIONS) {
    if (opt.flags & (OPT_MULTLINE | OPT_PASSWORD)) continue;
    o.string(opt.name, w.alphaOptions[opt.name] ?? "");
  }
  o.write(NL);
  for (const opt of NUMERIC_OPTIONS) {
    const v = w.numericOptions[opt.name] ?? opt.def;
    if (opt.type === "boolean") o.boolean(opt.name, v);
    else if (opt.type === "colour") o.colour(opt.name, v);
    else if (v === 0 && opt.def !== 0) o.zero(opt.name);
    else o.number(opt.name, v);
  }
  o.write(`   > <!-- end of general world attributes -->${NL}`);
  for (const opt of ALPHA_OPTIONS) {
    if (opt.flags & OPT_MULTLINE) o.multi(opt.name, w.alphaOptions[opt.name] ?? "");
  }
  o.write(`${NL}</world>${NL}`);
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

function saveVariables(o: Out, vars: readonly VariableDescription[], now: Date | null): void {
  header(o, "variables", now);
  for (const v of vars) {
    o.write(`  <variable name="${v.name}">${fixContent(v.contents)}</variable>${NL}`);
  }
  o.write(`</variables>${NL}`);
}

function colourEntry(o: Out, c: ColourDescription, custom: boolean): void {
  o.write(custom ? "  <colour " : "   <colour ");
  o.number("seq", c.seq, true);
  if (custom) {
    if (c.name !== undefined) o.string("name", c.name, true);
    if (c.text !== undefined) o.colour("text", c.text, true);
    if (c.back !== undefined) o.colour("back", c.back, true);
    if (c.name === undefined || c.text === undefined || c.back === undefined) {
      o.boolean("defaults", true, true);
    }
  } else {
    if (c.rgb !== undefined) o.colour("rgb", c.rgb, true);
    else o.boolean("defaults", true, true);
  }
  o.write(`/>${NL}`);
}

/** Save_Colours_XML: the ANSI normal and bold colours, then the custom colours. */
function saveColoursSection(o: Out, colours: WorldDescription["colours"], now: Date | null): void {
  header(o, "colours", now);
  o.write(`${NL}<ansi>${NL}`);
  o.write(`${NL} <normal>${NL}`);
  for (const c of colours.normal) colourEntry(o, c, false);
  o.write(`${NL} </normal>${NL}`);
  o.write(`${NL} <bold>${NL}`);
  for (const c of colours.bold) colourEntry(o, c, false);
  o.write(`${NL} </bold>${NL}`);
  o.write(`${NL}</ansi>${NL}`);
  o.write(`${NL}<custom>${NL}`);
  for (const c of colours.custom) colourEntry(o, c, true);
  o.write(`${NL}</custom>${NL}`);
  o.write(`</colours>${NL}`);
}

function styleEntry(o: Out, s: PrintStyleDescription): void {
  o.write("   <style ");
  o.number("seq", s.seq, true);
  o.boolean("bold", s.bold ?? false, true);
  o.boolean("italic", s.italic ?? false, true);
  o.boolean("underline", s.underline ?? false, true);
  if (s.bold === undefined || s.italic === undefined || s.underline === undefined) {
    o.boolean("defaults", true, true);
  }
  o.write(`/>${NL}`);
}

function stripPluginsDir(source: ByteString, dir: ByteString): ByteString {
  if (dir !== "" && source.slice(0, dir.length).toLowerCase() === dir.toLowerCase()) {
    return source.slice(dir.length);
  }
  return source;
}

// ---- entry points -------------------------------------------------------------------------

/**
 * A world file (Save_World_XML with every section), from a description.
 * Temporary items and items from included files are left out, as MUSHclient
 * leaves them out; included files and plugins are named instead.
 */
export function saveWorld(w: WorldDescription, options: SaveOptions = {}): Uint8Array {
  const now = (w.numericOptions["omit_date_from_save_files"] ?? 0) ? null : (options.now ?? null);
  const o = new Out();
  prolog(o, now, "");
  for (const name of w.includes) {
    o.write("<include ");
    o.string("name", name, true);
    o.write(`/>${NL}`);
  }
  saveWorldOptions(o, w, now);

  header(o, "triggers", now);
  for (const t of w.triggers) if (!t.temporary && !t.included) saveTrigger(o, t);
  o.write(`</triggers>${NL}`);

  header(o, "aliases", now);
  for (const a of w.aliases) if (!a.temporary && !a.included) saveAlias(o, a);
  o.write(`</aliases>${NL}`);

  header(o, "timers", now);
  for (const t of w.timers) if (!t.temporary && !t.included) saveTimer(o, t);
  o.write(`</timers>${NL}`);

  header(o, "macros", now);
  for (const m of w.macros) {
    o.write(`${NL}  <macro `);
    o.string("name", m.name, true);
    o.string("type", m.type, true);
    o.write(`>${NL}`);
    o.multi("send", m.send);
    o.write(`${NL}  </macro>${NL}`);
  }
  o.write(`</macros>${NL}`);

  saveVariables(o, w.variables, now);

  saveColoursSection(o, w.colours, now);

  header(o, "keypad", now);
  for (const k of w.keypad) {
    o.write(`${NL}  <key `);
    o.string("name", k.name, true);
    o.write(`>${NL}`);
    o.multi("send", k.send);
    o.write(`  </key>${NL}`);
  }
  o.write(`</keypad>${NL}`);

  header(o, "printing", now);
  o.write(`${NL}<ansi>${NL}`);
  o.write(`${NL} <normal>${NL}`);
  for (const s of w.printing.normal) styleEntry(o, s);
  o.write(`${NL} </normal>${NL}`);
  o.write(`${NL} <bold>${NL}`);
  for (const s of w.printing.bold) styleEntry(o, s);
  o.write(`${NL} </bold>${NL}`);
  o.write(`${NL}</ansi>${NL}`);
  o.write(`</printing>${NL}`);

  if (w.plugins.length > 0) o.write(`${NL}<!-- plugins -->${NL}`);
  const dir = options.pluginsDir ?? "C:\\MUSHclient\\worlds\\plugins\\";
  for (const source of w.plugins) {
    o.write("<include ");
    o.string("name", stripPluginsDir(source, dir), true);
    o.boolean("plugin", true, true);
    o.write(`/>${NL}`);
  }
  o.write(`</muclient>${NL}`);
  return o.bytes();
}

/**
 * A colours file (Save_Set for colours: Save_World_XML with only the
 * colours), as the ANSI Colour page's Save... writes it: the prolog, the
 * `<colours>` section as a world file holds it, and nothing else. Loading
 * it with the colours mask gives back the same colours.
 */
export function saveColours(
  colours: WorldDescription["colours"],
  options: SaveOptions = {},
): Uint8Array {
  const now = options.now ?? null;
  const o = new Out();
  prolog(o, now, "");
  saveColoursSection(o, colours, now);
  o.write(`</muclient>${NL}`);
  return o.bytes();
}

/**
 * A plugin's state file (CPlugin::SaveState: Save_World_XML with only the
 * variables), named by `stateFilePath`. `worldName` is the world's `name`
 * option, which the header comment mentions.
 */
export function saveState(
  plugin: { readonly name: ByteString; readonly variables: readonly VariableDescription[] },
  worldName: ByteString,
  options: SaveOptions = {},
): Uint8Array {
  const now = options.now ?? null;
  const o = new Out();
  prolog(o, now, `Plugin state saved. Plugin: "${plugin.name}". World: "${worldName}".`);
  saveVariables(o, plugin.variables, now);
  o.write(`</muclient>${NL}`);
  return o.bytes();
}
