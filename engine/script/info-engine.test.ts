// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT
// Portions ported from MUSHclient, Copyright Nick Gammon.

// The GetInfo selectors answered from the engine's own facts, packet
// debugging with OnPluginPacketDebug, and OnPluginPlaySound, on the real VM
// and core, against MUSHclient's source (methods_info.cpp, doc.cpp,
// telnet_phases.cpp, methods_sounds.cpp).

import assert from "node:assert/strict";
import { test } from "node:test";
import type { LogWriter } from "../api/log.ts";
import { createLogWriter } from "../storage/log-writer.ts";
import { createSoundRegistry, SoundBuffers } from "./functions/sounds.ts";
import {
  compilationDate,
  mudAddressNumber,
  mudAddressText,
  setBuildFacts,
} from "./functions/info-engine.ts";
import { ANSWERED_SELECTORS } from "./functions/info.ts";
import type { PageFacts } from "./session.ts";
import { pluginXml, type TestWorld, testWorld, worldXml } from "./world-testing.test.ts";

const P = "cccccccccccccccccccccccc";
const Q = "dddddddddddddddddddddddd";

const bytesOf = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);

interface Setup {
  plugins?: { id: string; name: string; script: string; sequence?: number }[];
  connect?: boolean;
  page?: () => PageFacts | null;
  logWriter?: LogWriter;
  items?: string;
}

async function world(o: Setup = {}): Promise<TestWorld> {
  const plugins = o.plugins ?? [{ id: P, name: "Pee", script: "x = 1" }];
  const files: Record<string, string> = {
    "worlds\\w.mcl": worldXml({
      plugins: plugins.map((p) => `${p.name}.xml`),
      ...(o.items === undefined ? {} : { items: o.items }),
    }),
  };
  for (const p of plugins) {
    files[`worlds\\plugins\\${p.name}.xml`] = pluginXml({
      name: p.name,
      id: p.id,
      script: p.script,
      ...(p.sequence === undefined ? {} : { sequence: p.sequence }),
    });
  }
  const page = o.page;
  return await testWorld({
    files,
    worldFile: "worlds\\w.mcl",
    connect: o.connect ?? false,
    setup: {
      ...(o.logWriter === undefined ? {} : { logWriter: o.logWriter }),
      // The sound functions, as the worker registers them; the page plays nothing here.
      sessionRegistries: (parts) => {
        if (page !== undefined) parts.providePage(page);
        return [createSoundRegistry({ buffers: new SoundBuffers(), post: () => {} })];
      },
    },
  });
}

function feed(w: TestWorld, text: string): void {
  w.core.submit({ kind: "data", bytes: bytesOf(text) });
  w.loop.run();
}

function connect(w: TestWorld): void {
  w.core.submit({ kind: "connect" });
  w.core.submit({ kind: "connected" });
  w.loop.run();
}

test("every selector answered here is one GetInfo lists as answered", () => {
  for (const n of [55, 61, 63, 73, 75, 83, 102, 202, 204, 231, 289, 297, 298, 300]) {
    assert.ok(ANSWERED_SELECTORS.includes(n), `selector ${n}`);
  }
});

test("facts a browser has not got: what a plain Windows machine with nothing to report answers", async () => {
  const w = await world();
  connect(w);
  assert.deepEqual(
    w.lua(null, `return GetInfo (55), GetInfo (61), GetInfo (62), GetInfo (228), GetInfo (229)`),
    ["", "0.0.0.0", "0.0.0.0", 0, 0],
  );
  assert.deepEqual(w.lua(null, `return GetInfo (63), GetInfo (77)`), ["localhost", ""]);
  assert.deepEqual(
    w.lua(null, `return GetInfo (297), GetInfo (299), GetInfo (300)`),
    [1000, 1252, 437],
  );
});

test("the MUD's address the proxy told: GetInfo (61) as text, (228) as MUSHclient's signed number; ResetIP forgets it", async () => {
  const w = await world();
  w.core.submit({ kind: "connect" });
  w.core.submit({ kind: "connected", address: "10.1.2.3" });
  w.loop.run();
  assert.deepEqual(w.lua(null, `return GetInfo (61), GetInfo (228), GetInfo (62), GetInfo (229)`), [
    "10.1.2.3",
    167838211,
    "0.0.0.0",
    0,
  ]);
  w.lua(null, `ResetIP ()`);
  assert.deepEqual(w.lua(null, `return GetInfo (61), GetInfo (228)`), ["0.0.0.0", 0]);
  assert.equal(mudAddressNumber("255.255.255.255"), -1);
  assert.equal(mudAddressNumber("128.0.0.0"), -2147483648);
  assert.equal(mudAddressNumber("::1"), 0);
  assert.equal(mudAddressNumber(null), 0);
  assert.equal(mudAddressText(null), "0.0.0.0");
});

test("MXP, Pueblo and the automapper are not built: never active, nothing counted", async () => {
  const w = await world({ connect: true });
  assert.deepEqual(
    w.lua(
      null,
      `return GetInfo (104), GetInfo (105), GetInfo (110), GetInfo (112),
        GetInfo (209), GetInfo (210), GetInfo (211), GetInfo (223), GetInfo (225)`,
    ),
    [false, false, false, false, 0, 0, 0, 0, 0],
  );
});

test("the SQLite version, its number and thread safety come from the module's library", async () => {
  const w = await world();
  const [version, number, safe, lua] = w.lua(
    null,
    `return GetInfo (83), GetInfo (298), GetInfo (122), sqlite3.version ()`,
  ) as [string, number, boolean, string];
  assert.equal(version, lua, "sqlite3_libversion, as Lua's sqlite3 library reports it");
  assert.match(version, /^\d+\.\d+\.\d+$/);
  const [a, b, c] = version.split(".").map(Number) as [number, number, number];
  assert.equal(number, a * 1000000 + b * 1000 + c);
  assert.equal(typeof safe, "boolean");
  assert.deepEqual(
    w.lua(null, `return GetInfo (83) == GetInfo (83), GetInfo (298) == GetInfo (298)`),
    [true, true],
  );
});

test("GetInfo (73) is the build's time as __DATE__ and __TIME__ write it, and raises before it is known", async () => {
  const w = await world();
  setBuildFacts(null);
  assert.throws(
    () => w.lua(null, `return GetInfo (73)`),
    /selector 73 of GetInfo is not implemented in WebMUSH yet/,
  );
  setBuildFacts(`{ "product": "WebMUSH", "version": null, "built": "2026-11-09T05:22:06.123Z" }`);
  try {
    assert.deepEqual(w.lua(null, `return GetInfo (73)`), ["Nov  9 2026 05:22:06"]);
    setBuildFacts(`{ "built": "2026-11-19T15:02:03Z" }`);
    assert.equal(compilationDate(), "Nov 19 2026 15:02:03");
    setBuildFacts("not json");
    assert.equal(compilationDate(), null);
  } finally {
    setBuildFacts(null);
  }
});

test("packets received and sent are counted from the connect, telnet answers included", async () => {
  const w = await world();
  assert.deepEqual(w.lua(null, `return GetInfo (204), GetInfo (205)`), [0, 0]);
  connect(w);
  feed(w, "one\r\n");
  feed(w, "two\r\nthree\r\n");
  assert.deepEqual(w.lua(null, `return GetInfo (204), GetInfo (205)`), [2, 0]);
  w.lua(null, `Send ("look")`);
  // IAC SB TTYPE SEND IAC SE: the decoder answers with the terminal type, a packet of its own.
  feed(w, "\xff\xfa\x18\x01\xff\xf0");
  assert.deepEqual(w.lua(null, `return GetInfo (204), GetInfo (205)`), [3, 2]);
  w.lua(null, `Disconnect ()`);
  connect(w);
  assert.deepEqual(w.lua(null, `return GetInfo (204), GetInfo (205)`), [0, 0]);
});

test("GetInfo (75) is the last subnegotiation's data, any option, cleared on connecting", async () => {
  const w = await world({ connect: true });
  assert.deepEqual(w.lua(null, `return GetInfo (75)`), [""]);
  feed(w, "\xff\xfa\xc9Char.Vitals { \xff\xff }\xff\xf0");
  assert.deepEqual(w.lua(null, `return GetInfo (75)`), ["Char.Vitals { \xff }"]);
  // Terminal type is answered by the decoder; its data is still the last.
  feed(w, "\xff\xfa\x18\x01\xff\xf0");
  assert.deepEqual(w.lua(null, `return GetInfo (75)`), ["\x01"]);
  w.lua(null, `Disconnect ()`);
  assert.deepEqual(w.lua(null, `return GetInfo (75)`), ["\x01"]);
  connect(w);
  assert.deepEqual(w.lua(null, `return GetInfo (75)`), [""]);
});

test("GetInfo (289) is the line count when IAC GA or IAC EOR last came", async () => {
  const w = await world({ connect: true });
  assert.deepEqual(w.lua(null, `return GetInfo (289)`), [0]);
  feed(w, "a\r\nb\r\nprompt> \xff\xf9");
  const total = w.lua(null, `return GetInfo (201), GetInfo (289)`) as [number, number];
  assert.equal(total[1], total[0]);
  feed(w, "c\r\nd\r\n");
  assert.deepEqual(w.lua(null, `return GetInfo (289)`), [total[1]]);
  feed(w, "e\r\n\xff\xef");
  const later = w.lua(null, `return GetInfo (201), GetInfo (289)`) as [number, number];
  assert.equal(later[1], later[0]);
  assert.ok(later[1] > total[1]);
});

test("GetInfo (108): a reconnect is wanted only while connected or after the MUD dropped", async () => {
  const w = await world();
  assert.deepEqual(w.lua(null, `return GetInfo (108)`), [true]);
  connect(w);
  assert.deepEqual(w.lua(null, `return GetInfo (108)`), [false]);
  w.lua(null, `Disconnect ()`);
  assert.deepEqual(w.lua(null, `return GetInfo (108)`), [true]);
  connect(w);
  w.core.submit({ kind: "disconnected" });
  w.loop.run();
  assert.deepEqual(w.lua(null, `return IsConnected (), GetInfo (108)`), [false, false]);
  // A connection that could not be made.
  w.core.submit({ kind: "connect" });
  w.loop.run();
  assert.deepEqual(w.lua(null, `return GetInfo (108)`), [false]);
  w.core.submit({ kind: "disconnected" });
  w.loop.run();
  assert.deepEqual(w.lua(null, `return GetInfo (108)`), [true]);
});

test("GetInfo (111) is the modified flag and (118) whether SetVariable was called; saving clears both", async () => {
  const w = await world();
  assert.deepEqual(w.lua(null, `return GetInfo (111), GetInfo (118)`), [false, false]);
  w.lua(P, `SetVariable ("hp", "10")`);
  assert.deepEqual(w.lua(null, `return GetInfo (111), GetInfo (118)`), [false, true]);
  w.lua(null, `SetChanged (true)`);
  assert.deepEqual(w.lua(null, `return GetInfo (111)`), [true]);
  assert.deepEqual(w.lua(null, `return Save ()`), [false]);
  assert.deepEqual(w.lua(null, `return GetInfo (111), GetInfo (118)`), [false, false]);
  // A name SetVariable refuses changes nothing.
  w.lua(null, `SetVariable ("bad name", "1")`);
  assert.deepEqual(w.lua(null, `return GetInfo (118)`), [false]);
  w.lua(null, `SetVariable ("ok", "1")`);
  assert.deepEqual(w.lua(null, `return GetInfo (118)`), [true]);
});

test("GetInfo (202) counts lines started without the focus; the first plays the new activity sound", async () => {
  let focused = true;
  const page = (): PageFacts => ({
    output: { width: 800, height: 600 },
    devicePixelRatio: 1,
    focused,
  });
  const w = await world({ page });
  w.lua(null, `SetAlphaOption ("new_activity_sound", "ding.wav")`);
  w.lua(null, `Note ("seen")`);
  assert.deepEqual(w.lua(null, `return GetInfo (202)`), [0]);
  focused = false;
  w.trace.length = 0;
  w.lua(null, `Note ("a") Note ("b")`);
  assert.deepEqual(w.lua(null, `return GetInfo (202)`), [2]);
  assert.deepEqual(
    w.trace.filter((t) => t.startsWith("sound")),
    ["sound ding.wav"],
  );
  focused = true;
  assert.deepEqual(w.lua(null, `return GetInfo (202)`), [0]);
  // "(No sound)" plays nothing.
  w.lua(null, `SetAlphaOption ("new_activity_sound", "(No sound)")`);
  focused = false;
  w.trace.length = 0;
  w.lua(null, `Note ("c")`);
  assert.deepEqual(w.lua(null, `return GetInfo (202)`), [1]);
  assert.deepEqual(
    w.trace.filter((t) => t.startsWith("sound")),
    [],
  );
});

test("GetInfo (231) is the open log file's size on the store, 0 with none open", async () => {
  let made: LogWriter | null = null;
  let store: TestWorld["storage"] | null = null;
  const writer: LogWriter = {
    open: (p, a) => (made ??= createLogWriter(store!)).open(p, a),
    write: (f, t) => made!.write(f, t),
    flush: (f) => made!.flush(f),
    close: (f) => made!.close(f),
    position: (f) => made!.position!(f),
  };
  const w = await world({ logWriter: writer });
  store = w.storage;
  assert.deepEqual(w.lua(null, `return GetInfo (231)`), [0]);
  assert.deepEqual(w.lua(null, `return OpenLog ("logs\\\\size.txt")`), [0]);
  assert.deepEqual(w.lua(null, `return GetInfo (231)`), [0]);
  w.lua(null, `WriteLog ("abc") WriteLog ("de")`);
  // Each line ends in CR LF in the file.
  assert.deepEqual(w.lua(null, `return GetInfo (231)`), [9]);
  w.lua(null, `CloseLog ()`);
  assert.deepEqual(w.lua(null, `return GetInfo (231)`), [0]);
});

test("GetInfo (233) and (234): seconds spent matching the owner's triggers and aliases", async () => {
  const w = await world({
    connect: true,
    items: `<triggers><trigger enabled="y" match="^(\\w+) (\\w+) (\\d+)$" regexp="y" name="t1" /></triggers>
<aliases><alias enabled="y" match="^zz(\\w*)$" regexp="y" name="a1" /></aliases>`,
  });
  assert.deepEqual(w.lua(null, `return GetInfo (233), GetInfo (234)`), [0, 0]);
  for (let i = 0; i < 300; i++) feed(w, `word${i} other ${i}\r\n`);
  for (let i = 0; i < 50; i++) w.type(`zz${i}`);
  const [triggers, aliases] = w.lua(null, `return GetInfo (233), GetInfo (234)`) as number[];
  assert.ok(typeof triggers === "number" && triggers > 0, `triggers ${triggers}`);
  assert.ok(typeof aliases === "number" && aliases > 0, `aliases ${aliases}`);
  // A plugin with no triggers or aliases of its own has spent nothing.
  assert.deepEqual(w.lua(P, `return GetInfo (233), GetInfo (234)`), [0, 0]);
});

const DEBUG_PLUGIN = `
dumps = {}
function OnPluginPacketDebug (s) table.insert (dumps, s) end
function count () return #dumps end
function get (i) return dumps [i] end
`;

test("packet debugging: off by default; on, each packet goes to the first plugin with OnPluginPacketDebug", async () => {
  const w = await world({
    connect: true,
    plugins: [
      { id: P, name: "First", script: DEBUG_PLUGIN, sequence: 1 },
      { id: Q, name: "Second", script: DEBUG_PLUGIN, sequence: 2 },
    ],
  });
  assert.deepEqual(w.lua(null, `return GetInfo (102)`), [false]);
  feed(w, "quiet\r\n");
  assert.deepEqual(w.lua(P, `return count ()`), [0]);
  w.core.setDebugPackets(true);
  assert.deepEqual(w.lua(null, `return GetInfo (102)`), [true]);
  feed(w, "hello, world: 0123456789\r\n");
  const [n, heading, first, second] = w.lua(P, `return count (), get (1), get (2), get (3)`) as [
    number,
    string,
    string,
    string,
  ];
  assert.equal(n, 3);
  assert.match(
    heading,
    /^\r\nIncoming packet: 2 \(26 bytes\) at [A-Z][a-z]+day, [A-Z][a-z]+ \d\d, \d{4}, \d{1,2}:\d\d:\d\d [AP]M\r\n\r\n$/,
  );
  assert.equal(first, "hello, world: 01   68 65 6c 6c 6f 2c 20 77 6f 72 6c 64 3a 20 30 31\r\n");
  assert.equal(second, "23456789..         32 33 34 35 36 37 38 39 0d 0a\r\n");
  assert.deepEqual(w.lua(Q, `return count ()`), [0], "only the first plugin");
  w.lua(null, `Send ("hi")`);
  const sent = w.lua(P, `return get (4), get (5)`) as string[];
  assert.match(sent[0]!, /^\r\nSent {2}packet: 1 \(4 bytes\) at /);
  assert.equal(sent[1], "hi..               68 69 0d 0a\r\n");
  w.core.setDebugPackets(false);
  feed(w, "quiet again\r\n");
  assert.deepEqual(w.lua(P, `return count ()`), [5]);
});

test("packet debugging with no plugin to take it appends to the packet debug notepad", async () => {
  const w = await world({ connect: true });
  w.core.setDebugPackets(true);
  w.trace.length = 0;
  feed(w, "ab");
  const pads = w.trace.filter((t) => t.startsWith("notepad"));
  assert.equal(pads.length, 2);
  assert.match(
    pads[0]!,
    /^notepad append Packet debug - Test World: "\\r\\nIncoming packet: 1 \(2 bytes\)/,
  );
  assert.equal(
    pads[1],
    `notepad append Packet debug - Test World: "ab                 61 62\\r\\n"`,
  );
});

test("a packet sent while the MUD has echo off is dumped without its bytes or their count", async () => {
  const w = await world({
    connect: true,
    plugins: [{ id: P, name: "First", script: DEBUG_PLUGIN }],
  });
  feed(w, "Password: \xff\xfb\x01");
  w.core.setDebugPackets(true);
  w.type("secret");
  const n = w.lua(P, `return count ()`)[0] as number;
  const last = w.lua(P, `return get (${n})`)[0] as string;
  assert.match(last, /^\r\nSent {2}packet: \d+ \(not shown: echo was off\) at /);
  const all = w.lua(P, `return table.concat (dumps)`)[0] as string;
  assert.ok(!all.includes("secret") && !all.includes("73 65 63"), "no password in the dump");
});

const SOUND_PLUGIN = `
played = {}
function OnPluginPlaySound (name) table.insert (played, name) return false end
function list () return table.concat (played, ",") end
`;

test("OnPluginPlaySound: the first plugin with it plays Sound's, a trigger's and the bell's sounds instead", async () => {
  const w = await world({
    connect: true,
    plugins: [
      { id: P, name: "First", script: SOUND_PLUGIN, sequence: 1 },
      { id: Q, name: "Second", script: SOUND_PLUGIN, sequence: 2 },
    ],
    items: `<triggers><trigger enabled="y" match="ring" sound="bell.wav" /></triggers>`,
  });
  w.trace.length = 0;
  // No such file, but a plugin took it (whatever it returned): played.
  assert.deepEqual(w.lua(null, `return Sound ("nothing.wav")`), [0]);
  assert.deepEqual(w.lua(null, `return Sound ("")`), [30003]);
  feed(w, "ring\r\n");
  w.lua(null, `SetOption ("enable_beeps", 1) SetAlphaOption ("beep_sound", "beep.wav")`);
  feed(w, "a\x07b\r\n");
  assert.deepEqual(w.lua(P, `return list ()`), ["nothing.wav,bell.wav,beep.wav"]);
  assert.deepEqual(w.lua(Q, `return list ()`), [""]);
  assert.deepEqual(
    w.trace.filter((t) => t.startsWith("sound")),
    [],
  );
});

test("without OnPluginPlaySound the page plays the sound; a sound asked for inside it is not offered again", async () => {
  const w = await world({
    connect: true,
    plugins: [
      {
        id: P,
        name: "Player",
        script: `
        asked = {}
        function OnPluginPlaySound (name)
          table.insert (asked, name)
          rc = Sound ("inner.wav")
        end`,
      },
    ],
    items: `<triggers><trigger enabled="y" match="ring" sound="bell.wav" /></triggers>`,
  });
  assert.deepEqual(w.lua(null, `return Sound ("x.wav")`), [0]);
  // The inner Sound went to the page, which has no such file.
  assert.deepEqual(w.lua(P, `return table.concat (asked, ","), rc`), ["x.wav", 30004]);
  const plain = await world({
    connect: true,
    items: `<triggers><trigger enabled="y" match="ring" sound="bell.wav" /></triggers>`,
  });
  plain.trace.length = 0;
  feed(plain, "ring\r\n");
  assert.deepEqual(
    plain.trace.filter((t) => t.startsWith("sound")),
    ["sound bell.wav"],
  );
  assert.deepEqual(plain.lua(null, `return Sound ("missing.wav")`), [30004]);
  // The bell plays nothing while beeps are off, or with no beep sound.
  plain.trace.length = 0;
  feed(plain, "\x07\r\n");
  plain.lua(null, `SetOption ("enable_beeps", 0) SetAlphaOption ("beep_sound", "beep.wav")`);
  feed(plain, "\x07\r\n");
  assert.deepEqual(
    plain.trace.filter((t) => t.startsWith("sound")),
    [],
  );
});
