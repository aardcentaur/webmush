// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The page's colour requests through the engine's worker, the real VM, core
// and store, with a scripted page and wire: the world's colours read, each
// kind changed as the world functions change it, a refused change that
// changes nothing, the world marked changed, the colours written to the
// world file and read back when it opens again, MUD output drawn in a
// changed colour, the adjust request against `AdjustColour` itself, and
// colours files saved and loaded as MUSHclient's ANSI Colour page does.

import assert from "node:assert/strict";
import { test } from "node:test";
import { PROTOCOL_VERSION } from "../protocol/envelope.ts";
import type { EngineToPage, PageToEngine } from "../protocol/messages.ts";
import type { PageState } from "../protocol/startup.ts";
import type { BundleEntry } from "./api/storage.ts";
import { DEFAULT_ANSI_BOLD, DEFAULT_ANSI_NORMAL } from "./core/model.ts";
import { FakeClock, FakeLoop } from "./core/testing.test.ts";
import { FakeWireConnector } from "./net/fake-wire.ts";
import {
  ADJUST_DARKER,
  ADJUST_INVERT,
  ADJUST_LESS_COLOUR,
  ADJUST_LIGHTER,
  ADJUST_MORE_COLOUR,
} from "./script/functions/colour-adjust.ts";
import { packBundle } from "./storage/bundle.ts";
import { startStorage } from "./storage/start.ts";
import { loadVmHost } from "./vm-host/host.ts";
import { EngineWorker, type WorkerEdge } from "./worker-engine.ts";
import { SELFTEST_MODULES } from "./worker-selftest.ts";

const V = PROTOCOL_VERSION;
const host = await loadVmHost();
const adjustColour = (color: number, method: number): number => host.adjustColour(color, method);
const latin1 = (b: Uint8Array): string => String.fromCharCode(...b);
const bytesOf = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0));

const WORLD = `<?xml version="1.0" encoding="iso-8859-1"?>
<!DOCTYPE muclient>
<muclient>
<world defaults="y" id="abcdefabcdefabcdefabcdef" name="One" site="testmud" port="4000"
 enable_scripts="y" script_language="Lua" script_prefix="/" />
</muclient>
`;

const PAGE: PageState = {
  output: { width: 800, height: 400, columns: 100, rows: 25 },
  font: { family: "monospace", size: 14, charWidth: 8, lineHeight: 16 },
  focused: true,
  colourScheme: "dark",
  devicePixelRatio: 1,
};

interface Colours {
  normal: number[];
  bold: number[];
  customText: number[];
  customBack: number[];
  customNames: Uint8Array[];
}

function rig(extra: readonly BundleEntry[] = []) {
  const clock = new FakeClock();
  const loop = new FakeLoop(clock);
  const posted: EngineToPage[] = [];
  const wires = new FakeWireConnector();
  const entries: BundleEntry[] = [
    { path: "worlds", kind: "folder" },
    { path: "worlds\\one.mcl", kind: "file", data: bytesOf(WORLD) },
    ...extra,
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
    posted,
    send,
    wires,
    async settle() {
      for (let i = 0; i < 50; i++) {
        await new Promise((done) => setTimeout(done, 1));
        loop.run();
      }
    },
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
    async ask(request: Record<string, unknown>): Promise<Record<string, unknown>> {
      const at = ++id;
      send({ version: V, kind: "request", id: at, request } as unknown as PageToEngine);
      await r.settle();
      const reply = posted.find((m) => m.kind === "reply" && m.id === at);
      assert.ok(reply !== undefined, `no reply to ${String(request["op"])}`);
      return reply as unknown as Record<string, unknown>;
    },
    async colours(): Promise<Colours> {
      const reply = await r.ask({ op: "worldColours" });
      return (reply["result"] as { colours: Colours }).colours;
    },
  };
  return r;
}

async function opened(extra: readonly BundleEntry[] = []) {
  const r = rig(extra);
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

test("the world's colours: MUSHclient's defaults, as the world functions give them", async () => {
  const r = await opened();
  const c = await r.colours();
  assert.deepEqual(c.normal, [...DEFAULT_ANSI_NORMAL]);
  assert.deepEqual(c.bold, [...DEFAULT_ANSI_BOLD]);
  // SetDefaultCustomColours: custom 1 is RGB (255, 128, 128); every background black.
  assert.equal(c.customText[0], 0x8080ff);
  assert.equal(c.customText[15], 0xff0000);
  assert.deepEqual(c.customBack, new Array(16).fill(0));
  assert.deepEqual(
    c.customNames.map(latin1),
    Array.from({ length: 16 }, (_, i) => `Custom${i + 1}`),
  );
  await r.lua(
    'Note("got " .. GetNormalColour(3) .. " " .. GetBoldColour(1) .. " " .. GetCustomColourText(1))',
  );
  assert.ok(
    r.lines().includes(`got ${c.normal[2]} ${c.bold[0]} ${c.customText[0]}`),
    JSON.stringify(r.lines()),
  );
});

test("each kind of colour and a name changed as the world functions change them; the world marked changed", async () => {
  const r = await opened();
  await r.lua('Note("modified " .. tostring(GetInfo(111)))');
  assert.ok(r.lines().includes("modified false"));
  const set = await r.ask({
    op: "setColours",
    colours: [
      { table: "normal", which: 3, rgb: 0x123456 },
      { table: "bold", which: 8, rgb: 0x654321 },
      { table: "customText", which: 2, rgb: 0x0a0b0c },
      { table: "customBack", which: 16, rgb: 0x0c0b0a },
    ],
    names: [{ which: 5, name: bytesOf("Danger") }],
  });
  assert.equal(set["outcome"], "ok", JSON.stringify(set));
  const c = (set["result"] as { colours: Colours }).colours;
  assert.equal(c.normal[2], 0x123456);
  assert.equal(c.bold[7], 0x654321);
  assert.equal(c.customText[1], 0x0a0b0c);
  assert.equal(c.customBack[15], 0x0c0b0a);
  assert.equal(latin1(c.customNames[4] ?? new Uint8Array()), "Danger");
  // Nothing else moved.
  assert.equal(c.normal[1], DEFAULT_ANSI_NORMAL[1]);
  assert.equal(c.customBack[0], 0);
  await r.lua(
    'Note("now " .. GetNormalColour(3) .. " " .. GetBoldColour(8) .. " " .. ' +
      'GetCustomColourText(2) .. " " .. GetCustomColourBackground(16) .. " " .. ' +
      'GetCustomColourName(5) .. " " .. tostring(GetInfo(111)))',
  );
  assert.ok(
    r.lines().includes(`now ${0x123456} ${0x654321} ${0x0a0b0c} ${0x0c0b0a} Danger true`),
    JSON.stringify(r.lines()),
  );
  assert.deepEqual(await r.colours(), c);
});

test("a refused change changes nothing, the good changes beside it included", async () => {
  const r = await opened();
  const before = await r.colours();
  const good = { table: "normal", which: 1, rgb: 0x111111 };
  for (const bad of [
    { colours: [good, { table: "normal", which: 9, rgb: 0 }], names: [] },
    { colours: [good, { table: "bold", which: 0, rgb: 0 }], names: [] },
    { colours: [good, { table: "customText", which: 17, rgb: 0 }], names: [] },
    { colours: [good, { table: "customBack", which: 1, rgb: 0x1000000 }], names: [] },
    { colours: [good, { table: "normal", which: 2, rgb: -1 }], names: [] },
    { colours: [good], names: [{ which: 1, name: bytesOf("") }] },
    { colours: [good], names: [{ which: 1, name: bytesOf("x".repeat(31)) }] },
    { colours: [good], names: [{ which: 0, name: bytesOf("x") }] },
  ]) {
    const refused = await r.ask({ op: "setColours", ...bad });
    assert.equal(refused["outcome"], "error", JSON.stringify(bad));
    assert.equal((refused["error"] as { code: string }).code, "rejected", JSON.stringify(bad));
  }
  assert.deepEqual(await r.colours(), before);
  await r.lua('Note("modified " .. tostring(GetInfo(111)))');
  assert.ok(r.lines().includes("modified false"));
  // Thirty bytes is the longest name.
  const ok = await r.ask({
    op: "setColours",
    colours: [],
    names: [{ which: 1, name: bytesOf("y".repeat(30)) }],
  });
  assert.equal(ok["outcome"], "ok");
});

test("changed colours are written to the world file and read back when it opens again", async () => {
  const r = await opened();
  await r.ask({
    op: "setColours",
    colours: [
      { table: "normal", which: 3, rgb: 0x123456 },
      { table: "customBack", which: 4, rgb: 0x0c0b0a },
    ],
    names: [{ which: 4, name: bytesOf("Shout") }],
  });
  const saved = await r.ask({ op: "saveWorld" });
  assert.equal(saved["outcome"], "ok");
  const read = await r.ask({ op: "readFile", path: bytesOf("worlds\\one.mcl") });
  const file = latin1((read["result"] as { data: Uint8Array }).data);
  const colours = file.slice(file.indexOf("<colours"), file.indexOf("</colours>"));
  assert.match(colours, /<colour seq="3" rgb="#563412" \/>/);
  assert.match(colours, /<colour seq="4" name="Shout" text="[^"]+" back="#0A0B0C" \/>/);
  r.send({ version: V, kind: "closeWorld" });
  await r.settle();
  r.send({ version: V, kind: "openWorld", file: bytesOf("worlds\\one.mcl") });
  await r.settle();
  const c = await r.colours();
  assert.equal(c.normal[2], 0x123456);
  assert.equal(c.customBack[3], 0x0c0b0a);
  assert.equal(latin1(c.customNames[3] ?? new Uint8Array()), "Shout");
});

test("MUD output that arrives after a change is drawn in the new colour", async () => {
  const r = await opened();
  r.send({ version: V, kind: "connect" });
  await r.settle();
  const wire = r.wires.last();
  wire.connect();
  await r.settle();
  const greenOf = (text: string): number | undefined => {
    for (const m of r.posted) {
      if (m.kind !== "lines") continue;
      for (const c of m.changes) {
        if (c.op === "finish" && latin1(c.line.text) === text) return c.line.runs[0]?.fore;
      }
    }
    return undefined;
  };
  wire.receive("\x1b[32mbefore\x1b[0m\r\n");
  await r.settle();
  assert.equal(greenOf("before"), DEFAULT_ANSI_NORMAL[2]);
  await r.ask({
    op: "setColours",
    colours: [{ table: "normal", which: 3, rgb: 0x00aaff }],
    names: [],
  });
  wire.receive("\x1b[32mafter\x1b[0m\r\n");
  await r.settle();
  assert.equal(greenOf("after"), 0x00aaff);
});

test("adjustColours is AdjustColour, colour by colour, for each method, and changes nothing", async () => {
  const r = await opened();
  const before = await r.colours();
  const list = [0x000000, 0x8080ff, 0x123456, 0xffffff, 0x008000, 0xc0c0c0];
  const methods = [
    ["invert", ADJUST_INVERT],
    ["lighter", ADJUST_LIGHTER],
    ["darker", ADJUST_DARKER],
    ["lessColour", ADJUST_LESS_COLOUR],
    ["moreColour", ADJUST_MORE_COLOUR],
  ] as const;
  for (const [method, n] of methods) {
    const reply = await r.ask({ op: "adjustColours", colours: list, method });
    assert.equal(reply["outcome"], "ok", method);
    assert.deepEqual(
      (reply["result"] as { colours: number[] }).colours,
      list.map((c) => adjustColour(c, n)),
      method,
    );
  }
  // A script's AdjustColour agrees.
  await r.lua(`Note("adjusted " .. AdjustColour(${0x123456}, 2))`);
  assert.ok(r.lines().includes(`adjusted ${adjustColour(0x123456, ADJUST_LIGHTER)}`));
  assert.deepEqual(await r.colours(), before);
});

test("without a world the colours cannot be read or changed, but can be adjusted", async () => {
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
  const read = await r.ask({ op: "worldColours" });
  assert.equal((read["error"] as { code: string }).code, "failed");
  const set = await r.ask({ op: "setColours", colours: [], names: [] });
  assert.equal((set["error"] as { code: string }).code, "failed");
  const adjusted = await r.ask({ op: "adjustColours", colours: [0], method: "invert" });
  assert.deepEqual((adjusted["result"] as { colours: number[] }).colours, [0xffffff]);
});

/** A colours file as MUSHclient's writer makes one, by hand: names and #RRGGBB, its comments. */
const MUSHCLIENT_FILE = [
  '<?xml version="1.0" encoding="iso-8859-1"?>',
  "<!DOCTYPE muclient>",
  "<!-- Saved on Saturday, December 13, 2026, 3:04 PM -->",
  "<!-- MuClient version 5.07-pre -->",
  "<!-- Written by Nick Gammon -->",
  "<!-- Home Page: http://www.mushclient.com/ -->",
  "<muclient>",
  "",
  "<!-- colours -->",
  "",
  "<colours",
  '   muclient_version="5.07-pre"',
  '   world_file_version="15"',
  '   date_saved="2026-12-13 15:04:05"',
  "  >",
  "",
  "<ansi>",
  "",
  " <normal>",
  ...Array.from(
    { length: 8 },
    (_, i) => `   <colour seq="${i + 1}" rgb="${i === 0 ? "navy" : `#0${i}0${i}0${i}`}" />`,
  ),
  "",
  " </normal>",
  "",
  " <bold>",
  ...Array.from({ length: 8 }, (_, i) => `   <colour seq="${i + 1}" rgb="#A${i}B${i}C${i}" />`),
  "",
  " </bold>",
  "",
  "</ansi>",
  "",
  "<custom>",
  ...Array.from(
    { length: 16 },
    (_, i) =>
      `  <colour seq="${i + 1}" name="Mine${i + 1}" text="white" back="#00000${(i % 9) + 1}" />`,
  ),
  "",
  "</custom>",
  "</colours>",
  "</muclient>",
  "",
].join("\r\n");

const ok = (reply: Record<string, unknown>) => {
  assert.equal(reply["outcome"], "ok", JSON.stringify(reply["error"]));
  return reply["result"] as Record<string, unknown>;
};
const refusal = (reply: Record<string, unknown>) => {
  assert.equal(reply["outcome"], "error");
  return reply["error"] as { code: string; message: string };
};

test("Save... writes the colours alone, asks before replacing, and Load... puts them back", async () => {
  const r = await opened();
  await r.ask({
    op: "setColours",
    colours: [
      { table: "normal", which: 3, rgb: 0x123456 },
      { table: "customBack", which: 4, rgb: 0x0c0b0a },
    ],
    names: [{ which: 4, name: bytesOf("Shout") }],
  });
  const before = await r.colours();
  const saved = ok(
    await r.ask({ op: "saveColours", name: bytesOf("One colours.mcc"), replace: false }),
  );
  assert.equal(saved["saved"], true);
  assert.equal(latin1(saved["path"] as Uint8Array), "C:\\MUSHclient\\One colours.mcc");
  const read = ok(await r.ask({ op: "readFile", path: bytesOf("One colours.mcc") }));
  const file = latin1(read["data"] as Uint8Array);
  assert.ok(
    file.startsWith('<?xml version="1.0" encoding="iso-8859-1"?>\r\n<!DOCTYPE muclient>\r\n'),
  );
  assert.match(file, /<!-- Saved on /);
  assert.match(file, /<colour seq="3" rgb="#563412" \/>/);
  assert.match(file, /<colour seq="4" name="Shout" text="[^"]+" back="#0A0B0C" \/>/);
  // The colours alone: no world, item, keypad or printing section.
  assert.deepEqual(
    [...file.matchAll(/^<(\w+)/gm)].map((m) => m[1]),
    ["muclient", "colours", "ansi", "custom"],
  );
  // A file already there is not replaced without being told to.
  const again = ok(
    await r.ask({ op: "saveColours", name: bytesOf("One colours.mcc"), replace: false }),
  );
  assert.equal(again["saved"], false);
  // Change everything, then load the file back.
  await r.ask({
    op: "setColours",
    colours: [
      { table: "normal", which: 3, rgb: 0 },
      { table: "bold", which: 1, rgb: 0 },
      { table: "customText", which: 1, rgb: 0 },
      { table: "customBack", which: 4, rgb: 0 },
    ],
    names: [{ which: 4, name: bytesOf("Other") }],
  });
  r.send({ version: V, kind: "request", id: 999, request: { op: "saveWorld" } } as PageToEngine);
  await r.settle();
  await r.lua('Note("modified " .. tostring(GetInfo(111)))');
  assert.ok(r.lines().includes("modified false"));
  const loaded = ok(await r.ask({ op: "loadColours", name: bytesOf("One colours.mcc") }));
  assert.deepEqual(loaded["colours"], before);
  assert.deepEqual(await r.colours(), before);
  await r.lua('Note("modified " .. tostring(GetInfo(111)) .. " " .. GetCustomColourName(4))');
  assert.ok(r.lines().includes("modified true Shout"), JSON.stringify(r.lines()));
  // Replacing, when told to.
  await r.ask({
    op: "setColours",
    colours: [{ table: "normal", which: 1, rgb: 0x0f0f0f }],
    names: [],
  });
  const replaced = ok(
    await r.ask({ op: "saveColours", name: bytesOf("One colours.mcc"), replace: true }),
  );
  assert.equal(replaced["saved"], true);
  const reread = latin1(
    ok(await r.ask({ op: "readFile", path: bytesOf("One colours.mcc") }))["data"] as Uint8Array,
  );
  assert.match(reread, /<colour seq="1" rgb="#0F0F0F" \/>/);
});

test("Load... reads a colours file as MUSHclient writes it, replacing the ANSI and custom colours and names", async () => {
  const r = await opened([
    {
      path: "worlds\\mine.mcc",
      kind: "file",
      data: bytesOf(MUSHCLIENT_FILE),
    },
  ]);
  const loaded = ok(await r.ask({ op: "loadColours", name: bytesOf("worlds\\mine.mcc") }));
  const c = loaded["colours"] as Colours;
  assert.equal(c.normal[0], 0x800000); // navy
  assert.equal(c.normal[3], 0x030303);
  assert.equal(c.bold[2], 0xc2b2a2);
  assert.deepEqual(c.customText, new Array(16).fill(0xffffff));
  assert.equal(c.customBack[1], 0x020000);
  assert.deepEqual(
    c.customNames.map(latin1),
    Array.from({ length: 16 }, (_, i) => `Mine${i + 1}`),
  );
  // Nothing was written to the output: the file has no warnings.
  assert.ok(!r.lines().some((l) => l.startsWith("[WARNING]")), JSON.stringify(r.lines()));
});

test("Load... of a world file takes its colours only and reports its other sections; nothing else changes", async () => {
  const world = `<?xml version="1.0" encoding="iso-8859-1"?>
<muclient>
<world name="Other" site="elsewhere" port="23"/>
<aliases><alias match="zz" enabled="y"><send>say hi</send></alias></aliases>
<colours><ansi><bold><colour seq="5" rgb="#ABCDEF"/></bold></ansi></colours>
</muclient>
`;
  const r = await opened([{ path: "worlds\\other.mcl", kind: "file", data: bytesOf(world) }]);
  const before = await r.colours();
  const loaded = ok(await r.ask({ op: "loadColours", name: bytesOf("worlds\\other.mcl") }));
  const c = loaded["colours"] as Colours;
  assert.deepEqual(c, { ...before, bold: before.bold.map((b, i) => (i === 4 ? 0xefcdab : b)) });
  await r.lua('Note("name " .. GetInfo(2) .. " aliases " .. #(GetAliasList() or {}))');
  assert.ok(r.lines().includes("name One aliases 0"), JSON.stringify(r.lines()));
  const lines = r.lines();
  assert.ok(lines.includes("[WARNING] C:\\MUSHclient\\worlds\\other.mcl"), JSON.stringify(lines));
  assert.ok(
    lines.some((l) => /Tag not used: <world>/.test(l)),
    JSON.stringify(lines),
  );
});

test("Load... refuses a file it cannot read, one that is not MUSHclient XML, and one that does not parse", async () => {
  const r = await opened([
    { path: "notes.txt", kind: "file", data: bytesOf("These are my notes about the game.\r\n") },
    { path: "broken.mcc", kind: "file", data: bytesOf("<colours><ansi><normal>") },
  ]);
  const before = await r.colours();
  const none = refusal(await r.ask({ op: "loadColours", name: bytesOf("missing.mcc") }));
  assert.equal(none.code, "failed");
  assert.equal(none.message, "Unable to open or read C:\\MUSHclient\\missing.mcc");
  const text = refusal(await r.ask({ op: "loadColours", name: bytesOf("notes.txt") }));
  assert.equal(text.code, "rejected");
  assert.equal(
    text.message,
    "File does not have a valid MUSHclient XML signature.\n" +
      "The file C:\\MUSHclient\\notes.txt is not in the correct format",
  );
  const broken = refusal(await r.ask({ op: "loadColours", name: bytesOf("broken.mcc") }));
  assert.equal(broken.code, "rejected");
  assert.equal(broken.message, "The file C:\\MUSHclient\\broken.mcc is not in the correct format");
  assert.ok(
    r.lines().some((l) => /Cannot load/.test(l)),
    JSON.stringify(r.lines()),
  );
  assert.deepEqual(await r.colours(), before);
});

test("Save... with omit_date_from_save_files writes no date; a bad name is MUSHclient's refusal", async () => {
  const r = await opened();
  ok(await r.ask({ op: "setOptions", owner: null, options: { omit_date_from_save_files: 1 } }));
  ok(await r.ask({ op: "saveColours", name: bytesOf("plain.mcc"), replace: false }));
  const file = latin1(
    ok(await r.ask({ op: "readFile", path: bytesOf("plain.mcc") }))["data"] as Uint8Array,
  );
  assert.ok(!/Saved on|date_saved/.test(file), file);
  const bad = refusal(
    await r.ask({ op: "saveColours", name: bytesOf("C:nowhere.mcc"), replace: false }),
  );
  assert.equal(bad.code, "failed");
  assert.equal(bad.message, "Unable to create the requested file");
});

test("without a world colours files can be neither saved nor loaded", async () => {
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
  assert.equal(
    refusal(await r.ask({ op: "saveColours", name: bytesOf("x.mcc"), replace: false })).code,
    "failed",
  );
  assert.equal(refusal(await r.ask({ op: "loadColours", name: bytesOf("x.mcc") })).code, "failed");
});
