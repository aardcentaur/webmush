// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The parser's and loader's rules, each on a small file, with the outcome
// MUSHclient 5.07's source gives (the function that decides it is named in
// each test).

import assert from "node:assert/strict";
import { test } from "node:test";
import type { LoaderOptions, PluginLoadResult } from "../../api/loader.ts";
import { loadPlugin, loadWorld } from "./loader.ts";
import { byteStringToBytes, XmlError, XmlParser } from "./parser.ts";
import { luaScriptHost } from "./testing.test.ts";

const ID = "0123456789abcdef01234567";
const P = "C:\\MUSHclient\\worlds\\plugins\\";
const enc = byteStringToBytes;

const plugin = (body: string, head = "", attrs = "") =>
  `<?xml version="1.0"?>\n${head}<muclient>\n<plugin name="t" id="${ID}" language="Lua"${attrs}/>\n${body}\n</muclient>\n`;

/** Loads `text` as the plugin file P\test.xml, with `files` beside it. */
function run(
  text: string,
  files: Record<string, string> = {},
  opts: Partial<LoaderOptions> = {},
): PluginLoadResult {
  const all: Record<string, string> = { [P + "test.xml"]: text, ...files };
  return loadPlugin(P + "test.xml", {
    readFile: (p) => (all[p] !== undefined ? enc(all[p]) : null),
    worldId: ID,
    ...opts,
  });
}

function parse(
  text: string,
): { ok: true; parser: XmlParser } | { ok: false; message: string; line: number; code: string } {
  const p = new XmlParser();
  try {
    p.build(enc(text));
    return { ok: true, parser: p };
  } catch (e) {
    if (!(e instanceof XmlError)) throw e;
    return { ok: false, message: e.message, line: e.line, code: e.code };
  }
}

const content = (text: string): string => {
  const r = parse(text);
  if (!r.ok) throw new Error(r.message);
  return r.parser.root.children[0]?.content ?? "<none>";
};
const codes = (r: PluginLoadResult) => r.warnings.map((w) => w.code);
const loaded = (r: PluginLoadResult) => {
  if (!r.plugin) throw new Error(`did not load: ${r.failure?.message}`);
  return r.plugin;
};

test("an <!ENTITY> in the DOCTYPE expands in attributes and content (ProcessEntity, ReplaceEntities)", () => {
  const r = run(
    plugin(
      '<triggers><trigger enabled="y" match="&m;"><send>&s;</send></trigger></triggers>',
      '<!DOCTYPE muclient [\n <!ENTITY m "hello *" >\n <!ENTITY s "say &amp; &m;" >\n]>\n',
    ),
  );
  const t = loaded(r).triggers[0];
  assert.equal(t?.match, "hello *");
  assert.equal(t?.send, "say & hello *");
});

test("a later <!ENTITY> with the same name replaces the earlier one (CMapStringToString::SetAt)", () => {
  const r = run(
    plugin(
      '<variables><variable name="v">&e;</variable></variables>',
      '<!DOCTYPE muclient [ <!ENTITY e "1"> <!ENTITY e "2"> ]>\n',
    ),
  );
  assert.equal(loaded(r).variables[0]?.contents, "2");
});

test("built-in entities win over a declared one of the same name (Get_XML_Entity)", () => {
  const r = run(
    plugin(
      '<variables><variable name="v">&lt;</variable></variables>',
      '<!DOCTYPE muclient [ <!ENTITY lt "X"> ]>\n',
    ),
  );
  assert.equal(loaded(r).variables[0]?.contents, "<");
});

test("&nbsp; and &#233; give one byte each (0xA0, 0xE9), not UTF-8 (Get_XML_Entity)", () => {
  const r = run(plugin('<variables><variable name="v">&nbsp;&#233;</variable></variables>'));
  assert.equal(loaded(r).variables[0]?.contents, "\xa0\xe9");
});

test("&#x41; is A; &#x141; (three hex digits) and &#X41; (upper-case X) are errors", () => {
  assert.equal(content("<a>&#x41;</a>"), "A");
  assert.equal(content("<a>&#x041;</a>"), "A");
  const b = parse("<a>&#x141;</a>");
  const c = parse("<a>&#X41;</a>");
  assert.ok(!b.ok && b.code === "entity-bad-number");
  assert.ok(!c.ok && c.code === "entity-bad-number");
});

test("&#10; is disallowed: numeric entities must be 9 or 32 to 255", () => {
  const r = parse('<a b="&#10;"/>');
  assert.ok(!r.ok && r.code === "entity-disallowed");
  assert.ok(!parse("<a>&#256;</a>").ok);
  assert.equal(content("<a>&#9;&#32;&#255;</a>"), "\t \xff");
});

test("& inside CDATA is literal; entities outside are replaced (AssembleContent)", () => {
  assert.equal(content("<a>x&amp;<![CDATA[ &amp; < ]]></a>"), "x& &amp; < ");
});

test("every tab becomes a space, CDATA included (BuildStructure)", () => {
  assert.equal(content("<a><![CDATA[\tx\t]]></a>"), " x ");
});

test("in content LF becomes CR LF and CR is dropped (AssembleContent)", () => {
  assert.equal(content("<a>1\r\n2\n3</a>"), "1\r\n2\r\n3");
});

test('"--" inside a comment is an error, reported on its line', () => {
  const r = parse("<a>\n\n<!-- a -- b -->\n</a>");
  assert.ok(!r.ok && r.code === "comment-dashes" && r.line === 3);
  assert.ok(!r.ok && r.message === "Invalid '--' inside comment");
});

test("a duplicate attribute is an error (ProcessAttributes)", () => {
  const r = parse('<a x="1" x="2"/>');
  assert.ok(!r.ok && r.message === "Duplicate attribute name 'x'");
});

test("an unquoted attribute value is an error; single quotes are fine", () => {
  assert.ok(!parse("<a x=1/>").ok);
  assert.ok(parse("<a x='1'/>").ok);
});

test("attribute values may contain < and > but not a line break", () => {
  const a = parse('<a x="<b>"/>');
  assert.ok(a.ok && a.parser.root.children[0]?.attributes.get("x")?.value === "<b>");
  const b = parse('<a x="1\n2"/>');
  assert.ok(!b.ok && b.code === "value-unterminated");
});

test('attributes need no space between them: a="1"b="2"', () => {
  const r = parse('<a x="1"y="2"/>');
  assert.ok(r.ok && r.parser.root.children[0]?.attributes.size === 2);
});

test("names are case-sensitive: <Trigger> inside <triggers> is not a trigger (FindNode)", () => {
  const r = run(plugin('<triggers><Trigger match="x" enabled="y"/></triggers>'));
  assert.equal(loaded(r).triggers.length, 0);
  assert.ok(r.warnings.some((w) => w.message === "Tag not used: <Trigger>"));
});

test("<!doctype> in lower case is an error: only DOCTYPE is recognised (ProcessDeclaration)", () => {
  const r = parse("<!doctype muclient>\n<a/>");
  assert.ok(!r.ok && r.code === "declaration-unknown");
});

test("several root elements are allowed; text at root level is not", () => {
  const a = parse("<a/><b/>");
  assert.ok(a.ok && a.parser.root.children.length === 2);
  const b = parse("<a/>x");
  assert.ok(!b.ok && b.code === "root-content");
});

test('a colon is not a name character, so xmlns:x="..." is an error', () => {
  const r = parse('<a xmlns:x="u"/>');
  assert.ok(!r.ok && r.code === "attr-no-equals");
});

test("a NUL byte ends the document (the buffer is a C string)", () => {
  const r = parse("<a>x\0y</a>");
  assert.ok(!r.ok && r.code === "element-eof");
});

test("only LF counts as a new line: with CR-only line ends every error is on line 1", () => {
  const r = parse('<a>\r\r<b x="1" x="2"/></a>');
  assert.ok(!r.ok && r.line === 1);
});

test("an <!ENTITY> with SYSTEM (external) is an error: only quoted internal values", () => {
  const r = parse('<!DOCTYPE m [ <!ENTITY e SYSTEM "x.ent"> ]><a/>');
  assert.ok(!r.ok && r.code === "value-unquoted");
});

test("<!ELEMENT> and other DTD declarations are errors", () => {
  const r = parse("<!DOCTYPE m [ <!ELEMENT a ANY> ]><a/>");
  assert.ok(!r.ok && r.code === "dtd-unsupported");
});

test("UTF-16LE with a byte-order mark is converted to UTF-8 (BuildStructure)", () => {
  const s = "<a>\u00e9</a>";
  const b = new Uint8Array(2 + s.length * 2);
  b[0] = 0xff;
  b[1] = 0xfe;
  for (let i = 0; i < s.length; i++) {
    b[2 + 2 * i] = s.charCodeAt(i) & 0xff;
    b[3 + 2 * i] = s.charCodeAt(i) >> 8;
  }
  const p = new XmlParser();
  p.build(b);
  assert.equal(p.root.children[0]?.content, "\xc3\xa9");
});

test("UTF-16 big-endian is not recognised and fails", () => {
  const p = new XmlParser();
  assert.throws(
    () => p.build(new Uint8Array([0xfe, 0xff, 0, 60, 0, 97, 0, 47, 0, 62])),
    (e: unknown) => e instanceof XmlError && e.code === "root-content",
  );
});

test("the encoding declaration is read as an attribute and ignored: bytes stay bytes", () => {
  const r = parse('<?xml version="1.0" encoding="UTF-8"?><a>\xe9</a>');
  assert.ok(r.ok && r.parser.root.children[1]?.content === "\xe9");
});

test("a document made only of base64 characters is decoded first (SeeIfBase64)", () => {
  assert.equal(content(btoa("<aa>hello</aa>")), "hello");
});

test("fault kept: an apostrophe in a comment inside content hides text up to the next one", () => {
  assert.equal(content("<a>1<!-- don't -->2'3</a>"), "1");
});

test('fault kept: ">" inside a comment in content leaks the rest of the comment into it', () => {
  assert.equal(content("<a>1<!-- x > y -->2</a>"), "1 y -->2");
});

test("missing trigger attributes are false or zero, not CTrigger's defaults (bUseDefault false)", () => {
  const t = loaded(run(plugin('<triggers><trigger match="x"/></triggers>'))).triggers[0];
  assert.equal(t?.enabled, false);
  assert.equal(t?.sequence, 0);
  assert.equal(t?.ignore_case, false);
  assert.equal(t?.custom_colour, 0);
});

test('defaults="y" keeps the constructor defaults (enabled, sequence 100)', () => {
  const t = loaded(run(plugin('<triggers><trigger match="x" defaults="y"/></triggers>')))
    .triggers[0];
  assert.equal(t?.enabled, true);
  assert.equal(t?.sequence, 100);
});

test("booleans: y/n, yes/no, 1/0/-1, true/false, t/f, empty, any case; others reject the item", () => {
  const r = run(
    plugin(
      '<triggers><trigger name="a" match="x" enabled="Yes"/><trigger name="b" match="y" enabled="maybe"/>' +
        '<trigger name="c" match="z" enabled="-1"/><trigger name="d" match="w" enabled=""/></triggers>',
    ),
  );
  const p = loaded(r);
  assert.deepEqual(
    p.triggers.map((t) => [t.name, t.enabled]),
    [
      ["a", true],
      ["c", true],
      ["d", false],
    ],
  );
  const w = r.warnings.find((x) => x.code === "bad-boolean");
  assert.equal(w?.type, "trigger not loaded");
  assert.equal(w?.message, 'Boolean attribute named "enabled" has unrecognised value "maybe"');
});

test("a bad trigger is skipped with a warning and the plugin still loads (Load_Triggers_XML)", () => {
  const r = run(
    plugin(
      '<triggers><trigger match="" enabled="y"/><trigger match="b" enabled="y" sequence="99999"/>' +
        '<trigger match="c" enabled="y"/></triggers>',
    ),
  );
  assert.equal(r.code, 0);
  assert.equal(loaded(r).triggers.length, 1);
  assert.deepEqual(codes(r), ["item-no-match", "number-range"]);
});

test("a duplicate label rejects the second; identical unlabelled items are dropped silently", () => {
  const r = run(
    plugin(
      '<triggers><trigger name="a" match="x"/><trigger name="A" match="y"/><trigger match="z"/><trigger match="z"/></triggers>',
    ),
  );
  assert.equal(loaded(r).triggers.length, 2);
  assert.deepEqual(codes(r), ["item-duplicate-label"]);
});

test("a label must start with a letter and hold only letters, digits and _ (CheckLabel)", () => {
  const r = run(
    plugin('<aliases><alias name="my alias" match="x"/><alias name="ok_1" match="y"/></aliases>'),
  );
  assert.equal(loaded(r).aliases.length, 1);
  assert.deepEqual(codes(r), ["item-bad-label"]);
});

test("a plugin name with a space rejects the whole file (Load_Plugin_XML: CheckObjectName)", () => {
  const r = run(`<muclient><plugin name="my plugin" id="${ID}"/></muclient>`);
  assert.equal(r.code, 30031);
  assert.equal(r.failure?.code, "plugin-bad-name");
  assert.equal(r.failure?.message, "Plugin name is invalid");
});

test("a plugin id must be 24 hex digits; requires above 5.07 is rejected", () => {
  const a = run('<muclient><plugin name="p" id="123"/></muclient>');
  const b = run(`<muclient><plugin name="p" id="${ID}" requires="5.08"/></muclient>`);
  assert.equal(a.failure?.code, "plugin-bad-id");
  assert.equal(b.failure?.code, "plugin-requires");
  assert.equal(b.failure?.message, "Plugin requires MUSHclient version 5.08 or above");
  // The version is 5.07 with "-pre" after it, and its number is what is compared.
  const c = run(`<muclient><plugin name="p" id="${ID}" requires="5.07"/></muclient>`);
  assert.equal(c.failure, null);
});

test('version="1e-5" is rejected (Get_XML_double never accepts an exponent sign)', () => {
  const r = run(`<muclient><plugin name="p" id="${ID}" version="1e-5"/></muclient>`);
  assert.equal(r.failure?.code, "bad-number");
  assert.equal(r.failure?.message, "Invalid character '-' in numeric attribute named 'version'");
  const ok = run(`<muclient><plugin name="p" id="${ID}" version="1e5"/></muclient>`);
  assert.equal(ok.plugin?.header.version, 100000);
});

test('no <plugin> element: "No plugin found"', () => {
  const r = run("<muclient><triggers/></muclient>");
  assert.equal(r.code, 30031);
  assert.equal(r.failure?.message, "No plugin found");
});

test("an <include> is found in the plugins folder, not the plugin's own; its script comes first", () => {
  const r = run(plugin('<include name="sub\\inc.xml"/>\n<script>B()</script>'), {
    [P + "sub\\inc.xml"]: '<?xml version="1.0"?>\n<script><![CDATA[A()]]></script>',
  });
  assert.equal(loaded(r).script, "A()\r\nB()");
});

test('a missing include is a warning ("Not loaded"); the plugin still loads', () => {
  const r = run(plugin('<include name="nope.xml"/>'));
  assert.equal(r.code, 0);
  const w = r.warnings.find((x) => x.type === "Not loaded");
  assert.equal(w?.code, "file-not-found");
  assert.equal(w?.message, `${P}nope.xml was not found.`);
});

test('an include that does not start with a known tag is "not an XML file" (IsArchiveXML)', () => {
  const r = run(plugin('<include name="x.lua"/>'), {
    [P + "x.lua"]: "-- lua code, not xml at all",
  });
  assert.equal(r.code, 0);
  assert.deepEqual(codes(r), ["include-not-xml"]);
});

test("items in an include file keep the constructor defaults (LOAD_INCLUDE)", () => {
  const r = run(plugin('<include name="i.xml"/>'), {
    [P + "i.xml"]: '<triggers><trigger match="q"/></triggers>',
  });
  const t = loaded(r).triggers[0];
  assert.equal(t?.enabled, true);
  assert.equal(t?.sequence, 100);
  assert.equal(t?.included, true);
});

test("a plugin's include of itself recurses (MUSHclient has no guard there); the loader stops", () => {
  const r = run(plugin('<include name="self.xml"/>'), {
    [P + "self.xml"]: '<include name="self.xml"/>',
  });
  assert.equal(r.code, 0);
  assert.ok(codes(r).includes("include-recursion"));
});

test("<script> with no language is skipped with a warning", () => {
  const r = run(`<muclient><plugin name="p" id="${ID}"/><script>x</script></muclient>`);
  assert.equal(r.code, 0);
  assert.deepEqual(codes(r), ["script-no-language"]);
});

test("several <script> blocks are joined with CR LF, then trimmed", () => {
  const r = run(plugin("<script>\n a=1 </script><script>b=2\n</script>"));
  assert.equal(loaded(r).script, "a=1 \r\nb=2");
});

test("unknown attributes and elements are warnings, not errors (CheckUsed)", () => {
  const r = run(
    plugin('<triggers><trigger match="x" colour_me="red"><frob/></trigger></triggers><gadget/>'),
  );
  assert.equal(r.code, 0);
  const m = r.warnings.map((w) => w.message);
  assert.ok(m.includes('Attribute not used: colour_me="red"'));
  assert.ok(m.includes("Tag not used: <frob>"));
  assert.ok(m.includes("Tag not used: <gadget>"));
});

test("<world> inside a plugin loaded on its own is ignored (not in LoadPlugin's mask)", () => {
  const r = run(plugin('<world name="x"/>'));
  assert.equal(r.code, 0);
  assert.ok(r.warnings.some((w) => w.message === "Tag not used: <world>"));
});

test("a Lua compile error rejects the plugin (CScriptEngine::Parse)", async (t) => {
  const host = await luaScriptHost();
  if (!host) {
    t.test("skipped", () => {});
    console.log("SKIP: the VM module is not built");
    return;
  }
  const a = run(plugin("<script>x = 1\nblah\n</script>"), {}, { scriptHost: host });
  const b = run(plugin("<script>x = 1</script>"), {}, { scriptHost: host });
  assert.equal(a.code, 30031);
  assert.equal(a.failure?.message, "Error parsing script");
  assert.equal(b.code, 0);
});

test("a world: plugin includes load after the world's own items; a world include twice is refused", () => {
  const files: Record<string, string> = {
    [P + "p.xml"]: plugin('<aliases><alias match="a" enabled="y"/></aliases>'),
    "C:\\MUSHclient\\worlds\\common.xml": '<triggers><trigger match="w"/></triggers>',
    "C:\\MUSHclient\\worlds\\w.mcl":
      `<?xml version="1.0"?><muclient><world name="w" id="${ID}" site="example.org" port="4000"/>` +
      '<include name="common.xml"/><include name="common.xml"/><include name="p.xml" plugin="y"/></muclient>',
  };
  const r = loadWorld("C:\\MUSHclient\\worlds\\w.mcl", {
    readFile: (p) => (files[p] !== undefined ? enc(files[p]) : null),
  });
  assert.ok(r.ok);
  assert.equal(r.plugins.length, 1);
  assert.equal(r.world?.triggers.length, 1);
  assert.ok(r.warnings.some((x) => x.code === "include-twice"));
  assert.deepEqual(r.world?.plugins, [P + "p.xml"]);
});
