// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// OnPluginWorldSettingsChanged through the engine's worker, the real VM,
// core and store. A change the page makes to the world's settings is told to
// every enabled plugin once it took effect. A refused change, a change to a
// plugin's items, the Plugins page's requests, a save and a script's own
// changes are not.

import assert from "node:assert/strict";
import { test } from "node:test";
import { PROTOCOL_VERSION } from "../protocol/envelope.ts";
import type { EngineToPage, PageToEngine } from "../protocol/messages.ts";
import type { PageState } from "../protocol/startup.ts";
import { DEFAULT_ANSI_NORMAL } from "./core/model.ts";
import { FakeClock, FakeLoop } from "./core/testing.test.ts";
import { FakeWireConnector } from "./net/fake-wire.ts";
import { packBundle } from "./storage/bundle.ts";
import { startStorage } from "./storage/start.ts";
import { loadVmHost } from "./vm-host/host.ts";
import { EngineWorker, type WorkerEdge } from "./worker-engine.ts";
import { SELFTEST_MODULES } from "./worker-selftest.ts";

const V = PROTOCOL_VERSION;
const latin1 = (b: Uint8Array): string => String.fromCharCode(...b);
const bytesOf = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0));

const A = "aaaaaaaaaaaaaaaaaaaaaaa1";
const B = "bbbbbbbbbbbbbbbbbbbbbbb2";
const C = "ccccccccccccccccccccccc3";

const WORLD = `<?xml version="1.0" encoding="iso-8859-1"?>
<!DOCTYPE muclient>
<muclient>
<world defaults="y" id="abcdefabcdefabcdefabcdef" name="One" site="testmud" port="4000"
 enable_scripts="y" script_language="Lua" script_prefix="/" />
<include name="a.xml" plugin="y" />
<include name="b.xml" plugin="y" />
<include name="c.xml" plugin="y" />
</muclient>
`;

/** A plugin that notes each settings change with the wrap column and ANSI colour 3 it then reads. */
function plugin(name: string, id: string): string {
  return `<?xml version="1.0" encoding="iso-8859-1"?>
<!DOCTYPE muclient>
<muclient>
<plugin name="${name}" author="t" id="${id}" language="Lua" purpose="t" save_state="n"
 date_written="2026-12-01 10:00:00" requires="4.00" version="1.0" sequence="5000">
</plugin>
<script><![CDATA[
function OnPluginWorldSettingsChanged ()
  Note ("${name} settings " .. GetOption ("wrap_column") .. " " .. GetNormalColour (3))
end
]]></script>
</muclient>
`;
}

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
  const entries = [
    { path: "worlds", kind: "folder" as const },
    { path: "worlds\\plugins", kind: "folder" as const },
    { path: "worlds\\one.mcl", kind: "file" as const, data: bytesOf(WORLD) },
    { path: "worlds\\plugins\\a.xml", kind: "file" as const, data: bytesOf(plugin("A", A)) },
    { path: "worlds\\plugins\\b.xml", kind: "file" as const, data: bytesOf(plugin("B", B)) },
    { path: "worlds\\plugins\\c.xml", kind: "file" as const, data: bytesOf(plugin("C", C)) },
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
  let id = 0;
  const r = {
    posted,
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
    /** The plugins' notes of a settings change, in the order they came. */
    heard(): string[] {
      return r.lines().filter((l) => / settings /.test(l));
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
  send({
    version: V,
    kind: "start",
    stopSignal: null,
    answerWindow: null,
    servedFrom: "http://127.0.0.1:8500/ui/index.html",
    found: { crossOriginIsolated: false, privateFileSystem: false, workers: true },
    page: PAGE,
  });
  await r.settle();
  send({ version: V, kind: "openWorld", file: bytesOf("worlds\\one.mcl") });
  await r.settle();
  // Plugin C is disabled, so it hears nothing.
  await r.lua(`EnablePlugin ("${C}", false)`);
  return r;
}

/** The notes that came after `before` of them. */
function since(r: { heard(): string[] }, before: number): string[] {
  return r.heard().slice(before);
}

const TRIGGER = {
  name: bytesOf("t1"),
  match: bytesOf("hello"),
  send: bytesOf("hi"),
  enabled: true,
};

test("each settings request that took effect is told once to every enabled plugin", async () => {
  const r = await opened();
  assert.deepEqual(r.heard(), [], "opening the world tells nothing");
  const plain = DEFAULT_ANSI_NORMAL[2] ?? 0;
  const colour = 0x123456;
  const steps: [Record<string, unknown>, number][] = [
    [{ op: "setOptions", owner: null, options: { wrap_column: 77 } }, plain],
    [
      { op: "setColours", colours: [{ table: "normal", which: 3, rgb: colour }], names: [] },
      colour,
    ],
    [{ op: "addItem", owner: null, type: "trigger", fields: TRIGGER }, colour],
    [
      {
        op: "updateItem",
        owner: null,
        type: "trigger",
        name: bytesOf("t1"),
        fields: { send: bytesOf("yo") },
      },
      colour,
    ],
    [
      { op: "enableItem", owner: null, type: "trigger", name: bytesOf("t1"), enabled: false },
      colour,
    ],
    [{ op: "deleteItem", owner: null, type: "trigger", name: bytesOf("t1") }, colour],
    [
      {
        op: "addItem",
        owner: null,
        type: "variable",
        fields: { name: bytesOf("v"), contents: bytesOf("1") },
      },
      colour,
    ],
    // The same value again still counts.
    [{ op: "setOptions", owner: null, options: { wrap_column: 77 } }, colour],
  ];
  for (const [request, rgb] of steps) {
    const before = r.heard().length;
    const reply = await r.ask(request);
    assert.equal(reply["outcome"], "ok", JSON.stringify(reply));
    assert.deepEqual(
      since(r, before),
      [`A settings 77 ${rgb}`, `B settings 77 ${rgb}`],
      String(request["op"]),
    );
  }
  // A colours file loaded is told too, with the colours it brought.
  const saved = await r.ask({ op: "saveColours", name: bytesOf("mine.mcc"), replace: false });
  assert.equal(saved["outcome"], "ok", JSON.stringify(saved));
  await r.lua("SetNormalColour (3, 255)");
  const before = r.heard().length;
  const loaded = await r.ask({ op: "loadColours", name: bytesOf("mine.mcc") });
  assert.equal(loaded["outcome"], "ok", JSON.stringify(loaded));
  assert.deepEqual(since(r, before), [`A settings 77 ${colour}`, `B settings 77 ${colour}`]);
});

test("the plugins hear of a change after the reply and after the end of the request's task", async () => {
  const r = await opened();
  const from = r.posted.length;
  const reply = await r.ask({ op: "setOptions", owner: null, options: { wrap: 0 } });
  assert.equal(reply["outcome"], "ok");
  const after = r.posted.slice(from);
  const replyAt = after.findIndex((m) => m.kind === "reply");
  const wrapAt = after.findIndex((m) => m.kind === "effect" && m.effect.effect === "wrapOutput");
  const heardAt = after.findIndex(
    (m) =>
      m.kind === "lines" &&
      m.changes.some((c) => c.op === "finish" && / settings /.test(latin1(c.line.text))),
  );
  assert.ok(replyAt >= 0 && wrapAt >= 0 && heardAt >= 0, JSON.stringify(after.map((m) => m.kind)));
  assert.ok(replyAt < heardAt && wrapAt < heardAt, `${replyAt} ${wrapAt} ${heardAt}`);
});

test("refused requests, plugins' items, the Plugins page, a save, a script's changes and ImportXML tell nothing", async () => {
  const r = await opened();
  const asks: [Record<string, unknown>, string][] = [
    [{ op: "setOptions", owner: null, options: { wrap_column: 99999 } }, "error"],
    [{ op: "setOptions", owner: null, options: { no_such_option: 1 } }, "error"],
    [{ op: "setColours", colours: [{ table: "normal", which: 9, rgb: 0 }], names: [] }, "error"],
    [{ op: "loadColours", name: bytesOf("missing.mcc") }, "error"],
    [{ op: "addItem", owner: null, type: "trigger", fields: { nonsense: 1 } }, "error"],
    [{ op: "deleteItem", owner: null, type: "alias", name: bytesOf("none") }, "error"],
    [
      { op: "enableItem", owner: null, type: "timer", name: bytesOf("none"), enabled: true },
      "error",
    ],
    [{ op: "addItem", owner: A, type: "trigger", fields: TRIGGER }, "ok"],
    [{ op: "updateItem", owner: A, type: "trigger", name: bytesOf("t1"), fields: {} }, "ok"],
    [{ op: "enableItem", owner: A, type: "trigger", name: bytesOf("t1"), enabled: false }, "ok"],
    [{ op: "deleteItem", owner: A, type: "trigger", name: bytesOf("t1") }, "ok"],
    [{ op: "enablePlugin", id: C, enabled: true }, "ok"],
    [{ op: "enablePlugin", id: C, enabled: false }, "ok"],
    [{ op: "reloadPlugin", id: B }, "ok"],
    [{ op: "saveWorld" }, "ok"],
  ];
  for (const [request, outcome] of asks) {
    const reply = await r.ask(request);
    assert.equal(reply["outcome"], outcome, JSON.stringify([request, reply]));
  }
  await r.lua(
    `SetOption ("wrap_column", 70) SetNormalColour (3, 255) AddTrigger ("t2", "x", "y", 1, -1, 0, "", "")`,
  );
  await r.lua(`ImportXML ("<triggers><trigger match='z' enabled='y'></trigger></triggers>")`);
  await r.lua(
    `Note ("script " .. GetOption ("wrap_column") .. " " .. GetNormalColour (3) .. " " .. #GetTriggerList ())`,
  );
  assert.ok(r.lines().includes("script 70 255 2"), JSON.stringify(r.lines()));
  assert.deepEqual(r.heard(), []);
});
