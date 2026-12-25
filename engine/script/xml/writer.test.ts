// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Saving: world files and plugin state files in MUSHclient's XML, and the
// round trip (load, save, load gives the same description).

import assert from "node:assert/strict";
import { test } from "node:test";
import type { PluginDescription, WorldDescription } from "../../api/loader.ts";
import { isArchiveXML, loadColours, loadPlugin, loadWorld, stateFilePath } from "./loader.ts";
import { bytesToByteString, byteStringToBytes } from "./parser.ts";
import { colourToName, saveColours, saveState, saveWorld } from "./writer.ts";
import { findCaseless, path, readFileOrNull, ROOT } from "./node-support.test.ts";

const WID = "fedcba9876543210fedcba98";
const ID = "0123456789abcdef01234567";
const P = "C:\\MUSHclient\\worlds\\plugins\\";
const W = "C:\\MUSHclient\\worlds\\";
const enc = byteStringToBytes;

function reader(files: Record<string, string | Uint8Array>) {
  return (p: string) => {
    const f = files[p];
    return f === undefined ? null : typeof f === "string" ? enc(f) : f;
  };
}

function load(files: Record<string, string | Uint8Array>, name = W + "w.mcl") {
  const r = loadWorld(name, { readFile: reader(files), newWorldId: () => "1".repeat(24) });
  assert.ok(r.ok, r.failure?.message);
  return r;
}

/** What a save keeps: everything but temporary items, which MUSHclient never saves. */
function withoutTemporary(w: WorldDescription): WorldDescription {
  return {
    ...w,
    triggers: w.triggers.filter((t) => !t.temporary),
    aliases: w.aliases.filter((a) => !a.temporary),
    timers: w.timers.filter((t) => !t.temporary),
  };
}

/** Load, save, load again; the two descriptions must be equal (temporary
 * items aside). */
function roundTrip(files: Record<string, string | Uint8Array>): {
  world: WorldDescription;
  text: string;
} {
  const first = load(files);
  const saved = saveWorld(first.world!, { now: new Date(2026, 11, 8, 15, 4, 5) });
  const second = load({ ...files, [W + "w.mcl"]: saved });
  assert.deepEqual(second.world, withoutTemporary(first.world!));
  assert.deepEqual(second.plugins, first.plugins);
  assert.deepEqual(
    second.warnings,
    first.warnings.filter((w) => w.file !== W + "w.mcl"),
  );
  return { world: first.world!, text: bytesToByteString(saved) };
}

const RICH = `<?xml version="1.0" encoding="iso-8859-1"?>
<!DOCTYPE muclient [ <!ENTITY hp "&lt;hp&gt;"> ]>
<muclient>
<include name="common.xml"/>
<world id="${WID}" name="Test &amp; World" site="mud.example.org" port="4000"
  player="Hero" password="never-kept" wrap_column="100" chat_port="0" utf_8="y"
  output_font_name="Courier New" mapping_failure="  Alas  " custom_16_is_default_colour="n"
  log_line_preamble_output=" &#9;> " >
  <notes>line one
line &amp; two	with tab</notes>
</world>
<triggers>
  <trigger match="^You have (\\d+) &hp;$" regexp="y" name="HP" enabled="y" sequence="50"
   send_to="12" script="on_hp" other_text_colour="#123456" custom_colour="17" text_colour="2"
   match_text_colour="y" bold="y" make_italic="y" user="-7" group="g&#9;1" lines_to_match="3"
   multi_line="y" sound="ding.wav" keep_evaluating="y">
  <send>Note("%1")
SetVariable("hp", "%1")</send>
  </trigger>
  <trigger match="* tells you '*'" enabled="y" omit_from_output="y" temporary="y"/>
  <trigger match="plain" />
</triggers>
<aliases>
  <alias match="go *" enabled="y" send_to="11" name="Go" ignore_case="y" echo_alias="y"
   omit_from_command_history="y" menu="y" variable="target"><send>%1</send></alias>
  <alias match="^k (.*)$" regexp="y" set_variable="y" variable="victim" user="2147483647"/>
</aliases>
<timers>
  <timer name="Tick" second="1.25" enabled="y" send_to="2" active_closed="y" offset_second="0.5"><send>tick</send></timer>
  <timer at_time="y" hour="23" minute="59" second="0" script="midnight" one_shot="y"/>
  <timer minute="5" second="0.001" omit_from_log="y"/>
</timers>
<macros><macro name="F2" type="send_now"><send>score</send></macro></macros>
<variables>
  <variable name="Target">orc &amp; goblin</variable>
  <variable name="multi">a
b	c &lt;d&gt; ]]&gt;</variable>
  <variable name="hi">\xe9\xff</variable>
</variables>
<colours><ansi><normal><colour seq="1" rgb="black"/><colour seq="2" rgb="#800000"/></normal>
<bold><colour seq="8" rgb="white" defaults="y"/></bold></ansi>
<custom><colour seq="1" name="Mine" text="cyan" back="#010203"/><colour seq="16" text="red" defaults="y"/></custom></colours>
<keypad><key name="8"><send>north</send></key><key name="Ctrl+5"><send>look</send></key></keypad>
<printing><ansi><normal><style seq="1" bold="y" underline="y"/></normal><bold><style seq="2" italic="y" defaults="y"/></bold></ansi></printing>
<include name="p.xml" plugin="y"/>
</muclient>
`;

const PLUGIN = `<?xml version="1.0"?>
<muclient><plugin name="p" id="${ID}" language="Lua" save_state="y"/>
<aliases><alias match="ping" enabled="y"><send>pong</send></alias></aliases>
<variables><variable name="pv">1</variable></variables>
<script>x = 1</script></muclient>`;

const COMMON = `<triggers><trigger match="from include" name="inc"/></triggers>
<variables><variable name="incvar">1</variable></variables>`;

test("round trip: a world file loaded, saved and loaded again gives the same description", () => {
  const { world, text } = roundTrip({
    [W + "w.mcl"]: RICH,
    [W + "common.xml"]: COMMON,
    [P + "p.xml"]: PLUGIN,
  });
  // What the file had came through.
  assert.equal(world.triggers.length, 4);
  assert.equal(world.triggers[0]?.match, "from include");
  assert.equal(world.triggers[1]?.match, "^You have (\\d+) <hp>$");
  assert.equal(world.alphaOptions["notes"], "line one\r\nline & two with tab");
  assert.equal(world.alphaOptions["log_line_preamble_output"], " \t> ");
  assert.equal(world.numericOptions["chat_port"], 0);
  assert.equal(world.timers[0]?.second, 1.25);
  assert.equal(world.timers[2]?.second, 0.001);
  assert.equal(world.variables[3]?.contents, "\xe9\xff");
  assert.deepEqual(world.plugins, [P + "p.xml"]);
  // What the saved file holds and leaves out.
  assert.ok(text.includes('<include name="common.xml" />'));
  assert.ok(text.includes('<include name="p.xml" plugin="y" />'));
  assert.ok(!text.includes("from include"), "items of an included file are not saved");
  assert.ok(!text.includes("tells you"), "temporary items are not saved");
  assert.ok(!text.includes("never-kept"));
  assert.ok(!/password/.test(text));
  assert.ok(text.includes('   date_saved="2026-12-08 15:04:05"'));
  assert.ok(text.includes("<!-- Saved on Tuesday, December 08, 2026, 3:04 PM -->"));
  assert.ok(text.includes('group="g&#9;1"'));
  assert.ok(text.includes('   chat_port="0"'));
});

test("round trip of a saved file is stable: saving the reloaded world gives the same bytes", () => {
  const files = { [W + "w.mcl"]: RICH, [W + "common.xml"]: COMMON, [P + "p.xml"]: PLUGIN };
  const a = saveWorld(load(files).world!);
  const b = saveWorld(load({ ...files, [W + "w.mcl"]: a }).world!);
  assert.equal(bytesToByteString(b), bytesToByteString(a));
});

test("the saved file is MUSHclient's layout: prolog, <world>, sections with version and date", () => {
  const w = load({
    [W + "w.mcl"]:
      `<muclient><world id="${WID}" name="n"/>` +
      '<triggers><trigger match="x" enabled="y" sequence="100"><send>hi</send></trigger></triggers></muclient>',
  }).world!;
  const text = bytesToByteString(saveWorld(w));
  assert.ok(
    text.startsWith(
      '<?xml version="1.0" encoding="iso-8859-1"?>\r\n<!DOCTYPE muclient>\r\n' +
        "<!-- MuClient version 5.07-pre -->\r\n<muclient>\r\n<world\r\n" +
        '   muclient_version="5.07-pre"\r\n   world_file_version="15"\r\n\r\n',
    ),
  );
  assert.ok(
    text.includes(
      '\r\n<!-- triggers -->\r\n\r\n<triggers\r\n   muclient_version="5.07-pre"\r\n   world_file_version="15"\r\n  >\r\n' +
        '  <trigger\r\n   enabled="y"\r\n   match="x"\r\n   sequence="100"\r\n  >\r\n  <send>hi</send>\r\n  </trigger>\r\n</triggers>\r\n',
    ),
  );
  assert.ok(text.endsWith("</muclient>\r\n"));
  assert.ok(isArchiveXML(byteStringToBytes(text)));
});

test('omit_date_from_save_files="y" writes no dates even when a time is given', () => {
  const w = load({
    [W + "w.mcl"]: `<muclient><world id="${WID}" omit_date_from_save_files="y"/></muclient>`,
  }).world!;
  const text = bytesToByteString(saveWorld(w, { now: new Date() }));
  assert.ok(!text.includes("date_saved"));
  assert.ok(!text.includes("Saved on"));
});

test("a password is never written, even if a description holds one", () => {
  const w = load({ [W + "w.mcl"]: `<muclient><world id="${WID}"/></muclient>` }).world!;
  const leaky: WorldDescription = {
    ...w,
    alphaOptions: { ...w.alphaOptions, password: "s3cret", proxy_password: "p4ss" },
  };
  const text = bytesToByteString(saveWorld(leaky));
  assert.ok(!text.includes("s3cret") && !text.includes("p4ss") && !text.includes("password"));
});

test("colour names: a named colour by its name, others as #RRGGBB", () => {
  assert.equal(colourToName(0x0000ff), "red");
  assert.equal(colourToName(0x302010), "#102030");
});

test("state file: MUSHclient's layout, and the plugin reads its variables back from it", () => {
  const vars = [
    { name: "Count", contents: "3" },
    { name: "list", contents: "a\r\nb & <c>\t" },
  ];
  const bytes = saveState({ name: "p", variables: vars }, "My -- World", {
    now: new Date(2026, 0, 2, 3, 4, 5),
  });
  const text = bytesToByteString(bytes);
  assert.ok(
    text.includes('\r\n<!-- Plugin state saved. Plugin: "p". World: "My - World". -->\r\n\r\n'),
  );
  assert.ok(text.includes('<variable name="list">a\r\nb &amp; &lt;c&gt;&#9;</variable>'));
  assert.ok(text.includes("<!-- Saved on Friday, January 02, 2026, 3:04 AM -->"));
  const r = loadPlugin(P + "p.xml", {
    readFile: reader({ [P + "p.xml"]: PLUGIN, [stateFilePath(P + "state\\", WID, ID)]: bytes }),
    worldId: WID,
  });
  assert.equal(r.code, 0);
  assert.deepEqual(r.plugin?.variables, [...vars, { name: "pv", contents: "1" }]);
});

test("the items of every stock MUSHclient plugin survive a world save and load", () => {
  const dir = path.join(ROOT, "external/mushclient-fiendish/plugins");
  const names = ["chat.xml", "Text_To_Speech.xml", "random_socials.xml", "msp.xml", "scan.xml"];
  if (findCaseless(dir, "chat.xml") === null) {
    console.log("SKIP: external/mushclient-fiendish is not on this machine");
    return;
  }
  for (const name of names) {
    const r = loadPlugin(P + name, {
      readFile: (p) => {
        const f = p.toLowerCase().startsWith(P.toLowerCase())
          ? findCaseless(dir, p.slice(P.length))
          : null;
        return f ? readFileOrNull(f) : null;
      },
      worldId: WID,
    });
    const p: PluginDescription = r.plugin!;
    const empty = load({ [W + "w.mcl"]: `<muclient><world id="${WID}"/></muclient>` }).world!;
    const w: WorldDescription = {
      ...empty,
      triggers: p.triggers.map((t) => ({ ...t, included: false })),
      aliases: p.aliases.map((a) => ({ ...a, included: false })),
      timers: p.timers.map((t) => ({ ...t, included: false })),
      variables: p.variables,
    };
    const again = load({ [W + "w.mcl"]: saveWorld(w) }).world!;
    assert.deepEqual(
      again.triggers,
      w.triggers.filter((t) => !t.temporary),
      name,
    );
    assert.deepEqual(
      again.aliases,
      w.aliases.filter((a) => !a.temporary),
      name,
    );
    assert.deepEqual(
      again.timers,
      w.timers.filter((t) => !t.temporary),
      name,
    );
    assert.deepEqual(again.variables, w.variables, name);
  }
});

// ---- colours files ----------------------------------------------------------------------------

/** Every colour of a world, as a colours file holds them. */
function allColours(): WorldDescription["colours"] {
  return {
    normal: Array.from({ length: 8 }, (_, i) => ({ seq: i + 1, rgb: 0x010203 * (i + 1) })),
    bold: Array.from({ length: 8 }, (_, i) => ({ seq: i + 1, rgb: 0x0000ff - i })),
    custom: Array.from({ length: 16 }, (_, i) => ({
      seq: i + 1,
      name: i === 2 ? 'Shout & "loud"' : `Custom${i + 1}`,
      text: 0xffffff - i,
      back: i * 0x10,
    })),
  };
}

/**
 * The colours file MUSHclient's own writer makes for `c` (Save_Set for
 * colours: Save_World_XML with XML_COLOURS, no date), line for line from its
 * source, with its two author comment lines.
 */
function mushclientColoursFile(c: WorldDescription["colours"]): string {
  const NL = "\r\n";
  const esc = (v: string) =>
    v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  let s = `<?xml version="1.0" encoding="iso-8859-1"?>${NL}<!DOCTYPE muclient>${NL}`;
  s += `<!-- MuClient version 5.07-pre -->${NL}`;
  s += `<!-- Written by Nick Gammon -->${NL}<!-- Home Page: http://www.mushclient.com/ -->${NL}`;
  s += `<muclient>${NL}`;
  s += `${NL}<!-- colours -->${NL}${NL}<colours${NL}`;
  s += `   muclient_version="5.07-pre"${NL}   world_file_version="15"${NL}  >${NL}`;
  s += `${NL}<ansi>${NL}${NL} <normal>${NL}`;
  for (const x of c.normal) s += `   <colour seq="${x.seq}" rgb="${colourToName(x.rgb!)}" />${NL}`;
  s += `${NL} </normal>${NL}${NL} <bold>${NL}`;
  for (const x of c.bold) s += `   <colour seq="${x.seq}" rgb="${colourToName(x.rgb!)}" />${NL}`;
  s += `${NL} </bold>${NL}${NL}</ansi>${NL}${NL}<custom>${NL}`;
  for (const x of c.custom) {
    s +=
      `  <colour seq="${x.seq}" name="${esc(x.name!)}" text="${colourToName(x.text!)}" ` +
      `back="${colourToName(x.back!)}" />${NL}`;
  }
  s += `${NL}</custom>${NL}</colours>${NL}</muclient>${NL}`;
  return s;
}

const AUTHOR_LINES =
  "<!-- Written by Nick Gammon -->\r\n<!-- Home Page: http://www.mushclient.com/ -->\r\n";

test("a colours file is MUSHclient's: its prolog and <colours> alone, line for line", () => {
  const c = allColours();
  const written = bytesToByteString(saveColours(c));
  assert.equal(written, mushclientColoursFile(c).replace(AUTHOR_LINES, ""));
  assert.ok(isArchiveXML(saveColours(c)));
});

test("a colours file round trip: what is written is read back exactly", () => {
  const c = allColours();
  const r = loadColours(W + "c.mcc", { readFile: reader({ [W + "c.mcc"]: saveColours(c) }) });
  assert.equal(r.outcome, "ok");
  assert.deepEqual(r.colours, c);
  assert.equal(r.count, 32);
  assert.deepEqual(r.warnings, []);
});

test("a colours file as MUSHclient writes it loads: names, #RRGGBB, entities, its comments", () => {
  const c = allColours();
  const file = mushclientColoursFile(c)
    .replace(
      "<!-- MuClient version 5.07-pre -->",
      "<!-- Saved on Saturday, December 13, 2026, 3:04 PM -->\r\n<!-- MuClient version 5.07-pre -->",
    )
    .replace(
      'world_file_version="15"\r\n',
      'world_file_version="15"\r\n   date_saved="2026-12-13 15:04:05"\r\n',
    );
  assert.match(file, /rgb="red"|rgb="#/);
  assert.match(file, /name="Shout &amp; &quot;loud&quot;"/);
  const r = loadColours(W + "c.mcc", { readFile: reader({ [W + "c.mcc"]: file }) });
  assert.equal(r.outcome, "ok");
  assert.deepEqual(r.colours, c);
  assert.deepEqual(r.warnings, []);
});

test("a colours file takes only <colours>: a world file's other sections are reported, not loaded", () => {
  const world = `<?xml version="1.0"?>
<muclient>
<world name="W" site="x" port="4000"/>
<triggers><trigger match="x" enabled="y"/></triggers>
<colours><ansi><normal><colour seq="2" rgb="#102030"/></normal></ansi></colours>
</muclient>
`;
  const r = loadColours(W + "w.mcl", { readFile: reader({ [W + "w.mcl"]: world }) });
  assert.equal(r.outcome, "ok");
  assert.deepEqual(r.colours, { normal: [{ seq: 2, rgb: 0x302010 }], bold: [], custom: [] });
  assert.deepEqual(
    r.warnings.map((w) => w.message),
    ["Tag not used: <world>", "Tag not used: <triggers>"],
  );
});

test("a colours file entry under defaults keeps the fields it leaves out", () => {
  const file = `<colours><custom><colour seq="4" defaults="y" text="red"/></custom></colours>`;
  const r = loadColours(W + "c.mcc", { readFile: reader({ [W + "c.mcc"]: file }) });
  assert.equal(r.outcome, "ok");
  assert.deepEqual(r.colours.custom, [{ seq: 4, text: 0x0000ff }]);
});

test("a colours file that cannot be read, is not MUSHclient XML, or does not parse", () => {
  const files = {
    [W + "t.txt"]: "just some text, long enough to look",
    [W + "b.mcc"]: "<colours><ansi>",
  };
  const read = (name: string) => loadColours(W + name, { readFile: reader(files) });
  assert.equal(read("none.mcc").outcome, "unreadable");
  assert.equal(read("t.txt").outcome, "not-xml");
  const bad = read("b.mcc");
  assert.equal(bad.outcome, "failed");
  assert.equal(bad.warnings.at(-1)?.type, "Cannot load");
});
