// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The loader's rejections, its order of steps around the script, includes,
// state files, world options and the password rule. Expectations are
// MUSHclient 5.07's source (xml/xml_load_world.cpp unless named).

import assert from "node:assert/strict";
import { test } from "node:test";
import type { LoaderOptions, PluginLoadResult } from "../../api/loader.ts";
import { loadPlugin, loadWorld, stateFilePath } from "./loader.ts";
import { byteStringToBytes } from "./parser.ts";
import { standInHost } from "./testing.test.ts";

const ID = "0123456789abcdef01234567";
const WID = "fedcba9876543210fedcba98";
const P = "C:\\MUSHclient\\worlds\\plugins\\";
const W = "C:\\MUSHclient\\worlds\\";
const STATE = P + "state\\";
const enc = byteStringToBytes;

const plugin = (body: string, attrs = "", id = ID) =>
  `<?xml version="1.0"?>\n<muclient>\n<plugin name="t" id="${id}" language="Lua"${attrs}/>\n${body}\n</muclient>\n`;

function reader(files: Record<string, string>) {
  return (p: string) => (files[p] !== undefined ? enc(files[p]) : null);
}

function run(
  text: string | null,
  files: Record<string, string> = {},
  opts: Partial<LoaderOptions> = {},
): PluginLoadResult {
  const all = { ...files };
  if (text !== null) all[P + "test.xml"] = text;
  return loadPlugin(P + "test.xml", { readFile: reader(all), worldId: WID, ...opts });
}

const rejected = (r: PluginLoadResult, message: string) => {
  assert.equal(r.code, 30031, `expected rejection: ${message}`);
  assert.equal(r.plugin, null);
  assert.equal(r.failure?.type, "Cannot load");
  assert.equal(r.failure?.message, message);
};

// ---- rejection of the whole plugin --------------------------------------------------------

test("a plugin file that cannot be read gives 30030 (ePluginFileNotFound)", () => {
  const r = run(null);
  assert.equal(r.code, 30030);
  assert.equal(r.plugin, null);
});

test("a parse error gives 30031 with MUSHclient's message and the parser's line", () => {
  const r = run('<muclient>\n<plugin name="t"\n id="1" id="2"/>\n</muclient>');
  rejected(r, "Duplicate attribute name 'id'");
  assert.equal(r.failure?.line, 3);
  assert.equal(r.failure?.file, P + "test.xml");
});

test("an empty file: Zero length XML file", () => {
  rejected(run(""), `Zero length XML file "${P}test.xml"`);
});

test("every check of the <plugin> header rejects the plugin (Load_Plugin_XML)", () => {
  const h = (attrs: string) => run(`<muclient><plugin ${attrs}/></muclient>`);
  rejected(h(`name="p" id="${ID}" requires="9"`), "Plugin requires MUSHclient version 9 or above");
  rejected(h(`id="${ID}"`), "Plugin must have a name");
  rejected(h(`name="1p" id="${ID}"`), "Plugin name is invalid");
  rejected(h(`name="${"a".repeat(33)}" id="${ID}"`), "Plugin name cannot be > 32 characters");
  rejected(
    h(`name="p" author="${"a".repeat(33)}" id="${ID}"`),
    "Plugin author name cannot be > 32 characters",
  );
  rejected(
    h(`name="p" purpose="${"a".repeat(101)}" id="${ID}"`),
    "Plugin purpose cannot be > 100 characters",
  );
  rejected(h(`name="p"`), 'Plugin must have a unique "id" field');
  rejected(h(`name="p" id="0123"`), 'Plugin "id" field must be 24 characters long');
  rejected(
    h(`name="p" id="0123456789abcdef0123456g"`),
    'Plugin "id" field must be 24 hex characters',
  );
  rejected(h(`name="p" id="${ID}" language="cobol"`), 'Language "cobol" not supported');
  rejected(
    h(`name="p" id="${ID}" sequence="10001"`),
    "Value '10001' too large in numeric attribute named 'sequence'. Range is -10000 to 10000.",
  );
  rejected(h(`name="p" id="${ID}" date_written="2026-13-01"`), "Month must be in range 1 to 12");
  rejected(
    h(`name="p" id="${ID}" save_state="perhaps"`),
    'Boolean attribute named "save_state" has unrecognised value "perhaps"',
  );
});

test("the header's error is reported at the last attribute MUSHclient read, not the bad one", () => {
  const r = run(`<muclient><plugin\n name="p"\n id="xyz"\n version="1"\n/></muclient>`);
  rejected(r, 'Plugin "id" field must be 24 characters long');
  assert.equal(r.failure?.line, 4);
});

test("a plugin whose id is already loaded is refused", () => {
  const r = run(plugin(""), {}, { loadedPlugins: [{ id: ID, name: "Other", sequence: 1 }] });
  rejected(r, "The plugin 'Other' is already loaded.");
});

test("an id in upper case is the same id (MakeLower)", () => {
  const r = run(
    plugin("", "", ID.toUpperCase()),
    {},
    {
      loadedPlugins: [{ id: ID, name: "Other", sequence: 1 }],
    },
  );
  rejected(r, "The plugin 'Other' is already loaded.");
});

test("two <plugin> elements: Can only have one plugin per file", () => {
  rejected(
    run(`<muclient><plugin name="a" id="${ID}"/><plugin name="b" id="${WID}"/></muclient>`),
    "Can only have one plugin per file",
  );
});

test("no world id: the plugin cannot load (its state file is named by it)", () => {
  rejected(run(plugin(""), {}, { worldId: "" }), "No world ID specified");
});

test("a state file that does not parse rejects the plugin; an empty or absent one does not", () => {
  const path = stateFilePath(STATE, WID, ID);
  rejected(
    run(plugin(""), { [path]: "<variables><variable>" }),
    `Error processing plugin state file "${path}"`,
  );
  rejected(
    run(plugin(""), { [path]: "not xml at all, really" }),
    `Plugin state "${path}" is not an XML file`,
  );
  assert.equal(run(plugin(""), { [path]: "" }).code, 0);
  assert.equal(run(plugin("")).code, 0);
});

test("a <plugin> inside a state file rejects the plugin (XML_NO_PLUGINS)", () => {
  const path = stateFilePath(STATE, WID, ID);
  const r = run(plugin(""), { [path]: `<muclient><plugin name="x" id="${ID}"/></muclient>` });
  rejected(r, `Error processing plugin state file "${path}"`);
  assert.ok(
    r.warnings.some(
      (w) => w.message === "Plugin not expected here. Use File -> Plugins to load plugins",
    ),
  );
});

test("<world>, <macros>, <colours>, <keypad>, <printing> in a plugin a world loads are fatal", () => {
  for (const tag of ["world", "macros", "colours", "keypad", "printing"]) {
    const files = {
      [P + "p.xml"]: plugin(`<${tag}/>`),
      [W + "w.mcl"]: `<muclient><world id="${WID}"/><include name="p.xml" plugin="y"/></muclient>`,
    };
    const r = loadWorld(W + "w.mcl", { readFile: reader(files) });
    assert.ok(r.ok);
    assert.equal(r.plugins.length, 0, tag);
    assert.equal(r.pluginLoads[0]?.result.code, 30031);
    assert.equal(
      r.pluginLoads[0]?.result.failure?.message,
      `<${tag}> tag cannot be used inside a plugin`,
    );
    assert.ok(r.warnings.some((w) => w.type === "Not loaded" && w.code === "include-error"));
  }
});

// ---- the order around the script -----------------------------------------------------------

test("steps run in MUSHclient's order: state file, items, script, functions, place, install", () => {
  const { host, log } = standInHost({ functions: ["f"] });
  const path = stateFilePath(STATE, WID, ID);
  const r = run(
    plugin(
      '<triggers><trigger match="x" script="f" enabled="y"/></triggers><script>f = 1</script>',
    ),
    { [path]: '<variables><variable name="saved">1</variable></variables>' },
    { scriptHost: host },
  );
  assert.equal(r.code, 0);
  assert.deepEqual(
    r.steps.map((s) => `${s.step}:${s.outcome}`),
    [
      "state-file:done",
      "items:done",
      "script:done",
      "entry-points:done",
      "placed:done",
      "install:done",
    ],
  );
  assert.deepEqual(log, ["open t", "run Plugin: t", "has f", "install", "counts"]);
  assert.equal(r.plugin?.variables[0]?.name, "saved");
});

test("the script engine sees the items already created, the state's variables included", () => {
  const { host, opened } = standInHost();
  const path = stateFilePath(STATE, WID, ID);
  run(
    plugin('<aliases><alias match="a" enabled="y"/></aliases><script>x=1</script>'),
    { [path]: '<variables><variable name="v">1</variable></variables>' },
    { scriptHost: host },
  );
  assert.equal(opened[0]?.aliases.length, 1);
  assert.equal(opened[0]?.variables.length, 1);
  assert.equal(opened[0]?.script, "x=1");
});

test("a plugin with no script and no send-to-script gets no engine", () => {
  const { host, log } = standInHost();
  const r = run(
    plugin('<aliases><alias match="a" enabled="y"/></aliases>'),
    {},
    {
      scriptHost: host,
    },
  );
  assert.equal(r.code, 0);
  assert.deepEqual(log, []);
  assert.deepEqual(
    r.steps.map((s) => s.step + ":" + s.outcome),
    [
      "state-file:skipped",
      "items:done",
      "script:skipped",
      "entry-points:skipped",
      "placed:done",
      "install:skipped",
    ],
  );
});

test("send_to 12 (script) creates the engine even with no script text", () => {
  const { host, log } = standInHost();
  run(
    plugin('<aliases><alias match="a" send_to="12" enabled="y"/></aliases>'),
    {},
    {
      scriptHost: host,
    },
  );
  assert.deepEqual(log.slice(0, 2), ["open t", "run Plugin: t"]);
});

test("an engine that cannot be created rejects the plugin", () => {
  const { host } = standInHost({ noEngine: true });
  rejected(
    run(plugin("<script>x=1</script>"), {}, { scriptHost: host }),
    "Could not initialise script engine",
  );
});

test("a script that fails rejects the plugin: Error parsing script, with the script's message", () => {
  const { host } = standInHost({ run: () => ({ ok: false, message: "oops" }) });
  const r = run(plugin("<script>x=1</script>"), {}, { scriptHost: host });
  rejected(r, "Error parsing script");
  assert.ok(r.warnings.some((w) => w.message === "oops"));
});

test("an item naming a function the script lacks rejects the plugin (FindAllEntryPoints)", () => {
  const { host } = standInHost({ functions: ["here"] });
  const r = run(
    plugin(
      '<triggers><trigger name="tr" match="x" script="missing"/></triggers>' +
        '<aliases><alias match="y" script="here"/></aliases>' +
        '<timers><timer second="5" script="gone"/></timers><script>x=1</script>',
    ),
    {},
    { scriptHost: host },
  );
  rejected(r, "Could not find all required script routines");
  const m = r.warnings.filter((w) => w.code === "entry-point").map((w) => w.message);
  assert.deepEqual(m, [
    'The trigger (tr) subroutine named "missing" could not be found.',
    'The timer subroutine named "gone" could not be found.',
  ]);
});

test("without a script the functions items name are not looked up (no engine, as MUSHclient)", () => {
  const { host } = standInHost({ functions: [] });
  const r = run(
    plugin('<triggers><trigger match="x" script="missing"/></triggers>'),
    {},
    {
      scriptHost: host,
    },
  );
  assert.equal(r.code, 0);
});

test("a failed install callback is reported and the plugin stays loaded", () => {
  const { host } = standInHost({ install: { ok: false, message: "install broke" } });
  const r = run(plugin("<script>x=1</script>"), {}, { scriptHost: host });
  assert.equal(r.code, 0);
  assert.ok(r.plugin);
  assert.equal(r.steps.at(-1)?.outcome, "failed");
  assert.ok(r.warnings.some((w) => w.code === "install-error" && w.message === "install broke"));
});

test("counts are what the script host reports after the script ran, items it added included", () => {
  const { host } = standInHost({ adds: { timers: 2, variables: 1 } });
  const r = run(
    plugin('<timers><timer second="1"/></timers><script>x=1</script>'),
    {},
    {
      scriptHost: host,
    },
  );
  assert.deepEqual(r.counts, { triggers: 0, aliases: 0, timers: 3, variables: 1 });
  assert.equal(r.countsAfterScript, true);
  const plain = run(plugin('<timers><timer second="1"/></timers><script>x=1</script>'));
  assert.deepEqual(plain.counts, { triggers: 0, aliases: 0, timers: 1, variables: 0 });
  assert.equal(plain.countsAfterScript, false);
});

test("a plugin is placed after every plugin of the same or lower sequence", () => {
  const loaded = [
    { id: "a".repeat(24), name: "A", sequence: 10 },
    { id: "b".repeat(24), name: "B", sequence: 5000 },
    { id: "c".repeat(24), name: "C", sequence: 6000 },
  ];
  assert.equal(run(plugin(""), {}, { loadedPlugins: loaded }).position, 2);
  assert.equal(run(plugin("", ' sequence="-5"'), {}, { loadedPlugins: loaded }).position, 0);
  assert.equal(run(plugin("", ' sequence="9999"'), {}, { loadedPlugins: loaded }).position, 3);
});

test("a world's plugins are listed by sequence, then load order", () => {
  const files: Record<string, string> = {
    [P + "a.xml"]: plugin("", ' sequence="200"', "a".repeat(24)),
    [P + "b.xml"]: plugin("", ' sequence="100"', "b".repeat(24)),
    [P + "c.xml"]: plugin("", ' sequence="200"', "c".repeat(24)),
    [W + "w.mcl"]:
      `<muclient><world id="${WID}"/>` +
      '<include name="a.xml" plugin="y"/><include name="b.xml" plugin="y"/><include name="c.xml" plugin="y"/></muclient>',
  };
  const r = loadWorld(W + "w.mcl", { readFile: reader(files) });
  assert.deepEqual(r.world?.plugins, [P + "b.xml", P + "a.xml", P + "c.xml"]);
});

// ---- items: rejections and conversions ------------------------------------------------------

test("each per-item check rejects only that item, with MUSHclient's message", () => {
  const r = run(
    plugin(
      "<triggers>" +
        '<trigger match="a" send_to="9"/>' +
        '<trigger match="b" variable="9bad"/>' +
        '<trigger match="c" lines_to_match="201"/>' +
        '<trigger match="d" other_text_colour="nocolour"/>' +
        '<trigger match="e" custom_colour="18"/>' +
        '<trigger match="f" user="2147483648"/>' +
        '<trigger match="g" user="-2147483648" enabled="y"/>' +
        "</triggers><aliases>" +
        '<alias match="h" send_to="2" speed_walk="y"/>' +
        '<alias match="i" set_variable="y"/>' +
        '<alias match="j" queue="y" send_to="8"/>' +
        "</aliases><timers>" +
        '<timer minute="0"/>' +
        '<timer second="1" note="y" send_to="12"/>' +
        '<timer at_time="y" hour="0" minute="0" second="0"/>' +
        '<timer second="1.5" offset_second="59.99999"/>' +
        "</timers><variables>" +
        '<variable name="has space">x</variable>' +
        "</variables>",
    ),
  );
  assert.equal(r.code, 0);
  const p = r.plugin!;
  assert.deepEqual(
    p.triggers.map((t) => t.match),
    ["g"],
  );
  assert.equal(p.triggers[0]?.user, -2147483648);
  assert.deepEqual(
    p.aliases.map((a) => [a.match, a.send_to]),
    [["j", 8]],
  );
  assert.deepEqual(
    p.timers.map((t) => t.at_time),
    [true],
  );
  assert.equal(p.variables.length, 0);
  assert.deepEqual(
    r.warnings.map((w) => `${w.type}: ${w.message}`),
    [
      "trigger not loaded: Must have variable for 'send to variable'",
      'trigger not loaded: Invalid trigger variable "9bad" ',
      "trigger not loaded: Value '201' too large in numeric attribute named 'lines_to_match'. Range is 0 to 200.",
      "trigger not loaded: Invalid colour code \"nocolour\" for attribute named 'other_text_colour'",
      "trigger not loaded: Value '18' too large in numeric attribute named 'custom_colour'. Range is 0 to 17.",
      "trigger not loaded: Value '2147483648' too large in numeric attribute named 'user'. Range is -2147483648 to 2147483647.",
      "alias not loaded: 'speed_walk' incompatible with 'send_to'",
      "alias not loaded: Must have variable name for 'send to variable'",
      "timer not loaded: Timer for 'every' time cannot have zero interval",
      "timer not loaded: 'note' incompatible with 'send_to'",
      "timer not loaded: Value '59.99999' too large in numeric attribute named 'offset_second'. Range is 0 to 59.9999.",
      'variable not loaded: Invalid variable name "has space" ',
    ],
  );
});

test("a trigger named with send_to 9 and no variable uses its label as the variable", () => {
  const t = run(plugin('<triggers><trigger name="Hp" match="x" send_to="9"/></triggers>')).plugin
    ?.triggers[0];
  assert.equal(t?.variable, "Hp");
});

test("conversions: colours by name or #RRGGBB as COLORREF, style and match bits kept apart", () => {
  const t = run(
    plugin(
      '<triggers><trigger match="x" other_text_colour="red" other_back_colour=" #102030 " ' +
        'custom_colour="17" text_colour="3" back_colour="4" bold="y" italic="Y" match_inverse="1" ' +
        'make_underline="t" sequence="+50"/></triggers>',
    ),
  ).plugin?.triggers[0];
  assert.equal(t?.other_text_colour, 0x0000ff);
  assert.equal(t?.other_back_colour, 0x302010);
  assert.equal(t?.custom_colour, 17);
  assert.equal(t?.text_colour, 3);
  assert.equal(t?.back_colour, 4);
  assert.deepEqual(
    [t?.bold, t?.italic, t?.match_inverse, t?.make_underline, t?.inverse],
    [true, true, true, true, false],
  );
  assert.equal(t?.sequence, 50);
});

test("strings: labels, groups and scripts are trimmed; match and send are not", () => {
  const t = run(
    plugin(
      '<triggers><trigger name=" lab " group=" g " script=" s " match=" m "><send> s </send></trigger></triggers>',
    ),
  ).plugin?.triggers[0];
  assert.deepEqual(
    [t?.name, t?.group, t?.script, t?.match, t?.send],
    ["lab", "g", "s", " m ", " s "],
  );
});

test('<send trim="y"> trims CR, LF, tab and space from both ends', () => {
  const a = run(
    plugin('<aliases><alias match="x"><send trim="y">\n  go  \n</send></alias></aliases>'),
  ).plugin?.aliases[0];
  assert.equal(a?.send, "go");
});

test("a pattern the compiler refuses rejects the item; the options are MUSHclient's", () => {
  const calls: [string, number][] = [];
  const compilePattern = (pattern: Uint8Array, options: number) => {
    const s = String.fromCharCode(...pattern);
    calls.push([s, options]);
    return s.includes("((")
      ? { kind: "error" as const, message: enc("missing )"), offset: 2 }
      : { kind: "ok" as const };
  };
  const r = run(
    plugin(
      '<triggers><trigger match="a*b.c" ignore_case="y" multi_line="y" lines_to_match="2"/>' +
        '<trigger match="((x" regexp="y"/></triggers>' +
        '<aliases><alias match="go *" ignore_case="y"/></aliases>',
    ),
    {},
    { compilePattern, utf8: true },
  );
  assert.deepEqual(calls, [
    ["^a(.*?)b\\.c$", 0x803],
    ["((x", 0x800],
    ["^go (.*?)$", 0x1],
  ]);
  assert.equal(r.plugin?.triggers.length, 1);
  assert.equal(
    r.warnings[0]?.message,
    'Error "Failed: missing ) at offset 2" processing regular expression "((x"',
  );
  assert.equal(r.patternsChecked, true);
});

test('unknown elements in a plugin\'s own file are warnings; an include plugin="y" in a plugin is not loaded', () => {
  const r = run(plugin('<include name="other.xml" plugin="y"/>'), {
    [P + "other.xml"]: plugin(""),
  });
  assert.equal(r.code, 0);
  assert.ok(r.warnings.some((w) => w.message === "Tag not used: <include>"));
});

// ---- includes ----------------------------------------------------------------------------------

test("include names: $PLUGINDIR, $PLUGINSDEFAULTDIR, $PROGRAMDIR, $WORLDDIR and absolute paths", () => {
  const asked: string[] = [];
  const files: Record<string, string> = { [P + "sub\\test.xml"]: "" };
  const inc = (n: string) => `<include name="${n}"/>`;
  files[P + "sub\\test.xml"] = plugin(
    inc("$PLUGINDIR\\a.xml") +
      inc("$PLUGINSDEFAULTDIR\\b.xml") +
      inc("$PROGRAMDIR\\c.xml") +
      inc("$WORLDDIR\\d.xml") +
      inc("D:\\abs.xml") +
      inc("../up.xml") +
      inc("rel.xml"),
  );
  loadPlugin(P + "sub\\test.xml", {
    readFile: (p) => {
      asked.push(p);
      return files[p] !== undefined ? enc(files[p]) : null;
    },
    worldId: WID,
    worldPath: "E:\\games\\my.mcl",
  });
  // The plugin file, then its state file, then each include in order.
  assert.equal(asked[1], stateFilePath(STATE, WID, ID));
  assert.deepEqual(asked.slice(2, 9), [
    P + "sub\\a.xml",
    P + "b.xml",
    "C:\\MUSHclient\\c.xml",
    "E:\\games\\d.xml",
    "D:\\abs.xml",
    "../up.xml",
    P + "rel.xml",
  ]);
});

test("included files load before the file's own items", () => {
  const r = run(plugin('<aliases><alias name="own" match="b"/></aliases><include name="i.xml"/>'), {
    [P + "i.xml"]: '<aliases><alias name="inc" match="a"/></aliases>',
  });
  assert.deepEqual(
    r.plugin?.aliases.map((a) => a.name),
    ["inc", "own"],
  );
});

test("a world's own include is found in the worlds folder; its items are marked as included", () => {
  const files = {
    [W + "common.xml"]: '<triggers><trigger match="w" name="c"/></triggers>',
    [W + "w.mcl"]: `<muclient><world id="${WID}"/><include name="common.xml"/></muclient>`,
  };
  const r = loadWorld(W + "w.mcl", { readFile: reader(files) });
  assert.deepEqual(r.world?.includes, ["common.xml"]);
  assert.equal(r.world?.triggers[0]?.included, true);
  assert.equal(r.world?.triggers[0]?.enabled, true);
});

test("a duplicate label in a plugin loaded by a world replaces the first (XML_OVERWRITE)", () => {
  const files = {
    [P + "p.xml"]: plugin(
      '<aliases><alias name="a" match="1"/><alias name="a" match="2"/></aliases>',
    ),
    [W + "w.mcl"]: `<muclient><world id="${WID}"/><include name="p.xml" plugin="y"/></muclient>`,
  };
  const r = loadWorld(W + "w.mcl", { readFile: reader(files) });
  assert.deepEqual(
    r.plugins[0]?.aliases.map((a) => a.match),
    ["2"],
  );
  const alone = run(
    plugin('<aliases><alias name="a" match="1"/><alias name="a" match="2"/></aliases>'),
  );
  assert.deepEqual(
    alone.plugin?.aliases.map((a) => a.match),
    ["1"],
  );
});

test("a missing plugin of a world is reported (30030) and the world still loads", () => {
  const files = {
    [W + "w.mcl"]: `<muclient><world id="${WID}"/><include name="gone.xml" plugin="y"/></muclient>`,
  };
  const r = loadWorld(W + "w.mcl", { readFile: reader(files) });
  assert.ok(r.ok);
  assert.equal(r.pluginLoads[0]?.result.code, 30030);
  assert.deepEqual(r.world?.plugins, []);
});

// ---- state files ---------------------------------------------------------------------------

test("state file: named <world id>-<plugin id>-state.xml in the state folder", () => {
  assert.equal(stateFilePath(STATE, WID, ID), `${STATE}${WID}-${ID}-state.xml`);
});

test("state variables load first; the file's own variables then replace them, with a warning", () => {
  const path = stateFilePath(STATE, WID, ID);
  const r = run(
    plugin(
      '<variables><variable name="a">file</variable><variable name="b">same</variable></variables>',
    ),
    {
      [path]:
        '<variables><variable name="a">saved</variable><variable name="b">same</variable><variable name="c">only saved</variable></variables>',
    },
  );
  assert.deepEqual(
    r.plugin?.variables.map((v) => [v.name, v.contents]),
    [
      ["c", "only saved"],
      ["a", "file"],
      ["b", "same"],
    ],
  );
  assert.deepEqual(
    r.warnings.map((w) => w.message),
    ["overwriting existing variable contents"],
  );
});

// ---- worlds: options and passwords -----------------------------------------------------------

test("world options: an absent boolean is 0, an absent number keeps its default, an absent string is empty", () => {
  const files = {
    [W + "w.mcl"]:
      `<muclient><world id="${WID.toUpperCase()}" name="My World" wrap_column="100"/></muclient>`,
  };
  const r = loadWorld(W + "w.mcl", { readFile: reader(files) });
  const w = r.world!;
  assert.equal(w.alphaOptions["id"], WID);
  assert.equal(w.alphaOptions["name"], "My World");
  assert.equal(w.numericOptions["wrap_column"], 100);
  assert.equal(w.numericOptions["chat_port"], 4050);
  assert.equal(w.numericOptions["arrows_change_history"], 0);
  assert.equal(w.alphaOptions["script_language"], "");
  assert.equal(w.alphaOptions["new_activity_sound"], "");
});

test('world options under defaults="y" keep every default', () => {
  const files = { [W + "w.mcl"]: `<muclient><world id="${WID}" defaults="y"/></muclient>` };
  const w = loadWorld(W + "w.mcl", { readFile: reader(files) }).world!;
  assert.equal(w.numericOptions["arrows_change_history"], 1);
  assert.equal(w.alphaOptions["script_language"], "lua");
});

test("a world with no id gets a new one, and its plugins' state files use it", () => {
  const asked: string[] = [];
  const files: Record<string, string> = {
    [P + "p.xml"]: plugin(""),
    [W + "w.mcl"]: '<muclient><world name="x"/><include name="p.xml" plugin="y"/></muclient>',
  };
  const r = loadWorld(W + "w.mcl", {
    readFile: (p) => {
      asked.push(p);
      return files[p] !== undefined ? enc(files[p]) : null;
    },
    newWorldId: () => "aaaaaaaaaaaaaaaaaaaaaaaa",
  });
  assert.equal(r.world?.alphaOptions["id"], "aaaaaaaaaaaaaaaaaaaaaaaa");
  assert.ok(asked.includes(stateFilePath(STATE, "aaaaaaaaaaaaaaaaaaaaaaaa", ID)));
});

test("a bad world id is an option error; one bad option does not stop the world", () => {
  const files = {
    [W + "w.mcl"]: '<muclient><world id="xyz" wrap_column="9999" name="n"/></muclient>',
  };
  const r = loadWorld(W + "w.mcl", { readFile: reader(files) });
  assert.ok(r.ok);
  assert.deepEqual(
    r.warnings.map((w) => `${w.type}: ${w.message}`),
    [
      "option 'wrap_column' not set: Value '9999' too large in numeric attribute named 'wrap_column'. Range is 20 to 500.",
      "option 'id' not set: World \"id\" field must be 24 characters long",
    ],
  );
  assert.equal(r.world?.alphaOptions["name"], "n");
});

test("a file that is not MUSHclient XML is not opened as a world", () => {
  const r = loadWorld(W + "w.mcl", {
    readFile: reader({ [W + "w.mcl"]: "hello there, world file" }),
  });
  assert.equal(r.ok, false);
  assert.equal(r.failure?.message, "File does not have a valid MUSHclient XML signature.");
});

test("passwords are dropped, reported by name, and appear nowhere in the result", () => {
  const secret = "hunter2-Zq9";
  const b64 = btoa("other-Secret-77");
  const files = {
    [W + "w.mcl"]:
      `<muclient><world id="${WID}" player="Bob" password="${secret}" proxy_password="${b64}" ` +
      `proxy_password_base64="y"/></muclient>`,
  };
  const r = loadWorld(W + "w.mcl", { readFile: reader(files) });
  assert.ok(r.ok);
  assert.deepEqual(r.droppedPasswords, ["password", "proxy_password"]);
  assert.equal(r.world?.alphaOptions["password"], "");
  assert.equal(r.world?.alphaOptions["proxy_password"], "");
  assert.equal(r.world?.alphaOptions["player"], "Bob");
  const all = JSON.stringify(r);
  for (const s of [secret, b64, "other-Secret-77", "hunter2"]) assert.ok(!all.includes(s), s);
  assert.equal(r.warnings.length, 0);
});

test("a base64 password of a bad length is an option error, and still dropped", () => {
  const files = {
    [W + "w.mcl"]: `<muclient><world id="${WID}" password="abcde" password_base64="y"/></muclient>`,
  };
  const r = loadWorld(W + "w.mcl", { readFile: reader(files) });
  assert.deepEqual(r.droppedPasswords, ["password"]);
  assert.deepEqual(
    r.warnings.map((w) => `${w.type}: ${w.message}`),
    ["option 'password' not set: Not a valid base64 string - incorrect length (not mod 4)."],
  );
  assert.ok(!JSON.stringify(r).includes("abcde"));
});

test("an empty password is not reported as dropped", () => {
  const files = { [W + "w.mcl"]: `<muclient><world id="${WID}" password=""/></muclient>` };
  assert.deepEqual(loadWorld(W + "w.mcl", { readFile: reader(files) }).droppedPasswords, []);
});

test("macros, keypad, colours and printing load as the file gives them", () => {
  const files = {
    [W + "w.mcl"]:
      `<muclient><world id="${WID}"/>` +
      '<macros><macro name="F2" type="send_now"><send>kill</send></macro><macro name="F99" type="x"/></macros>' +
      '<keypad><key name="8"><send>north</send></key></keypad>' +
      '<colours><ansi><normal><colour seq="1" rgb="#000080"/></normal></ansi>' +
      '<custom><colour seq="2" name=" Mine " text="white" back="black"/></custom></colours>' +
      '<printing><ansi><bold><style seq="3" bold="y"/></bold></ansi></printing></muclient>',
  };
  const r = loadWorld(W + "w.mcl", { readFile: reader(files) });
  const w = r.world!;
  assert.deepEqual(w.macros, [{ name: "F2", type: "send_now", send: "kill" }]);
  assert.deepEqual(w.keypad, [{ name: "8", send: "north" }]);
  assert.deepEqual(w.colours.normal, [{ seq: 1, rgb: 0x800000 }]);
  assert.deepEqual(w.colours.custom, [{ seq: 2, name: "Mine", text: 0xffffff, back: 0 }]);
  assert.deepEqual(w.printing.bold, [{ seq: 3, bold: true, italic: false, underline: false }]);
  assert.deepEqual(
    r.warnings.map((x) => x.message),
    ['Macro named "F99" not recognised'],
  );
});
