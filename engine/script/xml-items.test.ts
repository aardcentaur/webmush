// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// ExportXML and ImportXML through the real VM, core and loader: each item
// type written as MUSHclient writes it, "" for what is not there, the count
// ImportXML returns, replacing by label, identical unlabelled items left out,
// -1 for text that is not MUSHclient XML or does not load (with the warnings
// written as notes), what a plugin may not import, and the world's colours,
// macros and keypad.

import assert from "node:assert/strict";
import { test } from "node:test";
import { pluginXml, testWorld, worldXml } from "./world-testing.test.ts";

const NL = "\r\n";

test("ExportXML writes one item as MUSHclient writes it", async () => {
  const w = await testWorld({});
  w.lua(
    null,
    `AddTrigger ("Tr", "a <b> & \\"c\\"", "say hi", 1, -1, 0, "", "")
     AddAlias ("Al", "go *", "walk %1", 1, "")
     AddTimer ("Ti", 0, 1, 2.5, "tick", 1, "")
     SetVariable ("Va", "x<y>\\tz")`,
  );
  const [trigger, alias, timer, variable] = w.lua(
    null,
    `return ExportXML (0, "  TR "), ExportXML (1, "al"), ExportXML (2, "ti"), ExportXML (4, "VA")`,
  );
  assert.equal(
    trigger,
    `<triggers>${NL}  <trigger${NL}   enabled="y"${NL}   match="a &lt;b&gt; &amp; &quot;c&quot;"${NL}` +
      `   name="Tr"${NL}   sequence="100"${NL}   variable="Tr"${NL}  >${NL}  <send>say hi</send>${NL}  </trigger>${NL}` +
      `</triggers>${NL}`,
  );
  assert.equal(
    alias,
    `<aliases>${NL}  <alias${NL}   name="Al"${NL}   match="go *"${NL}   enabled="y"${NL}` +
      `   sequence="100"${NL}  >${NL}  <send>walk %1</send>${NL}  </alias>${NL}</aliases>${NL}`,
  );
  assert.equal(
    timer,
    `<timers>${NL}  <timer name="Ti" enabled="y" minute="1" second="2.50" ` +
      `offset_second="0.00" >${NL}  <send>tick</send>${NL}${NL}  </timer>${NL}</timers>${NL}`,
  );
  assert.equal(
    variable,
    `<variables>${NL}  <variable name="va">x&lt;y&gt;&#9;z</variable>${NL}</variables>${NL}`,
  );
  assert.deepEqual(
    w.lua(
      null,
      `return ExportXML (3, "NORTH"), ExportXML (3, "f2"), ExportXML (5, "ctrl+5"), ExportXML (5, "/"),
              ExportXML (0, "nope"), ExportXML (6, "tr"), ExportXML (4, "nope")`,
    ),
    [
      `<macros>${NL}${NL}  <macro name="north" type="send_now" >${NL}  <send>north</send>${NL}` +
        `${NL}  </macro>${NL}</macros>${NL}`,
      `<macros>${NL}${NL}  <macro name="F2" type="send_now" >${NL}${NL}  </macro>${NL}</macros>${NL}`,
      `<keypad>${NL}${NL}  <key name="Ctrl+5" >${NL}  </key>${NL}</keypad>${NL}`,
      `<keypad>${NL}${NL}  <key name="/" >${NL}  <send>inventory</send>${NL}  </key>${NL}</keypad>${NL}`,
      "",
      "",
      "",
    ],
  );
});

test("ImportXML: what ExportXML wrote comes back; labels replace; counts", async () => {
  const w = await testWorld({});
  w.lua(null, `AddAlias ("al", "go *", "walk %1", 1, "") SetVariable ("va", "1")`);
  assert.deepEqual(
    w.lua(
      null,
      `local a, v = ExportXML (1, "al"), ExportXML (4, "va")
       DeleteAlias ("al") DeleteVariable ("va")
       local n1, n2 = ImportXML (a), ImportXML (v)
       return n1, n2, GetAliasInfo ("al", 2), GetVariable ("va"),
              ImportXML (a .. v), #GetAliasList ()`,
    ),
    [1, 1, "walk %1", "1", 2, 1],
  );
  // Identical unlabelled triggers are left out, but counted.
  const t = `<triggers><trigger enabled="y" match="x" sequence="100"><send>a</send></trigger></triggers>`;
  assert.deepEqual(
    w.lua(null, `return ImportXML ([[${t}]]), ImportXML ([[${t}]]), #GetTriggerList ()`),
    [1, 1, 1],
  );
  // Identical unlabelled aliases are left out and not counted.
  const a = `<aliases><alias enabled="y" match="x" sequence="100"><send>a</send></alias></aliases>`;
  assert.deepEqual(
    w.lua(
      null,
      `return ImportXML ([[${a}]]), ImportXML ([[${a}]]), ImportXML ([[${a}${t}]]), #GetAliasList ()`,
    ),
    [1, 0, 1, 2],
  );
  // Identical unlabelled timers are left out, but counted.
  const timer = `<timers><timer enabled="y" second="5.00"><send>a</send></timer></timers>`;
  assert.deepEqual(
    w.lua(null, `return ImportXML ([[${timer}]]), ImportXML ([[${timer}]]), #GetTimerList ()`),
    [1, 1, 1],
  );
});

test("ImportXML: -1 for text that is not XML or does not load; warnings as notes", async () => {
  const w = await testWorld({});
  assert.deepEqual(w.lua(null, `return ImportXML ("hello"), ImportXML ("")`), [-1, -1]);
  assert.deepEqual(
    w.lua(
      null,
      `return ImportXML ([[<triggers><trigger enabled="y"></trigger>` +
        `<trigger enabled="y" match="ok"/></triggers>]])`,
    ),
    [1],
  );
  const lines = w.lines();
  const at = lines.indexOf("[WARNING] Clipboard");
  assert.deepEqual(lines.slice(at, at + 2), [
    "[WARNING] Clipboard",
    "Line    1: Must have trigger match text (trigger not loaded)",
  ]);
  assert.deepEqual(w.lua(null, `return ImportXML ("<triggers><trigger")`), [-1]);
  // The note is longer than the wrap column, so it is on two lines of the buffer.
  assert.match(w.lines().join(""), /Unexpected end-of-file .* \(Cannot load\)/);
});

test("ImportXML: the world's colours, macros and keypad; plugins may not", async () => {
  const id = "b2b2b2b2b2b2b2b2b2b2b2b2";
  const w = await testWorld({
    worldFile: "worlds\\w.mcl",
    files: {
      "worlds\\w.mcl": worldXml({ plugins: ["p.xml"] }),
      "worlds\\plugins\\p.xml": pluginXml({
        name: "p",
        id,
        script: `heard = 0 function OnPluginListChanged () heard = heard + 1 end`,
      }),
    },
  });
  const heard = w.lua(id, `return heard`)[0] as number;
  const colours =
    `<colours><custom><colour seq="3" text="#010203" back="red" name="Mine"/>` +
    `</custom></colours>`;
  const macros = `<macros><macro name="F2" type="insert"><send>cast</send></macro></macros>`;
  const keypad = `<keypad><key name="5"><send>rest</send></key></keypad>`;
  assert.deepEqual(
    w.lua(
      null,
      `return ImportXML ([[${colours}]]), GetCustomColourText (3), GetCustomColourBackground (3),
              ImportXML ([[${macros}${keypad}]]), ExportXML (3, "f2"), ExportXML (5, "5")`,
    ),
    [
      1,
      0x030201,
      0x0000ff,
      2,
      `<macros>${NL}${NL}  <macro name="F2" type="insert" >${NL}  <send>cast</send>${NL}${NL}` +
        `  </macro>${NL}</macros>${NL}`,
      `<keypad>${NL}${NL}  <key name="5" >${NL}  <send>rest</send>${NL}  </key>${NL}</keypad>${NL}`,
    ],
  );
  assert.equal(w.lua(id, `return heard`)[0], heard + 2);
  const t = `<triggers><trigger name="pt" enabled="y" match="x"/></triggers>`;
  assert.deepEqual(w.lua(id, `return ImportXML ([[${t}${macros}]]), IsTrigger ("pt")`), [-1, 0]);
  assert.match(w.lines().join(""), /<macros> tag cannot be used inside a plugin/);
  assert.deepEqual(w.lua(null, `return IsTrigger ("pt")`), [30005]);
  assert.match(
    String(w.lua(null, `local ok, e = pcall (ImportXML) return e`)[0]),
    /bad argument #1 to '.*' \(string expected, got no value\)/,
  );
  assert.match(
    String(w.lua(null, `local ok, e = pcall (ExportXML, "x", "y") return e`)[0]),
    /bad argument #1 to '.*' \(number expected, got string\)/,
  );
});
