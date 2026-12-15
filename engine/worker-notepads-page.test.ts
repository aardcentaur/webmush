// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Notepads through the engine's worker with a scripted page: the send-to
// targets reaching the page, the player's typing reaching `GetNotepadText`,
// appends while the player types, an edit made on replaced text dropped, the
// player's save and close (and a save the store refuses), and notepads
// outliving the world that made them.

import assert from "node:assert/strict";
import { test } from "node:test";
import { PROTOCOL_VERSION } from "../protocol/envelope.ts";
import type { EngineToPage, PageToEngine } from "../protocol/messages.ts";
import type { NotepadAction, NotepadChange } from "../protocol/notepads.ts";
import type { PageState } from "../protocol/startup.ts";
import type { BundleEntry } from "./api/storage.ts";
import { FakeClock, FakeLoop } from "./core/testing.test.ts";
import { FakeWireConnector } from "./net/fake-wire.ts";
import { packBundle } from "./storage/bundle.ts";
import { startStorage } from "./storage/start.ts";
import { loadVmHost } from "./vm-host/host.ts";
import { EngineWorker, type WorkerEdge } from "./worker-engine.ts";
import { SELFTEST_MODULES } from "./worker-selftest.ts";

const V = PROTOCOL_VERSION;
const enc = new TextEncoder();
const latin1 = (b: Uint8Array): string => String.fromCharCode(...b);
const bytesOf = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0));

const WORLD = (name: string) =>
  `<?xml version="1.0" encoding="iso-8859-1"?>
<!DOCTYPE muclient>
<muclient>
<world defaults="y" id="abcdefabcdefabcdefabcdef" name="${name}" site="testmud" port="4000"
 enable_scripts="y" script_language="Lua" script_prefix="/" />
<triggers>
<trigger name="jot" enabled="y" match="^jot (.*)$" regexp="y" send_to="5" sequence="100"><send>%1</send></trigger>
</triggers>
<aliases>
<alias name="pad" enabled="y" match="pad *" send_to="4" sequence="100"><send>%1</send></alias>
</aliases>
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
  const entries: BundleEntry[] = [
    { path: "worlds", kind: "folder" },
    { path: "worlds\\one.mcl", kind: "file", data: enc.encode(WORLD("One")) },
    { path: "worlds\\two.mcl", kind: "file", data: enc.encode(WORLD("Two")) },
  ];
  const edge: WorkerEdge = {
    post: (m) => posted.push(m),
    fetchBundle: () => Promise.resolve(packBundle(entries)),
    fetchClient: () => Promise.resolve({ status: 404, body: "" }),
    startStorage: async (options) => await startStorage({ ...options, backend: "memory" }),
    loadHost: (options) => loadVmHost(options),
    connector: () => new FakeWireConnector(),
    clock,
    loop,
    wait: (i32, index, value) => void Atomics.wait(i32, index, value, 0),
    glyphs: () => undefined,
    modules: SELFTEST_MODULES,
  };
  const worker = new EngineWorker(edge);
  const send = (m: PageToEngine): void => worker.receive(m);
  return {
    worker,
    posted,
    send,
    async settle() {
      for (let i = 0; i < 50; i++) {
        await new Promise((r) => setTimeout(r, 1));
        loop.run();
      }
    },
    changes(): NotepadChange[] {
      loop.run();
      return posted.flatMap((m) => (m.kind === "notepad" ? m.changes : []));
    },
    act(action: NotepadAction) {
      send({ version: V, kind: "notepadAction", action });
      loop.run();
    },
    /** Runs Lua in the open world, typed after the script prefix. */
    lua(code: string) {
      send({ version: V, kind: "command", text: bytesOf(`/${code}`), origin: "typed" });
      loop.run();
    },
    lines(): string[] {
      const out: string[] = [];
      for (const m of posted) {
        if (m.kind !== "lines") continue;
        for (const c of m.changes) if (c.op === "finish") out.push(latin1(c.line.text));
      }
      return out;
    },
  };
}

type Rig = ReturnType<typeof rig>;

async function open(r: Rig, file: string): Promise<void> {
  r.send({ version: V, kind: "openWorld", file: bytesOf(file) });
  await r.settle();
}

async function started(): Promise<Rig> {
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
  await open(r, "worlds\\one.mcl");
  return r;
}

/** The last line a script noted. */
const said = (r: Rig): string | undefined => r.lines().at(-1);

test("send-to targets from the worker's core reach the page; the player's typing reaches GetNotepadText", async () => {
  const r = await started();
  r.lua(`Simulate ("jot first\\r\\n")`);
  r.send({ version: V, kind: "command", text: bytesOf("pad hello"), origin: "typed" });
  await r.settle();
  const made = r.changes().filter((c) => c.op === "create");
  assert.deepEqual(
    made.map((c) => (c.op === "create" ? [latin1(c.title), latin1(c.text)] : [])),
    [
      ["Trigger: jot", "first\r\n"],
      ["Alias: pad", "hello\r\n"],
    ],
  );
  const id = made[0]!.id;
  // The player types at the start and presses Enter: the page sends the edit in bytes.
  r.act({ op: "edit", id, revision: 1, start: 0, end: 0, text: bytesOf("typed\r\n") });
  r.lua(`Note ((string.gsub (GetNotepadText ("Trigger: jot"), "\\r\\n", "|")))`);
  assert.equal(said(r), "typed|first|");
  r.lua(`Note (GetNotepadLength ("Trigger: jot"))`);
  assert.equal(said(r), "14");
});

test("appends while the player types: positions hold; an edit on replaced text is dropped", async () => {
  const r = await started();
  r.lua(`AppendToNotepad ("Buf", "abc")`);
  const id = r.changes().find((c) => c.op === "create")!.id;
  // The script appends twice; the page, not yet told, types at the end of what it had.
  r.lua(`AppendToNotepad ("Buf", "DEF") AppendToNotepad ("Buf", "GHI")`);
  r.act({ op: "edit", id, revision: 1, start: 3, end: 3, text: bytesOf("x") });
  r.lua(`Note (GetNotepadText ("Buf"))`);
  // Where the page will have it once the appends arrive at its end.
  assert.equal(said(r), "abcxDEFGHI");
  // A replace, then an edit the page made before it heard of it: dropped.
  r.lua(`ReplaceNotepad ("Buf", "new")`);
  const replaced = r
    .changes()
    .filter((c) => c.op === "replace")
    .at(-1);
  assert.ok(replaced?.op === "replace");
  r.act({ op: "edit", id, revision: replaced.revision - 1, start: 0, end: 1, text: bytesOf("") });
  r.lua(`Note (GetNotepadText ("Buf"))`);
  assert.equal(said(r), "new");
  // An edit outside the text is dropped too.
  r.act({ op: "edit", id, revision: replaced.revision, start: 2, end: 9, text: bytesOf("") });
  r.lua(`Note (GetNotepadText ("Buf"))`);
  assert.equal(said(r), "new");
});

test("the player's save and close; a refused save keeps the notepad open with the reason", async () => {
  const r = await started();
  r.lua(`SendToNotepad ("Keep", "text")`);
  const id = r.changes().find((c) => c.op === "create")!.id;
  r.act({ op: "save", id, path: bytesOf("kept.txt") });
  let saved = r
    .changes()
    .filter((c) => c.op === "saved")
    .at(-1);
  assert.ok(saved?.op === "saved");
  assert.deepEqual(
    [latin1(saved.path ?? new Uint8Array()), saved.problem],
    ["C:\\MUSHclient\\kept.txt", null],
  );
  const props = r
    .changes()
    .filter((c) => c.op === "properties")
    .at(-1);
  assert.ok(props?.op === "properties");
  assert.equal(props.properties.modified, false);
  // A close whose save the store refuses: still open, and why.
  r.act({ op: "close", id, save: bytesOf("bad|name.txt") });
  saved = r
    .changes()
    .filter((c) => c.op === "saved")
    .at(-1);
  assert.ok(saved?.op === "saved");
  assert.match(saved.problem ?? "", /cannot be used as a name/);
  assert.equal(r.changes().filter((c) => c.op === "close").length, 0);
  // Closed without saving.
  r.act({ op: "close", id, save: null });
  assert.deepEqual(
    r.changes().filter((c) => c.op === "close"),
    [{ op: "close", id }],
  );
  r.lua(`Note (tostring (GetNotepadList ()))`);
  assert.equal(said(r), "nil");
});

test("notepads outlive their world; the next world finds only its own, and lists all with true", async () => {
  const r = await started();
  r.lua(`SendToNotepad ("Mine", "from one")`);
  const id = r.changes().find((c) => c.op === "create")!.id;
  r.send({ version: V, kind: "closeWorld" });
  await r.settle();
  const unrelated = r
    .changes()
    .filter((c) => c.op === "properties" && c.id === id)
    .at(-1);
  assert.ok(unrelated?.op === "properties");
  assert.equal(unrelated.properties.related, false);
  await open(r, "worlds\\two.mcl");
  r.lua(`Note (tostring (GetNotepadList ()), " ", GetNotepadList (true)[1])`);
  assert.equal(said(r), "nil Mine");
  r.lua(`Note (GetNotepadLength ("Mine"))`);
  assert.equal(said(r), "0");
  // Appending makes this world its own, a second notepad of that title.
  r.lua(`AppendToNotepad ("Mine", "from two") Note (#GetNotepadList (true))`);
  assert.equal(said(r), "2");
  // The player can still edit and close the first world's notepad.
  r.act({ op: "edit", id, revision: 1, start: 0, end: 4, text: bytesOf("FROM") });
  r.act({ op: "close", id, save: null });
  r.lua(`Note (#GetNotepadList (true), " ", GetNotepadText ("Mine"))`);
  assert.equal(said(r), "1 from two");
});
