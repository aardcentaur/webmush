// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The unseen lines the page is told for the tab's icon: the teller's limit
// of four counts a second, with the last count always sent; and through
// the engine's worker with the real VM and core, the count rising while
// the page lacks the focus, cleared when it has the focus again, set by a
// script's SetUnseenLines, agreeing with GetInfo (202), and told as none
// when the world closes.

import assert from "node:assert/strict";
import { test } from "node:test";
import { PROTOCOL_VERSION } from "../protocol/envelope.ts";
import type { EngineToPage, PageToEngine } from "../protocol/messages.ts";
import type { PageState } from "../protocol/startup.ts";
import type { BundleEntry } from "./api/storage.ts";
import { FakeClock, FakeLoop } from "./core/testing.test.ts";
import { FakeWireConnector } from "./net/fake-wire.ts";
import { packBundle } from "./storage/bundle.ts";
import { startStorage } from "./storage/start.ts";
import { loadVmHost } from "./vm-host/host.ts";
import { EngineWorker, type WorkerEdge } from "./worker-engine.ts";
import { SELFTEST_MODULES } from "./worker-selftest.ts";
import { UNSEEN_GAP_MS, UnseenLinesTeller } from "./worker-unseen.ts";

// ---- the teller ---------------------------------------------------------------------------

function teller() {
  const clock = new FakeClock();
  const loop = new FakeLoop(clock);
  const sent: number[] = [];
  const t = new UnseenLinesTeller((n) => sent.push(n), clock, loop);
  return { t, sent, loop };
}

test("the first change is told at once; an unchanged count is not told again", () => {
  const { t, sent } = teller();
  t.update(0);
  assert.deepEqual(sent, [], "a world starts with none unseen, and the page knows it");
  t.update(1);
  assert.deepEqual(sent, [1]);
});

test("however fast the count changes, at most one count a gap, and the last always follows", () => {
  const { t, sent, loop } = teller();
  for (let i = 1; i <= 1000; i++) t.update(i);
  assert.deepEqual(sent, [1]);
  loop.advance(UNSEEN_GAP_MS - 10);
  assert.deepEqual(sent, [1]);
  loop.advance(10);
  assert.deepEqual(sent, [1, 1000]);
  // A steady stream over two seconds: no more than four a second.
  for (let ms = 0; ms < 2000; ms += 5) {
    t.update(2000 + ms);
    loop.advance(5, 5);
  }
  loop.advance(UNSEEN_GAP_MS);
  assert.ok(sent.length - 2 <= 2000 / UNSEEN_GAP_MS + 1, String(sent.length));
  assert.equal(sent.at(-1), 2000 + 1995);
});

test("a change that goes back to the count told before the gap ends is not sent", () => {
  const { t, sent, loop } = teller();
  t.update(3);
  t.update(4);
  t.update(3);
  loop.advance(UNSEEN_GAP_MS * 2);
  assert.deepEqual(sent, [3]);
});

test("a world closing with some unseen tells none at once; one opening forgets what waits", () => {
  const { t, sent, loop } = teller();
  t.update(5);
  t.update(6);
  t.clear();
  assert.deepEqual(sent, [5, 0]);
  loop.advance(UNSEEN_GAP_MS * 2);
  assert.deepEqual(sent, [5, 0], "the waiting 6 was dropped");
  t.clear();
  assert.deepEqual(sent, [5, 0], "none unseen: nothing to tell");
  t.update(2);
  assert.deepEqual(sent, [5, 0, 2]);
  t.update(3);
  t.reset();
  loop.advance(UNSEEN_GAP_MS * 2);
  t.update(0);
  assert.deepEqual(sent, [5, 0, 2], "after a reset nothing waits and the page counts none");
});

// ---- through the worker -------------------------------------------------------------------

const V = PROTOCOL_VERSION;
const bytesOf = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0));
const latin1 = (b: Uint8Array): string => String.fromCharCode(...b);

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

async function opened() {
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
  const settle = async () => {
    for (let i = 0; i < 50; i++) {
      await new Promise((done) => setTimeout(done, 1));
      loop.run();
    }
  };
  const r = {
    posted,
    send,
    settle,
    loop,
    /** Every count the page was told, in order. */
    counts(): number[] {
      return posted.flatMap((m) =>
        m.kind === "effect" && m.effect.effect === "unseenLines" ? [m.effect.count] : [],
      );
    },
    lines(): string[] {
      const out: string[] = [];
      for (const m of posted) {
        if (m.kind !== "lines") continue;
        for (const c of m.changes) if (c.op === "finish") out.push(latin1(c.line.text));
      }
      return out;
    },
    async focus(focused: boolean) {
      send({ version: V, kind: "pageState", page: { ...PAGE, focused } });
      await settle();
    },
    async lua(code: string) {
      send({
        version: V,
        kind: "command",
        text: bytesOf(`/${code}`),
        origin: "link",
        noteLine: true,
      });
      await settle();
    },
    async mud(text: string) {
      wires.last().receive(text);
      await settle();
    },
    /** Lets the gap pass, so a waiting count is told. */
    async gap() {
      loop.advance(UNSEEN_GAP_MS + 10);
      await settle();
    },
  };
  send({
    version: V,
    kind: "start",
    stopSignal: null,
    answerWindow: null,
    servedFrom: "http://127.0.0.1:8500/ui/index.html",
    found: { crossOriginIsolated: false, privateFileSystem: false, workers: true },
    page: PAGE,
  });
  await settle();
  send({ version: V, kind: "openWorld", file: bytesOf("worlds\\one.mcl") });
  await settle();
  send({ version: V, kind: "connect" });
  await settle();
  wires.last().connect();
  await settle();
  return r;
}

test("lines that arrive while the page lacks the focus are counted and told; the focus back clears them", async () => {
  const r = await opened();
  await r.mud("seen 1\r\nseen 2\r\n");
  assert.deepEqual(r.counts(), [], "lines seen are not counted");
  await r.focus(false);
  await r.mud("one\r\ntwo\r\nthree\r\nfour\r\nfive\r\n");
  await r.gap();
  assert.equal(r.counts().at(-1), 5);
  // The same count a script reads.
  await r.lua('Note("unseen " .. GetInfo(202))');
  await r.gap();
  assert.ok(r.lines().includes("unseen 5"), JSON.stringify(r.lines().slice(-4)));
  assert.equal(r.counts().at(-1), 6, "the note is a line too");
  await r.focus(true);
  await r.gap();
  assert.equal(r.counts().at(-1), 0);
  await r.lua('Note("unseen " .. GetInfo(202))');
  assert.ok(r.lines().includes("unseen 0"));
});

test("a script's SetUnseenLines sets the count the page is told", async () => {
  const r = await opened();
  await r.focus(false);
  await r.lua("SetUnseenLines(42)");
  await r.gap();
  assert.equal(r.counts().at(-1), 42);
  await r.mud("more\r\n");
  await r.gap();
  assert.equal(r.counts().at(-1), 43);
  await r.lua("SetUnseenLines(150)");
  await r.gap();
  assert.equal(r.counts().at(-1), 150);
  await r.focus(true);
  await r.gap();
  assert.equal(r.counts().at(-1), 0);
});

test("a flood while the page lacks the focus is told a few times a second, ending at the full count", async () => {
  const r = await opened();
  await r.focus(false);
  const before = r.counts().length;
  for (let i = 0; i < 20; i++) {
    await r.mud(`${"x\r\n".repeat(10)}`);
    r.loop.advance(50, 50);
  }
  await r.gap();
  const told = r.counts().slice(before);
  // Twenty bursts over a second: at most five counts, the last of them 200.
  assert.ok(told.length <= 1000 / UNSEEN_GAP_MS + 1, JSON.stringify(told));
  assert.equal(told.at(-1), 200);
});

test("the world closing with lines unseen tells the page none", async () => {
  const r = await opened();
  await r.focus(false);
  await r.mud("a\r\nb\r\n");
  await r.gap();
  assert.equal(r.counts().at(-1), 2);
  r.send({ version: V, kind: "closeWorld" });
  await r.settle();
  await r.gap();
  assert.equal(r.counts().at(-1), 0);
});
