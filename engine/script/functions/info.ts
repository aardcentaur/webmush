// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// World options, GetInfo, the output buffer readers, the connection, random
// numbers, colours and a few small utilities (scriptingoptions.cpp,
// methods_info.cpp, methods_output.cpp, methods_utilities.cpp,
// methods_colours.cpp, and their Lua wrappers in lua_methods.cpp).
//
// GetInfo answers every selector the engine can answer truthfully. A selector
// MUSHclient does not know is nil, as in MUSHclient. A selector MUSHclient
// knows but whose fact the engine does not hold yet raises a Lua error that
// names it, rather than returning a value that is not true.

import type { BufferLine, BufferRun } from "../../api/core.ts";
import type { LuaTable, LuaValue } from "../../api/vm.ts";
import type { WorldArg, WorldContext, WorldReturn } from "../../api/world.ts";
import { bytes, text } from "../bytes.ts";
import { toCLong, toCULong } from "../random.ts";
import { ensurePreferencesDatabase, PREFERENCES_DATABASE_FILE } from "../prefs-database.ts";
import { RELATIVE_DIRECTORIES, type ScriptSession } from "../session.ts";
import { parseColour, trimWs } from "../xml/loader.ts";
import { colourToName } from "../xml/writer.ts";
import { WORLD_CONSTANTS } from "../world-table.ts";
import { workingFolder } from "../../storage/registry.ts";
import { outputImages } from "./output-images.ts";
import { ENGINE_SELECTORS, engineInfo } from "./info-engine.ts";
import {
  ctx,
  done,
  listOrNil,
  lstr,
  num,
  raise,
  type Registry,
  str,
  stringArray,
  toLong,
  toShort,
} from "./common.ts";

/** The version of MUSHclient whose behaviour WebMUSH follows. */
export const MUSHCLIENT_VERSION = "5.07";

// ------------------------------------------------------------------ Lua values

/** Lua 5.1's `lua_tonumber` of a string: decimal (strtod) or hexadecimal, spaces around. */
export function luaStringToNumber(s: string): number | null {
  const t = s.replace(/^[ \t\n\v\f\r]+|[ \t\n\v\f\r]+$/g, "");
  if (t === "") return null;
  if (/^0[xX][0-9a-fA-F]+$/.test(t)) return parseInt(t.slice(2), 16);
  if (/^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(t)) return Number(t);
  if (/^[-+]?(inf|infinity)$/i.test(t)) return t.startsWith("-") ? -Infinity : Infinity;
  if (/^[-+]?nan$/i.test(t)) return NaN;
  return null;
}

/** A Lua value's type name as `luaL_typename` gives it; "no value" for an absent argument. */
function typeName(v: WorldArg): string {
  if (v === undefined) return "no value";
  if (v === null) return "nil";
  if (typeof v === "boolean") return "boolean";
  if (typeof v === "number") return "number";
  if (typeof v === "string" || v instanceof Uint8Array) return "string";
  if (v.kind === "table") return "table";
  return v.what === "lightuserdata"
    ? "userdata"
    : v.what === "cycle" || v.what === "deep"
      ? "table"
      : v.what;
}

/** `lua_isnumber` + `lua_tonumber` of an "any" argument. */
function toNumber(v: WorldArg): number | null {
  if (typeof v === "number") return v;
  if (v instanceof Uint8Array) return luaStringToNumber(text(v));
  if (typeof v === "string") return luaStringToNumber(v);
  return null;
}

/** `my_checknumber` on an "any" argument: the number, or the stock error. */
function checkNumber(v: WorldArg, position: number, name: string): number | WorldReturn {
  const n = toNumber(v);
  if (n !== null) return n;
  return raise(`bad argument #${position} to '${name}' (number expected, got ${typeName(v)})`);
}

function keyed(pairs: readonly (readonly [string, LuaValue])[]): LuaTable {
  return { kind: "table", array: [], keyed: pairs.map(([k, v]) => [bytes(k), v] as const) };
}

// ------------------------------------------------------------------ GetInfo

/** Selectors 1 to 50 that are world options: the option each reads. */
const OPTION_SELECTORS: Readonly<Record<number, string>> = {
  1: "site",
  2: "name",
  3: "player",
  4: "send_to_world_file_preamble",
  5: "send_to_world_file_postamble",
  6: "send_to_world_line_preamble",
  7: "send_to_world_line_postamble",
  8: "notes",
  9: "new_activity_sound",
  10: "script_editor",
  11: "log_file_preamble",
  12: "log_file_postamble",
  13: "log_line_preamble_input",
  14: "log_line_preamble_notes",
  15: "log_line_preamble_output",
  16: "log_line_postamble_input",
  17: "log_line_postamble_notes",
  18: "log_line_postamble_output",
  19: "speed_walk_filler",
  20: "output_font_name",
  21: "speed_walk_prefix",
  22: "connect_text",
  23: "input_font_name",
  24: "paste_postamble",
  25: "paste_preamble",
  26: "paste_line_postamble",
  27: "paste_line_preamble",
  28: "script_language",
  29: "on_world_open",
  30: "on_world_close",
  31: "on_world_connect",
  32: "on_world_disconnect",
  33: "on_world_get_focus",
  34: "on_world_lose_focus",
  35: "script_filename",
  36: "script_prefix",
  37: "auto_say_string",
  38: "auto_say_override_prefix",
  39: "tab_completion_defaults",
  40: "auto_log_file_name",
  41: "recall_line_preamble",
  42: "terminal_identification",
  43: "mapping_failure",
  44: "on_mxp_start",
  45: "on_mxp_stop",
  46: "on_mxp_error",
  47: "on_mxp_open_tag",
  48: "on_mxp_close_tag",
  49: "on_mxp_set_variable",
  50: "beep_sound",
  65: "on_world_save",
};

/**
 * MUSHclient's high-performance timer, as `GetInfo (232)` and `utils.timer`
 * both give it: seconds, with fractions, from a fixed point that is not the
 * calendar's (Windows' performance counter counts from start-up; here the
 * worker's monotonic clock counts from the worker's start). Only differences
 * between two readings mean anything.
 */
function highPerformanceSeconds(): number {
  return performance.now() / 1000;
}

/** Whether MUSHclient's GetInfo has a case for the selector. */
export function knownSelector(n: number): boolean {
  return (
    (n >= 1 && n <= 89) ||
    (n >= 101 && n <= 115) ||
    (n >= 118 && n <= 125) ||
    (n >= 201 && n <= 306) ||
    n === 310
  );
}

/** The selectors this file answers; every other known one raises. */
export const ANSWERED_SELECTORS: readonly number[] = [
  ...Object.keys(OPTION_SELECTORS).map(Number),
  51,
  52,
  54,
  56,
  57,
  58,
  59,
  60,
  64,
  66,
  67,
  68,
  69,
  70,
  72,
  74,
  78,
  79,
  82,
  84,
  85,
  87,
  101,
  103,
  106,
  107,
  109,
  115,
  119,
  121,
  123,
  124,
  201,
  203,
  206,
  207,
  208,
  216,
  217,
  218,
  219,
  220,
  221,
  222,
  224,
  226,
  227,
  230,
  232,
  242,
  244,
  245,
  246,
  247,
  248,
  265,
  266,
  267,
  268,
  269,
  270,
  285,
  286,
  287,
  288,
  301,
  302,
  303,
  304,
  305,
  306,
  310,
  ...ENGINE_SELECTORS,
].sort((a, b) => a - b);

/**
 * `GetInfo (82)`: the preferences database's path (`m_PreferencesDatabaseName`:
 * the folder MUSHclient started in, which is the program's, and
 * `mushclient_prefs.sqlite`). MUSHclient made the file when it first
 * started; WebMUSH makes it when its path is first asked for, so that a
 * plugin that opens it finds MUSHclient's tables.
 */
function preferencesDatabase(c: WorldContext, s: ScriptSession): WorldReturn {
  const path = s.dirs.program + PREFERENCES_DATABASE_FILE;
  if (s.storage !== null) ensurePreferencesDatabase(s.storage, c.host.sqlite, path);
  return lstr(path);
}

function getInfo(s: ScriptSession, owner: string | null, n: number): WorldReturn {
  if (!knownSelector(n)) return null;
  const option = OPTION_SELECTORS[n];
  if (option !== undefined) return lstr(s.core.model.options.getAlpha(option) ?? "");
  const model = s.core.model;
  const mine = model.owner(owner) ?? model;
  const f = s.core.facts;
  switch (n) {
    case 87:
      return lstr(f.lastCommandSent);
    case 101: // MUSHclient's one flag: the MUD's echo off or the player's No Command Echo
      return f.noEcho || f.playerNoEcho;
    case 103:
      return f.compressing;
    case 107: // connecting: asked for, not made yet
      return f.connecting;
    case 123:
      return f.simulating;
    case 124:
      return f.lineOmitted;
    case 203:
      return f.linesSent;
    case 206:
      return f.uncompressedBytes;
    case 207:
      return f.compressedBytes;
    case 208:
      return f.mccpVersion;
    case 216:
      return f.bytesReceived;
    case 217:
      return f.bytesSent;
    case 222:
      return f.queue.length;
    case 230:
      return f.executionDepth;
    case 232:
      return highPerformanceSeconds();
    case 242:
      return f.utf8Errors;
    case 244:
      return f.triggersEvaluated;
    case 245:
      return f.triggersMatched;
    case 246:
      return f.aliasesEvaluated;
    case 247:
      return f.aliasesMatched;
    case 248:
      return f.timersFired;
    case 286:
      return f.triggersMatchedThisConnection;
    case 287:
      return f.aliasesMatchedThisConnection;
    case 288:
      return f.timersFiredThisConnection;
    case 301: // when the connection was made; nothing if never
      return f.connectTime === 0 ? null : Math.floor(f.connectTime / 1000);
    case 310:
      return f.newlinesReceived;
    case 51: // the log file's name, kept after it is closed
      return lstr(f.logFileName);
    case 227:
      return f.connectPhase;
    case 109:
      return s.core.tracing;
    case 226:
      return s.core.entityCount;
    case 302: // the log's last flush; it starts as the world's creation time
      return f.lastLogFlush === 0 ? null : Math.floor(f.lastLogFlush / 1000);
    case 52: // the last expression evaluated in the immediate window: WebMUSH has none
      return lstr("");
    case 54:
      return lstr(s.worldPath);
    case 57:
      return lstr(RELATIVE_DIRECTORIES.worlds);
    // The program's folder and the files and folders MUSHclient finds from
    // it, as a MUSHclient installed there answers (recorded on Windows: full
    // paths, a folder with a trailing backslash except 59).
    case 56: // `m_strMUSHclientFileName`: ExtractDirectory of the program's path
    case 66:
      return lstr(s.dirs.program);
    case 59: // the program's path up to its last backslash
      return lstr(withoutFinalSlash(s.dirs.program));
    // the current folder (64, `_getcwd`) and MUSHclient's record of it (68,
    // `working_dir`, which ChangeDir updates): where relative paths start
    case 64:
    case 68:
      return lstr(s.storage === null ? s.dirs.program : workingFolder(s.storage));
    case 67: // the world file's folder; the current folder for a world never saved
      return lstr(extractDirectory(s.worldPath));
    case 84: // where file browsing starts: the folder the program started in, as no file
      // dialog has moved it
      return lstr(s.dirs.program);
    case 69: // the translator file MUSHclient looks for: locale\<locale>.lua beside the program
      return lstr(`${s.dirs.program}locale\\${LOCALE}.lua`);
    case 74:
      return lstr(`${s.dirs.program}sounds\\`);
    case 58:
      return lstr(RELATIVE_DIRECTORIES.logs);
    case 60:
      return lstr(RELATIVE_DIRECTORIES.plugins);
    case 85:
      return lstr(RELATIVE_DIRECTORIES.state);
    case 70: // the locale: MUSHclient's default, and WebMUSH has no translations
      return lstr(LOCALE);
    case 72:
      return lstr(MUSHCLIENT_VERSION);
    case 78: // the foreground and background images' names (SetForegroundImage, SetBackgroundImage)
      return lstr(outputImages(s).foreground.image?.path ?? "");
    case 79:
      return lstr(outputImages(s).background.image?.path ?? "");
    case 269:
      return outputImages(s).foreground.mode;
    case 270:
      return outputImages(s).background.mode;
    // The Windows version (`os_version` from GetVersionEx): what the
    // MUSHclient build the Aardwolf package ships was told on Windows 10
    // (recorded): 6.2, build 9200, on the NT platform (2), which every Windows
    // MUSHclient runs on today is.
    case 265:
      return 6;
    case 266:
      return 2;
    case 267:
      return 9200;
    case 268:
      return 2;
    case 106:
      return !s.core.connected;
    case 115: // no Lua translator is ever loaded
      return false;
    case 119:
      return s.scripts.state(null) !== undefined;
    case 121: // a high-resolution clock is always there
      return true;
    case 201:
      return s.core.buffer.totalLines();
    case 218:
      return mine.variables.names().length;
    case 219:
      return mine.triggers.names().length;
    case 220:
      return mine.timers.names().length;
    case 221:
      return mine.aliases.names().length;
    case 224:
      return s.core.buffer.count();
    case 285: // the output buffer exists once the world is open
      return true;
    case 303: {
      // when the script file was last changed: none without a script file
      const file = model.options.getAlpha("script_filename") ?? "";
      if (file === "") return null;
      break;
    }
    case 304:
      return Math.floor(s.clock.now() / 1000);
    case 305:
      return Math.floor(s.facts.clientStarted / 1000);
    case 306:
      return Math.floor(s.facts.worldStarted / 1000);
  }
  // the output view's size and scroll position, from what the page reported
  const view = outputView(s, n);
  if (view !== undefined) return view;
  // a fact another part of the engine holds (the text rectangle)
  const provided = s.info?.get(n);
  if (provided !== undefined) return provided(n);
  return raise(`selector ${n} of GetInfo is not implemented in WebMUSH yet`);
}

/**
 * GetInfo 280 and 281 (the output view's client rectangle: its bottom and
 * right, so its height and width in pixels) and 296 (the view's scroll
 * position, the pixel row of the whole output shown at its top), from the
 * page's latest facts; undefined (so the selector raises) while the page has
 * not reported the fact.
 */
function outputView(s: ScriptSession, n: number): WorldReturn | undefined {
  if (n !== 280 && n !== 281 && n !== 296) return undefined;
  const page = s.page?.() ?? null;
  if (page === null) return undefined;
  if (n === 280) return Math.floor(page.output.height);
  if (n === 281) return Math.floor(page.output.width);
  const top = page.scrollTop;
  return top === undefined || top === null ? undefined : Math.floor(top);
}

/** The locale MUSHclient uses when none is set. */
const LOCALE = "EN";

/** A folder without its trailing backslash. */
function withoutFinalSlash(folder: string): string {
  return folder.endsWith("\\") || folder.endsWith("/") ? folder.slice(0, -1) : folder;
}

/** `ExtractDirectory` (Utilities.cpp): up to and including the last backslash, or the
 * current folder written relatively (a dot and a backslash). */
function extractDirectory(path: string): string {
  const i = path.lastIndexOf("\\");
  return i < 0 ? ".\\" : path.slice(0, i + 1);
}

// ------------------------------------------------------------------ the output buffer

/** The colours a run shows, as `GetStyleRGB` gives them. */
function runColours(line: BufferLine, run: BufferRun): [number, number] {
  // Runs of MUD text are kept in the colours they show; a note's colours are
  // kept as given, and an inverse note swaps them, as GetStyleRGB does.
  if (line.kind !== "mud" && (run.flags & 0x0008) !== 0) return [run.back, run.fore];
  return [run.fore, run.back];
}

function actionType(run: BufferRun): number {
  if (run.link === null) return 0;
  return run.link.type === "send" ? 1 : run.link.type === "url" ? 2 : 3;
}

/** `COleDateTime::Format (0, 0)` as an English (United States) Windows writes it. */
export function oleDateText(ms: number): string {
  const d = new Date(ms);
  const h = d.getHours() % 12 === 0 ? 12 : d.getHours() % 12;
  const two = (x: number) => String(x).padStart(2, "0");
  return `${d.getMonth() + 1}/${d.getDate()}/${d.getFullYear()} ${h}:${two(d.getMinutes())}:${two(
    d.getSeconds(),
  )} ${d.getHours() < 12 ? "AM" : "PM"}`;
}

/** A physical line's number in the session (`m_nLineNumber`). */
function lineNumber(s: ScriptSession, n: number): number {
  return s.core.buffer.totalLines() - s.core.buffer.count() + n;
}

function lineInfo(s: ScriptSession, n: number, line: BufferLine, type: number): WorldReturn {
  const seconds = Math.floor(line.time / 1000);
  const elapsed = (line.time - s.facts.worldStarted) / 1000;
  switch (type) {
    case 1:
      return lstr(line.text);
    case 2:
      return toShort(line.text.length);
    case 3:
      return line.hardReturn;
    case 4:
      return line.kind === "note";
    case 5:
      return line.kind === "input";
    case 6:
      return line.logged;
    case 7:
      return line.bookmarked;
    case 8:
      return line.rule;
    case 9:
      return seconds;
    case 10:
      return lineNumber(s, n);
    case 11:
      return line.runs.length;
    case 12: // no high-resolution arrival time is kept, as MUSHclient without a performance counter
      return 0;
    case 13:
      return elapsed;
    default:
      return null;
  }
}

function lineTable(s: ScriptSession, n: number, line: BufferLine): LuaTable {
  return keyed([
    ["text", lstr(line.text)],
    ["length", line.text.length],
    ["newline", line.hardReturn],
    ["note", line.kind === "note"],
    ["user", line.kind === "input"],
    ["log", line.logged],
    ["bookmark", line.bookmarked],
    ["hr", line.rule],
    ["time", Math.floor(line.time / 1000)],
    ["timestr", lstr(oleDateText(Math.floor(line.time / 1000) * 1000))],
    ["line", lineNumber(s, n)],
    ["styles", line.runs.length],
    ["ticks", 0],
    ["elapsed", (line.time - s.facts.worldStarted) / 1000],
  ]);
}

/** A run and the column it starts at (from 1). */
function runAt(line: BufferLine, style: number): { run: BufferRun; column: number } | null {
  if (style <= 0 || style > line.runs.length) return null;
  let column = 0;
  for (let i = 0; i < style - 1; i++) column += line.runs[i]?.length ?? 0;
  const run = line.runs[style - 1];
  return run === undefined ? null : { run, column: column + 1 };
}

function styleValue(line: BufferLine, style: number, type: number): WorldReturn {
  const found = runAt(line, style);
  if (found === null) return null;
  const { run, column } = found;
  const [fore, back] = runColours(line, run);
  switch (type) {
    case 1:
      return lstr(line.text.slice(column - 1, column - 1 + run.length));
    case 2:
      return toShort(run.length);
    case 3:
      return toShort(column);
    case 4:
      return actionType(run);
    case 5:
      return run.link === null ? lstr("") : run.link.action.slice();
    case 6:
      return run.link === null ? lstr("") : run.link.hint.slice();
    case 7:
      return lstr("");
    case 8:
      return (run.flags & 0x0001) !== 0;
    case 9:
      return (run.flags & 0x0002) !== 0;
    case 10:
      return (run.flags & 0x0004) !== 0;
    case 11:
      return (run.flags & 0x0008) !== 0;
    case 12:
      return (run.flags & 0x0010) !== 0;
    case 13:
      return (run.flags & 0x1000) !== 0;
    case 14:
      return fore;
    case 15:
      return back;
    default:
      return null;
  }
}

function styleTable(line: BufferLine, style: number): LuaTable | null {
  const found = runAt(line, style);
  if (found === null) return null;
  const { run, column } = found;
  const [fore, back] = runColours(line, run);
  return keyed([
    ["text", lstr(line.text.slice(column - 1, column - 1 + run.length))],
    ["length", run.length],
    ["column", column],
    ["actiontype", actionType(run)],
    ["action", run.link === null ? lstr("") : run.link.action.slice()],
    ["hint", run.link === null ? lstr("") : run.link.hint.slice()],
    ["variable", lstr("")],
    ["bold", (run.flags & 0x0001) !== 0],
    ["ul", (run.flags & 0x0002) !== 0],
    ["blink", (run.flags & 0x0004) !== 0],
    ["inverse", (run.flags & 0x0008) !== 0],
    ["changed", (run.flags & 0x0010) !== 0],
    ["starttag", (run.flags & 0x1000) !== 0],
    ["textcolour", fore],
    ["backcolour", back],
  ]);
}

/** `L_GetStyleInfo`, with its extensions (style 0: every style; type 0: a table). */
function getStyleInfo(c: WorldContext, a: readonly WorldArg[]): WorldReturn {
  const { s } = ctx(c);
  const n = toCLong(num(a[0]));
  const style = toCLong(num(a[1]));
  const type = toCLong(num(a[2]));
  const buffer = s.core.buffer;
  const line = n >= 1 && n <= buffer.count() ? buffer.line(n) : undefined;
  if (style === 0 || type === 0) {
    if (line === undefined) return undefined;
  }
  if (style === 0) {
    const l = line as BufferLine;
    const array: LuaValue[] = [];
    for (let i = 1; i <= l.runs.length; i++) {
      const v = type === 0 ? styleTable(l, i) : styleValue(l, i, type);
      array.push((v ?? null) as LuaValue);
    }
    return { kind: "table", array, keyed: [] };
  }
  if (type === 0) return styleTable(line as BufferLine, style) ?? undefined;
  if (line === undefined) return null;
  return styleValue(line, style, toShort(type));
}

function getLineInfo(c: WorldContext, a: readonly WorldArg[]): WorldReturn {
  const { s } = ctx(c);
  const n = toCLong(num(a[0]));
  const type = toCLong(num(a[1]));
  const buffer = s.core.buffer;
  const line = n >= 1 && n <= buffer.count() ? buffer.line(n) : undefined;
  if (type === 0) return line === undefined ? undefined : lineTable(s, n, line);
  if (line === undefined) return null;
  return lineInfo(s, n, line, toShort(type));
}

// ------------------------------------------------------------------ random numbers

function mtSrand(c: WorldContext, a: readonly WorldArg[]): WorldReturn {
  const { s } = ctx(c);
  const seed = a[0];
  if (seed !== null && typeof seed === "object" && !(seed instanceof Uint8Array)) {
    if (seed.kind === "table") {
      const values = [...seed.array, ...seed.keyed.map(([, v]) => v)];
      const key: number[] = [];
      for (const v of values) {
        const x = toNumber(v);
        if (x === null) return raise("MtSrand table must consist of numbers");
        key.push(toCULong(x));
      }
      if (key.length === 0) return raise("MtSrand table must not be empty");
      s.random.seedArray(key);
      return undefined;
    }
  }
  const n = checkNumber(seed, 1, "MtSrand");
  if (typeof n !== "number") return n;
  s.random.seed(toCLong(n) >>> 0);
  return undefined;
}

// ------------------------------------------------------------------ the registry

const ERROR_DESCRIPTIONS: ReadonlyMap<number, string> = new Map(
  (WORLD_CONSTANTS.find(([name]) => name === "error_desc")?.[1] ?? []).map(
    ([k, v]) => [Number(k), String(v)] as const,
  ),
);

let uniqueNumber = 0;

function randomHex(bytesWanted: number): string {
  const b = new Uint8Array(bytesWanted);
  globalThis.crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

export const INFO_FUNCTIONS: Registry = {
  // ------------------------------------------------------------ options
  "world.GetOption": done((c, a) => {
    const { s, owner } = ctx(c);
    const v = s.core.model.options.getNumber(str(a[0]), owner !== null);
    return v === null ? -1 : toLong(v);
  }),
  "world.SetOption": done((c, a) => {
    const { s, owner } = ctx(c);
    const v = a[1];
    let value: number;
    if (typeof v === "boolean") value = v ? 1 : 0;
    else if (v === null || v === undefined) value = 0;
    else {
      const n = checkNumber(v, 2, "SetOption");
      if (typeof n !== "number") return n;
      value = n;
    }
    return s.core.model.options.setNumber(str(a[0]), toLong(value), owner !== null);
  }),
  "world.GetAlphaOption": done((c, a) => {
    const { s, owner } = ctx(c);
    const v = s.core.model.options.getAlpha(str(a[0]), owner !== null);
    return v === null ? null : lstr(v);
  }),
  "world.SetAlphaOption": done((c, a) => {
    const { s, owner } = ctx(c);
    return s.core.model.options.setAlpha(str(a[0]), str(a[1]), owner !== null);
  }),
  "world.GetOptionList": done((c) => {
    const { s } = ctx(c);
    return stringArray(s.core.model.options.numericSpecs.map((o) => o.name));
  }),
  "world.GetAlphaOptionList": done((c) => {
    const { s } = ctx(c);
    return stringArray(s.core.model.options.alphaSpecs.map((o) => o.name));
  }),

  // ------------------------------------------------------------ GetInfo
  "world.GetInfo": done((c, a) => {
    const { s, owner } = ctx(c);
    const n = toCLong(num(a[0]));
    if (n === 82) return preferencesDatabase(c, s);
    const fact = engineInfo(c, s, owner, n);
    if (fact !== undefined) return fact;
    return getInfo(s, owner, n);
  }),

  // ------------------------------------------------------------ the output buffer
  "world.GetLinesInBufferCount": done((c) => ctx(c).s.core.buffer.count()),
  "world.GetLineCount": done((c) => ctx(c).s.core.buffer.totalLines()),
  "world.GetLineInfo": done(getLineInfo),
  "world.GetStyleInfo": done(getStyleInfo),
  "world.DeleteLines": done((c, a) => {
    ctx(c).s.core.deleteLines(toLong(num(a[0])));
    return undefined;
  }),
  "world.DeleteOutput": done((c) => {
    ctx(c).s.core.deleteOutput();
    return undefined;
  }),

  // ------------------------------------------------------------ the connection
  "world.Connect": done((c) => ctx(c).s.core.connect()),
  "world.Disconnect": done((c) => ctx(c).s.core.disconnect()),
  "world.IsConnected": done((c) => ctx(c).s.core.connected),
  "world.GetConnectDuration": done((c) => ctx(c).s.core.facts.connectDuration),
  "world.GetReceivedBytes": done((c) => ctx(c).s.core.facts.bytesReceived),
  "world.GetSentBytes": done((c) => ctx(c).s.core.facts.bytesSent),
  "world.GetQueue": done((c) => listOrNil(ctx(c).s.core.facts.queue)),
  "world.GetRecentLines": done((c, a) => {
    // methods_output.cpp: the last `count` recent lines, a "\n" before each
    // one when something came before it (so an empty line adds nothing)
    const recent = ctx(c).s.core.facts.recentLines;
    const count = toLong(num(a[0]));
    let out = "";
    let i = Math.max(0, recent.length - count);
    for (let n = 0; n < count && i < recent.length; i++, n++) {
      if (out !== "") out += "\n";
      out += recent[i] ?? "";
    }
    return lstr(out);
  }),
  "world.WorldName": done((c) => lstr(ctx(c).s.core.model.options.getAlpha("name") ?? "")),
  "world.WorldAddress": done((c) => lstr(ctx(c).s.core.model.options.getAlpha("site") ?? "")),
  "world.WorldPort": done((c) => ctx(c).s.core.model.options.getNumber("port") ?? 0),

  // ------------------------------------------------------------ random numbers
  "world.MtSrand": done(mtSrand),
  "world.MtRand": done((c) => ctx(c).s.random.real()),

  // ------------------------------------------------------------ colours
  "world.ColourNameToRGB": done((_c, a) => {
    // MUSHclient leaves the colour unset for an empty name and returns
    // whatever the variable held; WebMUSH answers "not a colour" for it.
    return parseColour(str(a[0])) ?? -1;
  }),
  "world.RGBColourToName": done((_c, a) => lstr(colourToName(toLong(num(a[0]))))),
  "world.GetNormalColour": done((c, a) => {
    const i = toShort(num(a[0]));
    if (i < 1 || i > 8) return 0;
    return ctx(c).s.colours().normal[i - 1] ?? 0;
  }),
  "world.GetBoldColour": done((c, a) => {
    const i = toShort(num(a[0]));
    if (i < 1 || i > 8) return 0;
    return ctx(c).s.colours().bold[i - 1] ?? 0;
  }),
  "world.GetCustomColourText": done((c, a) => {
    const i = toShort(num(a[0]));
    if (i < 1 || i > 16) return 0;
    return ctx(c).s.core.model.customText[i - 1] ?? 0;
  }),
  "world.GetCustomColourBackground": done((c, a) => {
    const i = toShort(num(a[0]));
    if (i < 1 || i > 16) return 0;
    return ctx(c).s.core.model.customBack[i - 1] ?? 0;
  }),

  // ------------------------------------------------------------ small utilities
  "world.Trim": done((_c, a) => lstr(trimWs(str(a[0])))),
  "world.Version": done(() => lstr(MUSHCLIENT_VERSION)),
  "world.ErrorDesc": done((_c, a) => {
    const code = toLong(num(a[0]));
    return lstr(ERROR_DESCRIPTIONS.get(code) ?? String(code));
  }),
  "world.GetUniqueNumber": done(() => {
    uniqueNumber = (uniqueNumber + 1) & 0x7fffffff;
    return uniqueNumber;
  }),
  "world.GetUniqueID": done(() => lstr(randomHex(12))),
  "world.CreateGUID": done(() => lstr(globalThis.crypto.randomUUID().toUpperCase())),
  "world.SetStatus": done((c, a) => {
    const { s } = ctx(c);
    if (s.statusLine === null) return raise("SetStatus is not implemented in WebMUSH yet");
    s.statusLine(str(a[0]));
    return undefined;
  }),
  // UpdateAllViews: every task already ends with the page drawing what changed
  "world.Redraw": done(() => undefined),
  "utils.timer": done(() => highPerformanceSeconds()),

  // L_ANSI: ESC [ then each argument as an integer (`(int)` of the number,
  // formatted with %i), joined with ";", then "m"
  "world.ANSI": done((_c, a) => lstr(`\x1b[${a.map((x) => String(toLong(num(x)))).join(";")}m`)),
  "world.Save": done(save),
  // Present only in the Aardwolf build of MUSHclient, whose source is not
  // available; its arguments and result are unknown. It pauses that build's
  // buffered repainting, which WebMUSH does not have (the page draws once a
  // task ends), so it accepts anything and returns nothing.
  "world.SetBufferedRepaintPaused": {
    status: "stubbed",
    returns: undefined,
    reason: "the page has no buffered repainting to pause",
  },
  // Present only in the Aardwolf build of MUSHclient too, beside the one
  // above; its arguments and result are unknown. It repaints through that
  // build's buffer; WebMUSH's page draws what changed whenever a task ends,
  // so there is nothing to do, and it accepts anything and returns nothing.
  "world.BufferedRepaint": {
    status: "stubbed",
    returns: undefined,
    reason: "the page draws what changed when each task ends; there is no repaint buffer",
  },
};

/**
 * L_Save and CMUSHclientDoc::Save: the world saved as the page's "save
 * world" request saves it (the world's save handler, OnPluginWorldSave, the
 * world file, every plugin that saves state). The result is the inverse of
 * DoSave's success, so false when saved. With no name the world's own file
 * is used; a world never saved would need the save dialog, which a script
 * cannot open here, so it is not saved (true), as when the player cancels
 * that dialog.
 */
function save(c: WorldContext, a: readonly WorldArg[]): WorldReturn {
  const { s } = ctx(c);
  const saveAs = a[1] === true;
  const v = a[0];
  let name = "";
  if (v === undefined || v === null) {
    // my_checkstring when saving as, my_optstring otherwise
    if (saveAs) {
      return raise(
        `bad argument #1 to 'Save' (string expected, got ${v === undefined ? "no value" : "nil"})`,
      );
    }
  } else if (typeof v === "number" || typeof v === "string" || v instanceof Uint8Array) {
    name = str(v);
  } else {
    return raise(`bad argument #1 to 'Save' (string expected, got ${typeName(v)})`);
  }
  if (name === "") name = s.worldPath;
  if (name === "") return true;
  if (!samePath(s, name, s.worldPath)) {
    return raise("Save to a file other than the world's own is not implemented in WebMUSH yet");
  }
  return s.core.saveWorld() !== 0;
}

/** Whether two paths name the same file on the store (Windows' rules: case, separators). */
function samePath(s: ScriptSession, a: string, b: string): boolean {
  if (b === "") return false;
  const full = (p: string): string => {
    const f = s.storage?.fullPath(p);
    return (typeof f === "string" ? f : p).replace(/[A-Z]/g, (x) => x.toLowerCase());
  };
  return full(a) === full(b);
}
