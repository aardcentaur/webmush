// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Stand-ins for the core's tests (no tests here): a clock and event loop the
// test drives, a script host whose functions are JavaScript, a small decoder,
// recording outputs, and a regular-expression engine.
//
// Regular expressions are the real PCRE, through the VM module's service
// (engine/vm-host), so trigger and alias matching is PCRE's.

import type { LineChange } from "../../protocol/lines.ts";
import type { Notice, ScriptSource } from "../../protocol/session.ts";
import type {
  CoreCancel,
  CoreClock,
  CoreEventLoop,
  CoreForScripts,
  CoreOutput,
  StateSaver,
  WorldLoader,
} from "../api/core.ts";
import type { ByteString, OwnerId, PluginHeader, PluginModel, WorldModel } from "../api/model.ts";
import type { LogWriter } from "../api/log.ts";
import type { RegexEngine } from "../api/regex.ts";
import { loadVmHost } from "../vm-host/host.ts";
import type { ScriptHost, ScriptOutcome } from "../api/script.ts";
import type { LuaTable, LuaValue } from "../api/vm.ts";
import type { CoreImpl } from "./core.ts";
import { createCore } from "./core.ts";
import type { DecodedLine, Decoder, DecoderEvents, DecoderSettings, LineEnd } from "../api/net.ts";
import type { Run } from "../../protocol/lines.ts";
import { fromBytes, toBytes } from "./text.ts";

// ------------------------------------------------------------------ time

export class FakeClock implements CoreClock {
  time: number;
  constructor(start = Date.UTC(2026, 11, 8, 12, 0, 0)) {
    this.time = start;
  }
  now(): number {
    return this.time;
  }
}

/** An event loop the test drives: `run` drains posted work; `advance` moves the clock and fires due timers. */
export class FakeLoop implements CoreEventLoop {
  readonly #posted: (() => void)[] = [];
  #timers: { at: number; run: () => void; id: number }[] = [];
  #nextId = 1;
  readonly clock: FakeClock;

  constructor(clock: FakeClock) {
    this.clock = clock;
  }

  post(run: () => void): void {
    this.#posted.push(run);
  }

  after(ms: number, run: () => void): CoreCancel {
    const id = this.#nextId++;
    this.#timers.push({ at: this.clock.time + ms, run, id });
    return { cancel: () => (this.#timers = this.#timers.filter((t) => t.id !== id)) };
  }

  /** Runs posted work until none is left (or `limit` turns). */
  run(limit = 100000): number {
    let turns = 0;
    while (this.#posted.length > 0 && turns < limit) {
      const next = this.#posted.shift();
      next?.();
      turns++;
    }
    return turns;
  }

  /** Runs one posted turn. */
  step(): boolean {
    const next = this.#posted.shift();
    if (next === undefined) return false;
    next();
    return true;
  }

  /** Moves the clock in steps, firing timers that come due and draining posted work after each. */
  advance(ms: number, step = 10): void {
    const end = this.clock.time + ms;
    while (this.clock.time < end) {
      this.clock.time = Math.min(end, this.clock.time + step);
      this.fireDue();
      this.run();
    }
  }

  /** Fires timers due now. */
  fireDue(): void {
    for (;;) {
      const due = this.#timers
        .filter((t) => t.at <= this.clock.time)
        .sort((a, b) => a.at - b.at || a.id - b.id);
      const first = due[0];
      if (first === undefined) return;
      this.#timers = this.#timers.filter((t) => t !== first);
      first.run();
    }
  }
}

// ------------------------------------------------------------------ regular expressions

/** The real PCRE, in the VM module (engine/vm-host), shared by every test. */
const vmHost = await loadVmHost();

// ------------------------------------------------------------------ decoder

/**
 * A stand-in for engine/net's decoder (the core may not import engine/net,
 * even in tests), with the same interface (engine/api/net.ts) and only what
 * these tests use: LF ends a line, CR is dropped, `ESC [ n m` sets a basic
 * colour or bold, tabs pass through, `IAC GA` / `IAC EOR`, `IAC WILL x` /
 * `IAC DO x` and `IAC SB x … IAC SE`. No compression.
 */
export class StandInDecoder implements Decoder {
  static readonly COLOURS = [
    0x000000, 0x000080, 0x008000, 0x008080, 0x800000, 0x800080, 0x808000, 0xc0c0c0,
  ];
  settings: DecoderSettings;
  readonly compressing = false;
  readonly failed = false;
  readonly stats: {
    mccpVersion: 0 | 1 | 2;
    compressedBytes: number;
    inflatedBytes: number;
    inflateMs: number;
  } = { mccpVersion: 0, compressedBytes: 0, inflatedBytes: 0, inflateMs: 0 };
  readonly #events: DecoderEvents;
  #fore = 0xc0c0c0;
  #back = 0;
  #flags = 0;
  #text = "";
  #runs: Run[] = [];
  #reported = "";

  constructor(settings: DecoderSettings, events: DecoderEvents) {
    this.settings = settings;
    this.#events = events;
  }

  #line(): DecodedLine {
    return {
      text: toBytes(this.#text),
      runs: this.#runs.length > 0 ? [...this.#runs] : [this.#run(0)],
    };
  }

  #run(length: number): Run {
    return { length, fore: this.#fore, back: this.#back, flags: this.#flags, link: null };
  }

  #add(ch: string): void {
    this.#text += ch;
    const last = this.#runs[this.#runs.length - 1];
    if (
      last !== undefined &&
      last.fore === this.#fore &&
      last.back === this.#back &&
      last.flags === this.#flags
    ) {
      this.#runs[this.#runs.length - 1] = { ...last, length: last.length + 1 };
    } else this.#runs.push(this.#run(1));
  }

  #finish(end: LineEnd): void {
    const line = this.#line();
    this.#text = "";
    this.#runs = [];
    this.#reported = "";
    this.#events.lineFinished(line, end);
  }

  feed(input: Uint8Array): void {
    const replaced = this.#events.packet?.(input);
    const s = fromBytes(replaced ?? input);
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c === 0x0a) this.#finish("newline");
      else if (c === 0x0d) continue;
      else if (c === 0x1b && s[i + 1] === "[") {
        const end = s.indexOf("m", i);
        for (const code of s
          .slice(i + 2, end)
          .split(";")
          .map((x) => Number(x || "0"))) {
          if (code === 0) {
            this.#fore = 0xc0c0c0;
            this.#back = 0;
            this.#flags = 0;
          } else if (code === 1) this.#flags |= 1;
          else if (code >= 30 && code <= 37) this.#fore = StandInDecoder.COLOURS[code - 30] ?? 0;
          else if (code >= 40 && code <= 47) this.#back = StandInDecoder.COLOURS[code - 40] ?? 0;
        }
        i = end;
      } else if (c === 0xff) {
        const cmd = s.charCodeAt(i + 1);
        if (cmd === 249 || cmd === 239) {
          this.#events.goAhead(cmd === 249 ? "GA" : "EOR");
          if (this.settings.convertGaToNewline) this.#finish("go-ahead");
          i += 1;
        } else if (cmd === 251 || cmd === 253) {
          const option = s.charCodeAt(i + 2);
          const verb = cmd === 251 ? "WILL" : "DO";
          const agree = this.#events.telnetRequest(option, verb);
          this.#events.send(
            new Uint8Array([
              255,
              verb === "WILL" ? (agree ? 253 : 254) : agree ? 251 : 252,
              option,
            ]),
          );
          if (agree) this.#events.telnetRequest(option, verb === "WILL" ? "SENT_DO" : "SENT_WILL");
          i += 2;
        } else if (cmd === 250) {
          const end = s.indexOf("\xff\xf0", i);
          this.#events.subnegotiation(s.charCodeAt(i + 2), toBytes(s.slice(i + 3, end)));
          i = end + 1;
        } else i += 1;
      } else this.#add(s.charAt(i));
    }
    if (this.#text !== this.#reported) {
      this.#reported = this.#text;
      this.#events.lineOpen(this.#line());
    }
  }

  endLine(): void {
    if (this.#text !== "") this.#finish("interrupted");
  }

  /** The MUD turned its echo on (`IAC WONT ECHO`) or off (`IAC WILL ECHO`). */
  setEcho(on: boolean): void {
    this.#events.echo(on);
  }

  windowSize(): void {}

  configure(changes: Partial<DecoderSettings>): void {
    this.settings = { ...this.settings, ...changes };
  }
}

/** Settings for the stand-in decoder (the core fills in the world's options). */
export const DECODER_SETTINGS: DecoderSettings = {
  convertGaToNewline: false,
  carriageReturnClearsLine: false,
  utf8: false,
  naws: false,
  noEchoOff: false,
  disableCompression: false,
  terminalIdentification: toBytes("mushclient"),
  wrapColumn: 80,
  windowRows: 24,
  tls: false,
  alternativeInverse: false,
  custom16IsDefaultColour: false,
  colours: {
    normal: StandInDecoder.COLOURS,
    bold: [0x808080, 0x0000ff, 0x00ff00, 0x00ffff, 0xff0000, 0xff00ff, 0xffff00, 0xffffff],
    customText: [],
    customBack: [],
    xterm: [],
  },
};

// ------------------------------------------------------------------ scripts

/** What a stand-in script function receives. */
export interface CallInfo {
  readonly owner: OwnerId;
  readonly name: string;
  readonly args: readonly LuaValue[];
}

export type StandInFunction = (call: CallInfo) => ScriptOutcome | readonly LuaValue[] | void;

/** A Lua value as text, for traces. */
export function show(value: LuaValue | undefined): string {
  if (value === undefined) return "undefined";
  if (value === null) return "nil";
  if (value instanceof Uint8Array) return JSON.stringify(fromBytes(value));
  if (typeof value === "object" && value.kind === "table") {
    const parts = value.array.map((v) => show(v));
    for (const [k, v] of value.keyed) parts.push(`[${show(k)}]=${show(v)}`);
    return `{${parts.join(",")}}`;
  }
  if (typeof value === "object") return `<${value.what}>`;
  return String(value);
}

/** A table's value at a string key. */
export function field(table: LuaValue | undefined, key: string | number): LuaValue | undefined {
  if (
    table === undefined ||
    table === null ||
    typeof table !== "object" ||
    table instanceof Uint8Array ||
    table.kind !== "table"
  )
    return undefined;
  if (typeof key === "number" && key >= 1 && key <= table.array.length) return table.array[key - 1];
  for (const [k, v] of table.keyed) {
    if (typeof key === "number" ? k === key : k instanceof Uint8Array && fromBytes(k) === key) {
      return v;
    }
  }
  return undefined;
}

/** A Lua string argument as a byte string. */
export function str(value: LuaValue | undefined): string {
  return value instanceof Uint8Array ? fromBytes(value) : String(value);
}

/**
 * A script host whose functions are JavaScript, per owner. `run` (a chunk)
 * calls the owner's chunk handler. After `die()` every call answers `died`
 * until `revive()`.
 */
export class StandInScripts implements ScriptHost {
  readonly functions = new Map<string, StandInFunction>();
  readonly chunkHandlers = new Map<
    string,
    (source: string, chunkName: string) => ScriptOutcome | void
  >();
  readonly globals = new Map<string, LuaValue>();
  readonly states = new Set<string>();
  readonly trace: string[];
  dead = false;
  /** Callback names to leave out of the trace (busy ones). */
  quiet = new Set<string>(["OnPluginPartialLine", "OnPluginScreendraw", "OnPluginTick"]);
  /** Tables appear as `{…}` in the trace. */
  brief = true;

  constructor(trace: string[]) {
    this.trace = trace;
  }

  static key(owner: OwnerId, name: string): string {
    return `${owner ?? "world"}:${name}`;
  }

  define(owner: OwnerId, name: string, fn: StandInFunction): void {
    this.functions.set(StandInScripts.key(owner, name), fn);
  }

  onChunk(
    owner: OwnerId,
    handler: (source: string, chunkName: string) => ScriptOutcome | void,
  ): void {
    this.chunkHandlers.set(owner ?? "world", handler);
  }

  die(): void {
    this.dead = true;
  }

  revive(): void {
    this.dead = false;
  }

  call(owner: OwnerId, name: ByteString, args: readonly LuaValue[]): ScriptOutcome {
    if (this.dead) return { kind: "died", description: "test death" };
    const fn = this.functions.get(StandInScripts.key(owner, name));
    if (!this.quiet.has(name)) {
      const shown = args.map((a) =>
        this.brief && a !== null && typeof a === "object" && !(a instanceof Uint8Array)
          ? "{…}"
          : show(a),
      );
      this.trace.push(`call ${owner ?? "world"} ${name}(${shown.join(", ")})`);
    }
    if (fn === undefined) return { kind: "missing" };
    const result = fn({ owner, name, args });
    if (this.dead) return { kind: "died", description: "test death" };
    if (result === undefined) return { kind: "ok", values: [] };
    if (Array.isArray(result)) return { kind: "ok", values: result };
    return result as ScriptOutcome;
  }

  has(owner: OwnerId, name: ByteString): boolean {
    return this.functions.has(StandInScripts.key(owner, name));
  }

  run(owner: OwnerId, source: ByteString, chunkName: ByteString): ScriptOutcome {
    if (this.dead) return { kind: "died", description: "test death" };
    this.trace.push(`run ${owner ?? "world"} [${chunkName}] ${source}`);
    const handler = this.chunkHandlers.get(owner ?? "world");
    const result = handler?.(source, chunkName);
    if (this.dead) return { kind: "died", description: "test death" };
    return result ?? { kind: "ok", values: [] };
  }

  setGlobal(owner: OwnerId, name: ByteString, value: LuaValue): void {
    this.globals.set(StandInScripts.key(owner, name), value);
  }

  createState(owner: OwnerId): void {
    this.states.add(owner ?? "world");
  }

  closeState(owner: OwnerId): void {
    this.states.delete(owner ?? "world");
  }
}

// ------------------------------------------------------------------ outputs

function sourceName(source: ScriptSource): string {
  const item = `${source.item.type} ${fromBytes(source.item.name)}`;
  return source.plugin === null ? `world ${item}` : `${source.plugin.id} ${item}`;
}

/** Records everything the core sends out, as trace lines. */
export class RecordingOutput implements CoreOutput, StateSaver {
  readonly trace: string[];
  readonly sent: string[] = [];
  readonly batches: (readonly LineChange[])[] = [];
  readonly notices: Notice[] = [];
  /** Each typed line the page was told to forget, in order (kept out of the trace). */
  readonly forgotten: ByteString[] = [];
  /** Each change of the MUD's echo as the core reported it (true: turned off). */
  readonly echoes: boolean[] = [];
  /** Record line changes in the trace. */
  traceLines = true;
  accepting = true;

  constructor(trace: string[]) {
    this.trace = trace;
  }

  lines(changes: readonly LineChange[]): void {
    this.batches.push(changes);
    if (!this.traceLines) return;
    for (const c of changes) {
      if (c.op === "open" || c.op === "finish") {
        this.trace.push(`${c.op} ${c.line.id} ${c.line.kind}: ${fromBytes(c.line.text)}`);
      } else if (c.op === "drop") this.trace.push(`drop ${c.id}`);
      else if (c.op === "delete") this.trace.push(`delete from ${c.from}`);
      else this.trace.push("clear");
    }
  }

  notify(notice: Notice): void {
    this.notices.push(notice);
    if ("source" in notice) this.trace.push(`notice ${notice.notice} ${sourceName(notice.source)}`);
    else this.trace.push(`notice ${notice.notice}`);
  }

  sendToMud(bytes: Uint8Array): boolean {
    const text = fromBytes(bytes);
    this.sent.push(text);
    this.trace.push(`mud ${JSON.stringify(text)}`);
    return this.accepting;
  }

  connect(): void {
    this.trace.push("connect");
  }

  forgetCommand(text: ByteString): void {
    this.forgotten.push(text);
  }

  echoChanged(off: boolean): void {
    this.echoes.push(off);
  }

  /** Each opening and closing of the log file as the core reported it. */
  readonly logChanges: string[] = [];

  logChanged(open: boolean, name: ByteString): void {
    this.logChanges.push(`${open ? "open" : "closed"} ${name}`);
  }

  disconnect(): void {
    this.trace.push("disconnect");
  }

  commandBox(text: ByteString): void {
    this.trace.push(`command box ${text}`);
  }

  statusLine(text: ByteString): void {
    this.trace.push(`status ${text}`);
  }

  notepad(mode: "new" | "append" | "replace", title: ByteString, text: ByteString): void {
    this.trace.push(`notepad ${mode} ${title}: ${JSON.stringify(text)}`);
  }

  sound(file: ByteString): void {
    this.trace.push(`sound ${file}`);
  }

  moduleDied(running: ScriptSource | null, description: string): void {
    this.trace.push(
      `module died (${running === null ? "nothing" : sourceName(running)}): ${description}`,
    );
  }

  moduleRestored(disabled: ScriptSource | null, lastSaved: number | null): void {
    this.trace.push(
      `module restored, disabled ${
        disabled === null ? "nothing" : sourceName(disabled)
      }, saved ${lastSaved}`,
    );
  }

  saveWorld(world: WorldModel): void {
    this.trace.push(`save world ${world.worldId}`);
  }

  savePluginState(world: WorldModel, plugin: PluginModel): void {
    this.trace.push(`save state ${world.worldId}-${plugin.id}`);
  }
}

// ------------------------------------------------------------------ the log file

/**
 * A log writer over files in memory. Each line written (up to a new line)
 * is traced as `log <line>`; opening and closing are not traced. Paths that
 * start with `bad:` cannot be opened; `failWrites` makes writes fail.
 */
export class StandInLogWriter implements LogWriter {
  readonly files = new Map<string, string>();
  readonly #open = new Map<number, { path: string; pending: string }>();
  #next = 1;
  failWrites = false;
  flushes = 0;
  readonly opens: string[] = [];

  readonly trace: string[];

  constructor(trace: string[]) {
    this.trace = trace;
  }

  open(path: string, append: boolean): number | null {
    if (path.startsWith("bad:")) return null;
    this.opens.push(`${path} ${append ? "a+" : "w"}`);
    if (!append || !this.files.has(path)) this.files.set(path, "");
    const handle = this.#next++;
    this.#open.set(handle, { path, pending: "" });
    return handle;
  }

  write(file: number, text: string): boolean {
    const f = this.#open.get(file);
    if (f === undefined || this.failWrites) return false;
    this.files.set(f.path, (this.files.get(f.path) ?? "") + text);
    f.pending += text;
    let nl: number;
    while ((nl = f.pending.indexOf("\n")) !== -1) {
      this.trace.push(`log ${f.pending.slice(0, nl)}`);
      f.pending = f.pending.slice(nl + 1);
    }
    return true;
  }

  flush(file: number): void {
    if (this.#open.has(file)) this.flushes++;
  }

  close(file: number): void {
    this.#open.delete(file);
  }

  /** Handles open now. */
  get openCount(): number {
    return this.#open.size;
  }
}

// ------------------------------------------------------------------ a whole core

export interface PluginSpec {
  readonly id: string;
  readonly name?: string;
  readonly sequence?: number;
  readonly saveState?: boolean;
  /** Fills in items and defines functions before the plugin is committed. */
  readonly setup?: (
    core: CoreForScripts,
    plugin: PluginModel,
    scripts: StandInScripts,
    trace: string[],
  ) => void;
}

export function header(id: string, name: string, sequence = 5000, saveState = false): PluginHeader {
  return {
    id,
    name,
    author: "",
    purpose: "",
    description: "",
    version: 1,
    requires: 0,
    date_written: "",
    date_modified: "",
    sequence,
    save_state: saveState,
    source: `${name}.xml`,
  };
}

export interface Harness {
  readonly core: CoreImpl;
  readonly clock: FakeClock;
  readonly loop: FakeLoop;
  readonly scripts: StandInScripts;
  readonly output: RecordingOutput;
  readonly logWriter: StandInLogWriter;
  /** Every decoder the core made (the connection's, and one per Simulate). */
  readonly decoders: StandInDecoder[];
  readonly regex: RegexEngine;
  readonly trace: string[];
  /** Submits bytes from the MUD and runs the loop. */
  mud(text: string): void;
  /** Submits a typed command (`secret`: the page's line was masked) and runs the loop. */
  type(text: string, secret?: boolean): void;
  /** Takes the trace so far and clears it. */
  take(): string[];
}

export interface HarnessOptions {
  readonly plugins?: readonly PluginSpec[];
  /** Sets up the world (options, items, functions) during loading. */
  readonly world?: (core: CoreForScripts, scripts: StandInScripts, trace: string[]) => void;
  readonly start?: boolean;
  readonly connect?: boolean;
  readonly sliceLines?: number;
  readonly worldId?: string;
  /** Opens a log file (`harness.log`) before anything else. Default true. */
  readonly log?: boolean;
  /** Whether aliases match UTF-8 text in a UTF-8 world (the page's setting); default never. */
  readonly aliasesUtf8?: () => boolean;
}

export function harness(options: HarnessOptions = {}): Harness {
  const trace: string[] = [];
  const clock = new FakeClock();
  const loop = new FakeLoop(clock);
  const scripts = new StandInScripts(trace);
  const output = new RecordingOutput(trace);
  const decoders: StandInDecoder[] = [];
  const logWriter = new StandInLogWriter(trace);
  const regex = vmHost.regex;
  const loader: WorldLoader = {
    loadWorld(core) {
      options.world?.(core, scripts, trace);
      for (const spec of options.plugins ?? []) {
        const plugin = core.beginPlugin(
          header(spec.id, spec.name ?? spec.id, spec.sequence ?? 5000, spec.saveState ?? false),
        );
        if (typeof plugin === "number") throw new Error(`plugin ${spec.id}: ${plugin}`);
        spec.setup?.(core, plugin, scripts, trace);
        core.commitPlugin(spec.id);
      }
    },
    loadWorldScript() {},
    rebuild() {
      trace.push("rebuild");
    },
  };
  const core = createCore({
    clock,
    loop,
    scripts,
    regex,
    createDecoder: (settings, events) => {
      const d = new StandInDecoder(settings, events);
      decoders.push(d);
      return d;
    },
    decoderSettings: DECODER_SETTINGS,
    output,
    saver: output,
    loader,
    worldId: options.worldId ?? "0123456789abcdef01234567",
    logWriter,
    ...(options.sliceLines === undefined ? {} : { sliceLines: options.sliceLines }),
    ...(options.aliasesUtf8 === undefined ? {} : { aliasesUtf8: options.aliasesUtf8 }),
  });
  if (options.log !== false) core.openLog("harness.log", false);
  if (options.start !== false) {
    core.submit({ kind: "start" });
    loop.run();
  }
  if (options.connect !== false) {
    core.submit({ kind: "connected" });
    loop.run();
  }
  return {
    core,
    clock,
    loop,
    scripts,
    output,
    logWriter,
    decoders,
    regex,
    trace,
    mud(text: string) {
      core.submit({ kind: "data", bytes: toBytes(text) });
      loop.run();
    },
    type(text: string, secret?: boolean) {
      core.submit({ kind: "command", text, origin: "typed", ...(secret ? { secret } : {}) });
      loop.run();
    },
    take() {
      return trace.splice(0, trace.length);
    },
  };
}

/** A note style for tests. */
export const PLAIN = { fore: 0xffffff, back: 0, flags: 0 } as const;

/** The text of every buffered line, for buffer assertions. */
export function bufferTexts(core: CoreImpl): string[] {
  const out: string[] = [];
  for (let i = 1; i <= core.buffer.count(); i++) out.push(core.buffer.line(i)?.text ?? "");
  return out;
}

export type { LuaTable };
