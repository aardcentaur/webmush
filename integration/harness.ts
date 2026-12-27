// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Runs the page and the engine together in Node, with no browser. The page's
// logic (ui/core.ts) talks to the real engine worker, which has the real VM,
// core and world functions, and the real store kept in memory. Two queues
// stand in for `postMessage`, and every message is copied the way a browser
// would copy it. The MUD is a scripted fake. The test drives the clock, the
// engine's event loop and the page's frames.
//
// Dialogs work as they do in a browser. The engine posts the ask and sleeps
// on the answer window. While it sleeps, the page gets the ask and `player`
// does what the player would, which is to answer or press stop.

import assert from "node:assert/strict";
import type { AskMessage } from "../protocol/ask.ts";
import type { SettingsResponse } from "../protocol/client-settings.ts";
import type { EngineToPage, PageToEngine } from "../protocol/messages.ts";
import type { ReplyMessage, RequestOf, RequestOp, RequestTypes } from "../protocol/requests.ts";
import type { Degradation } from "../protocol/startup.ts";
import type { PageFindings, PageState } from "../protocol/startup.ts";
import { transferables } from "../protocol/transfer.ts";
import type {
  BundleEntry,
  StorageStartOptions,
  StorageStartResult,
} from "../engine/api/storage.ts";
import { FakeClock, FakeLoop } from "../engine/core/testing.test.ts";
import { PRODUCTION_MODULES } from "../engine/modules/index.ts";
import { type FakeWire, FakeWireConnector } from "../engine/net/fake-wire.ts";
import { packBundle } from "../engine/storage/bundle.ts";
import type { MemoryBackend } from "../engine/storage/memory-backend.ts";
import { startStorage } from "../engine/storage/start.ts";
import { loadVmHost } from "../engine/vm-host/host.ts";
import { loadKillableVmHost } from "../engine/vm-host/test-build.ts";
import { EngineWorker } from "../engine/worker-engine.ts";
import type { ClientConfig } from "../ui/client.ts";
import { PageCore } from "../ui/core.ts";
import { FakeEnv } from "../ui/fakes.test.ts";
import { createSharedBlocks } from "../ui/startup.ts";
import { decodeBytes } from "../ui/text.ts";

/** Text as one byte per character, which is how the store writes paths and world files. */
export const latin1 = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);

/** The page state used when a test does not give one. */
export const PAGE: PageState = {
  output: { width: 800, height: 400, columns: 100, rows: 25 },
  font: { family: "monospace", size: 14, charWidth: 8, lineHeight: 16 },
  focused: true,
  colourScheme: "dark",
  devicePixelRatio: 1,
};

/** A world file for `site` with scripting on. `rest` goes inside `<muclient>`. */
export function worldFile(
  o: { name?: string; site?: string; attributes?: string; rest?: string } = {},
): string {
  return `<?xml version="1.0" encoding="iso-8859-1"?>
<!DOCTYPE muclient>
<muclient>
<world defaults="y" id="abcdefabcdefabcdefabcdef" name="${o.name ?? "Example MUD"}" site="${o.site ?? "example"}" port="4000"
 enable_scripts="y" script_language="Lua" ${o.attributes ?? ""} />
${o.rest ?? ""}
</muclient>
`;
}

/** A plugin file. `items` is the XML for its triggers, aliases and timers. */
export function pluginFile(o: {
  id: string;
  name: string;
  items?: string;
  script?: string;
  attributes?: string;
}): string {
  return `<?xml version="1.0" encoding="iso-8859-1"?>
<!DOCTYPE muclient>
<muclient>
<plugin name="${o.name}" author="t" id="${o.id}" language="Lua" purpose="t" save_state="n"
 date_written="2026-12-01 10:00:00" requires="4.00" version="1.0" ${o.attributes ?? ""}>
</plugin>
${o.items ?? ""}
<script><![CDATA[
${o.script ?? ""}
]]></script>
</muclient>
`;
}

/** Options for `together`. */
export interface TogetherOptions {
  /**
   * The files that come with the client, by path under `C:\MUSHclient\`, one
   * byte per character. Their folders are created too. The default is a
   * single world, `worlds\Example.mcl`.
   */
  readonly files?: Readonly<Record<string, string | Uint8Array>>;
  /** What the page found in the browser. By default the browser supports everything. */
  readonly found?: Partial<PageFindings>;
  /** The client setup the page read. By default the client allows any number of worlds. */
  readonly config?: ClientConfig;
  /** The server's answers to the engine's `GET client`. The last one repeats. The default is a 404. */
  readonly client?: readonly SettingsResponse[];
  /** Starts the store, instead of the usual one in memory. */
  readonly storage?: (options: StorageStartOptions) => Promise<StorageStartResult>;
  /** The store's memory backend, so that a test can fill it or open it again. */
  readonly backend?: MemoryBackend;
  /** What the store says about keeping the data, instead of what memory would say. */
  readonly kept?: { readonly persistent: boolean; readonly evictionProtected: boolean | null };
  /** The degradations a test hook forces. */
  readonly forced?: readonly Degradation[];
  /** Uses the VM's test build, which a script can kill. */
  readonly killable?: boolean;
  /** The MUDs the proxy lists. */
  readonly targets?: readonly { readonly name: string; readonly title: string }[];
  /** Leaves it to the test to start the page. */
  readonly manualStart?: boolean;
  /** The player's setting for showing dots while echo is off. */
  readonly hideTyping?: boolean;
}

/** The page's fake browser, which posts to the harness's queue. */
class JoinedEnv extends FakeEnv {
  readonly outbox: PageToEngine[] = [];
  /** Every message the page sent, in order. */
  readonly sent: PageToEngine[] = [];

  override post(message: PageToEngine, transfer: ArrayBuffer[]): void {
    const copy = structuredClone(message, { transfer });
    this.outbox.push(copy);
    this.sent.push(copy);
  }
}

/** The page and the engine, connected to each other. */
export class Together {
  readonly env = new JoinedEnv();
  readonly core: PageCore;
  readonly worker: EngineWorker;
  readonly wires: FakeWireConnector;
  readonly clock = new FakeClock();
  readonly loop = new FakeLoop(this.clock);
  /** Every message the engine sent, in order. */
  readonly fromEngine: EngineToPage[] = [];
  /** Anything the harness itself found wrong. `settle` fails if there is any. */
  readonly problems: string[] = [];
  /**
   * What the player does when a script's dialog opens. It should answer the
   * dialog (`core.answerDialog`) or stop the script (`core.stop`). If this is
   * null, any dialog counts as a problem and is cancelled.
   */
  player: ((ask: AskMessage, t: Together) => void) | null = null;

  readonly #inbox: EngineToPage[] = [];
  readonly #options: TogetherOptions;
  #idleWaits = 0;

  constructor(options: TogetherOptions = {}) {
    this.#options = options;
    this.core = new PageCore(this.env);
    this.core.hideTyping = options.hideTyping === true;
    this.wires = new FakeWireConnector(
      (options.targets ?? [{ name: "example", title: "Example" }]).map((t) => ({ ...t })),
    );
    let clientAsked = 0;
    this.worker = new EngineWorker({
      post: (m) => {
        const copy = structuredClone(m, { transfer: transferables(m) });
        this.#inbox.push(copy);
        this.fromEngine.push(copy);
      },
      fetchBundle: () => Promise.resolve(bundleOf(options.files ?? DEFAULT_FILES)),
      fetchClient: () => {
        const answers = options.client ?? [{ status: 404, body: "" }];
        clientAsked++;
        return Promise.resolve(answers[Math.min(clientAsked, answers.length) - 1]!);
      },
      startStorage: async (o) => {
        if (options.storage !== undefined) return options.storage(o);
        const started = await startStorage(
          { ...o, backend: "memory" },
          options.backend === undefined ? {} : { memory: options.backend },
        );
        return started.kind === "started" && options.kept !== undefined
          ? { ...started, ...options.kept }
          : started;
      },
      loadHost: (o) => (options.killable === true ? loadKillableVmHost(o) : loadVmHost(o)),
      connector: () => this.wires,
      clock: this.clock,
      loop: this.loop,
      wait: (i32, index, value) => this.#whileTheWorkerSleeps(i32, index, value),
      glyphs: () => undefined,
      modules: PRODUCTION_MODULES,
      ...(options.forced === undefined ? {} : { forced: options.forced }),
    });
  }

  /** What the page found, including anything the test overrides. */
  get found(): PageFindings {
    return {
      crossOriginIsolated: true,
      privateFileSystem: true,
      workers: true,
      ...this.#options.found,
    };
  }

  /** Starts the page, which starts the engine, and waits until startup finishes or fails. */
  async start(): Promise<void> {
    const found = this.found;
    this.core.start(
      found,
      createSharedBlocks(found),
      PAGE,
      "http://127.0.0.1:8500/ui/index.html",
      this.#options.config,
    );
    await this.until("the engine answers the start", () => this.core.view.phase !== "starting");
  }

  /** Runs while the worker sleeps on shared memory. The page keeps going and the player can act. */
  #whileTheWorkerSleeps(i32: Int32Array, index: number, value: number): void {
    this.#deliverToPage();
    this.env.runFrames();
    if (Atomics.load(i32, index) !== value) {
      this.#idleWaits = 0;
      return;
    }
    const ask = this.core.view.dialog;
    if (ask === null) {
      // There is no dialog for the player to answer. If the worker never woke
      // up the test would hang, so give up after a while.
      if (++this.#idleWaits > 1000) {
        this.#idleWaits = 0;
        throw new Error("the worker is asleep and nothing on the page can wake it");
      }
      return;
    }
    this.#idleWaits = 0;
    if (this.player === null) {
      this.problems.push(`a ${ask.request.type} dialog opened but the test has no player`);
      this.core.answerDialog({ status: "cancelled" });
      return;
    }
    // An error thrown here would reach the script as a Lua error and get lost.
    // Keep it for `settle` to report, and let the script carry on.
    try {
      this.player(ask, this);
    } catch (e) {
      this.problems.push(e instanceof Error ? (e.stack ?? e.message) : String(e));
      if (this.core.view.dialog !== null) this.core.answerDialog({ status: "cancelled" });
    }
  }

  #deliverToPage(): boolean {
    let moved = false;
    for (let m = this.#inbox.shift(); m !== undefined; m = this.#inbox.shift()) {
      this.core.receive(m);
      moved = true;
    }
    return moved;
  }

  /**
   * Delivers waiting messages and runs the engine's loop and the page's
   * frames. True if anything ran. Fails if the two sides never stop.
   */
  pump(): boolean {
    let moved = false;
    for (let again = true, passes = 0; again; passes++) {
      assert.ok(passes < 1000, "the page and the engine keep each other busy without end");
      again = this.#deliverToPage();
      for (let m = this.env.outbox.shift(); m !== undefined; m = this.env.outbox.shift()) {
        this.worker.receive(m);
        again = true;
      }
      if (this.loop.run() > 0) again = true;
      if (this.env.runFrames() > 0) again = true;
      moved ||= again;
    }
    return moved;
  }

  /** Runs both sides until there is nothing left to do. Fails if they never go quiet. */
  async settle(): Promise<void> {
    let quiet = 0;
    for (let rounds = 0; quiet < 4 && rounds < 2000; rounds++) {
      quiet = this.pump() ? 0 : quiet + 1;
      await new Promise((r) => setTimeout(r, 1));
    }
    assert.ok(quiet >= 4, "gave up waiting for the page and the engine to go quiet");
    this.pump();
    assert.deepEqual(this.problems, []);
  }

  /** Runs both sides until `done` returns true. If it never does, the failure names `what`. */
  async until(what: string, done: () => boolean): Promise<void> {
    for (let rounds = 0; rounds < 5000; rounds++) {
      this.pump();
      if (done()) {
        await this.settle();
        return;
      }
      await new Promise((r) => setTimeout(r, 1));
    }
    assert.fail(`gave up waiting for "${what}"`);
  }

  /** Moves both clocks forward and fires any of the engine's timers that come due. */
  async advance(ms: number): Promise<void> {
    this.env.time += ms;
    this.loop.advance(ms);
    await this.settle();
  }

  /** The player opens the world at `file` (such as `worlds\Example.mcl`), or the first one listed. */
  async open(file?: string): Promise<void> {
    const world =
      file === undefined
        ? this.core.view.worlds[0]?.file
        : this.core.view.worlds.find((w) => decodeBytes(w.file, "windows-1252") === file)?.file;
    assert.ok(world !== undefined, `no such world to open: ${file ?? "(the first)"}`);
    this.core.openWorld(world);
    await this.until(
      "the world opens",
      () => this.core.view.world.state === "open" || this.core.view.world.state === "failed",
    );
  }

  /**
   * The player connects, and the proxy reports that the MUD connection is up.
   * `address` is the MUD's address, if the proxy gives one.
   */
  async connect(address?: string): Promise<FakeWire> {
    this.core.connect();
    await this.settle();
    const wire = this.wires.last();
    wire.connect(address);
    await this.settle();
    return wire;
  }

  /** Sends bytes from the MUD on the latest connection, once the page's own messages are delivered. */
  async mud(bytes: Uint8Array | string): Promise<void> {
    this.pump();
    this.wires.last().receive(bytes);
    await this.settle();
  }

  /** The player types a command and presses Enter. */
  async type(text: string): Promise<void> {
    this.core.sendCommand(text);
    await this.settle();
  }

  /** Runs both sides until `work`, which the page started, is done. Returns its result. */
  async finished<T>(what: string, work: Promise<T>): Promise<T> {
    let result: { readonly value: T } | undefined;
    void work.then((value) => {
      result = { value };
    });
    await this.until(what, () => result !== undefined);
    return (result as { readonly value: T }).value;
  }

  /** Sends the engine a request from the page and waits for the reply. */
  request<K extends RequestOp>(request: RequestOf<K>): Promise<ReplyMessage<K>> {
    return this.finished(`the reply to ${request.op}`, this.core.requests.request(request));
  }

  /** Everything sent to the MUD on the latest connection, one character per byte. */
  sentToMud(): string {
    return String.fromCharCode(...this.wires.last().sentBytes());
  }

  /** The text of each line the page shows, in order. */
  lines(): string[] {
    return this.env.output.texts();
  }

  /** The engine's messages of one kind, in order. */
  engineSent<K extends EngineToPage["kind"]>(kind: K): Extract<EngineToPage, { kind: K }>[] {
    return this.fromEngine.filter((m) => m.kind === kind) as Extract<EngineToPage, { kind: K }>[];
  }

  /** The page's messages of one kind, in order. */
  pageSent<K extends PageToEngine["kind"]>(kind: K): Extract<PageToEngine, { kind: K }>[] {
    return this.env.sent.filter((m) => m.kind === kind) as Extract<PageToEngine, { kind: K }>[];
  }
}

const DEFAULT_FILES: Readonly<Record<string, string>> = { "worlds\\Example.mcl": worldFile() };

/** The result of a reply. Fails if the request did not succeed. */
export function ok<K extends RequestOp>(reply: ReplyMessage<K>): RequestTypes[K]["result"] {
  assert.ok(reply.outcome === "ok", JSON.stringify(reply));
  return reply.result;
}

/** Packs `files` into a bundle, along with every folder above them. */
export function bundleOf(files: Readonly<Record<string, string | Uint8Array>>): Uint8Array {
  const folders = new Set<string>();
  for (const path of Object.keys(files)) {
    const parts = path.split("\\");
    for (let i = 1; i < parts.length; i++) folders.add(parts.slice(0, i).join("\\"));
  }
  const entries: BundleEntry[] = [
    ...[...folders].sort().map((path) => ({ path, kind: "folder" as const })),
    ...Object.entries(files).map(([path, data]) => ({
      path,
      kind: "file" as const,
      data: typeof data === "string" ? latin1(data) : data,
    })),
  ];
  return packBundle(entries);
}

/** Sets up the page and the engine, and starts them unless `manualStart` is set. */
export async function together(options: TogetherOptions = {}): Promise<Together> {
  const t = new Together(options);
  if (options.manualStart !== true) await t.start();
  return t;
}
