// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The raw module's interface (the exports of vm/src/vm.c, vm/src/world.c,
// vm/src/alpha_blend.cpp, vm/src/blend.cpp and vm/src/adjust_colour.cpp),
// as engine/vm-host uses it. Only engine/vm-host touches the module; the rest
// of the engine sees `VmHost`.

/** The Emscripten module object: the exports vm-host calls. Pointers are
 * numbers (wasm32). */
export interface WebmushVmModule {
  HEAPU8: Uint8Array;
  _malloc(n: number): number;
  _free(p: number): void;
  _vm_version(): number;
  /** Version 2: the world-function table, before any state. */
  _vm_world_load(buf: number, len: number): number;
  _vm_world_loaded(): number;
  _vm_world_reserve(n: number): number;
  _vm_set_depth_limits(
    maxccalls: number,
    parselimit: number,
    sqliteExprDepth: number,
    cbweight: number,
  ): number;
  _vm_new(): number;
  /** A state with stock Lua only: no MUSHclient libraries, no world functions. */
  _vm_new_plain(): number;
  _vm_close(L: number): void;
  _vm_run(L: number, code: number, len: number, chunkname: number): number;
  /** As `_vm_run`, but the chunk is called with one argument, a table with
   * `native` (the loaders of the modules compiled into the module, by require
   * name) and `host` (the private host functions). */
  _vm_run_setup(L: number, code: number, len: number, chunkname: number): number;
  _vm_call(L: number, buf: number, len: number): number;
  _vm_has(L: number, name: number, len: number): number;
  /** Version 10. 1 if the name leads to a function, 0 if not, and 2 if the
   * lookup raised an error. After 2 the result buffer holds a value list of
   * one value, the error as a string, or nil when it is neither a string nor
   * a number. */
  _vm_lookup(L: number, name: number, len: number): number;
  _vm_result_ptr(): number;
  _vm_result_len(): number;
  _vm_charge(L: number, weight: number): number;
  _vm_uncharge(L: number, weight: number): number;
  _vm_nesting(L: number): number;
  _vm_state_bytes(L: number): number;
  /** Version 9: image decoding (vm/src/image_decode.cpp). 0, or MUSHclient's
   * error code. */
  _vm_image_decode(data: number, len: number, swap: number): number;
  /** Version 12: the Double Metaphone keys of a word (vm/src/metaphone.cpp).
   * 1 if there is an alternative key, 0 if not, or -1 if memory ran out.
   * The result buffer holds three C strings: what `Metaphone` returns, the
   * primary key and the alternative key. */
  _vm_metaphone(word: number, length: number): number;
  /** Version 8: scaled alpha blending (vm/src/alpha_blend.cpp). 0, or 1 if
   * memory ran out. */
  _vm_alpha_blend_scaled(
    image: number,
    imageWidth: number,
    imageHeight: number,
    opaque: number,
    destination: number,
    sourceLeft: number,
    sourceTop: number,
    sourceWidth: number,
    sourceHeight: number,
    destinationWidth: number,
    destinationHeight: number,
    offsetX: number,
    offsetY: number,
    width: number,
    height: number,
    opacity: number,
  ): number;
  /** Version 13: the blend modes (vm/src/blend.cpp). 0, or 1 for a mode it
   * does not have. */
  _vm_blend(
    blend: number,
    base: number,
    height: number,
    perLine: number,
    mode: number,
    opacity: number,
  ): number;
  /** Version 14: AdjustColour (vm/src/adjust_colour.cpp). */
  _vm_adjust_colour(color: number, method: number): number;
  /** Version 3: files on the host's store from now on (before any state). */
  _vm_storage_attach(): number;
  /** Version 3: the regular-expression service (vm/src/regex_service.c). */
  _vm_regex_compile(pattern: number, options: number, out: number): number;
  _vm_regex_exec(
    re: number,
    subject: number,
    length: number,
    start: number,
    options: number,
    ovector: number,
    ovecsize: number,
  ): number;
  _vm_regex_free(re: number): void;
  _webmush_get_maxccalls(): number;
  _webmush_get_parselimit(): number;
  _webmush_get_sqlite_exprdepth(): number;
  _webmush_get_cbweight(): number;
  /** Version 4: the lpeg capture nesting limit, before any state (0 set,
   * -1 a state exists, -2 out of range: below 1, or above 200 except in the
   * test build). */
  _vm_set_lpeg_limit(n: number): number;
  _webmush_get_lpeg_maxreclevel(): number;
  /** Version 5: SQLite's C interface for the host (vm/src/sqlite_service.c).
   * Out-parameters are addresses of memory the caller gives. */
  _vm_sqlite_open(filename: number, flags: number, outDb: number): number;
  _vm_sqlite_close(db: number): number;
  _vm_sqlite_prepare(db: number, sql: number, outStmt: number): number;
  _vm_sqlite_finalize(stmt: number): number;
  _vm_sqlite_reset(stmt: number): number;
  _vm_sqlite_step(stmt: number): number;
  _vm_sqlite_exec(db: number, sql: number): number;
  _vm_sqlite_column_count(stmt: number): number;
  _vm_sqlite_column_type(stmt: number, i: number): number;
  _vm_sqlite_column_int(stmt: number, i: number): number;
  _vm_sqlite_column_double(stmt: number, i: number): number;
  /** The text's address (0 for NULL); its length in bytes at `outLen`. */
  _vm_sqlite_column_text(stmt: number, i: number, outLen: number): number;
  /** A C string's address, or 0. */
  _vm_sqlite_column_name(stmt: number, i: number): number;
  _vm_sqlite_errcode(db: number): number;
  /** A C string's address. */
  _vm_sqlite_errmsg(db: number): number;
  _vm_sqlite_changes(db: number): number;
  _vm_sqlite_total_changes(db: number): number;
  /** Writes the 64-bit row id, little-endian, at `out`. */
  _vm_sqlite_last_insert_rowid(db: number, out: number): void;
  /** Present in the test build only (vm/build/probe). */
  _vm_probe_area?: () => number;
}

/** What the module calls back (all optional properties of the options). */
export interface WebmushVmImports {
  onLuaOutput?: (L: number, ptr: number, len: number) => void;
  onLuaError?: (L: number, ptr: number, len: number) => void;
  bridgeRunBegin?: (L: number) => void;
  bridgeRunEnd?: (L: number, stopped: number) => void;
  bridgePollStop?: () => number;
  /** `socket.sleep` asks the host to sleep up to `ms` milliseconds, less if
   * a stop is asked for. Returns 1 if the host slept; on 0 the module
   * watches the clock itself. */
  bridgeSleep?: (ms: number) => number;
  /** A world function was called in thread L of the state whose main thread
   * is `main`; the arguments are `len` bytes at `buf` (the format is
   * vm/src/world.c's). Returns the result code. */
  vmWorldCall?: (L: number, main: number, index: number, buf: number, len: number) => number;
  /** Version 3: a file operation on the host's store (vm/src/store.h). */
  vmStore?: (op: number, a: number, b: number, c: number, d: number) => number;
  /** Test build only: _webmush.host(n) (vm/src/vm.c). */
  vmTestHost?: (L: number, n: number) => number;
  print?: (text: string) => void;
  printErr?: (text: string) => void;
}

/** The default export of webmush-vm.js (Emscripten MODULARIZE). */
export type WebmushVmFactory = (options: WebmushVmImports) => Promise<unknown>;

/** The interface versions this host knows (vm_version). 14: the VM
 * interface, the world-function binding (vm_world_load, vm_world_reserve, the
 * import vmWorldCall), files on the host's store (vm_storage_attach, the
 * import vmStore), the regular-expression service (vm_regex_compile,
 * vm_regex_exec, vm_regex_free), the lpeg capture nesting limit
 * (vm_set_lpeg_limit, webmush_get_lpeg_maxreclevel) and SQLite's C interface
 * (vm_sqlite_*), and the store's identity of a file (the `vmStore`
 * operation that keys the shared memory of SQLite's write-ahead log), a
 * state with stock Lua only (vm_new_plain), set-up chunks (vm_run_setup),
 * the import `bridgeSleep`, LuaSocket's `socket.core` in the module, scaled
 * alpha blending (vm_alpha_blend_scaled), image decoding
 * (vm_image_decode), a lookup that reports an error it raised
 * (vm_lookup), LuaSocket's `mime.core` in the module, Double Metaphone
 * (vm_metaphone), the blend modes (vm_blend), and AdjustColour
 * (vm_adjust_colour). The host offers that interface, so a module without it
 * is refused. */
export const KNOWN_VERSIONS: readonly number[] = [14];
