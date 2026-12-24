// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The Lua virtual machine as the rest of the engine sees it. Types only; the
// implementation is
// engine/vm-host, created once by the engine's start-up file and handed to
// the folders that need it.
//
// In one paragraph: the engine runs Lua 5.1 and MUSHclient's C libraries in
// one WebAssembly module instance. It holds many Lua states (one for the
// world's own script, one per plugin), all sharing the instance's depth
// limits. TypeScript runs source in a state (`run`), calls a global function
// by name (`call`, `has`), and gets back exactly one outcome per run. Values
// cross as plain data; every Lua string crosses as bytes, never as decoded
// text. If the browser's own stack or memory runs out inside the module, the
// instance is dead: every later call throws, a report goes to the handler,
// and a new instance has to be loaded. The MUD connection lives in
// TypeScript and survives that.

import type { RegexEngine } from "./regex.ts";
import type { Storage } from "./storage.ts";

/**
 * A Lua string: its bytes, exactly. Lua strings are not text: MUSHclient
 * worlds are mostly Windows-1252, sometimes UTF-8, and scripts handle binary
 * data. Decoding for display is the caller's job, with the world's setting;
 * the host never decodes.
 */
export type LuaString = Uint8Array;

/**
 * A value that crosses between TypeScript and Lua.
 *
 * | Lua            | TypeScript                                   |
 * |----------------|----------------------------------------------|
 * | nil            | `null`                                       |
 * | boolean        | `boolean`                                    |
 * | number         | `number` (a double; NaN, infinities and -0 cross unchanged) |
 * | string         | `Uint8Array` (`LuaString`)                   |
 * | table          | `LuaTable`                                   |
 * | anything else  | `LuaPlaceholder` (Lua to TypeScript only)    |
 *
 * Every value crosses by copy. A table that holds itself comes back with a
 * placeholder where the cycle closes; a table nested deeper than 100 levels
 * comes back with a placeholder at that depth.
 */
export type LuaValue = null | boolean | number | LuaString | LuaTable | LuaPlaceholder;

/**
 * A Lua table as two parts.
 *
 * - `array`: the values at keys 1, 2, ..., n, where n is the length of the
 *   longest run of non-nil values starting at key 1. So `array` never holds
 *   `null` in a table that came from Lua.
 * - `keyed`: every other key and value, as pairs, in Lua's `next` order
 *   (which is unspecified). Keys may be any value: numbers that are not in
 *   the array part, strings, booleans, tables (by copy), placeholders.
 *
 * Going into Lua: `array[i]` is stored at key i + 1 (a `null` leaves a
 * hole), then each pair of `keyed` in order (a later pair with an equal key
 * wins). A key may not be `null` or NaN.
 *
 * Tables are read raw: no metamethod runs while a table is copied, and
 * metatables do not cross.
 */
export interface LuaTable {
  readonly kind: "table";
  readonly array: readonly LuaValue[];
  readonly keyed: readonly (readonly [LuaValue, LuaValue])[];
}

/**
 * What a Lua value that cannot cross was. Functions, userdata, light
 * userdata and coroutines (threads) do not cross; neither do the closing
 * link of a table cycle (`cycle`) and a table nested deeper than 100
 * levels (`deep`).
 */
export type LuaPlaceholderKind =
  "function" | "userdata" | "lightuserdata" | "thread" | "cycle" | "deep";

/**
 * Stands where a Lua value that cannot cross was. It comes back from Lua
 * only: passing one into Lua is refused with a `TypeError` before anything
 * runs.
 */
export interface LuaPlaceholder {
  readonly kind: "placeholder";
  readonly what: LuaPlaceholderKind;
}

/**
 * A Lua state, as created by `VmHost.createState`. An opaque handle: it
 * belongs to the `VmHost` that made it and is valid until `closeState` (or
 * until that host dies).
 */
export interface VmState {
  /** The caller's label for whose state this is, as given to `createState`:
   * for example the world, or a plugin's ID. Used in death reports. */
  readonly owner: string;
  /** Unique within its host, counting from 1, in order of creation. */
  readonly id: number;
}

/**
 * How a `run` or `call` ended. Exactly one of these per run.
 *
 * - `ok`: finished; `values` are what the chunk or function returned.
 * - `error`: a Lua error reached the top. `message` is the error value: a
 *   string error as it was (with the position Lua added, if any); any other
 *   error value as its `__tostring` result or as
 *   `(error object is a <type> value)`. `traceback` is Lua's
 *   `debug.traceback` text (starting "stack traceback:") when the error
 *   value was a string, else `null`.
 * - `syntax`: the source did not compile; `message` says why.
 * - `memory`: Lua could not allocate. The state is still usable.
 * - `handler`: an error occurred inside the error handler (Lua's
 *   "error in error handling").
 * - `stopped`: the stop check ended the run (`VmHost.requestStop`). Taken
 *   from the module's own flag, never from a message: a stop that a script
 *   catches with `pcall`, `xpcall` or a coroutine is raised again at the next
 *   check, and the run is still `stopped`.
 *
 * A dead module is not an outcome: it is a thrown `VmDeadError`.
 */
export type VmResult =
  | { readonly kind: "ok"; readonly values: readonly LuaValue[] }
  | {
      readonly kind: "error";
      readonly message: LuaString;
      readonly traceback: LuaString | null;
    }
  | { readonly kind: "syntax"; readonly message: LuaString }
  | { readonly kind: "memory" }
  | { readonly kind: "handler" }
  | { readonly kind: "stopped" };

/** `call`'s outcome: a `VmResult`, or `missing` when the name does not lead
 * to a function. `missing` is an outcome, not an error. */
export type VmCallResult = VmResult | { readonly kind: "missing" };

/** What the host was doing when a module call was in progress. */
export type VmOperation =
  | "createState"
  | "closeState"
  | "run"
  | "call"
  | "has"
  | "memory"
  | "decodeImage"
  | "blendScaled"
  | "metaphone"
  | "blendPixels"
  | "adjustColour"
  | "regex"
  | "sqlite";

/** One module call in progress: the state, the operation and its name (the
 * chunk name for `run`, the function name for `call` and `has`). */
export interface VmCallInProgress {
  readonly state: VmState | null;
  readonly operation: VmOperation;
  readonly name: LuaString | null;
}

/**
 * The report of a dead module: the browser's stack or memory ran out inside
 * it. The instance is unusable from the moment this is made, even if it
 * appears to answer; a new instance has to be loaded.
 */
export interface VmDeathReport {
  /** The state that was running when the module died (the innermost call),
   * or `null` if no state was involved. */
  readonly state: VmState | null;
  /** The call in progress when it died (the innermost one). */
  readonly call: VmCallInProgress;
  /** Every call in progress, outermost first; the last is `call`. More than
   * one when a world function had called back into Lua. */
  readonly nesting: readonly VmCallInProgress[];
  /** The JavaScript exception that came out of the module (`RangeError` in
   * V8, `InternalError` in Firefox, sometimes nameless in Safari). */
  readonly error: unknown;
  /** A one-line description of `error`, for logs. */
  readonly description: string;
  /** The module's last lines on its C standard error, if any (for logs). */
  readonly stderr: readonly string[];
}

/** Thrown by every `VmHost` method once the instance is dead. */
export interface VmDeadError extends Error {
  readonly name: "VmDeadError";
  readonly report: VmDeathReport;
}

/**
 * Thrown by `run`, `call` and `has` when they are called while Lua is
 * already running (a re-entry: a world function, or a handler of the host's
 * own callbacks, calling back into Lua) and the re-entry would go past the
 * instance's depth limits (`VmLimits.reentryWeight` and `reentryCap`). Its
 * message is `C stack overflow`. The world function that tried the re-entry
 * must turn it into that Lua error in its caller (the world-function binding
 * in engine/script does this).
 */
export interface VmReentryRefusedError extends Error {
  readonly name: "VmReentryRefused";
}

/** The browser engine families that have their own depth limits (one column
 * each of the table in engine/vm-host/limits.ts). `other` is the Safari
 * column: Safari, every browser on iPhone and iPad, and anything not
 * recognised. */
export type VmEngineColumn = "chromium" | "firefox" | "other";

/**
 * The depth limits of this instance, chosen by browser engine because each
 * engine's worker stack holds a different depth of nesting. Fixed when the
 * host is loaded, before any state exists, and never changed afterwards.
 */
export interface VmLimits {
  /** The column of the table these come from. */
  readonly column: VmEngineColumn;
  /** What the engine was detected as: a column's name, or `node` (Node.js
   * runs V8 and takes the Chromium column; Node is not a browser). */
  readonly detected: VmEngineColumn | "node";
  /** Lua's run-time nesting limit ("C stack overflow" beyond it). */
  readonly luaNesting: number;
  /** The parser's own nesting limit ("chunk has too many syntax levels"). */
  readonly parserNesting: number;
  /** SQLite's expression depth ("Expression tree is too large"). It also
   * bounds LIKE and GLOB patterns, to twice this many bytes ("LIKE or GLOB
   * pattern too complex"), on every connection. */
  readonly sqliteExpressionDepth: number;
  /** Levels of Lua nesting a call from SQLite into Lua costs. */
  readonly sqliteCallbackWeight: number;
  /** Levels of nested lpeg captures a match may evaluate ("subcapture
   * nesting too deep" beyond it). */
  readonly lpegCaptureNesting: number;
  /** Levels of Lua nesting a re-entry from TypeScript costs the running
   * state. Provisional: not yet measured in browsers. */
  readonly reentryWeight: number;
  /** Nested re-entries allowed across all states at once. Provisional: not
   * yet measured in browsers. */
  readonly reentryCap: number;
}

/** Memory in use, in bytes. */
export interface VmMemory {
  /** The module instance's whole linear memory (it only grows). */
  readonly moduleBytes: number;
  /** What each open state's Lua allocator holds. */
  readonly states: readonly { readonly state: VmState; readonly bytes: number }[];
}

/**
 * An image decoded by `VmHost.decodeImage`, as Fiendish's MUSHclient keeps it
 * in a bitmap. `depth` is the bits per pixel: 1, 4, 8, 16, 24 or 32. The
 * pixels are `height` rows of `stride` bytes, top row first. Pixels of up to
 * 8 bits index the palette, whose entries are four bytes each (blue, green,
 * red and a fourth byte). A 16-bit pixel is a little-endian word with five
 * bits each of red, green and blue, blue lowest. A 24-bit pixel is blue,
 * green and red, and a 32-bit pixel adds alpha. When the image cannot be
 * decoded, `code` is MUSHclient's error code.
 */
export type ImageResult =
  | {
      readonly ok: true;
      readonly width: number;
      readonly height: number;
      readonly depth: number;
      readonly stride: number;
      readonly palette: Uint8Array;
      readonly pixels: Uint8Array;
    }
  | { readonly ok: false; readonly code: number };

/**
 * The keys `VmHost.metaphone` gives. `joined` is what `Metaphone` returns: the
 * primary key, then a comma and the alternative key, or the primary key alone
 * when there is no alternative or when the primary key was shortened.
 */
export interface MetaphoneKeys {
  readonly joined: LuaString;
  readonly primary: LuaString;
  readonly secondary: LuaString | null;
}

/**
 * One alpha blend for `VmHost.blendScaled`: a rectangle of an image, scaled
 * to another size or kept at its own, blended onto pixels. Pixels are 32-bit words, row
 * by row from the top with no padding; the low three bytes of a word are its
 * colour, and no other part of a word is read or changed.
 */
export interface ScaledBlend {
  /** The image, `imageWidth` pixels to a row. */
  readonly image: Uint32Array;
  readonly imageWidth: number;
  /** The image's alpha, one byte for each pixel; null for an image that is
   * opaque throughout. */
  readonly alpha: Uint8Array | null;
  /** The rectangle of the image to draw, which lies inside the image. */
  readonly sourceLeft: number;
  readonly sourceTop: number;
  readonly sourceWidth: number;
  readonly sourceHeight: number;
  /** The size the source rectangle is scaled to. */
  readonly scaledWidth: number;
  readonly scaledHeight: number;
  /** The part of the scaled picture to draw: where it starts within the
   * picture, and its size. */
  readonly offsetX: number;
  readonly offsetY: number;
  readonly width: number;
  readonly height: number;
  /** The pixels drawn on, `targetStride` to a row, changed in place; the
   * drawn part goes at (`targetLeft`, `targetTop`). */
  readonly target: Uint32Array;
  readonly targetStride: number;
  readonly targetLeft: number;
  readonly targetTop: number;
  /** 0 to 1, applied to every pixel on top of the image's alpha. */
  readonly opacity: number;
}

/**
 * A SQLite connection or statement handle from `VmHost.sqlite`; 0 is C's
 * NULL. A number the host issued, not an address: it is valid on the host
 * that issued it until the connection is closed or the statement finalized,
 * and no other host ever issues the same number.
 */
export type SqliteHandle = number;

/**
 * SQLite's C interface, one member per C function, for MUSHclient's own
 * Database* world functions (they call SQLite directly, not through Lua's
 * sqlite3 library). Each member takes the C function's arguments and returns
 * its result; what C returns through a pointer is returned alongside.
 * Column numbers are 0-based, as in C.
 *
 * Strings are bytes in both directions, never decoded. File names and SQL
 * are C strings to SQLite: each ends at its first zero byte. Text comes back
 * exactly as SQLite holds it (`sqlite3_column_bytes` bytes): a zero byte and
 * whatever follows it are kept, and bytes that are not valid UTF-8 come back
 * unchanged. (In a database whose encoding is UTF-16, SQLite converts to
 * UTF-8 first, as `sqlite3_column_text` always does.)
 *
 * The connections are SQLite's own, opened on the same file layer as Lua's
 * sqlite3 library (the store, when the host has one) and with the same
 * expression-depth limit (`VmLimits.sqliteExpressionDepth`). No Lua code can
 * run on them, so they take no part in the nesting budget.
 *
 * Stopping: `step` and `exec` poll the stop request while they run. A stop
 * ends the statement with `SQLITE_INTERRUPT` (9; `errmsg` "interrupted"),
 * and the Lua run that called the world function ends `stopped` at its next
 * check. A `step` or `exec` made while no Lua runs is a run of its own, which
 * the page's stop request (`VmHost.stopSignal`) ends the same way.
 *
 * Handles: 0 is C's NULL, accepted as SQLite accepts it (`close`, `finalize`
 * and `reset` return `SQLITE_OK`, `columnCount` 0). A handle this host does
 * not hold (closed, finalized, or issued by another host, such as one that
 * has died) never reaches the module: functions that return a code return
 * `SQLITE_MISUSE` (21), `errmsg` "bad parameter or other API misuse", and
 * the rest the empty answer (0, `SQLITE_NULL`, null, `0n`). Once the host is
 * dead every member throws `VmDeadError`; its connections are gone with it.
 */
export interface SqliteCalls {
  /** `sqlite3_open_v2(filename, &db, flags, NULL)`: the code, and the
   * connection (which may be non-zero even when the code is not OK; then
   * close it). */
  open(filename: Uint8Array, flags: number): { readonly rc: number; readonly db: SqliteHandle };
  /** `sqlite3_close`. `SQLITE_BUSY` (and the connection stays open) while
   * one of its statements is not finalized. */
  close(db: SqliteHandle): number;
  /** `sqlite3_prepare_v2(db, sql, -1, &stmt, &tail)`: the code, and the
   * statement (0 when the SQL held no statement or did not compile). */
  prepare(db: SqliteHandle, sql: Uint8Array): { readonly rc: number; readonly stmt: SqliteHandle };
  /** `sqlite3_finalize`. */
  finalize(stmt: SqliteHandle): number;
  /** `sqlite3_reset`. */
  reset(stmt: SqliteHandle): number;
  /** `sqlite3_step`. */
  step(stmt: SqliteHandle): number;
  /** `sqlite3_column_count` (0 for a zero handle). */
  columnCount(stmt: SqliteHandle): number;
  /** `sqlite3_column_type`. */
  columnType(stmt: SqliteHandle, column: number): number;
  /** `sqlite3_column_int`: the value as a 32-bit C int (a 64-bit integer's
   * low 32 bits). */
  columnInt(stmt: SqliteHandle, column: number): number;
  /** `sqlite3_column_double`. */
  columnDouble(stmt: SqliteHandle, column: number): number;
  /** `sqlite3_column_text` with `sqlite3_column_bytes`: every byte, or null
   * for C's NULL. */
  columnText(stmt: SqliteHandle, column: number): Uint8Array | null;
  /** `sqlite3_column_name`, or null for C's NULL. */
  columnName(stmt: SqliteHandle, column: number): Uint8Array | null;
  /** `sqlite3_errcode`. */
  errcode(db: SqliteHandle): number;
  /** `sqlite3_errmsg`. */
  errmsg(db: SqliteHandle): Uint8Array;
  /** `sqlite3_changes`. */
  changes(db: SqliteHandle): number;
  /** `sqlite3_total_changes`. */
  totalChanges(db: SqliteHandle): number;
  /** `sqlite3_last_insert_rowid`: all 64 bits, exactly. */
  lastInsertRowid(db: SqliteHandle): bigint;
  /** `sqlite3_exec(db, sql, NULL, NULL, NULL)`. */
  exec(db: SqliteHandle, sql: Uint8Array): number;
}

/** What `VmHost.lookup` found. */
export type VmLookup =
  | { readonly kind: "found" }
  | { readonly kind: "missing" }
  | { readonly kind: "error"; readonly message: LuaString | null };

/**
 * The VM, as everything in the engine but `engine/vm-host` sees it.
 *
 * Every method is synchronous and must be called from the worker that loaded
 * the host. Every method throws a `VmDeadError` once the instance is dead.
 * Methods may be called while Lua is running (from a world function or a
 * host callback); `run`, `call`, `has` and `lookup` then count as a
 * re-entry (see `VmReentryRefusedError`).
 */
export interface VmHost {
  /** The limits this instance was loaded with. Frozen. */
  readonly limits: VmLimits;

  /**
   * The shared memory through which another thread (the page) asks for a
   * stop while this worker is busy running Lua, or `null` where shared
   * memory is not available (no cross-origin isolation); then only
   * `requestStop` from inside the worker can stop a run.
   *
   * Layout: an `Int32Array` over the buffer (12 bytes). Index 0: the id of
   * the current outermost run, 0 when none (written by the host). Index 1:
   * the id of the run the page wants stopped. Index 2: what else to do, 0
   * stop only, 1 also switch off what started the run (see `stopDetail`). To
   * ask from the page: `Atomics.store(i32, 2, detail)`, then
   * `Atomics.store(i32, 1, Atomics.load(i32, 0))` (protocol/stop.ts
   * `requestStop`).
   * The worker hands this buffer to the page once, in its start-up message to
   * the page; or the page creates it and passes it in
   * (`VmHostOptions.stopSignal`).
   */
  readonly stopSignal: SharedArrayBuffer | null;

  /** The death report, once the instance is dead; `null` while it lives. */
  readonly death: VmDeathReport | null;

  /**
   * A new Lua state: every library open in MUSHclient's order, the world
   * functions bound (none yet), and the host's start-up script run (today it
   * only wraps `os.setlocale` so that it refuses locale names it cannot
   * honour). Nothing of WebMUSH's is visible in its globals.
   * Costs about 46 KB and 0.1 ms.
   *
   * With `plain`, a state with stock Lua only: the standard libraries and
   * `print`, none of MUSHclient's libraries and no world functions, as the
   * state of a thread that `llthreads2` starts has.
   */
  createState(owner: string, options?: { readonly plain?: boolean }): VmState;

  /** Closes the state, as Lua's `lua_close` does (open files and database
   * handles are closed by their finalizers). Throws if the state is running
   * (a call into it is in progress). Closing a closed state does nothing. */
  closeState(state: VmState): void;

  /** Whether a call into the state is in progress, anywhere in the nesting
   * of calls. `closeState` refuses such a state. */
  running(state: VmState): boolean;

  /** Compiles and runs `source` as a chunk named `chunkName` (Lua's
   * conventions: `=name` used as is, `@file` as a file name, anything else
   * quoted as source). */
  run(state: VmState, source: LuaString, chunkName: LuaString): VmResult;

  /**
   * As `run`, except that the chunk receives one argument, a new table with
   * `native` (the loaders of the modules compiled into the VM, by the name a
   * script requires them under) and `host` (the private host functions, by
   * name). For the engine's own code that prepares a state; never for a
   * script's source.
   */
  runSetup(state: VmState, source: LuaString, chunkName: LuaString): VmResult;

  /**
   * Calls the function `functionName` names in the state's globals, with
   * `args`. A dotted name (`a.b.c`) is followed through tables as MUSHclient
   * does: split on ".", each part trimmed of spaces, tabs, CR and LF, each
   * step an ordinary index (so `__index` metamethods run), and found only
   * if every part was used and the last value is a function. The name ends
   * at its first zero byte. Arguments are refused with a `TypeError`,
   * before anything runs, if they hold a placeholder, a cycle, a table
   * nested deeper than 100 levels, or a `null` or NaN table key.
   */
  call(state: VmState, functionName: LuaString, args?: readonly LuaValue[]): VmCallResult;

  /** Whether `call` would find a function by this name, without calling it.
   * (Plugin callbacks are optional, and MUSHclient asks first.) The lookup
   * can run `__index` metamethods; an error or a stop during it gives
   * `false`. */
  has(state: VmState, functionName: LuaString): boolean;

  /** Looks a function up as `call` would, without calling it, and tells
   * whether the lookup raised an error. The error's `message` is the error
   * value when it is a string, or a number as a string. It is `null` for any
   * other value. A stop during the lookup gives `missing`. */
  lookup(state: VmState, functionName: LuaString): VmLookup;

  /** Asks the current outermost run to stop (and, with `disable`, what
   * started it to be switched off: see `stopDetail`). It ends within
   * 10,000 Lua steps or 8 calls to C functions, as `stopped`; one long call
   * inside C ends first. Does nothing if nothing is running. The page uses
   * `stopSignal` instead. */
  requestStop(disable?: boolean): void;

  /**
   * What was asked for when the outermost run in progress, or the one that
   * ended last, was stopped: `stop`, or `stop-and-disable` when the trigger,
   * alias, timer or plugin callback that started it is to be switched off as
   * well; `null` when no stop was asked for that run. Read from the stop
   * signal when the stop is seen, so it holds while the stopped run unwinds
   * and after it ends, until the next outermost run begins.
   */
  stopDetail(): "stop" | "stop-and-disable" | null;

  /** Bytes in use by the module and by each open state. */
  memory(): VmMemory;

  /**
   * Decodes a BMP, PNG or TGA image with the module's copy of Fiendish's
   * MUSHclient image loader, as its LoadImageMemory does. The image format is
   * determined by its first few bytes, whereas Nick Gammon's MUSHclient goes
   * by the file extension and reads only PNG from memory. `swapAlpha` moves the
   * fourth byte of each 32-bit pixel to the front, as WindowLoadImageMemory's
   * fourth argument does.
   */
  decodeImage(image: Uint8Array, swapAlpha: boolean): ImageResult;

  /**
   * Blends a scaled rectangle of an image onto pixels with the module's
   * alpha blending (for the miniwindow engine's WindowDrawImageAlpha): each
   * destination pixel is the average, in linear light, of the image area it
   * covers, every sample first blended with the pixel under it by its alpha
   * and the opacity. A rectangle scaled to its own size is blended pixel for
   * pixel, with no averaging. False, with the target
   * unchanged, if the module had no memory for it. A blend whose rectangles
   * do not fit its image, its scaled picture or its target is a RangeError.
   */
  blendScaled(blend: ScaledBlend): boolean;

  /**
   * The Double Metaphone keys of `word`, up to its first zero byte, from the
   * module's copy of MUSHclient's encoder. `length` is the most letters in a
   * key, a 32-bit integer.
   */
  metaphone(word: LuaString, length: number): MetaphoneKeys;

  /**
   * Blends the pixels of one buffer onto those of another, in place, with
   * the module's copy of Fiendish's MUSHclient blend modes (for
   * WindowBlendImage and BlendPixel). Both are rows of `perLine` bytes: blue,
   * green and red for each pixel, then padding to four bytes. The opacity is
   * 0 to 1. False, with `base` unchanged, for a mode the module does not have
   * or if it had no memory. Dissolve (mode 4) is one it does not have,
   * because its random numbers are the engine's. Buffers that are not the
   * same whole number of rows are a RangeError.
   */
  blendPixels(
    blend: Uint8Array,
    base: Uint8Array,
    perLine: number,
    mode: number,
    opacity: number,
  ): boolean;

  /**
   * MUSHclient's AdjustColour. `color` is packed as Windows' COLORREF,
   * 0x00BBGGRR, and only its low 24 bits count. Method 1 inverts it. Methods
   * 2 and 3 add 0.02 to its luminance and take it off, and methods 4 and 5
   * take 0.05 off its saturation and add it, between 0 and 1. Any other
   * method leaves the color as it is.
   */
  adjustColour(color: number, method: number): number;

  /**
   * The regular-expression service on this instance's PCRE. Its patterns die
   * with the instance: after a death every call throws `VmDeadError`, and
   * the engine compiles its patterns again with the new host's service.
   */
  readonly regex: RegexEngine;

  /**
   * SQLite's C interface on this instance (see `SqliteCalls`), for the
   * Database* world functions. Its connections die with the instance: after
   * a death every call throws `VmDeadError`, and a handle from the dead
   * instance is unknown to the next host's interface.
   */
  readonly sqlite: SqliteCalls;

  /** How many files the module holds open on the store (`VmHostOptions.storage`); 0 without one. */
  readonly openFiles: number;
}

/** Options for loading a host (`loadVmHost` in engine/vm-host). */
export interface VmHostOptions {
  /** The longest one `socket.sleep` waits, in milliseconds (default 10,000).
   * A sleep ends sooner when the page asks for a stop. */
  readonly maxSleepMs?: number;
  /** Each Lua `print`: the line as bytes, tab-separated, ending in "\n",
   * and the state that printed it. */
  readonly onOutput?: (state: VmState, line: LuaString) => void;
  /** Called once, when the instance dies. Load a new host to carry on. */
  readonly onDeath?: (report: VmDeathReport) => void;
  /** Called if an `onOutput` handler throws (the exception cannot be let
   * through the module). Default: rethrown asynchronously. */
  readonly onHandlerError?: (error: unknown) => void;
  /** The browser's description of itself; default `navigator.userAgent`
   * of the worker. Chooses the column of depth limits (`VmEngineColumn`). */
  readonly userAgent?: string;
  /** Shared memory for stop requests, if the page made it; otherwise the
   * host makes its own when `SharedArrayBuffer` is available. At least 12
   * bytes (protocol/stop.ts `STOP_SIGNAL.BYTES`). */
  readonly stopSignal?: SharedArrayBuffer;
  /**
   * The store. Lua's file functions (io, dofile, loadfile, require, os.remove,
   * os.rename, os.tmpname, io.tmpfile), utils.readdir and SQLite then work on
   * its files, with the Windows C library's behaviour; files a script leaves
   * open are closed when its state is closed, and when the instance dies.
   * Without a store the module keeps its own in-memory files, which nothing
   * else sees and which do not survive the instance.
   */
  readonly storage?: Storage;
}

/** The loader `engine/vm-host` exports. Every call loads a fresh module
 * instance; a dead one is never reused. Rejects if the module's interface
 * version (`vm_version`) is not one it knows. */
export type LoadVmHost = (options?: VmHostOptions) => Promise<VmHost>;
