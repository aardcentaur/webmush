// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Shared by this folder's tests of the scripting side (no tests here): a
// whole world on the real VM, the real core and the store on memory, with a
// clock and event loop the test drives, a scripted page asker and recording
// outputs.

import type { BundleEntry, Storage } from "../api/storage.ts";
import type { PageAnswer, PageAsker } from "../api/script.ts";
import type { Asker, AskRequest } from "../../protocol/ask.ts";
import { FakeClock, FakeLoop, RecordingOutput } from "../core/testing.test.ts";
import { startStorage } from "../storage/start.ts";
import { loadVmHost } from "../vm-host/host.ts";
import type { VmHost } from "../api/vm.ts";
import { startWorldEngine, type WorldEngine, type WorldEngineSetup } from "./start.ts";
import { text } from "./bytes.ts";

export const WORLD_ID = "0123456789abcdef01234567";
export const INSTALL = "C:\\MUSHclient\\";

/** A plugin file's XML. */
export function pluginXml(o: {
  name: string;
  id: string;
  script?: string;
  items?: string;
  sequence?: number;
  saveState?: boolean;
}): string {
  return `<?xml version="1.0" encoding="iso-8859-1"?>
<!DOCTYPE muclient>
<muclient>
<plugin name="${o.name}" author="test" id="${o.id}" language="Lua" purpose="testing"
 save_state="${o.saveState ? "y" : "n"}" date_written="2026-12-01 10:00:00" requires="4.00"
 version="1.0" sequence="${o.sequence ?? 5000}">
<description trim="y">A test plugin.</description>
</plugin>
${o.items ?? ""}
<script><![CDATA[
${o.script ?? ""}
]]></script>
</muclient>
`;
}

/** A world file's XML, including `plugins` (file names in the plugins folder). */
export function worldXml(o: {
  plugins?: readonly string[];
  items?: string;
  scriptFile?: string;
  extra?: string;
}): string {
  const includes = (o.plugins ?? []).map((p) => `<include name="${p}" plugin="y" />`).join("\n");
  return `<?xml version="1.0" encoding="iso-8859-1"?>
<!DOCTYPE muclient>
<muclient>
<world defaults="y" id="${WORLD_ID}" name="Test World" site="mud.example" port="4000"
 enable_scripts="y" script_language="Lua" ${
   o.scriptFile ? `script_filename="${o.scriptFile}"` : ""
 } ${o.extra ?? ""} />
${o.items ?? ""}
${includes}
</muclient>
`;
}

const enc = (s: string): Uint8Array => {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
};

/** A store holding `files` (paths relative to the install folder). */
export async function memoryStore(files: Record<string, string>): Promise<Storage> {
  const bundle: BundleEntry[] = [];
  const folders = new Set<string>();
  for (const path of Object.keys(files)) {
    const parts = path.split("\\");
    for (let i = 1; i < parts.length; i++) folders.add(parts.slice(0, i).join("\\"));
  }
  for (const f of [...folders].sort()) bundle.push({ path: f, kind: "folder" });
  for (const [path, data] of Object.entries(files)) {
    bundle.push({ path, kind: "file", data: enc(data) });
  }
  const r = await startStorage({ backend: "memory", bundle });
  if (r.kind !== "started") throw new Error(`the store did not start: ${r.kind}`);
  return r.storage;
}

/** A page that answers each ask from a script of answers, recording what it was asked. */
export class ScriptedAsker implements PageAsker {
  readonly asked: { request: AskRequest; from: Asker; at: number }[] = [];
  readonly answers: (PageAnswer | ((r: AskRequest) => PageAnswer))[] = [];
  /** Called during each ask, as the player's think time (a test moves its clock). */
  during: (request: AskRequest) => void = () => {};
  readonly clock: { now(): number } | null;
  constructor(clock: { now(): number } | null = null) {
    this.clock = clock;
  }
  ask(request: AskRequest, from: Asker): PageAnswer {
    this.asked.push({ request, from, at: this.clock?.now() ?? 0 });
    this.during(request);
    const next = this.answers.shift();
    if (next === undefined) return { status: "cancelled" };
    return typeof next === "function" ? next(request) : next;
  }
}

export interface TestWorld extends WorldEngine {
  readonly clock: FakeClock;
  readonly loop: FakeLoop;
  readonly output: RecordingOutput;
  readonly storage: Storage;
  readonly trace: string[];
  readonly asker: ScriptedAsker;
  /** Text of every line in the output buffer. */
  lines(): string[];
  /** Submits a typed command and runs the loop. */
  type(command: string): void;
  /** Runs Lua in an owner's state; throws on failure; returns the values. */
  lua(owner: string | null, source: string): unknown[];
}

export interface TestWorldOptions {
  readonly files?: Record<string, string>;
  readonly worldFile?: string;
  readonly start?: boolean;
  readonly connect?: boolean;
  readonly asker?: "scripted" | "none";
  readonly setup?: Partial<WorldEngineSetup>;
  readonly loadHost?: (storage: Storage) => Promise<VmHost>;
  /** What the fake clock reads at start, ms since 1970 (default: FakeClock's). */
  readonly clockStart?: number;
}

/** A world on the real engine. */
export async function testWorld(o: TestWorldOptions = {}): Promise<TestWorld> {
  const storage = await memoryStore(o.files ?? {});
  const clock = new FakeClock(o.clockStart);
  const loop = new FakeLoop(clock);
  const trace: string[] = [];
  const output = new RecordingOutput(trace);
  output.traceLines = false;
  const asker = new ScriptedAsker(clock);
  const engine = await startWorldEngine({
    loadHost: o.loadHost
      ? () => o.loadHost!(storage)
      : () => loadVmHost({ storage, onOutput: () => {} }),
    storage,
    worldPath: o.worldFile === undefined ? "" : INSTALL + o.worldFile,
    clock,
    loop,
    output,
    asker: o.asker === "none" ? null : asker,
    log: () => {},
    ...o.setup,
  });
  if (o.start !== false) {
    engine.core.submit({ kind: "start" });
    loop.run();
  }
  if (o.connect === true) {
    engine.core.submit({ kind: "connected" });
    loop.run();
  }
  return {
    ...engine,
    clock,
    loop,
    output,
    storage,
    trace,
    asker,
    lines() {
      const out: string[] = [];
      for (let i = 1; i <= engine.core.buffer.count(); i++) {
        out.push(engine.core.buffer.line(i)?.text ?? "");
      }
      return out;
    },
    type(command: string) {
      engine.core.submit({ kind: "command", text: command, origin: "typed" });
      loop.run();
    },
    lua(owner: string | null, source: string): unknown[] {
      // As the core runs script code: with the owner current.
      const r = engine.core.runAs(owner, () => engine.scripts.run(owner, source, "=test"));
      if (r.kind !== "ok") throw new Error(`lua failed: ${JSON.stringify(r)}`);
      return r.values.map((v) => (v instanceof Uint8Array ? text(v) : v));
    },
  };
}

export { enc };
