// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// Text utilities (methods_utilities.cpp, Utilities.cpp, Replace.cpp,
// NameGeneration.cpp, methods_spellchecker.cpp and their Lua wrappers in
// lua_methods.cpp) and the utils functions of lua_utils.cpp that need no
// page: UTF-8, xmlread, the function, callback and GetInfo lists, and the
// edit distance.
//
// Strings are byte strings. Where MUSHclient passes a result back through a
// BSTR or `lua_pushstring` it ends at the first zero byte; the UTF-8
// functions use `lua_pushlstring` and keep every byte.

import type { ByteString } from "../../api/model.ts";
import type { LuaTable, LuaValue, VmHost } from "../../api/vm.ts";
import type { WorldArg } from "../../api/world.ts";
import {
  asciiLower,
  convertToRegularExpression,
  cString,
  fixupEscapeSequences,
} from "../../core/text.ts";
import { globalOption } from "../../storage/global-options.ts";
import { bytes, text } from "../bytes.ts";
import { isBound } from "../script-host.ts";
import type { ScriptSession } from "../session.ts";
import { parseXml, type XmlElement, XmlError } from "../xml/parser.ts";
import { bool, ctx, done, E, lstr, num, raise, type Registry, str } from "./common.ts";
import { luaStringToNumber } from "./info.ts";
import {
  callbackNames,
  COMMAND_WRAP_ARGUMENTS,
  functionArguments,
  INFO_TYPES,
} from "./utilities-tables.ts";

// ------------------------------------------------------------------ UTF-8

/** PCRE's `utf8_table1`: the largest value each length of sequence holds. */
const UTF8_TABLE1 = [0x7f, 0x7ff, 0xffff, 0x1fffff, 0x3ffffff, 0x7fffffff];
/** PCRE's `utf8_table2`: the lead byte's marker bits, by additional bytes. */
const UTF8_TABLE2 = [0, 0xc0, 0xe0, 0xf0, 0xf8, 0xfc];

/** PCRE's `utf8_table4`: additional bytes, by the lead byte's low six bits. */
function additionalBytes(c: number): number {
  const i = c & 0x3f;
  return i < 32 ? 1 : i < 48 ? 2 : i < 56 ? 3 : i < 60 ? 4 : 5;
}

/**
 * PCRE's `ord2utf`: a value from 0 to 0x7FFFFFFF as UTF-8, in up to six
 * bytes (the original UTF-8 of RFC 2279, beyond what RFC 3629 allows).
 */
export function ordToUtf8(value: number): ByteString {
  let i = 0;
  while (i < UTF8_TABLE1.length && value > (UTF8_TABLE1[i] ?? 0)) i++;
  if (i === UTF8_TABLE1.length) i--;
  const out = new Array<number>(i + 1);
  let v = value;
  for (let j = i; j > 0; j--) {
    out[j] = 0x80 | (v & 0x3f);
    v = Math.floor(v / 64);
  }
  out[0] = (UTF8_TABLE2[i] ?? 0) | v;
  return String.fromCharCode(...out);
}

/**
 * PCRE's `valid_utf` (pcre_valid_utf8.c): null if `s` is valid UTF-8 (RFC
 * 3629: at most four bytes, no surrogates, nothing above 0x10FFFF, nothing
 * overlong), else the offset of the bad character.
 */
export function utf8ErrorOffset(s: ByteString): number | null {
  let length = s.length;
  for (let p = 0; length-- > 0; p++) {
    const c = s.charCodeAt(p);
    if (c < 128) continue;
    if (c < 0xc0 || c >= 0xfe) return p;
    const ab = additionalBytes(c);
    if (length < ab) return p;
    length -= ab;
    const start = p;
    const d = s.charCodeAt(++p);
    if ((d & 0xc0) !== 0x80) return start;
    for (let k = 1; k < ab; k++) {
      if ((s.charCodeAt(++p) & 0xc0) !== 0x80) return start;
    }
    if (ab === 1 && (c & 0x3e) === 0) return start;
    if (ab === 2 && ((c === 0xe0 && (d & 0x20) === 0) || (c === 0xed && d >= 0xa0))) return start;
    if (ab === 3 && ((c === 0xf0 && (d & 0x30) === 0) || c > 0xf4 || (c === 0xf4 && d > 0x8f))) {
      return start;
    }
    if (ab > 3) return start;
  }
  return null;
}

/** The length in characters of a string already known to be valid UTF-8. */
function utf8Length(s: ByteString): number {
  let n = 0;
  for (let p = 0; p < s.length; n++) {
    const c = s.charCodeAt(p++);
    if (c >= 128) p += additionalBytes(c);
  }
  return n;
}

/**
 * `utils.utf8decode`, MUSHclient's second version: the code of every
 * character, or undefined (no values) at the first byte that is not
 * well-formed. It allows sequences of five and six bytes and surrogates,
 * which `utf8valid` refuses.
 */
export function utf8Decode(s: ByteString): number[] | undefined {
  const out: number[] = [];
  let length = s.length;
  let p = 0;
  while (length-- > 0) {
    let c = s.charCodeAt(p++);
    let value: number;
    if (c < 128) value = c;
    else {
      if (c < 0xc0) return undefined;
      let ab = additionalBytes(c);
      if (length < ab) return undefined;
      length -= ab;
      const next = s.charCodeAt(p);
      switch (ab) {
        case 1:
          if ((c & 0x3e) === 0) return undefined;
          value = c & 0x1f;
          break;
        case 2:
          if (c === 0xe0 && (next & 0x20) === 0) return undefined;
          value = c & 0x0f;
          break;
        case 3:
          if (c === 0xf0 && (next & 0x30) === 0) return undefined;
          value = c & 0x07;
          break;
        case 4:
          if (c === 0xf8 && (next & 0x38) === 0) return undefined;
          value = c & 0x03;
          break;
        default:
          if (c === 0xfe || c === 0xff || (c === 0xfc && (next & 0x3c) === 0)) return undefined;
          value = c & 0x01;
      }
      while (ab-- > 0) {
        c = s.charCodeAt(p++);
        if ((c & 0xc0) !== 0x80) return undefined;
        value = value * 64 + (c & 0x3f);
      }
    }
    out.push(value);
  }
  return out;
}

/**
 * `utils.utf8sub`: characters `start` to `end` (from 1; negative counts from
 * the end), as `string.sub` does for bytes.
 */
export function utf8Sub(s: ByteString, start: number, end: number): ByteString {
  const length = utf8Length(s);
  if (start < 0) start = length + start + 1;
  if (start < 1) start = 1;
  if (end < 0) end = length + end + 1;
  if (end > length) end = length;
  if (start > end) return "";
  let from = 0;
  let to = 0;
  for (let p = 0, col = 1; ; col++) {
    if (col === start) from = p;
    if (col > end) {
      to = p;
      break;
    }
    const c = s.charCodeAt(p++);
    if (c >= 128) p += additionalBytes(c);
  }
  return s.slice(from, to);
}

/**
 * `lua_tointeger` as MUSHclient's Lua has it: compiled by Microsoft's
 * compiler, it converts with the FPU's `fistp`, which rounds to the nearest
 * whole number (halves to even); out of range gives the "integer
 * indefinite" value.
 */
export function windowsLuaInteger(x: number): number {
  if (!Number.isFinite(x)) return -2147483648;
  let r = Math.round(x);
  if (r - x === 0.5 && r % 2 !== 0) r -= 1;
  return r >= -2147483648 && r <= 2147483647 ? r : -2147483648;
}

/** Whether this VM's scripts have the six command-window functions of Fiendish's MUSHclient. */
function hasCommandWrap(host: VmHost): boolean {
  return COMMAND_WRAP_ARGUMENTS.every(([n]) => isBound(host, `world.${n}`));
}

/** Whether this VM's scripts have `RestoreAccelerator` of Fiendish's MUSHclient. */
function hasRestoreAccelerator(host: VmHost): boolean {
  return isBound(host, "world.RestoreAccelerator");
}

/** C's `%f` of a double, as Windows' C library writes it. */
function percentF(f: number): string {
  if (Number.isNaN(f)) return "-1.#IND00";
  if (!Number.isFinite(f)) return f > 0 ? "1.#INF00" : "-1.#INF00";
  if (Math.abs(f) < 1e21) return f.toFixed(6);
  return `${BigInt(f).toString()}.000000`;
}

/** A Lua value's type name as `luaL_typename` gives it. */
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

/** `lua_isnumber` and `lua_tonumber`: numbers, and strings that read as one. */
function luaNumber(v: WorldArg): number | null {
  if (typeof v === "number") return v;
  if (v instanceof Uint8Array) return luaStringToNumber(text(v));
  if (typeof v === "string") return luaStringToNumber(v);
  return null;
}

/** `utils.utf8encode`: every argument, a code or a table of codes, as UTF-8. */
function utf8Encode(args: readonly WorldArg[]) {
  let out = "";
  const fn = "'utf8encode'";
  for (let i = 1; i <= args.length; i++) {
    const a = args[i - 1];
    if (a !== null && typeof a === "object" && !(a instanceof Uint8Array) && a.kind === "table") {
      for (let j = 1; j <= a.array.length; j++) {
        const f = luaNumber(a.array[j - 1] ?? null);
        if (f === null) {
          return raise(`Index [${j}] of table at argument #${i} to ${fn} is not a number`);
        }
        if (f < 0 || f > 2147483647) {
          return raise(
            `Unicode code (${percentF(f)}) at index [${j}] of table at argument #${i} to ${fn} ` +
              "is out of range",
          );
        }
        if (!Number.isInteger(f)) {
          return raise(
            `Unicode code (${percentF(f)}) at index [${j}] of table at argument #${i} to ${fn} ` +
              "has decimal places",
          );
        }
        out += ordToUtf8(f);
      }
      continue;
    }
    const f = luaNumber(a);
    if (f === null) {
      return raise(`bad argument #${i} to 'utf8encode' (number expected, got ${typeName(a)})`);
    }
    if (f < 0 || f > 2147483647) {
      return raise(`Unicode code (${percentF(f)}) at argument #${i} to ${fn} is out of range`);
    }
    if (!Number.isInteger(f)) {
      return raise(`Unicode code (${percentF(f)}) at argument #${i} to ${fn} has decimal places`);
    }
    out += ordToUtf8(f);
  }
  return lstr(out);
}

// ------------------------------------------------------------------ xmlread

/** `xmlOuputNode` (lua_utils.cpp): one element as a table. */
function nodeTable(node: XmlElement): LuaTable {
  const keyed: [LuaValue, LuaValue][] = [
    [bytes("name"), bytes(node.name)],
    [bytes("content"), bytes(node.content)],
  ];
  if (node.empty) keyed.push([bytes("empty"), true]);
  keyed.push([bytes("line"), node.line]);
  if (node.attributes.size > 0) {
    const attributes: LuaTable = {
      kind: "table",
      array: [],
      keyed: [...node.attributes.values()].map((a) => [bytes(a.name), bytes(a.value)] as const),
    };
    keyed.push([bytes("attributes"), attributes]);
  }
  if (node.children.length > 0) {
    keyed.push([bytes("nodes"), { kind: "table", array: node.children.map(nodeTable), keyed: [] }]);
  }
  return { kind: "table", array: [], keyed };
}

/**
 * `utils.xmlread`: the document parsed by MUSHclient's own parser. Returns
 * the root node (a table: `name`, `content`, `empty` when true, `line`,
 * `attributes` when there are any, `nodes` when there are children), the
 * document's name from `<!DOCTYPE>`, and a table of the document's own
 * entities when it defines any; or nil, the parser's message and its line.
 */
function xmlRead(xml: Uint8Array) {
  try {
    const parser = parseXml(xml, "");
    const out: LuaValue[] = [nodeTable(parser.root), bytes(parser.documentName)];
    if (parser.customEntities.size > 0) {
      out.push({
        kind: "table",
        array: [],
        keyed: [...parser.customEntities].map(([k, v]) => [bytes(k), bytes(v)] as const),
      });
    }
    return out;
  } catch (e) {
    if (!(e instanceof XmlError)) throw e;
    return [null, lstr(e.message), e.line];
  }
}

// ------------------------------------------------------------------ text

/**
 * `StripAnsi` (methods_utilities.cpp): removes `ESC [ ... m` sequences, and
 * an escape followed by anything else together with that one byte.
 */
export function stripAnsi(message: ByteString): ByteString {
  let out = "";
  let start = 0;
  let p = 0;
  while (p < message.length) {
    if (message.charCodeAt(p) !== 0x1b) {
      p++;
      continue;
    }
    out += message.slice(start, p);
    p++;
    if (message[p] === "[") {
      p++;
      while (p < message.length && message[p] !== "m") p++;
      if (p < message.length) p++;
    } else p++;
    start = p;
  }
  return out + message.slice(Math.min(start, message.length));
}

/**
 * `Replace` (Replace.cpp): every occurrence, left to right and not inside
 * text already replaced, or only the first. Nothing is replaced when the
 * text to find is empty.
 */
export function replaceText(
  source: ByteString,
  target: ByteString,
  replacement: ByteString,
  all: boolean,
): ByteString {
  if (target === "") return source;
  if (all) return source.split(target).join(replacement);
  const at = source.indexOf(target);
  return at === -1 ? source : source.slice(0, at) + replacement + source.slice(at + target.length);
}

/** `FixHTMLString` (Utilities.cpp): `< > & "` as HTML entities. */
export function fixHtml(s: ByteString): ByteString {
  return s.replace(/[<>&"]/g, (c) =>
    c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === "&" ? "&amp;" : "&quot;",
  );
}

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/**
 * `encodeBase64` (Utilities.cpp). Multi-line output has a carriage return
 * and line feed after every 57 bytes of input (76 characters of output),
 * but not after the last group.
 */
export function encodeBase64(plain: ByteString, multiLine: boolean): ByteString {
  const len = plain.length;
  const at = (k: number): number => plain.charCodeAt(k) & 0xff;
  let out = "";
  let i = 0;
  for (; i < len - 2; i += 3) {
    const b = (at(i) << 16) + (at(i + 1) << 8) + at(i + 2);
    out +=
      BASE64[(b >> 18) & 0x3f]! +
      BASE64[(b >> 12) & 0x3f]! +
      BASE64[(b >> 6) & 0x3f]! +
      BASE64[b & 0x3f]!;
    if (multiLine && i % 57 === 54) out += "\r\n";
  }
  if (len - i === 1) {
    const b = at(i) << 16;
    out += BASE64[(b >> 18) & 0x3f]! + BASE64[(b >> 12) & 0x3f]! + "==";
  } else if (len - i === 2) {
    const b = (at(i) << 16) + (at(i + 1) << 8);
    out += BASE64[(b >> 18) & 0x3f]! + BASE64[(b >> 12) & 0x3f]! + BASE64[(b >> 6) & 0x3f]! + "=";
  }
  return out;
}

/**
 * `decodeBase64` (Utilities.cpp): white space removed; null (MUSHclient's
 * exception, which `Base64Decode` turns into nil) when the length is not a
 * multiple of four or a character is not base64. `=` counts as zero
 * anywhere; one or two at the very end shorten the result. The result ends
 * at its first zero byte, being a C string.
 */
export function decodeBase64(coded: ByteString): ByteString | null {
  const p = coded.replace(/[ \t\n\r\f\v]/g, "");
  if (p.length % 4 !== 0) return null;
  const value = (k: number): number | null => {
    const c = p.charCodeAt(k);
    if (c === 0x3d) return 0;
    const v = BASE64.indexOf(p[k] ?? "");
    return v === -1 ? null : v;
  };
  let d = "";
  for (let i = 0; i < p.length; i += 4) {
    const a = value(i);
    const b = value(i + 1);
    const c = value(i + 2);
    const e = value(i + 3);
    if (a === null || b === null || c === null || e === null) return null;
    d +=
      String.fromCharCode(((a << 2) | (b >> 4)) & 0xff) +
      String.fromCharCode(((b << 4) | (c >> 2)) & 0xff) +
      String.fromCharCode(((c << 6) | e) & 0xff);
  }
  if (p.endsWith("==")) d = d.slice(0, -2);
  else if (p.endsWith("=")) d = d.slice(0, -1);
  return cString(d);
}

/**
 * `EditDistance` (Utilities.cpp): the Levenshtein distance with
 * transpositions counted (Berghel and Roach's step), on at most the first
 * 20 bytes of each word. MUSHclient's transposition step starts only from
 * the third byte of each (`i > 2 && j > 2`), and so does this.
 */
export function editDistance(source: ByteString, target: ByteString): number {
  const n = Math.min(source.length, 20);
  const m = Math.min(target.length, 20);
  if (n === 0) return m;
  if (m === 0) return n;
  const matrix: number[][] = [];
  for (let i = 0; i <= n; i++) matrix.push(new Array<number>(m + 1).fill(0));
  for (let i = 0; i <= n; i++) matrix[i]![0] = i;
  for (let j = 0; j <= m; j++) matrix[0]![j] = j;
  for (let i = 1; i <= n; i++) {
    const si = source[i - 1];
    for (let j = 1; j <= m; j++) {
      const tj = target[j - 1];
      const cost = si === tj ? 0 : 1;
      let cell = Math.min(
        matrix[i - 1]![j]! + 1,
        Math.min(matrix[i]![j - 1]! + 1, matrix[i - 1]![j - 1]! + cost),
      );
      if (i > 2 && j > 2) {
        let trans = matrix[i - 2]![j - 2]! + 1;
        if (source[i - 2] !== tj) trans++;
        if (si !== target[j - 2]) trans++;
        if (cell > trans) cell = trans;
      }
      matrix[i]![j] = cell;
    }
  }
  return matrix[n]![m]!;
}

// ------------------------------------------------------------------ names

/** What `ReadNames` (NameGeneration.cpp) keeps: the three lists, once read. */
interface Names {
  read: boolean;
  first: ByteString[];
  middle: ByteString[];
  last: ByteString[];
  /** The C library's `rand` state, seeded from the time as MUSHclient seeds it at start. */
  seed: number;
}

const NAMES = new WeakMap<ScriptSession, Names>();

function namesOf(s: ScriptSession): Names {
  let n = NAMES.get(s);
  if (n === undefined) {
    n = {
      read: false,
      first: [],
      middle: [],
      last: [],
      seed: Math.floor(s.clock.now() / 1000) >>> 0,
    };
    NAMES.set(s, n);
  }
  return n;
}

/** Windows' C library `rand`: 0 to 32767. */
function cRand(n: Names): number {
  n.seed = (Math.imul(n.seed, 214013) + 2531011) >>> 0;
  return (n.seed >>> 16) & 0x7fff;
}

/** `CString::TrimLeft`, `TrimRight`: C's white space. */
function trimC(s: ByteString): ByteString {
  return s.replace(/^[ \t\n\v\f\r]+|[ \t\n\v\f\r]+$/g, "");
}

/**
 * `ReadNames` with no dialog: the lines between `[start]` (or `[startstav]`)
 * and `[middle]` (`[mittstav]`) are first parts, up to `[end]`
 * (`[slutstav]`) middle parts, up to `[stop]` last parts; lines starting
 * `/*` are comments; markers are matched without regard to case; each line
 * is trimmed. Returns false when the file cannot be read or a marker is
 * missing (MUSHclient's exception). The lists are emptied first, so a failed
 * read leaves no names.
 */
export function readNames(names: Names, content: ByteString | null): boolean {
  names.read = false;
  names.first = [];
  names.middle = [];
  names.last = [];
  if (content === null) return false;
  // CStdioFile::ReadString: lines end at a line feed, which is removed; a
  // last line without one still counts.
  const lines = content.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  let k = 0;
  const section = (ends: readonly string[], into: ByteString[] | null): boolean => {
    while (k < lines.length) {
      const line = trimC(lines[k++] ?? "");
      if (line.startsWith("/*")) continue;
      if (ends.includes(asciiLower(line))) return true;
      into?.push(line);
    }
    return false;
  };
  if (!section(["[start]", "[startstav]"], null)) return false;
  const first: ByteString[] = [];
  const middle: ByteString[] = [];
  const last: ByteString[] = [];
  if (!section(["[middle]", "[mittstav]"], first)) return false;
  if (!section(["[end]", "[slutstav]"], middle)) return false;
  if (!section(["[stop]"], last)) return false;
  names.first = first;
  names.middle = middle;
  names.last = last;
  names.read = true;
  return true;
}

/** One part chosen as `rand () % size` chooses it. */
function pick(n: Names, list: readonly ByteString[]): ByteString {
  // MUSHclient divides by zero on an empty list and fails; an empty part
  // stands in for it here.
  if (list.length === 0) return "";
  return list[cRand(n) % list.length] ?? "";
}

/** The file's text, read in text mode, or null when it cannot be read. */
function readText(s: ScriptSession, path: ByteString): ByteString | null {
  if (s.storage === null) return null;
  const r = s.storage.readFile(path, { text: true });
  return r instanceof Uint8Array ? text(r) : null;
}

// ------------------------------------------------------------------ the registry

export const UTILITY_FUNCTIONS: Registry = {
  // ------------------------------------------------------------ utils
  "utils.utf8encode": done((_c, a) => utf8Encode(a)),
  "utils.utf8decode": done((_c, a) => {
    const codes = utf8Decode(str(a[0]));
    if (codes === undefined) return undefined;
    return { kind: "table", array: codes, keyed: [] };
  }),
  // PCRE's check: nil and the 1-based position of the first bad byte, or
  // the length in characters.
  "utils.utf8valid": done((_c, a) => {
    const s = str(a[0]);
    const bad = utf8ErrorOffset(s);
    if (bad !== null) return [null, bad + 1];
    return utf8Length(s);
  }),
  "utils.utf8sub": done((_c, a) => {
    const s = str(a[0]);
    const bad = utf8ErrorOffset(s);
    if (bad !== null) return [null, bad + 1];
    return lstr(utf8Sub(s, windowsLuaInteger(num(a[1])), windowsLuaInteger(num(a[2]))));
  }),
  // Each byte, up to the first zero byte, as the character with that code:
  // Latin-1 to UTF-8.
  "utils.utf8convert": done((_c, a) => {
    let out = "";
    for (const ch of cString(str(a[0]))) out += ordToUtf8(ch.charCodeAt(0));
    return lstr(out);
  }),
  "utils.xmlread": done((_c, a) => xmlRead(bytes(str(a[0])))),
  "utils.functionlist": done((c) => ({
    kind: "table",
    array: functionArguments(hasCommandWrap(c.host), hasRestoreAccelerator(c.host)).map(([n]) =>
      bytes(n),
    ),
    keyed: [],
  })),
  "utils.functionargs": done((c) => ({
    kind: "table",
    array: [],
    keyed: functionArguments(hasCommandWrap(c.host), hasRestoreAccelerator(c.host)).map(
      ([n, args]) => [bytes(n), bytes(args)] as const,
    ),
  })),
  "utils.callbackslist": done((c) => ({
    kind: "table",
    array: callbackNames(hasCommandWrap(c.host)).map((n) => bytes(n)),
    keyed: [],
  })),
  // Keyed by selector number (not a sequence: selectors have gaps).
  "utils.infotypes": done(() => {
    const byNumber = new Map<number, string>();
    for (const [n, d] of INFO_TYPES) byNumber.set(n, d);
    return {
      kind: "table",
      array: [],
      keyed: [...byNumber].map(([n, d]) => [n, bytes(d)] as const),
    };
  }),
  "utils.edit_distance": done((_c, a) => editDistance(str(a[0]), str(a[1]))),

  // ------------------------------------------------------------ world
  "world.EditDistance": done((_c, a) => editDistance(str(a[0]), str(a[1]))),
  "world.Replace": done((_c, a) =>
    lstr(cString(replaceText(str(a[0]), str(a[1]), str(a[2]), bool(a[3])))),
  ),
  "world.StripANSI": done((_c, a) => lstr(stripAnsi(str(a[0])))),
  "world.FixupEscapeSequences": done((_c, a) => lstr(fixupEscapeSequences(str(a[0])))),
  "world.FixupHTML": done((_c, a) => lstr(fixHtml(str(a[0])))),
  "world.MakeRegularExpression": done((_c, a) => lstr(convertToRegularExpression(str(a[0])))),
  "world.Base64Encode": done((_c, a) => lstr(encodeBase64(str(a[0]), bool(a[1])))),
  "world.Base64Decode": done((_c, a) => {
    const d = decodeBase64(str(a[0]));
    return d === null ? null : lstr(d);
  }),
  // Nil until a names file has been read: MUSHclient's GenerateName does
  // not read one itself.
  "world.GenerateName": done((c) => {
    const n = namesOf(ctx(c).s);
    if (!n.read) return null;
    return lstr(cString(pick(n, n.first) + pick(n, n.middle) + pick(n, n.last)));
  }),
  // `ReadNamesFile`: "*" or an empty name in ReadNames means the global
  // option DefaultNameGenerationFile ("names.txt"); an empty argument is
  // refused first. Any failure is "could not open file".
  "world.ReadNamesFile": done((c, a) => {
    const s = ctx(c).s;
    const name = str(a[0]);
    if (name.length === 0) return E.NoNameSpecified;
    const path = name === "*" ? String(globalOption("DefaultNameGenerationFile") ?? "") : name;
    return readNames(namesOf(s), readText(s, path)) ? E.OK : E.CouldNotOpenFile;
  }),
};
