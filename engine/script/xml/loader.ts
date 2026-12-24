// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// Loads MUSHclient world and plugin files as MUSHclient 5.07 does
// (xml/xml_load_world.cpp: Load_World_XML and the Load_* functions it calls;
// the Get_XML_* readers of xml/xmlparse.cpp; IsArchiveXML of
// xml/xml_serialize.cpp), into the plain description of engine/api/loader.ts.
//
// What MUSHclient does that this file cannot, it asks for through injected
// functions, at the points where MUSHclient does it: reading files,
// compiling trigger and alias patterns, and a plugin's script engine (run the
// script, look up functions, call OnPluginInstall, count what exists). The
// order and the rejections around them are MUSHclient's.
//
// Every string is a byte string (one char per byte).

import type {
  AliasDescription,
  ByteString,
  ColourDescription,
  ItemCounts,
  KeyDescription,
  LoadedPluginRef,
  LoaderDirectories,
  LoaderOptions,
  LoadMessage,
  MacroDescription,
  PluginDescription,
  PluginHeader,
  PluginLoadResult,
  PluginLoadStep,
  PluginScript,
  PrintStyleDescription,
  TimerDescription,
  TriggerDescription,
  VariableDescription,
  WorldDescription,
  WorldLoadResult,
} from "../../api/loader.ts";
import {
  bytesToByteString,
  byteStringToBytes,
  isAlpha,
  isDigit,
  isSpace,
  isXdigit,
  type XmlElement,
  XmlError,
  XmlParser,
} from "./parser.ts";
import {
  ALPHA_OPTIONS,
  COLOUR_NAMES,
  KEYPAD_NAMES,
  MACRO_NAMES,
  NUMERIC_OPTIONS,
} from "./tables.ts";

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

// ---- constants (version.h, doc.h, OtherTypes.h, plugins.h, scripting/errors.h) ----------

/** MUSHclient's version. A build that is not a release has "-pre" after its
 * number (MUSHclient.cpp), and that is what builds of 5.07 report. */
export const MUSHCLIENT_VERSION = "5.07-pre";
/** The world file version MUSHclient 5.07 writes. */
export const WORLD_FILE_VERSION = 15;
export const PLUGIN_UNIQUE_ID_LENGTH = 24;
const DEFAULT_PLUGIN_SEQUENCE = 5000;
const DEFAULT_TRIGGER_SEQUENCE = 100;
const DEFAULT_ALIAS_SEQUENCE = 100;
const MAX_RECENT_LINES = 200;
const MAX_CUSTOM = 16;
const LONG_MIN = -2147483648;
const LONG_MAX = 2147483647;

/** LoadPlugin's return codes. */
export const E_OK = 0;
export const E_PLUGIN_FILE_NOT_FOUND = 30030;
export const E_PROBLEMS_LOADING_PLUGIN = 30031;

export const SEND_TO = {
  world: 0,
  output: 2,
  commandQueue: 8,
  variable: 9,
  speedwalk: 11,
  script: 12,
  scriptAfterOmit: 14,
  last: 15,
} as const;

/** Load_World_XML's mask bits (doc.h). */
export const XML = {
  general: 0x1,
  triggers: 0x2,
  aliases: 0x4,
  timers: 0x8,
  macros: 0x10,
  variables: 0x20,
  colours: 0x40,
  keypad: 0x80,
  printing: 0x100,
  includes: 0x200,
  plugins: 0x400,
  noPlugins: 0x800,
  overwrite: 0x1000,
  pasteDuplicate: 0x2000,
  importMainFileOnly: 0x4000,
} as const;
const LOAD_INCLUDE = 0x1;
/** Opening a world file: everything but the plugin bits. */
export const WORLD_MASK =
  (0xffffffff & ~(XML.plugins | XML.noPlugins | XML.pasteDuplicate | XML.importMainFileOnly)) >>> 0;
/** LoadPlugin (InternalLoadPlugin). */
export const PLUGIN_MASK = XML.triggers | XML.aliases | XML.timers | XML.variables | XML.plugins;
const STATE_FILE_MASK = XML.variables | XML.noPlugins | XML.overwrite;

/** PCRE compile options MUSHclient passes. */
const PCRE_CASELESS = 0x1;
const PCRE_MULTILINE = 0x2;
const PCRE_UTF8 = 0x800;

const LANGUAGES = [
  "vbscript",
  "vbscript.encode",
  "jscript",
  "jscript.encode",
  "perlscript",
  "python",
  "tclscript",
  "lua",
  "phpscript",
  "rubyscript",
];

const OPT_MULTLINE = 0x1;
const OPT_KEEP_SPACES = 0x2;
const OPT_PASSWORD = 0x4;
const OPT_WORLD_ID = 0x10;

export const DEFAULT_DIRECTORIES: LoaderDirectories = {
  program: "C:\\MUSHclient\\",
  worlds: "C:\\MUSHclient\\worlds\\",
  plugins: "C:\\MUSHclient\\worlds\\plugins\\",
  state: "C:\\MUSHclient\\worlds\\plugins\\state\\",
};

// ---- exceptions ---------------------------------------------------------------------------

/** ThrowErrorException: an exception carrying MUSHclient's message. */
class LoadException extends Error {
  readonly code: string;
  constructor(message: string, code: string) {
    super(message);
    this.code = code;
  }
}

/** A file was not found (MFC's CFileException). */
class FileException extends Error {
  readonly code = "file-not-found";
}

/** CArchiveException::badSchema, thrown when a file did not load. */
class ArchiveException extends Error {
  readonly inner: Error;
  constructor(inner: Error) {
    super("Unexpected file format.");
    this.inner = inner;
  }
}

const fail = (message: string, code: string): never => {
  throw new LoadException(message, code);
};

function codeOf(e: unknown): string {
  if (e instanceof LoadException || e instanceof XmlError || e instanceof FileException) {
    return e.code;
  }
  if (e instanceof ArchiveException) return "bad-schema";
  return "internal";
}

// ---- C helpers ----------------------------------------------------------------------------

/** CString::TrimLeft () and TrimRight (): C whitespace. */
export function trimWs(s: ByteString): ByteString {
  let a = 0;
  let b = s.length;
  while (a < b && isSpace(s.charCodeAt(a))) a++;
  while (b > a && isSpace(s.charCodeAt(b - 1))) b--;
  return s.slice(a, b);
}

/** TrimLeft ("\n\r\t ") and TrimRight ("\n\r\t "). */
function trimNewlines(s: ByteString): ByteString {
  const set = "\n\r\t ";
  let a = 0;
  let b = s.length;
  while (a < b && set.includes(s[a] ?? "")) a++;
  while (b > a && set.includes(s[b - 1] ?? "")) b--;
  return s.slice(a, b);
}

/** CString::MakeLower in the "C" locale: ASCII letters only. */
export const lower = (s: ByteString): ByteString => s.replace(/[A-Z]+/g, (m) => m.toLowerCase());

/** doc.cpp CheckLabel: true if the label is BAD. */
export function checkLabel(label: ByteString, script = false): boolean {
  if (label === "") return true;
  if (!isAlpha(label.charCodeAt(0))) return true;
  for (let i = 1; i < label.length; i++) {
    const c = label.charCodeAt(i);
    if (!isAlpha(c) && !isDigit(c) && c !== 95 && (c !== 46 || !script)) return true;
  }
  return false;
}

/** CMUSHclientDoc::CheckObjectName: trims, checks, lower-cases. */
function checkObjectName(name: ByteString): { bad: boolean; name: ByteString } {
  const t = trimWs(name);
  if (checkLabel(t)) return { bad: true, name: t };
  return { bad: false, name: lower(t) };
}

/** Utilities.cpp ConvertToRegularExpression (whole line, asterisks as wildcards). */
export function convertToRegularExpression(s: ByteString): ByteString {
  let out = "^";
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 10) out += "\\n";
    else if (c < 32) out += "\\x" + c.toString(16).padStart(2, "0");
    else if (isAlpha(c) || isDigit(c) || c === 32 || c >= 0x80) out += s[i];
    else if (c === 42) out += "(.*?)";
    else out += "\\" + s[i];
  }
  return out + "$";
}

const COLOURS: ReadonlyMap<string, number> = new Map(COLOUR_NAMES);

/** mxp/mxputils.cpp SetColour: "#rrggbb" or a colour name. Undefined if bad. */
export function parseColour(name: ByteString): number | undefined {
  const n = lower(trimWs(name));
  if (n === "") return undefined;
  if (n[0] === "#") {
    let i = 0;
    for (let k = 1; k < n.length && isXdigit(n.charCodeAt(k)); k++) {
      let d = (n[k] ?? "").toUpperCase().charCodeAt(0);
      if (d >= 65) d -= 7;
      if (i & 0xf000000) return undefined;
      i = (i << 4) + d - 48;
    }
    return ((i >> 16) & 0xff) | (i & 0xff00) | ((i & 0xff) << 16);
  }
  return COLOURS.get(n);
}

/** C's printf "%g" (six significant digits). */
export function formatG(x: number): string {
  if (x === 0) return "0";
  if (!Number.isFinite(x)) return x > 0 ? "inf" : "-inf";
  const exp = x.toExponential(5);
  const m = /^(-?)(\d(?:\.\d+)?)e([+-])(\d+)$/.exec(exp);
  if (!m) return String(x);
  const e = Number(m[4]) * (m[3] === "-" ? -1 : 1);
  if (e < -4 || e >= 6) {
    const mant = (m[2] ?? "").replace(/\.?0+$/, "");
    return `${m[1]}${mant}e${m[3]}${String(Math.abs(e)).padStart(2, "0")}`;
  }
  return x
    .toFixed(Math.max(0, 5 - e))
    .replace(/(\.\d*?)0+$/, "$1")
    .replace(/\.$/, "");
}

/** Utilities.cpp myAtoF, for strings Get_XML_double has already checked. */
function atof(s: ByteString): number {
  const v = parseFloat(s);
  return Number.isNaN(v) ? 0 : v;
}

// ---- IsArchiveXML (xml/xml_serialize.cpp) ---------------------------------------------------

const SIGNATURES = [
  "<?xml",
  "<!--",
  "<!DOCTYPE",
  "<muclient",
  "<world",
  "<triggers",
  "<aliases",
  "<timers",
  "<macros",
  "<variables",
  "<colours",
  "<keypad",
  "<printing",
  "<comment",
  "<include",
  "<plugin",
  "<script",
];

/** Whether a file looks like MUSHclient XML: one of 17 tags, after leading
 * whitespace, within its first 498 bytes, and at least 15 characters. */
export function isArchiveXML(bytes: Uint8Array): boolean {
  const buf = new Uint8Array(500);
  buf.set(bytes.subarray(0, 498));
  let s: ByteString;
  if (buf[0] === 0xff && buf[1] === 0xfe) {
    let end = 2;
    while (end + 1 < 500 && !(buf[end] === 0 && buf[end + 1] === 0)) end += 2;
    const text = new TextDecoder("utf-16le").decode(buf.subarray(2, end));
    s = bytesToByteString(new TextEncoder().encode(text).subarray(0, 499));
  } else if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    s = bytesToByteString(buf.subarray(3));
  } else {
    s = bytesToByteString(buf);
  }
  const nul = s.indexOf("\0");
  if (nul >= 0) s = s.slice(0, nul);
  let p = 0;
  while (p < s.length && isSpace(s.charCodeAt(p))) p++;
  s = s.slice(p);
  if (s.length < 15) return false;
  return SIGNATURES.some((sig) => s.startsWith(sig));
}

// ---- the items while loading ----------------------------------------------------------------

type Trigger = Mutable<TriggerDescription>;
type Alias = Mutable<AliasDescription>;
type Timer = Mutable<TimerDescription>;

/** One store of items (the world's, or a plugin's), keyed as MUSHclient keys them. */
interface ItemStore {
  readonly triggers: Map<string, Trigger>;
  readonly aliases: Map<string, Alias>;
  readonly timers: Map<string, Timer>;
  readonly variables: Map<string, VariableDescription>;
}

const newStore = (): ItemStore => ({
  triggers: new Map(),
  aliases: new Map(),
  timers: new Map(),
  variables: new Map(),
});

/** CTrigger's constructor. */
function newTrigger(): Trigger {
  return {
    name: "",
    match: "",
    send: "",
    group: "",
    variable: "",
    script: "",
    sound: "",
    enabled: true,
    expand_variables: false,
    ignore_case: false,
    keep_evaluating: false,
    multi_line: false,
    omit_from_log: false,
    omit_from_output: false,
    regexp: false,
    repeat: false,
    sound_if_inactive: false,
    lowercase_wildcard: false,
    temporary: false,
    one_shot: false,
    make_bold: false,
    make_italic: false,
    make_underline: false,
    bold: false,
    inverse: false,
    italic: false,
    match_back_colour: false,
    match_bold: false,
    match_inverse: false,
    match_italic: false,
    match_text_colour: false,
    match_underline: false,
    clipboard_arg: 0,
    custom_colour: 0,
    lines_to_match: 0,
    colour_change_type: 0,
    send_to: SEND_TO.world,
    sequence: DEFAULT_TRIGGER_SEQUENCE,
    user: 0,
    text_colour: 0,
    back_colour: 0,
    other_text_colour: 0,
    other_back_colour: 0,
    included: false,
  };
}

/** CAlias's constructor. */
function newAlias(): Alias {
  return {
    name: "",
    match: "",
    send: "",
    group: "",
    variable: "",
    script: "",
    enabled: true,
    echo_alias: false,
    expand_variables: false,
    ignore_case: false,
    keep_evaluating: false,
    menu: false,
    omit_from_command_history: false,
    omit_from_log: false,
    omit_from_output: false,
    one_shot: false,
    regexp: false,
    temporary: false,
    send_to: SEND_TO.world,
    sequence: DEFAULT_ALIAS_SEQUENCE,
    user: 0,
    included: false,
  };
}

/**
 * CTimer's constructor. It never sets bEnabled, so a timer read with
 * defaults and no `enabled` attribute is enabled or not by chance in
 * MUSHclient; here it is enabled, as a timer added by AddTimer is.
 */
function newTimer(): Timer {
  return {
    name: "",
    send: "",
    group: "",
    variable: "",
    script: "",
    enabled: true,
    at_time: false,
    one_shot: false,
    active_closed: false,
    omit_from_output: false,
    omit_from_log: false,
    temporary: false,
    hour: 0,
    minute: 0,
    second: 0,
    offset_hour: 0,
    offset_minute: 0,
    offset_second: 0,
    send_to: SEND_TO.world,
    user: 0,
    included: false,
  };
}

// The fields operator== compares, to drop an unlabelled item identical to one
// already loaded (not `temporary`, not `included`; aliases not `user`).
const TRIGGER_SAME: readonly (keyof Trigger)[] = [
  "enabled",
  "expand_variables",
  "keep_evaluating",
  "lowercase_wildcard",
  "multi_line",
  "omit_from_output",
  "one_shot",
  "regexp",
  "repeat",
  "sound_if_inactive",
  "custom_colour",
  "send",
  "clipboard_arg",
  "colour_change_type",
  "lines_to_match",
  "bold",
  "inverse",
  "italic",
  "match_back_colour",
  "match_bold",
  "match_inverse",
  "match_italic",
  "match_text_colour",
  "match_underline",
  "text_colour",
  "back_colour",
  "other_back_colour",
  "other_text_colour",
  "send_to",
  "sequence",
  "make_bold",
  "make_italic",
  "make_underline",
  "user",
  "ignore_case",
  "omit_from_log",
  "sound",
  "group",
  "name",
  "script",
  "variable",
  "match",
];
const ALIAS_SAME: readonly (keyof Alias)[] = [
  "echo_alias",
  "enabled",
  "expand_variables",
  "ignore_case",
  "keep_evaluating",
  "menu",
  "omit_from_command_history",
  "omit_from_log",
  "omit_from_output",
  "one_shot",
  "regexp",
  "send",
  "send_to",
  "sequence",
  "match",
  "group",
  "name",
  "script",
  "variable",
];
const TIMER_SAME: readonly (keyof Timer)[] = [
  "active_closed",
  "enabled",
  "omit_from_log",
  "omit_from_output",
  "one_shot",
  "at_time",
  "hour",
  "minute",
  "second",
  "offset_hour",
  "offset_minute",
  "offset_second",
  "send_to",
  "user",
  "send",
  "group",
  "name",
  "script",
  "variable",
];

function same<T>(a: T, b: T, keys: readonly (keyof T)[]): boolean {
  return keys.every((k) => a[k] === b[k]);
}

// ---- a plugin while it loads ------------------------------------------------------------------

interface PluginState {
  header: Mutable<PluginHeader>;
  readonly store: ItemStore;
  script: ByteString;
  sendToScriptUsed: boolean;
  readonly steps: PluginLoadStep[];
  engine: PluginScript | null;
  counts: ItemCounts | null;
  countsAfterScript: boolean;
  position: number;
}

function newPluginState(): PluginState {
  return {
    header: {
      name: "",
      author: "",
      purpose: "",
      id: "",
      language: "",
      date_written: "",
      date_modified: "",
      sequence: DEFAULT_PLUGIN_SEQUENCE,
      save_state: false,
      requires: 0,
      version: 0,
      description: "",
      source: "",
      directory: "",
    },
    store: newStore(),
    script: "",
    sendToScriptUsed: false,
    steps: [],
    engine: null,
    counts: null,
    countsAfterScript: false,
    position: 0,
  };
}

function describePlugin(p: PluginState): PluginDescription {
  return {
    header: { ...p.header },
    triggers: [...p.store.triggers.values()].map((t) => ({ ...t })),
    aliases: [...p.store.aliases.values()].map((a) => ({ ...a })),
    timers: [...p.store.timers.values()].map((t) => ({ ...t })),
    variables: [...p.store.variables.values()].map((v) => ({ ...v })),
    script: p.script,
  };
}

function storeCounts(s: ItemStore): ItemCounts {
  return {
    triggers: s.triggers.size,
    aliases: s.aliases.size,
    timers: s.timers.size,
    variables: s.variables.size,
  };
}

// ---- the loading session (what MUSHclient keeps in the document and in globals) -----------

interface WorldState {
  readonly store: ItemStore;
  readonly numericOptions: Record<string, number>;
  readonly alphaOptions: Record<string, ByteString>;
  readonly macros: Map<string, MacroDescription>;
  readonly keypad: Map<string, KeyDescription>;
  readonly colours: {
    normal: Map<number, ColourDescription>;
    bold: Map<number, ColourDescription>;
    custom: Map<number, ColourDescription>;
  };
  readonly printing: {
    normal: Map<number, PrintStyleDescription>;
    bold: Map<number, PrintStyleDescription>;
  };
}

interface PluginLoadRecord {
  name: ByteString;
  result: PluginLoadResult;
}

class Session {
  readonly opts: LoaderOptions;
  readonly dirs: LoaderDirectories;
  worldId: ByteString;
  /** iLineLastItemFound */
  lastLine = 0;
  /** strFileName (a static in xml_load_world.cpp) */
  fileName: ByteString = "";
  readonly warnings: LoadMessage[] = [];
  /** m_CurrentPlugin */
  currentPlugin: PluginState | null = null;
  /** m_PluginList: placed plugins, in sequence order. */
  readonly plugins: (PluginState | LoadedPluginRef)[] = [];
  /** m_strCurrentIncludeFileList */
  includeStack: ByteString[] = [];
  /** m_strIncludeFileList: the world's own includes, as written. */
  readonly includeFileList: ByteString[] = [];
  readonly pluginLoads: PluginLoadRecord[] = [];
  readonly droppedPasswords: string[] = [];
  readonly world: WorldState;
  /** The plugin most recently placed in the list. */
  lastPlaced: PluginState | null = null;
  private unique = 0;
  depth = 0;
  /** How many of each were loaded without an error (Load_World_XML's counts). */
  readonly loaded = {
    triggers: 0,
    aliases: 0,
    timers: 0,
    macros: 0,
    variables: 0,
    colours: 0,
    keypad: 0,
    printing: 0,
  };

  constructor(opts: LoaderOptions) {
    this.opts = opts;
    this.dirs = { ...DEFAULT_DIRECTORIES, ...opts.dirs };
    this.worldId = opts.worldId ?? "";
    const numericOptions: Record<string, number> = {};
    for (const o of NUMERIC_OPTIONS) numericOptions[o.name] = o.def;
    const alphaOptions: Record<string, ByteString> = {};
    for (const o of ALPHA_OPTIONS) alphaOptions[o.name] = o.def;
    this.world = {
      store: newStore(),
      numericOptions,
      alphaOptions,
      macros: new Map(),
      keypad: new Map(),
      colours: { normal: new Map(), bold: new Map(), custom: new Map() },
      printing: { normal: new Map(), bold: new Map() },
    };
    if (opts.loadedPlugins) this.plugins.push(...opts.loadedPlugins);
  }

  /** App.GetUniqueString */
  uniqueString(): string {
    return String(++this.unique).padStart(8, "0");
  }

  store(): ItemStore {
    return this.currentPlugin ? this.currentPlugin.store : this.world.store;
  }

  /** CMUSHclientDoc::LoadError */
  loadError(type: ByteString, message: ByteString, line: number, code: string): void {
    this.warnings.push({
      file: this.fileName,
      line: line === 0 ? this.lastLine : line,
      type,
      message,
      code,
    });
  }

  /** CMUSHclientDoc::HandleLoadException */
  handle(type: ByteString, e: unknown): void {
    if (e instanceof LoadException || e instanceof XmlError || e instanceof FileException) {
      this.loadError(type, e.message, 0, e.code);
    } else if (e instanceof ArchiveException) {
      this.loadError(type, e.message, 0, "bad-schema");
    } else {
      throw e; // a fault in this loader, not in the file
    }
  }

  newWorldId(): ByteString {
    if (this.opts.newWorldId) return this.opts.newWorldId();
    const b = new Uint8Array(12);
    crypto.getRandomValues(b);
    return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  }
}

// ---- typed attributes (xml/xmlparse.cpp) -------------------------------------------------------
//
// Each returns [found, value]. When the attribute is absent and `useDefault`
// is true the caller's current value is kept ("found" false); when it is
// false the value becomes false, zero or empty, and booleans and numbers
// then count as found, as in MUSHclient.

function getAttribute(S: Session, node: XmlElement, name: string) {
  const a = node.attributes.get(name);
  if (!a) return null;
  a.used = true;
  S.lastLine = a.line;
  return a;
}

/** Get_XML_string */
function getString(
  S: Session,
  node: XmlElement,
  name: string,
  cur: ByteString,
  useDefault: boolean,
  trim = false,
): [boolean, ByteString] {
  const a = getAttribute(S, node, name);
  if (!a) return [false, useDefault ? cur : ""];
  return [true, trim ? trimWs(a.value) : a.value];
}

/** Get_XML_boolean */
function getBoolean(
  S: Session,
  node: XmlElement,
  name: string,
  cur: boolean,
  useDefault: boolean,
): [boolean, boolean] {
  const [found, raw] = getString(S, node, name, "", useDefault);
  if (!found && useDefault) return [false, cur];
  const v = lower(found ? raw : "");
  if (v === "0" || v === "" || v === "no" || v === "n" || v === "false" || v === "f") {
    return [true, false];
  }
  if (v === "1" || v === "-1" || v === "yes" || v === "y" || v === "true" || v === "t") {
    return [true, true];
  }
  return fail(`Boolean attribute named "${name}" has unrecognised value "${v}"`, "bad-boolean");
}

/** Get_XML_number (and _short, _int, _long, _ushort: the same checks) */
function getNumber(
  S: Session,
  node: XmlElement,
  name: string,
  cur: number,
  useDefault: boolean,
  min = LONG_MIN,
  max = LONG_MAX,
): [boolean, number] {
  const [found, raw] = getString(S, node, name, "", useDefault);
  if (!found && useDefault) return [false, cur];
  const v = found ? raw : "0";
  let p = 0;
  let neg = false;
  if (v[p] === "-") {
    neg = true;
    p++;
  } else if (v[p] === "+") p++;
  if (p >= v.length) fail(`No number suppied for numeric attribute named '${name}'`, "bad-number");
  if (!isDigit(v.charCodeAt(p))) {
    fail(`Invalid number "${v}" for numeric attribute named '${name}'`, "bad-number");
  }
  let r = 0;
  for (; p < v.length; p++) {
    if (!isDigit(v.charCodeAt(p))) {
      fail(`Invalid character '${v[p]}' in numeric attribute named '${name}'`, "bad-number");
    }
    r = r * 10 + (v.charCodeAt(p) - 48);
    if (r > LONG_MAX + 1) {
      fail(`Value '${v}' too large in numeric attribute named '${name}'`, "number-range");
    }
  }
  if (neg) r = -r;
  if (min === 0 && max === 0) max = 1;
  if (r > max) {
    fail(
      `Value '${v}' too large in numeric attribute named '${name}'. Range is ${min} to ${max}.`,
      "number-range",
    );
  }
  if (r < min) {
    fail(
      `Value '${v}' too small in numeric attribute named '${name}'. Range is ${min} to ${max}.`,
      "number-range",
    );
  }
  return [true, r];
}

/** Get_XML_double. An exponent's sign is never accepted: MUSHclient tests
 * the "E" itself for a sign, so "1e-5" is an invalid character. */
function getDouble(
  S: Session,
  node: XmlElement,
  name: string,
  cur: number,
  useDefault: boolean,
  min = -Number.MAX_VALUE,
  max = Number.MAX_VALUE,
): [boolean, number] {
  const [found, raw] = getString(S, node, name, "", useDefault);
  if (!found && useDefault) return [false, cur];
  const v = found ? raw : "0";
  let p = 0;
  let dots = 0;
  let exps = 0;
  if (v[p] === "-" || v[p] === "+") p++;
  if (p >= v.length) fail(`No number suppied for numeric attribute named '${name}'`, "bad-number");
  if (!isDigit(v.charCodeAt(p))) {
    fail(`Invalid number "${v}" for numeric attribute named '${name}'`, "bad-number");
  }
  for (; p < v.length; p++) {
    const ch = v[p];
    if (ch === ".") {
      if (++dots > 1) {
        fail(`Too many decimal places for numeric attribute named '${name}'`, "bad-number");
      }
    } else if (ch === "e" || ch === "E") {
      if (++exps > 1) {
        fail(`Too many 'E' characters for numeric attribute named '${name}'`, "bad-number");
      }
    } else if (!isDigit(v.charCodeAt(p))) {
      fail(`Invalid character '${ch}' in numeric attribute named '${name}'`, "bad-number");
    }
  }
  const r = atof(v);
  if (r > max) {
    fail(
      `Value '${v}' too large in numeric attribute named '${name}'. Range is ${formatG(min)} to ${formatG(
        max,
      )}.`,
      "number-range",
    );
  }
  if (r < min) {
    fail(
      `Value '${v}' too small in numeric attribute named '${name}'. Range is ${formatG(min)} to ${formatG(
        max,
      )}.`,
      "number-range",
    );
  }
  return [true, r];
}

/** Get_XML_colour: always trimmed; absent and not defaulting means black. */
function getColour(
  S: Session,
  node: XmlElement,
  name: string,
  cur: number,
  useDefault: boolean,
): [boolean, number] {
  const [found, v] = getString(S, node, name, "", true, true);
  if (!found) return [false, useDefault ? cur : 0];
  if (v === "") fail(`No colour supplied for attribute named '${name}'`, "bad-colour");
  const c = parseColour(v);
  if (c === undefined) {
    return fail(`Invalid colour code "${v}" for attribute named '${name}'`, "bad-colour");
  }
  return [true, c];
}

/** IsNumber (no sign), within a long. */
const isNumberText = (x: ByteString): boolean => /^\d+$/.test(x) && parseInt(x, 10) <= LONG_MAX;

/** Get_XML_date: "YYYY-MM-DD[ HH[:MM[:SS]]]"; the value as "YYYY-MM-DD HH:MM:SS". */
function getDate(S: Session, node: XmlElement, name: string): ByteString {
  const [found, v] = getString(S, node, name, "", true, true);
  if (!found) return "";
  if (v === "") fail(`No time supplied for attribute named '${name}'`, "bad-date");
  const parts = v.split(" ");
  if (parts.length < 1 || parts.length > 2) {
    fail("Date/time must consist of YYYY-MM-DD [ HH:MM:SS ]", "bad-date");
  }
  const dl = (parts[0] ?? "").split("-");
  if (dl.length !== 3) fail("Date must consist of YYYY-MM-DD", "bad-date");
  const [y = "", m = "", d = ""] = dl;
  if (!isNumberText(y)) fail("Year is not numeric", "bad-date");
  if (!isNumberText(m)) fail("Month is not numeric", "bad-date");
  if (!isNumberText(d)) fail("Day is not numeric", "bad-date");
  const Y = parseInt(y, 10);
  const M = parseInt(m, 10);
  const D = parseInt(d, 10);
  if (Y < 1900 || Y > 2100) fail("Year must be in range 1900 to 2100", "bad-date");
  if (M < 1 || M > 12) fail("Month must be in range 1 to 12", "bad-date");
  if (D < 1 || D > 31) fail("Month must be in range 1 to 31", "bad-date");
  let h = 0;
  let mi = 0;
  let se = 0;
  const time = parts[1] ?? "";
  if (time !== "") {
    const tl = time.split(":");
    if (tl.length > 3) fail("Time must consist of HH, HH:MM, or HH:MM:SS", "bad-date");
    const [hh = "", mm = "0", ss = "0"] = tl;
    if (!isNumberText(hh)) fail("Hour is not numeric", "bad-date");
    if (!isNumberText(mm)) fail("Minute is not numeric", "bad-date");
    if (!isNumberText(ss)) fail("Second is not numeric", "bad-date");
    h = parseInt(hh, 10);
    mi = parseInt(mm, 10);
    se = parseInt(ss, 10);
    if (h > 23) fail("Hour must be in range 0 to 23", "bad-date");
    if (mi > 59) fail("Minute must be in range 0 to 59", "bad-date");
    if (se > 59) fail("Minute must be in range 0 to 59", "bad-date");
  }
  const p2 = (n: number) => String(n).padStart(2, "0");
  return `${String(Y).padStart(4, "0")}-${p2(M)}-${p2(D)} ${p2(h)}:${p2(mi)}:${p2(se)}`;
}

/** FindNode */
function findNode(S: Session, parent: XmlElement, name: string): XmlElement | null {
  for (const el of parent.children) {
    if (el.name === name) {
      el.used = true;
      S.lastLine = el.line;
      return el;
    }
  }
  return null;
}

/** FindNodeContents: an element's text; `trim="y"` on it trims CR, LF, tab, space. */
function findNodeContents(
  S: Session,
  parent: XmlElement,
  name: string,
  cur: ByteString,
  useDefault: boolean,
  trimDefault = false,
): [boolean, ByteString] {
  const n = findNode(S, parent, name);
  if (!n) return [false, useDefault ? cur : ""];
  const [, trim] = getBoolean(S, n, "trim", trimDefault, true);
  return [true, trim ? trimNewlines(n.content) : n.content];
}

/** LOAD_LOOP: each not yet used child of this name, marked used. */
function* loadLoop(S: Session, parent: XmlElement, type: string): Generator<XmlElement> {
  for (const el of parent.children) {
    if (el.name === type && !el.used) {
      el.used = true;
      S.lastLine = el.line;
      yield el;
    }
  }
}

/** GetDateAndVersion and GET_VERSION_AND_DEFAULTS */
function versionAndDefaults(S: Session, node: XmlElement, flags: number): boolean {
  getNumber(S, node, "world_file_version", WORLD_FILE_VERSION, true, 0);
  getString(S, node, "muclient_version", "", true);
  getString(S, node, "date_saved", "", true);
  let [, useDefault] = getBoolean(S, node, "defaults", false, false);
  if (flags & LOAD_INCLUDE) useDefault = true;
  return useDefault;
}

/** CMUSHclientDoc::CheckUsed (after Load_Comments_XML): unused attributes
 * and elements are warnings. */
function checkUsed(S: Session, node: XmlElement): void {
  for (const c of loadLoop(S, node, "comment")) versionAndDefaults(S, c, 0);
  for (const a of node.attributes.values()) {
    if (a.used) continue;
    S.loadError(
      node.name,
      `Attribute not used: ${a.name}="${a.value}"`,
      a.line,
      "attribute-not-used",
    );
  }
  for (const el of node.children) {
    if (el.used) continue;
    S.loadError(node.name, `Tag not used: <${el.name}>`, el.line, "tag-not-used");
  }
}

// ---- Load_World_XML ------------------------------------------------------------------------

/** CMUSHclientDoc::Load_World_XML. Throws ArchiveException (after reporting
 * "Cannot load") when the file does not load. */
function loadWorldXML(
  S: Session,
  bytes: Uint8Array,
  path: ByteString,
  mask: number,
  flags: number,
): void {
  const parser = new XmlParser();
  const outerPlugin = S.currentPlugin;
  try {
    S.fileName = path;
    S.lastLine = 0;
    parser.build(bytes, path);
    const root = parser.root;

    findNode(S, root, "?xml");
    let mu = findNode(S, root, "muclient");
    if (mu) checkUsed(S, root);
    else mu = root;

    if ((flags & LOAD_INCLUDE) === 0) S.includeStack = [path];

    if (mask & XML.noPlugins && !(mask & XML.importMainFileOnly)) {
      if (findNode(S, mu, "plugin")) {
        fail(
          "Plugin not expected here. Use File -> Plugins to load plugins",
          "plugin-not-expected",
        );
      }
    }
    if (mask & XML.plugins && !(mask & XML.importMainFileOnly) && !(mask & XML.noPlugins)) {
      loadPluginXML(S, mu);
    }
    if (mask & XML.plugins && !S.currentPlugin) fail("No plugin found", "no-plugin");

    loadIncludesXML(S, mu, mask, flags, false);

    if (mask & XML.general) loadGeneralXML(S, mu, flags);
    if (mask & XML.triggers) {
      loadItemsXML(S, mu, flags, "triggers", "trigger", "trigger not loaded", (el, ud) =>
        loadOneTrigger(S, el, mask, ud, flags),
      );
    }
    if (mask & XML.aliases) {
      loadItemsXML(S, mu, flags, "aliases", "alias", "alias not loaded", (el, ud) =>
        loadOneAlias(S, el, mask, ud, flags),
      );
    }
    if (mask & XML.timers) {
      loadItemsXML(S, mu, flags, "timers", "timer", "timer not loaded", (el, ud) =>
        loadOneTimer(S, el, mask, ud, flags),
      );
    }
    if (mask & XML.macros) loadMacrosXML(S, mu, flags);
    if (mask & XML.variables) {
      loadItemsXML(S, mu, flags, "variables", "variable", "variable not loaded", (el, ud) =>
        loadOneVariable(S, el, mask, ud),
      );
    }
    if (mask & XML.colours) loadColoursXML(S, mu, flags);
    if (mask & XML.keypad) loadKeypadXML(S, mu, flags);
    if (mask & XML.printing) loadPrintingXML(S, mu, flags);

    if (S.currentPlugin) {
      loadScriptsXML(S, mu);
    } else if (!(mask & XML.importMainFileOnly)) {
      // Plugins come last, once the world's id and options are known.
      if (S.worldId === "") {
        S.worldId = S.newWorldId();
        S.world.alphaOptions["id"] = S.worldId;
      }
      loadIncludesXML(S, mu, mask, flags, true);
    }

    checkUsed(S, mu);

    const P = S.currentPlugin;
    if (P && !outerPlugin) finishPlugin(S, P);
    S.currentPlugin = outerPlugin;
  } catch (e) {
    S.currentPlugin = outerPlugin;
    if (S.lastLine === 0) S.lastLine = e instanceof XmlError ? e.line : parser.line;
    S.handle("Cannot load", e);
    throw new ArchiveException(e instanceof Error ? e : new Error(String(e)));
  }
}

/**
 * The end of Load_World_XML for a file that had its own plugin: the script
 * is compiled and run, the functions its items name are looked up, the
 * plugin takes its place by sequence, and OnPluginInstall is called.
 */
function finishPlugin(S: Session, P: PluginState): void {
  P.script = trimWs(P.script);
  P.steps.push({ step: "items", outcome: "done" });
  const host = S.opts.scriptHost;
  if (P.script !== "" || P.sendToScriptUsed) {
    if (!host) {
      P.steps.push({ step: "script", outcome: "skipped", detail: "no script host" });
      P.steps.push({ step: "entry-points", outcome: "skipped", detail: "no script host" });
    } else {
      const engine = host.open(describePlugin(P));
      if (!engine) {
        P.steps.push({ step: "script", outcome: "failed", detail: "engine" });
        fail("Could not initialise script engine", "script-engine");
      } else {
        P.engine = engine;
        const r = engine.run(P.script, `Plugin: ${P.header.name}`);
        if (!r.ok) {
          P.steps.push({ step: "script", outcome: "failed" });
          S.loadError("Script error", r.message, 0, "script-error");
          fail("Error parsing script", "script-parse");
        }
        P.steps.push({ step: "script", outcome: "done" });
        if (engine.hasFunction) {
          const missing = findMissingEntryPoints(P, engine);
          if (missing.length) {
            P.steps.push({ step: "entry-points", outcome: "failed" });
            for (const m of missing) S.loadError("Missing script routine", m, 0, "entry-point");
            fail("Could not find all required script routines", "entry-points");
          }
          P.steps.push({ step: "entry-points", outcome: "done" });
        } else {
          P.steps.push({ step: "entry-points", outcome: "skipped", detail: "not supplied" });
        }
      }
    }
  } else {
    P.steps.push({ step: "script", outcome: "skipped", detail: "no script" });
    P.steps.push({ step: "entry-points", outcome: "skipped", detail: "no script" });
  }

  // Into the plugin list after every plugin of the same or a lower sequence.
  let i = 0;
  while (i < S.plugins.length && P.header.sequence >= pluginSequence(S.plugins[i])) i++;
  S.plugins.splice(i, 0, P);
  S.lastPlaced = P;
  P.position = i;
  P.steps.push({ step: "placed", outcome: "done", detail: String(i) });

  // OnPluginInstall: an error is reported and the plugin stays loaded.
  if (P.engine?.install) {
    const r = P.engine.install();
    if (r.ok) P.steps.push({ step: "install", outcome: "done" });
    else {
      P.steps.push({ step: "install", outcome: "failed" });
      S.loadError("OnPluginInstall", r.message, 0, "install-error");
    }
  } else {
    P.steps.push({ step: "install", outcome: "skipped" });
  }

  const counted = P.engine?.counts?.();
  P.counts = counted ?? storeCounts(P.store);
  P.countsAfterScript = counted !== undefined;
}

/** FindAllEntryPoints / GetProcedureDispid: each item's script function must exist. */
function findMissingEntryPoints(P: PluginState, engine: PluginScript): string[] {
  const out: string[] = [];
  const check = (type: string, label: ByteString, name: ByteString) => {
    if (name === "" || engine.hasFunction?.(name)) return;
    out.push(
      label === ""
        ? `The ${type} subroutine named "${name}" could not be found.`
        : `The ${type} (${label}) subroutine named "${name}" could not be found.`,
    );
  };
  for (const t of P.store.triggers.values()) check("trigger", t.name, t.script);
  for (const a of P.store.aliases.values()) check("alias", a.name, a.script);
  for (const t of P.store.timers.values()) check("timer", t.name, t.script);
  return out;
}

// ---- includes ---------------------------------------------------------------------------------

function loadIncludesXML(
  S: Session,
  parent: XmlElement,
  mask: number,
  flags: number,
  plugins: boolean,
): void {
  const saved = S.includeStack.slice();
  for (const inc of loadLoop(S, parent, "include")) {
    try {
      loadOneIncludeXML(S, inc, mask, flags, plugins);
    } catch (e) {
      S.handle("Not loaded", e);
    }
    checkUsed(S, inc);
  }
  S.includeStack = saved;
}

function hasDirPrefix(n: ByteString): boolean {
  return (
    (isAlpha(n.charCodeAt(0)) && n[1] === ":") ||
    n[0] === "\\" ||
    n[0] === "/" ||
    n.startsWith("..\\") ||
    n.startsWith("../") ||
    n.startsWith("./") ||
    n.startsWith(".\\")
  );
}
const removeFinalSlash = (d: ByteString): ByteString =>
  d.endsWith("\\") || d.endsWith("/") ? d.slice(0, -1) : d;
export const extractDirectory = (p: ByteString): ByteString => {
  const i = Math.max(p.lastIndexOf("\\"), p.lastIndexOf("/"));
  return i >= 0 ? p.slice(0, i + 1) : "";
};

/** Include nesting at which this loader stops: MUSHclient has no guard for a
 * plugin's include that includes itself, and recurses until its stack runs out. */
const MAX_INCLUDE_DEPTH = 32;

function loadOneIncludeXML(
  S: Session,
  node: XmlElement,
  mask: number,
  flags: number,
  plugins: boolean,
): void {
  const savedName = S.fileName;
  const savedLine = S.lastLine;
  try {
    let [, name] = getString(S, node, "name", "", false, true);
    const [, isPlugin] = getBoolean(S, node, "plugin", false, false);
    if (name === "") fail("Name of include file not specified", "include-no-name");
    if (lower(name) === "clipboard") {
      fail('Name of include file cannot be "Clipboard"', "include-clipboard");
    }
    const original = name;
    name = name.split("$PLUGINSDEFAULTDIR").join(removeFinalSlash(S.dirs.plugins));
    name = name.split("$PROGRAMDIR").join(removeFinalSlash(S.dirs.program));
    name = name.split("$WORLDDIR").join(removeFinalSlash(extractDirectory(S.opts.worldPath ?? "")));
    if (S.currentPlugin) {
      name = name.split("$PLUGINDIR").join(removeFinalSlash(S.currentPlugin.header.directory));
    }
    if (!hasDirPrefix(name)) {
      name = (S.currentPlugin || plugins ? S.dirs.plugins : S.dirs.worlds) + name;
    }
    S.fileName = name;

    if (isPlugin === plugins) {
      if (!isPlugin && !S.currentPlugin) {
        if (S.includeStack.includes(name)) {
          fail(`File "${name}" has already been included.`, "include-twice");
        }
        S.includeStack.push(name);
        if (!(flags & LOAD_INCLUDE)) S.includeFileList.push(original);
      }
      if (isPlugin) {
        if (S.opts.skipPlugin?.(name) === true) return;
        loadPluginFromWorld(S, name, mask, flags);
      } else {
        if (S.depth >= MAX_INCLUDE_DEPTH) {
          fail(
            `Include nesting deeper than ${MAX_INCLUDE_DEPTH} levels at "${name}"`,
            "include-recursion",
          );
        }
        const bytes = S.opts.readFile(name);
        if (!bytes) throw new FileException(`${name} was not found.`);
        if (!isArchiveXML(bytes)) fail(`File "${name}" is not an XML file`, "include-not-xml");
        S.depth++;
        try {
          loadWorldXML(S, bytes, name, (mask | XML.includes) >>> 0, flags | LOAD_INCLUDE);
        } catch (e) {
          if (e instanceof ArchiveException) {
            fail(`Error in file "${name}"`, "include-error");
          }
          throw e;
        } finally {
          S.depth--;
        }
      }
    } else if (!plugins) {
      node.used = false; // so the plugin pass sees it
    }
  } finally {
    S.fileName = savedName;
    S.lastLine = savedLine;
  }
}

/** An `<include plugin="y">` of a world: the plugin is loaded with the
 * world's mask (so duplicates replace, and world-only sections are errors). */
function loadPluginFromWorld(S: Session, name: ByteString, mask: number, flags: number): void {
  const warningsBefore = S.warnings.length;
  const record: PluginLoadRecord = { name, result: emptyResult(E_PROBLEMS_LOADING_PLUGIN) };
  S.pluginLoads.push(record);
  const bytes = S.opts.readFile(name);
  if (!bytes) {
    record.result = emptyResult(E_PLUGIN_FILE_NOT_FOUND);
    throw new FileException(`${name} was not found.`);
  }
  if (!isArchiveXML(bytes)) {
    fail(`File "${name}" is not an XML file`, "include-not-xml");
  }
  const before = S.plugins.length;
  try {
    loadWorldXML(S, bytes, name, (mask | XML.plugins) >>> 0, flags);
  } catch (e) {
    if (e instanceof ArchiveException) {
      record.result = {
        ...emptyResult(E_PROBLEMS_LOADING_PLUGIN),
        failure: lastCannotLoad(S, warningsBefore),
        warnings: S.warnings.slice(warningsBefore),
      };
      fail(`Error in file "${name}"`, "include-error");
    }
    throw e;
  }
  const P = S.plugins.length > before ? S.lastPlaced : null;
  if (P) record.result = pluginResult(S, P, warningsBefore);
}

function lastCannotLoad(S: Session, from: number): LoadMessage | null {
  for (let i = S.warnings.length - 1; i >= from; i--) {
    const w = S.warnings[i];
    if (w && w.type === "Cannot load") return w;
  }
  return null;
}

function emptyResult(code: number): PluginLoadResult {
  return {
    code,
    plugin: null,
    failure: null,
    warnings: [],
    counts: null,
    countsAfterScript: false,
    position: -1,
    steps: [],
    patternsChecked: false,
  };
}

function pluginResult(S: Session, P: PluginState, warningsFrom: number): PluginLoadResult {
  return {
    code: E_OK,
    plugin: describePlugin(P),
    failure: null,
    warnings: S.warnings.slice(warningsFrom),
    counts: P.counts,
    countsAfterScript: P.countsAfterScript,
    position: P.position,
    steps: P.steps.slice(),
    patternsChecked: S.opts.compilePattern !== undefined,
  };
}

// ---- <plugin> -----------------------------------------------------------------------------------

function loadPluginXML(S: Session, parent: XmlElement): void {
  for (const node of loadLoop(S, parent, "plugin")) {
    try {
      if (S.currentPlugin) fail("Can only have one plugin per file", "plugin-twice");
      const P = newPluginState();
      S.currentPlugin = P;
      const H = P.header;
      if (!S.fileName.includes("\\") && !S.fileName.includes("/")) {
        S.fileName = S.dirs.plugins + S.fileName;
      }
      H.source = S.fileName;
      H.directory = extractDirectory(S.fileName);
      [, H.name] = getString(S, node, "name", "", false, true);
      [, H.author] = getString(S, node, "author", "", false, true);
      [, H.language] = getString(S, node, "language", "", false, true);
      [, H.id] = getString(S, node, "id", "", false, true);
      [, H.purpose] = getString(S, node, "purpose", "", false, true);
      H.date_written = getDate(S, node, "date_written");
      H.date_modified = getDate(S, node, "date_modified");
      [, H.sequence] = getNumber(S, node, "sequence", DEFAULT_PLUGIN_SEQUENCE, true, -10000, 10000);
      [, H.save_state] = getBoolean(S, node, "save_state", false, false);
      [, H.requires] = getDouble(S, node, "requires", 0, false, 0.0, 1000.0);
      [, H.version] = getDouble(S, node, "version", 0, false, 0.0);

      // myAtoF reads the number that the version starts with.
      if (H.requires > Number.parseFloat(MUSHCLIENT_VERSION)) {
        fail(
          `Plugin requires MUSHclient version ${formatG(H.requires)} or above`,
          "plugin-requires",
        );
      }
      if (H.name === "") fail("Plugin must have a name", "plugin-no-name");
      if (checkObjectName(H.name).bad) fail("Plugin name is invalid", "plugin-bad-name");
      if (H.name.length > 32) fail("Plugin name cannot be > 32 characters", "plugin-name-long");
      if (H.author.length > 32) {
        fail("Plugin author name cannot be > 32 characters", "plugin-author-long");
      }
      if (H.purpose.length > 100) {
        fail("Plugin purpose cannot be > 100 characters", "plugin-purpose-long");
      }
      if (H.id === "") fail('Plugin must have a unique "id" field', "plugin-no-id");
      if (H.id.length !== PLUGIN_UNIQUE_ID_LENGTH) {
        fail(
          `Plugin "id" field must be ${PLUGIN_UNIQUE_ID_LENGTH} characters long`,
          "plugin-bad-id",
        );
      }
      for (let i = 0; i < H.id.length; i++) {
        if (!isXdigit(H.id.charCodeAt(i))) {
          fail(
            `Plugin "id" field must be ${PLUGIN_UNIQUE_ID_LENGTH} hex characters`,
            "plugin-bad-id",
          );
        }
      }
      H.id = lower(H.id);
      for (const other of S.plugins) {
        if (pluginId(other) === H.id) {
          fail(`The plugin '${pluginName(other)}' is already loaded.`, "plugin-duplicate-id");
        }
      }
      H.language = lower(H.language);
      if (H.language !== "" && !LANGUAGES.includes(H.language)) {
        fail(`Language "${H.language}" not supported`, "plugin-language");
      }
      [, H.description] = findNodeContents(S, node, "description", "", false);
      loadStateFile(S, P);
    } catch (e) {
      S.currentPlugin = null;
      throw e;
    }
    checkUsed(S, node);
  }
}

const pluginId = (p: PluginState | LoadedPluginRef): ByteString =>
  "header" in p ? p.header.id : p.id;
const pluginName = (p: PluginState | LoadedPluginRef): ByteString =>
  "header" in p ? p.header.name : p.name;
const pluginSequence = (p: PluginState | LoadedPluginRef | undefined): number =>
  p === undefined ? 0 : "header" in p ? p.header.sequence : p.sequence;

/** The file a plugin's variables are saved in: `<state folder><world id>-<plugin id>-state.xml`. */
export function stateFilePath(stateDir: ByteString, worldId: ByteString, pluginId: ByteString) {
  return `${stateDir}${worldId}-${pluginId}-state.xml`;
}

/** The plugin's state file, read in Load_Plugin_XML right after the header:
 * its variables go into the plugin, replacing any of the same name. */
function loadStateFile(S: Session, P: PluginState): void {
  const savedName = S.fileName;
  const savedLine = S.lastLine;
  try {
    S.fileName = S.dirs.state;
    if (S.dirs.plugins === "") fail("No plugins directory specified", "no-plugins-dir");
    if (S.worldId === "") fail("No world ID specified", "no-world-id");
    S.fileName = stateFilePath(S.dirs.state, S.worldId, P.header.id);
    const bytes = S.opts.readFile(S.fileName);
    if (bytes === null) {
      P.steps.push({ step: "state-file", outcome: "skipped", detail: "none" });
      return;
    }
    if (isArchiveXML(bytes)) {
      try {
        loadWorldXML(S, bytes, S.fileName, STATE_FILE_MASK, 0);
      } catch (e) {
        if (e instanceof ArchiveException) {
          P.steps.push({ step: "state-file", outcome: "failed" });
          fail(`Error processing plugin state file "${S.fileName}"`, "state-file");
        }
        throw e;
      }
      P.steps.push({ step: "state-file", outcome: "done" });
    } else if (bytes.length > 0) {
      P.steps.push({ step: "state-file", outcome: "failed" });
      fail(`Plugin state "${S.fileName}" is not an XML file`, "state-file-not-xml");
    } else {
      P.steps.push({ step: "state-file", outcome: "skipped", detail: "empty" });
    }
  } finally {
    S.fileName = savedName;
    S.lastLine = savedLine;
  }
}

/** Load_Scripts_XML: each `<script>` appended with CR LF. */
function loadScriptsXML(S: Session, parent: XmlElement): void {
  for (const el of loadLoop(S, parent, "script")) {
    const P = S.currentPlugin;
    try {
      if (!P || P.header.language === "") {
        fail("Cannot have <script> tag if no language specified", "script-no-language");
      } else {
        P.script += el.content + "\r\n";
      }
    } catch (e) {
      S.handle("script not loaded", e);
    }
    checkUsed(S, el);
  }
}

// ---- <world> ---------------------------------------------------------------------------------

function loadGeneralXML(S: Session, parent: XmlElement, flags: number): void {
  for (const w of loadLoop(S, parent, "world")) {
    const useDefault = versionAndDefaults(S, w, flags);
    if (S.currentPlugin) fail("<world> tag cannot be used inside a plugin", "world-in-plugin");
    const N = S.world.numericOptions;
    const A = S.world.alphaOptions;
    for (const opt of NUMERIC_OPTIONS) {
      try {
        if (opt.type === "colour") {
          const [found, v] = getColour(S, w, opt.name, 0, true);
          if (found) N[opt.name] = v;
        } else if (opt.type === "boolean") {
          const [found, v] = getBoolean(S, w, opt.name, false, useDefault);
          if (found) N[opt.name] = v ? 1 : 0;
          else if (!useDefault) N[opt.name] = 0;
        } else {
          const [found, v] = getNumber(S, w, opt.name, 0, true, opt.min, opt.max);
          if (found) N[opt.name] = v;
        }
      } catch (e) {
        S.handle(`option '${opt.name}' not set`, e);
      }
    }
    for (const opt of ALPHA_OPTIONS) {
      if (opt.flags & OPT_MULTLINE) continue;
      try {
        let [found, v] = getString(S, w, opt.name, "", useDefault, !(opt.flags & OPT_KEEP_SPACES));
        if (found) {
          if (opt.flags & OPT_PASSWORD) {
            // Passwords are not kept: the value is dropped here and reported
            // by name only. MUSHclient may store it base64-encoded.
            const [, encoded] = getBoolean(S, w, `${opt.name}_base64`, false, false);
            if (trimWs(v) !== "" && !S.droppedPasswords.includes(opt.name)) {
              S.droppedPasswords.push(opt.name);
            }
            // MUSHclient decodes it, and a bad length is an error for this
            // option; the check needs only the length, never the value.
            const bad = encoded && trimWs(v).replace(/[ \t\n\r\f\v]/g, "").length % 4 !== 0;
            v = "";
            if (bad) {
              fail("Not a valid base64 string - incorrect length (not mod 4).", "bad-base64");
            }
          }
          if (opt.flags & OPT_WORLD_ID) {
            if (v.length !== PLUGIN_UNIQUE_ID_LENGTH) {
              fail(
                `World "id" field must be ${PLUGIN_UNIQUE_ID_LENGTH} characters long`,
                "world-bad-id",
              );
            }
            for (let i = 0; i < v.length; i++) {
              if (!isXdigit(v.charCodeAt(i))) {
                fail(
                  `World "id" field must be ${PLUGIN_UNIQUE_ID_LENGTH} hex characters`,
                  "world-bad-id",
                );
              }
            }
            v = lower(v);
          }
          A[opt.name] = v;
        } else if (!useDefault) {
          A[opt.name] = opt.flags & OPT_WORLD_ID ? S.newWorldId() : "";
        }
      } catch (e) {
        S.handle(`option '${opt.name}' not set`, e);
      }
    }
    for (const opt of ALPHA_OPTIONS) {
      if (!(opt.flags & OPT_MULTLINE)) continue;
      try {
        const [found, v] = findNodeContents(S, w, opt.name, "", useDefault);
        if (found) A[opt.name] = v;
        else if (!useDefault) A[opt.name] = "";
      } catch (e) {
        S.handle(`option '${opt.name}' not set`, e);
      }
    }
    S.worldId = A["id"] ?? "";
    checkUsed(S, w);
  }
}

// ---- triggers, aliases, timers, variables ---------------------------------------------------------

function loadItemsXML(
  S: Session,
  parent: XmlElement,
  flags: number,
  groupName: string,
  itemName: string,
  failText: string,
  loadOne: (el: XmlElement, useDefault: boolean) => unknown,
): void {
  for (const group of loadLoop(S, parent, groupName)) {
    const useDefault = versionAndDefaults(S, group, flags);
    for (const el of loadLoop(S, group, itemName)) {
      try {
        if (loadOne(el, useDefault) === false) continue;
        S.loaded[groupName as "triggers" | "aliases" | "timers" | "variables"]++;
      } catch (e) {
        if (!(e instanceof LoadException)) throw e;
        S.handle(failText, e);
      }
    }
    checkUsed(S, group);
  }
}

function noteSendToScript(S: Session, sendTo: number): void {
  if ((sendTo === SEND_TO.script || sendTo === SEND_TO.scriptAfterOmit) && S.currentPlugin) {
    S.currentPlugin.sendToScriptUsed = true;
  }
}

/** regcomp, through the injected compiler; a pattern that does not compile
 * rejects the item. */
function compilePattern(S: Session, pattern: ByteString, options: number): void {
  const compile = S.opts.compilePattern;
  if (!compile) return;
  const r = compile(byteStringToBytes(pattern), options);
  if (r.kind === "error") {
    const why = `Failed: ${bytesToByteString(r.message)} at offset ${r.offset}`;
    fail(`Error "${why}" processing regular expression "${pattern}"`, "bad-regexp");
  }
}

const isUtf8 = (S: Session): boolean => S.opts.utf8 ?? (S.world.numericOptions["utf_8"] ?? 0) !== 0;

/** CMUSHclientDoc::Load_One_Trigger_XML */
function loadOneTrigger(
  S: Session,
  node: XmlElement,
  mask: number,
  groupDefault: boolean,
  flags: number,
): void {
  const t = newTrigger();
  const [, ud] = getBoolean(S, node, "defaults", groupDefault, true);
  const B = (n: keyof Trigger & string) => {
    const [, v] = getBoolean(S, node, n, t[n] as boolean, ud);
    (t as Record<string, unknown>)[n] = v;
  };
  const Str = (n: keyof Trigger & string, trim: boolean) => {
    const [, v] = getString(S, node, n, t[n] as string, ud, trim);
    (t as Record<string, unknown>)[n] = v;
  };
  const N = (n: keyof Trigger & string, lo: number, hi: number) => {
    const [, v] = getNumber(S, node, n, t[n] as number, ud, lo, hi);
    (t as Record<string, unknown>)[n] = v;
  };
  N("clipboard_arg", 0, 10);
  {
    // Even without defaults, no custom_colour means "no change".
    const [found, c] = getNumber(S, node, "custom_colour", 0, true, 0, MAX_CUSTOM + 1);
    t.custom_colour = found ? c : 0;
  }
  B("enabled");
  B("expand_variables");
  Str("group", true);
  Str("variable", true);
  B("ignore_case");
  B("keep_evaluating");
  N("lines_to_match", 0, MAX_RECENT_LINES);
  N("colour_change_type", 0, 2);
  Str("match", false);
  B("multi_line");
  Str("name", true);
  B("omit_from_log");
  B("omit_from_output");
  B("regexp");
  B("repeat");
  Str("script", true);
  N("send_to", 0, SEND_TO.last - 1);
  N("sequence", 0, 10000);
  Str("sound", true);
  B("sound_if_inactive");
  B("lowercase_wildcard");
  B("temporary");
  N("user", LONG_MIN, LONG_MAX);
  B("one_shot");
  noteSendToScript(S, t.send_to);
  B("make_bold");
  B("make_italic");
  B("make_underline");
  {
    let [found, c] = getNumber(S, node, "text_colour", 0, ud, 0, 15);
    if (found) t.text_colour = c;
    [found, c] = getNumber(S, node, "back_colour", 0, ud, 0, 15);
    if (found) t.back_colour = c;
  }
  B("bold");
  B("match_back_colour");
  B("match_bold");
  B("match_inverse");
  B("match_italic");
  B("match_text_colour");
  B("match_underline");
  B("inverse");
  B("italic");
  [, t.other_text_colour] = getColour(S, node, "other_text_colour", t.other_text_colour, ud);
  [, t.other_back_colour] = getColour(S, node, "other_back_colour", t.other_back_colour, ud);
  [, t.send] = findNodeContents(S, node, "send", t.send, ud);

  // Older files: the label names the variable for "send to variable".
  if (t.variable === "" && t.name !== "" && t.send_to === SEND_TO.variable) t.variable = t.name;
  if (t.variable === "") {
    if (t.send_to === SEND_TO.variable) {
      fail("Must have variable for 'send to variable'", "item-no-variable");
    }
  } else if (checkObjectName(t.variable).bad) {
    fail(`Invalid trigger variable "${t.variable}" `, "item-bad-variable");
  }
  let key = t.name;
  if (key !== "") {
    const c = checkObjectName(key);
    if (c.bad) fail(`Invalid trigger label "${t.name}" `, "item-bad-label");
    key = c.name;
  }
  if (t.match === "") fail("Must have trigger match text", "item-no-match");
  key = key === "" || key[0] === "*" ? "*trigger" + S.uniqueString() : lower(key);
  const map = S.store().triggers;
  if (map.has(key)) {
    if (!(mask & XML.overwrite)) fail(`Duplicate trigger label "${key}" `, "item-duplicate-label");
    map.delete(key);
  }
  compilePattern(
    S,
    t.regexp ? t.match : convertToRegularExpression(t.match),
    (t.ignore_case ? PCRE_CASELESS : 0) |
      (t.multi_line ? PCRE_MULTILINE : 0) |
      (isUtf8(S) ? PCRE_UTF8 : 0),
  );
  t.included = (flags & LOAD_INCLUDE) !== 0;
  if (t.name === "" && !(mask & XML.pasteDuplicate)) {
    for (const ex of map.values()) if (same(ex, t, TRIGGER_SAME)) return;
  }
  map.set(key, t);
  checkUsed(S, node);
}

/** CMUSHclientDoc::Load_One_Alias_XML. False when the alias is left out as a
 * duplicate, and then ImportXML does not count it. Triggers and timers left
 * out that way are counted. */
function loadOneAlias(
  S: Session,
  node: XmlElement,
  mask: number,
  groupDefault: boolean,
  flags: number,
): boolean {
  const a = newAlias();
  const [, ud] = getBoolean(S, node, "defaults", groupDefault, true);
  const B = (n: keyof Alias & string) => {
    const [, v] = getBoolean(S, node, n, a[n] as boolean, ud);
    (a as Record<string, unknown>)[n] = v;
  };
  const Str = (n: keyof Alias & string, trim: boolean) => {
    const [, v] = getString(S, node, n, a[n] as string, ud, trim);
    (a as Record<string, unknown>)[n] = v;
  };
  const N = (n: keyof Alias & string, lo: number, hi: number) => {
    const [, v] = getNumber(S, node, n, a[n] as number, ud, lo, hi);
    (a as Record<string, unknown>)[n] = v;
  };
  Str("name", true);
  Str("script", true);
  Str("match", false);
  B("enabled");
  B("expand_variables");
  Str("group", true);
  Str("variable", true);
  B("omit_from_log");
  B("regexp");
  N("send_to", 0, SEND_TO.last - 1);
  B("omit_from_command_history");
  B("omit_from_output");
  B("menu");
  B("ignore_case");
  B("keep_evaluating");
  N("sequence", 0, 10000);
  B("echo_alias");
  N("user", LONG_MIN, LONG_MAX);
  B("temporary");
  B("one_shot");
  noteSendToScript(S, a.send_to);
  // Before 3.35 these were separate flags; now they are send_to values.
  const [, speed] = getBoolean(S, node, "speed_walk", false, ud);
  const [, setVar] = getBoolean(S, node, "set_variable", false, ud);
  const [, queue] = getBoolean(S, node, "queue", false, ud);
  if (speed) {
    if (a.send_to !== SEND_TO.world && a.send_to !== SEND_TO.speedwalk) {
      fail("'speed_walk' incompatible with 'send_to'", "item-legacy-conflict");
    }
    a.send_to = SEND_TO.speedwalk;
  }
  if (setVar) {
    if (a.send_to !== SEND_TO.world && a.send_to !== SEND_TO.variable) {
      fail("'set_variable' incompatible with 'send_to'", "item-legacy-conflict");
    }
    a.send_to = SEND_TO.variable;
  }
  if (queue) {
    if (a.send_to !== SEND_TO.world && a.send_to !== SEND_TO.commandQueue) {
      fail("'queue' incompatible with 'send_to'", "item-legacy-conflict");
    }
    a.send_to = SEND_TO.commandQueue;
  }
  [, a.send] = findNodeContents(S, node, "send", a.send, ud);

  if (a.variable === "") {
    if (a.send_to === SEND_TO.variable) {
      fail("Must have variable name for 'send to variable'", "item-no-variable");
    }
  } else if (checkObjectName(a.variable).bad) {
    fail(`Invalid alias variable "${a.variable}" `, "item-bad-variable");
  }
  let key = a.name;
  if (key !== "") {
    const c = checkObjectName(key);
    if (c.bad) fail(`Invalid alias label "${a.name}" `, "item-bad-label");
    key = c.name;
  }
  if (a.match === "") fail("Must have alias match text", "item-no-match");
  key = key === "" || key[0] === "*" ? "*alias" + S.uniqueString() : lower(key);
  const map = S.store().aliases;
  if (map.has(key)) {
    if (!(mask & XML.overwrite)) fail(`Duplicate alias label "${key}" `, "item-duplicate-label");
    map.delete(key);
  }
  // Aliases are compiled without PCRE's UTF-8 flag (ALIASES_USE_UTF8 is 0).
  compilePattern(
    S,
    a.regexp ? a.match : convertToRegularExpression(a.match),
    a.ignore_case ? PCRE_CASELESS : 0,
  );
  a.included = (flags & LOAD_INCLUDE) !== 0;
  if (a.name === "" && !(mask & XML.pasteDuplicate)) {
    for (const ex of map.values()) if (same(ex, a, ALIAS_SAME)) return false;
  }
  map.set(key, a);
  checkUsed(S, node);
  return true;
}

/** CMUSHclientDoc::Load_One_Timer_XML */
function loadOneTimer(
  S: Session,
  node: XmlElement,
  mask: number,
  groupDefault: boolean,
  flags: number,
): void {
  const t = newTimer();
  const [, ud] = getBoolean(S, node, "defaults", groupDefault, true);
  const B = (n: keyof Timer & string) => {
    const [, v] = getBoolean(S, node, n, t[n] as boolean, ud);
    (t as Record<string, unknown>)[n] = v;
  };
  const Str = (n: keyof Timer & string, trim: boolean) => {
    const [, v] = getString(S, node, n, t[n] as string, ud, trim);
    (t as Record<string, unknown>)[n] = v;
  };
  const N = (n: keyof Timer & string, lo: number, hi: number) => {
    const [, v] = getNumber(S, node, n, t[n] as number, ud, lo, hi);
    (t as Record<string, unknown>)[n] = v;
  };
  const D = (n: keyof Timer & string, lo: number, hi: number) => {
    const [, v] = getDouble(S, node, n, t[n] as number, ud, lo, hi);
    (t as Record<string, unknown>)[n] = v;
  };
  Str("name", true);
  Str("script", true);
  B("enabled");
  [, t.at_time] = getBoolean(S, node, "at_time", false, ud);
  Str("group", true);
  Str("variable", true);
  B("one_shot");
  B("active_closed");
  N("send_to", 0, SEND_TO.last - 1);
  B("omit_from_output");
  B("omit_from_log");
  noteSendToScript(S, t.send_to);
  N("hour", 0, 23);
  N("minute", 0, 59);
  D("second", 0, 59.9999);
  if (!t.at_time && !(t.hour || t.minute || t.second > 0.0)) {
    fail("Timer for 'every' time cannot have zero interval", "timer-zero-interval");
  }
  N("offset_hour", 0, 23);
  N("offset_minute", 0, 59);
  D("offset_second", 0, 59.9999);
  N("user", LONG_MIN, LONG_MAX);
  B("temporary");
  const [, speed] = getBoolean(S, node, "speed_walk", false, ud);
  const [, note] = getBoolean(S, node, "note", false, ud);
  if (speed) {
    if (t.send_to !== SEND_TO.world && t.send_to !== SEND_TO.speedwalk) {
      fail("'speed_walk' incompatible with 'send_to'", "item-legacy-conflict");
    }
    t.send_to = SEND_TO.speedwalk;
  }
  if (note) {
    if (t.send_to !== SEND_TO.world && t.send_to !== SEND_TO.output) {
      fail("'note' incompatible with 'send_to'", "item-legacy-conflict");
    }
    t.send_to = SEND_TO.output;
  }
  [, t.send] = findNodeContents(S, node, "send", t.send, ud);

  if (t.variable === "") {
    if (t.send_to === SEND_TO.variable) {
      fail("Must have variable name for 'send to variable'", "item-no-variable");
    }
  } else if (checkObjectName(t.variable).bad) {
    fail(`Invalid timer variable "${t.variable}" `, "item-bad-variable");
  }
  let key = t.name;
  if (key !== "") {
    const c = checkObjectName(key);
    if (c.bad) fail(`Invalid timer label "${t.name}" `, "item-bad-label");
    key = c.name;
  }
  key = key === "" || key[0] === "*" ? "*timer" + S.uniqueString() : lower(key);
  const map = S.store().timers;
  if (map.has(key)) {
    if (!(mask & XML.overwrite)) fail(`Duplicate timer label "${key}" `, "item-duplicate-label");
    map.delete(key);
  }
  t.included = (flags & LOAD_INCLUDE) !== 0;
  if (t.name === "" && !(mask & XML.pasteDuplicate)) {
    for (const ex of map.values()) if (same(ex, t, TIMER_SAME)) return;
  }
  map.set(key, t);
  checkUsed(S, node);
}

/** CMUSHclientDoc::Load_One_Variable_XML: a variable of the same name is
 * replaced (with a warning when its contents differ, unless overwriting). */
function loadOneVariable(S: Session, node: XmlElement, mask: number, groupDefault: boolean): void {
  getBoolean(S, node, "defaults", groupDefault, true);
  const [, name] = getString(S, node, "name", "", true);
  const [, trim] = getBoolean(S, node, "trim", false, false);
  const contents = trim ? trimNewlines(node.content) : node.content;
  const c = checkObjectName(name);
  if (c.bad) fail(`Invalid variable name "${c.name}" `, "item-bad-variable");
  const map = S.store().variables;
  const old = map.get(c.name);
  if (old) {
    if (old.contents !== contents && !(mask & XML.overwrite)) {
      S.loadError(
        c.name,
        "overwriting existing variable contents",
        node.line,
        "variable-overwritten",
      );
    }
    map.delete(c.name);
  }
  map.set(c.name, { name, contents });
  checkUsed(S, node);
}

// ---- macros, colours, keypad, printing (world files only) -------------------------------------

function loadMacrosXML(S: Session, parent: XmlElement, flags: number): void {
  for (const g of loadLoop(S, parent, "macros")) {
    const useDefault = versionAndDefaults(S, g, flags);
    if (S.currentPlugin) fail("<macros> tag cannot be used inside a plugin", "macros-in-plugin");
    for (const el of loadLoop(S, g, "macro")) {
      try {
        const [, ud] = getBoolean(S, el, "defaults", useDefault, true);
        const [, name] = getString(S, el, "name", "", ud, true);
        const [, type] = getString(S, el, "type", "", ud, true);
        const [, send] = findNodeContents(S, el, "send", "", true);
        if (!MACRO_NAMES.includes(name)) {
          fail(`Macro named "${name}" not recognised`, "macro-unknown");
        }
        if (type !== "replace" && type !== "send_now" && type !== "insert") {
          fail(
            type === "" ? "Macro type must be specified" : `Macro type "${type}" not recognised`,
            "macro-type",
          );
        }
        S.world.macros.delete(name);
        S.world.macros.set(name, { name, type, send });
        checkUsed(S, el);
        S.loaded.macros++;
      } catch (e) {
        if (!(e instanceof LoadException)) throw e;
        S.handle("macro not loaded", e);
      }
    }
    checkUsed(S, g);
  }
}

function loadKeypadXML(S: Session, parent: XmlElement, flags: number): void {
  for (const g of loadLoop(S, parent, "keypad")) {
    versionAndDefaults(S, g, flags);
    if (S.currentPlugin) fail("<keypad> tag cannot be used inside a plugin", "keypad-in-plugin");
    for (const el of loadLoop(S, g, "key")) {
      try {
        getBoolean(S, el, "defaults", false, true);
        const [, name] = getString(S, el, "name", "", true);
        const [, send] = findNodeContents(S, el, "send", "", true);
        if (!KEYPAD_NAMES.includes(name)) fail(`Key named "${name}" not recognised`, "key-unknown");
        S.world.keypad.delete(name);
        S.world.keypad.set(name, { name, send });
        checkUsed(S, el);
        S.loaded.keypad++;
      } catch (e) {
        if (!(e instanceof LoadException)) throw e;
        S.handle("key not loaded", e);
      }
    }
    checkUsed(S, g);
  }
}

function loadColoursXML(S: Session, parent: XmlElement, flags: number): void {
  for (const g of loadLoop(S, parent, "colours")) {
    const useDefault = versionAndDefaults(S, g, flags);
    if (S.currentPlugin) fail("<colours> tag cannot be used inside a plugin", "colours-in-plugin");
    const one = (el: XmlElement, group: "normal" | "bold" | "custom", max: number) => {
      try {
        const [, ud] = getBoolean(S, el, "defaults", useDefault, true);
        const [found, seq] = getNumber(S, el, "seq", 0, false, 1, max);
        if (!found) fail('Colour sequence ("seq") must be specified', "colour-no-seq");
        const map = S.world.colours[group];
        const rec: Mutable<ColourDescription> = { ...map.get(seq), seq };
        if (group === "custom") {
          const [fn, name] = getString(S, el, "name", "", ud, true);
          if (fn || !ud) rec.name = name;
          const [ft, text] = getColour(S, el, "text", 0, ud);
          if (ft || !ud) rec.text = text;
          const [fb, back] = getColour(S, el, "back", 0, ud);
          if (fb || !ud) rec.back = back;
        } else {
          const [fr, rgb] = getColour(S, el, "rgb", 0, ud);
          if (fr || !ud) rec.rgb = rgb;
        }
        map.set(seq, rec);
        checkUsed(S, el);
        S.loaded.colours++;
      } catch (e) {
        if (!(e instanceof LoadException)) throw e;
        S.handle("colour not loaded", e);
      }
    };
    const ansi = findNode(S, g, "ansi");
    if (ansi) {
      for (const which of ["normal", "bold"] as const) {
        const nb = findNode(S, ansi, which);
        if (nb) {
          for (const el of loadLoop(S, nb, "colour")) one(el, which, 8);
          checkUsed(S, nb);
        }
      }
      checkUsed(S, ansi);
    }
    const custom = findNode(S, g, "custom");
    if (custom) {
      for (const el of loadLoop(S, custom, "colour")) one(el, "custom", MAX_CUSTOM);
      checkUsed(S, custom);
    }
    checkUsed(S, g);
  }
}

function loadPrintingXML(S: Session, parent: XmlElement, flags: number): void {
  for (const g of loadLoop(S, parent, "printing")) {
    const useDefault = versionAndDefaults(S, g, flags);
    if (S.currentPlugin) {
      fail("<printing> tag cannot be used inside a plugin", "printing-in-plugin");
    }
    const ansi = findNode(S, g, "ansi");
    if (ansi) {
      for (const which of ["normal", "bold"] as const) {
        const nb = findNode(S, ansi, which);
        if (!nb) continue;
        for (const el of loadLoop(S, nb, "style")) {
          try {
            const [, ud] = getBoolean(S, el, "defaults", useDefault, true);
            const [found, seq] = getNumber(S, el, "seq", 0, false, 1, 8);
            if (!found) fail('Style sequence ("seq") must be specified', "style-no-seq");
            const map = S.world.printing[which];
            const rec: Mutable<PrintStyleDescription> = { ...map.get(seq), seq };
            for (const k of ["bold", "italic", "underline"] as const) {
              const [f, v] = getBoolean(S, el, k, false, ud);
              if (f) rec[k] = v;
            }
            map.set(seq, rec);
            checkUsed(S, el);
            S.loaded.printing++;
          } catch (e) {
            if (!(e instanceof LoadException)) throw e;
            S.handle("style not loaded", e);
          }
        }
        checkUsed(S, nb);
      }
      checkUsed(S, ansi);
    }
    checkUsed(S, g);
  }
}

// ---- entry points ---------------------------------------------------------------------------

/**
 * Loads a plugin as MUSHclient's LoadPlugin does (InternalLoadPlugin): the
 * file at `path` (a Windows-style path) through `options.readFile`, into the
 * world described by the options (its id, folders, its plugins already
 * loaded). Code 0, 30030 when the file cannot be read, 30031 otherwise.
 */
export function loadPlugin(path: ByteString, options: LoaderOptions): PluginLoadResult {
  const S = new Session(options);
  const bytes = options.readFile(path);
  if (bytes === null) return emptyResult(E_PLUGIN_FILE_NOT_FOUND);
  try {
    loadWorldXML(S, bytes, path, PLUGIN_MASK, 0);
  } catch (e) {
    if (!(e instanceof ArchiveException)) throw e;
    return {
      ...emptyResult(E_PROBLEMS_LOADING_PLUGIN),
      failure: lastCannotLoad(S, 0),
      warnings: S.warnings.slice(),
      patternsChecked: options.compilePattern !== undefined,
    };
  }
  const P = S.lastPlaced;
  if (!P) throw new Error("plugin loaded but not placed");
  return pluginResult(S, P, 0);
}

/**
 * Loads a world file as MUSHclient opens one: the file must look like
 * MUSHclient XML; its includes, options and items are read, then the
 * plugins it includes are each loaded in turn. A password in the file is
 * dropped and reported by name in `droppedPasswords`.
 */
export function loadWorld(path: ByteString, options: LoaderOptions): WorldLoadResult {
  const S = new Session({ ...options, worldPath: options.worldPath ?? path });
  const failed = (message: string, code: string): WorldLoadResult => ({
    ok: false,
    world: null,
    failure: { file: path, line: 0, type: "Cannot load", message, code },
    warnings: S.warnings.slice(),
    pluginLoads: [],
    plugins: [],
    droppedPasswords: S.droppedPasswords.slice(),
  });
  const bytes = options.readFile(path);
  if (bytes === null) return failed(`${path} was not found.`, "file-not-found");
  if (!isArchiveXML(bytes)) {
    return failed("File does not have a valid MUSHclient XML signature.", "not-xml");
  }
  try {
    loadWorldXML(S, bytes, path, WORLD_MASK, 0);
  } catch (e) {
    if (!(e instanceof ArchiveException)) throw e;
    const f = lastCannotLoad(S, 0);
    return { ...failed(f?.message ?? "", f?.code ?? codeOf(e.inner)), failure: f };
  }
  const W = S.world;
  if (W.alphaOptions["id"] === "") W.alphaOptions["id"] = S.newWorldId();
  const plugins = S.plugins.filter((p): p is PluginState => "store" in p);
  const sorted = <T extends { seq: number }>(m: Map<number, T>): T[] =>
    [...m.values()].sort((a, b) => a.seq - b.seq);
  const world: WorldDescription = {
    numericOptions: { ...W.numericOptions },
    alphaOptions: { ...W.alphaOptions },
    triggers: [...W.store.triggers.values()].map((t) => ({ ...t })),
    aliases: [...W.store.aliases.values()].map((a) => ({ ...a })),
    timers: [...W.store.timers.values()].map((t) => ({ ...t })),
    variables: [...W.store.variables.values()].map((v) => ({ ...v })),
    macros: [...W.macros.values()],
    keypad: [...W.keypad.values()],
    colours: {
      normal: sorted(W.colours.normal),
      bold: sorted(W.colours.bold),
      custom: sorted(W.colours.custom),
    },
    printing: { normal: sorted(W.printing.normal), bold: sorted(W.printing.bold) },
    includes: S.includeFileList.slice(),
    plugins: plugins.map((p) => p.header.source),
  };
  return {
    ok: true,
    world,
    failure: null,
    warnings: S.warnings.slice(),
    pluginLoads: S.pluginLoads.map((r) => ({ name: r.name, result: r.result })),
    plugins: plugins.map(describePlugin),
    droppedPasswords: S.droppedPasswords.slice(),
  };
}

/** Load_Set's mask for a colours file: the colours alone, no plugins, the main file's plugins not loaded. */
export const COLOURS_FILE_MASK = XML.colours | XML.noPlugins | XML.importMainFileOnly;

/** What `loadColours` read from a colours file. */
export interface ColoursLoadResult {
  /**
   * `ok`; `unreadable`: the file could not be read; `not-xml`: it does not
   * look like MUSHclient XML (`IsArchiveXML`); `failed`: it did not load
   * ("Cannot load", a parse error, say); what loaded before the failure
   * (from an included file, say) is still given, as MUSHclient keeps it.
   */
  readonly outcome: "ok" | "unreadable" | "not-xml" | "failed";
  /**
   * The colours the file gave, each with only the fields it set (a field
   * left out under `defaults="y"` keeps the world's colour), sorted by `seq`.
   */
  readonly colours: WorldDescription["colours"];
  /** How many `<colour>` entries loaded (Load_Colours_XML's count). */
  readonly count: number;
  /** Every warning, and the failure, as LoadError reports them, in order. */
  readonly warnings: readonly LoadMessage[];
}

/**
 * A colours file as the ANSI Colour page's Load... reads one (Load_Set for
 * colours): Load_World_XML with the colours mask, so a file of any of
 * MUSHclient's kinds may be given and only its `<colours>` are taken (a
 * world file's other sections are reported as not used). Its included
 * files are read for their colours too, as MUSHclient reads them; plugins
 * are not loaded.
 */
export function loadColours(path: ByteString, options: LoaderOptions): ColoursLoadResult {
  const S = new Session(options);
  const empty = { normal: [], bold: [], custom: [] };
  const bytes = options.readFile(path);
  if (bytes === null) return { outcome: "unreadable", colours: empty, count: 0, warnings: [] };
  if (!isArchiveXML(bytes)) {
    return { outcome: "not-xml", colours: empty, count: 0, warnings: [] };
  }
  let outcome: ColoursLoadResult["outcome"] = "ok";
  try {
    loadWorldXML(S, bytes, path, COLOURS_FILE_MASK, 0);
  } catch (e) {
    if (!(e instanceof ArchiveException)) throw e;
    outcome = "failed";
  }
  const sorted = <T extends { seq: number }>(m: Map<number, T>): T[] =>
    [...m.values()].sort((a, b) => a.seq - b.seq);
  const W = S.world;
  return {
    outcome,
    colours: {
      normal: sorted(W.colours.normal),
      bold: sorted(W.colours.bold),
      custom: sorted(W.colours.custom),
    },
    count: S.loaded.colours,
    warnings: S.warnings.slice(),
  };
}

/** The counts of a description, as GetPluginInfo 9 to 12 would give them
 * before any script ran. */
export function countItems(p: {
  readonly triggers: readonly unknown[];
  readonly aliases: readonly unknown[];
  readonly timers: readonly unknown[];
  readonly variables: readonly unknown[];
}): ItemCounts {
  return {
    triggers: p.triggers.length,
    aliases: p.aliases.length,
    timers: p.timers.length,
    variables: p.variables.length,
  };
}

// ---- ImportXML ------------------------------------------------------------------------------

/** What `importXml` is given besides the loader's options. */
export interface ImportXmlOptions extends LoaderOptions {
  /** A plugin is importing: items go to it, and world-only sections are refused. */
  readonly inPlugin: boolean;
  /** The importing owner's items now, by internal name (variables by lower-case name). */
  readonly existing: {
    readonly triggers: ReadonlyMap<ByteString, TriggerDescription>;
    readonly aliases: ReadonlyMap<ByteString, AliasDescription>;
    readonly timers: ReadonlyMap<ByteString, TimerDescription>;
    readonly variables: ReadonlyMap<ByteString, VariableDescription>;
  };
}

/** What `importXml` loaded. Items are those added or replaced, by internal name. */
export interface ImportXmlResult {
  /** False: not MUSHclient XML, or the text did not load ("Cannot load"). */
  readonly ok: boolean;
  readonly counts: {
    readonly triggers: number;
    readonly aliases: number;
    readonly timers: number;
    readonly macros: number;
    readonly variables: number;
    readonly colours: number;
    readonly keypad: number;
    readonly printing: number;
  };
  readonly triggers: readonly (readonly [ByteString, TriggerDescription])[];
  readonly aliases: readonly (readonly [ByteString, AliasDescription])[];
  readonly timers: readonly (readonly [ByteString, TimerDescription])[];
  readonly variables: readonly VariableDescription[];
  readonly macros: readonly MacroDescription[];
  readonly keypad: readonly KeyDescription[];
  readonly colours: WorldDescription["colours"];
  readonly printing: WorldDescription["printing"];
  /** Every warning, and the failure, as LoadError reports them, in order. */
  readonly warnings: readonly LoadMessage[];
}

/** MUSHclient's name for text that came from no file. */
const CLIPBOARD_NAME = "Clipboard";

/** ImportXML's mask: everything but the plugin bits and the world's own options. */
const IMPORT_MASK =
  (0xffffffff &
    ~(XML.plugins | XML.noPlugins | XML.general | XML.pasteDuplicate | XML.importMainFileOnly)) >>>
  0;

/**
 * `ImportXML`: Load_World_XML on text in memory, with ImportXML's mask (items
 * replace those of the same label; the world's options and plugins are not
 * read). Text has no file, so its includes are not loaded (they are reported
 * as unused). The importing owner's items are the loader's starting point, so
 * duplicates are found as MUSHclient finds them.
 */
export function importXml(bytes: Uint8Array, options: ImportXmlOptions): ImportXmlResult {
  const S = new Session(options);
  if (options.inPlugin) S.currentPlugin = newPluginState();
  const store = S.store();
  for (const [k, v] of options.existing.triggers) store.triggers.set(k, { ...v });
  for (const [k, v] of options.existing.aliases) store.aliases.set(k, { ...v });
  for (const [k, v] of options.existing.timers) store.timers.set(k, { ...v });
  for (const [k, v] of options.existing.variables) store.variables.set(k, { ...v });
  const before = {
    triggers: new Map(store.triggers),
    aliases: new Map(store.aliases),
    timers: new Map(store.timers),
    variables: new Map(store.variables),
  };
  let ok = isArchiveXML(bytes);
  if (ok) {
    try {
      importWorldXML(S, bytes);
    } catch (e) {
      if (!(e instanceof ArchiveException)) throw e;
      ok = false;
    }
  }
  const changed = <T>(now: Map<string, T>, was: Map<string, T>) =>
    [...now].filter(([k, v]) => was.get(k) !== v).map(([k, v]) => [k, v] as const);
  const sorted = <T extends { seq: number }>(m: Map<number, T>): T[] =>
    [...m.values()].sort((a, b) => a.seq - b.seq);
  const W = S.world;
  return {
    ok,
    counts: { ...S.loaded },
    triggers: changed(store.triggers, before.triggers),
    aliases: changed(store.aliases, before.aliases),
    timers: changed(store.timers, before.timers),
    variables: changed(store.variables, before.variables).map(([, v]) => v),
    macros: [...W.macros.values()],
    keypad: [...W.keypad.values()],
    colours: {
      normal: sorted(W.colours.normal),
      bold: sorted(W.colours.bold),
      custom: sorted(W.colours.custom),
    },
    printing: { normal: sorted(W.printing.normal), bold: sorted(W.printing.bold) },
    warnings: S.warnings.slice(),
  };
}

/** Load_World_XML as ImportXML calls it, on text with no file name. */
function importWorldXML(S: Session, bytes: Uint8Array): void {
  const parser = new XmlParser();
  const mask = IMPORT_MASK;
  try {
    S.fileName = CLIPBOARD_NAME;
    S.lastLine = 0;
    parser.build(bytes, "");
    const root = parser.root;
    findNode(S, root, "?xml");
    let mu = findNode(S, root, "muclient");
    if (mu) checkUsed(S, root);
    else mu = root;
    S.includeStack = [CLIPBOARD_NAME];
    const flags = 0;
    if (mask & XML.triggers) {
      loadItemsXML(S, mu, flags, "triggers", "trigger", "trigger not loaded", (el, ud) =>
        loadOneTrigger(S, el, mask, ud, flags),
      );
    }
    if (mask & XML.aliases) {
      loadItemsXML(S, mu, flags, "aliases", "alias", "alias not loaded", (el, ud) =>
        loadOneAlias(S, el, mask, ud, flags),
      );
    }
    if (mask & XML.timers) {
      loadItemsXML(S, mu, flags, "timers", "timer", "timer not loaded", (el, ud) =>
        loadOneTimer(S, el, mask, ud, flags),
      );
    }
    if (mask & XML.macros) loadMacrosXML(S, mu, flags);
    if (mask & XML.variables) {
      loadItemsXML(S, mu, flags, "variables", "variable", "variable not loaded", (el, ud) =>
        loadOneVariable(S, el, mask, ud),
      );
    }
    if (mask & XML.colours) loadColoursXML(S, mu, flags);
    if (mask & XML.keypad) loadKeypadXML(S, mu, flags);
    if (mask & XML.printing) loadPrintingXML(S, mu, flags);
    // A plugin's <script> is read (and kept nowhere); the world's plugin
    // includes need a file, which text does not have.
    if (S.currentPlugin) loadScriptsXML(S, mu);
    checkUsed(S, mu);
  } catch (e) {
    if (S.lastLine === 0) S.lastLine = e instanceof XmlError ? e.line : parser.line;
    S.handle("Cannot load", e);
    throw new ArchiveException(e instanceof Error ? e : new Error(String(e)));
  }
}
