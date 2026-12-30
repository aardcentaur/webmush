// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The engine's worker without a browser: the real VM, the real store (on
// memory), the real core and world functions, with a scripted page (what the
// worker posts is recorded; the page's answers to dialogs are written into
// the answer window from inside `post`), the scripted fake wire, and a
// clock and event loop the test drives.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";
import { ANSWER_STATUS, ANSWER_WINDOW } from "../protocol/ask.ts";
import { requestStop, STOP_SIGNAL } from "../protocol/stop.ts";
import { Worker } from "node:worker_threads";
import { encodeAnswer } from "../protocol/answer.ts";
import { PROTOCOL_VERSION } from "../protocol/envelope.ts";
import { FILE_BLOCK } from "../protocol/file-block.ts";
import type { EngineToPage, PageToEngine } from "../protocol/messages.ts";
import { blockCells, decodeValueList, THREAD_BLOCK } from "../protocol/thread.ts";
import type { PageState } from "../protocol/startup.ts";
import type { SettingsResponse } from "../protocol/client-settings.ts";
import type {
  BundleEntry,
  Storage,
  StorageStartOptions,
  StorageStartResult,
  StorageUsage,
} from "./api/storage.ts";
import { FakeClock, FakeLoop } from "./core/testing.test.ts";
import { zlib } from "./net/support.test.ts";
import { FakeWireConnector } from "./net/fake-wire.ts";
import { packBundle, unpackBundle } from "./storage/bundle.ts";
import { fakeOrigin, originFiles } from "./storage/fake-opfs.ts";
import { limitHandles, SAFARI_MEASURED } from "./storage/handle-limit.ts";
import { MemoryBackend } from "./storage/memory-backend.ts";
import { startStorage } from "./storage/start.ts";
import { loadVmHost } from "./vm-host/host.ts";
import { loadKillableVmHost } from "./vm-host/test-build.ts";
import {
  closeReason,
  EngineWorker,
  listWorlds,
  type FileWorkerLink,
  type WorkerEdge,
  worldName,
} from "./worker-engine.ts";
import { SESSION_REGISTRIES } from "./script/registries.ts";
import { SELFTEST_MODULES } from "./worker-selftest.ts";
import { PRODUCTION_MODULES } from "./modules/index.ts";
import type { ReplacementModules } from "./script/preload.ts";
import { tinyFixedFon } from "./miniwin/fon-build.test.ts";
import { buildTtf } from "./miniwin/ttf-build.test.ts";
import { encodeBmp } from "./miniwin/images.ts";

const V = PROTOCOL_VERSION;
const enc = new TextEncoder();
const latin1 = (b: Uint8Array): string => String.fromCharCode(...b);
const PLUGIN_ID = "0123456789abcdef01234567";

const WORLD = `<?xml version="1.0" encoding="iso-8859-1"?>
<!DOCTYPE muclient>
<muclient>
<world defaults="y" id="abcdefabcdefabcdefabcdef" name="Test &amp; World" site="testmud" port="4000"
 enable_scripts="y" script_language="Lua" />
<include name="p.xml" plugin="y" />
</muclient>
`;

const PLUGIN = `<?xml version="1.0" encoding="iso-8859-1"?>
<!DOCTYPE muclient>
<muclient>
<plugin name="P" author="t" id="${PLUGIN_ID}" language="Lua" purpose="t" save_state="n"
 date_written="2026-12-01 10:00:00" requires="4.00" version="1.0" sequence="5000">
</plugin>
<triggers>
<trigger name="hello" enabled="y" match="^hello (\\w+)$" regexp="y" script="on_hello" sequence="100" />
</triggers>
<aliases>
<alias name="ask" enabled="y" match="ask" script="on_ask" sequence="100" />
<alias name="mod" enabled="y" match="mod" script="on_mod" sequence="100" />
<alias name="hi" enabled="y" match="hi" send_to="12" sequence="100" ><send>Send("hi there")</send></alias>
<alias name="die" enabled="y" match="die" script="on_die" sequence="100" />
<alias name="chain" enabled="y" match="chain" script="on_chain" sequence="100" />
<alias name="loop" enabled="y" match="loop" script="on_loop" sequence="100" />
<alias name="wait" enabled="y" match="wait" script="on_wait" sequence="100" />
<alias name="outer" enabled="y" match="outer" script="on_outer" sequence="100" />
<alias name="inner" enabled="y" match="inner" script="on_loop" sequence="100" />
<alias name="write" enabled="y" match="write" script="on_write" sequence="100" />
<alias name="logon" enabled="y" match="logon" script="on_logon" sequence="100" />
<alias name="logbig" enabled="y" match="logbig" script="on_logbig" sequence="100" />
<alias name="logoff" enabled="y" match="logoff" script="on_logoff" sequence="100" />
</aliases>
<script><![CDATA[
function on_hello(name, line, w) SetVariable("who", w[1]); Note("got " .. GetVariable("who")) end
function on_ask() Note("answer [" .. tostring(utils.inputbox("Name?", "T", "")) .. "]") end
function on_mod() local m = require "webmush.selftest"; Note("mod " .. m.add(2, 3)); GetFrame("x") end
-- Nests with pcall until something gives: on the test build with its
-- nesting limit raised, the browser's (here Node's) stack.
function nest() local ok, e = pcall(nest) if not ok then error(e, 0) end end
function on_die() nest(); Note("survived") end
-- Nests inside a coroutine, then calls itself through CallPlugin, round after
-- round: the nested call starts where the coroutine is, so the rounds share
-- one budget and the chain ends in an ordinary error.
function chain(round)
  local co = coroutine.create(function()
    local function deep(n)
      if n >= 185 then
        local ok, rc, msg = pcall(CallPlugin, "${PLUGIN_ID}", "chain", round + 1)
        if not ok then refused = refused or rc
        elseif rc ~= 0 then refused = refused or msg end
        rounds = math.max(rounds, round)
        return
      end
      local ok, e = pcall(deep, n + 1)
      if not ok then error(e, 0) end
    end
    deep(1)
  end)
  local ok, e = coroutine.resume(co)
  if not ok then innermost = innermost or e; error(e, 0) end
  return 0
end
function on_loop() while true do end end
function on_wait() local ok = pcall(utils.inputbox, "Name?", "T", "") Note("after the dialog") while true do end end
function on_outer() Execute("inner") Note("after inner") end
function on_write()
  local f = assert(io.open("big.txt", "w")) f:write(string.rep("x", 30000)) f:close()
end
function on_logon() Note("open " .. OpenLog("logs\\\\session.txt", false)) WriteLog("first line") end
function on_logbig()
  Note("write " .. WriteLog(string.rep("y", 100000)))
  Simulate(string.rep("z", 100000) .. "\\n")
  Note("log open " .. tostring(IsLogOpen()))
end
function on_logoff() WriteLog("second") Note("close " .. CloseLog()) end
function on_chain()
  rounds, refused, innermost = 0, nil, nil
  pcall(chain, 1)
  Note("chain: " .. rounds .. " rounds; " .. tostring(innermost))
end
]]></script>
</muclient>
`;

function bundle(files: Readonly<Record<string, string>> = {}): Uint8Array {
  const entries: BundleEntry[] = [
    { path: "worlds", kind: "folder" },
    { path: "worlds\\plugins", kind: "folder" },
    ...[
      { path: "worlds\\test.mcl", kind: "file" as const, data: enc.encode(WORLD) },
      { path: "worlds\\plugins\\p.xml", kind: "file" as const, data: enc.encode(PLUGIN) },
    ].filter((e) => !(e.path in files)),
    ...Object.entries(files).map(([path, t]) => ({
      path,
      kind: "file" as const,
      data: Uint8Array.from(t, (c) => c.charCodeAt(0)),
    })),
  ];
  return packBundle(entries);
}

const PAGE: PageState = {
  output: { width: 800, height: 400, columns: 100, rows: 25 },
  font: { family: "monospace", size: 14, charWidth: 8, lineHeight: 16 },
  focused: true,
  colourScheme: "dark",
  devicePixelRatio: 1,
};

interface Rig {
  readonly worker: EngineWorker;
  readonly posted: EngineToPage[];
  readonly wires: FakeWireConnector;
  readonly loop: FakeLoop;
  readonly clock: FakeClock;
  /** The text of every line the worker sent, finished or not. */
  lines(): string[];
  kinds(): string[];
  /** Runs the core's loop and waits for promises, until nothing changes. */
  settle(): Promise<void>;
  send(m: PageToEngine): void;
}

function rig(
  o: {
    storage?: (
      bundle: readonly BundleEntry[],
      options: StorageStartOptions,
      files: FileWorkerLink | null,
    ) => Promise<StorageStartResult>;
    /** The memory backend to start the store on (to open the same store again, or fill it). */
    backend?: MemoryBackend;
    /** What the store reports about keeping the data, in place of memory's answer. */
    kept?: { readonly persistent: boolean; readonly evictionProtected: boolean | null };
    loadFails?: boolean;
    bundle?: Uint8Array | string;
    answer?: string;
    /** How the page ends a dialog: answers it (default), or stops the script
     * waiting in it, as the page's stop control does, with or without disable. */
    dialog?: "answer" | "stop" | "stop-and-disable";
    /** The VM's test build with its nesting limit raised: a script can kill it. */
    killable?: boolean;
    /** What a test hook forces (the edge's `forced`). */
    forced?: readonly ("no-storage" | "not-persistent" | "no-dialogs" | "no-stop")[];
    /** More files in the bundle, by path, one byte per character. */
    files?: Readonly<Record<string, string>>;
    /** Replacement modules in place of the self-test's. */
    modules?: ReplacementModules;
    /** The server's answers to `GET client`, one per request, the last repeated (default: 404). */
    client?: readonly SettingsResponse[];
  } = {},
): Rig {
  const clock = new FakeClock();
  const loop = new FakeLoop(clock);
  const posted: EngineToPage[] = [];
  const wires = new FakeWireConnector();
  let clientAsked = 0;
  const edge: WorkerEdge = {
    post: (m) => {
      posted.push(m);
      // The page answers a dialog at once, in one piece.
      const window = pageWindow;
      if (m.kind === "ask" && window !== null && o.dialog !== undefined && o.dialog !== "answer") {
        // the stop control: the stop signal with its detail, then "stopped"
        requestStop(new Int32Array(pageStop!), o.dialog === "stop-and-disable");
        const h = new Int32Array(window, 0, 16);
        Atomics.store(h, ANSWER_WINDOW.ASK, m.id);
        Atomics.store(h, ANSWER_WINDOW.STATUS, ANSWER_STATUS.stopped);
        Atomics.store(h, ANSWER_WINDOW.TOTAL, 0);
        Atomics.store(h, ANSWER_WINDOW.OFFSET, 0);
        Atomics.store(h, ANSWER_WINDOW.LENGTH, 0);
        Atomics.store(h, ANSWER_WINDOW.SIGNAL, ANSWER_WINDOW.SIGNAL_READY);
      } else if (m.kind === "ask" && window !== null) {
        const h = new Int32Array(window, 0, 16);
        const bytes = encodeAnswer(enc.encode(o.answer ?? "Frodo"));
        new Uint8Array(window, ANSWER_WINDOW.HEADER_BYTES, bytes.length).set(bytes);
        Atomics.store(h, ANSWER_WINDOW.ASK, m.id);
        Atomics.store(h, ANSWER_WINDOW.STATUS, ANSWER_STATUS.answered);
        Atomics.store(h, ANSWER_WINDOW.TOTAL, bytes.length);
        Atomics.store(h, ANSWER_WINDOW.OFFSET, 0);
        Atomics.store(h, ANSWER_WINDOW.LENGTH, bytes.length);
        Atomics.store(h, ANSWER_WINDOW.SIGNAL, ANSWER_WINDOW.SIGNAL_READY);
      }
    },
    fetchBundle: () => Promise.resolve(o.bundle ?? bundle(o.files)),
    fetchClient: () => {
      const answers = o.client ?? [{ status: 404, body: "" }];
      clientAsked++;
      return Promise.resolve(answers[Math.min(clientAsked, answers.length) - 1]!);
    },
    startStorage: async (options, files) => {
      if (o.storage) return o.storage(options.bundle, options, files);
      const started = await startStorage(
        { ...options, backend: "memory" },
        o.backend === undefined ? {} : { memory: o.backend },
      );
      return started.kind === "started" && o.kept ? { ...started, ...o.kept } : started;
    },
    loadHost: (options) =>
      o.loadFails
        ? Promise.reject(new Error("no module"))
        : o.killable
          ? loadKillableVmHost(options)
          : loadVmHost(options),
    connector: () => wires,
    clock,
    loop,
    wait: (i32, index, value) => void Atomics.wait(i32, index, value, 0),
    glyphs: () => undefined,
    modules: o.modules ?? SELFTEST_MODULES,
    ...(o.forced === undefined ? {} : { forced: o.forced }),
  };
  const worker = new EngineWorker(edge);
  const text = (): string[] => {
    const byId = new Map<number, string>();
    for (const m of posted) {
      if (m.kind !== "lines") continue;
      for (const c of m.changes) {
        if (c.op === "open" || c.op === "finish") byId.set(c.line.id, latin1(c.line.text));
      }
    }
    return [...byId.values()];
  };
  return {
    worker,
    posted,
    wires,
    loop,
    clock,
    lines: text,
    kinds: () => posted.map((m) => m.kind),
    async settle() {
      for (let i = 0; i < 50; i++) {
        await new Promise((r) => setTimeout(r, 1));
        loop.run();
      }
    },
    send: (m) => worker.receive(m),
  };
}

/** The answer window the last `start` gave the worker: the page answers through it. */
let pageWindow: SharedArrayBuffer | null = null;
/** The stop signal the last `start` gave the worker. */
let pageStop: SharedArrayBuffer | null = null;

function start(shared = true): PageToEngine {
  pageWindow = shared ? new SharedArrayBuffer(ANSWER_WINDOW.BYTES) : null;
  pageStop = shared ? new SharedArrayBuffer(STOP_SIGNAL.BYTES) : null;
  return {
    version: V,
    kind: "start",
    stopSignal: pageStop,
    answerWindow: pageWindow,
    servedFrom: "http://127.0.0.1:8500/ui/index.html",
    found: { crossOriginIsolated: shared, privateFileSystem: false, workers: true },
    page: PAGE,
  };
}

const last = <K extends EngineToPage["kind"]>(r: Rig, kind: K) =>
  r.posted.filter((m) => m.kind === kind).at(-1) as Extract<EngineToPage, { kind: K }> | undefined;

async function openWorld(r: Rig): Promise<void> {
  r.send(start());
  await r.settle();
  const ready = last(r, "ready");
  assert.ok(ready, `no ready: ${JSON.stringify(r.kinds())}`);
  r.send({ version: V, kind: "openWorld", file: ready.worlds[0]!.file });
  await r.settle();
}

test("start: the store from the bundle, the VM's limits logged, ready with the worlds", async () => {
  const r = rig();
  r.send(start());
  await r.settle();
  const ready = last(r, "ready");
  assert.ok(ready);
  assert.deepEqual(
    ready.worlds.map((w) => [latin1(w.file), latin1(w.name), latin1(w.target)]),
    [["worlds\\test.mcl", "Test & World", "testmud"]],
  );
  // on memory: nothing will be saved, and the page must say so
  assert.deepEqual(ready.degraded, ["no-storage"]);
  const limits = r.posted.find((m) => m.kind === "log" && m.text.startsWith("vm limits "));
  assert.match(
    (limits as { text: string }).text,
    /"detected":"node","column":"chromium","luaNesting":200/,
  );
});

test("start without shared memory: no dialogs, no stop", async () => {
  const r = rig();
  r.send(start(false));
  await r.settle();
  assert.deepEqual(last(r, "ready")?.degraded, ["no-storage", "no-dialogs", "no-stop"]);
});

test("start refused when another tab holds the store, and on a module or store failure", async () => {
  const refused = rig({
    storage: () => Promise.resolve({ kind: "refused", message: "open elsewhere" }),
  });
  refused.send(start());
  await refused.settle();
  assert.deepEqual(last(refused, "failed"), {
    version: V,
    kind: "failed",
    reason: "elsewhere",
    message: "open elsewhere",
  });
  const broken = rig({ storage: () => Promise.resolve({ kind: "failed", message: "damaged" }) });
  broken.send(start());
  await broken.settle();
  assert.equal(last(broken, "failed")?.reason, "storage");
  const noModule = rig({ loadFails: true });
  noModule.send(start());
  await noModule.settle();
  assert.equal(last(noModule, "failed")?.reason, "module");
  assert.match(last(noModule, "failed")?.message ?? "", /no module/);
});

test("a damaged or missing bundle leaves the store empty, with the reason logged", async () => {
  for (const b of ["404 here", new Uint8Array([1, 2, 3])]) {
    const r = rig({ bundle: b });
    r.send(start());
    await r.settle();
    assert.deepEqual(last(r, "ready")?.worlds, []);
    assert.ok(r.posted.some((m) => m.kind === "log" && /bundle/.test(m.text)));
  }
});

test("another protocol version is refused; an unknown kind is logged and ignored", () => {
  const r = rig();
  r.send({ version: 999, kind: "start" } as unknown as PageToEngine);
  assert.equal(last(r, "failed")?.reason, "version");
  r.send({ version: V, kind: "dance" } as unknown as PageToEngine);
  r.send("nonsense" as unknown as PageToEngine);
  assert.equal(r.posted.filter((m) => m.kind === "log" && /ignored/.test(m.text)).length, 2);
});

test("a world opens, connects to the target its site names, and runs a trigger", async () => {
  const r = rig();
  await openWorld(r);
  const status = last(r, "status");
  assert.equal(status?.world.state, "open");
  assert.equal(status?.world.state === "open" ? latin1(status.world.name) : "", "Test & World");
  r.send({ version: V, kind: "connect" });
  await r.settle();
  const wire = r.wires.last();
  assert.equal(wire.target, "testmud");
  assert.equal(last(r, "status")?.connection.state, "connecting");
  wire.connect();
  await r.settle();
  assert.equal(last(r, "status")?.connection.state, "connected");
  wire.receive("hello world\r\n");
  await r.settle();
  assert.ok(r.lines().includes("hello world"));
  assert.ok(r.lines().includes("got world"), JSON.stringify(r.lines()));
  // a command whose script sends to the MUD
  r.send({ version: V, kind: "command", text: enc.encode("hi"), origin: "typed" });
  await r.settle();
  assert.match(latin1(wire.sentBytes()), /hi there\r\n/);
  // the MUD closes: the status says why
  wire.closeFromProxy(4000, "mud closed");
  await r.settle();
  assert.deepEqual(last(r, "status")?.connection, {
    state: "closed",
    reason: { kind: "mud-closed", code: 4000 },
    at: r.clock.now(),
  });
});

test("a dialog: ask, paused, the page's answer back to Lua, resumed", async () => {
  const r = rig({ answer: "Sam" });
  await openWorld(r);
  r.send({ version: V, kind: "command", text: enc.encode("ask"), origin: "typed" });
  await r.settle();
  const at = r.kinds().indexOf("ask");
  assert.deepEqual(r.kinds().slice(at, at + 3), ["ask", "paused", "resumed"]);
  assert.ok(r.lines().includes("answer [Sam]"), JSON.stringify(r.lines()));
  assert.equal(r.worker.asks.length, 1);
});

test("requests: answered between tasks; missing functions counted; no world, no items", async () => {
  const r = rig();
  r.send(start());
  await r.settle();
  r.send({ version: V, kind: "request", id: 1, request: { op: "listPlugins" } });
  r.send({ version: V, kind: "request", id: 2, request: { op: "apiCoverage" } });
  await r.settle();
  assert.equal((last(r, "reply") as { outcome: string }).outcome, "ok");
  const noWorld = r.posted.find((m) => m.kind === "reply" && m.id === 1);
  assert.deepEqual((noWorld as { error: unknown }).error, {
    code: "failed",
    message: "No world is open.",
  });

  r.send({ version: V, kind: "openWorld", file: enc.encode("worlds\\test.mcl") });
  await r.settle();
  r.send({ version: V, kind: "command", text: enc.encode("mod"), origin: "typed" });
  await r.settle();
  assert.ok(r.lines().includes("mod 5"), "the replacement module answers");
  const ask = (id: number, request: unknown) =>
    r.send({ version: V, kind: "request", id, request } as PageToEngine);
  ask(3, { op: "listItems", type: "alias", owner: PLUGIN_ID });
  ask(4, { op: "getItem", type: "trigger", owner: PLUGIN_ID, name: enc.encode("hello") });
  ask(5, { op: "listPlugins" });
  ask(6, { op: "apiCoverage" });
  ask(7, { op: "storageUsage" });
  ask(8, { op: "getItem", type: "variable", owner: PLUGIN_ID, name: enc.encode("nobody") });
  ask(9, { op: "saveWorld" });
  // nothing is answered until the core runs its tasks
  assert.equal(r.posted.filter((m) => m.kind === "reply").length, 2);
  await r.settle();
  const reply = (id: number) =>
    r.posted.find((m) => m.kind === "reply" && m.id === id) as unknown as Record<string, unknown>;
  const names = (reply(3)["result"] as { names: Uint8Array[] }).names.map(latin1);
  assert.deepEqual(names, [
    "ask",
    "chain",
    "die",
    "hi",
    "inner",
    "logbig",
    "logoff",
    "logon",
    "loop",
    "mod",
    "outer",
    "wait",
    "write",
  ]);
  assert.equal(
    latin1((reply(4)["result"] as { item: Record<string, Uint8Array> }).item["match"]!),
    "^hello (\\w+)$",
  );
  assert.deepEqual(
    (reply(5)["result"] as { plugins: { id: string }[] }).plugins.map((p) => p.id),
    [PLUGIN_ID],
  );
  // Counted in all, and by the plugin whose script called it.
  const coverage = reply(6)["result"] as {
    missing: unknown;
    byOwner: { owner: string | null; name: Uint8Array; missing: unknown }[];
  };
  assert.deepEqual(coverage.missing, [{ name: "GetFrame", calls: 1 }]);
  assert.deepEqual(
    coverage.byOwner.map((o) => [o.owner, latin1(o.name), o.missing]),
    [[PLUGIN_ID, "P", [{ name: "GetFrame", calls: 1 }]]],
  );
  assert.equal(reply(7)["outcome"], "ok");
  assert.equal((reply(8)["error"] as { code: string }).code, "not-found");
  assert.equal(reply(9)["outcome"], "ok", JSON.stringify(reply(9)));
  assert.deepEqual(reply(9)["result"], { savedAt: r.clock.now() });
});

test("after the module dies: restarting, pending requests restarted, the world back, the wire kept", async () => {
  // The production module's limits keep every script from killing it, so
  // the test build with its nesting limit raised stands in for it here.
  const r = rig({ killable: true });
  await openWorld(r);
  r.send({ version: V, kind: "connect" });
  await r.settle();
  const wire = r.wires.last();
  wire.connect();
  await r.settle();
  // queued behind the command that kills the module
  r.send({ version: V, kind: "command", text: enc.encode("die"), origin: "typed" });
  r.send({ version: V, kind: "request", id: 41, request: { op: "listPlugins" } });
  await r.settle();
  assert.ok(!r.lines().includes("survived"), "the script nested without dying");
  const restarting = last(r, "engineRestarting");
  assert.ok(restarting, JSON.stringify(r.kinds()));
  const replies = r.posted.filter((m) => m.kind === "reply" && m.id === 41);
  assert.deepEqual(
    replies.map((m) => (m as { outcome: string }).outcome),
    ["restarted"],
  );
  const restarted = last(r, "engineRestarted");
  assert.ok(restarted);
  assert.equal(restarted.disabled?.item.type, "alias");
  assert.equal(latin1(restarted.disabled?.item.name ?? new Uint8Array()), "die");
  assert.ok(r.worker.hosts.length >= 2, "a new VM was loaded");
  // the wire was never closed, and the world works again
  assert.equal(wire.state, "connected");
  wire.receive("hello again\r\n");
  await r.settle();
  assert.ok(r.lines().includes("got again"), JSON.stringify(r.lines()));

  // the page enables the disabled alias again, as the engine names it
  const enable = (id: number, owner: string | null, name: string, enabled = true) =>
    r.send({
      version: V,
      kind: "request",
      id,
      request: { op: "enableItem", type: "alias", owner, name: enc.encode(name), enabled },
    });
  const reply = (id: number) =>
    r.posted.find((m) => m.kind === "reply" && m.id === id) as unknown as Record<string, unknown>;
  const before = await aliasEnabled(r, "die");
  enable(42, restarted.disabled?.plugin?.id ?? null, latin1(restarted.disabled!.item.name));
  enable(43, PLUGIN_ID, "nothing");
  enable(44, "ffffffffffffffffffffffff", "die");
  enable(45, PLUGIN_ID, "HI", false);
  await r.settle();
  assert.equal(before, false);
  assert.equal(reply(42)["outcome"], "ok", JSON.stringify(reply(42)));
  assert.equal((reply(42)["result"] as { item: { enabled: boolean } }).item.enabled, true);
  assert.equal(await aliasEnabled(r, "die"), true);
  assert.equal((reply(43)["error"] as { code: string }).code, "not-found");
  assert.equal((reply(44)["error"] as { code: string }).code, "not-found");
  // by label in another case, and disabling too
  assert.equal(reply(45)["outcome"], "ok");
  assert.equal(await aliasEnabled(r, "hi"), false);
});

/** Whether the plugin's alias `name` is enabled, by a getItem request. */
async function aliasEnabled(r: Rig, name: string): Promise<boolean> {
  const id = 700 + r.posted.length;
  r.send({
    version: V,
    kind: "request",
    id,
    request: { op: "getItem", type: "alias", owner: PLUGIN_ID, name: enc.encode(name) },
  });
  await r.settle();
  const reply = r.posted.find((m) => m.kind === "reply" && m.id === id) as unknown as {
    result: { item: { enabled: boolean } };
  };
  return reply.result.item.enabled;
}

test("the production module: a coroutine calling its own plugin round after round ends in an error", async () => {
  const r = rig();
  await openWorld(r);
  r.send({ version: V, kind: "command", text: enc.encode("chain"), origin: "typed" });
  await r.settle();
  assert.equal(last(r, "engineRestarting"), undefined, "the module did not die");
  const said = r.lines().find((l) => l.startsWith("chain: ")) ?? "";
  assert.match(said, /^chain: \d+ rounds; .*C stack overflow/, JSON.stringify(r.lines()));
  assert.equal(r.worker.hosts.length, 1);
});

/**
 * The page's stop control from another thread, as the page is: waits until
 * a run has been going for `afterMs`, then writes the detail and the request
 * into the stop signal (protocol/stop.ts `requestStop`, here restated in
 * plain JavaScript because the thread runs no TypeScript). Resolves with the
 * run it asked to stop.
 */
function stopperThread(
  signal: SharedArrayBuffer,
  disable: boolean,
  afterMs = 150,
): Promise<number> {
  const code = `
const { workerData, parentPort } = require("node:worker_threads");
const i32 = new Int32Array(workerData.signal);
const nap = new Int32Array(new SharedArrayBuffer(4));
let since = 0, run = 0;
for (let i = 0; i < 4000; i++) {
  const now = Atomics.load(i32, ${STOP_SIGNAL.RUNNING});
  if (now !== 0 && now === run) {
    if (Date.now() - since >= workerData.afterMs) {
      Atomics.store(i32, ${STOP_SIGNAL.DETAIL}, workerData.disable ? 1 : 0);
      Atomics.store(i32, ${STOP_SIGNAL.REQUEST}, now);
      parentPort.postMessage(now);
      process.exit(0);
    }
  } else { run = now; since = Date.now(); }
  Atomics.wait(nap, 0, 0, 5);
}
parentPort.postMessage(0);`;
  const w = new Worker(code, { eval: true, workerData: { signal, disable, afterMs } });
  return new Promise((resolve, reject) => {
    w.once("message", (run) => resolve(run as number));
    w.once("error", reject);
  });
}

/** What the page saw of a stop: the notices, and whether `alias` is still on. */
async function afterStop(r: Rig, alias: string) {
  const notices = r.posted
    .filter((m) => m.kind === "notify")
    .map((m) => {
      const n = (m as { notice: { notice: string; source?: { item: { name: Uint8Array } } } })
        .notice;
      return `${n.notice} ${n.source ? latin1(n.source.item.name) : ""}`;
    });
  const id = 900 + r.posted.length;
  r.send({
    version: V,
    kind: "request",
    id,
    request: { op: "getItem", type: "alias", owner: PLUGIN_ID, name: enc.encode(alias) },
  });
  await r.settle();
  const reply = r.posted.find((m) => m.kind === "reply" && m.id === id) as unknown as {
    result: { item: { enabled: boolean } };
  };
  return { notices, enabled: reply.result.item.enabled };
}

for (const disable of [false, true]) {
  const what = disable ? "stop and disable" : "stop only";
  test(`${what}, from another thread, while a script loops`, async () => {
    const r = rig();
    await openWorld(r);
    r.send({ version: V, kind: "connect" });
    await r.settle();
    const wire = r.wires.last();
    wire.connect();
    await r.settle();
    const stopper = stopperThread(pageStop!, disable);
    r.send({ version: V, kind: "command", text: enc.encode("loop"), origin: "typed" });
    await r.settle();
    assert.ok((await stopper) > 0, "the stopper saw the run");
    const seen = await afterStop(r, "loop");
    assert.deepEqual(seen.notices, disable ? ["stopped loop", "disabled loop"] : ["stopped loop"]);
    assert.equal(seen.enabled, !disable);
    if (disable) {
      // a second "loop" is no longer an alias: it goes to the MUD as typed
      r.send({ version: V, kind: "command", text: enc.encode("loop"), origin: "typed" });
      await r.settle();
      assert.match(latin1(wire.sentBytes()), /loop\r\n$/);
    }
    assert.equal(r.worker.hosts.length, 1, "the module lives");
  });

  test(`${what}, while a script waits in a dialog`, async () => {
    const r = rig({ dialog: disable ? "stop-and-disable" : "stop" });
    await openWorld(r);
    r.send({ version: V, kind: "command", text: enc.encode("wait"), origin: "typed" });
    await r.settle();
    assert.equal(last(r, "resumed")?.status, "stopped");
    assert.ok(!r.lines().includes("after the dialog"), "the script ended at the dialog");
    const seen = await afterStop(r, "wait");
    assert.deepEqual(seen.notices, disable ? ["stopped wait", "disabled wait"] : ["stopped wait"]);
    assert.equal(seen.enabled, !disable);
  });

  test(`${what}, while a script loops inside a nested call`, async () => {
    const r = rig();
    await openWorld(r);
    const stopper = stopperThread(pageStop!, disable);
    r.send({ version: V, kind: "command", text: enc.encode("outer"), origin: "typed" });
    await r.settle();
    assert.ok((await stopper) > 0);
    assert.ok(!r.lines().includes("after inner"));
    const outer = await afterStop(r, "outer");
    const inner = await afterStop(r, "inner");
    // the item that started the run is switched off when asked; the one it
    // called is not
    assert.equal(outer.enabled, !disable);
    assert.equal(inner.enabled, true, JSON.stringify([outer, inner]));
    assert.deepEqual(
      outer.notices.filter((n) => n.startsWith("disabled")),
      disable ? ["disabled outer"] : [],
    );
  });
}

test("small conversions: a world's name, a close reason, the worlds folder", async () => {
  assert.equal(worldName(enc.encode('<world a="1" name="A &lt;b&gt;">')), "A <b>");
  assert.equal(worldName(enc.encode("<plugin name='x'>")), null);
  assert.deepEqual(closeReason({ kind: "ping-timeout", code: 4005 }), {
    kind: "ping-timeout",
    code: 4005,
  });
  const s = await startStorage({ backend: "memory", bundle: [] });
  assert.equal(s.kind, "started");
  if (s.kind === "started") assert.deepEqual(listWorlds(s.storage), []);
});

// --- Worlds, options, items, files, the store's notices, window size, logs --

/** Sends a request and returns its reply once the engine has answered. */
async function ask(r: Rig, request: unknown): Promise<Record<string, unknown>> {
  const id = 5000 + r.posted.length;
  r.send({ version: V, kind: "request", id, request } as PageToEngine);
  await r.settle();
  const reply = r.posted.find((m) => m.kind === "reply" && m.id === id);
  assert.ok(reply, `no reply to ${JSON.stringify(request)}`);
  return reply as unknown as Record<string, unknown>;
}

const errorCode = (reply: Record<string, unknown>): string =>
  (reply["error"] as { code: string } | undefined)?.code ?? `ok: ${JSON.stringify(reply)}`;

test("worlds: made with no world open, refused for bad names and targets, listed, opened, deleted", async () => {
  const backend = new MemoryBackend();
  const r = rig({ backend });
  r.send(start());
  await r.settle();
  const make = (name: string, target = "amethyst", encoding?: string) =>
    ask(r, {
      op: "createWorld",
      name: enc.encode(name),
      target: enc.encode(target),
      ...(encoding ? { encoding } : {}),
    });
  for (const bad of ["", "   ", "a/b", 'say "hi"', "tab\there", "x".repeat(101), "TEST & world"]) {
    assert.equal(errorCode(await make(bad)), "rejected", bad);
  }
  assert.equal(errorCode(await make("Fine", "no spaces allowed")), "rejected");
  assert.equal(errorCode(await make("Fine", "")), "rejected");
  const made = await make("  Dragon Lands ", "amethyst", "utf-8");
  assert.equal(made["outcome"], "ok", JSON.stringify(made));
  const world = (made["result"] as { world: Record<string, Uint8Array> }).world;
  assert.deepEqual(
    [latin1(world["file"]!), latin1(world["name"]!), latin1(world["target"]!)],
    ["worlds\\Dragon Lands.mcl", "Dragon Lands", "amethyst"],
  );
  assert.equal(errorCode(await make("dragon LANDS")), "rejected", "names ignore ASCII case");

  // the file: MUSHclient's XML with the name, the site and the encoding, no password
  const file = await ask(r, { op: "readFile", path: enc.encode("worlds\\Dragon Lands.mcl") });
  const xml = latin1((file["result"] as { data: Uint8Array }).data);
  assert.match(xml, /^<\?xml version="1.0" encoding="iso-8859-1"\?>/);
  assert.match(xml, /\bname="Dragon Lands"/);
  assert.match(xml, /\bsite="amethyst"/);
  assert.match(xml, /\butf_8="y"/);
  assert.match(xml, /\bid="[0-9a-f]{24}"/);
  assert.ok(!/password|connect_text/.test(xml), "no password or connect text");

  const listed = await ask(r, { op: "listWorlds" });
  const worlds = (
    listed["result"] as { worlds: { name: Uint8Array; target: Uint8Array }[] }
  ).worlds.map((w) => [latin1(w.name), latin1(w.target)]);
  assert.deepEqual(worlds, [
    ["Dragon Lands", "amethyst"],
    ["Test & World", "testmud"],
  ]);

  // it opens, in its encoding, and connects to its target
  r.send({ version: V, kind: "openWorld", file: world["file"]! });
  await r.settle();
  const status = last(r, "status");
  assert.equal(status?.world.state, "open", JSON.stringify(status));
  assert.equal(status?.world.state === "open" ? status.world.encoding : "", "utf-8");
  r.send({ version: V, kind: "connect" });
  await r.settle();
  assert.equal(r.wires.last().target, "amethyst");

  // not deleted while open; other paths refused; a missing one not found
  const del = (f: string) => ask(r, { op: "deleteWorld", file: enc.encode(f) });
  assert.equal(errorCode(await del("worlds\\Dragon Lands.mcl")), "rejected");
  assert.equal(errorCode(await del("worlds\\plugins\\p.xml")), "rejected");
  assert.equal(errorCode(await del("lua\\x.mcl")), "rejected");
  assert.equal(errorCode(await del("worlds\\Nowhere.mcl")), "not-found");

  // a page reload: a new engine on the same store lists it, opens it, connects
  const again = rig({ backend });
  again.send(start());
  await again.settle();
  assert.deepEqual(
    last(again, "ready")?.worlds.map((w) => latin1(w.name)),
    ["Dragon Lands", "Test & World"],
  );
  again.send({ version: V, kind: "openWorld", file: world["file"]! });
  await again.settle();
  assert.equal(last(again, "status")?.world.state, "open");
  again.send({ version: V, kind: "connect" });
  await again.settle();
  assert.equal(again.wires.last().target, "amethyst");

  // closed, it can be deleted; the bundle's world is hidden by deleting it
  r.send({ version: V, kind: "closeWorld" });
  await r.settle();
  assert.equal((await del("worlds\\Dragon Lands.mcl"))["outcome"], "ok");
  assert.equal(errorCode(await del("worlds\\Dragon Lands.mcl")), "not-found");
  assert.equal((await del("worlds\\test.mcl"))["outcome"], "ok");
  assert.deepEqual(((await ask(r, { op: "listWorlds" }))["result"] as { worlds: [] }).worlds, []);
});

test("options: the world's values for the input line, the buffer and the keypad; set with checks", async () => {
  const r = rig();
  await openWorld(r);
  const got = await ask(r, { op: "getOptions", owner: null });
  const o = (got["result"] as { options: Record<string, number | Uint8Array> }).options;
  for (const name of [
    "arrows_change_history",
    "arrow_keys_wrap",
    "arrow_recalls_partial",
    "alt_arrow_recalls_partial",
    "auto_repeat",
    "confirm_before_replacing_typing",
    "save_deleted_command",
    "escape_deletes_input",
  ])
    assert.equal(typeof o[name], "number", name);
  assert.equal(o["history_lines"], 1000);
  assert.equal(o["max_output_lines"], 5000);
  assert.equal(o["keypad_enable"], 1);
  assert.equal(latin1(o["keypad:0"] as Uint8Array), "look");
  assert.equal(latin1(o["keypad:+"] as Uint8Array), "down");
  assert.equal(latin1(o["keypad:Ctrl+5"] as Uint8Array), "");
  assert.equal(Object.keys(o).filter((k) => k.startsWith("keypad:")).length, 30);
  assert.equal(latin1(o["site"] as Uint8Array), "testmud");
  assert.ok(!("password" in o) && !("proxy_password" in o));

  const set = await ask(r, { op: "setOptions", owner: null, options: { history_lines: 500 } });
  assert.equal(
    (set["result"] as { options: Record<string, number> }).options["history_lines"],
    500,
  );
  const set2 = (options: unknown) => ask(r, { op: "setOptions", owner: null, options });
  assert.equal(errorCode(await set2({ history_lines: 5 })), "rejected");
  assert.equal(errorCode(await set2({ history_lines: enc.encode("5") })), "rejected");
  assert.equal(errorCode(await set2({ no_such_option: 1 })), "rejected");
  assert.equal(errorCode(await set2({ "keypad:Enter": enc.encode("x") })), "rejected");
  assert.equal(errorCode(await set2({ "keypad:0": 1 })), "rejected");
  assert.equal(errorCode(await set2({ password: enc.encode("x") })), "rejected");
  assert.equal(errorCode(await ask(r, { op: "getOptions", owner: PLUGIN_ID })), "rejected");
  // nothing changed by a refused set
  const after = await ask(r, { op: "getOptions", owner: null });
  assert.equal(
    (after["result"] as { options: Record<string, number> }).options["history_lines"],
    500,
  );
});

test("items: a trigger and a variable added, changed and deleted; a bad field refused", async () => {
  const r = rig();
  await openWorld(r);
  const added = await ask(r, {
    op: "addItem",
    type: "trigger",
    owner: null,
    fields: { name: enc.encode("seen"), match: enc.encode("you see *"), send: enc.encode("look") },
  });
  assert.equal(added["outcome"], "ok", JSON.stringify(added));
  const item = (added["result"] as { item: Record<string, unknown> }).item;
  assert.equal(latin1(item["match"] as Uint8Array), "you see *");
  assert.equal(item["enabled"], true, "absent fields take MUSHclient's defaults");
  assert.equal(
    errorCode(await ask(r, { op: "addItem", type: "trigger", owner: null, fields: { colour: 1 } })),
    "rejected",
  );
  assert.equal(
    errorCode(
      await ask(r, {
        op: "addItem",
        type: "trigger",
        owner: null,
        fields: { name: enc.encode("seen"), match: enc.encode("x") },
      }),
    ),
    "rejected",
    "a label already in use",
  );
  const updated = await ask(r, {
    op: "updateItem",
    type: "trigger",
    owner: null,
    name: enc.encode("seen"),
    fields: { sequence: 50, enabled: false },
  });
  const u = (updated["result"] as { item: Record<string, unknown> }).item;
  assert.deepEqual([u["sequence"], u["enabled"]], [50, false]);
  // A label that is not a valid name is refused, and nothing changes.
  assert.equal(
    errorCode(
      await ask(r, {
        op: "updateItem",
        type: "trigger",
        owner: null,
        name: enc.encode("seen"),
        fields: { name: enc.encode("1 bad") },
      }),
    ),
    "rejected",
  );
  // A label may be changed, as MUSHclient's dialog allows: filed under the new one.
  const renamed = await ask(r, {
    op: "updateItem",
    type: "trigger",
    owner: null,
    name: enc.encode("seen"),
    fields: { name: enc.encode("other") },
  });
  assert.equal(renamed["outcome"], "ok", JSON.stringify(renamed));
  const listed = await ask(r, { op: "listItems", type: "trigger", owner: null });
  assert.deepEqual((listed["result"] as { names: Uint8Array[] }).names.map(latin1), ["other"]);
  assert.equal(
    (await ask(r, { op: "deleteItem", type: "trigger", owner: null, name: enc.encode("other") }))[
      "outcome"
    ],
    "ok",
  );
  assert.equal(
    errorCode(
      await ask(r, { op: "deleteItem", type: "trigger", owner: null, name: enc.encode("other") }),
    ),
    "not-found",
  );

  const v = { name: enc.encode("hp"), contents: enc.encode("100") };
  assert.equal(
    (await ask(r, { op: "addItem", type: "variable", owner: null, fields: v }))["outcome"],
    "ok",
  );
  assert.equal(
    errorCode(await ask(r, { op: "addItem", type: "variable", owner: null, fields: v })),
    "rejected",
  );
  assert.equal(
    errorCode(
      await ask(r, {
        op: "addItem",
        type: "variable",
        owner: null,
        fields: { name: enc.encode("1bad"), contents: enc.encode("") },
      }),
    ),
    "rejected",
  );
  await ask(r, {
    op: "updateItem",
    type: "variable",
    owner: null,
    name: enc.encode("hp"),
    fields: { contents: enc.encode("42") },
  });
  const read = await ask(r, {
    op: "getItem",
    type: "variable",
    owner: null,
    name: enc.encode("hp"),
  });
  assert.equal(latin1((read["result"] as { item: { contents: Uint8Array } }).item.contents), "42");
  assert.equal(
    (await ask(r, { op: "deleteItem", type: "variable", owner: null, name: enc.encode("hp") }))[
      "outcome"
    ],
    "ok",
  );
});

test("plugins: disabled, enabled, reloaded, removed and installed again; a line's details", async () => {
  const r = rig();
  await openWorld(r);
  const p = (reply: Record<string, unknown>) =>
    (reply["result"] as { plugin: { id: string; enabled: boolean; file: Uint8Array } }).plugin;
  const off = await ask(r, { op: "enablePlugin", id: PLUGIN_ID, enabled: false });
  assert.equal(p(off).enabled, false);
  assert.equal(p(await ask(r, { op: "enablePlugin", id: PLUGIN_ID, enabled: true })).enabled, true);
  const reloaded = await ask(r, { op: "reloadPlugin", id: PLUGIN_ID });
  assert.equal(p(reloaded).id, PLUGIN_ID, JSON.stringify(reloaded));
  assert.match(latin1(p(reloaded).file), /p\.xml$/i);
  assert.equal((await ask(r, { op: "removePlugin", id: PLUGIN_ID }))["outcome"], "ok");
  assert.equal(errorCode(await ask(r, { op: "removePlugin", id: PLUGIN_ID })), "not-found");
  const installed = await ask(r, {
    op: "installPlugin",
    file: enc.encode("worlds\\plugins\\p.xml"),
  });
  assert.equal(p(installed).id, PLUGIN_ID, JSON.stringify(installed));
  assert.equal(
    errorCode(await ask(r, { op: "installPlugin", file: enc.encode("worlds\\plugins\\none.xml") })),
    "not-found",
  );

  r.send({ version: V, kind: "command", text: enc.encode("mod"), origin: "typed" });
  await r.settle();
  const lines = r.posted.flatMap((m) => (m.kind === "lines" ? m.changes : []));
  const mod = lines.find((c) => c.op === "finish" && latin1(c.line.text) === "mod 5");
  assert.ok(mod && mod.op === "finish");
  const got = await ask(r, { op: "getLine", id: mod.line.id });
  const line = (got["result"] as { line: { text: Uint8Array; kind: string; ended: boolean } }).line;
  assert.deepEqual([latin1(line.text), line.kind, line.ended], ["mod 5", "note", true]);
  assert.deepEqual(await ask(r, { op: "getLine", id: 999999 }).then((x) => x["result"]), {
    line: null,
  });
});

test("files: an import planned and run, a file and the layer exported, a zip imported", async () => {
  const r = rig();
  r.send(start());
  await r.settle();
  const world = enc.encode(WORLD.replace("Test &amp; World", "Imported"));
  const files = [
    { name: enc.encode("Old.mcl"), data: world },
    { name: enc.encode("notes.txt"), data: enc.encode("hi") },
  ];
  const planned = await ask(r, { op: "planImport", files });
  const plan = planned["result"] as {
    files: { source: Uint8Array; target: Uint8Array; status: string; reason: string | null }[];
  };
  assert.deepEqual(
    plan.files.map((f) => [latin1(f.source), latin1(f.target), f.status]),
    [
      ["Old.mcl", "C:\\MUSHclient\\worlds\\Old.mcl", "new"],
      ["notes.txt", "", "refused"],
    ],
  );
  assert.match(plan.files[1]?.reason ?? "", /choose a folder/);
  const run = await ask(r, { op: "importFiles", files, replace: [] });
  const done = run["result"] as { written: Uint8Array[]; kept: Uint8Array[]; failed: unknown[] };
  assert.deepEqual(done.written.map(latin1), ["C:\\MUSHclient\\worlds\\Old.mcl"]);
  assert.equal(done.failed.length, 1);
  // a second time: there is a file, kept unless the player chose to replace it
  const kept = await ask(r, { op: "importFiles", files: files.slice(0, 1), replace: [] });
  assert.deepEqual((kept["result"] as { kept: Uint8Array[] }).kept.map(latin1), [
    "C:\\MUSHclient\\worlds\\Old.mcl",
  ]);
  const into = await ask(r, {
    op: "importFiles",
    folder: enc.encode("sounds"),
    files: files.slice(1),
    replace: "all",
  });
  assert.deepEqual((into["result"] as { written: Uint8Array[] }).written.map(latin1), [
    "C:\\MUSHclient\\sounds\\notes.txt",
  ]);
  const listed = await ask(r, { op: "listWorlds" });
  assert.ok(
    (listed["result"] as { worlds: { name: Uint8Array }[] }).worlds.some(
      (w) => latin1(w.name) === "Imported",
    ),
  );

  const one = await ask(r, { op: "exportFile", path: enc.encode("worlds\\old.MCL") });
  const f = one["result"] as { name: Uint8Array; data: Uint8Array };
  assert.equal(latin1(f.name), "Old.mcl", "the stored name");
  assert.deepEqual(f.data, world);
  assert.equal(
    errorCode(await ask(r, { op: "exportFile", path: enc.encode("nothing.txt") })),
    "not-found",
  );

  const zipped = await ask(r, { op: "exportZip", folder: new Uint8Array(0), layers: "player" });
  const zip = (zipped["result"] as { zip: Uint8Array }).zip;
  assert.equal(latin1(zip.subarray(0, 2)), "PK");
  // the layer's zip, into another store: the MUSHclient folder is recognised
  const other = rig();
  other.send(start());
  await other.settle();
  const back = await ask(other, { op: "importZip", zip, replace: "all" });
  const written = (back["result"] as { written: Uint8Array[] }).written.map(latin1);
  assert.ok(written.includes("C:\\MUSHclient\\worlds\\Old.mcl"), JSON.stringify(written));
  assert.ok(written.includes("C:\\MUSHclient\\sounds\\notes.txt"));
  void unpackBundle;
});

test("files: listed and deleted; paths start at the install folder whatever ChangeDir did", async () => {
  const r = rig();
  await openWorld(r);
  const run = async (command: string) => {
    r.send({ version: V, kind: "command", text: enc.encode(command), origin: "typed" });
    await r.settle();
  };
  const b = (t: string) => enc.encode(t);
  const reason = (reply: Record<string, unknown>): string =>
    (reply["error"] as { message: string } | undefined)?.message ?? `ok: ${JSON.stringify(reply)}`;
  await ask(r, {
    op: "importFiles",
    folder: b("sounds"),
    files: [{ name: b("ding.wav"), data: b("RIFF") }],
    replace: "all",
  });
  // A script makes another folder current: what the page names does not move.
  await ask(r, { op: "setOptions", owner: null, options: { script_prefix: b("/") } });
  await run("/ChangeDir ('C:\\\\MUSHclient\\\\worlds')");
  await run("/Note ('cwd ' .. GetInfo (68))");
  assert.ok(r.lines().includes("cwd C:\\MUSHclient\\worlds\\"), JSON.stringify(r.lines()));
  const read = await ask(r, { op: "readFile", path: b("sounds\\ding.wav") });
  assert.equal(latin1((read["result"] as { data: Uint8Array }).data), "RIFF");
  const exported = await ask(r, { op: "exportFile", path: b("sounds/ding.wav") });
  assert.equal(latin1((exported["result"] as { name: Uint8Array }).name), "ding.wav");
  const full = await ask(r, { op: "readFile", path: b("C:\\MUSHclient\\sounds\\ding.wav") });
  assert.equal(full["outcome"], "ok");
  const drive = await ask(r, { op: "readFile", path: b("C:ding.wav") });
  assert.equal(errorCode(drive), "rejected");

  type Listed = { path: Uint8Array; size: number; layer: string }[];
  const list = async (folder?: string) => {
    const reply = await ask(r, {
      op: "listFiles",
      ...(folder === undefined ? {} : { folder: b(folder) }),
    });
    return reply["outcome"] === "ok"
      ? (reply["result"] as { files: Listed }).files.map((f) => [latin1(f.path), f.size, f.layer])
      : reply;
  };
  assert.deepEqual(await list(), [
    ["sounds\\ding.wav", 4, "player"],
    ["worlds\\plugins\\p.xml", PLUGIN.length, "bundle"],
    ["worlds\\test.mcl", WORLD.length, "bundle"],
  ]);
  assert.deepEqual(await list("worlds\\plugins"), [
    ["worlds\\plugins\\p.xml", PLUGIN.length, "bundle"],
  ]);
  assert.equal(errorCode(await ask(r, { op: "listFiles", folder: b("nothing") })), "not-found");
  assert.equal(
    errorCode(await ask(r, { op: "listFiles", folder: b("worlds\\test.mcl") })),
    "rejected",
  );

  // The client's own file is deleted as any other; refused: a folder, the
  // open world's file, a loaded plugin's file, an open log.
  const del = (path: string) => ask(r, { op: "deleteFile", path: b(path) });
  const loaded = await del("worlds\\plugins\\p.xml");
  assert.equal(errorCode(loaded), "rejected");
  assert.match(reason(loaded), /is the file of a loaded plugin \(P\)/);
  assert.equal(errorCode(await del("sounds")), "rejected");
  await ask(r, { op: "saveWorld" });
  // Saved, the world's file is the player's: refused now because it is open.
  const saved = (await list("worlds")) as unknown[][];
  assert.deepEqual(saved.at(-1)?.[2], "player");
  const open = await del("worlds\\test.mcl");
  assert.equal(errorCode(open), "rejected");
  assert.match(reason(open), /open world's file/);
  // The log's own path is the script's, relative to the current folder.
  await run("/ChangeDir ('C:\\\\MUSHclient')");
  await run("logon");
  const logging = await del("logs\\session.txt");
  assert.equal(errorCode(logging), "rejected");
  assert.match(reason(logging), /is open \(a log being written/);
  await run("logoff");
  assert.equal((await del("logs\\session.txt"))["outcome"], "ok");
  const gone = await del("logs\\session.txt");
  assert.equal(errorCode(gone), "not-found");
  assert.equal(reason(gone), "There is no file or folder logs\\session.txt.");
  assert.equal((await del("sounds\\ding.wav"))["outcome"], "ok");
  assert.deepEqual(await list("sounds"), []);
  // The plugin removed (its aliases go with it), its file is deleted as any other.
  assert.equal((await ask(r, { op: "removePlugin", id: PLUGIN_ID }))["outcome"], "ok");
  const own = await del("worlds\\plugins\\p.xml");
  assert.equal(own["outcome"], "ok");
  assert.deepEqual(await list("worlds\\plugins"), []);
});

test("refusals are plain sentences, without the C library's words or an exception's name", async () => {
  const r = rig();
  r.send(start());
  await r.settle();
  const b = (t: string) => enc.encode(t);
  const zip = await ask(r, { op: "importZip", zip: b("not a zip"), replace: "all" });
  const failed = (zip["result"] as { failed: { source: Uint8Array; reason: string }[] }).failed;
  assert.deepEqual(
    failed.map((f) => f.reason),
    ["The zip file is damaged: it is not a zip file."],
  );
  const replies = [
    await ask(r, { op: "readFile", path: b("missing.txt") }),
    await ask(r, { op: "exportFile", path: b("bad|name.txt") }),
    await ask(r, { op: "exportFile", path: b("worlds") }),
    await ask(r, { op: "deleteFile", path: b("worlds") }),
    await ask(r, { op: "getOptions", owner: null }),
    await ask(r, { op: "createWorld", name: b(""), target: b("x") }),
    await ask(r, { op: "deleteWorld", file: b("worlds\\none.mcl") }),
  ];
  const messages = replies.map((x) => (x["error"] as { message: string }).message);
  assert.deepEqual(messages, [
    "There is no file or folder missing.txt.",
    "bad|name.txt cannot be used as a name: Windows does not allow it.",
    "worlds is a folder, not a file.",
    "worlds is a folder; only files can be deleted here.",
    "No world is open.",
    "A world needs a name.",
    "There is no world file worlds\\none.mcl.",
  ]);
  for (const m of messages) {
    assert.ok(!/^(Invalid argument|No such file|Permission denied|File exists)|Error:/.test(m), m);
    assert.match(m, /\.$/);
  }
  const plan = await ask(r, {
    op: "planImport",
    files: [
      { name: b("a.txt"), data: b("1") },
      { name: b("A.TXT"), data: b("2") },
    ],
    folder: b("notes"),
  });
  const reasons = (plan["result"] as { files: { reason: string | null }[] }).files.map(
    (f) => f.reason,
  );
  assert.deepEqual(reasons, [
    null,
    "Another file of this import has the same name (Windows does not tell upper and lower case " +
      "apart).",
  ]);
});

test("storage that has stopped stays stopped when a check of its level ends afterwards", async () => {
  const block = new SharedArrayBuffer(FILE_BLOCK.BYTES);
  let link: FileWorkerLink | null = null;
  let noSpace = (): void => {};
  let release = (): void => {};
  let hold = false;
  const held = new Promise<void>((done) => {
    release = done;
  });
  const storage = async (
    entries: readonly BundleEntry[],
    options: StorageStartOptions,
    files: FileWorkerLink | null,
  ) => {
    link = files;
    noSpace = options.onNoSpace ?? noSpace;
    const started = await startStorage({ ...options, bundle: entries, backend: "memory" });
    if (started.kind !== "started") return started;
    const real = started.storage;
    // the store, with its usage kept waiting while `hold` is set
    const slow = new Proxy(real, {
      get(target, name) {
        if (name === "usage") {
          return async () => {
            const u = await target.usage();
            if (hold) await held;
            return u;
          };
        }
        const value: unknown = Reflect.get(target, name, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    return { ...started, storage: slow };
  };
  const r = rig({ storage });
  r.send({ ...start(), fileBlock: block } as PageToEngine);
  await r.settle();
  assert.ok(last(r, "ready"));
  // a check of the level is under way when the file worker falls silent
  hold = true;
  noSpace();
  (link as FileWorkerLink | null)?.onSilent();
  assert.equal(last(r, "storageSpace")?.level, "stopped");
  release();
  await r.settle();
  assert.equal(last(r, "storageSpace")?.level, "stopped");
  assert.equal(r.posted.filter((m) => m.kind === "storageSpace").length, 1);
});

test("the page's file block reaches the storage's start, and its silence is logged as an error", async () => {
  const block = new SharedArrayBuffer(FILE_BLOCK.BYTES);
  const given: (FileWorkerLink | null)[] = [];
  const storage = async (
    entries: readonly BundleEntry[],
    options: StorageStartOptions,
    files: FileWorkerLink | null,
  ) => {
    given.push(files);
    return await startStorage({ ...options, bundle: entries, backend: "memory" });
  };
  const run = async (message: PageToEngine, forced?: readonly "no-storage"[]) => {
    const r = rig({ storage, ...(forced === undefined ? {} : { forced }) });
    r.send(message);
    await r.settle();
    assert.ok(last(r, "ready"));
    return r;
  };
  const r = await run({ ...start(), fileBlock: block } as PageToEngine);
  assert.equal(given[0]?.block, block);
  const errors = () => r.posted.filter((m) => m.kind === "log" && m.level === "error");
  assert.deepEqual(errors(), []);
  given[0].onSilent();
  assert.deepEqual(
    errors().map((m) => (m.kind === "log" ? m.text : "")),
    [
      "storage has stopped answering. Reload the page to start it again. " +
        "Nothing already saved is lost.",
    ],
  );
  // and the page is told, so that it can say so where the player looks
  assert.deepEqual(last(r, "storageSpace"), {
    version: PROTOCOL_VERSION,
    kind: "storageSpace",
    used: 0,
    quota: null,
    level: "stopped",
  });
  await run(start());
  await run({ ...start(), fileBlock: null } as PageToEngine);
  await run({ ...start(), fileBlock: block } as PageToEngine, ["no-storage"]);
  assert.deepEqual(given.slice(1), [null, null, null], "no block, or memory asked for: no link");
});

test("a store kept in memory by a test hook: ready says it was forced", async () => {
  const r = rig({ forced: ["no-storage"] });
  r.send(start());
  await r.settle();
  const ready = last(r, "ready");
  assert.deepEqual(ready?.degraded, ["no-storage"]);
  assert.deepEqual(ready?.forced, ["no-storage"]);
  assert.ok(r.posted.some((m) => m.kind === "log" && /a test hook asked/.test(m.text)));
  const plain = rig();
  plain.send(start());
  await plain.settle();
  assert.equal(last(plain, "ready")?.forced, undefined);
});

test("SetClipboard: the text goes to the page as a clipboard effect once the function is counted", async () => {
  const r = rig();
  await openWorld(r);
  await ask(r, { op: "setOptions", owner: null, options: { script_prefix: enc.encode("/") } });
  r.send({
    version: V,
    kind: "command",
    text: enc.encode('/SetClipboard ("copy ", 42) Note ("after")'),
    origin: "typed",
  });
  await r.settle();
  const counted = SESSION_REGISTRIES.some((x) => x.done.includes("world.SetClipboard"));
  const effect = r.posted.find((m) => m.kind === "effect" && m.effect.effect === "clipboard");
  if (counted) {
    assert.deepEqual(effect, {
      version: V,
      kind: "effect",
      effect: { effect: "clipboard", text: enc.encode("copy 42") },
    });
    assert.ok(r.lines().includes("after"), "the script did not wait");
  } else {
    // Not in the registry list: a script is told so.
    assert.equal(effect, undefined);
    assert.ok(
      r.posted.some((m) => m.kind === "log" && m.text === "SetClipboard is not built yet"),
      "SetClipboard is reported as not built",
    );
  }
});

test("after a reload on a store in memory, the world opens fresh and answers commands", async () => {
  // A page in a private window: no storage. The first page load writes a
  // file; the reload makes a fresh engine on a fresh memory store, where
  // the file is gone and everything else works.
  const first = rig();
  await openWorld(first);
  await ask(first, { op: "setOptions", owner: null, options: { script_prefix: enc.encode("/") } });
  first.send({
    version: V,
    kind: "command",
    text: enc.encode("/local f = io.open ('kept.txt', 'w') f:write ('x') f:close ()"),
    origin: "typed",
  });
  await first.settle();
  const reloaded = rig();
  await openWorld(reloaded);
  assert.equal(last(reloaded, "status")?.world.state, "open");
  assert.deepEqual(last(reloaded, "ready")?.degraded, ["no-storage"]);
  await ask(reloaded, {
    op: "setOptions",
    owner: null,
    options: { script_prefix: enc.encode("/") },
  });
  reloaded.send({
    version: V,
    kind: "command",
    text: enc.encode("/Note ('kept: ' .. tostring (io.open ('kept.txt') ~= nil))"),
    origin: "typed",
  });
  reloaded.send({ version: V, kind: "command", text: enc.encode("hi"), origin: "typed" });
  await reloaded.settle();
  assert.ok(reloaded.lines().includes("kept: false"), JSON.stringify(reloaded.lines()));
  const missing = await ask(reloaded, { op: "readFile", path: enc.encode("kept.txt") });
  assert.equal(errorCode(missing), "not-found");
});

test("persistence: asked for after ready when the data is not protected; the answer recorded", async () => {
  const r = rig({ kept: { persistent: true, evictionProtected: false } });
  r.send(start());
  await r.settle();
  const kinds = r.kinds();
  assert.ok(kinds.indexOf("requestPersistence") > kinds.indexOf("ready"), JSON.stringify(kinds));
  assert.deepEqual(last(r, "ready")?.degraded, ["not-persistent"]);
  r.send({ version: V, kind: "persistenceResult", granted: true });
  assert.deepEqual(r.worker.degraded(), []);
  const usage = await ask(r, { op: "storageUsage" });
  assert.equal((usage["result"] as { evictionProtected: boolean }).evictionProtected, true);
  r.send({ version: V, kind: "persistenceResult", granted: false });
  assert.deepEqual(r.worker.degraded(), ["not-persistent"]);
  assert.ok(r.posted.some((m) => m.kind === "log" && /did not agree/.test(m.text)));

  // on memory, or already protected: nothing to ask
  for (const kept of [undefined, { persistent: true, evictionProtected: true }]) {
    const q = rig(kept === undefined ? {} : { kept });
    q.send(start());
    await q.settle();
    assert.ok(!q.kinds().includes("requestPersistence"));
  }
});

test("storage space: low after a task that wrote, full when a write fails for want of room", async () => {
  const backend = new MemoryBackend();
  const r = rig({ backend });
  await openWorld(r);
  assert.equal(last(r, "storageSpace"), undefined, "nothing told while the level is ok");
  // room for the next write, which brings the store to about 90%
  backend.quotaBytes = Math.round((backend.bytes() + 30000 + 8192) / 0.9);
  r.clock.time += 10_000;
  r.send({ version: V, kind: "command", text: enc.encode("write"), origin: "typed" });
  await r.settle();
  const low = last(r, "storageSpace");
  assert.equal(
    low?.level,
    "low",
    JSON.stringify(r.posted.filter((m) => m.kind === "log").slice(-5)),
  );
  assert.equal(low?.quota, backend.quotaBytes);
  // a script's write fails: full at once, without waiting for the next check
  backend.quotaBytes = backend.bytes();
  r.send({ version: V, kind: "command", text: enc.encode("logon"), origin: "typed" });
  r.send({ version: V, kind: "command", text: enc.encode("logbig"), origin: "typed" });
  await r.settle();
  assert.equal(last(r, "storageSpace")?.level, "full");
  assert.equal(r.posted.filter((m) => m.kind === "storageSpace").length, 2);
  // room again: the next check after a write says so
  backend.quotaBytes = backend.bytes() * 10;
  r.clock.time += 10_000;
  r.send({ version: V, kind: "command", text: enc.encode("write"), origin: "typed" });
  await r.settle();
  assert.equal(last(r, "storageSpace")?.level, "ok");
});

test("window size: the page's rows go to the MUD in the window-size answer, and again on a change", async () => {
  const r = rig();
  await openWorld(r);
  await ask(r, { op: "setOptions", owner: null, options: { naws: 1 } });
  r.send({ version: V, kind: "connect" });
  await r.settle();
  const wire = r.wires.last();
  wire.connect();
  await r.settle();
  wire.receive(new Uint8Array([255, 253, 31]));
  await r.settle();
  // IAC WILL NAWS, then IAC SB NAWS width (the wrap column, 80) height (the rows, 25) IAC SE
  const sent = () => [...wire.sentBytes()];
  assert.deepEqual(sent(), [255, 251, 31, 255, 250, 31, 0, 80, 0, 25, 255, 240]);
  r.send({
    version: V,
    kind: "pageState",
    page: { ...PAGE, output: { ...PAGE.output, rows: 40 } },
  });
  await r.settle();
  assert.deepEqual(sent().slice(12), [255, 250, 31, 0, 80, 0, 40, 255, 240]);
  // the same rows again send nothing
  r.send({
    version: V,
    kind: "pageState",
    page: { ...PAGE, output: { ...PAGE.output, rows: 40 } },
  });
  await r.settle();
  assert.equal(sent().length, 21);
  // A wider window with the wrap column fixed: sent again, as MUSHclient
  // sends on every resize, with the wrap column still the width.
  const wider = { ...PAGE, output: { ...PAGE.output, columns: 132, rows: 40 } };
  r.send({ version: V, kind: "pageState", page: wider });
  await r.settle();
  assert.deepEqual(sent().slice(21), [255, 250, 31, 0, 80, 0, 40, 255, 240]);
  // Wrapping at the window's width: the wrap column follows the columns
  // (from 20 to 500), and the width sent is that wrap column, once per resize.
  await ask(r, { op: "setOptions", owner: null, options: { auto_wrap_window_width: 1 } });
  const resize = async (columns: number, rows: number) => {
    const before = sent().length;
    r.send({
      version: V,
      kind: "pageState",
      page: { ...PAGE, output: { ...PAGE.output, columns, rows } },
    });
    await r.settle();
    return sent().slice(before);
  };
  assert.deepEqual(await resize(100, 30), [255, 250, 31, 0, 100, 0, 30, 255, 240]);
  assert.deepEqual(await resize(110, 30), [255, 250, 31, 0, 110, 0, 30, 255, 240]);
  assert.deepEqual(await resize(10, 30), [255, 250, 31, 0, 20, 0, 30, 255, 240]);
  assert.deepEqual(await resize(600, 31), [255, 250, 31, 1, 244, 0, 31, 255, 240]);
  const options = await ask(r, { op: "getOptions", owner: null });
  assert.equal(
    (options["result"] as { options: Record<string, unknown> }).options["wrap_column"],
    500,
  );
  assert.deepEqual(await resize(600, 31), []);
});

test("the log: written through the store in text mode, kept when the store is opened again, closed when the store is full", async () => {
  const backend = new MemoryBackend();
  const r = rig({ backend });
  await openWorld(r);
  const run = async (command: string) => {
    r.send({ version: V, kind: "command", text: enc.encode(command), origin: "typed" });
    await r.settle();
  };
  await run("logon");
  assert.ok(r.lines().includes("open 0"), JSON.stringify(r.lines()));
  await run("logoff");
  assert.ok(r.lines().includes("close 0"));
  const read = async (q: Rig) => {
    const reply = await ask(q, { op: "readFile", path: enc.encode("logs\\session.txt") });
    return latin1((reply["result"] as { data: Uint8Array }).data);
  };
  assert.equal(await read(r), "first line\r\nsecond\r\n");
  const again = rig({ backend });
  again.send(start());
  await again.settle();
  assert.equal(await read(again), "first line\r\nsecond\r\n");

  // full: the write fails, the core closes the log and says so
  await run("logon");
  backend.quotaBytes = backend.bytes();
  await run("logbig");
  assert.ok(
    r.lines().includes('An error occurred writing to log file "logs\\session.txt"'),
    JSON.stringify(r.lines().slice(-4)),
  );
  // WriteLog's own failure is a result code and leaves the log open, as in
  // MUSHclient; a logged line that cannot be written closes it
  assert.ok(r.lines().includes("write 30016"), JSON.stringify(r.lines().slice(-4)));
  assert.ok(r.lines().includes("log open false"));
});

// --- Plugin loads, accelerators, patterns, targets, imports, the text rectangle --

/** A plugin file with this name, id, script language and script. */
function pluginFile(name: string, id: string, script: string, language = "Lua"): string {
  return `<?xml version="1.0" encoding="iso-8859-1"?>
<!DOCTYPE muclient>
<muclient>
<plugin name="${name}" author="t" id="${id}" language="${language}" purpose="t"
 save_state="n" requires="4.00" version="1.0" sequence="5000">
</plugin>
<script><![CDATA[
${script}
]]></script>
</muclient>
`;
}

const BAD_PLUGINS: Readonly<Record<string, string>> = {
  "worlds\\plugins\\syntax.xml": pluginFile("Syntax", "a00000000000000000000001", "x = = 1"),
  "worlds\\plugins\\raises.xml": pluginFile("Raises", "a00000000000000000000002", 'error "no"'),
  "worlds\\plugins\\lacks.xml": pluginFile("Lacks", "a00000000000000000000003", 'GetFrame ("x")'),
  "worlds\\plugins\\needs.xml": pluginFile(
    "Needs",
    "a00000000000000000000004",
    'require "nosuchmodule"',
  ),
  "worlds\\plugins\\vb.xml": pluginFile(
    "Vee",
    "a00000000000000000000005",
    'Sub Hello\n world.Note "hi"\nEnd Sub',
    "VBscript",
  ),
  "worlds\\plugins\\keys.xml": pluginFile(
    "Keys",
    "a00000000000000000000006",
    `keyed = {
  AcceleratorTo ("Ctrl+F5", "Note ('pressed ' .. GetPluginName ())", 12),
  Accelerator ("F9", "say hello"),
  Accelerator ("Ctrl+Ctrl+A", "x"),
  AcceleratorTo ("F2", "x", 15),
  Accelerator ("Shift+Nope", "x"),
}`,
  ),
  "worlds\\bad.mcl": `<?xml version="1.0" encoding="iso-8859-1"?>
<!DOCTYPE muclient>
<muclient>
<world defaults="y" id="bbbbbbbbbbbbbbbbbbbbbbbb" name="Bad" site="testmud" port="4000"
 script_errors_to_output_window="y" />
<triggers>
  <trigger match="a(b" regexp="y" enabled="y" />
</triggers>
<include name="syntax.xml" plugin="y" />
<include name="raises.xml" plugin="y" />
<include name="lacks.xml" plugin="y" />
<include name="needs.xml" plugin="y" />
<include name="vb.xml" plugin="y" />
<include name="keys.xml" plugin="y" />
</muclient>
`,
};

async function openBad(r: Rig): Promise<void> {
  r.send(start());
  await r.settle();
  r.send({ version: V, kind: "openWorld", file: enc.encode("worlds\\bad.mcl") });
  await r.settle();
}

test("plugins that do not load: notices, MUSHclient's lines in the output, the list, the request's error", async () => {
  const r = rig({ files: BAD_PLUGINS });
  await openBad(r);
  const notices = r.posted.flatMap((m) =>
    m.kind === "notify" && m.notice.notice === "pluginNotLoaded" ? [m.notice.report] : [],
  );
  assert.deepEqual(
    notices.map((n) => latin1(n.file).split("\\").pop()),
    ["syntax.xml", "raises.xml", "lacks.xml", "needs.xml", "vb.xml"],
  );
  const why = (file: string) => {
    const n = notices.find((x) => latin1(x.file).endsWith(file))!;
    return [
      latin1(n.failure!.message),
      ...n.warnings.map((w) => `${latin1(w.type)}: ${latin1(w.message)}`),
    ];
  };
  assert.equal(why("syntax.xml")[0], "Error parsing script");
  assert.match(
    why("syntax.xml")[1]!,
    /^Script error: \[string "Plugin: Syntax"\]:1: unexpected symbol near '='/,
  );
  assert.match(why("raises.xml")[1]!, /\]:1: no$/);
  assert.match(why("lacks.xml")[1]!, /GetFrame is not implemented in WebMUSH yet/);
  assert.match(why("needs.xml")[1]!, /module 'nosuchmodule' not found/);
  assert.equal(why("vb.xml")[0], "Could not initialise script engine");

  const lines = r.lines();
  const at = lines.indexOf("Compile error");
  assert.ok(at >= 0, lines.join("|"));
  assert.equal(lines[at + 1], "Plugin: Syntax (called from world: Bad)");
  assert.equal(lines[at + 2], "Immediate execution");
  assert.match(lines[at + 3]!, /unexpected symbol near '='/);
  assert.equal(lines[at + 4], "[WARNING] C:\\MUSHclient\\worlds\\plugins\\syntax.xml");
  assert.match(lines[at + 5]!, /^Line +\d+: Error parsing script \(Cannot load\)$/);
  assert.ok(lines.includes("Run-time error"));
  assert.ok(lines.includes("[WARNING] C:\\MUSHclient\\worlds\\plugins\\vb.xml"));

  // The world file's own warning (a trigger whose pattern does not compile), apart.
  const world = r.posted.flatMap((m) =>
    m.kind === "notify" && m.notice.notice === "worldWarnings" ? [m.notice.report] : [],
  );
  assert.equal(world.length, 1);
  assert.deepEqual(
    world[0]!.warnings.map((w) => [latin1(w.file), latin1(w.type)]),
    [["C:\\MUSHclient\\worlds\\bad.mcl", "trigger not loaded"]],
  );
  const list = await ask(r, { op: "listPlugins" });
  const result = list["result"] as {
    plugins: { name: Uint8Array; language: Uint8Array }[];
    notLoaded: { file: Uint8Array }[];
  };
  assert.deepEqual(
    result.plugins.map((p) => [latin1(p.name), latin1(p.language)]),
    [["Keys", "lua"]],
  );
  assert.equal(result.notLoaded.length, 5);
  assert.equal(
    latin1((list["result"] as { worldWarnings: { file: Uint8Array } }).worldWarnings.file),
    "C:\\MUSHclient\\worlds\\bad.mcl",
  );

  // Installing one of them again: the request's error carries the report.
  const again = await ask(r, {
    op: "installPlugin",
    file: enc.encode("worlds\\plugins\\raises.xml"),
  });
  const error = again["error"] as {
    code: string;
    message: string;
    load: { failure: { message: Uint8Array; line: number }; warnings: unknown[] };
  };
  assert.equal(error.code, "rejected");
  assert.match(error.message, /raises\.xml, line \d+: Error parsing script/);
  assert.equal(latin1(error.load.failure.message), "Error parsing script");
  assert.equal(
    error.load.warnings.length,
    1,
    JSON.stringify(error.load.warnings, (_k, v) => (v instanceof Uint8Array ? latin1(v) : v)),
  );

  // The missing function, counted for the plugin that called it as it loaded.
  const cov = (await ask(r, { op: "apiCoverage" }))["result"] as {
    byOwner: { owner: string; name: Uint8Array; missing: { name: string }[] }[];
  };
  assert.deepEqual(
    cov.byOwner.map((o) => [o.owner, latin1(o.name), o.missing.map((m) => m.name)]),
    [["a00000000000000000000003", "Lacks", ["GetFrame"]]],
  );
});

test("accelerators: bound at load, told to the page, pressed, refused as MUSHclient refuses", async () => {
  const r = rig({ files: BAD_PLUGINS });
  await openBad(r);
  const effects = r.posted.flatMap((m) =>
    m.kind === "effect" && m.effect.effect === "accelerators" ? [m.effect.accelerators] : [],
  );
  const latest = effects.at(-1)!;
  assert.deepEqual(
    latest.map((a) => [a.key, latin1(a.send), a.sendTo, a.plugin]),
    [
      ["F9", "say hello", 10, "a00000000000000000000006"],
      ["Ctrl+F5", "Note ('pressed ' .. GetPluginName ())", 12, "a00000000000000000000006"],
    ],
  );
  r.send({ version: V, kind: "accelerator", key: "Ctrl+F5" });
  await r.settle();
  assert.ok(r.lines().includes("pressed Keys"), "run as the plugin that bound it");
  r.send({ version: V, kind: "accelerator", key: "Alt+Q" });
  await r.settle();
  assert.ok(r.posted.some((m) => m.kind === "log" && m.text.includes("Alt+Q is not bound")));
  // The return codes, from the plugin's own state.
  const keyed = await ask(r, {
    op: "getItem",
    type: "variable",
    owner: null,
    name: enc.encode("x"),
  });
  assert.equal(errorCode(keyed), "not-found");
});

test("testPattern and refused patterns: PCRE's message and offset", async () => {
  const r = rig();
  await openWorld(r);
  const tp = (fields: Record<string, unknown>, line: string, type = "trigger") =>
    ask(r, { op: "testPattern", type, fields, line: enc.encode(line) });
  const m = (
    await tp({ match: enc.encode("You see * here."), regexp: false }, "You see a cat here.")
  )["result"] as { matched: boolean; wildcards: Uint8Array[] };
  assert.equal(m.matched, true);
  assert.deepEqual(m.wildcards.map(latin1), ["You see a cat here.", "a cat"]);
  const no = (await tp({ match: enc.encode("you see *"), ignore_case: false }, "You see x"))[
    "result"
  ] as { matched: boolean };
  assert.equal(no.matched, false);
  const ci = (await tp({ match: enc.encode("you see *"), ignore_case: true }, "You see x"))[
    "result"
  ] as { matched: boolean };
  assert.equal(ci.matched, true);
  const named = (
    await tp(
      { match: enc.encode("^(?<who>\\w+) says (.*)$"), regexp: true },
      "Bob says hi",
      "alias",
    )
  )["result"] as { named: { name: Uint8Array; value: Uint8Array }[]; wildcards: Uint8Array[] };
  assert.deepEqual(
    named.named.map((n) => [latin1(n.name), latin1(n.value)]),
    [["who", "Bob"]],
  );
  assert.deepEqual(named.wildcards.map(latin1), ["Bob says hi", "Bob", "hi"]);
  const bad = await tp({ match: enc.encode("a(b"), regexp: true }, "x");
  assert.equal(errorCode(bad), "rejected");
  assert.deepEqual((bad["error"] as { pattern: unknown }).pattern, {
    message: "missing )",
    offset: 3,
  });
  // A refused add carries the same.
  const add = await ask(r, {
    op: "addItem",
    type: "trigger",
    owner: null,
    fields: { name: enc.encode("t1"), match: enc.encode("a(b"), regexp: true },
  });
  assert.equal(errorCode(add), "rejected");
  const e = add["error"] as { message: string; pattern: { offset: number } };
  assert.equal(e.pattern.offset, 3);
  assert.match(e.message, /missing \) at offset 3\.$/);
});

test("the page's alias setting: in the page state, aliases compiled again, testPattern follows", async () => {
  const r = rig();
  await openWorld(r);
  await ask(r, { op: "setOptions", owner: null, options: { utf_8: 1 } });
  for (const [name, match, send] of [
    ["one", "^caf.$", "one character"],
    ["two", "^caf..$", "two bytes"],
  ]) {
    await ask(r, {
      op: "addItem",
      type: "alias",
      owner: null,
      fields: {
        name: enc.encode(name!),
        match: enc.encode(match!),
        regexp: true,
        send: enc.encode(send!),
      },
    });
  }
  const cafe = enc.encode("café");
  const tp = async (type: string) =>
    (
      (
        await ask(r, {
          op: "testPattern",
          type,
          fields: { match: enc.encode("^caf.$"), regexp: true },
          line: cafe,
        })
      )["result"] as { matched: boolean }
    ).matched;
  r.send({ version: V, kind: "connect" });
  await r.settle();
  const wire = r.wires.last();
  wire.connect();
  await r.settle();
  const typed = async (): Promise<string> => {
    const before = wire.sentBytes().length;
    r.send({ version: V, kind: "command", text: cafe, origin: "typed" });
    await r.settle();
    return latin1(wire.sentBytes().subarray(before));
  };
  // Off unless the page says so: an alias sees bytes, a trigger characters.
  assert.equal(await tp("alias"), false);
  assert.equal(await tp("trigger"), true);
  assert.equal(await typed(), "two bytes\r\n");
  r.send({ version: V, kind: "pageState", page: { ...PAGE, aliasesUtf8: true } });
  await r.settle();
  assert.equal(await tp("alias"), true);
  assert.equal(await tp("trigger"), true);
  assert.equal(await typed(), "one character\r\n");
  r.send({ version: V, kind: "pageState", page: PAGE });
  await r.settle();
  assert.equal(await tp("alias"), false);
  assert.equal(await typed(), "two bytes\r\n");
});

test("choosing a world's target: kept in the world, site and port untouched, used to connect", async () => {
  const imported = `<?xml version="1.0" encoding="iso-8859-1"?>
<!DOCTYPE muclient>
<muclient>
<world defaults="y" id="cccccccccccccccccccccccc" name="Imported" site="amethystmud.example" port="23" />
<variables>
  <variable name="keep">me</variable>
</variables>
</muclient>
`;
  const backend = new MemoryBackend();
  const r = rig({ backend, files: { "worlds\\imported.mcl": imported } });
  r.send(start());
  await r.settle();
  const file = enc.encode("worlds\\imported.mcl");
  assert.equal(
    errorCode(await ask(r, { op: "chooseTarget", file, target: enc.encode("no way") })),
    "rejected",
  );
  const chosen = await ask(r, { op: "chooseTarget", file, target: enc.encode("testmud") });
  const w = (chosen["result"] as { world: Record<string, unknown> }).world;
  assert.equal(latin1(w["target"] as Uint8Array), "testmud");
  assert.equal(latin1(w["site"] as Uint8Array), "amethystmud.example");
  assert.equal(w["port"], 23);
  const listed = (await ask(r, { op: "listWorlds" }))["result"] as {
    worlds: { name: Uint8Array; target: Uint8Array }[];
  };
  const entry = listed.worlds.find((x) => latin1(x.name) === "Imported")!;
  assert.equal(latin1(entry.target), "testmud");
  // Opened, its scripts see the variable and the world's own; connecting uses the choice.
  r.send({ version: V, kind: "openWorld", file });
  await r.settle();
  r.send({ version: V, kind: "connect" });
  await r.settle();
  assert.equal(r.wires.last().target, "testmud");
  // Chosen again while open: through the model, so the close's save keeps it.
  const again = await ask(r, { op: "chooseTarget", file, target: enc.encode("other") });
  assert.equal(again["outcome"], "ok", JSON.stringify(again));
  r.send({ version: V, kind: "closeWorld" });
  await r.settle();
  const read = await ask(r, { op: "readFile", path: file });
  const saved = latin1((read["result"] as { data: Uint8Array }).data);
  assert.match(saved, /site="amethystmud\.example"/);
  assert.match(saved, /port="23"/);
  assert.match(saved, /<variable name="webmush_target">other<\/variable>/);
  assert.match(saved, /<variable name="keep">me<\/variable>/);
});

test("a plugin's zip under one top folder lands in the plugins folder without it", async () => {
  const { zipEntries } = await import("./storage/zip.ts");
  const r = rig();
  r.send(start());
  await r.settle();
  const zip = await zipEntries([
    { path: "Mapper", kind: "folder" },
    { path: "Mapper\\mapper.xml", kind: "file", data: enc.encode("<muclient/>") },
    { path: "Mapper\\helpers\\util.lua", kind: "file", data: enc.encode("x=1") },
  ]);
  const folder = enc.encode("worlds\\plugins");
  const plan = (drop: boolean) =>
    ask(r, {
      op: "planImport",
      folder,
      files: [{ name: enc.encode("m.zip"), data: zip }],
      ...(drop ? { dropTopFolder: true } : {}),
    });
  const targets = async (drop: boolean) =>
    ((await plan(drop))["result"] as { files: { target: Uint8Array }[] }).files.map((f) =>
      latin1(f.target),
    );
  assert.deepEqual(await targets(false), [
    "C:\\MUSHclient\\worlds\\plugins\\Mapper\\mapper.xml",
    "C:\\MUSHclient\\worlds\\plugins\\Mapper\\helpers\\util.lua",
  ]);
  const dropped = (await plan(true))["result"] as {
    topFolders: { zip: Uint8Array; folder: Uint8Array; dropped: boolean }[];
  };
  assert.deepEqual(
    dropped.topFolders.map((t) => [latin1(t.zip), latin1(t.folder), t.dropped]),
    [["m.zip", "Mapper", true]],
  );
  assert.deepEqual(await targets(true), [
    "C:\\MUSHclient\\worlds\\plugins\\mapper.xml",
    "C:\\MUSHclient\\worlds\\plugins\\helpers\\util.lua",
  ]);
  const done = await ask(r, {
    op: "importZip",
    folder,
    zip,
    replace: [],
    dropTopFolder: true,
  });
  assert.deepEqual((done["result"] as { written: Uint8Array[] }).written.map(latin1), [
    "C:\\MUSHclient\\worlds\\plugins\\mapper.xml",
    "C:\\MUSHclient\\worlds\\plugins\\helpers\\util.lua",
  ]);
});

test("the text rectangle's GetInfo selectors and SetClipboard reach the page", async () => {
  const r = rig({
    files: {
      "worlds\\plugins\\p.xml": PLUGIN.replace(
        "</aliases>",
        `<alias name="tr" enabled="y" match="tr" send_to="12" sequence="100"><send>TextRectangle (5, 6, -7, -8, 2, 255, 3, 65280, 1)
Note ("rect " .. table.concat ({ GetInfo (272), GetInfo (273), GetInfo (274), GetInfo (275), GetInfo (276), GetInfo (277), GetInfo (278), GetInfo (279), GetInfo (282) }, " "))
SetClipboard ("copied ", 42)</send></alias>
</aliases>`,
      ),
    },
  });
  await openWorld(r);
  r.send({ version: V, kind: "command", text: enc.encode("tr"), origin: "typed" });
  await r.settle();
  assert.ok(r.lines().includes("rect 5 6 -7 -8 2 3 65280 1 255"), r.lines().join("|"));
  const clip = r.posted.find((m) => m.kind === "effect" && m.effect.effect === "clipboard");
  assert.ok(clip !== undefined && clip.kind === "effect" && clip.effect.effect === "clipboard");
  assert.equal(latin1(clip.effect.text), "copied 42");
});

// --- The page's facts, the output view, the input line, sound, images ------------

/** Runs Lua typed after the script prefix, then returns the lines written since. */
async function lua(r: Rig, code: string): Promise<string[]> {
  const before = r.lines().length;
  r.send({ version: V, kind: "command", text: enc.encode(`/${code}`), origin: "typed" });
  await r.settle();
  return r.lines().slice(before);
}

async function scripted(o: Parameters<typeof rig>[0] = {}): Promise<Rig> {
  const r = rig(o);
  await openWorld(r);
  await ask(r, { op: "setOptions", owner: null, options: { script_prefix: enc.encode("/") } });
  return r;
}

const effects = (r: Rig, name: string) =>
  r.posted
    .filter((m) => m.kind === "effect" && m.effect.effect === name)
    .map((m) => (m.kind === "effect" ? m.effect : null));

const FULL_PAGE: PageState = {
  ...PAGE,
  screen: { width: 1920, height: 1080 },
  frame: { width: 800, height: 430 },
  inputFont: { charWidth: 7.4, lineHeight: 15 },
  scroll: { top: 320, frozen: false },
};

test("GetInfo answers the page's facts: the output, the fonts, the frame, the scroll, the status line", async () => {
  const r = await scripted();
  r.send({ version: V, kind: "pageState", page: FULL_PAGE });
  await r.settle();
  const out = await lua(
    r,
    `Note (table.concat ({ GetInfo (280), GetInfo (281), GetInfo (296), GetInfo (212), GetInfo (213),
      GetInfo (214), GetInfo (215), GetInfo (263), GetInfo (264), GetInfo (235),
      tostring (GetInfo (114)), tostring (GetInfo (120)), GetInfo (53) }, " "))`,
  );
  assert.deepEqual(out, ["400 800 320 16 8 15 7 430 800 1 false true Ready"]);
  // 240 and 241: the output font's character width and height, as 213 and 212
  assert.deepEqual(await lua(r, `Note (GetInfo (240) .. " " .. GetInfo (241))`), ["8 16"]);
  // the text rectangle as laid out: the whole output area, then one counted from its edges
  assert.deepEqual(
    await lua(
      r,
      `Note (table.concat ({ GetInfo (290), GetInfo (291), GetInfo (292), GetInfo (293) }, " "))`,
    ),
    ["0 0 800 400"],
  );
  assert.deepEqual(
    await lua(
      r,
      `TextRectangle (5, 6, -7, -8, 2, 255, 3, 65280, 1)
       Note (table.concat ({ GetInfo (290), GetInfo (291), GetInfo (292), GetInfo (293) }, " "))`,
    ),
    ["5 6 793 392"],
  );
  // SetStatus changes 53; a frozen view is 114; SetScroll's flag is 120
  r.send({
    version: V,
    kind: "pageState",
    page: { ...FULL_PAGE, scroll: { top: 0, frozen: true } },
  });
  await r.settle();
  assert.deepEqual(
    await lua(
      r,
      `SetStatus ("busy") SetScroll (-2, false)
       Note (GetInfo (53) .. " " .. tostring (GetInfo (114)) .. " " .. tostring (GetInfo (120)) .. " " .. GetInfo (296))`,
    ),
    ["busy true false 0"],
  );
  // 113 is whether the page has the keyboard focus
  assert.deepEqual(await lua(r, `Note (tostring (GetInfo (113)))`), ["true"]);
  r.send({ version: V, kind: "pageState", page: { ...FULL_PAGE, focused: false } });
  await r.settle();
  assert.deepEqual(await lua(r, `Note (tostring (GetInfo (113)))`), ["false"]);
  r.send({ version: V, kind: "pageState", page: FULL_PAGE });
  await r.settle();
  // 272 to 277 are TextRectangle's settings, as set
  assert.deepEqual(
    await lua(
      r,
      `Note (table.concat ({ GetInfo (272), GetInfo (273), GetInfo (274), GetInfo (275), GetInfo (276), GetInfo (277) }, " "))`,
    ),
    ["5 6 -7 -8 2 3"],
  );
  // the screen, through GetSystemMetrics
  assert.deepEqual(await lua(r, `Note (GetSystemMetrics (0) .. "x" .. GetSystemMetrics (1))`), [
    "1920x1080",
  ]);
});

test("GetInfo 239: typed, a trigger, an accelerator; unknown between them", async () => {
  const r = await scripted({
    files: {
      "worlds\\plugins\\p.xml": PLUGIN.replace(
        "</triggers>",
        `<trigger name="src" enabled="y" match="source?" send_to="12" sequence="90"><send>Note ("trigger " .. GetInfo (239))</send></trigger>
</triggers>`,
      ).replace("</script>", `</script>`),
    },
  });
  assert.deepEqual(await lua(r, `Note ("typed " .. GetInfo (239))`), ["typed 1"]);
  await lua(r, `Simulate ("source?\\n")`);
  assert.ok(r.lines().includes("trigger 6"), r.lines().join("|"));
  await lua(r, `Accelerator ("F7", "/Note ('key ' .. GetInfo (239))")`);
  r.send({ version: V, kind: "accelerator", key: "F7" });
  await r.settle();
  assert.ok(r.lines().includes("key 4"), r.lines().join("|"));
});

test("SetCursor and OpenBrowser: MUSHclient's codes, and the effect for the page", async () => {
  const r = await scripted();
  assert.deepEqual(
    await lua(
      r,
      `Note (table.concat ({ SetCursor (10), SetCursor (-1), SetCursor (13), SetCursor (-2),
        OpenBrowser ("HTTPS://example.org/a"), OpenBrowser ("mailto:x@example.org"),
        OpenBrowser ("file:///etc/passwd"), OpenBrowser (""), OpenBrowser ("javascript:alert(1)"),
        OpenBrowser ("http://example.org/\\tx"), OpenBrowser (" http://example.org/") }, " "))`,
    ),
    ["0 0 30046 30046 0 0 30046 30046 30046 30046 30046"],
  );
  assert.deepEqual(effects(r, "cursor"), [
    { effect: "cursor", cursor: 10 },
    { effect: "cursor", cursor: -1 },
  ]);
  assert.deepEqual(
    effects(r, "openUrl").map((e) => (e !== null && e.effect === "openUrl" ? latin1(e.url) : "")),
    ["HTTPS://example.org/a", "mailto:x@example.org"],
  );
});

test("the input line: read from the page's report, changed by scripts, its history listed", async () => {
  const r = await scripted();
  r.send({
    version: V,
    kind: "commandLine",
    text: enc.encode("kill orc"),
    selectionStart: 5,
    selectionEnd: 8,
    history: [enc.encode("look"), enc.encode("north")],
  });
  await r.settle();
  assert.deepEqual(
    await lua(
      r,
      `local l = GetCommandList (0) Note (GetCommand () .. "|" .. table.concat (l, ",") .. "|" ..
        table.concat (GetCommandList (1), ",") .. "|" .. GetInfo (236) .. " " .. GetInfo (237))`,
    ),
    ["kill orc|north,look|north|6 8"],
  );
  assert.deepEqual(
    await lua(
      r,
      `Note (SetCommand ("x") .. " " .. PasteCommand ("goblin") .. " " .. GetCommand ())`,
    ),
    ["30020 orc kill goblin"],
  );
  assert.deepEqual(
    await lua(
      r,
      `Note (PushCommand () .. "|" .. GetCommand () .. "|" .. SetCommand ("say hi") .. "|" ..
        GetCommand () .. "|" .. table.concat (GetCommandList (2), ","))`,
    ),
    ["kill goblin||0|say hi|kill goblin,north"],
  );
  assert.deepEqual(
    await lua(
      r,
      `SelectCommand () local a, b = GetInfo (236), GetInfo (237)
       SetCommandSelection (2, 3) DeleteCommandHistory ()
       Note (a .. " " .. b .. " " .. GetInfo (236) .. " " .. GetInfo (237) .. " " .. tostring (GetCommandList (0)))`,
    ),
    ["1 6 2 3 nil"],
  );
  const actions = effects(r, "commandWindow").map((e) =>
    e !== null && e.effect === "commandWindow" ? e.action : null,
  );
  assert.deepEqual(actions, [
    { op: "replaceSelection", text: enc.encode("goblin") },
    { op: "push", text: enc.encode("kill goblin") },
    { op: "set", text: enc.encode("say hi") },
    { op: "select", start: 0, end: -1 },
    { op: "select", start: 1, end: 3 },
    { op: "clearHistory" },
  ]);
});

test("DoCommand: the page's commands, the engine's after the task, the table's others do nothing", async () => {
  const r = await scripted();
  assert.deepEqual(
    await lua(
      r,
      `Note (table.concat ({ DoCommand ("activateinputarea"), DoCommand ("Pageup"), DoCommand ("ClearOutput"),
        DoCommand ("FreezeOutput"), DoCommand ("ArrangeIcons"), DoCommand ("tipoftheday"),
        DoCommand ("nonsense"), DoCommand ("") }, " ") .. " " ..
        tostring (GetInfo (114)))`,
    ),
    ["0 0 0 0 0 0 30054 30054 true"],
  );
  assert.deepEqual(
    effects(r, "menuCommand").map((e) =>
      e !== null && e.effect === "menuCommand" ? e.command : "",
    ),
    ["ActivateInputArea", "Pageup", "FreezeOutput"],
  );
  // ClearOutput ran after the script's task: the output was cleared
  const cleared = r.posted.some(
    (m) => m.kind === "lines" && m.changes.some((c) => c.op === "delete" || c.op === "clear"),
  );
  assert.ok(cleared, "the output was not cleared");
});

test("the output's selection: from the page's report, set by a script, Pause and SetScroll sent", async () => {
  const r = await scripted();
  await lua(r, `Note ("alpha beta") Note ("gamma")`);
  const ids = new Map<string, number>();
  for (const m of r.posted) {
    if (m.kind !== "lines") continue;
    for (const c of m.changes) if (c.op === "finish") ids.set(latin1(c.line.text), c.line.id);
  }
  const alpha = ids.get("alpha beta")!;
  const gamma = ids.get("gamma")!;
  r.send({
    version: V,
    kind: "selection",
    selection: { start: { line: alpha, offset: 6 }, end: { line: gamma, offset: 3 } },
  });
  await r.settle();
  const read = `Note (table.concat ({ GetSelectionStartLine (), GetSelectionEndLine (),
    GetSelectionStartColumn (), GetSelectionEndColumn () }, " "))`;
  const [got] = await lua(r, read);
  const n = Number(got!.split(" ")[0]);
  assert.equal(got, `${n} ${n + 1} 7 4`);
  r.send({ version: V, kind: "selection", selection: null });
  await r.settle();
  assert.deepEqual(await lua(r, read), ["0 0 0 0"]);
  await lua(r, `SetSelection (${n}, ${n}, 1, 6) Pause () Pause (false) SetScroll (-1, true)`);
  const view = effects(r, "outputView").map((e) =>
    e !== null && e.effect === "outputView" ? e.action : null,
  );
  assert.deepEqual(view, [
    { op: "select", start: { line: alpha, offset: 0 }, end: { line: alpha, offset: 5 } },
    { op: "pause", paused: true },
    { op: "pause", paused: false },
    { op: "scroll", position: -1, visible: true },
  ]);
});

/**
 * An invented plugin with a pane it shows while the output is scrolled back:
 * it applies "at the bottom" (not paused, or scrolled to within a line of the
 * end as MUSHclient's arithmetic puts it) whenever the view is drawn with a
 * scroll position it has not seen, and binds Page Up to move the view itself.
 */
const PANE_PLUGIN = `<?xml version="1.0" encoding="iso-8859-1"?>
<!DOCTYPE muclient>
<muclient>
<plugin name="Pane_Watch" author="t" id="${PLUGIN_ID}" language="Lua" purpose="t" save_state="n"
 date_written="2026-12-01 10:00:00" requires="4.00" version="1.0" sequence="5000">
</plugin>
<script><![CDATA[
shown = false
cached = nil
draws = 0
function at_bottom ()
  return (not GetInfo (114)) or
    GetInfo (296) >= (GetInfo (224) - 1) * GetInfo (212) - (GetInfo (293) - GetInfo (291))
end
function check ()
  cached = GetInfo (296)
  shown = not at_bottom ()
end
function OnPluginInstall ()
  SetOption ("auto_pause", 1)
  AcceleratorTo ("PageUp", "target = GetInfo (296) - 100 SetScroll (target, GetInfo (120))", 12)
  check ()
end
function OnPluginDrawOutputWindow (first, offset, unused)
  draws = draws + 1
  drawn = first .. " " .. offset .. " [" .. unused .. "]"
  if GetInfo (296) ~= cached then check () end
end
-- MUSHclient's last position: the lines that take a row (the last only when
-- it holds something) at the font's height, less the text rectangle's
function highest ()
  local n = GetLinesInBufferCount ()
  local last = n - 1 + (#(GetLineInfo (n, 1) or "") > 0 and 1 or 0)
  return last * GetInfo (212) - (GetInfo (293) - GetInfo (291))
end
function tell (expression)
  Note (tostring (loadstring ("return " .. expression) ()))
end
]]></script>
</muclient>
`;

test("the output view drawn: a plugin's pane shows while scrolled back and goes at the end", async () => {
  const r = await scripted({ files: { "worlds\\plugins\\p.xml": PANE_PLUGIN } });
  // the test reads by typing script lines: those must not run the view on
  await ask(r, { op: "setOptions", owner: null, options: { unpause_on_send: 0 } });
  await lua(r, `for i = 1, 60 do Simulate ("line " .. i .. "\\n") end`);
  const state = async (scroll: PageState["scroll"], output = PAGE.output) => {
    r.send({
      version: V,
      kind: "pageState",
      page: { ...PAGE, output, ...(scroll ? { scroll } : {}) },
    });
    await r.settle();
  };
  const read = async (what: string) => {
    const [got] = await lua(r, `CallPlugin ("${PLUGIN_ID}", "tell", "${what}")`);
    return got;
  };
  await state({ top: 640, frozen: false, atEnd: true });
  assert.equal(await read("highest () > 400"), "true", "the lines fill more than the view");
  // at the end, 296 is MUSHclient's last position whatever the page's pixels say
  assert.equal(await read("GetInfo (296) == highest ()"), "true");
  assert.equal(await read("shown"), "false");
  // scrolled back with no new line: the view is drawn, the pane shows
  const draws = Number(await read("draws"));
  await state({ top: 200, frozen: true, atEnd: false });
  assert.ok(Number(await read("draws")) > draws, "drawn after the scroll");
  // the first line drawn from 1, the position less pixel_offset (1), an empty string
  assert.equal(await read("drawn"), "13 199 []");
  assert.equal(await read("shown"), "true");
  // back at the end by the wheel: the page's pixels are not MUSHclient's, the pane goes
  await state({ top: 977, frozen: false, atEnd: true });
  assert.equal(await read("GetInfo (296) == highest ()"), "true");
  assert.equal(await read("shown"), "false");
  // short of the end, the page's position is kept below MUSHclient's last one
  await state({ top: 100000, frozen: true, atEnd: false });
  assert.equal(await read("GetInfo (296) == highest () - 1"), "true");
  // paused at the end (Pause) is still the end
  await state({ top: 977, frozen: true, atEnd: true });
  assert.equal(await read("shown"), "false");
  // SetScroll past the end lands on the end; the page is sent the end itself
  const views = () =>
    effects(r, "outputView")
      .map((e) => (e !== null && e.effect === "outputView" ? e.action : null))
      .filter((a) => a?.op === "scroll");
  await state({ top: 10, frozen: true, atEnd: false });
  const before = views().length;
  assert.deepEqual(
    await lua(
      r,
      `SetScroll (1000000, true)
       Note (tostring (GetInfo (296) == select (2, CallPlugin ("${PLUGIN_ID}", "highest"))) .. " " .. tostring (GetInfo (114)))
       SetScroll (32, true)
       Note (GetInfo (296) .. " " .. tostring (GetInfo (114)))`,
    ),
    ["true false", "32 true"],
  );
  assert.deepEqual(views().slice(before), [
    { op: "scroll", position: -1, visible: true },
    { op: "scroll", position: 32, visible: true },
  ]);
  // Page Up bound by the plugin moves the view through SetScroll
  await state({ top: 900, frozen: false, atEnd: true });
  r.send({ version: V, kind: "accelerator", key: "PageUp" });
  await r.settle();
  const target = Number(await read("target"));
  assert.ok(target > 0);
  assert.deepEqual(views().at(-1), { op: "scroll", position: target, visible: true });
  assert.equal(await read("shown"), "true");
  // the page scrolls there and says so
  await state({ top: target, frozen: true, atEnd: false });
  assert.equal(await read("GetInfo (296)"), String(target));
  // a new size: the view is drawn again
  const drawsBefore = Number(await read("draws"));
  await state({ top: 900, frozen: false, atEnd: true }, { ...PAGE.output, height: 300, rows: 18 });
  assert.ok(Number(await read("draws")) > drawsBefore);
  assert.equal(await read("GetInfo (296) == highest ()"), "true");
  assert.equal(await read("shown"), "false");
});

test("sending while paused runs the view on to the end only with unpause_on_send on", async () => {
  const r = await scripted();
  const pauses = () =>
    effects(r, "outputView").filter(
      (e) => e !== null && e.effect === "outputView" && e.action.op === "pause",
    ).length;
  const paused = { ...PAGE, scroll: { top: 40, frozen: true, atEnd: false } };
  r.send({ version: V, kind: "pageState", page: paused });
  await r.settle();
  const before = pauses();
  r.send({ version: V, kind: "command", text: enc.encode("look"), origin: "typed" });
  await r.settle();
  assert.equal(pauses(), before + 1);
  assert.deepEqual(await lua(r, `Note (tostring (GetInfo (114)))`), ["false"]);
  await ask(r, { op: "setOptions", owner: null, options: { unpause_on_send: 0 } });
  r.send({
    version: V,
    kind: "pageState",
    page: { ...paused, scroll: { ...paused.scroll, top: 41 } },
  });
  await r.settle();
  r.send({ version: V, kind: "command", text: enc.encode("look"), origin: "typed" });
  await r.settle();
  assert.equal(pauses(), before + 1);
  assert.deepEqual(await lua(r, `Note (tostring (GetInfo (114)))`), ["true"]);
});

const TAB_PLUGIN = `<?xml version="1.0" encoding="iso-8859-1"?>
<!DOCTYPE muclient>
<muclient>
<plugin name="Tab_Shout" author="t" id="${PLUGIN_ID}" language="Lua" purpose="t" save_state="n"
 date_written="2026-12-01 10:00:00" requires="4.00" version="1.0" sequence="5000">
</plugin>
<script><![CDATA[
asked = {}
function OnPluginTabComplete (word)
  table.insert (asked, word)
  if word == "Wombat" then return string.upper (word) end
end
function words ()
  Note (table.concat (asked, ","))
end
]]></script>
</muclient>
`;

test("tabComplete: the engine completes from the buffer, and plugins may change the word", async () => {
  const r = await scripted({ files: { "worlds\\plugins\\p.xml": TAB_PLUGIN } });
  await lua(r, `Simulate ("A Wombat and a wallaby are here.\\n")`);
  const complete = async (line: string, caret = line.length) => {
    const reply = await ask(r, { op: "tabComplete", line: enc.encode(line), caret });
    const c = (reply["result"] as { completion: { line: Uint8Array; caret: number } | null })
      .completion;
    return c === null ? null : { line: latin1(c.line), caret: c.caret };
  };
  // the newest line first; the plugin's string replaces the word
  assert.deepEqual(await complete("look wo"), { line: "look WOMBAT", caret: 11 });
  // a plugin that returns nothing leaves the word
  assert.deepEqual(await complete("look wal"), { line: "look wallaby", caret: 12 });
  // nothing found, nothing before the caret
  assert.equal(await complete("look zz"), null);
  assert.equal(await complete("look "), null);
  // the options: a space after, lower case, the default words first
  await ask(r, {
    op: "setOptions",
    owner: null,
    options: {
      tab_completion_space: 1,
      lower_case_tab_completion: 1,
      tab_completion_defaults: enc.encode("walrus"),
    },
  });
  assert.deepEqual(await complete("wa"), { line: "walrus ", caret: 7 });
  assert.deepEqual(await complete("wom"), { line: "wombat ", caret: 7 });
  // each completion's word reached the plugin, lower-cased before it when asked
  assert.deepEqual(await lua(r, `CallPlugin ("${PLUGIN_ID}", "words")`), [
    "Wombat,wallaby,walrus,wombat",
  ]);
  // echo off for a password: nothing is completed whatever the page sends
  r.send({ version: V, kind: "connect" });
  await r.settle();
  const wire = r.wires.last();
  wire.connect();
  await r.settle();
  assert.deepEqual(await complete("wo"), { line: "wombat ", caret: 7 });
  wire.receive(new Uint8Array([...enc.encode("Password: "), 255, 251, 1]));
  await r.settle();
  assert.equal(await complete("wo"), null);
});

/** A `commandLine` report of positions in bytes, as the page sends it. */
function commandLine(
  text: string,
  start: number,
  end = start,
  more: { backward?: boolean; focused?: boolean } = {},
): PageToEngine {
  return {
    version: V,
    kind: "commandLine",
    text: enc.encode(text),
    selectionStart: start,
    selectionEnd: end,
    ...more,
  };
}

const CARET = `local s = GetCommandLineStarts ()
  Note (GetCommandCursorPosition () .. " " .. GetCommandCursorLine () .. " " ..
    table.concat (s, ",") .. " " .. GetInfo (236) .. " " .. GetInfo (237))`;

test("the command window's caret, its line and the line starts", async () => {
  const r = await scripted();
  r.send({ version: V, kind: "pageState", page: FULL_PAGE });
  // With no width anywhere the text is one line.
  r.send(commandLine("look", 4, 4, { focused: true }));
  await r.settle();
  assert.deepEqual(await lua(r, CARET), ["5 1 1 5 0"]);
  // The input font draws 8 pixels a character, so 80 pixels hold ten.
  await lua(r, `SetCommandWindowWidth (80)`);
  r.send(commandLine("say hello there friend", 12, 12, { focused: true }));
  await r.settle();
  assert.deepEqual(await lua(r, CARET), ["13 2 1,11,17 13 0"]);
  // A caret at a break is at the start of the next line.
  r.send(commandLine("say hello there friend", 10, 10, { focused: true }));
  await r.settle();
  assert.deepEqual(await lua(r, CARET), ["11 2 1,11,17 11 0"]);
  // a selection made forwards has the caret at its end, one made backwards at its start
  r.send(commandLine("say hello there friend", 4, 17, { focused: true }));
  await r.settle();
  assert.deepEqual(await lua(r, CARET), ["18 3 1,11,17 5 17"]);
  r.send(commandLine("say hello there friend", 4, 17, { focused: true, backward: true }));
  await r.settle();
  assert.deepEqual(await lua(r, CARET), ["5 1 1,11,17 5 17"]);
  // Without the keyboard there is no line, and no caret while text is selected.
  r.send(commandLine("say hello there friend", 4, 17, { backward: true }));
  await r.settle();
  assert.deepEqual(await lua(r, CARET), ["0 0 1,11,17 5 17"]);
  r.send(commandLine("say hello there friend", 12, 12));
  await r.settle();
  assert.deepEqual(await lua(r, CARET), ["13 0 1,11,17 13 0"]);
  // A script's new text wraps at once.
  await lua(r, `PushCommand () SetCommand ("abcd efghi jklmn")`);
  assert.deepEqual(await lua(r, CARET), ["17 0 1,12 17 0"]);
  assert.deepEqual(
    await lua(
      r,
      `PasteCommand (" opqrstuvwxyz") Note (table.concat (GetCommandLineStarts (), ","))`,
    ),
    ["1,12,18,28"],
  );
});

test("the command wraps at the input line's own width while no width is set", async () => {
  const r = await scripted();
  r.send({ version: V, kind: "pageState", page: { ...FULL_PAGE, inputWidth: 80 } });
  r.send(commandLine("say hello there friend", 0, 0));
  await r.settle();
  const starts = `Note (table.concat (GetCommandLineStarts (), ","))`;
  assert.deepEqual(await lua(r, starts), ["1,11,17"]);
  // A width set takes its place, and 0 puts it back.
  assert.deepEqual(await lua(r, `SetCommandWindowWidth (120) ${starts}`), ["1,17"]);
  assert.deepEqual(await lua(r, `SetCommandWindowWidth (0) ${starts}`), ["1,11,17"]);
  r.send({ version: V, kind: "pageState", page: { ...FULL_PAGE, inputWidth: 400 } });
  await r.settle();
  assert.deepEqual(await lua(r, starts), ["1"]);
});

test("the command is one line while echo is off", async () => {
  const r = await scripted();
  r.send({ version: V, kind: "pageState", page: FULL_PAGE });
  await lua(r, `SetCommandWindowWidth (80)`);
  r.send(commandLine("say hello there friend", 22, 22, { focused: true }));
  r.send({ version: V, kind: "connect" });
  await r.settle();
  const wire = r.wires.last();
  wire.connect();
  await r.settle();
  assert.deepEqual(await lua(r, CARET), ["23 3 1,11,17 23 0"]);
  wire.receive(new Uint8Array([...enc.encode("Password: "), 255, 251, 1]));
  await r.settle();
  // A typed command is a secret line now, so the script runs from a link.
  assert.deepEqual(await luaLink(r, CARET), ["1 1 1 1 0"]);
  // What the page sends of a hidden line changes nothing.
  r.send(commandLine("hunter2 hunter2 hunter2", 23, 23, { focused: true }));
  await r.settle();
  assert.deepEqual(await luaLink(r, CARET), ["1 1 1 1 0"]);
});

test("the command window's positions are bytes of a UTF-8 world", async () => {
  const r = await scripted();
  await ask(r, { op: "setOptions", owner: null, options: { utf_8: 1 } });
  // In "héllo wörld" é is bytes 1 and 2 and ö bytes 8 and 9, of 13 bytes.
  // At 56 pixels, seven characters of 8, "héllo " is the first line.
  await lua(r, `SetCommandWindowWidth (56)`);
  const text = "héllo wörld";
  r.send(commandLine(text, 13, 13, { focused: true }));
  await r.settle();
  assert.deepEqual(await lua(r, CARET), ["14 2 1,8 14 0"]);
  r.send(commandLine(text, 1, 3, { focused: true }));
  await r.settle();
  assert.deepEqual(await lua(r, CARET), ["4 1 1,8 2 3"]);
  // a position inside a character is that character's start
  assert.deepEqual(await lua(r, `SetCommandSelection (3, 9) ${CARET}`), ["9 2 1,8 2 8"]);
  // First after Last selects the range with the caret at Last
  assert.deepEqual(await lua(r, `SetCommandSelection (10, 2) ${CARET}`), ["2 1 1,8 2 8"]);
  // a start of -1 removes the selection and leaves the caret
  assert.deepEqual(await lua(r, `SetCommandSelection (0, 5) ${CARET}`), ["2 1 1,8 2 0"]);
  // an end of -1, or past the text, is the end
  assert.deepEqual(await lua(r, `SetCommandSelection (1, -1) ${CARET}`), ["14 2 1,8 1 13"]);
  assert.deepEqual(await lua(r, `SetCommandSelection (5, 100) ${CARET}`), ["14 2 1,8 5 13"]);
  assert.deepEqual(await lua(r, `SelectCommand () ${CARET}`), ["14 2 1,8 1 13"]);
  // PasteCommand replaces the selected bytes and returns them
  assert.deepEqual(
    await lua(
      r,
      `SetCommandSelection (2, 3) local was = PasteCommand ("e")
       Note (tostring (was == "\\195\\169") .. " " .. GetCommand () .. " " .. GetCommandCursorPosition ())`,
    ),
    ["true hello wÃ¶rld 3"],
  );
  // the page is sent the positions as the script gave them, in bytes
  const selects = effects(r, "commandWindow")
    .map((e) => (e?.effect === "commandWindow" ? e.action : null))
    .filter((a) => a?.op === "select");
  assert.deepEqual(selects, [
    { op: "select", start: 2, end: 9 },
    { op: "select", start: 9, end: 2 },
    { op: "select", start: -1, end: 5 },
    { op: "select", start: 0, end: -1 },
    { op: "select", start: 4, end: 100 },
    { op: "select", start: 0, end: -1 },
    { op: "select", start: 1, end: 3 },
  ]);
});

test("the command-window functions' arguments, errors and 0 returns", async () => {
  const r = await scripted();
  r.send({ version: V, kind: "pageState", page: FULL_PAGE });
  await r.settle();
  // Called through pcall, Lua names the function '?'.
  const err = (call: string) => `Note (select (2, pcall (${call})))`;
  // extra arguments are ignored
  assert.deepEqual(
    await lua(
      r,
      `Note (GetCommandCursorPosition (9) .. " " .. GetCommandCursorLine (9) .. " " ..
        #GetCommandLineStarts (9))`,
    ),
    ["1 0 1"],
  );
  assert.deepEqual(await lua(r, err("SetCommandWindowWidth")), [
    "bad argument #1 to '?' (number expected, got no value)",
  ]);
  assert.deepEqual(await lua(r, err(`SetCommandWindowWidth, "wide"`)), [
    "bad argument #1 to '?' (number expected, got string)",
  ]);
  assert.deepEqual(await lua(r, err("GetCommandWindowDesiredHeight, nil")), [
    "bad argument #1 to '?' (number expected, got nil)",
  ]);
  assert.deepEqual(await lua(r, err(`SetCommandWindowAutoResizeSuppressed, "yes"`)), [
    "bad argument #1 to '?' (number expected, got string)",
  ]);
  assert.deepEqual(await lua(r, err("SetCommandWindowAutoResizeSuppressed, {}")), [
    "bad argument #1 to '?' (number expected, got table)",
  ]);
  assert.deepEqual(
    await lua(
      r,
      `Note (table.concat ({ SetCommandWindowWidth ("300"), SetCommandWindowWidth (65535),
        SetCommandWindowWidth (65536), SetCommandWindowWidth (-1), SetCommandWindowWidth (1e10),
        SetCommandWindowWidth (0.9) }, " "))`,
    ),
    ["0 0 30046 30046 30046 0"],
  );
  assert.deepEqual(
    await lua(
      r,
      `Note (table.concat ({ SetCommandWindowAutoResizeSuppressed (),
        SetCommandWindowAutoResizeSuppressed (nil), SetCommandWindowAutoResizeSuppressed (true),
        SetCommandWindowAutoResizeSuppressed (1), SetCommandWindowAutoResizeSuppressed ("0") }, " "))`,
    ),
    ["0 0 0 0 0"],
  );
  // The desired height is 0 for a negative height, and with auto-resize off the height asked about.
  assert.deepEqual(
    await lua(
      r,
      `Note (GetCommandWindowDesiredHeight (-1) .. " " .. GetCommandWindowDesiredHeight ("40"))`,
    ),
    ["0 40"],
  );
  await ask(r, {
    op: "setOptions",
    owner: null,
    options: { auto_resize_command_window: 1, auto_resize_minimum_lines: 2 },
  });
  // the input font's 15 pixels a line, for at least 2 lines, plus 4, whether suppressed or not
  assert.deepEqual(await lua(r, `Note (GetCommandWindowDesiredHeight (40))`), ["34"]);
  await lua(r, `SetCommandWindowAutoResizeSuppressed (true)`);
  assert.deepEqual(await lua(r, `Note (GetCommandWindowDesiredHeight (40))`), ["34"]);
  // Three lines at the input line's own 40 pixels, five characters of 8.
  r.send({ version: V, kind: "pageState", page: { ...FULL_PAGE, inputWidth: 40 } });
  r.send(commandLine("aaaa bbbb cccc", 0, 0));
  await r.settle();
  assert.deepEqual(await lua(r, `Note (GetCommandWindowDesiredHeight (40))`), ["49"]);
  // One line at 300 pixels, which counts as the least of 2.
  await lua(r, `SetCommandWindowWidth (300)`);
  assert.deepEqual(await lua(r, `Note (GetCommandWindowDesiredHeight (40))`), ["34"]);
  await lua(r, `SetCommandWindowWidth (40)`);
  assert.deepEqual(await lua(r, `Note (GetCommandWindowDesiredHeight (40))`), ["49"]);
  // More lines than the most give the most, unless the window is already taller.
  await ask(r, { op: "setOptions", owner: null, options: { auto_resize_maximum_lines: 2 } });
  assert.deepEqual(await lua(r, `Note (GetCommandWindowDesiredHeight (34))`), ["34"]);
  assert.deepEqual(await lua(r, `Note (GetCommandWindowDesiredHeight (35))`), ["35"]);
});

test("the width in force is capped by the wrap column while the world wraps input", async () => {
  const r = await scripted();
  // An average character width of 7.4 pixels counts as 7. The input font draws 8.
  r.send({ version: V, kind: "pageState", page: { ...FULL_PAGE, inputWidth: 200 } });
  r.send(commandLine("a".repeat(40), 0, 0));
  await r.settle();
  const starts = `Note (table.concat (GetCommandLineStarts (), ","))`;
  const set = (options: Record<string, number>) =>
    ask(r, { op: "setOptions", owner: null, options });
  await set({ wrap_input: 1, wrap_column: 20 });
  // The input line's own 200 pixels are not capped, 25 characters a line.
  assert.deepEqual(await lua(r, starts), ["1,26"]);
  // 1000 pixels capped at 21 columns of 7, 147 pixels, 18 characters a line.
  assert.deepEqual(await lua(r, `SetCommandWindowWidth (1000) ${starts}`), ["1,19,37"]);
  // 31 columns of 7 are 217 pixels, 27 characters.
  await set({ wrap_column: 30 });
  assert.deepEqual(await lua(r, starts), ["1,28"]);
  // A width under the cap stands.
  assert.deepEqual(await lua(r, `SetCommandWindowWidth (100) ${starts}`), ["1,13,25,37"]);
  // A character width of 9 makes the cap 21 columns of 9, 189 pixels, 23 characters.
  await set({ wrap_column: 20 });
  await lua(r, `SetCommandWindowWidth (1000)`);
  r.send({
    version: V,
    kind: "pageState",
    page: { ...FULL_PAGE, inputWidth: 200, inputFont: { charWidth: 9, lineHeight: 15 } },
  });
  await r.settle();
  assert.deepEqual(await lua(r, starts), ["1,24"]);
  // Without wrap_input the whole 1000 pixels hold the line.
  await set({ wrap_input: 0 });
  assert.deepEqual(await lua(r, starts), ["1"]);
});

/** A WAVE file of `samples` silent 8-bit mono samples. */
function wave(samples = 8): string {
  const u32 = (n: number) =>
    String.fromCharCode(n & 255, (n >> 8) & 255, (n >> 16) & 255, n >>> 24);
  const u16 = (n: number) => String.fromCharCode(n & 255, (n >> 8) & 255);
  const fmt = "fmt " + u32(16) + u16(1) + u16(1) + u32(8000) + u32(8000) + u16(1) + u16(8);
  const data = "data" + u32(samples) + "\x80".repeat(samples);
  return "RIFF" + u32(4 + fmt.length + data.length) + "WAVE" + fmt + data;
}

test("sound: PlaySound reads the sounds folder, buffers are chosen and followed, Sound plays outside them", async () => {
  const r = await scripted({
    files: {
      "sounds\\ding.wav": wave(),
      "sounds\\bad.wav": "RIFFxxxxWAVEjunk",
      "beep.wav": wave(4),
    },
  });
  assert.deepEqual(
    await lua(
      r,
      `Note (table.concat ({ PlaySound (0, "ding.wav", false, -6, 50), GetSoundStatus (1),
        PlaySound (3, "ding.wav", true), GetSoundStatus (3), PlaySound (2, "missing.wav"),
        PlaySound (2, "bad.wav"), GetSoundStatus (2), PlaySound (3, "missing.wav"),
        PlaySound (3, "bad.wav"), GetSoundStatus (3), PlaySound (11, "ding.wav"),
        PlaySound (4, ""), PlaySound (3, "", true, -3, -20), PlaySound (0, "x"),
        GetSoundStatus (0), GetSoundStatus (5), Sound (""), Sound ("nothere.wav"),
        Sound ("beep.wav") }, " "))`,
    ),
    ["0 1 0 1 30051 30004 -2 30051 30004 1 30046 30046 0 30046 -1 -2 30003 30004 0"],
  );
  const sounds = r.posted
    .filter((m) => m.kind === "sound")
    .map((m) => (m.kind === "sound" ? m.sound : null));
  assert.deepEqual(
    sounds.map((s) =>
      s === null
        ? ""
        : s.op === "play"
          ? `play ${s.buffer} ${latin1(s.file)} ${s.data.length} ${s.loop} ${s.volume} ${s.pan}`
          : s.op === "adjust"
            ? `adjust ${s.buffer} ${s.volume} ${s.pan} ${s.loop}`
            : s.op === "stop"
              ? `stop ${s.buffer}`
              : s.op,
    ),
    [
      `play 1 ding.wav ${wave().length} false -6 50`,
      `play 3 ding.wav ${wave().length} true 0 0`,
      "adjust 3 -3 -20 true",
      `play 0 beep.wav ${wave(4).length} false 0 0`,
    ],
  );
  // the page says buffer 1 ended: stopped (0), then let go by the next PlaySound (-2)
  r.send({ version: V, kind: "soundEnded", buffer: 1 });
  await r.settle();
  assert.deepEqual(
    await lua(
      r,
      `local a = GetSoundStatus (1) StopSound (3) Note (a .. " " .. GetSoundStatus (3) .. " " .. StopSound (12))`,
    ),
    ["0 -2 30046"],
  );
  assert.deepEqual(await lua(r, `PlaySound (2, "ding.wav") Note (GetSoundStatus (1))`), ["-2"]);
  assert.deepEqual(await lua(r, `Note (StopSound () .. " " .. GetSoundStatus (2))`), ["0 -2"]);
});

/** A 1 by 1 PNG, one opaque red pixel. */
const RED_PNG = atob(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
);

test("output images: both layers told when the world opens, then each change with the file's bytes", async () => {
  const r = await scripted({ files: { "red.png": RED_PNG } });
  const first = effects(r, "outputImage");
  assert.deepEqual(first, [
    { effect: "outputImage", layer: "background", mode: 0, image: null },
    { effect: "outputImage", layer: "foreground", mode: 0, image: null },
  ]);
  assert.deepEqual(
    await lua(
      r,
      `Note (SetBackgroundImage ("red.png", 13) .. " " .. SetForegroundImage ("red.png", 14))`,
    ),
    ["0 30046"],
  );
  const after = effects(r, "outputImage").slice(2);
  assert.equal(after.length, 1);
  const e = after[0];
  assert.ok(e !== null && e !== undefined && e.effect === "outputImage");
  assert.equal(e.layer, "background");
  assert.equal(e.mode, 13);
  assert.equal(e.image?.format, "png");
  assert.equal(latin1(e.image!.data), RED_PNG);
});

test("WindowLoadImage looks for a relative .bmp name in the store's install folder", async () => {
  const r = await scripted({
    files: {
      "pic.bmp": latin1(encodeBmp(1, 1, new Uint32Array([0x0000ff]))),
      "worlds\\pic.bmp": latin1(encodeBmp(1, 1, new Uint32Array([0xff0000]))),
    },
  });
  assert.deepEqual(
    await lua(
      r,
      `local moved = ChangeDir ("worlds") WindowCreate ("w", 0, 0, 1, 1, 12, 0, 0) ` +
        `local function load (name) WindowLoadImage ("w", "i", name) WindowDrawImage ("w", "i", 0, 0, 0, 0, 1) return WindowGetPixel ("w", 0, 0) end ` +
        `Note (moved .. " " .. load ("pic.bmp") .. " " .. load ("C:\\\\MUSHclient\\\\worlds\\\\pic.bmp"))`,
    ),
    [`1 ${0x0000ff} ${0xff0000}`],
  );
});

test("the store's font folder: a font file put in C:\\Windows\\Fonts is found when a world opens", async () => {
  const r = rig();
  r.send(start());
  await r.settle();
  const put = await ask(r, {
    op: "importFiles",
    folder: enc.encode("C:\\Windows\\Fonts"),
    replace: [],
    files: [{ name: enc.encode("tiny.fon"), data: tinyFixedFon() }],
  });
  assert.equal(put["outcome"], "ok", JSON.stringify(put));
  r.send({ version: V, kind: "openWorld", file: last(r, "ready")!.worlds[0]!.file });
  await r.settle();
  await ask(r, { op: "setOptions", owner: null, options: { script_prefix: enc.encode("/") } });
  assert.deepEqual(
    await lua(
      r,
      `WindowCreate ("w", 0, 0, 40, 20, 12, 0, 0)
       Note (WindowFont ("w", "f", "Tiny Fixed", 6) .. " " .. WindowFontInfo ("w", "f", 21))`,
    ),
    ["0 Tiny Fixed"],
  );
});

/** An invented plugin that uses a font when it installs, without AddFont. */
const FONT_PLUGIN = `<?xml version="1.0" encoding="iso-8859-1"?>
<!DOCTYPE muclient>
<muclient>
<plugin name="Font_User" author="t" id="${PLUGIN_ID}" language="Lua" purpose="t" save_state="n"
 date_written="2026-12-01 10:00:00" requires="4.00" version="1.0" sequence="5000">
</plugin>
<script><![CDATA[
function families ()
  local names = {}
  for name in pairs (utils.getfontfamilies ()) do table.insert (names, name) end
  table.sort (names)
  return table.concat (names, ",")
end
function OnPluginInstall ()
  WindowCreate ("w", 0, 0, 40, 20, 12, 0, 0)
  Note ("install: " .. families () .. " " .. WindowFont ("w", "f", "Tiny Fixed", 6) .. " " ..
    WindowFontInfo ("w", "f", 21))
end
]]></script>
</muclient>
`;

test("the install folder's font files: loaded when the world opens, before its plugins install", async () => {
  const r = await scripted({
    files: {
      "worlds\\plugins\\p.xml": FONT_PLUGIN,
      "tiny.fon": latin1(tinyFixedFon()),
      "broken.ttf": "not a font at all",
      "C:\\Windows\\Fonts\\bad.ttf": "not a font at all",
      "C:\\Windows\\Fonts\\readme.txt": "not a font at all",
      "worlds\\deeper.ttf": latin1(buildTtf({ family: "Deeper" })),
    },
  });
  assert.ok(r.lines().includes("install: Tiny Fixed 0 Tiny Fixed"), r.lines().join("\n"));
  // Each font file that holds no font is reported once in the page's log.
  const reported = r.posted.filter(
    (m) => m.kind === "log" && m.text.endsWith("could not be loaded"),
  );
  assert.deepEqual(
    reported.map((m) => (m.kind === "log" ? [m.level, m.text] : null)),
    [
      ["warning", 'the font file "C:\\Windows\\Fonts\\bad.ttf" could not be loaded'],
      ["warning", 'the font file "C:\\MUSHclient\\broken.ttf" could not be loaded'],
    ],
  );
  const numbers = `table.concat ({ WindowFontInfo ("w", "f", 1), WindowFontInfo ("w", "f", 6),
    WindowFontInfo ("w", "f", 7), WindowFontInfo ("w", "f", 21) }, " ")`;
  const before = await lua(r, `Note (${numbers})`);
  assert.deepEqual(before, ["8 5 5 Tiny Fixed"]);
  // GetInfo (76) reports the file only once a script has added it.
  assert.deepEqual(await lua(r, `Note ("[" .. GetInfo (76) .. "]")`), ["[]"]);
  assert.deepEqual(
    await lua(r, `Note (AddFont ("C:\\\\MUSHclient\\\\tiny.fon") .. " " .. GetInfo (76))`),
    ["0 C:\\MUSHclient\\tiny.fon"],
  );
  assert.deepEqual(
    await lua(r, `local n = 0 for k in pairs (utils.getfontfamilies ()) do n = n + 1 end Note (n)`),
    ["1"],
  );
  assert.deepEqual(
    await lua(r, `WindowFont ("w", "f", "Tiny Fixed", 6) Note (${numbers})`),
    before,
  );
  // The Options font list names it once, and not the subfolder's file.
  assert.deepEqual((await ask(r, { op: "fontFamilies" }))["result"], {
    families: [{ name: "Tiny Fixed", fixedPitch: true }],
  });
});

const LIBERATION = new URL("external/liberation-fonts-ttf-2.1.5/", new URL("../", import.meta.url));
test("the shipped fonts in the bundle's font folder answer for the fonts a script lacks", {
  skip: fs.existsSync(LIBERATION) ? false : "external/liberation-fonts-ttf-2.1.5 is absent",
}, async () => {
  const names = fs.readdirSync(LIBERATION).filter((n) => /^Liberation(Mono|Sans)-/.test(n));
  assert.equal(names.length, 8);
  const r = await scripted({
    files: Object.fromEntries(
      names.map((n) => [
        `C:\\Windows\\Fonts\\${n}`,
        fs.readFileSync(new URL(n, LIBERATION), "latin1"),
      ]),
    ),
  });
  const said = await lua(
    r,
    `WindowCreate ("w", 0, 0, 40, 20, 12, 0, 0)
     local function face (name, pitch)
       WindowFont ("w", "f", name, 10, false, false, false, false, 1, pitch)
       Note (WindowFontInfo ("w", "f", 21))
     end
     face ("Arial", 0) face ("Courier New", 0) face ("Lucida Console", 0) face ("Consolas", 0)
     face ("No Such Font", 0) face ("No Such Font", 49)
     local names = {}
     for name in pairs (utils.getfontfamilies ()) do table.insert (names, name) end
     table.sort (names)
     Note (table.concat (names, ","))`,
  );
  assert.deepEqual(said, [
    "Liberation Sans",
    "Liberation Mono",
    "Liberation Mono",
    "Liberation Mono",
    "Liberation Sans",
    "Liberation Mono",
    "Liberation Mono,Liberation Sans",
  ]);
  await ask(r, {
    op: "setOptions",
    owner: null,
    options: { output_font_name: enc.encode("Courier New") },
  });
  assert.equal(await wantFont(r, "Courier New"), "C:\\Windows\\Fonts\\LiberationMono-Regular.ttf");
  assert.equal(
    await wantFont(r, "Courier New", true),
    "C:\\Windows\\Fonts\\LiberationMono-Bold.ttf",
  );
});

test("a script that asks for the world's missing output or input font gets a fixed-pitch one", async () => {
  const r = await scripted({
    files: {
      "C:\\Windows\\Fonts\\m.ttf": latin1(buildTtf({ family: "Mono" })),
      "C:\\Windows\\Fonts\\s.ttf": latin1(
        buildTtf({ family: "Sans", os2: false, postFixed: false, spaceAdvance: 500 }),
      ),
    },
  });
  const said = await lua(
    r,
    `WindowCreate ("w", 0, 0, 40, 20, 12, 0, 0)
     local function face (name)
       WindowFont ("w", "f", name, 10)
       Note (WindowFontInfo ("w", "f", 21))
     end
     face ("Menlo")
     SetAlphaOption ("output_font_name", "Menlo") face ("Menlo") face ("Monaco")
     SetAlphaOption ("output_font_name", "Monaco") face ("Menlo") face ("Monaco")
     SetAlphaOption ("input_font_name", "MENLO") face ("Menlo")
     SetAlphaOption ("output_font_name", "Sans") face ("Sans")
     SetAlphaOption ("output_font_name", "") face ("")`,
  );
  assert.deepEqual(said, ["Sans", "Mono", "Sans", "Sans", "Mono", "Mono", "Sans", "Sans"]);
});

test("a script's font that is missing is written to the page's log once, and not to the output", async () => {
  const r = await scripted({
    files: {
      "C:\\Windows\\Fonts\\m.ttf": latin1(buildTtf({ family: "Mono" })),
      "C:\\Windows\\Fonts\\s.ttf": latin1(
        buildTtf({ family: "Sans", os2: false, postFixed: false, spaceAdvance: 500 }),
      ),
    },
  });
  const logged = (): (string | undefined)[][] =>
    r.posted.flatMap((m) =>
      m.kind === "log" && /fallback|font file/.test(m.text) ? [[m.level, m.text]] : [],
    );
  const said = await lua(
    r,
    `WindowCreate ("w", 0, 0, 40, 20, 12, 0, 0)
     local function face (name, size)
       Note (WindowFont ("w", "f", name, size) .. " " .. (WindowFontInfo ("w", "f", 21) or ""))
     end
     face ("Consolas", 10) face ("CONSOLAS", 12) face ("Tahoma\\233", 10) face ("Mono", 10)
     face ("", 10) face ("", 0)
     Note (AddFont ("none.ttf")) Note (AddFont ("NONE.TTF"))`,
  );
  assert.deepEqual(said, [
    "0 Mono",
    "0 Mono",
    "0 Sans",
    "0 Mono",
    "0 Sans",
    "0 ",
    "30051",
    "30051",
  ]);
  const expected = [
    ["info", 'your files have no font "Consolas", so miniwindows use the fallback font "Mono"'],
    ["info", 'your files have no font "Tahoma\u00e9", so miniwindows use the fallback font "Sans"'],
    ["warning", 'the font file "none.ttf" could not be loaded'],
  ];
  assert.deepEqual(logged(), expected);
  // The next world opened in the page is told again.
  r.send({ version: V, kind: "closeWorld" });
  await r.settle();
  r.send({ version: V, kind: "openWorld", file: last(r, "ready")!.worlds[0]!.file });
  await r.settle();
  await ask(r, { op: "setOptions", owner: null, options: { script_prefix: enc.encode("/") } });
  await lua(r, `WindowCreate ("w", 0, 0, 40, 20, 12, 0, 0) WindowFont ("w", "f", "Consolas", 9)`);
  assert.deepEqual(logged(), [...expected, expected[0]]);
});

test("the install folder's font files: the page is sent one for the output font it lacks", async () => {
  const r = await scripted({ files: { "mine.ttf": latin1(buildTtf({ family: "Mine" })) } });
  await ask(r, {
    op: "setOptions",
    owner: null,
    options: { output_font_name: enc.encode("Mine") },
  });
  r.send({
    version: V,
    kind: "fontWanted",
    family: enc.encode("Mine"),
    bold: false,
    italic: false,
  });
  await r.settle();
  const sent = r.posted.filter((m) => m.kind === "fontFile");
  assert.equal(sent.length, 1);
  const answer = sent[0]!.kind === "fontFile" ? sent[0]!.answer : null;
  assert.equal(answer?.kind, "file");
  assert.equal(answer?.kind === "file" ? latin1(answer.path) : "", "C:\\MUSHclient\\mine.ttf");
});

/** The path of the file the page is sent for a font it lacks, or the answer's kind. */
async function wantFont(r: Rig, family: string, bold = false): Promise<string | undefined> {
  const before = r.posted.length;
  r.send({ version: V, kind: "fontWanted", family: enc.encode(family), bold, italic: false });
  await r.settle();
  const m = r.posted.slice(before).find((p) => p.kind === "fontFile");
  if (m?.kind !== "fontFile") return undefined;
  assert.equal(latin1(m.family), family);
  return m.answer.kind === "file" ? latin1(m.answer.path) : m.answer.kind;
}

test("a missing output or input font is answered with the file a miniwindow draws that name in", async () => {
  const files = {
    "C:\\Windows\\Fonts\\m.ttf": latin1(buildTtf({ family: "Mono" })),
    "C:\\Windows\\Fonts\\mb.ttf": latin1(buildTtf({ family: "Mono", style: "Bold" })),
    // First of the fixed-pitch families by name, but not in the font folder.
    "a.ttf": latin1(buildTtf({ family: "Another" })),
  };
  const r = await scripted({ files });
  const setFonts = (output: string, input: string) =>
    ask(r, {
      op: "setOptions",
      owner: null,
      options: { output_font_name: enc.encode(output), input_font_name: enc.encode(input) },
    });
  await setFonts("Courier New", "No Such Font");
  assert.deepEqual(
    await lua(
      r,
      `WindowCreate ("w", 0, 0, 40, 20, 12, 0, 0)
       WindowFont ("w", "f", "No Such Font", 10, false, false, false, false, 1, 1)
       Note (WindowFontInfo ("w", "f", 21))`,
    ),
    ["Mono"],
  );
  assert.equal(await wantFont(r, "Courier New"), "C:\\Windows\\Fonts\\m.ttf");
  assert.equal(await wantFont(r, "Courier New", true), "C:\\Windows\\Fonts\\mb.ttf");
  assert.equal(await wantFont(r, "No Such Font"), "C:\\Windows\\Fonts\\m.ttf");
  // The log says that the file is a fallback.
  assert.deepEqual(
    r.posted.flatMap((m) => (m.kind === "log" && /is used from/.test(m.text) ? [m.text] : [])),
    [
      ["Courier New", "m.ttf"],
      ["Courier New", "mb.ttf"],
      ["No Such Font", "m.ttf"],
    ].map(
      ([name, file]) =>
        `your files have no font "${name}", so the fallback font "Mono" ` +
        `is used from C:\\Windows\\Fonts\\${file}`,
    ),
  );
  // A font that is neither the output's nor the input's is not answered.
  assert.equal(await wantFont(r, "Consolas"), undefined);
  // Another missing name, then the fallback family itself.
  await setFonts("Consolas", "Mono");
  assert.equal(await wantFont(r, "Consolas"), "C:\\Windows\\Fonts\\m.ttf");
  assert.equal(await wantFont(r, "Mono"), "C:\\Windows\\Fonts\\m.ttf");
  // The next world opened in the page is answered again.
  r.send({ version: V, kind: "closeWorld" });
  await r.settle();
  r.send({ version: V, kind: "openWorld", file: last(r, "ready")!.worlds[0]!.file });
  await r.settle();
  await setFonts("Consolas", "Mono");
  assert.equal(await wantFont(r, "Consolas"), "C:\\Windows\\Fonts\\m.ttf");
});

test("a file of the missing name itself wins over the fallback", async () => {
  const r = await scripted({
    files: {
      "C:\\Windows\\Fonts\\a.ttf": latin1(buildTtf({ family: "Mono" })),
      "C:\\Windows\\Fonts\\b.ttf": latin1(buildTtf({ family: "Courier New" })),
      "C:\\Windows\\Fonts\\tiny.fon": latin1(tinyFixedFon()),
    },
  });
  await ask(r, {
    op: "setOptions",
    owner: null,
    options: {
      output_font_name: enc.encode("Courier New"),
      input_font_name: enc.encode("Tiny Fixed"),
    },
  });
  assert.equal(await wantFont(r, "Courier New"), "C:\\Windows\\Fonts\\b.ttf");
  assert.equal(await wantFont(r, "Courier New", true), "none");
  assert.equal(await wantFont(r, "Tiny Fixed"), "bitmap");
  assert.ok(!r.posted.some((m) => m.kind === "log" && /fallback/.test(m.text)));
});

test("a missing output font has no file when the font folder is empty", async () => {
  const r = await scripted();
  await ask(r, {
    op: "setOptions",
    owner: null,
    options: { output_font_name: enc.encode("Courier New") },
  });
  assert.equal(await wantFont(r, "Courier New"), "none");
});

test("fontFamilies: the store's font folder with each family's pitch, with or without a world", async () => {
  const r = rig();
  r.send(start());
  await r.settle();
  const before = await ask(r, { op: "fontFamilies" });
  assert.equal(before["outcome"], "ok", JSON.stringify(before));
  assert.deepEqual(before["result"], { families: [] });
  await ask(r, {
    op: "importFiles",
    folder: enc.encode("C:\\Windows\\Fonts"),
    replace: [],
    files: [{ name: enc.encode("tiny.fon"), data: tinyFixedFon() }],
  });
  const after = await ask(r, { op: "fontFamilies" });
  assert.deepEqual(after["result"], { families: [{ name: "Tiny Fixed", fixedPitch: true }] });
  r.send({ version: V, kind: "openWorld", file: last(r, "ready")!.worlds[0]!.file });
  await r.settle();
  assert.deepEqual((await ask(r, { op: "fontFamilies" }))["result"], after["result"]);
});

test("SetCommandWindowHeight: refused as MUSHclient refuses, else the page sizes the input line", async () => {
  const r = await scripted();
  // No world window reported yet: refused, as MUSHclient without its frame.
  assert.deepEqual(await lua(r, `Note (SetCommandWindowHeight (30))`), ["30046"]);
  r.send({ version: V, kind: "pageState", page: FULL_PAGE });
  await r.settle();
  assert.deepEqual(
    await lua(
      r,
      `Note (table.concat ({ SetCommandWindowHeight (-1), SetCommandWindowHeight (411),
        SetCommandWindowHeight (410), SetCommandWindowHeight (0), SetCommandWindowHeight (65536 + 40),
        SetCommandWindowHeight (32768) }, " "))`,
    ),
    ["30046 30046 0 0 0 30046"],
  );
  const heights = effects(r, "commandWindow").flatMap((e) =>
    e !== null && e.effect === "commandWindow" && e.action.op === "height" ? [e.action.height] : [],
  );
  // 65536 + 40 is 40 as a C short; 32768 is -32768.
  assert.deepEqual(heights, [410, 0, 40]);
});

const SINGLE_WORLD = `<?xml version="1.0" encoding="iso-8859-1"?>
<!DOCTYPE muclient>
<muclient>
<world defaults="y" id="dddddddddddddddddddddddd" name="Acme" site="amethystmud.example" port="23" />
<include name="p.xml" plugin="y" />
<include name="Skip_Me.xml" plugin="y" />
</muclient>
`;

const SINGLE_FILES: Readonly<Record<string, string>> = {
  "worlds\\acme.mcl": SINGLE_WORLD,
  "worlds\\plugins\\Skip_Me.xml": pluginFile("Skipped", "a00000000000000000000009", 'Note "ran"'),
};

/** The server's answer to `GET client` for a client for one MUD. */
function singleAnswer(world = "worlds\\acme.mcl"): SettingsResponse {
  return {
    status: 200,
    body: JSON.stringify({
      mode: "single",
      target: "amethyst",
      world,
      title: "Acme",
      knownSites: ["amethystmud.example"],
      skipPlugins: ["skip_me.XML"],
    }),
  };
}

function singleStart(world = "worlds\\acme.mcl"): PageToEngine {
  return {
    ...(start() as Extract<PageToEngine, { kind: "start" }>),
    client: {
      target: "amethyst",
      world: enc.encode(world),
      skipPlugins: [enc.encode("skip_me.XML")],
    },
  };
}

test("one MUD: its world only, its target always, plugins left out and kept in the file", async () => {
  const backend = new MemoryBackend();
  const r = rig({ backend, files: SINGLE_FILES, client: [singleAnswer()] });
  r.send(singleStart());
  await r.settle();
  const ready = last(r, "ready");
  assert.ok(ready?.client);
  assert.deepEqual(
    [latin1(ready.client.world), ready.client.exists, ready.client.chosen],
    ["worlds\\acme.mcl", true, false],
  );
  // Another world is refused, whatever the page asks.
  r.send({ version: V, kind: "openWorld", file: enc.encode("worlds\\test.mcl") });
  await r.settle();
  const refused = last(r, "status");
  assert.equal(refused?.world.state, "failed");
  assert.match(
    refused?.world.state === "failed" ? refused.world.reason : "",
    /opens only its own world file \(worlds\\acme\.mcl\)/,
  );
  r.send({ version: V, kind: "openWorld", file: enc.encode("WORLDS\\Acme.mcl") });
  await r.settle();
  assert.equal(last(r, "status")?.world.state, "open");
  const logs = r.posted.flatMap((m) => (m.kind === "log" ? [m.text] : []));
  assert.equal(
    logs.filter((t) =>
      /Skip_Me\.xml was not loaded: this client is set to leave it out \(the world file asked for it\)/.test(
        t,
      ),
    ).length,
    1,
    logs.join("\n"),
  );
  assert.ok(!r.lines().includes("ran"));
  const plugins = (await ask(r, { op: "listPlugins" }))["result"] as {
    plugins: { name: Uint8Array }[];
    notLoaded: unknown[];
  };
  assert.deepEqual(
    plugins.plugins.map((p) => latin1(p.name)),
    ["P"],
  );
  assert.deepEqual(plugins.notLoaded, []);
  // Installing it by hand is refused in plain words, before the loader is asked.
  const install = await ask(r, {
    op: "installPlugin",
    file: enc.encode("worlds\\plugins\\Skip_Me.xml"),
  });
  assert.equal(errorCode(install), "rejected", JSON.stringify(install["error"]));
  assert.equal(
    (install["error"] as { message: string }).message,
    "This client is set to leave out the plugin Skip_Me.xml, so it was not installed.",
  );
  // The one target, though the world names amethystmud.example.
  r.send({ version: V, kind: "connect" });
  await r.settle();
  assert.equal(r.wires.last().target, "amethyst");
  // Worlds are not made, deleted or pointed elsewhere.
  for (const request of [
    { op: "createWorld", name: enc.encode("New"), target: enc.encode("amethyst") },
    { op: "deleteWorld", file: enc.encode("worlds\\test.mcl") },
    { op: "chooseTarget", file: enc.encode("worlds\\acme.mcl"), target: enc.encode("x") },
  ]) {
    const reply = await ask(r, request);
    assert.equal(errorCode(reply), "rejected", JSON.stringify(request));
  }
  // Saved, the world file still names the plugin it left out.
  await ask(r, { op: "saveWorld" });
  const saved = latin1(
    (
      (await ask(r, { op: "readFile", path: enc.encode("worlds\\acme.mcl") }))["result"] as {
        data: Uint8Array;
      }
    ).data,
  );
  assert.match(saved, /<include name="Skip_Me\.xml" plugin="y" \/>/);
  assert.match(saved, /<include name="p\.xml" plugin="y" \/>/);
});

test("one MUD: the player's own world file chosen, kept across sessions, the configured one the fallback", async () => {
  const backend = new MemoryBackend();
  const r = rig({ backend, files: SINGLE_FILES, client: [singleAnswer()] });
  r.send(singleStart());
  await r.settle();
  const use = (file: string) => ask(r, { op: "useWorld", file: enc.encode(file) });
  assert.equal(errorCode(await use("worlds\\nothere.mcl")), "not-found");
  assert.equal(errorCode(await use("worlds\\plugins\\p.xml")), "rejected");
  assert.equal(errorCode(await use("..\\x.mcl")), "rejected");
  const chosen = (await use("worlds\\test.mcl"))["result"] as {
    world: Uint8Array;
    exists: boolean;
    chosen: boolean;
  };
  assert.deepEqual(
    [latin1(chosen.world), chosen.exists, chosen.chosen],
    ["worlds\\test.mcl", true, true],
  );
  const asked = (await ask(r, { op: "clientWorld" }))["result"] as { world: Uint8Array };
  assert.equal(latin1(asked.world), "worlds\\test.mcl");
  r.send({ version: V, kind: "openWorld", file: enc.encode("worlds\\test.mcl") });
  await r.settle();
  assert.equal(last(r, "status")?.world.state, "open");
  r.send({ version: V, kind: "closeWorld" });
  await r.settle();
  // The configured file was never written.
  const configured = latin1(
    (
      (await ask(r, { op: "readFile", path: enc.encode("worlds\\acme.mcl") }))["result"] as {
        data: Uint8Array;
      }
    ).data,
  );
  assert.equal(configured, SINGLE_WORLD);
  // A new session on the same store opens the choice.
  const again = rig({ backend, files: SINGLE_FILES, client: [singleAnswer()] });
  again.send(singleStart());
  await again.settle();
  assert.equal(latin1(last(again, "ready")!.client!.world), "worlds\\test.mcl");
  // Naming the configured file goes back to it.
  const back = (await ask(again, { op: "useWorld", file: enc.encode("worlds\\acme.mcl") }))[
    "result"
  ] as { world: Uint8Array; chosen: boolean };
  assert.deepEqual([latin1(back.world), back.chosen], ["worlds\\acme.mcl", false]);
});

test("one MUD: a build without its world file says so; many mode refuses the single-mode requests", async () => {
  const r = rig({ client: [singleAnswer("worlds\\Missing.mcl")] });
  r.send(singleStart("worlds\\Missing.mcl"));
  await r.settle();
  const client = last(r, "ready")?.client;
  assert.deepEqual(
    [latin1(client!.world), client!.exists, client!.chosen],
    ["worlds\\Missing.mcl", false, false],
  );
  const many = rig();
  many.send(start());
  await many.settle();
  assert.equal(last(many, "ready")?.client, undefined);
  assert.equal(errorCode(await ask(many, { op: "clientWorld" })), "rejected");
  assert.equal(
    errorCode(await ask(many, { op: "useWorld", file: enc.encode("worlds\\test.mcl") })),
    "rejected",
  );
});

test("the server's settings: each kind of answer, and nothing starts before a definite one", async () => {
  // A plain static server has no such endpoint: any number of worlds.
  const plain = rig({ client: [{ status: 404, body: "Not Found" }] });
  plain.send(start());
  await plain.settle();
  assert.equal(last(plain, "ready")?.settings, undefined);
  // The server says "many" in so many words.
  const many = rig({
    client: [{ status: 200, body: JSON.stringify({ mode: "many", target: null, world: null }) }],
  });
  many.send(start());
  await many.settle();
  assert.ok(last(many, "ready"));
  assert.equal(last(many, "ready")?.settings, undefined);
  // Single: the engine's own reading, in `ready`.
  const single = rig({ files: SINGLE_FILES, client: [singleAnswer()] });
  single.send(start());
  await single.settle();
  assert.deepEqual(last(single, "ready")?.settings, {
    mode: "single",
    target: "amethyst",
    world: "worlds\\acme.mcl",
    title: "Acme",
    knownSites: ["amethystmud.example"],
    skipPlugins: ["skip_me.XML"],
    maskTypingDefault: false,
    webAccess: [],
  });
  // Neither: no store, no world, no connection, until a definite answer.
  let stores = 0;
  const unsure = rig({
    files: SINGLE_FILES,
    storage: async (entries, options) => {
      stores++;
      return await startStorage({ ...options, bundle: entries, backend: "memory" });
    },
    client: [
      { status: 503, body: "busy" },
      { error: "no answer in 5000 ms" },
      { status: 200, body: "<html>index</html>" },
      { status: 200, body: JSON.stringify({ mode: "single", target: "amethyst" }) },
      { status: 200, body: JSON.stringify({ target: "amethyst", world: "worlds\\acme.mcl" }) },
      { status: 500, body: "{}" },
      singleAnswer(),
    ],
  });
  unsure.send(start());
  await unsure.settle();
  const waiting = async (): Promise<void> => {
    unsure.send({ version: V, kind: "openWorld", file: enc.encode("worlds\\acme.mcl") });
    unsure.send({ version: V, kind: "connect" });
    await unsure.settle();
    assert.equal(last(unsure, "ready"), undefined);
    assert.equal(stores, 0);
    assert.equal(unsure.wires.opened.length, 0);
    assert.ok(!unsure.posted.some((m) => m.kind === "status" && m.world.state === "open"));
  };
  await waiting();
  const warnings = () =>
    unsure.posted.flatMap((m) =>
      m.kind === "log" && /settings for this client could not be read/.test(m.text) ? [m.text] : [],
    );
  for (let i = 0; i < 5; i++) {
    unsure.loop.advance(60_000, 1000);
    await unsure.settle();
    if (i < 4) await waiting();
  }
  unsure.loop.advance(60_000, 1000);
  await unsure.settle();
  assert.equal(warnings().length, 6, warnings().join("\n"));
  assert.match(warnings()[0]!, /status 503\. No world opens and nothing connects until they are/);
  assert.match(warnings()[1]!, /could not be reached \(no answer in 5000 ms\)/);
  assert.match(warnings()[2]!, /is not JSON/);
  assert.match(warnings()[3]!, /names no world file/);
  assert.match(warnings()[4]!, /the mode undefined is not/);
  assert.match(warnings()[5]!, /status 500/);
  assert.equal(stores, 1);
  assert.equal(last(unsure, "ready")?.settings?.target, "amethyst");
});

test("the server's settings win over what the page was told, either way", async () => {
  // The page was told any number of worlds; the server says one MUD.
  const r = rig({ files: SINGLE_FILES, client: [singleAnswer()] });
  r.send(start());
  await r.settle();
  assert.equal(last(r, "ready")?.settings?.target, "amethyst");
  assert.ok(
    r.posted.some((m) => m.kind === "log" && /the engine holds to the server's/.test(m.text)),
  );
  r.send({ version: V, kind: "openWorld", file: enc.encode("worlds\\test.mcl") });
  await r.settle();
  assert.equal(last(r, "status")?.world.state, "failed");
  const made = await ask(r, {
    op: "createWorld",
    name: enc.encode("New"),
    target: enc.encode("amethyst"),
  });
  assert.equal(errorCode(made), "rejected");
  // The page was told one MUD; the server has no settings.
  const m = rig({ files: SINGLE_FILES });
  m.send(singleStart());
  await m.settle();
  assert.equal(last(m, "ready")?.client, undefined);
  assert.equal(last(m, "ready")?.settings, undefined);
  assert.ok(
    m.posted.some((x) => x.kind === "log" && /the engine holds to the server's/.test(x.text)),
  );
  // Agreeing, nothing is said.
  const same = rig({ files: SINGLE_FILES, client: [singleAnswer()] });
  same.send(singleStart());
  await same.settle();
  assert.ok(!same.posted.some((x) => x.kind === "log" && /holds to the server's/.test(x.text)));
});

test("one MUD: a plugin left out stays out however its path is spelled", async () => {
  const world = `<?xml version="1.0" encoding="iso-8859-1"?>
<!DOCTYPE muclient>
<muclient>
<world defaults="y" id="dddddddddddddddddddddddd" name="Acme" site="amethystmud.example" port="23"
 enable_scripts="y" script_language="Lua" />
<include name="Skip_Me.xml." plugin="y" />
<include name="Skip_Me.xml . " plugin="y" />
<include name="Skip_Me.xml::$DATA" plugin="y" />
<include name="state\\..\\Skip_Me.xml" plugin="y" />
<include name="C:/MUSHclient/worlds/plugins/./SKIP_ME.XML" plugin="y" />
</muclient>
`;
  const r = rig({
    files: { ...SINGLE_FILES, "worlds\\acme.mcl": world },
    client: [singleAnswer()],
  });
  r.send(start());
  await r.settle();
  r.send({ version: V, kind: "openWorld", file: enc.encode("worlds\\acme.mcl") });
  await r.settle();
  assert.equal(last(r, "status")?.world.state, "open");
  assert.ok(!r.lines().includes("ran"), r.lines().join("\n"));
  await ask(r, { op: "setOptions", owner: null, options: { script_prefix: enc.encode("/") } });
  assert.deepEqual(await lua(r, `Note ("scripts run")`), ["scripts run"]);
  // Through LoadPlugin, by other routes to the same file.
  for (const path of [
    "worlds\\\\plugins\\\\Skip_Me.xml.",
    "worlds\\\\plugins\\\\Skip_Me.xml . ",
    "worlds\\\\plugins\\\\Skip_Me.xml::$DATA",
    "worlds/plugins\\\\state/../Skip_Me.xml",
    "C:\\\\MUSHclient\\\\logs\\\\..\\\\worlds\\\\plugins\\\\skip_me.xml\\\\.",
    "C:worlds\\\\plugins\\\\Skip_Me.xml",
  ]) {
    await lua(r, `LoadPlugin ("${path}")`);
    assert.ok(!r.lines().includes("ran"), `${path}: ${r.lines().join("\n")}`);
  }
  // Installing it from the page by another spelling is refused too.
  const install = await ask(r, {
    op: "installPlugin",
    file: enc.encode("worlds\\plugins\\Skip_Me.xml. "),
  });
  assert.equal(errorCode(install), "rejected", JSON.stringify(install["error"]));
});

test("one MUD: the world file it plays and the choice are not deleted; a bad choice is passed over", async () => {
  const backend = new MemoryBackend();
  const scriptedWorld = SINGLE_WORLD.replace(
    'port="23"',
    'port="23" enable_scripts="y" script_language="Lua"',
  );
  const r = rig({
    backend,
    files: { ...SINGLE_FILES, "worlds\\acme.mcl": scriptedWorld },
    client: [singleAnswer()],
  });
  r.send(start());
  await r.settle();
  r.send({ version: V, kind: "openWorld", file: enc.encode("worlds\\acme.mcl") });
  await r.settle();
  await ask(r, { op: "setOptions", owner: null, options: { script_prefix: enc.encode("/") } });
  const del = (path: string) => ask(r, { op: "deleteFile", path: enc.encode(path) });
  assert.equal(errorCode(await del("worlds\\acme.mcl")), "rejected");
  assert.equal(errorCode(await del("WORLDS\\.\\Acme.mcl.")), "rejected");
  await ask(r, { op: "useWorld", file: enc.encode("worlds\\test.mcl") });
  assert.equal(errorCode(await del("worlds\\test.mcl")), "rejected");
  assert.equal(errorCode(await del("webmush\\client-world.txt")), "rejected");
  // A choice written behind the client's back with what useWorld refuses.
  for (const choice of [
    "worlds\\plugins\\p.xml",
    "..\\x.mcl",
    "logs\\x.mcl",
    "worlds\\nothere.mcl",
    "worlds\\test.mcl:other",
  ]) {
    await lua(
      r,
      `local f = io.open ("webmush\\\\client-world.txt", "wb") f:write ("${choice.replace(
        /\\/g,
        "\\\\",
      )}\\r\\n") f:close ()`,
    );
    const written = await ask(r, { op: "readFile", path: enc.encode("webmush\\client-world.txt") });
    assert.equal(latin1((written["result"] as { data: Uint8Array }).data), `${choice}\r\n`);
    const asked = (await ask(r, { op: "clientWorld" }))["result"] as {
      world: Uint8Array;
      chosen: boolean;
    };
    assert.deepEqual([latin1(asked.world), asked.chosen], ["worlds\\acme.mcl", false], choice);
  }
  assert.ok(
    r.posted.some(
      (m) => m.kind === "log" && /client-world\.txt was passed over: .*is not a world/.test(m.text),
    ),
  );
});

test("an import does not write the file holding the choice of world file", async () => {
  const { zipEntries } = await import("./storage/zip.ts");
  const r = rig({ files: SINGLE_FILES, client: [singleAnswer()] });
  r.send(start());
  await r.settle();
  const zip = await zipEntries([
    { path: "MUSHclient", kind: "folder" },
    { path: "MUSHclient\\webmush", kind: "folder" },
    {
      path: "MUSHclient\\webmush\\client-world.txt",
      kind: "file",
      data: enc.encode("worlds\\test.mcl\r\n"),
    },
    { path: "MUSHclient\\worlds", kind: "folder" },
    { path: "MUSHclient\\worlds\\notes.txt", kind: "file", data: enc.encode("x") },
  ]);
  const files = [{ name: enc.encode("backup.zip"), data: zip }];
  const plan = (await ask(r, { op: "planImport", files }))["result"] as {
    files: { source: Uint8Array; status: string; reason: string | null }[];
  };
  const choice = plan.files.find((f) => /client-world/.test(latin1(f.source)));
  assert.equal(choice?.status, "refused");
  assert.match(choice?.reason ?? "", /holds this browser's choice of world file/);
  const done = await ask(r, { op: "importFiles", files, replace: "all" });
  assert.match(errorCode(done), /^ok/);
  const read = await ask(r, { op: "readFile", path: enc.encode("webmush\\client-world.txt") });
  assert.equal(errorCode(read), "not-found");
  const asked = (await ask(r, { op: "clientWorld" }))["result"] as { world: Uint8Array };
  assert.equal(latin1(asked.world), "worlds\\acme.mcl");
});

/** A listed file as the tests read it. */
interface ListedFile {
  path: string;
  size: number;
  layer: string;
  state: string;
  noDelete?: string;
  noRestore?: string;
}

/** `listFiles` for a folder, with or without the deleted defaults, as plain values. */
async function listed(r: Rig, folder: string, deleted?: boolean): Promise<ListedFile[]> {
  const reply = await ask(r, {
    op: "listFiles",
    folder: enc.encode(folder),
    ...(deleted === undefined ? {} : { deleted }),
  });
  assert.equal(reply["outcome"], "ok", JSON.stringify(reply));
  type Wire = Omit<ListedFile, "path"> & { path: Uint8Array; modifiedMs: number };
  return (reply["result"] as { files: Wire[] }).files.map((f) => {
    const { path, modifiedMs: _, ...rest } = f;
    return { path: latin1(path), ...rest };
  });
}

const replyMessage = (reply: Record<string, unknown>): string =>
  (reply["error"] as { message: string } | undefined)?.message ?? `ok: ${JSON.stringify(reply)}`;

test("files that came with the client: their states, the deleted ones when asked, deleted and restored", async () => {
  const r = await scripted({
    files: { "lua\\mod.lua": "-- mod", "lua\\other.lua": "-- other", "docs\\readme.txt": "read" },
  });
  const b = (t: string) => enc.encode(t);
  const states = async (folder: string, deleted?: boolean) =>
    (await listed(r, folder, deleted)).map((f) => [f.path, f.state, f.layer]);
  assert.deepEqual(await states("lua"), [
    ["lua\\mod.lua", "default", "bundle"],
    ["lua\\other.lua", "default", "bundle"],
  ]);
  // A script writes one default file, an import another, and adds a file of the player's own.
  await lua(r, `local f = io.open ("lua\\\\mod.lua", "wb") f:write ("-- mine") f:close ()`);
  const imported = await ask(r, {
    op: "importFiles",
    folder: b("docs"),
    files: [
      { name: b("readme.txt"), data: b("new") },
      { name: b("notes.txt"), data: b("n") },
    ],
    replace: "all",
  });
  assert.equal((imported["result"] as { written: unknown[] }).written.length, 2);
  assert.deepEqual(await states("lua"), [
    ["lua\\mod.lua", "modified", "player"],
    ["lua\\other.lua", "default", "bundle"],
  ]);
  assert.deepEqual(await states("docs"), [
    ["docs\\notes.txt", "own", "player"],
    ["docs\\readme.txt", "modified", "player"],
  ]);

  // A default file is deleted like any other; it is listed again only when asked for.
  assert.equal((await ask(r, { op: "deleteFile", path: b("lua\\other.lua") }))["outcome"], "ok");
  assert.deepEqual(await states("lua"), [["lua\\mod.lua", "modified", "player"]]);
  assert.deepEqual(await states("lua", false), [["lua\\mod.lua", "modified", "player"]]);
  const withDeleted = await listed(r, "lua", true);
  assert.deepEqual(
    withDeleted.map((f) => [f.path, f.state, f.layer]),
    [
      ["lua\\mod.lua", "modified", "player"],
      ["lua\\other.lua", "deleted", "bundle"],
    ],
  );
  assert.equal(withDeleted[1]?.size, "-- other".length, "a deleted file has the default's size");
  assert.equal(withDeleted[1]?.noDelete, undefined);
  assert.equal(withDeleted[1]?.noRestore, undefined);

  // Restored: the deleted one, then the modified one, each the default again.
  const restore = (path: string) => ask(r, { op: "restoreDefault", path: b(path) });
  assert.equal((await restore("lua\\other.lua"))["outcome"], "ok");
  assert.deepEqual(await states("lua", true), [
    ["lua\\mod.lua", "modified", "player"],
    ["lua\\other.lua", "default", "bundle"],
  ]);
  assert.equal((await restore("lua\\mod.lua"))["outcome"], "ok");
  const back = await ask(r, { op: "readFile", path: b("lua\\mod.lua") });
  assert.equal(latin1((back["result"] as { data: Uint8Array }).data), "-- mod");
  assert.deepEqual(await states("lua"), [
    ["lua\\mod.lua", "default", "bundle"],
    ["lua\\other.lua", "default", "bundle"],
  ]);
  assert.equal((await restore("lua\\mod.lua"))["outcome"], "ok", "already the default");
  const logged = r.posted.filter((m) => m.kind === "log").map((m) => m.text);
  assert.ok(logged.includes("restored the default of lua\\other.lua"), logged.join("\n"));
  assert.ok(logged.includes("restored the default of lua\\mod.lua"), logged.join("\n"));

  // Nothing of the client's at the path: refused, in a plain sentence.
  const none = await restore("docs\\notes.txt");
  assert.equal(errorCode(none), "rejected");
  assert.equal(
    replyMessage(none),
    "docs\\notes.txt did not come with the client, so there is no default to restore.",
  );
  assert.equal(errorCode(await restore("docs\\absent.txt")), "rejected");
  assert.equal(errorCode(await restore("lua")), "rejected", "a folder");
});

test("locks: the open world's file, a loaded plugin's file and the store's record, listed and refused alike", async () => {
  const r = await scripted({ files: { "lua\\mod.lua": "-- mod" } });
  const b = (t: string) => enc.encode(t);
  const one = async (path: string): Promise<ListedFile> => {
    const folder = path.slice(0, path.lastIndexOf("\\"));
    const f = (await listed(r, folder)).find((x) => x.path === path);
    assert.ok(f, `${path} is not listed`);
    return f;
  };
  const del = (path: string) => ask(r, { op: "deleteFile", path: b(path) });
  const restore = (path: string) => ask(r, { op: "restoreDefault", path: b(path) });
  const WORLD_DELETE = "worlds\\test.mcl is the open world's file: close the world to delete it.";
  const WORLD_RESTORE =
    "worlds\\test.mcl is the open world's file: close the world to restore its default.";
  const PLUGIN_DELETE =
    "worlds\\plugins\\p.xml is the file of a loaded plugin (P): remove the " +
    "plugin before deleting its file. A replaced file is used once the plugin is reinstalled.";
  const RECORD_DELETE =
    "webmush\\defaults.json is WebMUSH's own record of the files that came " +
    "with the client; it is not deleted or replaced.";
  const RECORD_IMPORT =
    "webmush\\defaults.json is WebMUSH's own record of the files that came " +
    "with the client; an import does not replace it.";

  // The open world's file as it came: not deleted, and nothing to restore.
  let world = await one("worlds\\test.mcl");
  assert.deepEqual(
    [world.state, world.noDelete, world.noRestore],
    ["default", WORLD_DELETE, undefined],
  );
  await ask(r, { op: "saveWorld" });
  world = await one("worlds\\test.mcl");
  assert.deepEqual(
    [world.state, world.noDelete, world.noRestore],
    ["modified", WORLD_DELETE, WORLD_RESTORE],
  );
  const plugin = await one("worlds\\plugins\\p.xml");
  assert.deepEqual(
    [plugin.state, plugin.noDelete, plugin.noRestore],
    ["default", PLUGIN_DELETE, undefined],
  );
  // A script writes a default file, so the store keeps its record.
  await lua(r, `local f = io.open ("lua\\\\mod.lua", "wb") f:write ("-- mine") f:close ()`);
  const record = await one("webmush\\defaults.json");
  assert.deepEqual(
    [record.state, record.noDelete, record.noRestore],
    ["own", RECORD_DELETE, undefined],
  );
  const mod = await one("lua\\mod.lua");
  assert.deepEqual([mod.state, mod.noDelete, mod.noRestore], ["modified", undefined, undefined]);

  // The refusals give the listing's sentences.
  for (const [reply, sentence] of [
    [await del("worlds\\test.mcl"), WORLD_DELETE],
    [await restore("worlds\\test.mcl"), WORLD_RESTORE],
    [await del("worlds\\plugins\\p.xml"), PLUGIN_DELETE],
    [await del("webmush\\defaults.json"), RECORD_DELETE],
  ] as const) {
    assert.equal(errorCode(reply), "rejected", sentence);
    assert.equal(replyMessage(reply), sentence);
  }

  // An import may replace a loaded plugin's file; it never replaces the record.
  const pluginFiles = [{ name: b("p.xml"), data: b(PLUGIN) }];
  const planned = (await ask(r, { op: "planImport", files: pluginFiles }))["result"] as {
    files: { target: Uint8Array; status: string }[];
  };
  assert.deepEqual(
    planned.files.map((f) => [latin1(f.target), f.status]),
    [["C:\\MUSHclient\\worlds\\plugins\\p.xml", "replaces"]],
  );
  const replaced = await ask(r, { op: "importFiles", files: pluginFiles, replace: "all" });
  assert.equal((replaced["result"] as { written: unknown[] }).written.length, 1);
  const before = await ask(r, { op: "readFile", path: b("webmush\\defaults.json") });
  const recordFiles = [{ name: b("defaults.json"), data: b("{}") }];
  const plan = (await ask(r, { op: "planImport", folder: b("webmush"), files: recordFiles }))[
    "result"
  ] as { files: { status: string; reason: string | null }[] };
  assert.deepEqual(
    plan.files.map((f) => [f.status, f.reason]),
    [["refused", RECORD_IMPORT]],
  );
  const run = (
    await ask(r, {
      op: "importFiles",
      folder: b("webmush"),
      files: recordFiles,
      replace: "all",
    })
  )["result"] as { written: unknown[]; failed: { source: Uint8Array; reason: string }[] };
  assert.equal(run.written.length, 0);
  assert.deepEqual(
    run.failed.map((f) => f.reason),
    [RECORD_IMPORT],
  );
  const after = await ask(r, { op: "readFile", path: b("webmush\\defaults.json") });
  assert.deepEqual(after["result"], before["result"], "the record is unchanged");

  // Removing the plugin leaves its file and lifts the lock.
  assert.equal((await ask(r, { op: "removePlugin", id: PLUGIN_ID }))["outcome"], "ok");
  assert.equal((await one("worlds\\plugins\\p.xml")).noDelete, undefined);
  assert.equal((await del("worlds\\plugins\\p.xml"))["outcome"], "ok");

  // Closed, the world's file is free: its default comes back.
  r.send({ version: V, kind: "closeWorld" });
  await r.settle();
  world = await one("worlds\\test.mcl");
  assert.deepEqual([world.noDelete, world.noRestore], [undefined, undefined]);
  assert.equal((await restore("worlds\\test.mcl"))["outcome"], "ok");
  assert.equal((await one("worlds\\test.mcl")).state, "default");
  // The record stays locked with no world open.
  assert.equal((await one("webmush\\defaults.json")).noDelete, RECORD_DELETE);
  assert.equal(replyMessage(await del("webmush\\defaults.json")), RECORD_DELETE);
});

test("one MUD: the listing locks the world file it plays and the choice, with the sentences a delete gives", async () => {
  const r = rig({ files: SINGLE_FILES, client: [singleAnswer()] });
  r.send(start());
  await r.settle();
  r.send({ version: V, kind: "openWorld", file: enc.encode("worlds\\acme.mcl") });
  await r.settle();
  const PLAYS = "This client opens worlds\\acme.mcl: it does not delete the world file it plays.";
  const CHOICE =
    "webmush\\client-world.txt holds the choice of world file: choose the world file instead.";
  const worlds = await listed(r, "worlds");
  const acme = worlds.find((f) => f.path === "worlds\\acme.mcl");
  assert.equal(acme?.noDelete, PLAYS, "the client's own sentence before the open world's");
  assert.equal(acme?.noRestore, undefined, "as it came: nothing to restore");
  const del = (path: string) => ask(r, { op: "deleteFile", path: enc.encode(path) });
  assert.equal(replyMessage(await del("worlds\\acme.mcl")), PLAYS);
  await ask(r, { op: "useWorld", file: enc.encode("worlds\\test.mcl") });
  const after = await listed(r, "worlds");
  assert.equal(
    after.find((f) => f.path === "worlds\\test.mcl")?.noDelete,
    "This client opens worlds\\test.mcl: it does not delete the world file it plays.",
  );
  const choice = (await listed(r, "webmush")).find((f) => f.path === "webmush\\client-world.txt");
  assert.equal(choice?.noDelete, CHOICE);
  assert.equal(replyMessage(await del("webmush\\client-world.txt")), CHOICE);
});

test("an import's world files carry their site, from a picked file and from a zip", async () => {
  const { zipEntries } = await import("./storage/zip.ts");
  const r = rig();
  r.send(start());
  await r.settle();
  const zip = await zipEntries([
    { path: "MUSHclient", kind: "folder" },
    { path: "MUSHclient\\worlds", kind: "folder" },
    { path: "MUSHclient\\worlds\\Zipped.mcl", kind: "file", data: enc.encode(SINGLE_WORLD) },
    { path: "MUSHclient\\worlds\\notes.txt", kind: "file", data: enc.encode("x") },
  ]);
  const plan = await ask(r, {
    op: "planImport",
    files: [
      { name: enc.encode("Mine.mcl"), data: enc.encode(WORLD) },
      { name: enc.encode("Broken.mcl"), data: enc.encode("not a world") },
      { name: enc.encode("backup.zip"), data: zip },
    ],
  });
  const files = (
    plan["result"] as {
      files: { source: Uint8Array; site?: Uint8Array }[];
    }
  ).files.map((f) => [latin1(f.source), f.site === undefined ? null : latin1(f.site)]);
  assert.deepEqual(files, [
    ["Mine.mcl", "testmud"],
    ["Broken.mcl", null],
    ["backup.zip/worlds/Zipped.mcl", "amethystmud.example"],
    ["backup.zip/worlds/notes.txt", null],
  ]);
});

test("a plugin that fails as the world names it and again as a script loads it by another path: one entry, one notice", async () => {
  const world = `<?xml version="1.0" encoding="iso-8859-1"?>
<!DOCTYPE muclient>
<muclient>
<world defaults="y" id="eeeeeeeeeeeeeeeeeeeeeeee" name="Twice" site="testmud" port="4000" />
<include name="C:\\MUSHclient\\worlds\\plugins\\Broken.xml" plugin="y" />
<include name="loader.xml" plugin="y" />
</muclient>
`;
  const r = rig({
    files: {
      "worlds\\twice.mcl": world,
      "worlds\\plugins\\broken.xml": pluginFile("Broken", "a0000000000000000000000a", "x = = 1"),
      "worlds\\plugins\\loader.xml": pluginFile(
        "Loader",
        "a0000000000000000000000b",
        'loaded = LoadPlugin ("worlds\\\\plugins\\\\broken.xml")',
      ),
    },
  });
  r.send(start());
  await r.settle();
  r.send({ version: V, kind: "openWorld", file: enc.encode("worlds\\twice.mcl") });
  await r.settle();
  const notices = r.posted.flatMap((m) =>
    m.kind === "notify" && m.notice.notice === "pluginNotLoaded"
      ? [latin1(m.notice.report.file)]
      : [],
  );
  assert.equal(notices.length, 1, notices.join("|"));
  const list = (await ask(r, { op: "listPlugins" }))["result"] as { notLoaded: unknown[] };
  assert.equal(list.notLoaded.length, 1);
});

test("a file request the browser's storage fails carries the logged detail in its error", async () => {
  const r = rig({
    storage: async (entries) => {
      const started = await startStorage({ backend: "memory", bundle: entries });
      if (started.kind !== "started") return started;
      const real = started.storage;
      const broken = new Proxy(real, {
        get(target, key) {
          if (key === "readFile") {
            return (path: string, options?: unknown) =>
              /broken\.txt$/i.test(path)
                ? {
                    kind: "error",
                    errno: 5,
                    message: "Input/output error",
                    detail: "NotReadableError: the fake browser refused the read of file 7",
                  }
                : real.readFile(path, options as never);
          }
          const v = Reflect.get(target, key, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      return { ...started, storage: broken };
    },
  });
  r.send(start());
  await r.settle();
  const reply = await ask(r, { op: "readFile", path: enc.encode("broken.txt") });
  const error = reply["error"] as { message: string; detail?: string };
  assert.ok(error.detail !== undefined, JSON.stringify(reply));
  assert.match(error.detail, /^the browser's storage failed \(readFile\): NotReadableError/);
  assert.ok(!error.message.includes("NotReadableError"));
  // A plain refusal (no such file) has no detail.
  const missing = await ask(r, { op: "readFile", path: enc.encode("nothere.txt") });
  assert.equal((missing["error"] as { detail?: string }).detail, undefined);
});

// --- Files a plugin asked for as it loaded and did not get ---------------------------------

function pluginWith(name: string, id: string, script: string, extra = ""): string {
  return `<?xml version="1.0" encoding="iso-8859-1"?>
<!DOCTYPE muclient>
<muclient>
<plugin name="${name}" author="t" id="${id}" language="Lua" purpose="t"
 save_state="n" requires="4.00" version="1.0" sequence="5000">
</plugin>
${extra}
<script><![CDATA[
${script}
]]></script>
</muclient>
`;
}

const MISSES_WORLD = (plugins: readonly string[]) =>
  `<?xml version="1.0" encoding="iso-8859-1"?>
<!DOCTYPE muclient>
<muclient>
<world defaults="y" id="ffffffffffffffffffffffff" name="Misses" site="testmud" port="4000" />
${plugins.map((p) => `<include name="${p}" plugin="y" />`).join("\n")}
</muclient>
`;

async function openMisses(files: Record<string, string>, plugins: readonly string[]) {
  const r = rig({ files: { ...files, "worlds\\misses.mcl": MISSES_WORLD(plugins) } });
  r.send(start());
  await r.settle();
  r.send({ version: V, kind: "openWorld", file: enc.encode("worlds\\misses.mcl") });
  await r.settle();
  const reports = r.posted.flatMap((m) =>
    m.kind === "notify" && m.notice.notice === "pluginNotLoaded" ? [m.notice.report] : [],
  );
  const logs = r.posted.flatMap((m) => (m.kind === "log" ? [m.text] : []));
  return { r, reports, logs };
}

test("a module required from a folder beside the plugin that is not there: named once, with the folder", async () => {
  const { reports, logs } = await openMisses(
    {
      "worlds\\plugins\\gizmo.xml": pluginWith(
        "Gizmo",
        "c00000000000000000000001",
        `package.path = "C:\\\\MUSHclient\\\\worlds\\\\plugins\\\\gizmo_lib\\\\?.lua;" .. package.path
local ok = pcall(require, "gizmo_core")`,
        `<timers>
<timer name="tick" enabled="y" second="5" script="gizmo_tick" />
</timers>`,
      ),
    },
    ["gizmo.xml"],
  );
  assert.equal(reports.length, 1);
  const report = reports[0]!;
  assert.ok(report.failure !== null);
  assert.ok(report.missing !== undefined, JSON.stringify(report));
  assert.equal(report.missing.total, 1, logs.filter((l) => l.startsWith("  ")).join("\n"));
  const [only] = report.missing.files;
  assert.ok(only?.kind === "module");
  assert.equal(latin1(only.name), "gizmo_core");
  assert.equal(latin1(only.folder), "C:\\MUSHclient\\worlds\\plugins\\gizmo_lib\\");
  assert.ok(logs.some((l) => /module gizmo_core \(first looked for in C:\\MUSHclient/.test(l)));
});

test("a dofile of an absent file: the path as asked and as resolved", async () => {
  const { reports } = await openMisses(
    {
      "worlds\\plugins\\widget.xml": pluginWith(
        "Widget",
        "c00000000000000000000002",
        `dofile ("worlds\\\\plugins\\\\widget_parts\\\\setup.lua")`,
      ),
    },
    ["widget.xml"],
  );
  const missing = reports[0]?.missing;
  assert.ok(missing !== undefined, JSON.stringify(reports));
  assert.deepEqual(
    missing.files.map((f) =>
      f.kind === "file" ? [f.use, latin1(f.asked), latin1(f.resolved)] : ["module"],
    ),
    [
      [
        "open",
        "worlds\\plugins\\widget_parts\\setup.lua",
        "C:\\MUSHclient\\worlds\\plugins\\widget_parts\\setup.lua",
      ],
    ],
  );
});

test("a probe for an optional file that loads cleanly shows nothing; the list is bounded", async () => {
  const { r, reports, logs } = await openMisses(
    {
      "worlds\\plugins\\probe.xml": pluginWith(
        "Probe",
        "c00000000000000000000003",
        `local f = io.open ("probe_options.cfg", "r")
if f then f:close () end
local w = io.open ("probe_written.txt", "w") if w then w:close () end
local ok = pcall (require, "probe_optional")`,
      ),
      "worlds\\plugins\\many.xml": pluginWith(
        "Many",
        "c00000000000000000000004",
        `for i = 1, 30 do io.open ("many_" .. i .. ".dat", "rb") end
error ("gave up")`,
      ),
    },
    ["probe.xml", "many.xml"],
  );
  // The probe loaded: no notice for it, nothing in the log about its files.
  assert.deepEqual(
    reports.map((x) => latin1(x.file).split("\\").pop()),
    ["many.xml"],
  );
  assert.ok(!logs.some((l) => /probe/.test(l) && /asked for/.test(l)), logs.join("\n"));
  const list = (await ask(r, { op: "listPlugins" }))["result"] as {
    plugins: { name: Uint8Array }[];
  };
  assert.ok(list.plugins.some((p) => latin1(p.name) === "Probe"));
  const missing = reports[0]!.missing!;
  assert.equal(missing.total, 30);
  assert.equal(missing.files.length, 20);
  const first = missing.files[0]!;
  assert.ok(first.kind === "file" && latin1(first.asked) === "many_1.dat");
  assert.ok(logs.some((l) => l === "  and 10 more"));
});

// --- Folders dropped or picked, and the browser's limit on open files ---

/** A folder `Some_Plugin` as the page sends it when dropped: each file with its folder. */
function droppedPlugin() {
  return [
    {
      folder: enc.encode("Some_Plugin"),
      name: enc.encode("Some_Plugin.xml"),
      data: enc.encode("<muclient/>"),
    },
    {
      folder: enc.encode("Some_Plugin\\modules"),
      name: enc.encode("a.lua"),
      data: enc.encode("return 1"),
    },
    {
      folder: enc.encode("Some_Plugin\\sounds"),
      name: enc.encode("c.wav"),
      data: enc.encode("RIFF"),
    },
  ];
}

test("a dropped folder reaches the store with each file's folder, and lands in the plugins folder kept or without its top folder", async () => {
  const r = rig();
  r.send(start());
  await r.settle();
  const folder = enc.encode("worlds\\plugins");
  const P = "C:\\MUSHclient\\worlds\\plugins\\";
  type Plan = {
    files: { source: Uint8Array; target: Uint8Array; status: string }[];
    folders: Uint8Array[];
    topFolders: { zip: Uint8Array; folder: Uint8Array; dropped: boolean }[];
  };
  const plan = async (drop: boolean) =>
    (
      await ask(r, {
        op: "planImport",
        folder,
        files: droppedPlugin(),
        ...(drop ? { dropTopFolder: true } : {}),
      })
    )["result"] as Plan;

  const kept = await plan(false);
  assert.deepEqual(
    kept.files.map((f) => [latin1(f.source), latin1(f.target), f.status]),
    [
      ["Some_Plugin\\Some_Plugin.xml", P + "Some_Plugin\\Some_Plugin.xml", "new"],
      ["Some_Plugin\\modules\\a.lua", P + "Some_Plugin\\modules\\a.lua", "new"],
      ["Some_Plugin\\sounds\\c.wav", P + "Some_Plugin\\sounds\\c.wav", "new"],
    ],
  );
  assert.deepEqual(
    kept.topFolders.map((t) => [latin1(t.zip), latin1(t.folder), t.dropped]),
    [["", "Some_Plugin", false]],
  );
  const flat = await plan(true);
  assert.deepEqual(
    flat.files.map((f) => latin1(f.target)),
    [P + "Some_Plugin.xml", P + "modules\\a.lua", P + "sounds\\c.wav"],
  );
  assert.deepEqual(flat.folders.map(latin1), [P + "modules", P + "sounds"]);

  // the Plugins tab's import: the top folder dropped
  const done = await ask(r, {
    op: "importFiles",
    folder,
    files: droppedPlugin(),
    replace: [],
    dropTopFolder: true,
  });
  assert.deepEqual((done["result"] as { written: Uint8Array[] }).written.map(latin1), [
    P + "Some_Plugin.xml",
    P + "modules\\a.lua",
    P + "sounds\\c.wav",
  ]);
  // and kept: a second import beside it, under its own folder
  const keptRun = await ask(r, { op: "importFiles", folder, files: droppedPlugin(), replace: [] });
  assert.deepEqual((keptRun["result"] as { written: Uint8Array[] }).written.map(latin1), [
    P + "Some_Plugin\\Some_Plugin.xml",
    P + "Some_Plugin\\modules\\a.lua",
    P + "Some_Plugin\\sounds\\c.wav",
  ]);
  const listed = await ask(r, { op: "listFiles", folder });
  assert.deepEqual(
    (listed["result"] as { files: { path: Uint8Array }[] }).files.map((f) => latin1(f.path)),
    [
      "worlds\\plugins\\Some_Plugin.xml",
      "worlds\\plugins\\Some_Plugin\\Some_Plugin.xml",
      "worlds\\plugins\\Some_Plugin\\modules\\a.lua",
      "worlds\\plugins\\Some_Plugin\\sounds\\c.wav",
      "worlds\\plugins\\modules\\a.lua",
      "worlds\\plugins\\p.xml",
      "worlds\\plugins\\sounds\\c.wav",
    ],
  );
});

test("a file from a folder: a world file's site is read for the plan; a refused folder is refused, the rest planned", async () => {
  const r = rig();
  r.send(start());
  await r.settle();
  const world = enc.encode(WORLD.replace('site="testmud"', 'site="elsewhere.example"'));
  const reply = await ask(r, {
    op: "planImport",
    folder: enc.encode("worlds"),
    files: [
      { folder: enc.encode("Saved/Old"), name: enc.encode("Old.mcl"), data: world },
      { folder: enc.encode("Saved\\..\\x"), name: enc.encode("bad.txt"), data: enc.encode("x") },
    ],
  });
  const files = (
    reply["result"] as {
      files: { source: Uint8Array; target: Uint8Array; status: string; site?: Uint8Array }[];
    }
  ).files;
  const old = files.find((f) => latin1(f.source) === "Saved\\Old\\Old.mcl");
  assert.ok(old, JSON.stringify(files.map((f) => latin1(f.source))));
  assert.equal(latin1(old.target), "C:\\MUSHclient\\worlds\\Saved\\Old\\Old.mcl");
  assert.equal(latin1(old.site ?? new Uint8Array(0)), "elsewhere.example");
  const bad = files.find((f) => latin1(f.source).endsWith("bad.txt"));
  assert.equal(bad?.status, "refused");
});

/** The store over memory, reporting the figures of a browser that limits open files. */
function limitedStore(
  storage: Storage,
  figures: Pick<StorageUsage, "fileBudget" | "handleLimit">,
): Storage {
  return new Proxy(storage, {
    get(target, prop) {
      if (prop === "usage") {
        return async (): Promise<StorageUsage> => ({ ...(await target.usage()), ...figures });
      }
      const v = Reflect.get(target, prop, target) as unknown;
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
}

test("storage usage carries the file figures; the store's limit lines reach the log", async () => {
  let onLimit: ((line: string) => void) | undefined;
  const r = rig({
    storage: async (bundle, options) => {
      onLimit = options.onLimit;
      const started = await startStorage({ backend: "memory", bundle });
      if (started.kind !== "started") return started;
      return {
        ...started,
        storage: limitedStore(started.storage, { fileBudget: 221, handleLimit: 253 }),
      };
    },
  });
  r.send(start());
  await r.settle();
  const usage = (await ask(r, { op: "storageUsage" }))["result"] as Record<string, unknown>;
  assert.equal(usage["fileBudget"], 221);
  assert.equal(usage["handleLimit"], 253);
  assert.equal("unreachable" in usage, false);
  assert.equal(typeof usage["ownFiles"], "number");
  assert.ok(onLimit, "the store is given a place for its limit lines");
  onLimit("this browser holds at most 253 files open at once");
  const logged = r.posted.filter((m) => m.kind === "log").map((m) => m.text);
  assert.ok(
    logged.includes("storage: this browser holds at most 253 files open at once"),
    logged.join("\n"),
  );
  // the requests of a store open only for export are refused on a normal one
  for (const request of [{ op: "exportEverything" }]) {
    const reply = await ask(r, request);
    assert.equal(reply["outcome"], "error");
    assert.equal((reply["error"] as { code: string }).code, "rejected");
  }
});

test("storage usage without a known limit: the budget and the limit are null", async () => {
  const r = rig();
  r.send(start());
  await r.settle();
  const usage = (await ask(r, { op: "storageUsage" }))["result"] as Record<string, unknown>;
  assert.deepEqual([usage["fileBudget"], usage["handleLimit"]], [null, null]);
});

test("a store the browser would not give a handle on every file: exportOnly in place of ready, no VM, the files counted as the player knows them, two requests answered, the rest refused, nothing written; normal again once places are free", async () => {
  // a store of 50 files made where nothing limits handles
  const o = fakeOrigin();
  const made = await startStorage({ backend: "browser", bundle: [] }, { opfs: o.env });
  assert.ok(made.kind === "started");
  for (let i = 0; i < 50; i++) {
    assert.equal(
      made.storage.writeFile(`C:\\MUSHclient\\f${i}.txt`, enc.encode(`f ${i}`)),
      undefined,
    );
    if (made.storage.roomForNewFiles() < 2) await made.storage.prepare(16);
  }
  await made.storage.shutdown();
  const folder = () => originFiles(o.root.dir("webmush-store"));
  /** A request answered after the store's reads, which wait between batches. */
  const askSlow = async (r: Rig, request: unknown): Promise<Record<string, unknown>> => {
    const id = 7000 + r.posted.length;
    r.send({ version: V, kind: "request", id, request } as PageToEngine);
    for (let i = 0; i < 200; i++) {
      const reply = r.posted.find((m) => m.kind === "reply" && m.id === id);
      if (reply !== undefined) return reply as unknown as Record<string, unknown>;
      await new Promise((done) => setTimeout(done, 5));
      await r.settle();
    }
    throw new Error(`no reply to ${JSON.stringify(request)}`);
  };
  const before = folder();
  const session = async (limit: number) => {
    const r = rig({
      storage: () =>
        startStorage(
          { backend: "browser", bundle: [] },
          {
            opfs: limitHandles(o.env, limit, SAFARI_MEASURED),
          },
        ),
    });
    r.send(start());
    for (let i = 0; i < 200 && last(r, "exportOnly") === undefined; i++) {
      if (last(r, "ready") !== undefined) break;
      await new Promise((done) => setTimeout(done, 5));
      await r.settle();
    }
    return r;
  };
  let firstRefused = 0;
  for (const load of [1, 2]) {
    const r = await session(40);
    const eo = last(r, "exportOnly");
    assert.ok(eo !== undefined, r.posted.map((m) => m.kind).join());
    assert.deepEqual([eo.files, eo.folders], [50, 1], "the player's files and folders");
    assert.equal(last(r, "ready"), undefined);
    assert.equal(r.worker.hosts.length, 0, "no VM is loaded");
    const listed = await askSlow(r, { op: "listFiles" });
    const files = (listed["result"] as { files: Record<string, unknown>[] }).files;
    assert.equal(files.length, 50);
    // nothing is known there of the client's files: each is the player's own, none locked
    assert.ok(
      files.every((f) => f["state"] === "own" && !("noDelete" in f) && !("noRestore" in f)),
    );
    const restored = await askSlow(r, { op: "restoreDefault", path: enc.encode("f1.txt") });
    assert.equal((restored["error"] as { code: string }).code, "failed");
    assert.match((restored["error"] as { message: string }).message, /only to copy them out/);
    const refused = await askSlow(r, { op: "listWorlds" });
    assert.equal((refused["error"] as { code: string }).code, "failed");
    const gone = await askSlow(r, { op: "clearStorage", files: 50 });
    assert.equal(gone["outcome"], "error", "there is no clearing");
    const x = (await askSlow(r, { op: "exportEverything" }))["result"] as {
      zip: Uint8Array;
      files: number;
      notExported: unknown[];
      notLatest: unknown[];
      notCarried: unknown[];
      marks: number;
    };
    assert.deepEqual([x.files, x.notExported, x.notCarried, x.marks], [50, [], [], 0]);
    // The first meeting asked for a group of 64 and the browser refused those
    // past 40: they are read without a handle and named. Once the figure is
    // known only probes are refused; the files refused at the first meeting
    // are not asked for again (a refusal may linger), and are named again.
    assert.ok(x.notLatest.length > 0 && x.notLatest.length <= 64);
    if (load === 1) firstRefused = x.notLatest.length;
    else assert.equal(x.notLatest.length, firstRefused);
    assert.ok(x.zip.length > 50);
    assert.deepEqual(folder(), before, "nothing written");
  }
  // places come free: normal, with every file
  const next = await startStorage(
    { backend: "browser", bundle: [] },
    {
      opfs: limitHandles(o.env, 253, SAFARI_MEASURED),
    },
  );
  assert.equal(next.kind, "started");
  if (next.kind === "started") {
    assert.equal((await next.storage.usage()).ownFiles, 51);
    await next.storage.shutdown();
  }
});

test("the output font: told when the world opens, again when a script changes it, not otherwise", async () => {
  const r = await scripted();
  const fonts = () => effects(r, "outputFont");
  const first = fonts();
  assert.equal(first.length, 1, "once when the world opened");
  assert.deepEqual(first[0], {
    effect: "outputFont",
    name: enc.encode("FixedSys"),
    points: 12,
    weight: 0,
    pixelOffset: 1,
    lineSpacing: 0,
  });
  await lua(r, `Note ("nothing changes")`);
  assert.equal(fonts().length, 1, "an unchanged font is not sent again");
  await lua(
    r,
    `SetAlphaOption ("output_font_name", "Courier New") SetOption ("output_font_height", 10)`,
  );
  await lua(r, `SetOption ("pixel_offset", 3)`);
  const later = fonts()
    .slice(1)
    .map((f) => (f?.effect === "outputFont" ? [latin1(f.name), f.points, f.pixelOffset] : null));
  assert.deepEqual(later, [
    ["Courier New", 10, 1],
    ["Courier New", 10, 3],
  ]);
});

test("the MUD turns echo off: the page is told, the password is not echoed, and told again off", async () => {
  const r = await scripted();
  const noEcho = () => effects(r, "noEcho").map((e) => (e?.effect === "noEcho" ? e.on : null));
  r.send({ version: V, kind: "connect" });
  await r.settle();
  const wire = r.wires.last();
  wire.connect();
  await r.settle();
  assert.deepEqual(noEcho(), [], "nothing said while echo is as usual");
  // IAC WILL ECHO before the password prompt
  wire.receive(new Uint8Array([...enc.encode("Password: "), 255, 251, 1]));
  await r.settle();
  assert.deepEqual(noEcho(), [true]);
  const before = r.lines().length;
  r.send({ version: V, kind: "command", text: enc.encode("s3cret"), origin: "typed" });
  await r.settle();
  assert.match(latin1(wire.sentBytes()), /s3cret\r\n/, "sent to the MUD");
  assert.ok(
    !r
      .lines()
      .slice(before)
      .some((l) => l.includes("s3cret")),
    "never echoed",
  );
  assert.ok(!r.posted.some((m) => m.kind === "log" && m.text.includes("s3cret")), "not logged");
  // an input line reported while echo is off is not kept for GetCommand
  r.send({
    version: V,
    kind: "commandLine",
    text: enc.encode("s3cret"),
    selectionStart: 6,
    selectionEnd: 6,
  });
  await r.settle();
  assert.deepEqual(
    await luaLink(r, `Note ("[" .. GetCommand () .. "] " .. GetInfo (236) .. " " .. GetInfo (87))`),
    ["[] 1 "],
  );
  // a line the page shows as typed (its dots setting off, as MUSHclient) is read as any line;
  // the last command sent stays empty, as it was a secret line
  r.send({
    version: V,
    kind: "commandLine",
    text: enc.encode("s3cret"),
    selectionStart: 6,
    selectionEnd: 6,
    shown: true,
  });
  await r.settle();
  assert.deepEqual(await luaLink(r, `Note ("[" .. GetCommand () .. "] " .. GetInfo (87))`), [
    "[s3cret] ",
  ]);
  // IAC WONT ECHO after the reply
  wire.receive(new Uint8Array([255, 252, 1, ...enc.encode("Welcome.\r\n")]));
  await r.settle();
  assert.deepEqual(noEcho(), [true, false]);
  // off again when the connection closes while echo is off
  wire.receive(new Uint8Array([255, 251, 1]));
  await r.settle();
  wire.closeFromProxy(4000, "mud closed");
  await r.settle();
  assert.deepEqual(noEcho(), [true, false, true, false]);
  // reconnecting starts with echo as usual
  r.send({ version: V, kind: "connect" });
  await r.settle();
  r.wires.last().connect();
  await r.settle();
  assert.deepEqual(noEcho(), [true, false, true, false]);
});

/**
 * Runs Lua from a link on a note line (as `Execute` runs it): a typed line
 * cannot run it while the MUD has echo off, when the line is a password.
 */
async function luaLink(r: Rig, code: string): Promise<string[]> {
  const before = r.lines().length;
  r.send({
    version: V,
    kind: "command",
    text: enc.encode(`/${code}`),
    origin: "link",
    noteLine: true,
  });
  await r.settle();
  return r.lines().slice(before);
}

/** A world open and connected, its wire returned. */
async function connected(r: Rig, address?: string) {
  r.send({ version: V, kind: "connect" });
  await r.settle();
  const wire = r.wires.last();
  wire.connect(address);
  await r.settle();
  return wire;
}

test("echo turning off is told before the rest of the packet's lines; on again when the task ends", async () => {
  const r = await scripted();
  const wire = await connected(r);
  const from = r.posted.length;
  wire.receive(
    new Uint8Array([...enc.encode("Name accepted.\r\n"), 255, 251, 1, ...enc.encode("Password: ")]),
  );
  await r.settle();
  const kinds = r.posted.slice(from).map((m) => (m.kind === "effect" ? m.effect.effect : m.kind));
  const echoAt = kinds.indexOf("noEcho");
  assert.ok(echoAt !== -1 && echoAt < kinds.indexOf("lines"), kinds.join(" "));
  // WONT ECHO and WILL ECHO again in one packet, around a prompt: the page stays masked
  wire.receive(new Uint8Array([255, 252, 1, ...enc.encode("Welcome.\r\n> "), 255, 251, 1]));
  await r.settle();
  assert.deepEqual(
    effects(r, "noEcho").map((e) => (e?.effect === "noEcho" ? e.on : null)),
    [true],
  );
  // WONT ECHO in the same packet as the prompt: told when the task ends
  wire.receive(new Uint8Array([255, 252, 1, ...enc.encode("Bad.\r\n> ")]));
  await r.settle();
  assert.deepEqual(
    effects(r, "noEcho").map((e) => (e?.effect === "noEcho" ? e.on : null)),
    [true, false],
  );
});

test("a password typed before the page heard of echo off: secret, and the page told to forget it", async () => {
  const r = await scripted();
  await ask(r, {
    op: "setOptions",
    owner: null,
    options: { log_input: 1, display_my_input: 1, enable_command_stack: 1, enable_auto_say: 1 },
  });
  const wire = await connected(r);
  r.send({ version: V, kind: "command", text: enc.encode("look"), origin: "typed" });
  await r.settle();
  wire.receive(new Uint8Array([...enc.encode("Password: "), 255, 251, 1]));
  // the page had not heard: it sent the line unmarked and kept it in its history
  r.send({ version: V, kind: "command", text: enc.encode("s3c;ret"), origin: "typed" });
  r.send({
    version: V,
    kind: "commandLine",
    text: enc.encode(""),
    selectionStart: 0,
    selectionEnd: 0,
    history: [enc.encode("look"), enc.encode("s3c;ret")],
  });
  const before = r.lines().length;
  await r.settle();
  assert.equal(effects(r, "forgetCommand").length, 1);
  assert.deepEqual(effects(r, "forgetCommand")[0], { effect: "forgetCommand" }, "no text");
  const sent = latin1(wire.sentBytes());
  assert.ok(sent.endsWith("\x01s3c;ret\r\n"), "one literal line: no auto-say, no command stack");
  assert.ok(!sent.includes("say s3c"), sent);
  assert.ok(
    !r
      .lines()
      .slice(before)
      .some((l) => l.includes("s3c")),
    "never echoed",
  );
  // the engine's copy of the page's history dropped it
  assert.deepEqual(await luaLink(r, `Note (table.concat (GetCommandList (0), ","))`), ["look"]);
  // a line the page marks is secret without a forget
  r.send({
    version: V,
    kind: "command",
    text: enc.encode("s3c;ret"),
    origin: "typed",
    secret: true,
  });
  await r.settle();
  assert.equal(effects(r, "forgetCommand").length, 1);
});

test("a line the page marked secret stays secret though echo came back on before it was taken", async () => {
  const r = await scripted();
  await ask(r, { op: "setOptions", owner: null, options: { display_my_input: 1, log_input: 1 } });
  const wire = await connected(r);
  wire.receive(new Uint8Array([255, 251, 1]));
  await r.settle();
  // WONT ECHO reaches the engine before the line typed into the masked line
  wire.receive(new Uint8Array([255, 252, 1]));
  r.send({
    version: V,
    kind: "command",
    text: enc.encode("s3cret"),
    origin: "typed",
    secret: true,
  });
  const before = r.lines().length;
  await r.settle();
  assert.match(latin1(wire.sentBytes()), /s3cret\r\n/);
  assert.ok(
    !r
      .lines()
      .slice(before)
      .some((l) => l.includes("s3cret")),
    "never echoed",
  );
  assert.equal(effects(r, "forgetCommand").length, 0);
  assert.deepEqual(await luaLink(r, `Note ("[" .. GetInfo (87) .. "]")`), ["[]"]);
});

test("echo off ends with the connection: the input line is read again and GetInfo (101) is false", async () => {
  const r = await scripted();
  const wire = await connected(r);
  wire.receive(new Uint8Array([255, 251, 1]));
  await r.settle();
  wire.closeFromProxy(4000, "mud closed");
  await r.settle();
  r.send({
    version: V,
    kind: "commandLine",
    text: enc.encode("look"),
    selectionStart: 4,
    selectionEnd: 4,
  });
  await r.settle();
  assert.deepEqual(
    await luaLink(r, `Note ("[" .. GetCommand () .. "] " .. tostring (GetInfo (101)))`),
    ["[look] false"],
  );
});

test("with no_echo_off set a typed line is not taken as secret", async () => {
  const r = await scripted();
  await ask(r, { op: "setOptions", owner: null, options: { no_echo_off: 1, display_my_input: 1 } });
  const wire = await connected(r);
  wire.receive(new Uint8Array([255, 251, 1]));
  await r.settle();
  const before = r.lines().length;
  r.send({ version: V, kind: "command", text: enc.encode("visible"), origin: "typed" });
  await r.settle();
  assert.ok(
    r
      .lines()
      .slice(before)
      .some((l) => l.includes("visible")),
    "echoed as usual",
  );
  assert.equal(effects(r, "forgetCommand").length, 0);
});

test("with no_echo_off set the MUD's WILL ECHO is ignored, as MUSHclient ignores it", async () => {
  const r = await scripted();
  await ask(r, { op: "setOptions", owner: null, options: { no_echo_off: 1 } });
  r.send({ version: V, kind: "connect" });
  await r.settle();
  const wire = r.wires.last();
  wire.connect();
  await r.settle();
  wire.receive(new Uint8Array([255, 251, 1]));
  await r.settle();
  assert.deepEqual(effects(r, "noEcho"), []);
});

test("a clicked link: on a note line through the aliases or a plugin's routine, else to the MUD", async () => {
  const r = await scripted();
  r.send({ version: V, kind: "connect" });
  await r.settle();
  const wire = r.wires.last();
  wire.connect();
  await r.settle();
  const click = async (action: string, noteLine: boolean) => {
    const before = r.lines().length;
    r.send({
      version: V,
      kind: "command",
      text: enc.encode(action),
      origin: "link",
      ...(noteLine ? { noteLine: true } : {}),
    });
    await r.settle();
    return r.lines().slice(before);
  };
  // the plugin's alias "hi" sends "hi there"
  await click("hi", true);
  assert.match(latin1(wire.sentBytes()), /hi there\r\n/);
  // a routine of the plugin, with its argument
  assert.ok(
    (await click(`!!${PLUGIN_ID}:Note(clicked (twice))`, true)).includes("clicked (twice)"),
  );
  assert.ok(
    (await click(`!!${PLUGIN_ID}:nothere(x)`, true)).includes(
      'Script routine "nothere" is not in plugin P',
    ),
  );
  assert.ok(
    (await click("!!ffffffffffffffffffffffff:Note(x)", true)).includes(
      'Plugin "ffffffffffffffffffffffff" is not installed',
    ),
  );
  // MUSHclient's debug summary's own links: said as what they are
  assert.deepEqual(await click("!!138a692642ab4f9e7a1af63b:triggerlist()", true), [
    'MUSHclient\'s debug summary link "triggerlist" is not available in WebMUSH',
  ]);
  // on a line from the MUD: sent as it is, past the aliases
  await click("hi", false);
  assert.match(latin1(wire.sentBytes()), /hi there\r\nhi\r\n$/);
});

test("the page's Info bar and New notepad, and DoCommand with their names, reach one implementation", async () => {
  const r = await scripted();
  const bar = () =>
    effects(r, "infoBar")
      .map((e) => (e?.effect === "infoBar" ? e.visible : null))
      .at(-1);
  const created = () =>
    r.posted.flatMap((m) =>
      m.kind === "notepad"
        ? m.changes.flatMap((c) => (c.op === "create" ? [[latin1(c.title), c.text.length]] : []))
        : [],
    );
  r.send({ version: V, kind: "pageCommand", command: "InfoBar" });
  await r.settle();
  assert.equal(bar(), true, "shown");
  assert.deepEqual(await lua(r, `Note (tostring (GetInfo (257) ~= nil))`), ["false"]);
  await lua(r, `DoCommand ("InfoBar")`);
  assert.equal(bar(), false, "hidden again by a script's DoCommand");
  await lua(r, `ShowInfoBar (true)`);
  r.send({ version: V, kind: "pageCommand", command: "InfoBar" });
  await r.settle();
  assert.equal(bar(), false, "the page's toggle follows what a script did");
  // a new, empty notepad titled after the world, in front; DoCommand makes another
  r.send({ version: V, kind: "pageCommand", command: "NotesWorkArea" });
  await r.settle();
  await lua(r, `DoCommand ("NotesWorkArea")`);
  const name = (await lua(r, `Note (GetInfo (2))`))[0];
  assert.deepEqual(created(), [
    [`Notepad: ${name}`, 0],
    [`Notepad: ${name}`, 0],
  ]);
  assert.deepEqual(await lua(r, `Note (GetNotepadList (true) [1])`), [`Notepad: ${name}`]);
});

test("File > Log Session: the dialog's start, the log opened and closed by request, the state told at each change", async () => {
  const r = await scripted();
  const states = () =>
    effects(r, "logFile").map((e) =>
      e?.effect === "logFile" ? `${e.open} ${latin1(e.path)}` : "",
    );
  assert.deepEqual(states(), ["false "], "told when the world opened: no log yet");
  const startReply = await ask(r, { op: "logSession" });
  const start = startReply["result"] as Record<string, unknown>;
  const name = (await lua(r, `Note (GetInfo (2))`))[0];
  assert.equal(latin1(start["name"] as Uint8Array), `C:\\MUSHclient\\logs\\${name} log.txt`);
  assert.equal(start["raw"], false);
  assert.equal(start["append"], false, "MUSHclient's global preference, off");
  assert.equal(typeof start["lines"], "number");
  await lua(r, `Note ("before the log")`);
  const open = (over: Record<string, unknown> = {}) =>
    ask(r, {
      op: "openLog",
      name: enc.encode("logs\\mine"),
      append: false,
      lines: 1,
      linesThen: start["lines"],
      worldName: false,
      preamble: enc.encode("Comment"),
      output: true,
      commands: true,
      notes: true,
      replace: false,
      ...over,
    });
  const opened = await open();
  assert.deepEqual(opened["result"], {
    opened: true,
    path: enc.encode("C:\\MUSHclient\\logs\\mine.txt"),
  });
  assert.deepEqual(states(), ["false ", "true C:\\MUSHclient\\logs\\mine.txt"]);
  assert.equal(errorCode(await open()), "rejected", "a log is already open");
  await lua(r, `Note ("while logging")`);
  // The download reads the open file: flushed first, everything written so far.
  const exported = await ask(r, { op: "exportFile", path: enc.encode("logs\\mine.txt") });
  const text = latin1((exported["result"] as { data: Uint8Array }).data);
  assert.match(text, /^Comment\r\n/);
  assert.match(text, /while logging\r\n$/);
  assert.deepEqual(await ask(r, { op: "closeLog" }).then((x) => x["outcome"]), "ok");
  assert.deepEqual(states().slice(2), ["false C:\\MUSHclient\\logs\\mine.txt"]);
  // Not appending to a file already there: left alone until the page says to replace it.
  const again = await open();
  assert.deepEqual(again["result"], {
    opened: false,
    path: enc.encode("C:\\MUSHclient\\logs\\mine.txt"),
  });
  assert.equal(states().length, 3);
  assert.equal((await open({ replace: true }))["outcome"], "ok");
  assert.equal(states().length, 4);
  await ask(r, { op: "closeLog" });
  // A file that cannot be opened: MUSHclient's sentence.
  const bad = await open({ name: enc.encode("no such folder\\x.txt") });
  assert.equal(errorCode(bad), "failed");
  assert.equal(
    (bad["error"] as { message: string }).message,
    'Unable to open log file "no such folder\\x.txt"',
  );
  // A script's OpenLog and CloseLog are told too.
  await lua(r, `OpenLog ("logs\\\\script.txt", false)`);
  await lua(r, `CloseLog ()`);
  assert.deepEqual(states().slice(5), [
    "true C:\\MUSHclient\\logs\\script.txt",
    "false C:\\MUSHclient\\logs\\script.txt",
  ]);
});

test("Wrap Output and No Command Echo from the page and from DoCommand reach one implementation", async () => {
  const r = await scripted();
  const wrap = () =>
    effects(r, "wrapOutput").map((e) => (e?.effect === "wrapOutput" ? e.on : null));
  const echo = () =>
    effects(r, "noEcho").map((e) =>
      e?.effect === "noEcho" ? `${e.on}${e.player === true ? " player" : ""}` : null,
    );
  assert.deepEqual(wrap(), [true], "told when the world opened");
  r.send({ version: V, kind: "pageCommand", command: "WrapOutput" });
  await r.settle();
  assert.deepEqual(wrap(), [true, false]);
  assert.deepEqual(await lua(r, `Note (GetOption ("wrap"))`), ["0"]);
  await lua(r, `DoCommand ("WrapOutput")`);
  assert.deepEqual(wrap(), [true, false, true]);
  // A script's SetOption and the Output page's setOptions are told as well, once per change.
  await lua(r, `SetOption ("wrap", 0) SetOption ("wrap", 0)`);
  await ask(r, { op: "setOptions", owner: null, options: { wrap: 1 } });
  assert.deepEqual(wrap(), [true, false, true, false, true]);
  // No Command Echo: the player's cause, told to the page, also while not connected.
  r.send({ version: V, kind: "pageCommand", command: "NoCommandEcho" });
  await r.settle();
  assert.deepEqual(echo(), ["false player"]);
  // A typed line is handled as usual: the script prefix still runs it.
  assert.deepEqual(await lua(r, `Note (tostring (GetInfo (101)))`), ["true"]);
  await lua(r, `DoCommand ("NoCommandEcho")`);
  assert.deepEqual(echo(), ["false player", "false"]);
  // A connection starts with echo on, whatever the menu said before.
  await lua(r, `DoCommand ("NoCommandEcho")`);
  r.send({ version: V, kind: "connect" });
  await r.settle();
  r.wires.last().connect();
  await r.settle();
  assert.deepEqual(echo(), ["false player", "false", "false player", "false"]);
});

test("No Command Echo chosen by the player stops only the echo and the history", async () => {
  const r = await scripted();
  const echo = () =>
    effects(r, "noEcho").map((e) =>
      e?.effect === "noEcho" ? `${e.on}${e.player === true ? " player" : ""}` : null,
    );
  await lua(r, `AddAlias ("a1", "zz", "sent by alias", alias_flag.Enabled, "")`);
  await lua(r, `SetOption ("enable_command_stack", 1) SetOption ("enable_speed_walk", 1)`);
  const wire = await connected(r);
  r.send({ version: V, kind: "pageCommand", command: "NoCommandEcho" });
  await r.settle();
  assert.deepEqual(echo(), ["false player"]);
  const typed = async (text: string) => {
    const before = r.lines().length;
    r.send({ version: V, kind: "command", text: enc.encode(text), origin: "typed" });
    await r.settle();
    return r.lines().slice(before);
  };
  // Not echoed, but sent and handled: aliases fire, speedwalks and stacking work.
  assert.deepEqual(await typed("hidden"), []);
  assert.match(latin1(wire.sentBytes()), /hidden\r\n/);
  assert.deepEqual(await typed("zz"), []);
  assert.match(latin1(wire.sentBytes()), /sent by alias\r\n/);
  assert.ok(!/zz\r\n/.test(latin1(wire.sentBytes())));
  await typed("one;two");
  assert.match(latin1(wire.sentBytes()), /one\r\ntwo\r\n/);
  await typed("#2n");
  assert.match(latin1(wire.sentBytes()), /north\r\nnorth\r\n/);
  // The script prefix still runs.
  assert.deepEqual(await lua(r, `Note ("ran")`), ["ran"]);
  // Choosing it again turns the echo back on.
  r.send({ version: V, kind: "pageCommand", command: "NoCommandEcho" });
  await r.settle();
  assert.deepEqual(echo(), ["false player", "false"]);
  assert.deepEqual(await typed("seen"), ["seen"]);
  // The MUD turning echo off while the player's cause holds: both; the menu clears both.
  r.send({ version: V, kind: "pageCommand", command: "NoCommandEcho" });
  await r.settle();
  wire.receive(new Uint8Array([255, 251, 1]));
  await r.settle();
  assert.deepEqual(echo().slice(2), ["false player", "true player"]);
  r.send({ version: V, kind: "pageCommand", command: "NoCommandEcho" });
  await r.settle();
  assert.deepEqual(echo().slice(4), ["false"]);
  // The password rules end with it: a typed line is handled and echoed again.
  assert.deepEqual(await typed("after"), ["after"]);
  // The MUD's cause alone, cleared by the menu.
  wire.receive(new Uint8Array([255, 251, 1]));
  await r.settle();
  await luaLink(r, `DoCommand ("NoCommandEcho")`);
  assert.deepEqual(echo().slice(5), ["true", "false"]);
  // The MUD turning echo on clears the player's cause too (MUSHclient's one flag).
  r.send({ version: V, kind: "pageCommand", command: "NoCommandEcho" });
  await r.settle();
  wire.receive(new Uint8Array([255, 252, 1]));
  await r.settle();
  assert.deepEqual(echo().slice(7), ["false player", "false"]);
});

// --- The Info page's figures -----------------------------------------------------------

/** The `worldInfo` figures, and what a script reads from the selectors for the same figures. */
async function infoAndSelectors(r: Rig) {
  const reply = await ask(r, { op: "worldInfo" });
  assert.equal(reply["outcome"], "ok", JSON.stringify(reply));
  const info = reply["result"] as Record<string, unknown>;
  const out = await lua(
    r,
    `local function sum (list, get, n)
       local t = 0
       for _, name in ipairs (list or {}) do t = t + get (name, n) end
       return t
     end
     Note (table.concat ({ GetInfo (61), GetInfo (224), GetInfo (219), GetInfo (221), GetInfo (220),
       GetInfo (216), GetInfo (217), tostring (GetInfo (103)), GetInfo (208), GetInfo (207),
       GetInfo (206), GetInfo (233), tostring (GetInfo (301)), GetInfo (227), GetConnectDuration (),
       sum (GetTriggerList (), GetTriggerInfo, 21), sum (GetAliasList (), GetAliasInfo, 11),
       sum (GetTimerList (), GetTimerInfo, 10), GetOption ("max_output_lines") }, "|"))`.replace(
      /\s+/g,
      " ",
    ),
  );
  const line = out[out.length - 1];
  return { info, selectors: (line ?? "").split("|") };
}

function agree(info: Record<string, unknown>, sel: string[], before = 0): void {
  // The script's note adds a line after the figures were read, and its own
  // send added the link's line: the line count is read before them.
  const n = (i: number) => Number(sel[i]);
  // The address told is the same for both; while none is told a script is
  // given 0.0.0.0 and the page the world's site.
  if (sel[0] === "0.0.0.0") assert.equal(info["address"], "testmud");
  else assert.equal(info["address"], sel[0]);
  assert.equal(info["lines"], n(1) - before);
  assert.equal(info["triggers"], n(2));
  assert.equal(info["aliases"], n(3));
  assert.equal(info["timers"], n(4));
  assert.equal(info["bytesReceived"], n(5));
  assert.equal(info["bytesSent"], n(6));
  assert.equal(String(info["compressing"]), sel[7]);
  assert.equal(info["mccpVersion"], n(8));
  assert.equal(info["compressedBytes"], n(9));
  assert.equal(info["uncompressedBytes"], n(10));
  assert.ok(Math.abs((info["triggerSeconds"] as number) - n(11)) < 0.01);
  const connectTime = info["connectTime"] as number;
  assert.equal(sel[12], connectTime === 0 ? "nil" : String(Math.floor(connectTime / 1000)));
  assert.equal(info["connected"], n(13) === 9);
  assert.equal(info["triggersMatched"], n(15));
  assert.equal(info["aliasesMatched"], n(16));
  assert.equal(info["timersFired"], n(17));
  assert.equal(info["maxLines"], n(18));
  if (info["connected"] === true) assert.equal(info["connectedSeconds"], n(14));
}

test("worldInfo agrees with the GetInfo selectors, not connected, connected, and compressed", async () => {
  const r = await scripted();
  await lua(
    r,
    `AddTrigger ("t1", "You see *", "", trigger_flag.Enabled, -1, 0, "", "")
     AddTrigger ("t2", "nothing", "", trigger_flag.Enabled, -1, 0, "", "")
     AddAlias ("a1", "zz", "sent by alias", alias_flag.Enabled, "")
     AddTimer ("tm", 0, 10, 0, "", timer_flag.Enabled, "")`,
  );
  // Not connected: never connected, no compression.
  let { info, selectors } = await infoAndSelectors(r);
  agree(info, selectors);
  assert.equal(info["connected"], false);
  assert.equal(info["connectTime"], 0);
  assert.equal(info["connectedSeconds"], 0);
  assert.equal(info["compressedBytes"], 0);
  assert.equal(info["triggers"], 2);
  assert.ok((info["styles"] as number) >= 1);
  // Connected, plain text: bytes counted, matches summed.
  const wire = await connected(r);
  wire.receive(enc.encode("You see a goblin.\r\nYou see a rat.\r\n"));
  await r.settle();
  r.send({ version: V, kind: "command", text: enc.encode("zz"), origin: "typed" });
  await r.settle();
  ({ info, selectors } = await infoAndSelectors(r));
  agree(info, selectors);
  assert.equal(info["connected"], true);
  assert.equal(info["triggersMatched"], 2);
  assert.equal(info["aliasesMatched"], 1);
  assert.ok((info["bytesReceived"] as number) > 30);
  assert.ok((info["bufferBytes"] as number) >= "You see a goblin.You see a rat.".length);
  // MCCP version 2: the MUD offers it, then starts it, then sends compressed text.
  const z = zlib;
  wire.receive(new Uint8Array([255, 251, 86]));
  await r.settle();
  wire.receive(
    new Uint8Array([
      255,
      250,
      86,
      255,
      240,
      ...z.deflateSync(enc.encode("Squeezed.\r\n".repeat(40))),
    ]),
  );
  await r.settle();
  ({ info, selectors } = await infoAndSelectors(r));
  agree(info, selectors);
  // The deflated stream ended, so compression has stopped; its counts stay.
  assert.equal(info["compressing"], false);
  assert.equal(info["mccpVersion"], 2);
  assert.equal(info["uncompressedBytes"], 440);
  assert.ok((info["compressedBytes"] as number) < 440);
  assert.ok((info["compressionSeconds"] as number) >= 0);
});

test("the address the proxy told is forgotten when the configuration changes the site, not for the same site, the port or a script", async () => {
  const r = await scripted();
  const told = async () => {
    const info = (await ask(r, { op: "worldInfo" }))["result"] as Record<string, unknown>;
    return String(info["address"]);
  };
  const set = (options: Record<string, unknown>) =>
    ask(r, { op: "setOptions", owner: null, options });
  await connected(r, "198.51.100.202");
  assert.equal(await told(), "198.51.100.202");
  // The same site again: kept.
  await set({ site: enc.encode("testmud") });
  assert.equal(await told(), "198.51.100.202");
  // The port: kept.
  await set({ port: 4001 });
  assert.equal(await told(), "198.51.100.202");
  // A script setting the option: kept, as MUSHclient keeps it.
  await lua(r, `SetAlphaOption ("site", "other.example.org")`);
  assert.equal(await told(), "198.51.100.202");
  // The configuration pages changing it: forgotten (the page shows the site again).
  await set({ site: enc.encode("another.example.org") });
  assert.equal(await told(), "another.example.org");
});

test("the address the proxy told: kept after a disconnect, forgotten by ResetIP and on closing the world", async () => {
  const r = await scripted();
  const address = async () => {
    const info = (await ask(r, { op: "worldInfo" }))["result"] as Record<string, unknown>;
    const from = r.posted.length;
    await lua(r, `Note (GetInfo (61) .. "|" .. GetInfo (228))`);
    // The note's line, read from what was posted since (line ids start
    // again in a world opened again, so the rig's list of lines will not do).
    const noted = r.posted
      .slice(from)
      .flatMap((m) =>
        m.kind === "lines"
          ? m.changes.flatMap((c) =>
              c.op === "open" || c.op === "finish" ? [latin1(c.line.text)] : [],
            )
          : [],
      );
    return `${String(info["address"])} ${noted.find((t) => t.includes("|")) ?? ""}`;
  };
  // Never connected: the page has the world's site, a script 0.0.0.0.
  assert.equal(await address(), "testmud 0.0.0.0|0");
  const wire = await connected(r, "10.1.2.3");
  assert.equal(await address(), "10.1.2.3 10.1.2.3|167838211");
  wire.closeFromProxy(4000, "mud closed");
  await r.settle();
  // Kept after the connection closes, as MUSHclient keeps what it looked up.
  assert.equal(await address(), "10.1.2.3 10.1.2.3|167838211");
  // An address from 128.0.0.0 up is a negative long, as MUSHclient gives it.
  const w2 = await connected(r, "200.1.2.3");
  assert.equal(await address(), "200.1.2.3 200.1.2.3|-939458045");
  w2.closeFromProxy(4000, "mud closed");
  await r.settle();
  // A proxy that tells none (or something that is no address): not told.
  const w3 = await connected(r, "mud.example.org");
  assert.equal(await address(), "testmud 0.0.0.0|0");
  w3.closeFromProxy(4000, "mud closed");
  await r.settle();
  // IPv6 has no 32-bit number.
  await connected(r, "2001:db8::5");
  assert.equal(await address(), "2001:db8::5 2001:db8::5|0");
  await lua(r, `ResetIP ()`);
  assert.equal(await address(), "testmud 0.0.0.0|0");
  r.send({ version: V, kind: "disconnect" });
  await r.settle();
  await connected(r, "192.0.2.8");
  assert.equal(await address(), "192.0.2.8 192.0.2.8|-1073741304");
  // Closed and opened again: a new world has been told nothing.
  r.send({ version: V, kind: "closeWorld" });
  await r.settle();
  r.send({ version: V, kind: "openWorld", file: last(r, "ready")!.worlds[0]!.file });
  await r.settle();
  await ask(r, { op: "setOptions", owner: null, options: { script_prefix: enc.encode("/") } });
  assert.equal(await address(), "testmud 0.0.0.0|0");
});

test("worldInfo's time connected adds the earlier connections", async () => {
  const r = await scripted();
  const wire = await connected(r);
  r.clock.time += 65_000;
  wire.closeFromProxy(4000, "mud closed");
  await r.settle();
  let info = (await ask(r, { op: "worldInfo" }))["result"] as Record<string, unknown>;
  assert.equal(info["connected"], false);
  assert.equal(info["connectedSeconds"], 65);
  await connected(r);
  r.clock.time += 10_000;
  info = (await ask(r, { op: "worldInfo" }))["result"] as Record<string, unknown>;
  assert.equal(info["connectedSeconds"], 75);
  const [d] = await luaLink(r, `Note (GetConnectDuration ())`);
  assert.equal(d, "10");
});

// ---------------------------------------------------------------------------
// Threads (`llthreads2`): the engine's side of the edge. The page is the rig:
// it sees `threadStart` and `threadEnd` and starts no worker.

const THREAD_PLUGIN = PLUGIN.replace(
  "</aliases>",
  '<alias name="thr" enabled="y" match="thr" script="on_thr" sequence="100" /></aliases>',
).replace(
  "]]></script>",
  `function on_thr()
  th = require("llthreads2").new("return ...", "arg")
  local started = th:start()
  Note("thread " .. tostring(started == th) .. " " .. tostring(th:alive()) .. " " .. tostring(th:join(0)))
end
]]></script>`,
);

test("threads: a script's thread is started on the page, with shared memory, and ended with the world", async () => {
  const r = rig({
    modules: PRODUCTION_MODULES,
    files: { "worlds\\plugins\\p.xml": THREAD_PLUGIN },
  });
  await openWorld(r);
  r.send({ version: V, kind: "command", text: enc.encode("thr"), origin: "typed" });
  await r.settle();
  // started, queued on the page so alive, and a join that waits no time says timeout
  assert.ok(r.lines().includes("thread true true nil"), JSON.stringify(r.lines()));
  const starts = r.posted.filter((m) => m.kind === "threadStart");
  assert.equal(starts.length, 1);
  const m = starts[0] as Extract<EngineToPage, { kind: "threadStart" }>;
  assert.equal(m.owner, PLUGIN_ID);
  assert.equal(m.joinable, true);
  assert.equal(latin1(m.code), "return ...");
  assert.deepEqual(
    [...decodeValueList(m.args)].map((v) => latin1(v as Uint8Array)),
    ["arg"],
  );
  assert.equal(m.block.byteLength, THREAD_BLOCK.BYTES);
  assert.ok(m.stop.byteLength >= STOP_SIGNAL.BYTES);
  assert.equal(r.posted.filter((x) => x.kind === "threadEnd").length, 0);
  r.send({ version: V, kind: "closeWorld" });
  await r.settle();
  const ends = r.posted.filter((x) => x.kind === "threadEnd");
  assert.deepEqual(
    ends.map((e) => (e as { id: number }).id),
    [m.id],
  );
  // the thread's stop was written (or its interrupt cell set, if it had not begun)
  assert.notEqual(Atomics.load(blockCells(m.block), THREAD_BLOCK.INTERRUPT), 0);
});

test("threads: without shared memory the page is asked for nothing and join fails", async () => {
  const r = rig({
    modules: PRODUCTION_MODULES,
    files: { "worlds\\plugins\\p.xml": THREAD_PLUGIN },
  });
  r.send(start(false));
  await r.settle();
  const ready = last(r, "ready");
  r.send({ version: V, kind: "openWorld", file: ready!.worlds[0]!.file });
  await r.settle();
  r.send({ version: V, kind: "command", text: enc.encode("thr"), origin: "typed" });
  await r.settle();
  assert.ok(r.lines().includes("thread true false false"), JSON.stringify(r.lines()));
  assert.equal(r.posted.filter((m) => m.kind === "threadStart").length, 0);
});

// --- Miniwindows: the random numbers, WindowWrite's codes, BufferedRepaint --------

test("the noise filters, dissolve, BlendPixel and FilterPixel draw from MtRand's generator", async () => {
  const r = await scripted();
  const draws = async (count: number, run: string): Promise<void> => {
    // after MtSrand (1), `run` moves MtRand on by `count` numbers
    assert.deepEqual(
      await lua(
        r,
        `MtSrand (1) for i = 1, ${count} do MtRand () end local expected = MtRand ()
         MtSrand (1) ${run} Note (tostring (MtRand () == expected))`,
      ),
      ["true"],
      run,
    );
  };
  await lua(
    r,
    `WindowCreate ("n", 0, 0, 3, 2, 12, 0, 0x808080) WindowImageFromWindow ("n", "i", "n")
     WindowCreate ("z", 0, 0, 3, 2, 12, 0, 0x808080)`,
  );
  await draws(24, `WindowFilter ("n", 0, 0, 0, 0, 1, 50)`);
  await draws(6, `WindowFilter ("n", 0, 0, 0, 0, 2, 50)`);
  await draws(8, `WindowBlendImage ("n", "i", 0, 0, 0, 0, 4, 0.5)`);
  await draws(8, `WindowBlendImage ("n", "i", 0, 0, 0, 0, 4, 0)`);
  await draws(1, `BlendPixel (1, 2, 4, 0.5)`);
  await draws(1, `BlendPixel (1, 2, 4, 0)`);
  await draws(0, `BlendPixel (1, 2, 1, 0)`);
  await draws(3, `FilterPixel (0x808080, 1, 50)`);
  await draws(1, `FilterPixel (0x808080, 2, 50)`);
  // the noise itself follows the seed
  const noise = async (seed: number): Promise<string[]> =>
    await lua(
      r,
      `WindowRectOp ("z", 2, 0, 0, 0, 0, 0x808080) MtSrand (${seed})
       WindowFilter ("z", 0, 0, 0, 0, 1, 50)
       Note (WindowGetPixel ("z", 0, 0) .. " " .. WindowGetPixel ("z", 1, 1))`,
    );
  const first = await noise(1);
  assert.deepEqual(await noise(1), first);
  assert.notDeepEqual(await noise(2), first);
});

test("WindowWrite: 30013 where the file cannot be opened, 30016 where the store is full", async () => {
  const backend = new MemoryBackend();
  const r = await scripted({ backend });
  await lua(r, `WindowCreate ("w", 0, 0, 40, 40, 12, 0, 0)`);
  assert.deepEqual(await lua(r, `Note (WindowWrite ("w", "none\\\\x.bmp"))`), ["30013"]);
  assert.deepEqual(await lua(r, `Note (WindowWrite ("w", "x.bmp"))`), ["0"]);
  backend.quotaBytes = backend.bytes();
  assert.deepEqual(await lua(r, `Note (WindowWrite ("w", "y.bmp"))`), ["30016"]);
});

test("BufferedRepaint: a picture in the middle of a script once the interval has passed", async () => {
  const r = await scripted();
  await lua(r, `WindowCreate ("b", 0, 0, 4, 4, 12, 0, 0) WindowShow ("b", true)`);
  const pictures = async (code: string): Promise<number> => {
    const before = r.posted.length;
    await lua(r, code);
    return r.posted.slice(before).filter((m) => m.kind === "surface" && m.change.op === "pixels")
      .length;
  };
  const twice = `WindowSetPixel ("b", 0, 0, 1) BufferedRepaint () WindowSetPixel ("b", 0, 0, 2)`;
  assert.equal(await pictures(twice), 1); // only the end of the task
  r.clock.time += 100;
  assert.equal(await pictures(twice), 2);
});
