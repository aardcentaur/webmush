// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The VM host: `VmHost` (engine/api/vm.ts) over the WebAssembly module built in
// vm/. The only code in the engine that imports or calls the module.
//
// Runs in a worker (the browser) and in Node (the tests). The module's two
// files are imported by a relative address that holds in both: in the
// repository engine/vm-host/host.ts -> vm/dist/webmush-vm.js, and in the
// browser build dist/web/engine/vm-host/host.js -> dist/web/vm/dist/
// webmush-vm.js, where `make build` copies the module (tools/build/
// strip-types.mjs). Emscripten's glue finds webmush-vm.wasm beside itself.

import createWebmushVM from "../../vm/dist/webmush-vm.js";
import type { RegexEngine } from "../api/regex.ts";
import type { WorldBindingSpec } from "../api/world.ts";
import type {
  ImageResult,
  LoadVmHost,
  LuaString,
  LuaValue,
  MetaphoneKeys,
  ScaledBlend,
  SqliteCalls,
  VmCallInProgress,
  VmCallResult,
  VmDeathReport,
  VmHost,
  VmHostOptions,
  VmLimits,
  VmLookup,
  VmMemory,
  VmOperation,
  VmResult,
  VmState,
} from "../api/vm.ts";
import { decodeResult, decodeRunResult, decodeValues, encodeCall } from "./encoding.ts";
import { detectEngine, ownUserAgent } from "./engine.ts";
import { VmDeadError, VmReentryRefusedError } from "./errors.ts";
import { StoreBridge } from "./files.ts";
import { LIMITS } from "./limits.ts";
import {
  KNOWN_VERSIONS,
  type WebmushVmFactory,
  type WebmushVmImports,
  type WebmushVmModule,
} from "./module.ts";
import { ModuleRegexEngine } from "./regex.ts";
import { ModuleSqlite } from "./sqlite.ts";
import { STARTUP_CHUNK_NAME, STARTUP_SOURCE } from "./startup.ts";
import { requestStopOn, STOP_SIGNAL_BYTES, type StopDetail, StopSignal } from "./stop.ts";
import { packWorldTable, type WorldAttachment, WorldBridge } from "./world.ts";

export { VmDeadError, VmReentryRefusedError };

/** Options for tests only. Not part of `VmHostOptions`: the engine never
 * passes them. */
export interface VmHostTestOptions {
  /**
   * Limits in place of the table's. Refused unless the module is the test
   * build (vm/build/probe), so that the production module always runs with
   * the table's limits; a forced death is tested only with the test build's
   * limits switched off.
   */
  readonly limitsOverride?: {
    readonly luaNesting?: number;
    readonly parserNesting?: number;
    readonly sqliteExpressionDepth?: number;
    readonly sqliteCallbackWeight?: number;
    /** Above 200 only on the test build, which accepts it. */
    readonly lpegCaptureNesting?: number;
    /** Nested re-entries allowed across all states (the host's own cap). */
    readonly reentryCap?: number;
  };
  /**
   * The test build's `_webmush.host(n)`: a C function calling back into the
   * host, standing in for a world function in the re-entry tests. Runs
   * inside `host.fromLua(thread, ...)`. Return >= 0 to return
   * that number to Lua, -1 to fail with "C stack overflow".
   */
  readonly testHost?: (thread: number, n: number, host: HostImpl) => number;
  /** Sees the raw module before any state exists (tests that need to drive
   * the module directly, such as exhausting its memory). */
  readonly onModule?: (module: WebmushVmModule) => void;
}

interface StateRecord {
  readonly handle: VmState;
  readonly L: number;
  open: boolean;
}

interface Entry {
  readonly call: VmCallInProgress;
  readonly L: number;
}

const STDERR_LINES = 20;

/** eUnableToLoadImage, MUSHclient's error code for an image it could not load. */
const UNABLE_TO_LOAD_IMAGE = 30067;

/** The longest one `socket.sleep` waits unless `VmHostOptions.maxSleepMs` says otherwise. */
export const DEFAULT_MAX_SLEEP_MS = 10_000;

/** How long one wait lasts between looks at the stop signal. */
const SLEEP_SLICE_MS = 10;

/**
 * Waits `ms` milliseconds, or until `stopped()` says a stop was asked for.
 * It sleeps with `Atomics.wait` on a private cell nobody wakes; without
 * shared memory, or where `Atomics.wait` is refused, it watches the clock.
 */
function sleepUntil(ms: number, stopped: () => boolean): void {
  const end = performance.now() + ms;
  let cell: Int32Array | null = null;
  try {
    if (typeof SharedArrayBuffer === "function") cell = new Int32Array(new SharedArrayBuffer(4));
  } catch {
    cell = null;
  }
  for (;;) {
    if (stopped()) return;
    const left = end - performance.now();
    if (!(left > 0)) return;
    if (cell !== null) {
      try {
        Atomics.wait(cell, 0, 0, Math.min(left, SLEEP_SLICE_MS));
      } catch {
        cell = null;
      }
    }
  }
}

function isBytes(v: unknown): v is Uint8Array {
  return v instanceof Uint8Array;
}

function describe(e: unknown): string {
  if (e instanceof Error) return `${e.name || e.constructor.name}: ${e.message}`;
  if (e !== null && typeof e === "object") {
    const ctor = (e as { constructor?: { name?: unknown } }).constructor?.name;
    return `${typeof ctor === "string" && ctor ? ctor : "object"} (no message)`;
  }
  return String(e);
}

/** The implementation of `VmHost`. Created by `loadVmHost`. */
export class HostImpl implements VmHost {
  #world: WorldBridge | null = null;
  #statesMade = false;
  readonly #M: WebmushVmModule;
  readonly #limits: VmLimits;
  readonly #stop: StopSignal;
  readonly #stopSignal: SharedArrayBuffer | null;
  readonly #options: VmHostOptions;
  readonly #stderr: string[];
  readonly #records = new WeakMap<VmState, StateRecord>();
  readonly #byL = new Map<number, StateRecord>();
  readonly #entries: Entry[] = [];
  #active: number | null = null;
  #death: VmDeathReport | null = null;
  #nextId = 1;
  #openError: Uint8Array | null = null;
  #files: StoreBridge | null = null;
  #regex: ModuleRegexEngine | null = null;
  #sqlite: ModuleSqlite | null = null;

  /** @internal use loadVmHost */
  constructor(
    M: WebmushVmModule,
    limits: VmLimits,
    stop: StopSignal,
    stopSignal: SharedArrayBuffer | null,
    options: VmHostOptions,
    stderr: string[],
  ) {
    this.#M = M;
    this.#limits = limits;
    this.#stop = stop;
    this.#stopSignal = stopSignal;
    this.#options = options;
    this.#stderr = stderr;
  }

  get limits(): VmLimits {
    return this.#limits;
  }
  get stopSignal(): SharedArrayBuffer | null {
    return this.#stopSignal;
  }
  get death(): VmDeathReport | null {
    return this.#death;
  }

  get regex(): RegexEngine {
    if (this.#regex === null) {
      const call: VmCallInProgress = Object.freeze({ state: null, operation: "regex", name: null });
      this.#regex = new ModuleRegexEngine(this.#M, (fn) => this.#invoke(call, fn));
    }
    return this.#regex;
  }

  get sqlite(): SqliteCalls {
    return this.sqliteService;
  }

  /** @internal the same, with the count of handles held (tests) */
  get sqliteService(): ModuleSqlite {
    if (this.#sqlite === null) {
      const call: VmCallInProgress = Object.freeze({
        state: null,
        operation: "sqlite",
        name: null,
      });
      this.#sqlite = new ModuleSqlite(this.#M, (fn) => this.#invoke(call, fn));
    }
    return this.#sqlite;
  }

  /** @internal the store bridge, made by loadVmHostWith before any state */
  attachFiles(bridge: StoreBridge): void {
    this.#files = bridge;
  }

  /** @internal Module.vmStore */
  onStore(op: number, a: number, b: number, c: number, d: number): number {
    const files = this.#files;
    return files === null ? -5 : files.call(op, a, b, c, d);
  }

  get openFiles(): number {
    return this.#files?.openHandles ?? 0;
  }

  // ------------------------------------------------------------ the module

  #alive(): void {
    if (this.#death !== null) throw new VmDeadError(this.#death);
  }

  /** Calls into the module. Any exception out of it that is not already a
   * death marks the instance dead: once the browser's stack or memory has
   * run out inside the module, nothing in it can be trusted. */
  #invoke<T>(call: VmCallInProgress, fn: () => T): T {
    this.#alive();
    try {
      return fn();
    } catch (e) {
      if (e instanceof VmDeadError) throw e;
      throw this.#die(e, call);
    }
  }

  #die(error: unknown, call: VmCallInProgress): VmDeadError {
    const nesting = this.#entries.map((e) => e.call);
    if (nesting[nesting.length - 1] !== call) nesting.push(call);
    const report: VmDeathReport = Object.freeze({
      state: call.state,
      call,
      nesting: Object.freeze(nesting),
      error,
      description: describe(error),
      stderr: Object.freeze([...this.#stderr]),
    });
    this.#death = report;
    try {
      this.#files?.closeAll();
    } catch (e) {
      this.#handlerError(e);
    }
    try {
      this.#options.onDeath?.(report);
    } catch (e) {
      this.#handlerError(e);
    }
    return new VmDeadError(report);
  }

  /** @internal an exception a callback cannot let through the module */
  reportHandlerError(e: unknown): void {
    this.#handlerError(e);
  }

  #handlerError(e: unknown): void {
    const h = this.#options.onHandlerError;
    if (h) {
      try {
        h(e);
        return;
      } catch (e2) {
        e = e2;
      }
    }
    queueMicrotask(() => {
      throw e;
    });
  }

  /** Runs a host callback that the module called (with `thread`, the Lua
   * thread running at that moment). Exceptions never go back through the
   * module, except a death, which must unwind every frame of the dead
   * instance. */
  #callback<T>(thread: number, fallback: T, fn: () => T): T {
    const saved = this.#active;
    this.#active = thread;
    try {
      return fn();
    } catch (e) {
      if (e instanceof VmDeadError) throw e;
      this.#handlerError(e);
      return fallback;
    } finally {
      this.#active = saved;
    }
  }

  /**
   * For code in engine/vm-host that the module calls while Lua runs in
   * `thread` (the binding of world functions; the test build's
   * `_webmush.host`): marks `thread` as the running thread, so that a call
   * back into Lua made by `fn` is charged to it as a re-entry.
   */
  fromLua<T>(thread: number, fn: () => T): T {
    const saved = this.#active;
    this.#active = thread;
    try {
      return fn();
    } finally {
      this.#active = saved;
    }
  }

  /** @internal callbacks from the module */
  onLuaOutput(L: number, ptr: number, len: number): void {
    const line = this.#M.HEAPU8.slice(ptr, ptr + len);
    const top = this.#entries[this.#entries.length - 1];
    const state = (top && top.call.state) ?? this.#byL.get(L)?.handle;
    const out = this.#options.onOutput;
    if (!state || !out) return;
    this.#callback(L, undefined, () => out(state, line));
  }
  onLuaError(_L: number, ptr: number, len: number): void {
    this.#openError = this.#M.HEAPU8.slice(ptr, ptr + len);
  }
  onTestHost(L: number, n: number, hook: NonNullable<VmHostTestOptions["testHost"]>): number {
    return this.#callback(L, -2, () => hook(L, n, this));
  }

  /**
   * Binds the world functions (engine/vm-host/world.ts,
   * `attachWorldFunctions`). Before the first state only, once.
   */
  attachWorld(spec: WorldBindingSpec): WorldAttachment {
    this.#alive();
    if (this.#world !== null) throw new Error("world functions are already bound to this host");
    if (this.#statesMade) throw new Error("world functions must be bound before the first state");
    const table = packWorldTable(spec.functions, spec.globals);
    const call: VmCallInProgress = Object.freeze({
      state: null,
      operation: "createState",
      name: null,
    });
    const rc = this.#invoke(call, () => {
      const p = this.#put(table);
      if (p === 0) return -3;
      const r = this.#M._vm_world_load(p, table.length);
      this.#M._free(p);
      return r;
    });
    if (rc !== 0) throw new Error(`the VM module refused the world-function table (${rc})`);
    const bridge = new WorldBridge(this.#M, spec);
    this.#world = bridge;
    return {
      get nameConversions() {
        return bridge.nameConversions;
      },
    };
  }

  /** @internal Module.vmWorldCall: a world function called in thread `L`. */
  onWorldCall(L: number, main: number, index: number, buf: number): number {
    const world = this.#world;
    const rec = this.#byL.get(main);
    if (world === null || rec === undefined) return -1;
    const saved = this.#active;
    this.#active = L;
    try {
      return world.call(rec.handle, main, index, buf);
    } catch (e) {
      if (e instanceof VmDeadError) throw e;
      // a fault in the binding itself (the dispatch contains the
      // implementations' own): never let it through the module
      this.#handlerError(e);
      try {
        return world.raise(`internal error in ${world.displayName(index)}`);
      } catch {
        return -1; // the module raises "no host for world functions"
      }
    } finally {
      this.#active = saved;
    }
  }

  // ----------------------------------------------------------------- entries

  #record(state: VmState): StateRecord {
    const rec = this.#records.get(state);
    if (!rec) throw new TypeError("not a state of this host");
    if (!rec.open) throw new Error(`state ${state.id} (${state.owner}) is closed`);
    return rec;
  }

  /**
   * One entry from TypeScript into Lua (run, call, has). An entry made while
   * another is in progress is a re-entry: refused beyond the cap of nested
   * re-entries across all states, and otherwise run no lower on the nesting
   * scale than the thread that made it (see `#raise`).
   */
  #enter<T>(rec: StateRecord, operation: VmOperation, name: LuaString, body: (L: number) => T): T {
    this.#alive();
    const call: VmCallInProgress = Object.freeze({ state: rec.handle, operation, name });
    let raised = 0;
    const top = this.#entries[this.#entries.length - 1];
    if (top) {
      if (this.#entries.length > this.#limits.reentryCap) throw new VmReentryRefusedError();
      const caller = this.#active ?? top.L;
      raised = this.#invoke(call, () => this.#raise(caller, rec.L));
      if (raised < 0) throw new VmReentryRefusedError();
    }
    this.#entries.push({ call, L: rec.L });
    const saved = this.#active;
    this.#active = null;
    try {
      return this.#invoke(call, () => body(rec.L));
    } finally {
      this.#entries.pop();
      this.#active = saved;
      if (raised > 0 && this.#death === null) {
        const levels = raised;
        this.#invoke(call, () => this.#M._vm_uncharge(rec.L, levels + 1));
      }
    }
  }

  /**
   * The browser's stack is one stack, whichever Lua thread or state is
   * running on it, so the nesting limit is one budget for all of them. A
   * call back into Lua runs on `target` (the main thread of the state
   * entered), whose own count may be far lower than the count of `caller`,
   * the thread whose world function (or print handler) is calling back: a
   * coroutine, or another state. Before the call, `target` is raised to
   * the caller's count plus the re-entry weight, less the one level the call
   * itself adds, so the nested call starts at caller + weight. Refused
   * (-1) when that would reach the limit; otherwise returns the levels
   * raised (0 when `target` is already that high), which the caller removes
   * afterwards with `_vm_uncharge(target, raised + 1)`. The raise is made
   * with the module's charging (`vm_charge` of raised + 1 charges `raised`
   * levels, each checked against the limit).
   */
  #raise(caller: number, target: number): number {
    const M = this.#M;
    const weight = this.#limits.reentryWeight;
    const from = M._vm_nesting(caller);
    if (from + weight >= this.#limits.luaNesting) return -1;
    const levels = from + weight - 1 - M._vm_nesting(target);
    if (levels <= 0) return 0;
    return M._vm_charge(target, levels + 1) < 0 ? -1 : levels;
  }

  /** Copies bytes into the module's memory; 0 if it has no room. */
  #put(bytes: Uint8Array, extra = 0): number {
    const p = this.#M._malloc(bytes.length + extra || 1);
    if (p !== 0) this.#M.HEAPU8.set(bytes, p);
    return p;
  }

  #result(): Uint8Array {
    const M = this.#M;
    const p = M._vm_result_ptr();
    return M.HEAPU8.slice(p, p + M._vm_result_len());
  }

  // ------------------------------------------------------------------ VmHost

  createState(owner: string, options?: { readonly plain?: boolean }): VmState {
    const call: VmCallInProgress = Object.freeze({
      state: null,
      operation: "createState",
      name: null,
    });
    this.#openError = null;
    this.#statesMade = true;
    const plain = options?.plain === true;
    const L = this.#invoke(call, () => (plain ? this.#M._vm_new_plain() : this.#M._vm_new()));
    if (L === 0) {
      throw new Error("the VM could not create a Lua state", { cause: this.#openError });
    }
    const handle: VmState = Object.freeze({ owner: String(owner), id: this.#nextId++ });
    const rec: StateRecord = { handle, L, open: true };
    this.#records.set(handle, rec);
    this.#byL.set(L, rec);
    let result: VmResult;
    try {
      result = this.run(handle, STARTUP_SOURCE, STARTUP_CHUNK_NAME);
    } catch (e) {
      if (!(e instanceof VmDeadError)) this.closeState(handle);
      throw e;
    }
    if (result.kind !== "ok") {
      this.closeState(handle);
      throw new Error(`the start-up script failed (${result.kind})`, { cause: result });
    }
    return handle;
  }

  closeState(state: VmState): void {
    this.#alive();
    const rec = this.#records.get(state);
    if (!rec) throw new TypeError("not a state of this host");
    if (!rec.open) return;
    if (this.running(state)) {
      throw new Error(`state ${state.id} (${state.owner}) is running and cannot be closed`);
    }
    const call: VmCallInProgress = Object.freeze({ state, operation: "closeState", name: null });
    this.#invoke(call, () => this.#M._vm_close(rec.L));
    rec.open = false;
    this.#byL.delete(rec.L);
    this.#world?.forget(rec.L);
  }

  running(state: VmState): boolean {
    const rec = this.#records.get(state);
    return rec !== undefined && this.#entries.some((e) => e.L === rec.L);
  }

  run(state: VmState, source: LuaString, chunkName: LuaString): VmResult {
    return this.#runChunk(state, source, chunkName, false);
  }

  runSetup(state: VmState, source: LuaString, chunkName: LuaString): VmResult {
    return this.#runChunk(state, source, chunkName, true);
  }

  #runChunk(state: VmState, source: LuaString, chunkName: LuaString, setup: boolean): VmResult {
    const rec = this.#record(state);
    if (!isBytes(source) || !isBytes(chunkName)) {
      throw new TypeError("source and chunk name must be bytes (Uint8Array)");
    }
    const zero = chunkName.indexOf(0);
    const name = zero < 0 ? chunkName : chunkName.subarray(0, zero);
    const bytes = this.#enter(rec, "run", chunkName, (L) => {
      const M = this.#M;
      const p = M._malloc(source.length + name.length + 1);
      if (p === 0) return null;
      M.HEAPU8.set(source, p);
      M.HEAPU8.set(name, p + source.length);
      M.HEAPU8[p + source.length + name.length] = 0;
      if (setup) M._vm_run_setup(L, p, source.length, p + source.length);
      else M._vm_run(L, p, source.length, p + source.length);
      M._free(p);
      return this.#result();
    });
    return bytes === null ? { kind: "memory" } : decodeRunResult(bytes);
  }

  call(state: VmState, functionName: LuaString, args: readonly LuaValue[] = []): VmCallResult {
    const rec = this.#record(state);
    if (!isBytes(functionName)) throw new TypeError("the function name must be bytes");
    const buf = encodeCall(functionName, args);
    const bytes = this.#enter(rec, "call", functionName, (L) => {
      const p = this.#put(buf);
      if (p === 0) return null;
      this.#M._vm_call(L, p, buf.length);
      this.#M._free(p);
      return this.#result();
    });
    return bytes === null ? { kind: "memory" } : decodeResult(bytes);
  }

  has(state: VmState, functionName: LuaString): boolean {
    const rec = this.#record(state);
    if (!isBytes(functionName)) throw new TypeError("the function name must be bytes");
    return this.#enter(rec, "has", functionName, (L) => {
      const p = this.#put(functionName);
      if (p === 0) return false;
      const found = this.#M._vm_has(L, p, functionName.length);
      this.#M._free(p);
      return found === 1;
    });
  }

  lookup(state: VmState, functionName: LuaString): VmLookup {
    const rec = this.#record(state);
    if (!isBytes(functionName)) throw new TypeError("the function name must be bytes");
    return this.#enter(rec, "has", functionName, (L): VmLookup => {
      const p = this.#put(functionName);
      if (p === 0) return { kind: "missing" };
      const found = this.#M._vm_lookup(L, p, functionName.length);
      this.#M._free(p);
      if (found === 1) return { kind: "found" };
      if (found !== 2) return { kind: "missing" };
      const [message] = decodeValues(this.#result());
      return { kind: "error", message: message instanceof Uint8Array ? message : null };
    });
  }

  requestStop(disable = false): void {
    this.#alive();
    requestStopOn(this.#stop.i32, disable);
  }

  stopDetail(): StopDetail | null {
    return this.#stop.requested();
  }

  memory(): VmMemory {
    const call: VmCallInProgress = Object.freeze({ state: null, operation: "memory", name: null });
    return this.#invoke(call, () => {
      const states: { state: VmState; bytes: number }[] = [];
      for (const rec of this.#byL.values()) {
        states.push({ state: rec.handle, bytes: this.#M._vm_state_bytes(rec.L) });
      }
      return { moduleBytes: this.#M.HEAPU8.buffer.byteLength, states };
    });
  }

  decodeImage(image: Uint8Array, swapAlpha: boolean): ImageResult {
    if (!isBytes(image)) throw new TypeError("an image must be bytes (Uint8Array)");
    const call: VmCallInProgress = Object.freeze({
      state: null,
      operation: "decodeImage",
      name: null,
    });
    const [rc, b] = this.#invoke(call, () => {
      const p = this.#put(image);
      if (p === 0) return [UNABLE_TO_LOAD_IMAGE, null] as const;
      const rc = this.#M._vm_image_decode(p, image.length, swapAlpha ? 1 : 0);
      this.#M._free(p);
      return [rc, rc === 0 ? this.#result() : null] as const;
    });
    if (b === null) return { ok: false, code: rc };
    const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const colors = view.getUint32(16, true);
    return {
      ok: true,
      width: view.getUint32(0, true),
      height: view.getUint32(4, true),
      depth: view.getUint32(8, true),
      stride: view.getUint32(12, true),
      palette: b.subarray(20, 20 + colors * 4),
      pixels: b.subarray(20 + colors * 4),
    };
  }

  metaphone(word: LuaString, length: number): MetaphoneKeys {
    if (!isBytes(word)) throw new TypeError("a word must be bytes (Uint8Array)");
    const call: VmCallInProgress = Object.freeze({
      state: null,
      operation: "metaphone",
      name: null,
    });
    const [rc, b] = this.#invoke(call, () => {
      const p = this.#put(word, 1);
      if (p === 0) return [-1, null] as const;
      this.#M.HEAPU8[p + word.length] = 0;
      const rc = this.#M._vm_metaphone(p, length);
      this.#M._free(p);
      return [rc, rc < 0 ? null : this.#result()] as const;
    });
    if (b === null) throw new Error("the VM module has no memory for a word's keys");
    const first = b.indexOf(0);
    const second = b.indexOf(0, first + 1);
    return {
      joined: b.slice(0, first),
      primary: b.slice(first + 1, second),
      secondary: rc === 1 ? b.slice(second + 1, -1) : null,
    };
  }

  blendScaled(blend: ScaledBlend): boolean {
    const { image, imageWidth, alpha, target, targetStride, width, height } = blend;
    const imageHeight = imageWidth > 0 ? image.length / imageWidth : 0;
    const whole = (...numbers: number[]): boolean => numbers.every((n) => Number.isInteger(n));
    const inside = (start: number, size: number, limit: number): boolean =>
      whole(start, size, limit) && start >= 0 && size > 0 && start + size <= limit;
    if (
      !(image instanceof Uint32Array) ||
      !(target instanceof Uint32Array) ||
      !(alpha === null || (alpha instanceof Uint8Array && alpha.length === image.length)) ||
      !whole(imageWidth, imageHeight, targetStride) ||
      targetStride <= 0 ||
      !inside(blend.sourceLeft, blend.sourceWidth, imageWidth) ||
      !inside(blend.sourceTop, blend.sourceHeight, imageHeight) ||
      !inside(blend.offsetX, width, blend.scaledWidth) ||
      !inside(blend.offsetY, height, blend.scaledHeight) ||
      blend.scaledWidth > 0x7fffffff ||
      blend.scaledHeight > 0x7fffffff ||
      !inside(blend.targetLeft, width, targetStride) ||
      !inside(blend.targetTop, height, target.length / targetStride) ||
      !(blend.opacity >= 0 && blend.opacity <= 1)
    ) {
      throw new RangeError("a scaled blend's rectangles must fit its image and its target");
    }
    const call: VmCallInProgress = Object.freeze({
      state: null,
      operation: "blendScaled",
      name: null,
    });
    return this.#invoke(call, () => {
      const M = this.#M;
      const source = M._malloc(image.length * 4);
      const drawn = source === 0 ? 0 : M._malloc(width * height * 4);
      if (drawn === 0) {
        if (source !== 0) M._free(source);
        return false;
      }
      // The module's memory as words: both blocks are aligned for them. The
      // view is made after the allocations, which can move the memory.
      let words = new Uint32Array(M.HEAPU8.buffer);
      const s = source >>> 2,
        d = drawn >>> 2;
      if (alpha === null) words.set(image, s);
      else {
        for (let i = 0; i < image.length; i++) {
          words[s + i] = ((image[i] as number) & 0xffffff) | ((alpha[i] as number) << 24);
        }
      }
      const first = blend.targetTop * targetStride + blend.targetLeft;
      for (let y = 0; y < height; y++) {
        const row = first + y * targetStride;
        words.set(target.subarray(row, row + width), d + y * width);
      }
      const rc = M._vm_alpha_blend_scaled(
        source,
        imageWidth,
        imageHeight,
        alpha === null ? 1 : 0,
        drawn,
        blend.sourceLeft,
        blend.sourceTop,
        blend.sourceWidth,
        blend.sourceHeight,
        blend.scaledWidth,
        blend.scaledHeight,
        blend.offsetX,
        blend.offsetY,
        width,
        height,
        blend.opacity,
      );
      if (rc === 0) {
        words = new Uint32Array(M.HEAPU8.buffer); // the call can move the memory too
        for (let y = 0; y < height; y++) {
          const from = d + y * width;
          target.set(words.subarray(from, from + width), first + y * targetStride);
        }
      }
      M._free(drawn);
      M._free(source);
      return rc === 0;
    });
  }

  blendPixels(
    blend: Uint8Array,
    base: Uint8Array,
    perLine: number,
    mode: number,
    opacity: number,
  ): boolean {
    const height = base.length / perLine;
    if (perLine <= 0 || !Number.isInteger(height) || blend.length !== base.length) {
      throw new RangeError("a blend's buffers must be the same whole number of rows");
    }
    const call: VmCallInProgress = Object.freeze({
      state: null,
      operation: "blendPixels",
      name: null,
    });
    return this.#invoke(call, () => {
      const M = this.#M;
      const a = this.#put(blend);
      const b = a === 0 ? 0 : this.#put(base);
      const rc = b === 0 ? 1 : M._vm_blend(a, b, height, perLine, mode, opacity);
      if (rc === 0) base.set(M.HEAPU8.subarray(b, b + base.length));
      M._free(b);
      M._free(a);
      return rc === 0;
    });
  }

  adjustColour(color: number, method: number): number {
    const call: VmCallInProgress = Object.freeze({
      state: null,
      operation: "adjustColour",
      name: null,
    });
    return this.#invoke(call, () => this.#M._vm_adjust_colour(color, method));
  }
}

/** Loads a fresh module instance and its host. A dead instance is never
 * reused; after a death, call this again. */
export const loadVmHost = (options: VmHostOptions = {}): Promise<HostImpl> =>
  loadVmHostWith(createWebmushVM as WebmushVmFactory, options);
const _loader: LoadVmHost = loadVmHost;
void _loader;

/**
 * `loadVmHost` with a given module factory and test options. The engine
 * uses `loadVmHost`; tests use this to load the test build or a module with
 * a different version.
 */
export async function loadVmHostWith(
  factory: WebmushVmFactory,
  options: VmHostOptions = {},
  test: VmHostTestOptions = {},
): Promise<HostImpl> {
  const ua = options.userAgent ?? ownUserAgent();
  const engine = detectEngine(ua);
  const row = LIMITS[engine.column];

  let stopSignal: SharedArrayBuffer | null = options.stopSignal ?? null;
  if (stopSignal === null && typeof SharedArrayBuffer === "function") {
    stopSignal = new SharedArrayBuffer(STOP_SIGNAL_BYTES);
  }
  const stop = new StopSignal(stopSignal ?? new ArrayBuffer(STOP_SIGNAL_BYTES));

  const stderr: string[] = [];
  let host: HostImpl | null = null;
  const imports: WebmushVmImports = {
    print: () => {},
    printErr: (text) => {
      stderr.push(text);
      if (stderr.length > STDERR_LINES) stderr.shift();
    },
    onLuaOutput: (L, p, n) => host?.onLuaOutput(L, p, n),
    onLuaError: (L, p, n) => host?.onLuaError(L, p, n),
    bridgeRunBegin: () => stop.begin(),
    bridgeRunEnd: () => stop.end(),
    bridgePollStop: () => stop.poll(),
    bridgeSleep: (ms) => {
      const limit = options.maxSleepMs ?? DEFAULT_MAX_SLEEP_MS;
      sleepUntil(Math.min(ms, limit), () => stop.poll() === 1);
      return 1;
    },
  };
  const hook = test.testHost;
  imports.vmWorldCall = (L, main, index, buf) =>
    host ? host.onWorldCall(L, main, index, buf) : -1;
  if (hook) imports.vmTestHost = (L, n) => (host ? host.onTestHost(L, n, hook) : -2);
  imports.vmStore = (op, a, b, c, d) => (host ? host.onStore(op, a, b, c, d) : -5);

  const M = (await factory(imports)) as WebmushVmModule;

  const version = typeof M._vm_version === "function" ? M._vm_version() : null;
  if (version === null || !KNOWN_VERSIONS.includes(version)) {
    throw new Error(
      `the VM module implements interface version ${version ?? "(none)"}; ` +
        `this host knows ${KNOWN_VERSIONS.join(", ")}`,
    );
  }

  const o = test.limitsOverride;
  if (o && typeof M._vm_probe_area !== "function") {
    throw new Error("limits can be overridden only in the test build");
  }
  const lua = o?.luaNesting ?? row.luaNesting;
  const parser = o?.parserNesting ?? row.parserNesting;
  const sqlite = o?.sqliteExpressionDepth ?? row.sqliteExpressionDepth;
  const weight = o?.sqliteCallbackWeight ?? row.sqliteCallbackWeight;
  const lpeg = o?.lpegCaptureNesting ?? row.lpegCaptureNesting;
  if (M._vm_set_depth_limits(lua, parser, sqlite, weight) !== 0) {
    throw new Error("the VM module refused its limits");
  }
  const lpegRc = M._vm_set_lpeg_limit(lpeg);
  if (lpegRc !== 0) {
    throw new Error(`the VM module refused the lpeg capture nesting limit ${lpeg} (${lpegRc})`);
  }
  const set = [
    M._webmush_get_maxccalls(),
    M._webmush_get_parselimit(),
    M._webmush_get_sqlite_exprdepth(),
    M._webmush_get_cbweight(),
    M._webmush_get_lpeg_maxreclevel(),
  ];
  if (!o && set.join() !== [lua, parser, sqlite, weight, lpeg].join()) {
    throw new Error(`the VM module holds limits ${set.join(", ")}, not the table's`);
  }
  const limits: VmLimits = Object.freeze({
    column: engine.column,
    detected: engine.detected,
    luaNesting: set[0] as number,
    parserNesting: set[1] as number,
    sqliteExpressionDepth: set[2] as number,
    sqliteCallbackWeight: set[3] as number,
    lpegCaptureNesting: set[4] as number,
    reentryWeight: row.reentryWeight,
    reentryCap: o?.reentryCap ?? row.reentryCap,
  });

  const storage = options.storage;
  if (storage !== undefined && M._vm_storage_attach() !== 0) {
    throw new Error("the VM module refused the store");
  }

  test.onModule?.(M);
  const made = new HostImpl(M, limits, stop, stopSignal, options, stderr);
  if (storage !== undefined) {
    made.attachFiles(new StoreBridge(M, storage, (e) => made.reportHandlerError(e)));
  }
  host = made;
  return host;
}
