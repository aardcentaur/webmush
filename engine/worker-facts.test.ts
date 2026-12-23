// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The main window's facts and the page's changes through the worker: each
// `GetInfo` selector answered from a scripted page state, and the plugin
// callbacks for the focus, the command window, the output's selection and
// the output's size, each called once per change with MUSHclient's
// arguments (none). Also the word under a Ctrl+click and the titles.

import assert from "node:assert/strict";
import { test } from "node:test";
import { PROTOCOL_VERSION } from "../protocol/envelope.ts";
import type { EngineToPage, PageToEngine } from "../protocol/messages.ts";
import type { PageState } from "../protocol/startup.ts";
import type { BundleEntry, StorageStartResult } from "./api/storage.ts";
import type { OutputBufferView } from "./api/core.ts";
import { FakeClock, FakeLoop } from "./core/testing.test.ts";
import { tinyFixedFon } from "./miniwin/fon-build.test.ts";
import { E, Miniwindows } from "./miniwin/engine.ts";
import { FakeWireConnector } from "./net/fake-wire.ts";
import { packBundle } from "./storage/bundle.ts";
import { startStorage } from "./storage/start.ts";
import { loadVmHost } from "./vm-host/host.ts";
import { EngineWorker, type WorkerEdge } from "./worker-engine.ts";
import { wordAt } from "./worker-facts.ts";
import { SELFTEST_MODULES } from "./worker-selftest.ts";

const V = PROTOCOL_VERSION;
const enc = new TextEncoder();
const latin1 = (b: Uint8Array): string => String.fromCharCode(...b);

const WORLD = `<?xml version="1.0" encoding="iso-8859-1"?>
<!DOCTYPE muclient>
<muclient>
<world defaults="y" id="abcdefabcdefabcdefabcdef" name="Facts" site="testmud" port="4000"
 enable_scripts="y" script_language="Lua" script_prefix="/"
 on_world_get_focus="world_got" on_world_lose_focus="world_lost" />
<include name="watch.xml" plugin="y" />
</muclient>
`;

/** An invented plugin that notes each callback it is given, with its arguments' count. */
const WATCH = `<?xml version="1.0" encoding="iso-8859-1"?>
<!DOCTYPE muclient>
<muclient>
<plugin name="Watch" author="t" id="feedfacefeedfacefeedface" language="Lua" purpose="t"
 save_state="n" requires="4.00" version="1.0" sequence="5000">
</plugin>
<script><![CDATA[
function OnPluginGetFocus (...) Note ("cb get focus " .. select ("#", ...) .. " " .. tostring (GetInfo (113))) end
function OnPluginLoseFocus (...) Note ("cb lose focus " .. select ("#", ...) .. " " .. tostring (GetInfo (113))) end
function OnPluginCommandChanged (...) Note ("cb command " .. select ("#", ...) .. " [" .. GetCommand () .. "]") end
function OnPluginCommandSelectionChanged (...)
  Note ("cb caret " .. select ("#", ...) .. " " .. GetCommandCursorPosition () .. " " .. GetInfo (236)
    .. " " .. GetInfo (237))
end
function OnPluginSelectionChanged (...)
  Note ("cb selection " .. select ("#", ...) .. " " .. GetSelectionStartLine () .. ":" .. GetSelectionStartColumn ()
    .. "-" .. GetSelectionEndLine () .. ":" .. GetSelectionEndColumn ())
end
function OnPluginWorldOutputResized (...)
  Note ("cb resized " .. select ("#", ...) .. " " .. GetInfo (281) .. "x" .. GetInfo (280))
end
]]></script>
</muclient>
`;

const PAGE: PageState = {
  output: { width: 800, height: 400, columns: 100, rows: 25 },
  font: { family: "monospace", size: 14, charWidth: 8, lineHeight: 16 },
  focused: true,
  colourScheme: "dark",
  devicePixelRatio: 1,
};

const FULL: PageState = {
  ...PAGE,
  frame: { width: 800, height: 430 },
  window: { width: 1280, height: 720 },
  fullScreen: false,
  bars: {
    status: { width: 1280, height: 31 },
    main: { width: 0, height: 0 },
    game: { width: 0, height: 0 },
    activity: { width: 0, height: 0 },
  },
  fixedFont: { name: "Menlo", points: 11 },
  keys: 0x01 | 0x08 | 0x2000 | 0x10000,
  mouse: { x: 120, y: 45 },
};

interface Rig {
  readonly posted: EngineToPage[];
  lines(): string[];
  settle(): Promise<void>;
  send(m: PageToEngine): void;
}

function rig(files: Readonly<Record<string, Uint8Array>> = {}): Rig {
  const clock = new FakeClock();
  const loop = new FakeLoop(clock);
  const posted: EngineToPage[] = [];
  const entries: BundleEntry[] = [
    { path: "worlds", kind: "folder" },
    { path: "worlds\\plugins", kind: "folder" },
    { path: "worlds\\facts.mcl", kind: "file", data: enc.encode(WORLD) },
    { path: "worlds\\plugins\\watch.xml", kind: "file", data: enc.encode(WATCH) },
    ...Object.entries(files).map(([path, data]) => ({ path, kind: "file" as const, data })),
  ];
  const edge: WorkerEdge = {
    post: (m) => void posted.push(m),
    fetchBundle: () => Promise.resolve(packBundle(entries)),
    fetchClient: () => Promise.resolve({ status: 404, body: "" }),
    startStorage: async (options): Promise<StorageStartResult> =>
      await startStorage({ ...options, backend: "memory" }),
    loadHost: (options) => loadVmHost(options),
    connector: () => new FakeWireConnector(),
    clock,
    loop,
    wait: (i32, index, value) => void Atomics.wait(i32, index, value, 0),
    glyphs: () => undefined,
    modules: SELFTEST_MODULES,
  };
  const worker = new EngineWorker(edge);
  return {
    posted,
    lines: () => {
      const byId = new Map<number, string>();
      for (const m of posted) {
        if (m.kind !== "lines") continue;
        for (const c of m.changes) {
          if (c.op === "open" || c.op === "finish") byId.set(c.line.id, latin1(c.line.text));
        }
      }
      return [...byId.values()];
    },
    async settle() {
      for (let i = 0; i < 50; i++) {
        await new Promise((r) => setTimeout(r, 1));
        loop.run();
      }
    },
    send: (m) => worker.receive(m),
  };
}

async function opened(files: Readonly<Record<string, Uint8Array>> = {}): Promise<Rig> {
  const r = rig(files);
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
  const ready = r.posted.find((m) => m.kind === "ready");
  assert.ok(ready && ready.kind === "ready");
  r.send({ version: V, kind: "openWorld", file: ready.worlds[0]!.file });
  await r.settle();
  return r;
}

/** Runs Lua typed after the script prefix; the lines written since. */
async function lua(r: Rig, code: string): Promise<string[]> {
  const before = r.lines().length;
  r.send({ version: V, kind: "command", text: enc.encode(`/${code}`), origin: "typed" });
  await r.settle();
  return r.lines().slice(before);
}

/** The callbacks noted since `from` lines. */
const callbacks = (r: Rig, from: number): string[] =>
  r
    .lines()
    .slice(from)
    .filter((l) => l.startsWith("cb ") || l.startsWith("world "));

async function page(r: Rig, p: PageState): Promise<void> {
  r.send({ version: V, kind: "pageState", page: p });
  await r.settle();
}

test("GetInfo answers the main window's facts from the page state", async () => {
  const r = await opened();
  // before the page reports them: nil, and the engine's own answers
  assert.deepEqual(
    await lua(
      r,
      `Note (table.concat ({ tostring (GetInfo (71)), tostring (GetInfo (243)), tostring (GetInfo (125)),
        tostring (GetInfo (249)), tostring (GetInfo (251)), tostring (GetInfo (259)), tostring (GetInfo (294)),
        GetInfo (238), GetInfo (271), "[" .. GetInfo (76) .. "]", "[" .. GetInfo (86) .. "]",
        "[" .. GetInfo (88) .. "]", "[" .. GetInfo (89) .. "]" }, " "))`,
    ),
    ["nil nil nil nil nil nil nil 3 -1 [] [] [] []"],
  );
  await page(r, FULL);
  assert.deepEqual(
    await lua(
      r,
      `Note (table.concat ({ GetInfo (71), GetInfo (243), tostring (GetInfo (125)), GetInfo (249),
        GetInfo (250), GetInfo (251), GetInfo (252), GetInfo (253), GetInfo (254), GetInfo (255),
        GetInfo (256), GetInfo (259), GetInfo (260), GetInfo (261), GetInfo (262), GetInfo (283),
        GetInfo (284), GetInfo (294) }, " "))`,
    ),
    [
      `Menlo 11 false 720 1280 0 0 0 0 0 0 31 1280 430 800 120 45 ${
        0x01 | 0x08 | 0x2000 | 0x10000
      }`,
    ],
  );
  await page(r, { ...FULL, fullScreen: true, window: { width: 1920, height: 1080 } });
  assert.deepEqual(
    await lua(r, `Note (tostring (GetInfo (125)) .. " " .. GetInfo (250) .. "x" .. GetInfo (249))`),
    ["true 1920x1080"],
  );
  // the types: strings for the names, numbers for the rest
  assert.deepEqual(
    await lua(
      r,
      `Note (type (GetInfo (71)) .. type (GetInfo (243)) .. type (GetInfo (86)) .. type (GetInfo (295)))`,
    ),
    ["stringnumberstringnumber"],
  );
});

test("GetInfo 283 and 284: the page's report and pointer events over a miniwindow, the latest", async () => {
  const r = await opened();
  await page(r, FULL);
  assert.deepEqual(await lua(r, `Note (GetInfo (283) .. "," .. GetInfo (284))`), ["120,45"]);
  // a miniwindow at 100, 50 and a move over it at 7, 8 of the window: 107, 58
  await lua(r, `WindowCreate ("m", 100, 50, 40, 30, 12, 2, 255) WindowShow ("m", true)`);
  const surface = r.posted
    .flatMap((m) => (m.kind === "surface" && m.change.op === "create" ? [m.change.surface] : []))
    .at(-1);
  assert.ok(surface !== undefined);
  r.send({
    version: V,
    kind: "pointer",
    surface,
    event: "move",
    x: 7,
    y: 8,
    button: null,
    double: false,
    shift: false,
    ctrl: false,
    alt: false,
    wheel: 0,
  });
  await r.settle();
  assert.deepEqual(await lua(r, `Note (GetInfo (283) .. "," .. GetInfo (284))`), ["107,58"]);
  // the page then reports where the mouse went off the miniwindow
  await page(r, { ...FULL, mouse: { x: 300, y: 200 } });
  assert.deepEqual(await lua(r, `Note (GetInfo (283) .. "," .. GetInfo (284))`), ["300,200"]);
  // and left the output
  await page(r, { ...FULL, mouse: { x: -1, y: -1 } });
  assert.deepEqual(await lua(r, `Note (GetInfo (283) .. "," .. GetInfo (284))`), ["-1,-1"]);
});

test("SetTitle and SetMainTitle: kept for GetInfo 88 and 89, and sent to the page", async () => {
  const r = await opened();
  assert.deepEqual(
    await lua(
      r,
      `SetTitle ("my ", "world") SetMainTitle ("Main ", 1)
       Note (GetInfo (88) .. "|" .. GetInfo (89))`,
    ),
    ["my world|Main 1"],
  );
  const titles = r.posted.flatMap((m) =>
    m.kind === "effect" && (m.effect.effect === "title" || m.effect.effect === "mainTitle")
      ? [`${m.effect.effect} ${latin1(m.effect.title)}`]
      : [],
  );
  assert.deepEqual(titles, ["title my world", "mainTitle Main 1"]);
  assert.deepEqual(await lua(r, `SetMainTitle ("") Note ("[" .. GetInfo (89) .. "]")`), ["[]"]);
});

test("GetInfo (86): the word under the last Ctrl+click, by MUSHclient's delimiters", async () => {
  const r = await opened();
  await lua(r, `Note ("look at (the) old.sword here")`);
  const id = r.posted.flatMap((m) =>
    m.kind === "lines"
      ? m.changes.flatMap((c) =>
          c.op === "finish" && latin1(c.line.text) === "look at (the) old.sword here"
            ? [c.line.id]
            : [],
        )
      : [],
  )[0];
  assert.ok(id !== undefined);
  const at = async (offset: number) => {
    await page(r, { ...FULL, menuPoint: { line: id, offset } });
    return (await lua(r, `Note ("[" .. GetInfo (86) .. "]")`))[0];
  };
  assert.equal(await at(1), "[look]");
  assert.equal(await at(10), "[the]");
  assert.equal(await at(15), "[old]");
  assert.equal(await at(19), "[sword]");
  // on a space or a delimiter: nothing
  assert.equal(await at(4), "[]");
  assert.equal(await at(17), "[]");
  // at the end of the line
  assert.equal(await at(28), "[]");
  assert.equal(await at(27), "[here]");
});

test("the focus: the world's handler, then OnPluginGetFocus or OnPluginLoseFocus, once per change", async () => {
  const r = await opened();
  await lua(
    r,
    `function world_got () Note ("world got") end
     function world_lost () Note ("world lost") end`,
  );
  await page(r, FULL);
  const from = r.lines().length;
  await page(r, { ...FULL, focused: false });
  await page(r, { ...FULL, focused: false, keys: 0 });
  await page(r, FULL);
  assert.deepEqual(callbacks(r, from), [
    "world lost",
    "cb lose focus 0 false",
    "world got",
    "cb get focus 0 true",
  ]);
});

test("OnPluginWorldOutputResized: once per change of the output's pixels, after the new size", async () => {
  const r = await opened();
  await page(r, FULL);
  const from = r.lines().length;
  await page(r, { ...FULL, output: { ...FULL.output, width: 640, columns: 80 } });
  // a change of the characters alone (a font) is no change of size
  await page(r, { ...FULL, output: { ...FULL.output, width: 640, columns: 70 } });
  await page(r, { ...FULL, output: { ...FULL.output, width: 640, columns: 70 }, keys: 0 });
  await page(r, { ...FULL, output: { width: 640, height: 300, columns: 70, rows: 18 } });
  assert.deepEqual(callbacks(r, from), ["cb resized 0 640x400", "cb resized 0 640x300"]);
});

test("OnPluginWorldOutputResized: not called when the command window is given the height it has", async () => {
  const r = await opened();
  await page(r, FULL);
  const from = r.lines().length;
  const output = { ...FULL.output, height: 390 };
  assert.deepEqual(await lua(r, `Note (SetCommandWindowHeight (40))`), ["0"]);
  assert.deepEqual(callbacks(r, from), []);
  await page(r, { ...FULL, output });
  assert.deepEqual(callbacks(r, from), ["cb resized 0 800x390"]);
  // The same height again leaves the page's sizes as they are.
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(await lua(r, `Note (SetCommandWindowHeight (40))`), ["0"]);
    await page(r, { ...FULL, output: { ...output } });
  }
  assert.deepEqual(callbacks(r, from), ["cb resized 0 800x390"]);
});

test("OnPluginCommandChanged: on each change of the text, never while echo is off", async () => {
  const r = await opened();
  const line = (text: string, start = text.length, end = start): PageToEngine => ({
    version: V,
    kind: "commandLine",
    text: enc.encode(text),
    selectionStart: start,
    selectionEnd: end,
  });
  const from = r.lines().length;
  r.send(line("k"));
  await r.settle();
  r.send(line("ki"));
  await r.settle();
  // the caret or the selection moving is no change
  r.send(line("ki", 0));
  r.send(line("ki", 0, 2));
  await r.settle();
  r.send(line(""));
  await r.settle();
  assert.deepEqual(callbacks(r, from), [
    "cb command 0 [k]",
    "cb command 0 [ki]",
    "cb command 0 []",
  ]);
  // SetCommand: the page puts the text in and reports it, which is a change
  const set = r.lines().length;
  await lua(r, `SetCommand ("north")`);
  r.send(line("north"));
  await r.settle();
  assert.deepEqual(callbacks(r, set), ["cb command 0 [north]"]);
  r.send(line(""));
  await r.settle();
  // echo off: whatever the page reports, the engine keeps the line empty and
  // plugins hear of nothing, so not of the password's length
  r.send({ version: V, kind: "connect" });
  await r.settle();
  const echo = r.lines().length;
  await lua(r, `Simulate ("\\255\\251\\001")`);
  r.send(line("s"));
  r.send(line("se"));
  r.send(line("sec"));
  await r.settle();
  r.send(line(""));
  await r.settle();
  assert.deepEqual(callbacks(r, echo), []);
  // a typed line is a password now, so the script runs from a link on a note line
  const before = r.lines().length;
  r.send({
    version: V,
    kind: "command",
    text: enc.encode(`/Note ("[" .. GetCommand () .. "]")`),
    origin: "link",
    noteLine: true,
  });
  await r.settle();
  assert.deepEqual(r.lines().slice(before), ["[]"]);
});

test("OnPluginCommandSelectionChanged: a key that moves the caret while a width is set", async () => {
  const r = await opened();
  const line = (
    text: string,
    start: number,
    end = start,
    more: { keyed?: boolean; backward?: boolean; focused?: boolean } = {},
  ): PageToEngine => ({
    version: V,
    kind: "commandLine",
    text: enc.encode(text),
    selectionStart: start,
    selectionEnd: end,
    focused: true,
    keyed: true,
    ...more,
  });
  r.send(line("look", 4, 4, { keyed: false }));
  await r.settle();
  // With no width set a key that moves the caret is not told.
  const from = r.lines().length;
  r.send(line("look", 3));
  await r.settle();
  assert.deepEqual(callbacks(r, from), []);
  await lua(r, `SetCommandWindowWidth (300)`);
  const set = r.lines().length;
  // a key moves the caret, then makes a selection, then turns it round
  for (const m of [line("look", 2), line("look", 0, 2), line("look", 0, 2, { backward: true })]) {
    r.send(m);
    await r.settle();
  }
  assert.deepEqual(callbacks(r, set), ["cb caret 0 3 3 0", "cb caret 0 3 1 2", "cb caret 0 1 1 2"]);
  // typing changes the text, which OnPluginCommandChanged tells
  const typed = r.lines().length;
  r.send(line("looks", 5));
  await r.settle();
  assert.deepEqual(callbacks(r, typed), ["cb command 0 [looks]"]);
  // a mouse click, a script's change reported back, and a change of focus alone are not told
  const others = r.lines().length;
  r.send(line("looks", 1, 1, { keyed: false }));
  await lua(r, `SetCommandSelection (3, 2)`);
  r.send(line("looks", 2, 2));
  r.send(line("looks", 2, 2, { focused: false }));
  await r.settle();
  assert.deepEqual(callbacks(r, others), []);
  // with the width back to 0 a key is not told
  await lua(r, `SetCommandWindowWidth (0)`);
  const unset = r.lines().length;
  r.send(line("looks", 4));
  await r.settle();
  assert.deepEqual(callbacks(r, unset), []);
  // With echo off the engine keeps the line empty, so nothing moves.
  await lua(r, `SetCommandWindowWidth (300)`);
  r.send({ version: V, kind: "connect" });
  await r.settle();
  await lua(r, `Simulate ("\\255\\251\\001")`);
  const echo = r.lines().length;
  r.send(line("s3", 1));
  await r.settle();
  r.send(line("s3", 0, 2));
  await r.settle();
  assert.deepEqual(
    callbacks(r, echo).filter((l) => l.startsWith("cb caret")),
    [],
  );
});

test("OnPluginSelectionChanged: on each change of the output's selection, cleared included", async () => {
  const r = await opened();
  await lua(r, `Note ("first line") Note ("second line")`);
  const ids = r.posted.flatMap((m) =>
    m.kind === "lines"
      ? m.changes.flatMap((c) =>
          c.op === "finish" && latin1(c.line.text).endsWith(" line") ? [c.line.id] : [],
        )
      : [],
  );
  const [a, b] = ids;
  assert.ok(a !== undefined && b !== undefined);
  const select = (s: { start: [number, number]; end: [number, number] } | null): PageToEngine => ({
    version: V,
    kind: "selection",
    selection:
      s === null
        ? null
        : {
            start: { line: s.start[0], offset: s.start[1] },
            end: { line: s.end[0], offset: s.end[1] },
          },
  });
  const from = r.lines().length;
  r.send(select({ start: [a, 0], end: [a, 5] }));
  await r.settle();
  r.send(select({ start: [a, 0], end: [a, 5] }));
  await r.settle();
  r.send(select({ start: [a, 6], end: [b, 3] }));
  await r.settle();
  r.send(select(null));
  await r.settle();
  r.send(select(null));
  await r.settle();
  const lines = callbacks(r, from);
  assert.equal(lines.length, 3, JSON.stringify(lines));
  assert.match(lines[0]!, /^cb selection 0 (\d+):1-\1:6$/);
  assert.match(lines[2]!, /^cb selection 0 0:0-0:0$/);
});

test("GetInfo (295): the output's redraws counted", async () => {
  const r = await opened();
  await page(r, { ...FULL, scroll: { top: 0, frozen: false, atEnd: true } });
  const before = Number((await lua(r, `Note (GetInfo (295))`))[0]);
  await lua(r, `for i = 1, 3 do Note ("line " .. i) end`);
  await page(r, { ...FULL, scroll: { top: 40, frozen: true, atEnd: false } });
  const after = Number((await lua(r, `Note (GetInfo (295))`))[0]);
  assert.ok(after > before, `${before} then ${after}`);
});

test("GetInfo (76): the first font file AddFont added, in the order MUSHclient's set keeps", () => {
  const fon = tinyFixedFon();
  const files = new Map([
    ["c:\\fonts\\b.fon", fon],
    ["c:\\fonts\\a.fon", fon],
  ]);
  const m = new Miniwindows({
    files: { read: (p: string) => files.get(p.toLowerCase()) ?? null, write: () => 30013 },
  });
  assert.equal(m.firstAddedFont(), "");
  assert.equal(m.AddFont("C:\\Fonts\\B.fon"), E.eOK);
  assert.equal(m.firstAddedFont(), "C:\\Fonts\\B.fon");
  assert.equal(m.AddFont("c:\\fonts\\a.FON"), E.eOK);
  assert.equal(m.firstAddedFont(), "c:\\fonts\\a.FON");
  // a path not added is not remembered
  assert.equal(m.AddFont("C:\\Fonts\\0.fon"), E.eFileNotFound);
  assert.equal(m.firstAddedFont(), "c:\\fonts\\a.FON");
});

test("the word at a place: within its physical line, MUSHclient's way", () => {
  const lines = [
    { id: 1, text: "hello world" },
    // one logical line in two physical pieces
    { id: 2, text: "long wor" },
    { id: 2, text: "d here" },
  ];
  const buffer: OutputBufferView = {
    count: () => lines.length,
    line: (n) => {
      const l = lines[n - 1];
      return l === undefined
        ? undefined
        : ({ ...l } as unknown as ReturnType<OutputBufferView["line"]>);
    },
    totalLines: () => lines.length,
  };
  assert.equal(wordAt(buffer, { line: 1, offset: 0 }), "hello");
  assert.equal(wordAt(buffer, { line: 1, offset: 4 }), "hello");
  assert.equal(wordAt(buffer, { line: 1, offset: 6 }), "world");
  assert.equal(wordAt(buffer, { line: 2, offset: 6 }), "wor");
  // the end of the first piece is the start of the second, as the view draws it
  assert.equal(wordAt(buffer, { line: 2, offset: 8 }), "d");
  assert.equal(wordAt(buffer, { line: 2, offset: 10 }), "here");
  assert.equal(wordAt(buffer, { line: 3, offset: 0 }), "");
});
