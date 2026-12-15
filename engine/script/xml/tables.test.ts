// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// Checks that tables.ts still holds what MUSHclient's source says: the world
// option tables (scriptingoptions.cpp), the colour names and the built-in
// entities (mxp/mxpinit.cpp), and the macro and keypad names
// (dialogs/world_prefs/prefspropertypages.cpp). The source is read at run
// time from external/mushclient; without it the test is skipped.
//
// To rewrite tables.ts from the source:
//   WEBMUSH_WRITE_XML_TABLES=1 node --test engine/script/xml/tables.test.ts
//   node_modules/.bin/biome format --write engine/script/xml/tables.ts

import assert from "node:assert/strict";
import { test } from "node:test";
import { byteString, env, fs, path, readFileOrNull, ROOT } from "./node-support.test.ts";
import * as T from "./tables.ts";

const SRC = path.join(ROOT, "external/mushclient");

function read(rel: string): string | null {
  const b = readFileOrNull(path.join(SRC, rel));
  return b === null ? null : byteString(b);
}

// Constants that appear in the option tables (doc.h, stdafx.h, OtherTypes.h,
// the Windows SDK).
const CONST: Record<string, number> = {
  true: 1,
  false: 0,
  TRUE: 1,
  FALSE: 0,
  DBG_NONE: 0,
  DEFAULT_ALIAS_SEQUENCE: 100,
  DEFAULT_TRIGGER_SEQUENCE: 100,
  DEFAULT_CHARSET: 1,
  FW_DONTCARE: 0,
  DEFAULT_CHAT_PORT: 4050,
  LONG_MAX: 2147483647,
  USHRT_MAX: 65535,
  MAX_CUSTOM: 16,
  MAX_LINE_WIDTH: 500,
  eConnectTypeMax: 4,
  eNoAutoConnect: 0,
  eOnCommandMXP: 0,
  eProxyServerLast: 3,
  eProxyServerNone: 0,
  eReloadConfirm: 0,
  eSendToLast: 15,
  eSendToWorld: 0,
  OPT_CUSTOM_COLOUR: 0x1,
  OPT_RGB_COLOUR: 0x2,
  OPT_DOUBLE: 0x4,
  OPT_UPDATE_VIEWS: 0x100,
  OPT_UPDATE_INPUT_FONT: 0x200,
  OPT_UPDATE_OUTPUT_FONT: 0x400,
  OPT_FIX_OUTPUT_BUFFER: 0x800,
  OPT_FIX_WRAP_COLUMN: 0x1000,
  OPT_FIX_SPEEDWALK_DELAY: 0x2000,
  OPT_USE_MXP: 0x4000,
  OPT_PLUGIN_CANNOT_READ: 0x100000,
  OPT_PLUGIN_CANNOT_WRITE: 0x200000,
  OPT_PLUGIN_CANNOT_RW: 0x300000,
  OPT_CANNOT_WRITE: 0x400000,
  OPT_SERVER_CAN_WRITE: 0x800000,
  OPT_FIX_INPUT_WRAP: 0x1000000,
  OPT_FIX_TOOLTIP_VISIBLE: 0x2000000,
  OPT_FIX_TOOLTIP_START: 0x4000000,
  OPT_MULTLINE: 0x1,
  OPT_KEEP_SPACES: 0x2,
  OPT_PASSWORD: 0x4,
  OPT_COMMAND_STACK: 0x8,
  OPT_WORLD_ID: 0x10,
};

function evalExpr(s0: string): number {
  const s = s0.trim();
  const rgb = /^RGB\s*\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/.exec(s);
  if (rgb) return Number(rgb[1]) | (Number(rgb[2]) << 8) | (Number(rgb[3]) << 16);
  if (s.includes("|"))
    return s
      .split("|")
      .map(evalExpr)
      .reduce((a, b) => a | b, 0);
  const minus = /^(.+?)\s*-\s*(\d+)$/.exec(s);
  if (minus) return evalExpr(minus[1] ?? "") - Number(minus[2]);
  if (/^0x[0-9a-f]+$/i.test(s)) return parseInt(s, 16);
  if (/^-?\d+$/.test(s)) return Number(s);
  const c = CONST[s];
  if (c === undefined) throw new Error("unknown constant: " + s);
  return c;
}

/** Splits a C initialiser at its top-level commas. */
function splitTop(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  let q = false;
  for (const ch of s) {
    if (ch === '"') q = !q;
    if (!q && ch === "(") depth++;
    if (!q && ch === ")") depth--;
    if (!q && depth === 0 && ch === ",") {
      out.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function tableRows(src: string, start: RegExp): string[][] {
  const i = src.search(start);
  const j = src.indexOf("{NULL}", i);
  const rows: string[][] = [];
  for (const line of src.slice(i, j).split("\n")) {
    const t = line.replace(/\/\/.*$/, "").trim();
    const m = /^\{(.*)\}\s*,?\s*$/.exec(t);
    if (!m || !(m[1] ?? "").startsWith('"')) continue;
    rows.push(splitTop(m[1] ?? ""));
  }
  return rows;
}

/** C string literal contents to a byte string. */
function cString(lit: string): string {
  return lit.replace(/\\(.)/g, "$1");
}

interface Extracted {
  numeric: T.NumericOptionSpec[];
  alpha: T.AlphaOptionSpec[];
  colours: [string, number][];
  entities: [string, string][];
  macros: string[];
  keypad: string[];
}

function extract(): Extracted | null {
  const so = read("scriptingoptions.cpp");
  const mxp = read("mxp/mxpinit.cpp");
  const pp = read("dialogs/world_prefs/prefspropertypages.cpp");
  if (so === null || mxp === null || pp === null) return null;

  const numeric: T.NumericOptionSpec[] = [];
  for (const parts of tableRows(so, /tConfigurationNumericOption OptionsTable \[\] = \{/)) {
    const name = cString((parts[0] ?? "").slice(1, -1));
    const def = evalExpr(parts[1] ?? "0");
    const min = parts[3] !== undefined ? evalExpr(parts[3]) : 0;
    const max = parts[4] !== undefined ? evalExpr(parts[4]) : 0;
    const flags = parts[5] !== undefined ? evalExpr(parts[5]) : 0;
    const type =
      flags & CONST["OPT_RGB_COLOUR"]! ? "colour" : min === 0 && max === 0 ? "boolean" : "number";
    numeric.push({ name, def, min, max, flags, type });
  }

  const alpha: T.AlphaOptionSpec[] = [];
  for (const parts of tableRows(so, /tConfigurationAlphaOption AlphaOptionsTable *\[\] *=/)) {
    const name = cString((parts[0] ?? "").slice(1, -1));
    const d = parts[1] ?? '""';
    const def = d === "NOSOUNDLIT" ? "(No sound)" : cString(d.slice(1, -1));
    const flags = parts[3] !== undefined ? evalExpr(parts[3]) : 0;
    alpha.push({ name, def, flags });
  }

  const colours: [string, number][] = [];
  {
    const i = mxp.indexOf("MXP_colours [] =");
    const j = mxp.indexOf("};", i);
    for (const m of mxp.slice(i, j).matchAll(/\{\s*"([a-z0-9]+)"\s*,\s*0x([0-9a-f]+)\s*\}/gi)) {
      const v = parseInt(m[2] ?? "0", 16);
      // Loaded with red and blue swapped: kept as a Windows COLORREF.
      colours.push([
        (m[1] ?? "").toLowerCase(),
        ((v >> 16) & 0xff) | (v & 0xff00) | ((v & 0xff) << 16),
      ]);
    }
  }

  const entities: [string, string][] = [];
  {
    const i = mxp.indexOf("char * character_entities [] =");
    const j = mxp.indexOf('"", ""', i);
    const body = mxp.slice(i, j).replace(/\/\/.*$/gm, "");
    const strs = [...body.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => cString(m[1] ?? ""));
    for (let k = 0; k + 1 < strs.length; k += 2) {
      let rep = strs[k + 1] ?? "";
      const num = /^&#(\d+);$/.exec(rep);
      if (num) rep = String.fromCharCode(Number(num[1]) & 0xff);
      entities.push([strs[k] ?? "", rep]);
    }
  }

  const strArray = (startText: string): string[] => {
    const i = pp.indexOf(startText);
    const j = pp.indexOf("};", i);
    return [
      ...pp
        .slice(i, j)
        .replace(/\/\/.*$/gm, "")
        .matchAll(/"((?:[^"\\]|\\.)*)"/g),
    ].map((m) => cString(m[1] ?? ""));
  };
  return {
    numeric,
    alpha,
    colours,
    entities,
    macros: strArray("CString strMacroDescriptions [MACRO_COUNT] ="),
    keypad: strArray("CString strKeypadNames [eKeypad_Max_Items] ="),
  };
}

/** A TypeScript string literal for a byte string, escaping control and high bytes. */
function lit(s: string): string {
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0x22 || c === 0x5c) out += "\\" + s[i];
    else if (c < 0x20 || c >= 0x7f) out += "\\x" + c.toString(16).padStart(2, "0");
    else out += s[i];
  }
  return out + '"';
}

function render(x: Extracted): string {
  const num = x.numeric.map(
    (o) =>
      `  { name: ${lit(o.name)}, def: ${o.def}, min: ${o.min}, max: ${o.max}, flags: ${o.flags}, ` +
      `type: "${o.type}" },`,
  );
  const alpha = x.alpha.map(
    (o) => `  { name: ${lit(o.name)}, def: ${lit(o.def)}, flags: ${o.flags} },`,
  );
  return `// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// GENERATED by tables.test.ts from MUSHclient 5.07's source; do not edit by
// hand. The world option tables (scriptingoptions.cpp), the colour names and
// built-in entities (mxp/mxpinit.cpp), and the macro and keypad names
// (dialogs/world_prefs/prefspropertypages.cpp). Strings are byte strings.

/** A numeric world option: OptionsTable. A range of 0 to 0 means a boolean. */
export interface NumericOptionSpec {
  readonly name: string;
  readonly def: number;
  readonly min: number;
  readonly max: number;
  readonly flags: number;
  readonly type: "boolean" | "number" | "colour";
}

/** A string world option: AlphaOptionsTable. */
export interface AlphaOptionSpec {
  readonly name: string;
  readonly def: string;
  readonly flags: number;
}

export const NUMERIC_OPTIONS: readonly NumericOptionSpec[] = [
${num.join("\n")}
];

export const ALPHA_OPTIONS: readonly AlphaOptionSpec[] = [
${alpha.join("\n")}
];

/** Colour names and their Windows COLORREF (0x00BBGGRR), in the source's order. */
export const COLOUR_NAMES: readonly (readonly [string, number])[] = [
${x.colours.map(([n, v]) => `  [${lit(n)}, ${v}],`).join("\n")}
];

/** The entities every document knows, each giving one byte (or a short byte string). */
export const GLOBAL_ENTITIES: readonly (readonly [string, string])[] = [
${x.entities.map(([n, v]) => `  [${lit(n)}, ${lit(v)}],`).join("\n")}
];

export const MACRO_NAMES: readonly string[] = [
${x.macros.map((n) => `  ${lit(n)},`).join("\n")}
];

export const KEYPAD_NAMES: readonly string[] = [
${x.keypad.map((n) => `  ${lit(n)},`).join("\n")}
];
`;
}

test("tables.ts holds what MUSHclient's source says", (t) => {
  const x = extract();
  if (x === null) {
    console.log("SKIP: external/mushclient is not on this machine; tables.ts not checked");
    return;
  }
  if (env["WEBMUSH_WRITE_XML_TABLES"] === "1") {
    fs.writeFileSync(path.join(ROOT, "engine/script/xml/tables.ts"), render(x));
    console.log("tables.ts rewritten: run biome format --write on it");
    return;
  }
  void t;
  assert.deepEqual(T.NUMERIC_OPTIONS, x.numeric);
  assert.deepEqual(T.ALPHA_OPTIONS, x.alpha);
  assert.deepEqual(T.COLOUR_NAMES, x.colours);
  assert.deepEqual(T.GLOBAL_ENTITIES, x.entities);
  assert.deepEqual(T.MACRO_NAMES, x.macros);
  assert.deepEqual(T.KEYPAD_NAMES, x.keypad);
});

test("the tables have the sizes MUSHclient 5.07 has", () => {
  assert.equal(T.GLOBAL_ENTITIES.length, 101);
  assert.equal(T.COLOUR_NAMES.length, 148);
  assert.ok(T.ALPHA_OPTIONS.some((o) => o.name === "password" && (o.flags & 0x4) !== 0));
  assert.ok(T.ALPHA_OPTIONS.some((o) => o.name === "id" && (o.flags & 0x10) !== 0));
});
