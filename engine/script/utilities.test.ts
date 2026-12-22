// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The text utilities and the utils functions that need no page, on the real
// engine, with the answers MUSHclient's source gives.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { testWorld } from "./world-testing.test.ts";
import {
  decodeBase64,
  editDistance,
  encodeBase64,
  ordToUtf8,
  utf8ErrorOffset,
  windowsLuaInteger,
} from "./functions/utilities.ts";
import {
  CALLBACK_NAMES,
  callbackNames,
  FUNCTION_ARGUMENTS,
  functionArguments,
  INFO_TYPES,
} from "./functions/utilities-tables.ts";
import { HOST_SIGNATURES } from "./host-table.ts";
import { b, boundHost, ok, plain } from "./testing.test.ts";
import { WORLD_SIGNATURES } from "./world-table.ts";
import { bindWorldFunctions } from "./binding.ts";
import { REGISTRIES } from "./registries.ts";
import { loadVmHost } from "../vm-host/host.ts";

const NAMES = [
  "Header text is skipped",
  "[Start]",
  "/* a comment",
  "  Ab  ",
  "[middle]",
  "ar",
  "[END]",
  "on",
  "[stop]",
  "after the end",
].join("\r\n");

async function world() {
  return await testWorld({
    files: {
      "names.txt": NAMES,
      "bad.nam": "[start]\nA\n[middle]\nb\n",
    },
  });
}

/** Runs Lua that returns one string. */
function one(w: Awaited<ReturnType<typeof world>>, source: string): unknown {
  return w.lua(null, source)[0];
}

test("utf8encode: codes and tables of codes, up to six bytes, with MUSHclient's errors", async () => {
  const w = await world();
  assert.equal(
    one(w, `return utils.utf8encode (65, {0x263A, 0}, "66", 0x7FFFFFFF)`),
    "A\xe2\x98\xba\x00B\xfd\xbf\xbf\xbf\xbf\xbf",
  );
  assert.equal(one(w, `return utils.utf8encode ()`), "");
  const err = (args: string) =>
    String(one(w, `local ok, e = pcall (utils.utf8encode, ${args}) return e`));
  assert.match(
    err("-1"),
    /Unicode code \(-1\.000000\) at argument #1 to 'utf8encode' is out of range/,
  );
  assert.match(
    err("1, 2.5"),
    /Unicode code \(2\.500000\) at argument #2 to 'utf8encode' has decimal places/,
  );
  assert.match(
    err(`{1, "x"}`),
    /Index \[2\] of table at argument #1 to 'utf8encode' is not a number/,
  );
  assert.match(
    err(`{2^31}`),
    /Unicode code \(2147483648\.000000\) at index \[1\] of table at argument #1 to 'utf8encode' is out of range/,
  );
  assert.match(err("true"), /bad argument #1 to 'utf8encode' \(number expected, got boolean\)/);
});

test("utf8decode: codes, overlong and short sequences give nothing", async () => {
  const w = await world();
  assert.equal(
    one(w, `return table.concat (utils.utf8decode ("A\\226\\152\\186\\0"), ",")`),
    "65,9786,0",
  );
  // five bytes are allowed here, unlike utf8valid
  assert.equal(one(w, `return utils.utf8decode ("\\248\\136\\128\\128\\128")[1]`), 0x200000);
  assert.deepEqual(w.lua(null, `return select ("#", utils.utf8decode ("\\192\\128"))`), [0]);
  assert.deepEqual(w.lua(null, `return select ("#", utils.utf8decode ("\\226\\152"))`), [0]);
  assert.deepEqual(w.lua(null, `return select ("#", utils.utf8decode ("\\128"))`), [0]);
});

test("utf8valid and utf8sub: PCRE's check and character positions", async () => {
  const w = await world();
  assert.deepEqual(w.lua(null, `return utils.utf8valid ("a\\226\\152\\186b")`), [3]);
  assert.deepEqual(w.lua(null, `return utils.utf8valid ("ab\\237\\160\\128")`), [null, 3]);
  assert.deepEqual(w.lua(null, `return utils.utf8valid ("\\244\\144\\128\\128")`), [null, 1]);
  assert.deepEqual(w.lua(null, `return utils.utf8valid ("")`), [0]);
  const s = `"h\\195\\169llo"`; // hello with e acute
  assert.deepEqual(w.lua(null, `return utils.utf8sub (${s}, 2, 3)`), ["\xc3\xa9l"]);
  assert.deepEqual(w.lua(null, `return utils.utf8sub (${s}, -3)`), ["llo"]);
  assert.deepEqual(w.lua(null, `return utils.utf8sub (${s}, 4, 2)`), [""]);
  assert.deepEqual(w.lua(null, `return utils.utf8sub (${s}, -100, 100)`), ["h\xc3\xa9llo"]);
  assert.deepEqual(w.lua(null, `return utils.utf8sub ("a\\255", 1)`), [null, 2]);
});

test("utf8convert: each byte up to the first zero as its Latin-1 character", async () => {
  const w = await world();
  assert.equal(one(w, `return utils.utf8convert ("A\\233\\0B")`), "A\xc3\xa9");
});

test("PCRE's UTF-8 helpers agree with the source's tables", () => {
  assert.equal(ordToUtf8(0x7f), "\x7f");
  assert.equal(ordToUtf8(0x80), "\xc2\x80");
  assert.equal(ordToUtf8(0x10ffff), "\xf4\x8f\xbf\xbf");
  assert.equal(ordToUtf8(0x4000000), "\xfc\x84\x80\x80\x80\x80");
  assert.equal(utf8ErrorOffset("\xe0\x80\x80"), 0); // overlong three bytes
  assert.equal(utf8ErrorOffset("ab\xc3"), 2); // missing a byte
  assert.equal(utf8ErrorOffset("\xfe"), 0);
  assert.equal(utf8ErrorOffset("\xf8\x88\x80\x80\x80"), 0); // five bytes
  assert.equal(utf8ErrorOffset("\xc3\xa9\xf0\x9f\x98\x80"), null);
  assert.equal(windowsLuaInteger(2.5), 2);
  assert.equal(windowsLuaInteger(3.5), 4);
  assert.equal(windowsLuaInteger(-1.5), -2);
  assert.equal(windowsLuaInteger(1e12), -2147483648);
});

test("xmlread: the root node, the document name, entities; or nil, message and line", async () => {
  const w = await world();
  const doc =
    `<?xml version="1.0"?>\n<!DOCTYPE muclient [\n<!ENTITY who "Nick" >\n]>\n` +
    `<muclient><a x="1" y="&who;">text &amp; more</a>\n<br/></muclient>`;
  const r = w.lua(
    null,
    `local root, name, ents = utils.xmlread ([==[${doc}]==])
     local m = root.nodes [2] -- the first is <?xml ...?>
     local a = m.nodes [1]
     return root.name, root.line, root.nodes [1].name, name, ents.who, m.name, #m.nodes, a.content,
            a.attributes.x, a.attributes.y, a.line, a.empty, m.nodes [2].empty, m.nodes [2].line`,
  );
  assert.deepEqual(r, [
    "",
    1,
    "?xml",
    "muclient",
    "Nick",
    "muclient",
    2,
    "text & more",
    "1",
    "Nick",
    5,
    null,
    true,
    6,
  ]);
  assert.deepEqual(w.lua(null, `return select ("#", utils.xmlread ("<a></a>"))`), [2]);
  assert.deepEqual(w.lua(null, `return utils.xmlread ("<a>\\n&nope;</a>")`), [
    null,
    "Unknown XML entity: &nope;",
    2,
  ]);
  assert.deepEqual(w.lua(null, `return utils.xmlread ("")`), [null, 'Zero length XML file ""', 1]);
});

test("functionlist, functionargs, callbackslist and infotypes", async () => {
  const w = await world();
  assert.deepEqual(
    w.lua(
      null,
      `local f = utils.functionlist ()
       local a = utils.functionargs ()
       local c = utils.callbackslist ()
       local i = utils.infotypes ()
       return #f, f [1], a.AddTimer, #c, c [1], i [1], i [52], i [83]`,
    ),
    [
      functionArguments(() => true).length,
      "Accelerator",
      "( TimerName , Hour , Minute , Second , ResponseText , Flags , ScriptName )",
      callbackNames(true).length,
      "OnPluginBroadcast",
      "Server name",
      'Last "immediate" script expression',
      INFO_TYPES.find(([n]) => n === 83)?.[1] ?? null,
    ],
  );
});

/** Where `name` is in a Lua list, from 1, and the entry after it. */
const placeIn = `local function place (list, name)
  for i, v in ipairs (list) do if v == name then return i, list [i + 1] end end
  return 0
end`;

test("the lists name the six command-window functions and the two callbacks where scripts have them", async () => {
  const { host } = await boundHost(REGISTRIES);
  const s = host.createState("world");
  const r = host.run(
    s,
    b(`${placeIn}
local f, a, c = utils.functionlist (), utils.functionargs (), utils.callbackslist ()
local g, after = place (f, "GetCommand")
local cb, cbAfter = place (c, "OnPluginCommand")
local t, tAfter = place (f, "ResetTimers")
return #f, after, a.GetCommandWindowDesiredHeight, a.SetCommandWindowWidth,
  a.SetCommandWindowAutoResizeSuppressed, #c, cbAfter, tAfter, a.RestoreAccelerator,
  c [#c - 1], c [#c]`),
    b("=lists"),
  );
  assert.deepEqual(plain(ok(r)), [
    FUNCTION_ARGUMENTS.length + 9,
    "GetCommandCursorLine",
    "( CurrentHeight )",
    "( Width )",
    "( Suppressed )",
    CALLBACK_NAMES.length + 2,
    "OnPluginCommandSelectionChanged",
    "RestoreAccelerator",
    "( Key )",
    "OnPluginWorldSave",
    "OnPluginWorldSettingsChanged",
  ]);
});

const SIX = [
  "GetCommandCursorPosition",
  "GetCommandCursorLine",
  "GetCommandLineStarts",
  "SetCommandWindowWidth",
  "GetCommandWindowDesiredHeight",
  "SetCommandWindowAutoResizeSuppressed",
];

const REPAINT = ["BufferedRepaint", "SetBufferedRepaintPaused"];

/** A world state bound with every function except `without`, signatures and entries both. */
async function stateWithout(without: readonly string[]) {
  const host = await loadVmHost();
  bindWorldFunctions(host, {
    registries: REGISTRIES.map((r) => ({
      owner: r.owner,
      functions: Object.fromEntries(
        Object.entries(r.functions).filter(([n]) => !without.includes(n.replace(/^world\./, ""))),
      ),
    })),
    signatures: [...WORLD_SIGNATURES, ...HOST_SIGNATURES].filter((g) => !without.includes(g.name)),
    log: () => {},
  });
  return { host, s: host.createState("world") };
}

test("a binding without the functions of Fiendish's MUSHclient lists MUSHclient 5.07's tables", async () => {
  const { host, s } = await stateWithout([...SIX, "RestoreAccelerator", ...REPAINT]);
  const r = host.run(
    s,
    b(`${placeIn}
local f, a, c = utils.functionlist (), utils.functionargs (), utils.callbackslist ()
return #f, place (f, "GetCommandCursorLine"), a.SetCommandWindowWidth, #c,
  place (c, "OnPluginCommandSelectionChanged"), type (GetCommandCursorPosition),
  place (f, "RestoreAccelerator"), a.RestoreAccelerator, type (RestoreAccelerator),
  place (c, "OnPluginWorldSettingsChanged"), c [#c]`),
    b("=plain"),
  );
  assert.deepEqual(plain(ok(r)), [
    FUNCTION_ARGUMENTS.length,
    0,
    null,
    CALLBACK_NAMES.length,
    0,
    "nil",
    0,
    null,
    "nil",
    0,
    "OnPluginWorldSave",
  ]);
  assert.equal(
    functionArguments(() => false),
    FUNCTION_ARGUMENTS,
  );
  assert.equal(callbackNames(false), CALLBACK_NAMES);
});

test("RestoreAccelerator is listed after ResetTimers only where scripts have it", async () => {
  const only = await stateWithout([...SIX, ...REPAINT]);
  const withIt = only.host.run(
    only.s,
    b(`${placeIn}
local f, a = utils.functionlist (), utils.functionargs ()
local t, after = place (f, "ResetTimers")
return #f, after, a.RestoreAccelerator, place (f, "GetCommandCursorLine")`),
    b("=only"),
  );
  assert.deepEqual(plain(ok(withIt)), [
    FUNCTION_ARGUMENTS.length + 1,
    "RestoreAccelerator",
    "( Key )",
    0,
  ]);
  const noRestore = await stateWithout(["RestoreAccelerator", ...REPAINT]);
  const without = noRestore.host.run(
    noRestore.s,
    b(`${placeIn}
local f, a = utils.functionlist (), utils.functionargs ()
local t, after = place (f, "ResetTimers")
return #f, after, a.RestoreAccelerator, place (f, "RestoreAccelerator")`),
    b("=without"),
  );
  assert.deepEqual(plain(ok(without)), [
    FUNCTION_ARGUMENTS.length + 6,
    "ReverseSpeedwalk",
    null,
    0,
  ]);
});

test("BufferedRepaint and SetBufferedRepaintPaused are listed only where scripts have them", async () => {
  const query = `${placeIn}
local f, a = utils.functionlist (), utils.functionargs ()
local _, afterBroadcast = place (f, "BroadcastPlugin")
local _, afterBackground = place (f, "SetBackgroundImage")
return #f, afterBroadcast, a.BufferedRepaint, afterBackground, a.SetBufferedRepaintPaused`;
  const both = await stateWithout([...SIX, "RestoreAccelerator"]);
  assert.deepEqual(plain(ok(both.host.run(both.s, b(query), b("=both")))), [
    FUNCTION_ARGUMENTS.length + 2,
    "BufferedRepaint",
    "( [ MinInterval ] )",
    "SetBufferedRepaintPaused",
    "( Paused )",
  ]);
  const one = await stateWithout([...SIX, "RestoreAccelerator", "BufferedRepaint"]);
  assert.deepEqual(plain(ok(one.host.run(one.s, b(query), b("=one")))), [
    FUNCTION_ARGUMENTS.length + 1,
    "CallPlugin",
    null,
    "SetBufferedRepaintPaused",
    "( Paused )",
  ]);
});

const ROOT = new URL("../../", import.meta.url);
const REF = new URL("external/mushclient/", ROOT);
const read = (f: string): string | null => {
  try {
    return readFileSync(new URL(f, REF), "utf8");
  } catch {
    return null;
  }
};
const SOURCE_PRESENT = read("scripting/functionlist.cpp") !== null;
if (!SOURCE_PRESENT) console.log("skipped: MUSHclient's source is not on this machine");

test("the copied tables match MUSHclient's source", { skip: !SOURCE_PRESENT }, () => {
  const fl = read("scripting/functionlist.cpp") ?? "";
  const names = [...fl.matchAll(/^\{\s*"([^"]+)"\s*,/gm)].map((m) => m[1]);
  assert.deepEqual(
    FUNCTION_ARGUMENTS.map(([n]) => n),
    names,
  );
  const info = read("scripting/methods/methods_info.cpp") ?? "";
  const sel = [...info.matchAll(/^\s*\{\s*(\d+)\s*,\s*"/gm)]
    .map((m) => Number(m[1]))
    .filter((n) => n !== 0);
  assert.deepEqual(
    INFO_TYPES.map(([n]) => n),
    sel,
  );
  const pl = read("plugins.cpp") ?? "";
  for (const c of CALLBACK_NAMES) assert.ok(pl.includes(`("${c}")`), c);
});

test("edit distance: Levenshtein with transpositions, at most 20 bytes", async () => {
  const w = await world();
  assert.deepEqual(
    w.lua(
      null,
      `return utils.edit_distance ("kitten", "sitting"), EditDistance ("", "abc"),
              EditDistance ("abcd", "abdc"), EditDistance ("ab", "ba")`,
    ),
    [3, 3, 1, 2],
  );
  // only the first 20 bytes count
  assert.equal(editDistance("a".repeat(20) + "xyz", "a".repeat(20)), 0);
});

test("Replace, StripANSI, FixupEscapeSequences, FixupHTML, MakeRegularExpression", async () => {
  const w = await world();
  assert.deepEqual(
    w.lua(
      null,
      `return Replace ("aaa", "a", "ba"), Replace ("aaa", "a", "b", false),
              Replace ("abc", "", "x"), Replace ("abab", "ab", "")`,
    ),
    ["bababa", "baa", "abc", ""],
  );
  assert.equal(one(w, `return StripANSI ("\\27[1;31mred\\27[0m \\27xplain\\27[")`), "red plain");
  assert.equal(one(w, `return FixupEscapeSequences ("a\\\\tb\\\\x41\\\\q")`), "a\tbAq");
  assert.equal(
    one(w, `return FixupHTML ("<a href=\\"x\\">&</a>")`),
    "&lt;a href=&quot;x&quot;&gt;&amp;&lt;/a&gt;",
  );
  assert.equal(one(w, `return MakeRegularExpression ("a*b (c)\\n")`), "^a(.*?)b \\(c\\)\\n$");
});

test("Base64Encode and Base64Decode", async () => {
  const w = await world();
  assert.deepEqual(
    w.lua(
      null,
      `return Base64Encode ("Man"), Base64Encode ("Ma"), Base64Encode ("M"), Base64Encode ("")`,
    ),
    ["TWFu", "TWE=", "TQ==", ""],
  );
  const long = "x".repeat(60);
  const multi = encodeBase64(long, true);
  assert.equal(multi.indexOf("\r\n"), 76);
  assert.equal(multi.split("\r\n").length, 2);
  assert.equal(encodeBase64("x".repeat(57), true).endsWith("\r\n"), true);
  assert.equal(one(w, `return Base64Encode ("${long}", true)`), multi);
  assert.deepEqual(
    w.lua(
      null,
      `return Base64Decode ("TWFu"), Base64Decode (" TW\\nE= "), Base64Decode ("TQ=="),
              Base64Decode ("TWF"), Base64Decode ("TW!u"), Base64Decode ("AEFC")`,
    ),
    ["Man", "Ma", "M", null, null, ""],
  );
  assert.equal(decodeBase64("QQBC"), "A");
});

test("GenerateName: nil until ReadNamesFile has read a names file", async () => {
  const w = await world();
  assert.deepEqual(w.lua(null, `return GenerateName ()`), [null]);
  assert.deepEqual(w.lua(null, `return ReadNamesFile ("")`), [30003]);
  assert.deepEqual(w.lua(null, `return ReadNamesFile ("missing.txt")`), [30013]);
  assert.deepEqual(w.lua(null, `return ReadNamesFile ("names.txt")`), [0]);
  assert.deepEqual(w.lua(null, `return GenerateName ()`), ["Abaron"]);
  // "*" is the global option DefaultNameGenerationFile, names.txt
  assert.deepEqual(w.lua(null, `return ReadNamesFile ("*")`), [0]);
  // a file without [stop] fails, and leaves no names
  assert.deepEqual(w.lua(null, `return ReadNamesFile ("bad.nam"), GenerateName ()`), [30013, null]);
});
