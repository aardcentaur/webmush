// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The input line's features through the engine's worker, the real VM, core
// and store, with a scripted page and wire: macros read, changed and saved
// as MUSHclient saves them, a "send now" macro's command; text sent to the
// world line by line with its settings, delays, Cancel, a disconnect and
// echo turning off; packet debugging switched from the page, a password
// dumped by its heading alone; `SetInputFont` and the input font; the
// Shift+Tab menu's lists and `ShiftTabCompleteItem`; the time spent
// matching.

import assert from "node:assert/strict";
import { test } from "node:test";
import { PROTOCOL_VERSION } from "../protocol/envelope.ts";
import type { SendProgressEffect, SendSettings } from "../protocol/input.ts";
import type { EngineToPage, PageToEngine } from "../protocol/messages.ts";
import type { NotepadChange } from "../protocol/notepads.ts";
import type { PageState } from "../protocol/startup.ts";
import type { BundleEntry } from "./api/storage.ts";
import { FakeClock, FakeLoop } from "./core/testing.test.ts";
import { FakeWireConnector } from "./net/fake-wire.ts";
import { packBundle } from "./storage/bundle.ts";
import { startStorage } from "./storage/start.ts";
import { loadVmHost } from "./vm-host/host.ts";
import { EngineWorker, type WorkerEdge } from "./worker-engine.ts";
import { macroDescriptions, macroTable } from "./worker-macros.ts";
import { sendSteps } from "./worker-sendtext.ts";
import { SELFTEST_MODULES } from "./worker-selftest.ts";

const V = PROTOCOL_VERSION;
const latin1 = (b: Uint8Array): string => String.fromCharCode(...b);
const bytesOf = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0));

const WORLD = `<?xml version="1.0" encoding="iso-8859-1"?>
<!DOCTYPE muclient>
<muclient>
<world defaults="y" id="abcdefabcdefabcdefabcdef" name="One" site="testmud" port="4000"
 enable_scripts="y" script_language="Lua" script_prefix="/"
 enable_auto_say="y" auto_say_string="say "
 input_font_name="Dina" input_font_height="10" />
<aliases>
<alias name="who_did" enabled="y" match="whodid" send_to="12" sequence="100"><send>Note ("source " .. GetInfo (239))</send></alias>
</aliases>
<triggers>
<trigger name="seen" enabled="y" match="^seen (.*)$" regexp="y" sequence="100"><send></send></trigger>
</triggers>
<macros>
<macro name="F2" type="send_now"><send>score</send></macro>
<macro name="F3" type="replace"><send>tell bob </send></macro>
<macro name="F4" type="send_now"><send>whodid</send></macro>
</macros>
</muclient>
`;

const PAGE: PageState = {
  output: { width: 800, height: 400, columns: 100, rows: 25 },
  font: { family: "monospace", size: 14, charWidth: 8, lineHeight: 16 },
  focused: true,
  colourScheme: "dark",
  devicePixelRatio: 1,
};

function rig() {
  const clock = new FakeClock();
  const loop = new FakeLoop(clock);
  const posted: EngineToPage[] = [];
  const wires = new FakeWireConnector();
  const entries: BundleEntry[] = [
    { path: "worlds", kind: "folder" },
    { path: "worlds\\one.mcl", kind: "file", data: bytesOf(WORLD) },
  ];
  const edge: WorkerEdge = {
    post: (m) => posted.push(m),
    fetchBundle: () => Promise.resolve(packBundle(entries)),
    fetchClient: () => Promise.resolve({ status: 404, body: "" }),
    startStorage: async (options) => await startStorage({ ...options, backend: "memory" }),
    loadHost: (options) => loadVmHost(options),
    connector: () => wires,
    clock,
    loop,
    wait: (i32, index, value) => void Atomics.wait(i32, index, value, 0),
    glyphs: () => undefined,
    modules: SELFTEST_MODULES,
  };
  const worker = new EngineWorker(edge);
  const send = (m: PageToEngine): void => worker.receive(m);
  let id = 0;
  const r = {
    worker,
    posted,
    send,
    wires,
    loop,
    async settle() {
      for (let i = 0; i < 50; i++) {
        await new Promise((done) => setTimeout(done, 1));
        loop.run();
      }
    },
    /** Runs Lua in the open world, from a link on a note line (as `Execute` runs it). */
    async lua(code: string) {
      send({
        version: V,
        kind: "command",
        text: bytesOf(`/${code}`),
        origin: "link",
        noteLine: true,
      });
      await r.settle();
    },
    lines(): string[] {
      const out: string[] = [];
      for (const m of posted) {
        if (m.kind !== "lines") continue;
        for (const c of m.changes) if (c.op === "finish") out.push(latin1(c.line.text));
      }
      return out;
    },
    effects<K extends string>(kind: K) {
      return posted.flatMap((m) =>
        m.kind === "effect" && m.effect.effect === kind ? [m.effect] : [],
      );
    },
    progress(): SendProgressEffect[] {
      return posted.flatMap((m) =>
        m.kind === "effect" && m.effect.effect === "sendProgress" ? [m.effect] : [],
      );
    },
    notepads(): NotepadChange[] {
      return posted.flatMap((m) => (m.kind === "notepad" ? m.changes : []));
    },
    async ask(request: Record<string, unknown>): Promise<Record<string, unknown>> {
      const at = ++id;
      send({ version: V, kind: "request", id: at, request } as unknown as PageToEngine);
      await r.settle();
      const reply = posted.find((m) => m.kind === "reply" && m.id === at);
      assert.ok(reply !== undefined, `no reply to ${String(request["op"])}`);
      return reply as unknown as Record<string, unknown>;
    },
  };
  return r;
}

type Rig = ReturnType<typeof rig>;

async function opened(): Promise<Rig> {
  const r = rig();
  r.send({
    version: V,
    kind: "start",
    stopSignal: null,
    answerWindow: null,
    servedFrom: "http://127.0.0.1:8500/ui/index.html",
    found: { crossOriginIsolated: false, privateFileSystem: false, workers: true },
    page: PAGE,
  });
  await r.settle();
  r.send({ version: V, kind: "openWorld", file: bytesOf("worlds\\one.mcl") });
  await r.settle();
  return r;
}

async function connected(r: Rig) {
  r.send({ version: V, kind: "connect" });
  await r.settle();
  const wire = r.wires.last();
  wire.connect();
  await r.settle();
  return wire;
}

const NO_SETTINGS: SendSettings = {
  preamble: bytesOf(""),
  linePreamble: bytesOf(""),
  linePostamble: bytesOf(""),
  postamble: bytesOf(""),
  commentedSoftcode: false,
  delay: 0,
  perLines: 1,
  echo: false,
};

test("macros: MUSHclient's defaults under the world file's, changed by the page and saved as MUSHclient saves them", async () => {
  const r = await opened();
  const got = await r.ask({ op: "getOptions", owner: null });
  const options = (got["result"] as { options: Record<string, unknown> }).options;
  const text = (k: string) => latin1(options[k] as Uint8Array);
  assert.equal(text("macro:F2"), "score");
  assert.equal(options["macro_type:F2"], 1);
  assert.equal(text("macro:F3"), "tell bob ");
  assert.equal(options["macro_type:F3"], 0);
  assert.equal(text("macro:north"), "north", "a default");
  assert.equal(options["macro_type:look"], 0, "look replaces the command line by default");
  assert.equal(text("macro:F5"), "", "function keys are empty by default");
  assert.equal(options["macro_type:F5"], 1);
  // A refused change changes nothing.
  const bad = await r.ask({ op: "setOptions", owner: null, options: { "macro_type:F5": 7 } });
  assert.equal((bad["error"] as { code: string }).code, "rejected");
  const unknown = await r.ask({
    op: "setOptions",
    owner: null,
    options: { "macro:F13": bytesOf("x") },
  });
  assert.equal((unknown["error"] as { code: string }).code, "rejected");
  const set = await r.ask({
    op: "setOptions",
    owner: null,
    options: { "macro:F5": bytesOf("look"), "macro_type:F5": 2, "macro:north": bytesOf("") },
  });
  const after = (set["result"] as { options: Record<string, unknown> }).options;
  assert.equal(latin1(after["macro:F5"] as Uint8Array), "look");
  assert.equal(after["macro_type:F5"], 2);
  await r.ask({ op: "saveWorld" });
  const read = await r.ask({ op: "readFile", path: bytesOf("worlds\\one.mcl") });
  const file = latin1((read["result"] as { data: Uint8Array }).data);
  const macros = file.slice(file.indexOf("<macros"), file.indexOf("</macros>"));
  // Every macro that sends something, defaults included; an emptied one is left out.
  assert.match(macros, /name="F5"\s+type="insert"/);
  assert.match(macros, /name="up"\s+type="send_now"/);
  assert.match(macros, /name="look"\s+type="replace"/);
  assert.equal(/name="north"/.test(macros), false);
  assert.equal(/name="F6"/.test(macros), false);
});

test("keypad: MUSHclient's defaults, changed by the page, marked changed, saved as MUSHclient saves them and loaded again", async () => {
  const r = await opened();
  const options = async () =>
    (
      (await r.ask({ op: "getOptions", owner: null }))["result"] as {
        options: Record<string, unknown>;
      }
    ).options;
  const text = (o: Record<string, unknown>, k: string) => latin1(o[k] as Uint8Array);
  const before = await options();
  assert.equal(text(before, "keypad:8"), "north");
  assert.equal(text(before, "keypad:Ctrl+8"), "");
  // Refused: an unknown key, a value that is not text; nothing changes.
  for (const bad of [
    { "keypad:Enter": bytesOf("x") },
    { "keypad:8": 1 },
    { "keypad:8": bytesOf("x"), "keypad:Ctrl+Enter": bytesOf("y") },
  ]) {
    const refused = await r.ask({ op: "setOptions", owner: null, options: bad });
    assert.equal((refused["error"] as { code: string }).code, "rejected", JSON.stringify(bad));
  }
  assert.equal(text(await options(), "keypad:8"), "north");
  await r.lua('Note("modified " .. tostring(GetInfo(111)))');
  assert.ok(r.lines().includes("modified false"), JSON.stringify(r.lines()));
  const set = await r.ask({
    op: "setOptions",
    owner: null,
    options: { "keypad:8": bytesOf("run north"), "keypad:Ctrl+8": bytesOf("look north") },
  });
  const after = (set["result"] as { options: Record<string, unknown> }).options;
  assert.equal(text(after, "keypad:8"), "run north");
  assert.equal(text(after, "keypad:Ctrl+8"), "look north");
  assert.equal(text(after, "keypad:9"), "ne");
  await r.lua('Note("modified " .. tostring(GetInfo(111)))');
  assert.ok(r.lines().includes("modified true"), JSON.stringify(r.lines()));
  // A script exporting the keypad sees the change at once.
  await r.lua('Note("export " .. string.gsub(ExportXML(5, "8"), "%s+", " "))');
  assert.ok(
    r.lines().some((l) => /export .*run north/.test(l)),
    JSON.stringify(r.lines()),
  );
  await r.ask({ op: "saveWorld" });
  const read = await r.ask({ op: "readFile", path: bytesOf("worlds\\one.mcl") });
  const file = latin1((read["result"] as { data: Uint8Array }).data);
  const keypad = file.slice(file.indexOf("<keypad"), file.indexOf("</keypad>"));
  // All thirty keys, in MUSHclient's order, the empty ones included.
  assert.equal(keypad.match(/<key /g)?.length, 30);
  assert.match(keypad, /<key name="8" >\s*<send>run north<\/send>/);
  assert.match(keypad, /<key name="Ctrl\+8" >\s*<send>look north<\/send>/);
  assert.match(keypad, /<key name="0" >\s*<send>look<\/send>/);
  assert.ok(keypad.indexOf('name="0"') < keypad.indexOf('name="+"'));
  assert.ok(keypad.indexOf('name="+"') < keypad.indexOf('name="Ctrl+0"'));
  // Closed and opened again: the file's strings.
  r.send({ version: V, kind: "closeWorld" });
  await r.settle();
  r.send({ version: V, kind: "openWorld", file: bytesOf("worlds\\one.mcl") });
  await r.settle();
  const reopened = await options();
  assert.equal(text(reopened, "keypad:8"), "run north");
  assert.equal(text(reopened, "keypad:Ctrl+8"), "look north");
  assert.equal(text(reopened, "keypad:2"), "south");
});

test("macro tables: the order and defaults of MUSHclient's table", () => {
  const table = macroTable([]);
  assert.equal(table.length, 69);
  assert.deepEqual(
    table.slice(0, 3).map((m) => [m.name, m.type, m.send]),
    [
      ["up", 1, "up"],
      ["down", 1, "down"],
      ["north", 1, "north"],
    ],
  );
  const saved = macroDescriptions(macroTable([{ name: "F2", type: "insert", send: "x" }]));
  assert.deepEqual(
    saved.map((m) => m.name),
    [
      "up",
      "down",
      "north",
      "south",
      "east",
      "west",
      "examine",
      "look",
      "page",
      "say",
      "whisper",
      "doing",
      "who",
      "drop",
      "take",
      "F2",
      "logout",
      "quit",
    ],
  );
  assert.equal(saved.find((m) => m.name === "F2")?.type, "insert");
});

test("a send-now macro is a typed line without auto-say, started by a macro", async () => {
  const r = await opened();
  const wire = await connected(r);
  // A typed line goes through auto-say; the macro's does not.
  r.send({ version: V, kind: "command", text: bytesOf("hello"), origin: "typed" });
  r.send({ version: V, kind: "command", text: bytesOf("score"), origin: "macro" });
  await r.settle();
  assert.match(latin1(wire.sentBytes()), /say hello\r\nscore\r\n/);
  r.send({ version: V, kind: "command", text: bytesOf("whodid"), origin: "macro" });
  await r.settle();
  assert.equal(r.lines().at(-1), "source 2", "GetInfo (239) says a macro started it");
});

test("a macro arriving while the MUD has echo off is a secret line: not echoed, not kept", async () => {
  const r = await opened();
  const wire = await connected(r);
  wire.receive(new Uint8Array([...bytesOf("Password: "), 255, 251, 1]));
  await r.settle();
  const before = r.lines().length;
  r.send({ version: V, kind: "command", text: bytesOf("score"), origin: "macro" });
  await r.settle();
  assert.ok(
    !r
      .lines()
      .slice(before)
      .some((l) => l.includes("score")),
    "not echoed",
  );
  await r.lua(`Note ("[" .. table.concat (GetCommandList (0) or {}, ",") .. "]")`);
  assert.equal(r.lines().at(-1), "[]");
});

test("sending text: the preamble, each line wrapped, the postamble; echoed only when asked", async () => {
  const r = await opened();
  const wire = await connected(r);
  const before = r.lines().length;
  r.send({
    version: V,
    kind: "sendToWorld",
    action: {
      op: "start",
      source: "paste",
      text: bytesOf("one\r\ntwo\n\nthree"),
      settings: {
        ...NO_SETTINGS,
        preamble: bytesOf("@begin"),
        linePreamble: bytesOf("<"),
        linePostamble: bytesOf(">"),
        postamble: bytesOf("@end"),
      },
    },
  });
  await r.settle();
  assert.equal(latin1(wire.sentBytes()), "@begin\r\n<one>\r\n<two>\r\n<>\r\n<three>\r\n@end\r\n");
  assert.deepEqual(r.lines().slice(before), [], "no echo");
  const last = r.progress().at(-1);
  assert.deepEqual([last?.state, last?.sent, last?.total], ["done", 4, 4]);
  r.send({
    version: V,
    kind: "sendToWorld",
    action: {
      op: "start",
      source: "file",
      text: bytesOf("shown"),
      settings: { ...NO_SETTINGS, echo: true },
    },
  });
  await r.settle();
  assert.ok(
    r.lines().some((l) => l.includes("shown")),
    "echoed",
  );
});

test("sending text with a delay: waits after every N lines; Cancel half-way still sends the postamble", async () => {
  const r = await opened();
  const wire = await connected(r);
  const text = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n");
  r.send({
    version: V,
    kind: "sendToWorld",
    action: {
      op: "start",
      source: "paste",
      text: bytesOf(text),
      settings: { ...NO_SETTINGS, delay: 1000, perLines: 2, postamble: bytesOf("bye") },
    },
  });
  await r.settle();
  const sent = () =>
    latin1(wire.sentBytes())
      .split("\r\n")
      .filter((l) => l !== "");
  assert.deepEqual(sent(), ["line 1", "line 2"], "two lines, then the wait");
  r.loop.advance(1000);
  await r.settle();
  assert.deepEqual(sent().length, 4);
  r.loop.advance(3000);
  await r.settle();
  assert.equal(sent().length, 10);
  assert.equal(r.progress().at(-1)?.state, "sending");
  r.send({ version: V, kind: "sendToWorld", action: { op: "cancel" } });
  await r.settle();
  r.loop.advance(5000);
  await r.settle();
  assert.deepEqual(sent().slice(-2), ["line 10", "bye"]);
  const last = r.progress().at(-1);
  assert.deepEqual([last?.state, last?.sent, last?.total], ["cancelled", 10, 20]);
});

test("sending text stops when the connection closes or the MUD turns echo off, and is refused when not connected", async () => {
  const r = await opened();
  r.send({
    version: V,
    kind: "sendToWorld",
    action: { op: "start", source: "file", text: bytesOf("a\nb"), settings: NO_SETTINGS },
  });
  await r.settle();
  assert.equal(r.progress().at(-1)?.state, "stopped");
  assert.match(r.progress().at(-1)?.reason ?? "", /not connected/);
  const wire = await connected(r);
  const settings = { ...NO_SETTINGS, delay: 500, perLines: 1 };
  r.send({
    version: V,
    kind: "sendToWorld",
    action: { op: "start", source: "file", text: bytesOf("a\nb\nc"), settings },
  });
  await r.settle();
  wire.receive(new Uint8Array([...bytesOf("Password: "), 255, 251, 1]));
  await r.settle();
  r.loop.advance(2000);
  await r.settle();
  // "a", then only the telnet answer to the MUD's WILL ECHO.
  assert.equal(latin1(wire.sentBytes()), "a\r\n\xff\xfd\x01");
  assert.equal(r.progress().at(-1)?.state, "stopped");
  assert.match(r.progress().at(-1)?.reason ?? "", /echo off/);
  wire.receive(new Uint8Array([255, 252, 1]));
  await r.settle();
  r.send({
    version: V,
    kind: "sendToWorld",
    action: { op: "start", source: "file", text: bytesOf("x\ny\nz"), settings },
  });
  await r.settle();
  wire.closeFromProxy(4000, "mud closed");
  await r.settle();
  r.loop.advance(2000);
  await r.settle();
  assert.equal(r.progress().at(-1)?.state, "stopped");
  assert.match(r.progress().at(-1)?.reason ?? "", /not connected/);
});

test("commented softcode: blank lines and comments dropped, lines joined until a dash", () => {
  const steps = (s: string) =>
    sendSteps(bytesOf(s), {
      linePreamble: "",
      linePostamble: "",
      commentedSoftcode: true,
    }).steps.map((x) => x.line);
  assert.deepEqual(steps("&cmd me=$go:  @@ a comment\n   @pemit %#=gone\n-\n\n&two me=x\n"), [
    // Spaces before "@@" stay: MUSHclient trims each line's start only.
    "&cmd me=$go:  @pemit %#=gone",
    "&two me=x",
  ]);
  assert.deepEqual(steps("# hash comments\n&a me=1\n# more\n  b\n-\n"), ["&a me=1b", ""]);
});

test("packet debugging switched from the page dumps to the notepad; a password by its heading alone", async () => {
  const r = await opened();
  const wire = await connected(r);
  r.send({ version: V, kind: "debugPackets", on: true });
  await r.settle();
  wire.receive("hello world\r\n");
  r.send({ version: V, kind: "command", text: bytesOf("s3cret"), origin: "typed", secret: true });
  await r.settle();
  const text = r
    .notepads()
    .flatMap((c) => (c.op === "create" || c.op === "append" ? [latin1(c.text)] : []))
    .join("");
  assert.match(text, /Incoming/);
  assert.match(text, /hello world/);
  assert.match(text, /Sent/);
  assert.equal(/s3cret/.test(text), false);
  assert.equal(/73 33 63 72 65 74/i.test(text), false, "nor its bytes in hexadecimal");
  r.send({ version: V, kind: "debugPackets", on: false });
  await r.settle();
  const count = r.notepads().length;
  wire.receive("later\r\n");
  await r.settle();
  assert.equal(r.notepads().length, count, "nothing dumped once off");
});

test("SetInputFont: drawn in place of the options until an input font option is set; its file is answered", async () => {
  const r = await opened();
  const fonts = () =>
    r
      .effects("inputFont")
      .map((e) =>
        e.effect === "inputFont" ? [latin1(e.name), e.points, e.weight, e.italic] : null,
      );
  assert.deepEqual(fonts().at(-1), ["Dina", 10, 0, false], "the world's, once it has loaded");
  const told = fonts().length;
  await r.lua(`SetInputFont ("Courier New", 0, 700, 1)`);
  await r.lua(`SetInputFont ("Courier New", 0, 700, 1)`);
  assert.deepEqual(fonts().slice(told), [["Courier New", 10, 700, true]], "told once");
  await r.lua(`Note (GetAlphaOption ("input_font_name"))`);
  assert.equal(r.lines().at(-1), "Dina", "the options keep the old font");
  await r.lua(`SetOption ("input_font_height", 14)`);
  assert.deepEqual(fonts().at(-1), ["Dina", 14, 0, false]);
  // The page lacks the input font: the engine answers for it as for the output font.
  r.send({ version: V, kind: "fontWanted", family: bytesOf("Dina"), bold: false, italic: false });
  await r.settle();
  const answer = r.posted.find((m) => m.kind === "fontFile");
  assert.ok(answer?.kind === "fontFile" && answer.answer.kind === "none");
});

test("the Shift+Tab menu: world functions with arguments, a new state's Lua names, added names", async () => {
  const r = await opened();
  const menu = async () =>
    (await r.ask({ op: "functionMenu" }))["result"] as {
      functions: { name: string; args: string }[];
      lua: { functions: string[]; tables: string[] } | null;
      extra: Uint8Array[];
    };
  const first = await menu();
  assert.deepEqual(
    first.functions.find((f) => f.name === "ImportXML"),
    {
      name: "ImportXML",
      args: "( XML )",
    },
  );
  for (const [name, args] of [
    ["BufferedRepaint", "( [ MinInterval ] )"],
    ["GetCommandCursorLine", "( )"],
    ["GetCommandCursorPosition", "( )"],
    ["GetCommandLineStarts", "( )"],
    ["GetCommandWindowDesiredHeight", "( CurrentHeight )"],
    ["RestoreAccelerator", "( Key )"],
    ["SetBufferedRepaintPaused", "( Paused )"],
    ["SetCommandWindowAutoResizeSuppressed", "( Suppressed )"],
    ["SetCommandWindowWidth", "( Width )"],
  ] as const) {
    assert.deepEqual(
      first.functions.find((f) => f.name === name),
      { name, args },
    );
  }
  assert.ok(first.lua !== null);
  for (const n of ["print", "pairs", "string.format", "table.insert", "math.floor"]) {
    assert.ok(first.lua.functions.includes(n), n);
  }
  assert.ok(!first.lua.functions.includes("newproxy"));
  assert.ok(first.lua.tables.includes("sendto.world"), "constant tables' entries");
  assert.deepEqual(first.extra, []);
  // A function the world's script defines is not offered: the names are a new state's.
  await r.lua(`function my_own_thing () end`);
  assert.ok(!(await menu()).lua!.functions.includes("my_own_thing"));
  await r.lua(
    `Note (ShiftTabCompleteItem ("zebra") .. " " .. ShiftTabCompleteItem ("apple.pie") .. " " ..
      ShiftTabCompleteItem ("9lives") .. " " .. ShiftTabCompleteItem ("") .. " " ..
      ShiftTabCompleteItem (string.rep ("x", 31)) .. " " .. ShiftTabCompleteItem ("zebra"))`,
  );
  assert.equal(r.lines().at(-1), "0 0 30046 30046 30046 0");
  assert.deepEqual((await menu()).extra.map(latin1), ["apple.pie", "zebra"]);
  await r.lua(`ShiftTabCompleteItem ("<nofunctions>")`);
  const none = await menu();
  assert.deepEqual(
    [none.functions.length, none.lua?.functions.length, none.extra.length],
    [0, 0, 2],
  );
  await r.lua(`ShiftTabCompleteItem ("<functions>") ShiftTabCompleteItem ("<clear>")`);
  const back = await menu();
  assert.equal(back.functions.length, 427);
  assert.deepEqual(back.extra, []);
});

test("time spent matching: GetTriggerInfo 37 and GetAliasInfo 30 in seconds", async () => {
  const r = await opened();
  await r.lua(`Simulate ("seen it\\r\\n")`);
  await r.lua(
    `local t, a = GetTriggerInfo ("seen", 37), GetAliasInfo ("who_did", 30)
     Note (type (t) .. " " .. type (a) .. " " .. tostring (t >= 0 and t < 1) .. " " ..
       type (GetPluginTriggerInfo ("", "seen", 37)))`,
  );
  assert.equal(r.lines().at(-1), "number number true number");
});
