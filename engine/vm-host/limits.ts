// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The depth limits per browser engine. Each number has beside it the
// measurement it comes from: how deep a script could go in that browser
// engine before the worker's stack ran out, and the margin kept below that.
// A number changes only after a new measurement in a browser.
//
// Columns: Chromium (Chrome, Edge and every other Chromium browser, on
// Android too), Firefox (on Android too), and `other`: Safari, every browser
// on iPhone and iPad (WebKit underneath, untested), and anything not
// recognised. Node.js takes the Chromium column (V8; see engine.ts); Node is
// not a browser, so no browser measurement covers it.
//
// The limits compiled into the module (PCRE nested groups 50, Lua pattern
// depth 200, PCRE native levels 32) are the same in every column and are not
// settings. The module refuses an lpeg capture nesting limit above 200.
//
// The SQLite expression depth bounds more than expressions: the module
// derives from it the LIKE and GLOB pattern length (twice it, in bytes), the
// terms of a compound SELECT (it, at most 500), the nesting of JSON text
// (twice it, at most 1,000), the nesting of views, common table expressions,
// FROM clause subqueries, trigger programs and generated columns (each adds
// its own expressions' height and 2 to the height it is nested in), and the
// parser's stack (three entries per level, plus 100).
//
// In Node the kill attempts run each column with a browser's stack
// (browser-stack.test.ts), in V8's baseline code, and must survive with 20
// levels of nested pcall less: nested pcall dies at 430 for Chromium;
// Firefox (no figures at death yet) and `other` gate on Node's own stack,
// and `other` is also run, as information, with Safari's (dying at 50).

import type { VmEngineColumn } from "../api/vm.ts";

export interface LimitsRow {
  /** Lua run-time nesting (vm_set_depth_limits' first argument). */
  readonly luaNesting: number;
  /** Parser nesting. */
  readonly parserNesting: number;
  /** SQLite expression depth. */
  readonly sqliteExpressionDepth: number;
  /** SQLite callback weight. */
  readonly sqliteCallbackWeight: number;
  /** Levels of nested lpeg captures (vm_set_lpeg_limit; at most 200). */
  readonly lpegCaptureNesting: number;
  /** Provisional, not yet measured in browsers: levels a re-entry from
   * TypeScript costs the running state. */
  readonly reentryWeight: number;
  /** Provisional, not yet measured in browsers: nested re-entries allowed
   * across all states. */
  readonly reentryCap: number;
}

export const LIMITS: Readonly<Record<VmEngineColumn, LimitsRow>> = Object.freeze({
  chromium: Object.freeze({
    // Measured in Chromium 156: the stock 200 holds; with SQLite callbacks
    // counted double the tightest case allows 226. On this build, on the
    // test build with the limit lifted, nested pcall died at 830 in five
    // fresh loads, and at 720 on the first load after a rebuild (before V8
    // had optimised code to reuse); 200 is 28% of 720.
    luaNesting: 200,
    // Measured in Chromium: nested function definitions inside nested Lua
    // calls exhaust the stack at 598; the parser limit is capped at 200. On
    // this build, from Lua nested 193 deep: 630 (200 is 32%).
    parserNesting: 200,
    // Measured in Chromium: with Lua nested 198 deep, SQLite expressions
    // exhausted the stack at 499 to 512, so the limit is 249 rather than 437.
    // On this build, from Lua nested 193 deep, nested abs() died at 889
    // through Lua's sqlite3 and through the Database* functions (249 is
    // 28%); LIKE at 1,774 wildcards (the 498-byte limit admits 249: 14%).
    // 500 views stacked on views, queried once through DatabaseExec from
    // the deepest Lua nesting the first time that code ran after a load,
    // killed the module: SQLite set no limit on that nesting. Now it counts
    // against this depth (123 views at 249). On the patched build such a
    // chain died at 400 views (300 held) as the first use in a fresh load
    // and at 325 rising in one load (123 is 38%).
    sqliteExpressionDepth: 249,
    // A call from SQLite into Lua counts as two levels.
    sqliteCallbackWeight: 2,
    // Measured in Chromium: 200 nested captures matched from Lua nesting
    // depth 193, five levels short of the deepest reachable. On this build,
    // 1,600 died from that depth in five fresh loads (200 is 13%).
    lpegCaptureNesting: 200,
    // Provisional: not yet measured in browsers. Weight 4, like a SQLite
    // callback, and cap 16; to be set to half the smallest depth at which
    // nested re-entries exhaust the stack once that is measured.
    reentryWeight: 4,
    reentryCap: 16,
  }),
  firefox: Object.freeze({
    // Measured in Firefox 161: Lua nesting, parser nesting and SQLite depth
    // all hold at 200; Firefox on Android (Pixel 8) holds the desktop depths.
    luaNesting: 200,
    // Measured in Firefox 161: parser nesting 200 holds.
    parserNesting: 200,
    // Measured in Firefox 161: 437 holds; not yet measured in combination
    // with nested Lua calls in desktop Firefox. In Node (not a browser) with
    // this column's settings, from Lua nested at its limit, expressions
    // exhausted the stack at 1,510 to 1,726 through Lua's sqlite3 library
    // and at 1,713 through the host's SQLite interface.
    sqliteExpressionDepth: 437,
    // A call from SQLite into Lua counts as two levels.
    sqliteCallbackWeight: 2,
    // Measured in Firefox 161: 200 nested captures matched from Lua nesting
    // depth 193, five levels short of the deepest reachable.
    lpegCaptureNesting: 200,
    // Provisional: not yet measured in browsers, as for Chromium.
    reentryWeight: 4,
    reentryCap: 16,
  }),
  other: Object.freeze({
    // Measured in Safari 27.2: Safari's worker stack is much shallower than
    // other engines'. Nested pcall exhausted it at 73 to 109 in single cold
    // attempts on a page with fewer frames of its own; in the running
    // engine (one run) it died at 55, 50 held: 30 is 55% of 55, above half.
    // With that stack in Node, many of the kill attempts die in this column
    // (kill-attempts.test.ts prints them, not gating); the column is to be
    // sized again from Safari's measurement run.
    luaNesting: 30,
    // Measured in Safari 27.2: nested function definitions inside nested Lua
    // calls exhausted the stack at 158; the limit is 79, half of that.
    parserNesting: 79,
    // Measured in Safari 27.2: SQLite expressions inside nested Lua calls
    // exhausted the stack at 158; the limit is 79, half of that.
    sqliteExpressionDepth: 79,
    // A call from SQLite into Lua counts as two levels.
    sqliteCallbackWeight: 2,
    // Measured in Safari 27.2, one run: from 23 levels of Lua nesting (the
    // deepest reachable is 28), 120 nested captures matched and 130 exhausted
    // the stack; from shallow nesting 200 had matched. 40 is a third of the
    // depth that survived. A third and not a half, because Safari's depth
    // varies from one load to the next and this is a single measurement.
    lpegCaptureNesting: 40,
    // Provisional: not yet measured in browsers. Weight 4, cap 6 for the
    // Safari column.
    reentryWeight: 4,
    reentryCap: 6,
  }),
});
