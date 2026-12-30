// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The walking skeleton: a page that runs the real page code (app.ts) against
// the real engine's worker, connected through the real proxy to the fake
// MUD `make serve` starts, and checks one scenario end to end by itself.
// Every result is something this page observed: a message from the worker,
// the page's own view, or the DOM. A step that cannot run says UNTESTED and
// why; it is never PASS.
//
// Query parameters:
//   mode=hand     dialogs and the click on the miniwindow are done by a
//                 person (default: auto, the page answers its own dialog)
//   wait60        also: a 60-second dialog, with the connection still open
//                 afterwards and every line sent meanwhile delivered in order
//   secondtab     also: a second page of this site is refused
//   kill          also: the module is killed on purpose and the world reloads
//                 (after a second reload, with the worker on the VM's test
//                 build: see killModule)
//   measure       also, after everything else: how deep this browser's stack
//                 lets nested lpeg captures and nested pcall go, on the VM's
//                 test build (two more reloads: see measureLpeg)
//   attacks       also, on the production module after step 11: the kill
//                 attempts (killAttempts), each of which must end in success
//                 or an ordinary Lua error with the engine still answering
//   measurerun    a different run altogether, the browser measurement run:
//                 the kill attempts, then how deep this browser's stack lets
//                 each kind of nesting go, each measured by rising until the
//                 module dies, over many page loads (see measureRun)
//   dielimits     for testing the page itself, never in the automatic run:
//                 the worker runs on the VM's test build, and step 11's deep
//                 lpeg check raises the lpeg limit there and matches enough
//                 captures to kill the module, so that the page's recovery
//                 inside step 11 is exercised
//   forceother    for testing, never in the automatic run: the worker takes
//                 the `other` column of limits (Safari's) whatever the
//                 browser; the results say the column was forced
//   nostorage     the worker keeps the store in memory, as a private window
//                 does (its `ready` says the missing storage was forced);
//                 step 6 is then UNTESTED, since nothing can survive a reload
//   faststorage   the engine's worker opens its files itself, as a build made
//                 with STORAGE=fast does, and no file worker is started
//   restart       forget a run in progress and start again
//   report=PORT   when the run ends, post the results to the receiver that
//                 `make serve` runs on this port of 127.0.0.1
//
// The scenario reloads the page once (a file and a database row must survive
// the reload), once more before the kill step, and twice more for the
// measurement; its progress is kept in sessionStorage, which a reload keeps.

import type { AskMessage } from "../../../protocol/ask.ts";
import type { Line, LineChange } from "../../../protocol/lines.ts";
import type { EngineToPage } from "../../../protocol/messages.ts";
import type { SurfaceChange } from "../../../protocol/surface.ts";
import { boot } from "../../app.ts";
import type { PageCore } from "../../core.ts";
import type { DialogResult } from "../../dialogs.ts";
import {
  type LoadSpec,
  type MeasureLimits,
  measurePlan,
  reentryKs,
  reentrySweeps,
  REPEATS,
  secondsLeft,
  type SweepSpec,
  sweepValues,
} from "./measure-plan.ts";

// --------------------------------------------------------------------------
// Results

type Status = "PASS" | "FAIL" | "UNTESTED";

interface StepResult {
  n: string;
  title: string;
  status: Status;
  observed: string;
  mode: "auto" | "hand" | "-";
  ms: number | null;
  data?: unknown;
}

interface Progress {
  phase:
    | "first"
    | "after-reload"
    | "kill"
    | "measure-lpeg"
    | "measure-pcall"
    | "measure-run"
    | "done";
  token: string;
  startedAt: string;
  results: StepResult[];
  figures: Record<string, unknown>;
}

const STEPS: readonly (readonly [string, string, boolean])[] = [
  ["1", "Cross-origin isolated; the proxy sent the isolation headers", false],
  ["2", "The worker loads the VM with this engine's limits", false],
  [
    "3",
    "Through the proxy to the fake MUD: compressed, coloured line; prompt before its line ends",
    false,
  ],
  ["4", "A plugin trigger matches the line and calls a Lua function", false],
  ["5", "Note, SetVariable, GetVariable; the note appears", false],
  ["6", "A file and an SQLite row survive a page reload", false],
  ["7", "Input box: shown, text back to Lua; an overdue timer fires once after", false],
  ["8", "Miniwindow at the right place with the engine's pixels; hotspot click", false],
  ["9", "A replacement module loaded by name", false],
  ["10", "A runaway script stopped from the page; the next command works", false],
  [
    "11",
    "Limits: nesting, CallPlugin re-entry, lpeg captures at the limit and one above; at the " +
      "limit from deep nesting; nesting at the bottom of re-entry; the engine lives",
    false,
  ],
  [
    "O1",
    "Optional: the worker sleeps 60 s in a dialog; text back to Lua; connection open; lines " +
      "delivered in order",
    true,
  ],
  ["O2", "Optional: a second page of the site is refused", true],
  ["O3", "Optional: the module killed on purpose; the world reloads; connection kept", true],
  [
    "O4",
    "Optional: measurement on the VM's test build: nested lpeg captures from deep nesting, then " +
      "nested pcall, each until the module dies; the engine answers afterwards",
    true,
  ],
  [
    "O5",
    "Optional: the kill attempts on the production module through the real engine; each ends " +
      "in success or an ordinary Lua error, and a death is a finding",
    true,
  ],
];

/** The rows of the browser measurement run (`measurerun`). */
const MEASURE_STEPS: readonly (readonly [string, string, boolean])[] = [
  ["limits", "This engine's production limits, as the production module reports them", false],
  [
    "O5",
    "Kill attempts on the production module through the real engine; each ends in success or " +
      "an ordinary Lua error, and a death is a finding",
    false,
  ],
  ["pcall", `Nested pcall (Lua nesting) at death, in ${REPEATS} fresh page loads`, false],
  [
    "lpeg",
    `Nested lpeg captures at death, from 5 below the deepest Lua nesting, in ${REPEATS} fresh ` +
      "page loads",
    false,
  ],
  ["like", "SQLite LIKE and GLOB: wildcards at death, from shallow and deep Lua nesting", false],
  [
    "json",
    "SQLite JSON: nested arrays at death (its parser stops at 1,000), from shallow and deep Lua " +
      "nesting",
    false,
  ],
  ["expr", "SQLite expression depth at death, from deep Lua nesting", false],
  [
    "views",
    "SQLite views stacked on views at death, queried from deep Lua nesting: first use in a " +
      "fresh load, then rising in one load",
    false,
  ],
  ["reentry", "Re-entry through CallPlugin: calls at death for k = 0 and two values of k", false],
  ["parser", "Parser: nested function definitions at death, from deep Lua nesting", false],
];

const KEY = "webmush-skeleton";
const params = new URLSearchParams(location.search);
const MODE: "auto" | "hand" = params.get("mode") === "hand" ? "hand" : "auto";
const OPTIONAL = {
  O1: params.has("wait60"),
  O2: params.has("secondtab"),
  O3: params.has("kill"),
  O4: params.has("measure"),
  O5: params.has("attacks"),
};
/** The browser measurement run instead of the scenario. */
const MEASURE_RUN = params.has("measurerun");
/** Step 11's deep lpeg check kills the module on purpose (on the test build). */
const DIE_LIMITS = params.has("dielimits");
/** The worker takes the `other` column of limits whatever the browser. */
const FORCE_OTHER = params.has("forceother");
/** The worker keeps the store in memory, as a private window does. */
const NO_STORAGE = params.has("nostorage");
const FAST_STORAGE = params.has("faststorage");
/** How the engine is to reach its files in this run. */
const STORAGE_MODE = FAST_STORAGE ? "fast" : "file-worker";
/** How many nested captures the `dielimits` run matches: past what the VM's
 * 4 MB data stack holds (about 3,900 levels), so every engine dies. */
const DIE_CAPTURES = 5000;

// The port of the results receiver that `make serve` starts beside the
// proxy, from the address it prints. The page is cross-origin isolated, so
// it posts with CORS to that second port of this machine, which accepts it
// from this page's origin only.
const REPORT_PORT = /^\d{1,5}$/.test(params.get("report") ?? "") ? params.get("report") : null;

function loadProgress(): Progress {
  if (params.has("restart")) sessionStorage.removeItem(KEY);
  const saved = sessionStorage.getItem(KEY);
  if (saved !== null) {
    try {
      return JSON.parse(saved) as Progress;
    } catch {
      // start again
    }
  }
  return {
    phase: "first",
    token: `t${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`,
    startedAt: new Date().toISOString(),
    results: (MEASURE_RUN ? MEASURE_STEPS : STEPS).map(([n, title, optional]) => ({
      n,
      title,
      status: "UNTESTED" as Status,
      observed: optional ? "not run: optional, off by default" : "not reached",
      mode: "-" as const,
      ms: null,
    })),
    figures: {},
  };
}

const progress = loadProgress();
const save = (): void => sessionStorage.setItem(KEY, JSON.stringify(progress));

function record(
  n: string,
  status: Status,
  observed: string,
  extra: { mode?: "auto" | "hand" | "-"; ms?: number | null; data?: unknown } = {},
): void {
  const r = progress.results.find((x) => x.n === n);
  if (r === undefined) return;
  r.status = status;
  r.observed = observed;
  r.mode = extra.mode ?? "-";
  r.ms = extra.ms === undefined ? null : extra.ms === null ? null : Math.round(extra.ms);
  if (extra.data !== undefined) r.data = extra.data;
  save();
  render();
}

// --------------------------------------------------------------------------
// The results table

const table = document.getElementById("results") as HTMLTableSectionElement;
const json = document.getElementById("json") as HTMLTextAreaElement;
const banner = document.getElementById("banner") as HTMLElement;

function render(): void {
  table.replaceChildren(
    ...progress.results.map((r) => {
      const tr = document.createElement("tr");
      tr.className = r.status.toLowerCase();
      for (const v of [
        r.n,
        r.title,
        r.status,
        r.mode,
        r.ms === null ? "" : String(r.ms),
        r.observed,
      ]) {
        const td = document.createElement("td");
        td.textContent = v;
        tr.append(td);
      }
      return tr;
    }),
  );
  json.value = JSON.stringify(
    {
      page: "WebMUSH walking skeleton",
      userAgent: navigator.userAgent,
      mode: MEASURE_RUN ? "measure" : MODE,
      optional: OPTIONAL,
      startedAt: progress.startedAt,
      phase: progress.phase,
      stopped: stoppedReason,
      results: progress.results,
      figures: progress.figures,
    },
    null,
    2,
  );
}

/** Why the scenario stopped before its end, if it did. */
let stoppedReason: string | null = null;

function say(text: string): void {
  banner.textContent = text;
}

// --------------------------------------------------------------------------
// The guide: a panel fixed at the side of the window that always says what a
// person should do now. In an automatic run that is nothing at all (and how
// long a deliberate wait has left); in a run by hand it is the one action the
// page needs, with no time limit, and it changes as soon as the action is seen.

type GuideKind = "auto" | "idle" | "act" | "thanks" | "done" | "alert";

interface GuideState {
  kind: GuideKind;
  main: string;
  detail: string;
  /** Counts up from this moment (performance.now()) towards `goalMs`. */
  countFrom?: number;
  goalMs?: number;
  /** Counts down to this moment. */
  countTo?: number;
  countLabel?: string;
}

const guideEl = document.getElementById("guide") as HTMLElement;
const guideParts = {
  mode: document.getElementById("guide-mode") as HTMLElement,
  main: document.getElementById("guide-main") as HTMLElement,
  counter: document.getElementById("guide-counter") as HTMLElement,
  detail: document.getElementById("guide-detail") as HTMLElement,
  step: document.getElementById("guide-step") as HTMLElement,
  warning: document.getElementById("guide-warning") as HTMLElement,
};

const AUTO_MAIN = "Automatic run in progress. Do not type or click anything on this page.";
const AUTO_DETAIL =
  "The page answers its own dialogs and clicks the miniwindow itself. " +
  "If you answer a dialog, that step cannot be judged and is recorded as UNTESTED.";
const IDLE_MAIN = "Nothing to do; the page is working.";
const IDLE_DETAIL =
  "This panel will say so when the page needs you. There is no time limit " +
  "on anything you are asked to do.";

const MEASURE_MAIN = "Measurement run in progress. Do not type or click anything on this page.";
const MEASURE_DETAIL =
  "The page measures how deep this browser lets scripts nest by killing " +
  "the VM's test build on purpose, many times; the engine restarts after each death and the " +
  "page reloads itself between parts.";

let guideState: GuideState = MEASURE_RUN
  ? { kind: "auto", main: MEASURE_MAIN, detail: MEASURE_DETAIL }
  : MODE === "auto"
    ? { kind: "auto", main: AUTO_MAIN, detail: AUTO_DETAIL }
    : { kind: "idle", main: IDLE_MAIN, detail: IDLE_DETAIL };
let guideGeneration = 0;

function guideSet(state: GuideState): void {
  guideGeneration++;
  guideState = state;
  guideRender();
}

/** Back to the resting state: hands off (auto) or nothing to do (hand). */
function guideRest(): void {
  guideSet(
    MODE === "auto"
      ? { kind: "auto", main: AUTO_MAIN, detail: AUTO_DETAIL }
      : { kind: "idle", main: IDLE_MAIN, detail: IDLE_DETAIL },
  );
}

/** "Thanks, continuing" for a moment, then the resting state. */
function guideThanks(): void {
  guideSet({ kind: "thanks", main: "Thanks, continuing.", detail: "The page has seen it." });
  const g = guideGeneration;
  setTimeout(() => {
    if (guideGeneration === g) guideRest();
  }, 2500);
}

function guideWarn(text: string): void {
  guideParts.warning.textContent = text;
  guideParts.warning.hidden = text === "";
}

function guideRender(): void {
  const s = guideState;
  guideEl.className = `guide ${s.kind}`;
  guideParts.mode.textContent = MEASURE_RUN
    ? "MEASUREMENT RUN: hands off"
    : MODE === "auto"
      ? "AUTOMATIC RUN: hands off"
      : "RUN BY HAND: follow this panel";
  guideParts.main.textContent = s.main;
  guideParts.detail.textContent = s.detail;
  const now = performance.now();
  // The figure in large type, what it counts in small type under it.
  let figure = "",
    label = "";
  if (s.countFrom !== undefined) {
    const sec = Math.max(0, Math.floor((now - s.countFrom) / 1000));
    const goal = s.goalMs === undefined ? null : Math.round(s.goalMs / 1000);
    figure = `${sec} s`;
    label = goal === null ? "" : sec >= goal ? `${goal} s reached: go ahead` : `of ${goal} s`;
    guideParts.counter.classList.toggle("reached", goal !== null && sec >= goal);
  } else if (s.countTo !== undefined) {
    figure = `${Math.max(0, Math.ceil((s.countTo - now) / 1000))} s left`;
    label = s.countLabel ?? "";
    guideParts.counter.classList.remove("reached");
  }
  const big = document.createElement("span");
  big.className = "figure";
  big.textContent = figure;
  const small = document.createElement("span");
  small.className = "label";
  small.textContent = label;
  guideParts.counter.replaceChildren(big, small);
  guideParts.counter.hidden = figure === "";
}

setInterval(() => {
  if (guideState.countFrom !== undefined || guideState.countTo !== undefined) guideRender();
}, 200);

(document.getElementById("copy") as HTMLButtonElement).addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(json.value);
    say("Results copied.");
  } catch {
    json.select();
    say("Select-all done: copy with the keyboard (the browser refused the clipboard).");
  }
});

// --------------------------------------------------------------------------
// Watching the worker

interface Seen {
  readonly t: number;
  readonly m: EngineToPage;
}

const seen: Seen[] = [];
const lineText = new Map<number, string>();
const lineRecord = new Map<number, Line>();
/** Every note this scenario's plugin wrote, with when it arrived. */
const notes: { t: number; text: string }[] = [];
const latin1 = new TextDecoder("windows-1252");

function watch(core: PageCore): void {
  const original = core.receive.bind(core);
  core.receive = (value: unknown) => {
    const t = performance.now();
    const m = value as EngineToPage;
    if (typeof value === "object" && value !== null && "kind" in value) {
      if (m.kind === "surface" && m.change.op === "pixels") {
        // The page takes these bytes over; keep a copy to compare with.
        seen.push({ t, m: { ...m, change: { ...m.change, rgba: m.change.rgba.slice() } } });
      } else seen.push({ t, m });
      if (m.kind === "lines") onLines(t, m.changes);
    }
    original(value);
  };
  // Every answer to a dialog, whether the page gave it or a person did
  // through the dialog's own controls (which call answerDialog too).
  const answer = core.answerDialog.bind(core);
  core.answerDialog = (result: DialogResult) => {
    answers.push({
      t: performance.now(),
      byPage: pageAnswering,
      status: result.status,
      text:
        result.status !== "answered"
          ? null
          : result.value instanceof Uint8Array
            ? latin1.decode(result.value)
            : String(result.value),
    });
    answer(result);
  };
}

/** Answers given to dialogs: when, by whom, and what. */
const answers: { t: number; byPage: boolean; status: string; text: string | null }[] = [];
/** True only while the page itself is answering a dialog. */
let pageAnswering = false;

function onLines(t: number, changes: readonly LineChange[]): void {
  for (const c of changes) {
    if (c.op !== "open" && c.op !== "finish") continue;
    const text = latin1.decode(c.line.text);
    lineText.set(c.line.id, text);
    lineRecord.set(c.line.id, c.line);
    if (c.op === "finish" && text.startsWith("skeleton: ")) {
      notes.push({ t, text: text.slice("skeleton: ".length) });
    }
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function until<T>(
  what: string,
  test: () => T | null | undefined | false,
  ms = 10000,
): Promise<T> {
  const end = performance.now() + ms;
  for (;;) {
    const v = test();
    if (v !== null && v !== undefined && v !== false) return v;
    if (performance.now() > end) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await sleep(25);
  }
}

const noteAfter = (t: number, re: RegExp) => notes.find((n) => n.t >= t && re.test(n.text));
const messages = <K extends EngineToPage["kind"]>(kind: K, after = 0) =>
  seen.filter((s) => s.t >= after && s.m.kind === kind) as {
    t: number;
    m: Extract<EngineToPage, { kind: K }>;
  }[];

/** Sends a typed command and returns when it was sent. */
function type(core: PageCore, text: string): number {
  const t = performance.now();
  core.sendCommand(text);
  return t;
}

async function command(core: PageCore, text: string, re: RegExp, ms = 10000) {
  const t = type(core, text);
  const n = await until(`a note matching ${re} after "${text}"`, () => noteAfter(t, re), ms);
  return { sent: t, note: n, match: re.exec(n.text) as RegExpExecArray };
}

// --------------------------------------------------------------------------
// The browser engine, and the limits the table gives it

function pageEngine(): "chromium" | "firefox" | "other" {
  if (FORCE_OTHER) return "other";
  const ua = navigator.userAgent;
  if (/\b(iPhone|iPad|iPod)\b/.test(ua)) return "other";
  if (/\bFirefox\/\d/.test(ua)) return "firefox";
  if (/\b(Chrome|Chromium)\/\d/.test(ua)) return "chromium";
  return "other";
}

const TABLE = {
  chromium: {
    luaNesting: 200,
    parserNesting: 200,
    sqliteExpressionDepth: 249,
    lpegCaptureNesting: 200,
    reentryCap: 16,
  },
  firefox: {
    luaNesting: 200,
    parserNesting: 200,
    sqliteExpressionDepth: 437,
    lpegCaptureNesting: 200,
    reentryCap: 16,
  },
  other: {
    luaNesting: 30,
    parserNesting: 79,
    sqliteExpressionDepth: 79,
    lpegCaptureNesting: 40,
    reentryCap: 6,
  },
} as const;

/** The limits the worker of this page load logged ("vm limits {...}"), or null. */
function loggedLimits(): Record<string, unknown> | null {
  const line = seen
    .map((s) => s.m)
    .find((m) => m.kind === "log" && m.text.startsWith("vm limits "));
  if (line === undefined) return null;
  return JSON.parse((line as { text: string }).text.slice("vm limits ".length)) as Record<
    string,
    unknown
  >;
}

// --------------------------------------------------------------------------
// Steps

async function step(n: string, run: () => Promise<void>): Promise<void> {
  const r = progress.results.find((x) => x.n === n);
  say(`Step ${n}: ${r?.title ?? ""}…`);
  guideParts.step.textContent = `Now: step ${n}, ${r?.title ?? ""}`;
  try {
    await run();
  } catch (e) {
    record(n, "FAIL", `${e instanceof Error ? e.message : String(e)}`);
  }
}

function headerCheck(): Promise<void> {
  return step("1", async () => {
    const isolated = globalThis.crossOriginIsolated === true;
    const r = await fetch(location.href, { cache: "no-store" });
    const h = {
      coop: r.headers.get("cross-origin-opener-policy"),
      coep: r.headers.get("cross-origin-embedder-policy"),
      corp: r.headers.get("cross-origin-resource-policy"),
    };
    const ok =
      isolated && h.coop === "same-origin" && h.coep === "require-corp" && h.corp === "same-origin";
    record(
      "1",
      ok ? "PASS" : "FAIL",
      `crossOriginIsolated ${isolated}; headers ${JSON.stringify(h)}`,
    );
  });
}

/** Reloads the page, keeping the progress just saved; never returns. */
async function reloadPage(): Promise<never> {
  save();
  await sleep(500);
  // Reload without `restart`, which would forget the progress just saved.
  const next = new URL(location.href);
  next.searchParams.delete("restart");
  if (next.href === location.href) location.reload();
  else location.replace(next.href);
  return await new Promise<never>(() => {});
}

/**
 * Starts the engine's worker: on the module (`module`), or on the VM's test
 * build with the Lua nesting limit raised (`killable`: the kill step and the
 * nested-pcall measurement) or with this engine's limits (`testbuild`: the
 * nested-capture measurement, and every step of a `dielimits` run).
 */
async function startEngine(
  build: "module" | "killable" | "testbuild" = DIE_LIMITS ? "testbuild" : "module",
): Promise<PageCore> {
  const root = document.getElementById("webmush") as HTMLElement;
  const t0 = performance.now();
  const worker =
    `../../../engine/worker.js?skeleton${build === "module" ? "" : `&${build}`}` +
    (FORCE_OTHER ? "&forceother" : "") +
    (NO_STORAGE ? "&nostorage" : "");
  const core = await boot(root, new URL(worker, location.href), { storage: STORAGE_MODE });
  watch(core);
  await until(
    "ready or failed",
    () => core.view.phase === "ready" || core.view.phase === "failed",
    30000,
  );
  progress.figures["readyMs"] = Math.round(performance.now() - t0);
  if (core.view.phase === "failed") {
    throw new Error(`the engine failed to start: ${core.view.failure}`);
  }
  return core;
}

function limitsCheck(): Promise<void> {
  return step("2", async () => {
    const line = await until("the worker's limits log line", () =>
      seen.map((s) => s.m).find((m) => m.kind === "log" && m.text.startsWith("vm limits ")),
    );
    const limits = JSON.parse((line as { text: string }).text.slice("vm limits ".length)) as Record<
      string,
      unknown
    >;
    progress.figures["limits"] = limits;
    progress.figures["storage"] = STORAGE_MODE;
    if (FORCE_OTHER) progress.figures["forcedColumn"] = "other";
    if (DIE_LIMITS) progress.figures["dieLimits"] = DIE_CAPTURES;
    const expect = pageEngine();
    const row = TABLE[expect];
    const ok =
      limits["column"] === expect &&
      limits["luaNesting"] === row.luaNesting &&
      limits["parserNesting"] === row.parserNesting &&
      limits["sqliteExpressionDepth"] === row.sqliteExpressionDepth &&
      limits["lpegCaptureNesting"] === row.lpegCaptureNesting &&
      limits["reentryCap"] === row.reentryCap;
    record(
      "2",
      ok ? "PASS" : "FAIL",
      (FORCE_OTHER ? "LIMITS COLUMN FORCED to other for testing (forceother); " : "") +
        (DIE_LIMITS ? "on the VM's test build for the dielimits run; " : "") +
        `worker detected ${String(limits["detected"])} (column ${String(limits["column"])}; ` +
        `the page expected ${expect}); limits ${JSON.stringify(limits)}`,
      { ms: progress.figures["readyMs"] as number },
    );
  });
}

async function openAndConnect(core: PageCore): Promise<void> {
  const w = core.view.worlds.find((x) => x.name === "Skeleton MUD");
  if (w === undefined) {
    throw new Error(
      `no Skeleton MUD among the worlds: ${core.view.worlds.map((x) => x.name).join(", ")}`,
    );
  }
  const t0 = performance.now();
  core.openWorld(w.file);
  await until(
    "the world to open",
    () => {
      const s = core.view.world.state;
      if (s === "failed") {
        throw new Error(`the world did not open: ${JSON.stringify(core.view.world)}`);
      }
      return s === "open";
    },
    30000,
  );
  progress.figures["openMs"] = Math.round(performance.now() - t0);
  const t1 = performance.now();
  core.connect();
  await until(
    "the connection",
    () => {
      const c = core.view.connection;
      if (c.state === "closed")
        throw new Error(`the connection closed: ${JSON.stringify(c.reason)}`);
      return c.state === "connected";
    },
    15000,
  );
  progress.figures["connectMs"] = Math.round(performance.now() - t1);
}

/** RGB 0x00BBGGRR as CSS `rgb(r, g, b)`. */
const cssOf = (bgr: number): string =>
  `rgb(${bgr & 255}, ${(bgr >> 8) & 255}, ${(bgr >> 16) & 255})`;

function spanColour(lineId: number, word: string): string | null {
  const el = document.querySelector(`.lines [data-id="${lineId}"]`);
  if (el === null) return null;
  for (const s of el.querySelectorAll("span")) {
    if (s.textContent?.includes(word) && s.children.length === 0) return getComputedStyle(s).color;
  }
  return null;
}

function runAt(line: Line, offset: number) {
  let at = 0;
  for (const r of line.runs) {
    if (offset < at + r.length) return r;
    at += r.length;
  }
  return null;
}

async function mudLine(): Promise<void> {
  await step("3", async () => {
    const id = await until(
      "the dragon line",
      () => {
        for (const [k, v] of lineText)
          if (v === "The dragon breathes fire." && finished(k)) return k;
        return null;
      },
      15000,
    );
    const line = lineRecord.get(id) as Line;
    const text = lineText.get(id) as string;
    const dragon = runAt(line, text.indexOf("dragon"));
    const fire = runAt(line, text.indexOf("fire"));
    // The page draws at its next frame: wait for the line to be in the DOM.
    const domDragon = await until("the line in the page", () => spanColour(id, "dragon"), 3000);
    const domFire = spanColour(id, "fire");
    // MUSHclient's default ANSI colours: bold red is RGB 255,0,0; green is 0,128,0.
    const want = { dragon: 0x0000ff, fire: 0x008000 };
    const welcome = [...lineText.values()].find((v) => v.startsWith("Welcome to the skeleton MUD"));
    const compressed = welcome?.includes("(compressed)") === true;
    const coloursOk =
      dragon?.fore === want.dragon &&
      fire?.fore === want.fire &&
      domDragon === cssOf(want.dragon) &&
      domFire === cssOf(want.fire);
    // The prompt: open (no line ending yet) and in the DOM before it was finished.
    await until("the prompt's line to end", () => promptSeen?.finishedAt ?? null, 5000).catch(
      () => null,
    );
    const prompt = promptSeen as typeof promptSeen;
    // "Before its line ends" needs the line to have ended as well.
    const promptOk = prompt !== null && prompt.shownBeforeFinish && prompt.finishedAt !== null;
    record(
      "3",
      coloursOk && compressed && promptOk ? "PASS" : "FAIL",
      `welcome: ${JSON.stringify(welcome)}; engine colours dragon ${hex(dragon?.fore)} fire ` +
        `${hex(fire?.fore)}, page shows dragon ${domDragon} fire ${domFire} (want ` +
        `${cssOf(want.dragon)}, ${cssOf(want.fire)}); prompt ${
          prompt === null
            ? "never seen open"
            : `seen open, in the DOM before its ` +
              `line ended: ${prompt.shownBeforeFinish}, line ended ${
                prompt.finishedAt === null
                  ? "not yet"
                  : `${Math.round(prompt.finishedAt - prompt.openAt)} ms later`
              }`
        }`,
      { ms: progress.figures["connectMs"] as number },
    );
  });
}

const hex = (n: number | undefined): string =>
  n === undefined ? "none" : `0x${n.toString(16).padStart(6, "0")}`;

const finished = (id: number): boolean =>
  seen.some(
    (s) => s.m.kind === "lines" && s.m.changes.some((c) => c.op === "finish" && c.line.id === id),
  );

/** The first prompt: when it was seen open, whether the DOM showed it before its line ended. */
let promptSeen: {
  connectedAt: number;
  openAt: number;
  finishedAt: number | null;
  shownBeforeFinish: boolean;
} | null = null;

function watchPrompt(): void {
  const connectedAt = performance.now();
  const id = setInterval(() => {
    if (promptSeen === null) {
      for (const s of seen) {
        if (s.m.kind !== "lines") continue;
        for (const c of s.m.changes) {
          if (
            promptSeen === null &&
            c.op === "open" &&
            latin1.decode(c.line.text).startsWith("<skeleton>")
          ) {
            promptSeen = { connectedAt, openAt: s.t, finishedAt: null, shownBeforeFinish: false };
            promptId = c.line.id;
          }
        }
      }
    } else if (promptSeen.finishedAt === null && promptId !== null && !finished(promptId)) {
      // Still open: is it on the page already?
      const el = document.querySelector(`.lines [data-id="${promptId}"]`);
      if (el !== null && (el.textContent ?? "").includes("<skeleton>")) {
        promptSeen.shownBeforeFinish = true;
      }
    } else if (promptSeen.finishedAt === null && promptId !== null) {
      promptSeen.finishedAt =
        seen.find(
          (s) =>
            s.m.kind === "lines" &&
            s.m.changes.some((c) => c.op === "finish" && c.line.id === promptId),
        )?.t ?? null;
      clearInterval(id);
    }
  }, 20);
}
let promptId: number | null = null;

async function triggerAndNote(core: PageCore): Promise<void> {
  let note: { t: number; text: string } | undefined;
  await step("4", async () => {
    note = await until("the trigger's note", () => noteAfter(0, /^trigger=/), 10000);
    const ok = /^trigger=dragon creature=dragon breath=fire$/.test(note.text);
    record("4", ok ? "PASS" : "FAIL", `the trigger's function wrote: "${note.text}"`);
  });
  await step("5", async () => {
    if (note === undefined) throw new Error("no note from the trigger");
    const shown = await until(
      "the note in the page",
      () =>
        [...document.querySelectorAll(".lines .line")].some((el) =>
          (el.textContent ?? "").includes(`skeleton: ${note?.text}`),
        ),
      3000,
    ).catch(() => false);
    const reply = await core.requests.request({
      op: "getItem",
      type: "variable",
      owner: "5ce1e7005ce1e7005ce1e700",
      name: new TextEncoder().encode("creature"),
    });
    const held =
      reply.outcome === "ok" ? latin1.decode(reply.result.item["contents"] as Uint8Array) : null;
    const ok = /creature=dragon breath=fire/.test(note.text) && shown && held === "dragon";
    record(
      "5",
      ok ? "PASS" : "FAIL",
      `GetVariable returned what SetVariable set (note: "${note.text}"); note shown in the ` +
        `page: ${shown}; the engine holds the variable as "${held}" (getItem request)`,
    );
  });
}

/**
 * What `ready` said is degraded, and which of it a test hook forced. With no
 * storage nothing survives a reload, so step 6 cannot be tested: UNTESTED,
 * saying whether the browser or the test hook took the storage away.
 */
function storageWords(): { readonly none: boolean; readonly words: string } {
  const ready = seen.map((s) => s.m).find((m) => m.kind === "ready") as
    | { degraded: string[]; forced?: string[] }
    | undefined;
  const degraded = ready?.degraded ?? [];
  const forced = ready?.forced ?? [];
  const none = degraded.includes("no-storage");
  return {
    none,
    words:
      `degraded: ${JSON.stringify(degraded)}` +
      (forced.length > 0 ? `; forced by the test hook: ${JSON.stringify(forced)}` : ""),
  };
}

async function storeBeforeReload(core: PageCore): Promise<void> {
  await step("6", async () => {
    const degraded = seen.map((s) => s.m).find((m) => m.kind === "ready") as
      | { degraded: string[]; forced?: string[] }
      | undefined;
    progress.figures["degraded"] = degraded?.degraded ?? null;
    if (degraded?.forced !== undefined) progress.figures["forced"] = degraded.forced;
    await command(core, `skel store ${progress.token}`, new RegExp(`^stored=${progress.token}$`));
    record("6", "UNTESTED", `stored "${progress.token}"; reloading the page to read it back`);
    progress.phase = "after-reload";
    say("Reloading the page (the scenario continues after the reload)…");
    await reloadPage();
  });
}

async function checkAfterReload(core: PageCore): Promise<void> {
  await step("6", async () => {
    const r = await command(core, "skel check", /^file=(\S+) row=(\S+)$/);
    const storage = storageWords();
    const ok = r.match[1] === progress.token && r.match[2] === progress.token;
    // Where it failed, what the engine said about it since the reload.
    const said = seen
      .map((s) => s.m)
      .filter((m) => m.kind === "log" && (m.level === "warning" || m.level === "error"))
      .map((m) => (m as { text: string }).text);
    const what =
      `after the reload the file holds "${r.match[1]}" and the newest row ` +
      `"${r.match[2]}" (written: "${progress.token}"); ${storage.words}` +
      (ok
        ? ""
        : `; the engine's warnings since the reload: ` +
          (said.length === 0 ? "none" : said.slice(0, 8).join(" | ")));
    if (storage.none) {
      record("6", "UNTESTED", `there is no storage to survive a reload; ${what}`);
      return;
    }
    record("6", ok ? "PASS" : "FAIL", what);
  });
}

/** What happened to one dialog. */
interface DialogOutcome {
  ask: { t: number; m: AskMessage };
  /** When the dialog was on the page. */
  shownAt: number;
  /** When it was answered (by the page or a person), or when the worker resumed if nobody
   * answered through the dialog (the stop control, say). */
  answeredAt: number;
  /** When the worker said it had resumed. */
  resumedAt: number;
  /** What the answer held, as the dialog sent it. */
  typed: string | null;
  status: string;
  /** Auto mode only: the dialog ended before the page answered it. */
  byPerson: boolean;
  /** A lower bound on how long the worker slept: from the ask's arrival (the worker was
   * already asleep) to the answer (the worker could not wake before it). */
  sleptMs: number;
}

/**
 * Waits for the next dialog, then answers it after `holdMs` (auto), or asks a
 * person to answer it once a counter reaches `holdMs` (hand). In auto mode a
 * dialog that ends before the page answers it was ended by a person, and the
 * outcome says so instead of being judged.
 */
async function dialog(
  core: PageCore,
  after: number,
  answer: string,
  holdMs: number,
  what: string,
): Promise<DialogOutcome> {
  const ask = await until("the dialog", () => messages("ask", after)[0], 10000);
  const shownAt = await until("the dialog on the page", () =>
    document.querySelector(".dialog-layer *") !== null && core.view.dialog !== null
      ? performance.now()
      : null,
  );
  const resumedSince = () => messages("resumed", after)[0];
  const personSince = () => answers.find((a) => a.t >= after && !a.byPage);
  const holdS = Math.round(holdMs / 1000);
  if (MODE === "auto") {
    guideSet({
      kind: "auto",
      main: AUTO_MAIN,
      detail:
        `${what} The dialog stays open ${holdS} s on purpose; the page then answers it ` +
        "itself. Do not type in it.",
      countTo: shownAt + holdMs,
      countLabel: "until the page answers the dialog",
    });
    await until(
      "the hold to end or the dialog to close",
      () => performance.now() >= shownAt + holdMs || resumedSince() || personSince(),
      holdMs + 10000,
    );
    if (resumedSince() === undefined && personSince() === undefined && core.view.dialog !== null) {
      pageAnswering = true;
      try {
        core.answerDialog({ status: "answered", value: new TextEncoder().encode(answer) });
      } finally {
        pageAnswering = false;
      }
    }
    guideRest();
  } else {
    guideSet({
      kind: "act",
      main:
        `Wait until this counter reaches ${holdS} seconds, then type anything in the ` +
        "box and press OK.",
      detail:
        `${what} There is no time limit: waiting longer is fine. Next: the page checks ` +
        "that Lua got your text, then carries on by itself.",
      countFrom: shownAt,
      goalMs: holdMs,
    });
    await until("the person's answer", resumedSince, Number.POSITIVE_INFINITY);
    guideThanks();
  }
  const resumed = await until("resumed", resumedSince, 10000);
  const first = answers.find((a) => a.t >= after);
  const answeredAt = first?.t ?? resumed.t;
  const byPerson = MODE === "auto" && first?.byPage !== true;
  if (byPerson) {
    guideWarn(
      `A dialog was answered by hand during this automatic run (${
        what.split(":")[0]
      }), so that step is recorded as UNTESTED. Please do not touch the page; run it again ` +
        "afterwards.",
    );
  }
  return {
    ask: ask as { t: number; m: AskMessage },
    shownAt,
    answeredAt,
    resumedAt: resumed.t,
    typed: first?.text ?? null,
    status: resumed.m.status,
    byPerson,
    sleptMs: answeredAt - ask.t,
  };
}

const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;

/** The UNTESTED wording for a dialog a person ended during an automatic run. */
const answeredByPerson = (d: DialogOutcome): string =>
  `answered by a person after ${seconds(
    d.answeredAt - d.shownAt,
  )} during an automatic run; run again without touching the page`;

async function inputBox(core: PageCore): Promise<void> {
  await step("7", async () => {
    const t = type(core, `skel ask ${MODE}`);
    const d = await dialog(
      core,
      t,
      "skeleton answer 42",
      7000,
      "Step 7: an input box, with a 2-second timer coming due while it is open.",
    );
    if (d.byPerson) {
      await command(core, "skel tickoff", /^ticks=/);
      record("7", "UNTESTED", answeredByPerson(d), { mode: MODE, ms: d.sleptMs });
      return;
    }
    const back = await until("the input box's note", () => noteAfter(t, /^inputbox=/), 10000);
    // The tick windows start when the worker resumed, whenever that was.
    const r0 = d.resumedAt;
    await until("2.5 s after the worker resumed", () => performance.now() >= r0 + 2500, 10000);
    const tick = (n: { text: string }) => /^tick=/.test(n.text);
    const during = notes.filter((n) => n.t >= d.ask.t && n.t <= r0 && tick(n));
    const ticks = notes.filter((n) => n.t > r0 && n.t <= r0 + 2500 && tick(n));
    const firstWindow = ticks.filter((n) => n.t - r0 < 1900);
    await command(core, "skel tickoff", /^ticks=/);
    const facts =
      `dialog "${d.ask.m.request.type}" shown ${Math.round(d.shownAt - t)} ms after ` +
      `the command; the worker slept at least ${Math.round(d.sleptMs)} ms (ask to answer); ` +
      `answer ${d.status} "${d.typed}"; Lua got "${back.text}"; timer (2 s) ticks while ` +
      `asleep: ${during.length}; in the 1.9 s after the worker resumed: ${firstWindow.length} ` +
      `(first ${ticks[0] === undefined ? "none" : `${Math.round(ticks[0].t - r0)} ms after`}); ` +
      `in the 2.5 s after: ${ticks.length}`;
    // The timer must have come due at least twice while the worker slept,
    // or "fires once, not once per missed interval" is not what was tested.
    if (MODE === "hand" && d.sleptMs < 4500) {
      record(
        "7",
        "UNTESTED",
        `answered after ${seconds(d.sleptMs)}, before the timer had come due twice; ` +
          `wait for the counter to reach 7 s; ${facts}`,
        { mode: MODE, ms: d.sleptMs },
      );
      return;
    }
    if (MODE === "hand" && d.status !== "answered") {
      record("7", "UNTESTED", `the dialog was ${d.status}, not answered; ${facts}`, {
        mode: MODE,
        ms: d.sleptMs,
      });
      return;
    }
    const ok =
      d.status === "answered" &&
      d.typed !== null &&
      back.text === `inputbox=[${d.typed}]` &&
      d.ask.m.request.type === "inputbox" &&
      during.length === 0 &&
      firstWindow.length === 1 &&
      d.sleptMs >= 4500;
    record("7", ok ? "PASS" : "FAIL", facts, { mode: MODE, ms: d.sleptMs });
  });
}

async function miniwindow(core: PageCore): Promise<void> {
  await step("8", async () => {
    const t = type(core, "skel window");
    const note = await until("the window's note", () => noteAfter(t, /^window=/), 10000);
    const changes = () => messages("surface", t).map((s) => s.m.change) as SurfaceChange[];
    const created = await until("the surface", () => changes().find((c) => c.op === "create"));
    const pixels = await until("its pixels", () =>
      changes()
        .filter((c) => c.op === "pixels")
        .at(-1),
    );
    await until("shown", () => changes().find((c) => c.op === "show"));
    if (created.op !== "create" || pixels.op !== "pixels") {
      throw new Error("unexpected surface changes");
    }
    await sleep(300);
    const canvas = await until("the canvas", () =>
      document.querySelector<HTMLCanvasElement>(
        `canvas.surface[data-surface="${created.surface}"]`,
      ),
    );
    const ctx = canvas.getContext("2d") as CanvasRenderingContext2D;
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    let differ = 0;
    for (let i = 0; i < pixels.rgba.length; i++) if (img[i] !== pixels.rgba[i]) differ++;
    const area = document.querySelector(".output-area") as HTMLElement;
    const a = area.getBoundingClientRect();
    const c = canvas.getBoundingClientRect();
    const at = { left: Math.round(c.left - a.left), top: Math.round(c.top - a.top) };
    const placed = created.placement;
    const m = /pixel_20_20=([0-9A-F]{6}) pixel_5_5=([0-9A-F]{6})/.exec(note.text);
    const pix = (x: number, y: number): number => {
      const i = (y * canvas.width + x) * 4;
      return (img[i] ?? 0) | ((img[i + 1] ?? 0) << 8) | ((img[i + 2] ?? 0) << 16);
    };
    const luaSays = m === null ? null : [parseInt(m[1] ?? "", 16), parseInt(m[2] ?? "", 16)];
    const pixelsOk =
      differ === 0 &&
      canvas.width === 160 &&
      canvas.height === 60 &&
      luaSays !== null &&
      pix(20, 20) === luaSays[0] &&
      pix(5, 5) === luaSays[1] &&
      luaSays[0] === 0x0000ff;
    const placeOk = at.left === 20 && at.top === 30 && placed.left === 20 && placed.top === 30;
    // Text pixels: anything in the text's box that is not the background.
    let textPixels = 0;
    for (let y = 20; y < 40; y++) {
      for (let x = 80; x < 155; x++) if (pix(x, y) !== 0x202020) textPixels++;
    }
    progress.figures["miniwindowText"] = { nonBackgroundPixels: textPixels, note: note.text };
    // The click: on the red rectangle, through the page's own pointer handling.
    // Every pointer-down on the output area is timed, so that the time from
    // the click to the script's callback can be told apart from the time a
    // person took to click.
    const downs: number[] = [];
    const onDown = () => downs.push(performance.now());
    area.addEventListener("pointerdown", onDown, true);
    const tc = performance.now();
    let clickMode: "auto" | "hand" = MODE;
    let marker: HTMLElement | null = null;
    if (MODE === "auto") {
      const x = a.left + 20 + 30,
        y = a.top + 30 + 30;
      for (const kind of ["pointermove", "pointerdown", "pointerup"]) {
        try {
          area.dispatchEvent(
            new PointerEvent(kind, {
              clientX: x,
              clientY: y,
              button: 0,
              buttons: kind === "pointerdown" ? 1 : 0,
              pointerId: 1,
              bubbles: true,
            }),
          );
        } catch (e) {
          progress.figures["pointerDispatch"] = String(e);
        }
        await sleep(50);
      }
    } else {
      clickMode = "hand";
      marker = markTarget(area, placed.left + 10, placed.top + 10, 60, 40);
      guideSet({
        kind: "act",
        main: "Click the red rectangle.",
        detail:
          "It is in the black output area below the results, outlined in yellow with " +
          "an arrow pointing at it. There is no time limit. Next: the page checks that the " +
          "script saw the click, then carries on by itself.",
      });
    }
    let down: { t: number; text: string };
    let up: { t: number; text: string };
    try {
      down = await until(
        "the hotspot's mouse-down",
        () => noteAfter(tc, /^hotspot=hs event=down/),
        MODE === "auto" ? 5000 : Number.POSITIVE_INFINITY,
      );
      up = await until(
        "the hotspot's mouse-up",
        () => noteAfter(tc, /^hotspot=hs event=up/),
        MODE === "auto" ? 5000 : Number.POSITIVE_INFINITY,
      );
    } finally {
      area.removeEventListener("pointerdown", onDown, true);
      marker?.remove();
    }
    if (MODE === "hand") guideThanks();
    // The pointer-down that led to the callback: the last one before it arrived.
    const clickAt = downs.filter((x) => x <= down.t).at(-1) ?? null;
    const ok = pixelsOk && placeOk && clickAt !== null;
    record(
      "8",
      ok ? "PASS" : "FAIL",
      `surface ${created.surface} ${canvas.width}x${canvas.height} placed ${JSON.stringify(
        placed,
      )}, ` +
        `drawn at ${at.left},${at.top} in the output area; ${pixels.rgba.length / 4} pixels ` +
        `sent, ${differ} bytes differ from the canvas read back; Lua's WindowGetPixel ` +
        `${m?.[1]}, ${m?.[2]} = canvas ${pix(20, 20)
          .toString(16)
          .padStart(6, "0")
          .toUpperCase()}, ` +
        `${pix(5, 5).toString(16).padStart(6, "0").toUpperCase()}; text box non-background ` +
        `pixels ${textPixels}; hotspot callbacks: "${down.text}", "${up.text}"; ` +
        (clickAt === null
          ? "no pointer-down on the output area was seen before the callback"
          : `the click came ${Math.round(clickAt - tc)} ms after the page asked for it; ` +
            `the script's mouse-down callback arrived ${Math.round(
              down.t - clickAt,
            )} ms after the click`),
      { mode: clickMode, ms: clickAt === null ? null : down.t - clickAt },
    );
  });
}

/** Outlines a rectangle of the output area (its own coordinates) with an
 * arrow pointing at it; nothing in it takes the pointer. */
function markTarget(area: HTMLElement, left: number, top: number, w: number, h: number) {
  const box = document.createElement("div");
  box.className = "skeleton-target";
  const pad = 6;
  box.style.left = `${left - pad}px`;
  box.style.top = `${top - pad}px`;
  box.style.width = `${w + 2 * pad}px`;
  box.style.height = `${h + 2 * pad}px`;
  const arrow = document.createElement("div");
  arrow.className = "skeleton-arrow";
  arrow.textContent = "← click the red rectangle";
  // To the right of the miniwindow, level with the rectangle.
  arrow.style.left = `${left + w + 120}px`;
  arrow.style.top = `${top + h / 2 - 12}px`;
  const wrap = document.createElement("div");
  wrap.className = "skeleton-marker";
  wrap.append(box, arrow);
  area.append(wrap);
  area.scrollIntoView({ block: "center" });
  return wrap;
}

async function replacementModule(core: PageCore): Promise<void> {
  await step("9", async () => {
    const r = await command(core, "skel module", /^module=/);
    const ok =
      /^module=webmush\.selftest add=5 shout=HI! unbuilt=.*not_here is not implemented in WebMUSH yet/.test(
        r.note.text,
      );
    record("9", ok ? "PASS" : "FAIL", `require "webmush.selftest": ${r.note.text}`);
  });
}

async function runaway(core: PageCore): Promise<void> {
  await step("10", async () => {
    const t = type(core, "skel spin");
    await sleep(500);
    let replied: number | null = null;
    void core.requests.request({ op: "storageUsage" }).then(() => (replied = performance.now()));
    await sleep(1000);
    const busy = replied === null;
    const stopAt = performance.now();
    (document.querySelector("button.stop") as HTMLButtonElement).click();
    const stopped = await until(
      "the stopped notice",
      () => messages("notify", t).find((s) => s.m.notice.notice === "stopped"),
      5000,
    );
    await until("the request's late reply", () => replied, 5000);
    const pong = await command(core, "skel ping", /^pong$/);
    const ok = busy && stopped !== undefined && pong !== undefined;
    record(
      "10",
      ok ? "PASS" : "FAIL",
      `a request sent while the script ran got no reply for 1 s: ${busy}; stopped notice ` +
        `${Math.round(stopped.t - stopAt)} ms after Stop (${stoppedWhat(stopped.m.notice)}); ` +
        `the request answered ${Math.round(
          (replied as unknown as number) - stopAt,
        )} ms after Stop; next command: "${pong.note.text}"`,
      { ms: stopped.t - stopAt },
    );
  });
}

function stoppedWhat(
  n: EngineToPage & { kind: "notify" } extends { notice: infer N } ? N : never,
): string {
  if (n.notice !== "stopped") return n.notice;
  return `${n.source.item.type} "${latin1.decode(n.source.item.name)}"`;
}

/** The module died while the page waited for a note. */
class Died extends Error {
  readonly description: string;
  readonly t: number;
  constructor(description: string, t: number) {
    super(`the module died: ${description}`);
    this.description = description;
    this.t = t;
  }
}

/** Waits for a note after `t`; throws Died if the module dies first. */
function noteOrDeath(t: number, re: RegExp, what: string, ms = 30000) {
  return until(
    what,
    () => {
      const n = noteAfter(t, re);
      if (n !== undefined) return n;
      const d = messages("engineRestarting", t)[0];
      if (d !== undefined) throw new Died(d.m.description, d.t);
      return null;
    },
    ms,
  );
}

/**
 * After a death: waits for the engine's restart, enables again the alias the
 * engine disabled because it was running (the scenario's commands all go
 * through it), and checks that the plugin answers. Returns what it saw.
 */
async function recover(core: PageCore, died: Died): Promise<string> {
  const restarted = await until(
    "the engine's restart",
    () => messages("engineRestarted", died.t)[0],
    60000,
  );
  const d = restarted.m.disabled;
  let enabled = "nothing was disabled";
  if (d !== null && d.item.type === "alias") {
    const r = await core.requests.request({
      op: "enableItem",
      type: "alias",
      owner: d.plugin?.id ?? null,
      name: d.item.name,
      enabled: true,
    });
    enabled = `alias "${latin1.decode(d.item.name)}" was disabled; enabling it again: ${r.outcome}`;
  } else if (d !== null) {
    enabled = `${d.item.type} "${latin1.decode(d.item.name)}" was disabled`;
  }
  const pong = await command(core, "skel ping", /^pong$/, 10000).then(
    (p) => `then "${p.note.text}"`,
    (e: unknown) => `no pong: ${e instanceof Error ? e.message : String(e)}`,
  );
  return `engine restarted ${Math.round(restarted.t - died.t)} ms later; ${enabled}; ${pong}`;
}

async function limits(core: PageCore): Promise<void> {
  await step("11", async () => {
    const lim = progress.figures["limits"] as
      | { luaNesting: number; reentryCap: number; lpegCaptureNesting: number }
      | undefined;
    // The lpeg limit is the one the worker reported; every check below is
    // made against it.
    const k = lim?.lpegCaptureNesting ?? NaN;
    const parts: string[] = [];
    const deaths: string[] = [];
    let ok = lim !== undefined;
    // Runs one command; a death is recorded (with the recovery) as a failure
    // of this step, and the scenario carries on.
    const part = async (
      label: string,
      run: () => Promise<{ ok: boolean; text: string }>,
    ): Promise<void> => {
      try {
        const r = await run();
        ok &&= r.ok;
        parts.push(r.text);
      } catch (e) {
        ok = false;
        if (e instanceof Died) {
          const after = await recover(core, e).catch(
            (x: unknown) => `no recovery: ${x instanceof Error ? x.message : String(x)}`,
          );
          deaths.push(`${label}: ${e.description}`);
          parts.push(`${label}: THE MODULE DIED (${e.description}); ${after}`);
        } else {
          parts.push(`${label}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    };

    // Each limit from a shallow start: nesting, CallPlugin into itself, and
    // nested lpeg captures at the limit and one above it.
    await part("shallow", async () => {
      if (!Number.isInteger(k)) throw new Error("the worker reported no lpeg limit");
      const t = type(core, `skel limits ${k}`);
      const nest = await noteOrDeath(t, /^nesting=/, "nesting");
      const call = await noteOrDeath(t, /^callplugin=/, "callplugin");
      const atLimit = await noteOrDeath(t, /^lpeglimit=/, "lpeg at the limit");
      const over = await noteOrDeath(t, /^lpegover=/, "lpeg one above the limit");
      const depth = Number(/^nesting=(\d+)/.exec(nest.text)?.[1] ?? -1);
      const calls = Number(/^callplugin=(\d+)/.exec(call.text)?.[1] ?? -1);
      progress.figures["nestingReached"] = depth;
      progress.figures["callPluginDepth"] = calls;
      return {
        ok:
          /ok=false error=.*C stack overflow/.test(nest.text) &&
          lim !== undefined &&
          depth > lim.luaNesting - 15 &&
          depth < lim.luaNesting &&
          /error=.*C stack overflow/.test(call.text) &&
          calls >= 2 &&
          atLimit.text === `lpeglimit=${k} true x` &&
          new RegExp(`^lpegover=${k + 1} false .*subcapture nesting too deep`).test(over.text),
        text:
          `${nest.text}; ${call.text} (re-entry cap ${lim?.reentryCap}); lpeg limit ${k}: ` +
          `${atLimit.text}; ${over.text}`,
      };
    });

    // Nested lpeg captures at the limit, matched five levels short of the
    // deepest nesting this browser reaches. Passes if the match succeeds or
    // ends in an ordinary Lua error, at the depth asked for. In a dielimits
    // run the test build's limit is raised first and far more captures are
    // matched, so that the module dies here on purpose.
    const deepLabel = DIE_LIMITS ? `lpeg ${DIE_CAPTURES} deep (dielimits)` : "lpeg deep";
    await part(deepLabel, async () => {
      if (!Number.isInteger(k)) throw new Error("the worker reported no lpeg limit");
      const captures = DIE_LIMITS ? DIE_CAPTURES : k;
      const t = type(core, `skel deeplpeg ${captures}${DIE_LIMITS ? " raise" : ""}`);
      const n = await noteOrDeath(t, /^deeplpeg /, "the deep lpeg note");
      const m = new RegExp(
        "^deeplpeg captures=(\\d+) reachable=(\\d+) target=(\\d+) bottom=(\\d+) ok=(\\w+) " +
          "match=(.*)$",
      ).exec(n.text);
      const reachable = Number(m?.[2] ?? -1),
        target = Number(m?.[3] ?? -1);
      const bottom = Number(m?.[4] ?? -1),
        match = m?.[6] ?? n.text;
      const matched = match === "true x";
      const luaError = /^false \S/.test(match);
      progress.figures["lpegDeep"] = {
        captures,
        reachable,
        depth: bottom,
        matched,
        result: match,
      };
      return {
        ok:
          m !== null &&
          Number(m[1]) === captures &&
          target === reachable - 5 &&
          bottom === target &&
          m[5] === "true" &&
          (matched || luaError) &&
          !DIE_LIMITS,
        text: `lpeg ${captures} captures${
          DIE_LIMITS ? " (limit raised on the test build, to kill the module)" : " (the limit)"
        } at Lua nesting depth ${bottom} (deepest reachable ${reachable}, asked ${target}): ${
          matched ? "matched" : luaError ? `ordinary Lua error: ${match.slice(6)}` : match
        }`,
      };
    });

    // Re-entry through CallPlugin to one level short of where it was refused,
    // then nesting at the bottom until the nesting limit stops it.
    await part("re-entry then nesting", async () => {
      const t = type(core, "skel deepreenter");
      const n = await noteOrDeath(t, /^deepreenter /, "the deep re-entry note");
      const m = new RegExp(
        "^deepreenter refused_at=(\\d+) target=(\\d+) reached=(\\d+) reentries=(\\d+) " +
          "bottom=(-?\\d+) ok=(\\w+) error=(.*) refused=(.*)$",
      ).exec(n.text);
      const target = Number(m?.[2] ?? -1),
        reached = Number(m?.[3] ?? -1);
      const reentries = Number(m?.[4] ?? -1),
        bottom = Number(m?.[5] ?? -1);
      const error = m?.[7] ?? "";
      progress.figures["reentryThenNesting"] = {
        refusedAt: Number(m?.[1] ?? -1),
        reentries,
        bottomDepth: bottom,
        error,
        refusedOnTheWay: m?.[8] ?? null,
      };
      return {
        ok:
          m !== null &&
          target >= 2 &&
          reached === target &&
          bottom >= 0 &&
          m[6] === "false" &&
          error !== "" &&
          m[8] === "nil",
        text:
          `${reentries} re-entries through CallPlugin (refused at level ${m?.[1]}), ` +
          `then nesting at the bottom reached depth ${bottom} and stopped with: ${error}`,
      };
    });

    await part("afterwards", async () => {
      const pong = await command(core, "skel ping", /^pong$/);
      return { ok: true, text: `then "${pong.note.text}"` };
    });
    if (deaths.length > 0) progress.figures["limitDeaths"] = deaths;
    record("11", ok ? "PASS" : "FAIL", parts.join("; "));
  });
}

async function longWait(core: PageCore): Promise<void> {
  await step("O1", async () => {
    const t = type(core, `skel ask ${MODE} flood`);
    const d = await dialog(
      core,
      t,
      "after a minute",
      60000,
      "Optional step O1: a 60-second dialog while the MUD sends 70 lines.",
    );
    if (d.byPerson) {
      await command(core, "skel tickoff", /^ticks=/);
      record("O1", "UNTESTED", answeredByPerson(d), { mode: MODE, ms: d.sleptMs });
      return;
    }
    if (MODE === "hand" && d.sleptMs < 60000) {
      await command(core, "skel tickoff", /^ticks=/);
      record(
        "O1",
        "UNTESTED",
        `answered after ${seconds(d.sleptMs)}, before 60 s; wait for the counter to reach 60 s`,
        { mode: MODE, ms: d.sleptMs },
      );
      return;
    }
    if (MODE === "auto") {
      guideSet({
        kind: "auto",
        main: AUTO_MAIN,
        detail:
          "Optional step O1: the dialog is answered; waiting for the rest of the MUD's " +
          "70 lines.",
        countTo: d.ask.t + 72000,
        countLabel: "until the last line is due",
      });
    }
    const done = await until(
      "the flood's end",
      () => ([...lineText.values()].includes("flood done") ? true : null),
      30000,
    );
    void done;
    const flood = [...lineText.entries()]
      .filter(([, v]) => /^flood \d+ of 70$/.test(v))
      .sort((a, b) => a[0] - b[0])
      .map(([, v]) => Number(/^flood (\d+)/.exec(v)?.[1]));
    const inOrder = flood.length === 70 && flood.every((n, i) => n === i + 1);
    const closed = messages("status", t).some((s) => s.m.connection.state !== "connected");
    const back = noteAfter(t, /^inputbox=/);
    await command(core, "skel tickoff", /^ticks=/);
    if (MODE === "auto") guideRest();
    const ok =
      d.sleptMs >= 60000 &&
      inOrder &&
      !closed &&
      d.status === "answered" &&
      d.typed !== null &&
      back?.text === `inputbox=[${d.typed}]` &&
      core.view.connection.state === "connected";
    record(
      "O1",
      ok ? "PASS" : "FAIL",
      `the worker slept at least ${seconds(d.sleptMs)} (ask to answer; 60 s needed); ` +
        `${flood.length} flood lines, in order 1..70: ${inOrder}; the connection left ` +
        `"connected" meanwhile: ${closed}; now ${core.view.connection.state}; answer ` +
        `${d.status} "${d.typed}"; Lua got ${back?.text ?? "nothing"}`,
      { mode: MODE, ms: d.sleptMs },
    );
  });
}

async function secondPage(): Promise<void> {
  await step("O2", async () => {
    const frame = document.createElement("iframe");
    frame.src = `${location.pathname}?role=second${FAST_STORAGE ? "&faststorage" : ""}`;
    frame.className = "second";
    const answer = new Promise<{ reason: string; message: string; phase: string }>((resolve) => {
      addEventListener("message", (e: MessageEvent) => {
        const d = e.data as { skeletonSecond?: { reason: string; message: string; phase: string } };
        if (e.origin === location.origin && d?.skeletonSecond) resolve(d.skeletonSecond);
      });
    });
    document.body.append(frame);
    const r = await Promise.race([answer, sleep(30000).then(() => null)]);
    frame.remove();
    if (r === null) throw new Error("the second page said nothing in 30 s");
    record(
      "O2",
      r.reason === "elsewhere" ? "PASS" : "FAIL",
      `a second page of this site (an iframe, as a second tab would) got: ${r.phase} ` +
        `${r.reason} "${r.message}"`,
    );
  });
}

/** The plugins of the test world, as listPlugins names them. */
const WORLD_PLUGINS = "Skeleton, Skeleton_second";

// The production module cannot be killed by a script: its limits end every
// kind of deep nesting in an ordinary Lua error. To show that the engine
// recovers from a dead module, this step reloads the page with the worker on
// the VM's test build, whose Lua nesting limit is raised (worker.js
// `?skeleton&killable`), reconnects, and runs a script that nests until the
// browser's stack runs out. Every other step runs on the production module.
async function killModule(core: PageCore): Promise<void> {
  await step("O3", async () => {
    const limits = seen
      .map((s) => s.m)
      .find((m) => m.kind === "log" && m.text.startsWith("vm limits "));
    const nesting =
      limits === undefined
        ? null
        : ((
            JSON.parse((limits as { text: string }).text.slice("vm limits ".length)) as {
              luaNesting?: number;
            }
          ).luaNesting ?? null);
    const t = type(core, "skel kill");
    const end = await until(
      "a restart or the survival note",
      () => messages("engineRestarting", t)[0] ?? noteAfter(t, /^kill survived/),
      30000,
    );
    if ("text" in end) {
      record(
        "O3",
        "UNTESTED",
        `the test build (Lua nesting limit ${nesting}) did not die: ${end.text}. ` +
          "Nothing else here kills the module on purpose",
      );
      return;
    }
    const restarted = await until(
      "engineRestarted",
      () => messages("engineRestarted", t)[0],
      30000,
    );
    // The alias that was running when the module died is disabled, so
    // "skel ping" now goes to the MUD as typed, and the MUD's echo shows the
    // connection survived.
    const sent = type(core, "skel ping");
    const echoed = await until(
      "the MUD's echo after the restart",
      () => ([...lineText.values()].some((v) => v === "You said: skel ping") ? true : null),
      10000,
    );
    const plugins = await core.requests.request({ op: "listPlugins" });
    const reloaded =
      plugins.outcome === "ok"
        ? plugins.result.plugins.map((p) => latin1.decode(p.name)).join(", ")
        : plugins.outcome;
    const closed = messages("status", t).some((s) => s.m.connection.state !== "connected");
    const d = restarted.m.disabled;
    const disabled = d === null ? "nothing" : `${d.item.type} "${latin1.decode(d.item.name)}"`;
    const startT = (end as { t: number }).t;
    const ok =
      !closed && echoed === true && disabled === 'alias "skel"' && reloaded === WORLD_PLUGINS;
    record(
      "O3",
      ok ? "PASS" : "FAIL",
      `on the test build (Lua nesting limit ${nesting}), after a reload: ` +
        `engineRestarting "${(end as { m: { description: string } }).m.description}"; ` +
        `engineRestarted ${Math.round(restarted.t - startT)} ms later, disabled ${disabled}; ` +
        `plugins after the reload: ${reloaded}; the connection left "connected": ${closed}; ` +
        `the MUD echoed "skel ping" ${Math.round(performance.now() - sent)} ms after it was typed`,
      { ms: restarted.t - startT },
    );
  });
}

// --------------------------------------------------------------------------
// The second page (role=second): start the engine and report what happened.

async function runSecond(): Promise<void> {
  const root = document.getElementById("webmush") as HTMLElement;
  const core = await boot(root, new URL("../../../engine/worker.js?skeleton", location.href), {
    storage: STORAGE_MODE,
  });
  const failed: { reason: string; message: string }[] = [];
  const original = core.receive.bind(core);
  core.receive = (value: unknown) => {
    const m = value as EngineToPage;
    if (m?.kind === "failed") failed.push({ reason: m.reason, message: m.message });
    original(value);
  };
  try {
    await until(
      "ready or failed",
      () => core.view.phase === "ready" || core.view.phase === "failed",
      25000,
    );
  } catch {
    // reported below as what it was
  }
  parent.postMessage(
    {
      skeletonSecond: {
        phase: core.view.phase,
        reason: failed[0]?.reason ?? "(none)",
        message: failed[0]?.message ?? core.view.failure ?? "",
      },
    },
    location.origin,
  );
}

// --------------------------------------------------------------------------
// The scenario

async function main(): Promise<void> {
  if (params.get("role") === "second") {
    guideEl.hidden = true;
    return runSecond();
  }
  render();
  guideRender();
  const t0 = performance.now();
  if (progress.phase === "done") {
    say("This run is finished. Add ?restart to run it again.");
    guideSet({
      kind: "done",
      main: "This run is finished.",
      detail: "Copy the results below the table, or add ?restart to the address to run again.",
    });
    return;
  }
  if (MEASURE_RUN) return measureRun(t0);
  if (progress.phase === "first") {
    await headerCheck();
    const core = await startEngine();
    await limitsCheck();
    await openAndConnect(core);
    watchPrompt();
    await mudLine();
    await triggerAndNote(core);
    await storeBeforeReload(core);
    return;
  }
  if (progress.phase === "kill") return killPhase(t0);
  if (progress.phase === "measure-lpeg") return measureLpegPhase();
  if (progress.phase === "measure-pcall") return measurePcallPhase(t0);
  const core = await startEngine();
  await openAndConnect(core);
  await checkAfterReload(core);
  await inputBox(core);
  await miniwindow(core);
  await replacementModule(core);
  await runaway(core);
  await limits(core);
  if (OPTIONAL.O1) await longWait(core);
  if (OPTIONAL.O2) await secondPage();
  if (OPTIONAL.O5) await killAttempts(core, "O5");
  if (OPTIONAL.O3) {
    progress.phase = "kill";
    say("Reloading the page for the kill step, with the worker on the VM's test build…");
    await reloadPage();
  }
  await toMeasurementOrFinish(t0);
}

/** Reloads the page for the measurement if it was asked for; else finishes. */
async function toMeasurementOrFinish(t0: number): Promise<void> {
  if (OPTIONAL.O4) {
    progress.phase = "measure-lpeg";
    say("Reloading the page for the measurement, with the worker on the VM's test build…");
    await reloadPage();
  }
  finish(t0);
}

/** The kill step's own page load (see killModule). */
async function killPhase(t0: number): Promise<void> {
  const core = await startEngine("killable");
  await openAndConnect(core);
  await killModule(core);
  await toMeasurementOrFinish(t0);
}

// --------------------------------------------------------------------------
// The measurement (O4): how deep this browser's stack lets nested lpeg
// captures go from deep Lua nesting, and nested pcall alone, both measured
// by letting the module die. On the VM's test build only, after every other
// step, each half on its own page load: the captures with this engine's Lua
// nesting limit and the lpeg limit raised by the script
// (`skel deeplpeg <n> raise`), then nested pcall with the Lua nesting limit
// raised (the kill step's build). The engine restarts after each death; the
// page's progress is its own and survives that.

const LPEG_STEP = 10,
  LPEG_TO = 1500;
const PCALL_STEP = 5,
  PCALL_TO = 2000;

interface Sweep {
  /** The first value tried (the production limit), the step, the last. */
  from: number;
  step: number;
  to: number;
  /** The largest value the module survived, and the one that killed it. */
  survived: number | null;
  killedAt: number | null;
  /** What the engine said when the module died, and the recovery after it. */
  death: string | null;
  recovery: string | null;
  /** Values that ended in an ordinary Lua error rather than a result. */
  luaErrors: string[];
}

function newSweep(from: number, step: number, to: number): Sweep {
  return {
    from,
    step,
    to,
    survived: null,
    killedAt: null,
    death: null,
    recovery: null,
    luaErrors: [],
  };
}

function measureFigures(): Record<string, unknown> {
  const m = (progress.figures["measure"] ?? {}) as Record<string, unknown>;
  progress.figures["measure"] = m;
  return m;
}

/** Runs `command(value)` for each value of the sweep until the module dies. */
async function sweep(
  core: PageCore,
  s: Sweep,
  command: (value: number) => string,
  note: RegExp,
  onNote: (value: number, text: string) => void,
): Promise<void> {
  for (let v = s.from; v <= s.to; v += s.step) {
    const t = type(core, command(v));
    try {
      const n = await noteOrDeath(t, note, `the note for ${command(v)}`);
      onNote(v, n.text);
    } catch (e) {
      if (!(e instanceof Died)) throw e;
      s.killedAt = v;
      s.death = e.description;
      s.recovery = await recover(core, e).catch(
        (x: unknown) => `no recovery: ${x instanceof Error ? x.message : String(x)}`,
      );
      return;
    }
    s.survived = v;
    if (v % 100 === 0 || v === s.from) save();
  }
}

/** The nested-capture half of the measurement (its own page load). */
async function measureLpegPhase(): Promise<void> {
  await step("O4", async () => {
    const core = await startEngine("testbuild");
    await openAndConnect(core);
    const lim = loggedLimits();
    const from = Number(lim?.["lpegCaptureNesting"]);
    if (!Number.isInteger(from)) throw new Error("the worker reported no lpeg limit");
    const s = newSweep(from, LPEG_STEP, LPEG_TO);
    const lpeg = {
      ...s,
      column: lim?.["column"],
      luaNesting: lim?.["luaNesting"],
      luaDepth: null as number | null,
      reachable: null as number | null,
    };
    measureFigures()["lpeg"] = lpeg;
    await sweep(
      core,
      lpeg,
      (k) => `skel deeplpeg ${k} raise`,
      /^deeplpeg /,
      (k, text) => {
        const m =
          /^deeplpeg captures=(\d+) reachable=(\d+) target=\d+ bottom=(\d+) ok=(\w+) match=(.*)$/.exec(
            text,
          );
        if (m === null || Number(m[1]) !== k) throw new Error(`unexpected note: ${text}`);
        lpeg.reachable = Number(m[2]);
        lpeg.luaDepth = Number(m[3]);
        if (m[4] !== "true" || m[5] !== "true x") lpeg.luaErrors.push(`${k}: ${m[5]}`);
      },
    );
    save();
    record("O4", "UNTESTED", `${lpegText(lpeg)}; reloading for the nested-pcall half`);
  });
  progress.phase = "measure-pcall";
  say("Reloading the page for the nested-pcall measurement…");
  await reloadPage();
}

type LpegSweep = Sweep & { luaDepth: number | null; reachable: number | null; luaNesting: unknown };

function lpegText(l: LpegSweep): string {
  return (
    `nested lpeg captures from Lua depth ${l.luaDepth} (deepest reachable ${l.reachable}` +
    `, Lua nesting limit ${String(l.luaNesting)}), from ${l.from} in steps of ${l.step}: ` +
    `largest survived ${l.survived ?? "none"}, killed ${
      l.killedAt === null ? `none to ${l.to}` : `at ${l.killedAt} (${l.death}; ${l.recovery})`
    }${l.luaErrors.length > 0 ? `; ordinary Lua errors at ${l.luaErrors.join(", ")}` : ""}`
  );
}

/** The nested-pcall half of the measurement, and the step's result. */
async function measurePcallPhase(t0: number): Promise<void> {
  // What the nested-capture half recorded, in case it stopped with an error.
  const before = progress.results.find((r) => r.n === "O4")?.observed ?? "";
  await step("O4", async () => {
    const core = await startEngine("killable");
    await openAndConnect(core);
    const production = progress.figures["limits"] as { luaNesting?: number } | undefined;
    const from = production?.luaNesting;
    if (from === undefined) throw new Error("step 2 recorded no limits");
    const pcall = newSweep(from, PCALL_STEP, PCALL_TO);
    measureFigures()["pcall"] = pcall;
    await sweep(
      core,
      pcall,
      (n) => `skel measurepcall ${n}`,
      /^measurepcall /,
      (n, text) => {
        const m = /^measurepcall depth=(\d+) ok=(\w+) result=(.*)$/.exec(text);
        if (m === null || Number(m[1]) !== n) throw new Error(`unexpected note: ${text}`);
        if (m[2] !== "true" || m[3] !== "bottom") pcall.luaErrors.push(`${n}: ${m[3]}`);
      },
    );
    save();
    const pong = await command(core, "skel ping", /^pong$/).then(
      (p) => p.note.text,
      (e: unknown) => `no pong: ${e instanceof Error ? e.message : String(e)}`,
    );
    const lpeg = measureFigures()["lpeg"] as LpegSweep | undefined;
    const got = (x: Sweep | undefined) =>
      x !== undefined && (x.survived !== null || x.killedAt !== null);
    const ok = got(lpeg) && got(pcall) && pong === "pong";
    record(
      "O4",
      ok ? "PASS" : "FAIL",
      `${
        lpeg === undefined ? `no lpeg figures (${before})` : lpegText(lpeg)
      }; nested pcall with the Lua ` +
        `nesting limit raised, from ${pcall.from} in steps of ${pcall.step}: largest survived ` +
        `${pcall.survived ?? "none"}, killed ${
          pcall.killedAt === null
            ? `none to ${pcall.to}`
            : `at ${pcall.killedAt} (${pcall.death}; ${pcall.recovery})`
        }${
          pcall.luaErrors.length > 0 ? `; ordinary Lua errors at ${pcall.luaErrors.join(", ")}` : ""
        }; afterwards: "${pong}"${
          FORCE_OTHER ? "; LIMITS COLUMN FORCED to other for testing" : ""
        }`,
    );
  });
  finish(t0);
}

// --------------------------------------------------------------------------
// The kill attempts (O5): attacks on the production module through the real
// engine (worlds/plugins/skeleton-attacks.lua), each run by the Skeleton
// plugin with the real CallPlugin, Execute, Simulate and Database*
// functions. Nothing a script does may kill the production module, so here
// a death is a finding: the row is FAIL and names the attack, and the run
// carries on after the engine's restart.

/** How long one attack may run before the page stops it. */
const ATTACK_MS = 60000;

interface AttackResult {
  status: "survived" | "DIED" | "NO ANSWER" | "NOT RUN";
  text: string;
  ms: number | null;
}

interface AttackState {
  names: string[];
  results: Record<string, AttackResult>;
  pending: string | null;
}

/** Stops the script running now, as the page's Stop control does. */
async function stopRun(after: number): Promise<string> {
  (document.querySelector("button.stop") as HTMLButtonElement | null)?.click();
  return await until(
    "the stopped notice",
    () => messages("notify", after).find((s) => s.m.notice.notice === "stopped"),
    10000,
  ).then(
    () => "stopped from the page",
    (e: unknown) => `could not stop it: ${String(e)}`,
  );
}

async function killAttempts(core: PageCore, row: string): Promise<void> {
  await step(row, async () => {
    const lim = loggedLimits();
    const depth = Number(lim?.["sqliteExpressionDepth"]);
    const parser = Number(lim?.["parserNesting"]);
    if (!Number.isInteger(depth) || !Number.isInteger(parser)) {
      throw new Error("the worker reported no limits");
    }
    const st = (progress.figures["attacks"] ??= {
      names: [],
      results: {},
      pending: null,
    }) as AttackState;
    if (st.names.length === 0) {
      const r = await command(core, "skel attacks", /^attacks=/);
      st.names = r.note.text
        .slice("attacks=".length)
        .split(",")
        .filter((x) => x !== "");
      save();
    }
    const t0 = performance.now();
    for (const [i, name] of st.names.entries()) {
      if (st.results[name] !== undefined) continue;
      if (st.pending === name) {
        // The page itself was reloaded while this attack ran.
        st.results[name] = {
          status: "DIED",
          text:
            "the page reloaded while this attack ran: the browser's tab itself may have " +
            "crashed",
          ms: null,
        };
        st.pending = null;
        save();
        continue;
      }
      st.pending = name;
      save();
      measureGuide(`Kill attempt ${i + 1} of ${st.names.length}: ${name}.`);
      const t = type(core, `skel attack ${name} ${depth} ${parser - 10}`);
      const began = performance.now();
      let result: AttackResult;
      try {
        const n = await noteOrDeath(t, new RegExp(`^attack name=${name} `), name, ATTACK_MS);
        const m =
          /outcome=(.*) second=(\S+) after=(\d+) deepest=(-?\d+) ms=(\d+) closed=(\d+)$/.exec(
            n.text,
          );
        const ran =
          m !== null && m[2] === "0" && m[3] === "2" && !/^not-installed/.test(m[1] ?? "");
        result = {
          status: ran ? "survived" : "NOT RUN",
          text:
            m === null
              ? n.text
              : `${m[1]}; deepest_then reached ${m[4]}; ${m[5]} ms in Lua; ${m[6]} databases ` +
                `closed${m[2] === "0" ? "" : `; installing it in the second plugin gave ${m[2]}`}`,
          ms: performance.now() - began,
        };
      } catch (e) {
        if (e instanceof Died) {
          const after = await recover(core, e).catch(
            (x: unknown) => `no recovery: ${x instanceof Error ? x.message : String(x)}`,
          );
          result = {
            status: "DIED",
            text: `THE MODULE DIED, a finding (${e.description}); ${after}`,
            ms: performance.now() - began,
          };
        } else {
          result = {
            status: "NO ANSWER",
            text: `${e instanceof Error ? e.message : String(e)}; ${await stopRun(t)}`,
            ms: performance.now() - began,
          };
        }
      }
      st.results[name] = result;
      st.pending = null;
      save();
    }
    const pong = await command(core, "skel ping", /^pong$/).then(
      (p) => p.note.text,
      (e: unknown) => `no pong: ${e instanceof Error ? e.message : String(e)}`,
    );
    const all = st.names.map((n) => [n, st.results[n]] as const);
    const bad = all.filter(([, r]) => r?.status !== "survived");
    const ok = st.names.length > 0 && bad.length === 0 && pong === "pong";
    const died = bad.filter(([, r]) => r?.status === "DIED").map(([n]) => n);
    record(
      row,
      ok ? "PASS" : "FAIL",
      `${all.length - bad.length} of ${all.length} attacks ended in success or an ordinary Lua ` +
        `error with the module alive (limits: SQLite depth ${depth}, parser ${parser})` +
        (died.length > 0 ? `; THE MODULE DIED in: ${died.join(", ")}` : "") +
        bad.map(([n, r]) => `; ${n}: ${r?.status} ${r?.text}`).join("") +
        `; afterwards: "${pong}"`,
      { ms: performance.now() - t0, data: Object.fromEntries(all) },
    );
  });
}

// --------------------------------------------------------------------------
// The browser measurement run (`measurerun`): how deep this browser's stack
// lets each kind of nesting go, each found by rising in steps until the
// module dies, so that the engine's limits can be set from figures. The
// plan (page loads, builds, sweeps) is measure-plan.ts. A death here is the
// expected end of a sweep: the engine restarts, the page re-enables the
// alias the engine disabled, and the sweep's figures are the largest value
// that survived and the one that killed the module. The kill attempts come
// first, on the production module, where a death is a finding instead.
// Progress is kept in sessionStorage: the page reloads itself between loads,
// and a load the page was reloaded in the middle of (the tab itself crashed,
// say) records the value that was running as the one that killed it.

interface SweepResult extends SweepSpec {
  survived: number | null;
  killedAt: number | null;
  death: string | null;
  recovery: string | null;
  /** The ordinary Lua error (or the missing answer) that ended the sweep. */
  error: string | null;
  untested: string | null;
  /** Lua nesting the values ran from, and the deepest reachable. */
  depth: number | null;
  reachable: number | null;
  /** The value running now (still set after a reload means it never ended). */
  pending: number | null;
  /** JSON only: what one level past the parser's own limit gave. */
  beyond: string | null;
  /** A cold value not run because a smaller one of its ladder had died. */
  skipped?: boolean;
  values: number;
  ms: number;
  done: boolean;
}

interface MeasureState {
  limits: MeasureLimits;
  plan: LoadSpec[];
  next: number;
  attempts: Record<string, number>;
  tookS: number[];
  startedAt: number;
  loadStartedAt: number | null;
  sweeps: Record<string, SweepResult>;
  /** Loads that stopped before their end, by the row their work goes to. */
  failures: { row: string; text: string }[];
}

/** The hands-off notice: what the run does now, and roughly how long is left. */
function measureGuide(now: string): void {
  const m = progress.figures["measureRun"] as MeasureState | undefined;
  let where = "",
    left = "";
  if (m !== undefined && MEASURE_RUN) {
    const load = m.plan[m.next];
    where = `Page load ${m.next + 1} of ${m.plan.length}: ${load?.what ?? ""}. `;
    const inLoad = m.loadStartedAt === null ? 0 : (Date.now() - m.loadStartedAt) / 1000;
    // this load's share counts down as it runs; the loads after it stay
    const s = Math.max(
      secondsLeft(m.plan, m.next + 1, m.tookS),
      secondsLeft(m.plan, m.next, m.tookS) - inLoad,
    );
    left =
      ` About ${s < 90 ? `${Math.round(s)} seconds` : `${Math.round(s / 60)} minutes`} ` +
      "left in this browser.";
  }
  guideSet({
    kind: "auto",
    main: MEASURE_RUN ? MEASURE_MAIN : AUTO_MAIN,
    detail: `${where}Now: ${now}${left} ${MEASURE_RUN ? MEASURE_DETAIL : ""}`,
  });
}

/** The command that asks the plugin for one value of a sweep. */
function sweepCommand(s: SweepSpec, v: number): string {
  switch (s.kind) {
    case "pcall":
      return `skel measurepcall ${v}`;
    case "lpeg":
      return `skel deeplpeg ${v} raise`;
    case "reent":
      return `skel reent ${v} ${s.k ?? 0}`;
    default:
      return `skel m ${s.kind} ${v} ${s.where}`;
  }
}

function sweepNote(s: SweepSpec): RegExp {
  switch (s.kind) {
    case "pcall":
      return /^measurepcall /;
    case "lpeg":
      return /^deeplpeg /;
    case "reent":
      return /^reent /;
    default:
      return new RegExp(`^m ${s.kind} `);
  }
}

interface ValueOutcome {
  /** The value ran to its end as it should. */
  ok: boolean;
  /** Why not: an ordinary Lua error, or an unexpected note. */
  error?: string | undefined;
  untested?: string;
  depth?: number;
  reachable?: number;
}

/** What one value's note says. */
function readSweepNote(s: SweepSpec, v: number, text: string): ValueOutcome {
  if (s.kind === "pcall") {
    const m = /^measurepcall depth=(\d+) ok=(\w+) result=(.*)$/.exec(text);
    if (m === null || Number(m[1]) !== v) return { ok: false, error: `unexpected note: ${text}` };
    return m[2] === "true" && m[3] === "bottom" ? { ok: true } : { ok: false, error: m[3] };
  }
  if (s.kind === "lpeg") {
    if (/cannot raise the limit/.test(text)) return { ok: false, untested: text };
    const m =
      /^deeplpeg captures=(\d+) reachable=(\d+) target=\d+ bottom=(\d+) ok=(\w+) match=(.*)$/.exec(
        text,
      );
    if (m === null || Number(m[1]) !== v) return { ok: false, error: `unexpected note: ${text}` };
    const at = { depth: Number(m[3]), reachable: Number(m[2]) };
    return m[4] === "true" && m[5] === "true x"
      ? { ok: true, ...at }
      : { ok: false, error: m[5], ...at };
  }
  if (s.kind === "reent") {
    const m = /^reent v=(\d+) k=(\d+) reached=(\d+) ok=(\w+) error=(.*) refused=(.*)$/.exec(text);
    if (m === null || Number(m[1]) !== v) return { ok: false, error: `unexpected note: ${text}` };
    return m[4] === "true" && Number(m[3]) === v && m[6] === "nil"
      ? { ok: true }
      : { ok: false, error: `reached ${m[3]}, error ${m[5]}, refused ${m[6]}` };
  }
  const u = new RegExp(`^m ${s.kind} untested=(.*)$`).exec(text);
  if (u !== null) return { ok: false, untested: u[1] ?? text };
  const m = new RegExp(`^m ${s.kind} v=(\\d+) where=(\\w+) depth=(\\d+) ok=(\\w+) r=(.*)$`).exec(
    text,
  );
  if (m === null || Number(m[1]) !== v) return { ok: false, error: `unexpected note: ${text}` };
  const depth = Number(m[3]);
  const want = s.kind === "parser" ? "compiled" : "0";
  if (s.where === "deep" && depth === 0) {
    return { ok: false, error: `the deep nesting was not reached: ${m[5]}` };
  }
  return m[4] === "true" && m[5] === want ? { ok: true, depth } : { ok: false, error: m[5], depth };
}

/** Runs one sweep (or what is left of it after a reload). */
async function runSweep(core: PageCore, m: MeasureState, spec: SweepSpec): Promise<void> {
  const s: SweepResult = (m.sweeps[spec.key] ??= {
    ...spec,
    survived: null,
    killedAt: null,
    death: null,
    recovery: null,
    error: null,
    untested: null,
    depth: null,
    reachable: null,
    pending: null,
    beyond: null,
    values: 0,
    ms: 0,
    done: false,
  });
  if (s.done) return;
  if (spec.cold === true) {
    const died = Object.values(m.sweeps).find(
      (x) => x.cold === true && x.kind === spec.kind && x.key !== spec.key && x.killedAt !== null,
    );
    if (died !== undefined) {
      s.skipped = true;
      s.done = true;
      save();
      return;
    }
  }
  if (s.pending !== null) {
    s.killedAt = s.pending;
    s.death = "the page reloaded while this value ran: the browser's tab itself may have crashed";
    s.pending = null;
    s.done = true;
    save();
    return;
  }
  const began = performance.now();
  const start = s.survived === null ? spec.from : s.survived + spec.step;
  for (const v of sweepValues({ ...spec, from: start })) {
    measureGuide(`${spec.label}: trying ${v}.`);
    s.pending = v;
    save();
    const t = type(core, sweepCommand(spec, v));
    let text: string;
    try {
      text = (await noteOrDeath(t, sweepNote(spec), `the note for ${sweepCommand(spec, v)}`, 60000))
        .text;
    } catch (e) {
      s.pending = null;
      if (e instanceof Died) {
        s.killedAt = v;
        s.death = e.description;
        s.recovery = await recover(core, e).catch(
          (x: unknown) => `no recovery: ${x instanceof Error ? x.message : String(x)}`,
        );
      } else {
        s.error = `${v}: ${e instanceof Error ? e.message : String(e)}; ${await stopRun(t)}`;
      }
      break;
    }
    s.pending = null;
    const r = readSweepNote(spec, v, text);
    if (r.depth !== undefined) s.depth = r.depth;
    if (r.reachable !== undefined) s.reachable = r.reachable;
    if (r.untested !== undefined) {
      s.untested = r.untested;
      break;
    }
    if (!r.ok) {
      s.error = `${v}: ${r.error ?? "?"}`;
      break;
    }
    s.survived = v;
    s.values++;
  }
  // The JSON parser's own limit: one level more must be an ordinary error.
  if (spec.kind === "json" && s.survived === spec.to && s.killedAt === null) {
    const v = spec.to + 1;
    const t = type(core, sweepCommand(spec, v));
    try {
      const n = await noteOrDeath(t, sweepNote(spec), `the note for ${v}`, 60000);
      s.beyond = `${v}: ${readSweepNote(spec, v, n.text).error ?? "no error"}`;
    } catch (e) {
      if (e instanceof Died) {
        s.killedAt = v;
        s.death = e.description;
        s.recovery = await recover(core, e).catch((x: unknown) => String(x));
      } else s.beyond = `${v}: ${String(e)}`;
    }
  }
  s.ms += performance.now() - began;
  s.done = true;
  save();
  measureRows(m);
}

const bytesOf = (wildcards: number): number => 2 * wildcards + 1;

/** One sweep's figures in words. */
function sweepText(s: SweepResult): string {
  const unit = (v: number) =>
    s.kind === "like" || s.kind === "glob" ? `${v} wildcards (${bytesOf(v)} bytes)` : String(v);
  const from =
    s.where === "deep"
      ? ` from Lua depth ${s.depth ?? "?"}${s.reachable === null ? "" : ` of ${s.reachable}`}`
      : "";
  if (s.skipped === true) return `${s.label}: not run, a smaller value had died`;
  if (s.untested !== null) return `${s.label}: UNTESTED (${s.untested})`;
  if (!s.done) return `${s.label}: not finished`;
  const head = `${s.label}${from}, from ${s.from} in steps of ${s.step}: largest survived ${
    s.survived === null ? "none" : unit(s.survived)
  }`;
  if (s.killedAt !== null) {
    return `${head}, killed at ${unit(s.killedAt)} (expected death: ${s.death}; ${s.recovery})`;
  }
  if (s.error !== null) return `${head}; then an ordinary error, no death: ${s.error}`;
  return `${head}; no death up to ${unit(s.to)}${s.beyond === null ? "" : ` (${s.beyond})`}`;
}

/** Each measurement row from the sweeps so far. */
function measureRows(m: MeasureState): void {
  const rows = new Map<string, SweepSpec[]>();
  for (const load of m.plan) {
    for (const t of load.tasks) {
      if (t !== "attacks") rows.set(t.row, [...(rows.get(t.row) ?? []), t]);
    }
  }
  for (const f of m.failures) {
    const r = progress.results.find((x) => x.n === f.row);
    if (r !== undefined && !rows.has(f.row) && !r.observed.includes(f.text)) {
      r.status = "FAIL";
      r.observed = `${r.observed}; ${f.text}`;
    }
  }
  for (const [row, specs] of rows) {
    const got = specs.map((x) => m.sweeps[x.key]).filter((x): x is SweepResult => x !== undefined);
    if (got.length === 0 && !m.failures.some((f) => f.row === row)) continue;
    const untested = got.filter((x) => x.untested !== null || x.error !== null);
    const unrecovered = got.filter((x) => x.recovery !== null && !/then "pong"/.test(x.recovery));
    const finished = got.length === specs.length && got.every((x) => x.done);
    let text = got.map(sweepText).join("; ");
    if (row === "pcall" || row === "lpeg") {
      const deaths = got.map((x) => x.killedAt).filter((x): x is number => x !== null);
      if (deaths.length > 0) {
        text = `deaths at ${deaths.join(", ")}; smallest ${Math.min(...deaths)}, spread ${
          Math.max(...deaths) - Math.min(...deaths)
        }; ${text}`;
      }
    }
    const failed = m.failures.filter((f) => f.row === row).map((f) => f.text);
    if (failed.length > 0) text += `; ${failed.join("; ")}`;
    const status: Status =
      unrecovered.length > 0 || failed.length > 0
        ? "FAIL"
        : !finished || untested.length > 0
          ? "UNTESTED"
          : "PASS";
    const r = progress.results.find((x) => x.n === row);
    if (r !== undefined) {
      r.status = status;
      r.observed =
        (finished ? "" : "partly measured: ") +
        text +
        (FORCE_OTHER ? "; LIMITS COLUMN FORCED to other for testing" : "");
      r.mode = "auto";
      r.ms = Math.round(got.reduce((a, x) => a + x.ms, 0));
    }
  }
  save();
  render();
}

/** One page load of the measurement run; reloads for the next, or finishes. */
async function measureRun(t0: number): Promise<void> {
  progress.phase = "measure-run";
  let m = progress.figures["measureRun"] as MeasureState | undefined;
  if (m === undefined) {
    const column = pageEngine();
    const limits: MeasureLimits = { column, ...TABLE[column], reentryWeight: 4 };
    m = {
      limits,
      plan: measurePlan(limits),
      next: 0,
      attempts: {},
      tookS: [],
      startedAt: Date.now(),
      loadStartedAt: null,
      sweeps: {},
      failures: [],
    };
    progress.figures["measureRun"] = m;
    progress.figures["storage"] = STORAGE_MODE;
    if (FORCE_OTHER) progress.figures["forcedColumn"] = "other";
  }
  if (m.next >= m.plan.length) return finishMeasure(m, t0);
  const i = m.next;
  const load = m.plan[i] as LoadSpec;
  const tries = (m.attempts[load.id] ?? 0) + 1;
  m.attempts[load.id] = tries;
  m.loadStartedAt ??= Date.now();
  save();
  measureGuide("starting the engine.");
  if (tries > 3) {
    for (const row of loadRows(load)) {
      m.failures.push({
        row,
        text: `the page was reloaded ${tries - 1} times during load ${load.id}; gave it up`,
      });
    }
  } else {
    try {
      const core = await startEngine(load.build);
      await openAndConnect(core);
      if (load.id === "attacks") {
        productionLimits(m.limits);
        await killAttempts(core, "O5");
      }
      if (load.id === "reentry" && load.tasks.length === 0) {
        const deaths = Object.values(m.sweeps)
          .filter((s) => s.kind === "pcall")
          .map((s) => s.killedAt)
          .filter((x): x is number => x !== null);
        m.plan[i] = { ...load, tasks: reentrySweeps(reentryKs(deaths)) };
        save();
      }
      for (const task of (m.plan[i] as LoadSpec).tasks) {
        if (task !== "attacks") await runSweep(core, m, task);
      }
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      for (const row of loadRows(m.plan[i] as LoadSpec)) {
        m.failures.push({ row, text: `load ${load.id} stopped: ${why}` });
      }
    }
  }
  m.tookS[i] = (Date.now() - (m.loadStartedAt ?? Date.now())) / 1000;
  m.loadStartedAt = null;
  m.next = i + 1;
  measureRows(m);
  if (m.next < m.plan.length) {
    measureGuide("reloading the page for the next part.");
    say(`Reloading the page for part ${m.next + 1} of ${m.plan.length}…`);
    await reloadPage();
  }
  finishMeasure(m, t0);
}

/** The results rows a load's work goes to. */
function loadRows(load: LoadSpec): string[] {
  if (load.id === "attacks") return ["limits", "O5"];
  if (load.id === "reentry") return ["reentry"];
  return [...new Set(load.tasks.map((t) => (t === "attacks" ? "O5" : t.row)))];
}

/** Row L: the limits the production module reports are this engine's column. */
function productionLimits(want: MeasureLimits): void {
  const lim = loggedLimits();
  progress.figures["limits"] = lim;
  const ok =
    lim !== null &&
    lim["column"] === want.column &&
    lim["luaNesting"] === want.luaNesting &&
    lim["parserNesting"] === want.parserNesting &&
    lim["sqliteExpressionDepth"] === want.sqliteExpressionDepth &&
    lim["lpegCaptureNesting"] === want.lpegCaptureNesting &&
    lim["reentryWeight"] === want.reentryWeight &&
    lim["reentryCap"] === want.reentryCap;
  record(
    "limits",
    ok ? "PASS" : "FAIL",
    (FORCE_OTHER ? "LIMITS COLUMN FORCED to other for testing (forceother); " : "") +
      `the production module reports ${JSON.stringify(lim)}; the page expected the ` +
      `${want.column} column ${JSON.stringify(want)}`,
  );
}

function finishMeasure(m: MeasureState, t0: number): void {
  measureRows(m);
  progress.figures["measureTookS"] = Math.round((Date.now() - m.startedAt) / 1000);
  finish(t0);
}

function finish(t0: number): void {
  progress.phase = "done";
  progress.figures["afterReloadMs"] = Math.round(performance.now() - t0);
  save();
  render();
  const counts = progress.results.reduce<Record<string, number>>((a, r) => {
    a[r.status] = (a[r.status] ?? 0) + 1;
    return a;
  }, {});
  say(`Done: ${JSON.stringify(counts)}.`);
  guideParts.step.textContent = "";
  if (!guideParts.warning.hidden) {
    guideWarn(
      "A dialog was answered by hand during this automatic run, so that step is UNTESTED. " +
        "To test it, run again without touching the page.",
    );
  }
  guideSet({
    kind: "done",
    main: "Done. You can touch the page now.",
    detail: "Saving the results…",
  });
  document.body.dataset["skeleton"] = "done";
  void sendResults();
}

/** Posts the results to the receiver and says what happened, here and in the guide. */
async function sendResults(): Promise<void> {
  const done = progress.phase === "done";
  const main = done ? "Done. You can touch the page now." : "The run stopped before the end.";
  const kind: GuideKind = done ? "done" : "alert";
  const before = done ? "" : `${stoppedReason ?? ""}. `;
  const fallback = 'Press "Copy the results" below the table and send back the JSON.';
  if (REPORT_PORT === null) {
    say(`${banner.textContent ?? ""} Copy the results below.`);
    guideSet({ kind, main, detail: `${before}${fallback}` });
    return;
  }
  try {
    const r = await fetch(`http://127.0.0.1:${REPORT_PORT}/results`, {
      method: "POST",
      mode: "cors",
      headers: { "content-type": "application/json" },
      body: json.value,
    });
    const body = (await r.json()) as { file?: string; error?: string };
    if (!r.ok || typeof body.file !== "string") {
      throw new Error(`the receiver answered ${r.status}: ${body.error ?? "no file name"}`);
    }
    document.body.dataset["saved"] = body.file;
    say(`${banner.textContent ?? ""} Results saved: ${body.file}`);
    guideSet({
      kind,
      main,
      detail:
        `${before}Results saved: ${body.file} (in skeleton-results/ where make was run). ` +
        "Nothing to copy.",
    });
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    document.body.dataset["saved"] = "failed";
    say(`${banner.textContent ?? ""} Saving the results failed (${why}); copy them below.`);
    guideSet({
      kind: "alert",
      main,
      detail: `${before}Saving the results failed (${why}). ${fallback}`,
    });
  }
}

main().catch((e) => {
  stoppedReason = e instanceof Error ? e.message : String(e);
  say(`The scenario stopped: ${stoppedReason}`);
  guideSet({
    kind: "alert",
    main: "The run stopped before the end.",
    detail: `${stoppedReason}. Saving the results…`,
  });
  document.body.dataset["skeleton"] = "stopped";
  save();
  render();
  void sendResults();
});
