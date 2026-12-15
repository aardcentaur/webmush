// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The storage measurement page: what this browser's private file system
// allows. The measurement runs in a worker of the engine's storage folder
// (`engine/storage/measure-worker.js`, named by address, not imported: the
// page never imports the engine), in scratch folders it removes afterwards,
// never the store's own folder. This page shows the hands-off notice and
// what is being measured, turns the figures into rows, and posts them to
// the results receiver that `make serve` runs (`report=PORT`).
//
// Rows are PASS when the figure was obtained, whatever it is. The store's
// rows, run on the browser as it is and again with a limit on open handles
// imposed (the store's logic on this browser's file system, not another
// browser's), are PASS when the store behaves as a player should meet it:
// the import all written where no limit is met, or refused whole with its
// plain sentence where one is; refused at the plan once the limit is known;
// a store filled to its budget opening again; that store started twice
// while another holder keeps 32 places, open only to be copied out with
// nothing written and, in the second start, not one of its files refused,
// then normal with every file intact once they are let go of; one larger
// than the limit started three times (at most a group of its files refused
// at the first meeting, none after), every file exported. Each row says how
// many handles the browser refused, and how many of them were the store's
// own files. After the measurement the page ends its worker and starts new
// ones for the facts that need a worker ended: a refused file tried from a
// new worker, and a file written through a handle read through getFile() in
// a new worker. Cleaning up is FAIL when anything is left.

interface Row {
  n: string;
  title: string;
  status: "PASS" | "FAIL" | "UNTESTED";
  observed: string;
}

interface Thrown {
  name: string;
  message: string;
}

interface Spread {
  count: number;
  medianMs: number | null;
  p90Ms: number | null;
  maxMs: number | null;
  totalMs: number;
}

interface Estimate {
  usage: number | null;
  quota: number | null;
  error?: Thrown;
}

/** The figures as the worker sends them (the parts this page reads). */
interface Figures {
  estimateBefore: Estimate;
  estimatePeak: Estimate | null;
  estimateAfter: Estimate;
  handles: {
    tried: number;
    opened: number;
    stoppedBy: (Thrown & { op: string; at: number }) | null;
    spread: Spread;
    byFifth: Spread[];
  };
  afterClosing: { closed: number; openedNew: number; tried: number; error: Thrown | null };
  reopenSame: { tries: number; ok: number; errors: Thrown[]; spread: Spread };
  limitFacts: LimitFacts | null;
  limitFactsImposed: LimitFacts | null;
  openExisting: {
    files: number;
    made: number;
    together: { ms: number; opened: number; error: Thrown | null };
    oneByOne: { ms: number; opened: number; error: Thrown | null; spread: Spread };
  };
  largestWrite: {
    tries: { bytes: number; ms: number; ok: boolean; error?: Thrown }[];
    largestOk: number | null;
    failedAt: number | null;
  };
  budget: BudgetRun[];
  cleanup: { ok: boolean; error: Thrown | null };
  sweepBefore: Sweep;
  sweepAfter: Sweep;
  origin: string | null;
  written: { peakBytes: number };
  leftAfter: {
    entries: { path: string; kind: "file" | "folder"; size: number | null; error?: string }[];
    files: number;
    folders: number;
    bytes: number;
    truncated: boolean;
  };
  tookMs: number;
}

interface LimitFacts {
  limitSeen: number;
  closeThenNew: { k: number; opened: number }[];
  existing: {
    k: number;
    refusedFirst: number;
    atMs: number[];
    fresh: number[];
    reused: number[];
  }[];
  getFile: { bytes: number; ok: boolean; ms: number | null; error: string | null }[];
  remove: {
    noHandle: { ok: boolean; error: string | null };
    justRefused: { ok: boolean; error: string | null };
  };
  removeLater: { atMs: number; refused: boolean; removed: boolean; error: string | null }[];
  worker: { helperHeld: number; openedBeside: number; error: string | null } | null;
}

/** What the first of the two workers saw before the page ended it (limit-workers.ts). */
interface EndedWorkerFacts {
  limitSeen: number;
  victimsRefused: boolean[];
  latestWritten: boolean;
  error: string | null;
}

/** What the new worker found. */
interface NewWorkerFacts {
  latest: "second" | "first" | "neither" | null;
  latestError: string | null;
  tries: { atMs: number; opened: boolean; error: string | null }[];
}

/**
 * The rows of the limit's facts: UNTESTED where no limit was met. With
 * `imposed`, the same facts under the limit imposed on this browser (they
 * show the model's parameters, not another browser's behaviour).
 */
function factsRows(x: LimitFacts | null, imposed = false): Row[] {
  const none = "no limit met in this browser";
  const tag = imposed ? " (the imposed model on this browser: not another browser)" : "";
  const row = (n: string, title: string, observed: string | null): Row => ({
    n: imposed ? `${n}-imposed` : n,
    title: title + tag,
    status: observed === null ? "UNTESTED" : "PASS",
    observed: observed ?? none,
  });
  if (x === null) {
    return [
      row("limit-close-new", "At the limit: k handles closed, k new files opened at once", null),
      row("limit-existing", "At the limit: refused existing files tried again after a close", null),
      row("limit-getfile", "At the limit: getFile() and arrayBuffer() of 4 KB and 1 MB", null),
      row("limit-remove", "At the limit: removing a file", null),
      row("limit-remove-later", "A refused file's removal tried 0, 1, 5 and 20 s later", null),
      row("limit-worker", "A second worker's handles against the same limit", null),
    ];
  }
  const outcome = (r: { ok: boolean; error: string | null }) =>
    r.ok ? "works" : `refused (${r.error ?? "?"})`;
  return [
    row(
      "limit-close-new",
      "At the limit: k handles closed, k new files opened at once (fresh file handles)",
      `${x.limitSeen} open at the limit; ` +
        x.closeThenNew.map((c) => `k = ${c.k}: ${c.opened} of ${c.k} opened`).join("; "),
    ),
    row(
      "limit-existing",
      "At the limit: k existing files refused, then k handles closed and the files tried again " +
        "at once and 10, 50, 200, 1000 ms later",
      x.existing
        .map(
          (e) =>
            `k = ${e.k} (${e.refusedFirst} refused first): with a fresh file handle ` +
            `${e.fresh.join(", ")}; with the refused one ${e.reused.join(", ")} opened by ` +
            `${e.atMs.join(", ")} ms`,
        )
        .join("; "),
    ),
    row(
      "limit-getfile",
      "At the limit: getFile() and arrayBuffer() (no synchronous handle) of 4 KB and 1 MB",
      x.getFile
        .map(
          (g) =>
            `${g.bytes} bytes: ${g.ok ? `works in ${ms(g.ms)}` : `refused (${g.error ?? "?"})`}`,
        )
        .join("; "),
    ),
    row(
      "limit-remove",
      "At the limit: removing a file with no handle, and one just refused a handle",
      `no handle: ${outcome(x.remove.noHandle)}; just refused: ${outcome(x.remove.justRefused)}`,
    ),
    row(
      "limit-remove-later",
      "Files refused at the limit, every handle then let go of, and each one's removal tried at " +
        "once and 1, 5 and 20 s later: how long a refused file's removal stays refused",
      x.removeLater
        .map(
          (r) =>
            `${r.atMs / 1000} s: ${
              !r.refused
                ? "not refused first"
                : r.removed
                  ? "removed"
                  : `refused (${r.error ?? "?"})`
            }`,
        )
        .join("; "),
    ),
    row(
      "limit-worker",
      "A second worker of the page holding handles: do they count against the same limit?",
      x.worker === null
        ? "no second worker could be started"
        : x.worker.error !== null
          ? `the second worker failed: ${x.worker.error}`
          : `the second worker held ${x.worker.helperHeld}; beside them this worker opened ` +
            `${x.worker.openedBeside} (the limit alone: ${x.limitSeen})`,
    ),
  ];
}

interface Sweep {
  removed: string[];
  failed: { folder: string; error: Thrown }[];
  estimateBefore: Estimate;
  estimateAfter: Estimate;
}

interface BudgetRun {
  label: string;
  imposed: number | null;
  import: {
    files: number;
    folders: number;
    zipBytes: number;
    ms: number | null;
    outcome: "imported" | "refused" | "partly" | "did not run" | "not started";
    written: number;
    failed: number;
    errno: number | null;
    sentence: string | null;
    detail: string | null;
    ownFilesAfter: number | null;
    slotsAfter: number | null;
    handleLimit: number | null;
    fileBudget: number | null;
    openError: string | null;
  };
  plan: { refused: number; files: number; folders: number; sentence: string | null } | null;
  budget: {
    ownFiles: number;
    fileBudget: number;
    refusal: string | null;
    reopen: { ok: boolean; ownFiles: number | null; error: string | null };
  } | null;
  elsewhere: {
    held: number;
    starts: Array<{ openedAs: string; refusals: number; storeRefusals: number }>;
    unchanged: boolean | null;
    after: Array<{
      afterMs: number;
      openedAs: string;
      ownFiles: number | null;
      intact: boolean | null;
      refusals: number;
      storeRefusals: number;
      steps?: Array<{ step: string; ms: number }>;
    }>;
    ownFilesBefore: number;
  } | null;
  reopen: {
    ok: boolean;
    ms: number;
    error: string | null;
    grouped: Spread;
    together: Spread;
    steps: Array<{ step: string; medianMs: number }>;
  } | null;
  overLimit: {
    files: number;
    openError: string | null;
    openedAs: "started" | "exportOnly" | null;
    opened: number | null;
    exported: number | null;
    exportedSame: boolean | null;
    notExported: number | null;
    notLatest: number | null;
    exportError: string | null;
    unchanged: boolean | null;
    sessions: Array<{
      openedAs: string;
      opened: number | null;
      refusals: number;
      storeRefusals: number;
    }>;
  };
}

const params = new URLSearchParams(location.search);
const REPORT_PORT = /^\d{1,5}$/.test(params.get("report") ?? "") ? params.get("report") : null;
const startedAt = new Date().toISOString();

const guideEl = document.getElementById("guide") as HTMLElement;
const guideMain = document.getElementById("guide-main") as HTMLElement;
const guideDetail = document.getElementById("guide-detail") as HTMLElement;
const banner = document.getElementById("banner") as HTMLElement;
const table = document.getElementById("results") as HTMLTableSectionElement;
const json = document.getElementById("json") as HTMLTextAreaElement;

let rows: Row[] = [];
let figures: Figures | null = null;
let phase: "running" | "done" | "stopped" = "running";
let stopped: string | null = null;

function guide(kind: "auto" | "done" | "alert", main: string, detail: string): void {
  guideEl.className = `guide ${kind}`;
  guideMain.textContent = main;
  guideDetail.textContent = detail;
}

function render(): void {
  table.replaceChildren(
    ...rows.map((r) => {
      const tr = document.createElement("tr");
      tr.className = r.status.toLowerCase();
      for (const v of [r.n, r.title, r.status, r.observed]) {
        const td = document.createElement("td");
        td.textContent = v;
        tr.append(td);
      }
      return tr;
    }),
  );
  json.value = JSON.stringify(
    {
      page: "WebMUSH storage measurement",
      userAgent: navigator.userAgent,
      origin: location.origin,
      mode: "storage",
      startedAt,
      phase,
      stopped,
      results: rows,
      figures: { storage: figures },
    },
    null,
    2,
  );
}

const thrown = (t: Thrown | null | undefined): string =>
  t === null || t === undefined ? "" : `${t.name}: ${t.message}`;
const ms = (v: number | null): string => (v === null ? "-" : `${v} ms`);
const mb = (bytes: number | null): string =>
  bytes === null ? "?" : `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`;
const spreadText = (s: Spread): string =>
  `median ${ms(s.medianMs)}, 90% ${ms(s.p90Ms)}, max ${ms(s.maxMs)}, total ${ms(s.totalMs)}`;
const estimateText = (e: Estimate | null): string =>
  e === null
    ? "not taken"
    : e.error !== undefined
      ? `refused (${thrown(e.error)})`
      : `usage ${mb(e.usage)} of quota ${mb(e.quota)}`;

/** The rows of the figures, in the order they were measured. */
export function rowsOf(f: Figures): Row[] {
  const out: Row[] = [];
  const h = f.handles;
  out.push({
    n: "handles",
    title: "Synchronous access handles open at once (new files, a small write and flush each)",
    status: "PASS",
    observed:
      (h.stoppedBy === null
        ? `no limit met: ${h.opened} of ${h.tried} open at once`
        : `${h.opened} open, then file ${h.stoppedBy.at + 1} refused at ${h.stoppedBy.op}: ` +
          thrown(h.stoppedBy)) +
      `; time per open: ${spreadText(h.spread)}; median by fifth: ` +
      h.byFifth.map((s) => ms(s.medianMs)).join(", "),
  });
  const a = f.afterClosing;
  out.push({
    n: "after-closing",
    title: "Closing some handles lets new ones open",
    status: "PASS",
    observed:
      `closed ${a.closed}, then ${a.openedNew} of ${a.tried} new files opened` +
      (a.error === null ? "" : `; refused: ${thrown(a.error)}`),
  });
  const r = f.reopenSame;
  out.push({
    n: "reopen-same",
    title: "A file's handle opened again at once after it was closed",
    status: "PASS",
    observed:
      `${r.ok} of ${r.tries} reopened; ${spreadText(r.spread)}` +
      (r.errors.length === 0 ? "" : `; refused: ${r.errors.map(thrown).join("; ")}`),
  });
  out.push(...factsRows(f.limitFacts));
  if (f.limitFactsImposed !== null) out.push(...factsRows(f.limitFactsImposed, true));
  const e = f.openExisting;
  out.push({
    n: "open-existing",
    title: `Opening ${e.files} files that are there already`,
    status: e.made === e.files ? "PASS" : "UNTESTED",
    observed:
      `${e.made} made; all at once ${ms(e.together.ms)} (${e.together.opened} opened` +
      (e.together.error === null ? ")" : `, refused: ${thrown(e.together.error)})`) +
      `; one by one ${ms(e.oneByOne.ms)} (${e.oneByOne.opened} opened, ` +
      `${spreadText(e.oneByOne.spread)}` +
      (e.oneByOne.error === null ? ")" : `, refused: ${thrown(e.oneByOne.error)})`),
  });
  const w = f.largestWrite;
  const last = w.tries.at(-1);
  out.push({
    n: "largest-write",
    title: "The largest single write that succeeds (doubling from 1 MB to 256 MB)",
    status: w.largestOk === null && w.failedAt === null ? "UNTESTED" : "PASS",
    observed:
      `largest ${mb(w.largestOk)}` +
      (w.failedAt === null
        ? " (none refused)"
        : `; ${mb(w.failedAt)} refused: ${thrown(last?.error)}`) +
      `; times: ${w.tries.map((t) => `${mb(t.bytes)} ${ms(t.ms)}`).join(", ")}`,
  });
  out.push({
    n: "estimate",
    title: "navigator.storage.estimate() before, at the largest write, and after",
    status: "PASS",
    observed:
      `before: ${estimateText(f.estimateBefore)}; at the largest write: ` +
      `${estimateText(f.estimatePeak)}; after: ${estimateText(f.estimateAfter)}`,
  });
  for (const r of f.budget) out.push(...budgetRows(r));
  const sw = (x: Sweep): string =>
    `${x.removed.length === 0 ? "none" : x.removed.join(", ")} removed` +
    (x.failed.length === 0
      ? ""
      : `; not removed: ${x.failed.map((y) => `${y.folder} (${thrown(y.error)})`).join(", ")}`) +
    `; estimate before ${estimateText(x.estimateBefore)}, after ${estimateText(x.estimateAfter)}`;
  out.unshift({
    n: "sweep-before",
    title: "Scratch folders an earlier run left, removed first",
    status: f.sweepBefore.failed.length === 0 ? "PASS" : "FAIL",
    observed: sw(f.sweepBefore),
  });
  out.push({
    n: "cleanup",
    title: "Every scratch folder removed at the end",
    status: f.cleanup.ok && f.sweepAfter.failed.length === 0 ? "PASS" : "FAIL",
    observed:
      (f.cleanup.ok ? "removed" : `not removed: ${thrown(f.cleanup.error)}`) +
      `; left at the end: ${sw(f.sweepAfter)}; origin ${f.origin ?? "?"}`,
  });
  out.push({
    n: "written",
    title: "The most scratch data this measurement held on disk at one time",
    status: "PASS",
    observed:
      `${mb(f.written.peakBytes)}: the test's own scratch data, removed afterwards; ` +
      "not what the client stores",
  });
  const left = f.leftAfter;
  out.push({
    n: "left-after",
    title: "What this site's private file system still holds after the clean-up",
    status: "PASS",
    observed:
      `${left.files} files and ${left.folders} folders, ${mb(left.bytes)} in the ` +
      `files whose size could be read; the browser's estimate after: ` +
      `${estimateText(f.estimateAfter)}` +
      (left.entries.length === 0
        ? ""
        : `; ${left.entries
            .slice(0, 40)
            .map((e) =>
              e.kind === "folder"
                ? e.path
                : `${e.path} (${e.size === null ? (e.error ?? "?") : `${e.size} bytes`})`,
            )
            .join(", ")}${left.truncated || left.entries.length > 40 ? ", ..." : ""}`),
  });
  return out;
}

/** The store's rows for one run: as the browser is, or with a limit imposed. */
function budgetRows(r: BudgetRun): Row[] {
  const sfx = r.imposed === null ? "" : `-imposed-${r.imposed}`;
  const on =
    r.imposed === null
      ? ""
      : ` (a limit of ${r.imposed} handles imposed on this browser: not another browser)`;
  const i = r.import;
  const limitText =
    i.handleLimit === null
      ? "no limit on open handles met"
      : `limit ${i.handleLimit} handles, budget ${i.fileBudget ?? "?"} files`;
  const out: Row[] = [];
  out.push({
    n: `store-import${sfx}`,
    title: `The store: a zip of ${i.files} small files in ${i.folders} folders imported${on}`,
    status:
      i.outcome === "imported" || (i.outcome === "refused" && i.errno === 24)
        ? "PASS"
        : i.outcome === "not started"
          ? "UNTESTED"
          : "FAIL",
    observed:
      i.outcome === "not started"
        ? `the scratch store did not open: ${i.openError ?? "?"}`
        : i.outcome === "imported"
          ? `imported ${i.written} files in ${ms(i.ms)} (zip ${mb(i.zipBytes)}); the store holds ` +
            `${i.slotsAfter ?? "?"} backend files; ${limitText}`
          : i.outcome === "refused"
            ? `refused whole before writing, in ${ms(i.ms)}: "${i.sentence ?? "?"}"; ${limitText}; ` +
              `the store holds ${i.slotsAfter ?? "?"} backend files, ${i.ownFilesAfter ?? "?"} of ` +
              "the player's own"
            : `${i.outcome === "did not run" ? "the import did not run" : "partly imported"}: ` +
              `${i.written} written, ${i.failed} failed, after ${ms(i.ms)}; ${limitText}; error ` +
              `${i.errno ?? "?"}: ${i.detail ?? "?"}`,
  });
  const p = r.plan;
  out.push({
    n: `store-plan${sfx}`,
    title: `The same import planned again with the limit known: refused at the plan${on}`,
    status:
      p === null
        ? "UNTESTED"
        : p.refused === p.files && p.folders === 0 && p.sentence !== null
          ? "PASS"
          : "FAIL",
    observed:
      p === null
        ? "no limit known: nothing to refuse"
        : `${p.refused} of ${p.files} files refused, ${p.folders} folders planned: ` +
          `"${p.sentence ?? "?"}"`,
  });
  const b = r.budget;
  out.push({
    n: `store-budget${sfx}`,
    title: `A store filled to its budget, then opened again${on}`,
    status:
      b === null
        ? "UNTESTED"
        : b.reopen.ok && b.ownFiles === b.fileBudget && b.reopen.ownFiles === b.ownFiles
          ? "PASS"
          : "FAIL",
    observed:
      b === null
        ? "no limit known: no budget"
        : `${b.ownFiles} of ${b.fileBudget} files of the player's own, the next refused: ` +
          `"${b.refusal ?? "?"}"; ` +
          (b.reopen.ok
            ? `opened again with ${b.reopen.ownFiles ?? "?"}`
            : `refused when opened again: ${b.reopen.error ?? "?"}`),
  });
  const e = r.elsewhere;
  const back = e?.after.at(-1);
  out.push({
    n: `store-elsewhere${sfx}`,
    title:
      `That store started twice while another holder keeps 32 places, then again once it ` +
      `lets go${on}`,
    // pass line: open only to be copied out both times with nothing in its
    // folder written, no file of the store's refused in the second start,
    // and normal with every file intact once the holder has let go
    status:
      e === null
        ? "UNTESTED"
        : e.starts.length === 2 &&
            e.starts.every((x) => x.openedAs === "exportOnly") &&
            e.starts[1]!.storeRefusals === 0 &&
            e.unchanged === true &&
            back?.openedAs === "started" &&
            back.intact === true &&
            back.ownFiles === e.ownFilesBefore
          ? "PASS"
          : "FAIL",
    observed:
      e === null
        ? "no limit known, or no second holder of places: not tried"
        : `with ${e.held} places held elsewhere: ` +
          e.starts
            .map(
              (x, k) =>
                `start ${k + 1} ${x.openedAs}, ${x.refusals} handles refused, ${x.storeRefusals} of ` +
                "them the store's",
            )
            .join("; ") +
          `; the folder ${
            e.unchanged === true ? "unchanged" : "CHANGED"
          }; after the holder let go: ` +
          e.after
            .map(
              (a) =>
                `${ms(a.afterMs)}: ${a.openedAs}` +
                `${a.ownFiles === null ? "" : ` with ${a.ownFiles} of ${e.ownFilesBefore} files`}` +
                `${a.intact === null ? "" : a.intact ? ", every one intact" : ", NOT intact"}, ` +
                `${a.refusals} refused (${a.storeRefusals} the store's)` +
                (a.steps === undefined || a.steps.length === 0
                  ? ""
                  : ` (steps: ${a.steps.map((x) => `${x.step} ${ms(x.ms)}`).join(", ")})`),
            )
            .join("; "),
  });
  const ro = r.reopen;
  out.push({
    n: `store-reopen${sfx}`,
    title:
      `The store opened again after the import, as a new page opens it, five times in ` +
      `groups and five times all at once${on}`,
    status: ro === null ? "UNTESTED" : ro.ok ? "PASS" : "FAIL",
    observed:
      ro === null
        ? "not tried"
        : !ro.ok
          ? `refused: ${ro.error ?? "?"}`
          : `in groups: ${spreadText(ro.grouped)}; all at once: ${spreadText(ro.together)}; ` +
            `steps (median in groups): ${ro.steps
              .map((x) => `${x.step} ${ms(x.medianMs)}`)
              .join(", ")}`,
  });
  const o = r.overLimit;
  const sessionsText = o.sessions
    .map(
      (x, k) =>
        `start ${k + 1}: ${x.openedAs}` +
        `${x.opened === null ? "" : `, ${x.opened} held`}, ${x.refusals} refused ` +
        `(${x.storeRefusals} the store's)`,
    )
    .join("; ");
  // Pass line: where every file can be held, normal; where not, open only to
  // copy out each time, at most a group of the store's files refused at the
  // first start and none after; the folder unchanged; the last export every
  // file with its bytes, none left out, and read without a handle only those
  // refused at the first start (they are not asked for again).
  const overOk =
    o.openedAs === "started" ||
    (o.sessions.length === 3 &&
      o.sessions.every((x) => x.openedAs === "exportOnly") &&
      o.sessions[0]!.storeRefusals <= 64 &&
      o.sessions.slice(1).every((x) => x.storeRefusals === 0) &&
      o.unchanged === true &&
      o.notExported === 0 &&
      (o.notLatest ?? 0) <= o.sessions[0]!.storeRefusals);
  out.push({
    n: `store-over-limit${sfx}`,
    title:
      `A store of ${o.files} files (made without opening them all) started three times ` +
      `and exported${on}`,
    status: o.openError === null && o.exportedSame === true && overOk ? "PASS" : "FAIL",
    observed:
      o.openError !== null
        ? `did not open: ${o.openError}; ${sessionsText}`
        : `${sessionsText}; ` +
          (o.openedAs === "exportOnly"
            ? `folder ${o.unchanged === true ? "unchanged" : "CHANGED"}; `
            : "") +
          `exported ${o.exported ?? "?"} files, ` +
          (o.exportedSame === true
            ? "every one the same"
            : `not the same (${o.exportError ?? "?"})`) +
          (o.notExported === null || o.notExported === 0 ? "" : `, ${o.notExported} left out`) +
          (o.notLatest === null || o.notLatest === 0
            ? ""
            : `, ${o.notLatest} read without a handle`),
  });
  return out;
}

/** The rows of the facts that need a worker ended and a new one started. */
export function newWorkerRows(
  ended: EndedWorkerFacts | null,
  fresh: NewWorkerFacts | null,
  imposed: number | null,
  error: string | null,
): Row[] {
  const tag =
    imposed === null
      ? ""
      : ` (a limit of ${imposed} imposed on this browser: the model, which keeps nothing from ` +
        "one worker to the next, not another browser)";
  const refused = ended?.victimsRefused.filter((x) => x).length ?? 0;
  const tried = fresh?.tries ?? [];
  const rows: Row[] = [
    {
      n: imposed === null ? "limit-new-worker" : "limit-new-worker-imposed",
      title:
        "Files refused at the limit in one worker; that worker ended; each tried once from a " +
        `new worker, at once and 1, 5 and 20 s after it began${tag}`,
      status:
        error !== null || ended === null || fresh === null
          ? "FAIL"
          : refused === 0
            ? "UNTESTED"
            : "PASS",
      observed:
        error !== null
          ? `the workers failed: ${error}`
          : ended === null || fresh === null
            ? "not run"
            : `the first worker held ${ended.limitSeen}; ${refused} of ` +
              `${ended.victimsRefused.length} refused there` +
              (refused === 0 ? " (no limit met: nothing to try)" : "") +
              "; in the new worker: " +
              tried
                .map(
                  (t) =>
                    `${t.atMs / 1000} s ${t.opened ? "opened" : `refused (${t.error ?? "?"})`}`,
                )
                .join(", "),
    },
    {
      n: "getfile-new-worker",
      title:
        "A file written through a handle (flushed, the handle left open) in one worker; that " +
        "worker ended; the file read through getFile() in a new worker: are the bytes the latest?",
      status:
        error !== null || fresh === null || ended?.latestWritten !== true
          ? "FAIL"
          : fresh.latest === null
            ? "FAIL"
            : "PASS",
      observed:
        error !== null
          ? `the workers failed: ${error}`
          : fresh === null
            ? "not run"
            : fresh.latest === "second"
              ? "the latest bytes"
              : fresh.latest === "first"
                ? "the bytes before the last write: an older copy"
                : fresh.latest === "neither"
                  ? "bytes that are neither write"
                  : `could not be read: ${fresh.latestError ?? "?"}`,
    },
  ];
  return rows;
}

async function sendResults(): Promise<void> {
  const main =
    phase === "done"
      ? "Done. You can touch the page now."
      : "The measurement stopped before the end.";
  const kind = phase === "done" ? "done" : "alert";
  const before = phase === "done" ? "" : `${stopped ?? ""}. `;
  const fallback = 'Press "Copy the results" below the table and send back the JSON.';
  if (REPORT_PORT === null) {
    guide(kind, main, `${before}${fallback}`);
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
    guide(
      kind,
      main,
      `${before}Results saved: ${body.file} (in skeleton-results/ where make was run). ` +
        "Nothing to copy.",
    );
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    document.body.dataset["saved"] = "failed";
    guide("alert", main, `${before}Saving the results failed (${why}). ${fallback}`);
  }
}

function stop(why: string): void {
  phase = "stopped";
  stopped = why;
  banner.textContent = `The measurement stopped: ${why}`;
  document.body.dataset["storage"] = "stopped";
  render();
  void sendResults();
}

(document.getElementById("copy") as HTMLButtonElement).addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(json.value);
    banner.textContent = "Results copied.";
  } catch {
    json.select();
    banner.textContent =
      "Select-all done: copy with the keyboard (the browser refused the clipboard).";
  }
});

const pageBegan = performance.now();

/** Sends `message` to `w` and waits for an answer of `kind` (or `failed`, an error, the time). */
function askWorker(w: Worker, message: unknown, kind: string, ms: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no ${kind} within ${ms / 1000} s`)), ms);
    w.addEventListener("error", (e) => {
      clearTimeout(timer);
      reject(new Error(`the worker failed: ${e.message || "no message"}`));
    });
    w.addEventListener("message", (e: MessageEvent) => {
      const m = e.data as { kind?: string; message?: string };
      if (m.kind === "failed") {
        clearTimeout(timer);
        reject(new Error(m.message ?? "the worker gave no reason"));
      } else if (m.kind === kind) {
        clearTimeout(timer);
        resolve(m);
      }
    });
    w.postMessage(message);
  });
}

/**
 * The facts that need a worker ended: one worker refuses files at the limit
 * and is ended with its handles open; a new one tries them and reads a file
 * the first wrote; a third removes the scratch folder. With `imposed`, the
 * workers impose that limit (no limit was met in this browser).
 */
async function newWorkerFacts(workerUrl: URL, imposed: number | null): Promise<Row[]> {
  const folder = [`webmush-measure-scratch-xw-${Math.floor(Math.random() * 2 ** 32).toString(16)}`];
  const start = () => new Worker(workerUrl, { type: "module", name: "WebMUSH storage facts" });
  let ended: EndedWorkerFacts | null = null;
  let fresh: NewWorkerFacts | null = null;
  let error: string | null = null;
  try {
    banner.textContent = "A worker refuses files at the limit, then is ended";
    const first = start();
    try {
      ended = (
        (await askWorker(
          first,
          { kind: "refuse-and-end", folder, imposed },
          "ended-facts",
          120_000,
        )) as { facts: EndedWorkerFacts }
      ).facts;
    } finally {
      first.terminate();
    }
    banner.textContent = "A new worker tries them at once and 1, 5 and 20 s later";
    const second = start();
    try {
      fresh = (
        (await askWorker(
          second,
          { kind: "try-in-new", folder, imposed, atMs: [0, 1000, 5000, 20000] },
          "new-facts",
          120_000,
        )) as { facts: NewWorkerFacts }
      ).facts;
    } finally {
      second.terminate();
    }
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  const third = start();
  try {
    const r = (await askWorker(third, { kind: "remove-folder", folder }, "removed", 120_000)) as {
      error: string | null;
    };
    if (r.error !== null) error ??= `the scratch folder was not removed: ${r.error}`;
  } catch (err) {
    error ??= `the scratch folder was not removed: ${err instanceof Error ? err.message : err}`;
  } finally {
    third.terminate();
  }
  return newWorkerRows(ended, fresh, imposed, error);
}

function main(): void {
  guide(
    "auto",
    "Storage measurement in progress. Do not type or click anything on this page.",
    "Measuring what this browser's private file system allows, in scratch folders that are " +
      "removed afterwards. It takes from a few seconds to a few minutes.",
  );
  render();
  const workerUrl = new URL("../../../engine/storage/measure-worker.js", location.href);
  const worker = new Worker(workerUrl, {
    type: "module",
    name: "WebMUSH storage measurement",
  });
  worker.addEventListener("error", (e) => stop(`the worker failed: ${e.message || "no message"}`));
  // The second worker the measurement asks for (a worker cannot be relied on
  // to start one itself): the same file, told to hold handles.
  let second: Worker | null = null;
  worker.addEventListener("message", (e: MessageEvent) => {
    const m = e.data as { kind: string; folder?: string[]; count?: number };
    if (m.kind === "helper-hold") {
      second = new Worker(workerUrl, { type: "module", name: "WebMUSH handle helper" });
      second.addEventListener("error", (ev) =>
        worker.postMessage({
          kind: "helper-held",
          held: 0,
          error: `the second worker failed: ${ev.message || "no message"}`,
        }),
      );
      second.addEventListener("message", (ev: MessageEvent) => {
        const a = ev.data as { kind: string; held?: number };
        if (a.kind === "held") worker.postMessage({ kind: "helper-held", held: a.held ?? 0 });
        if (a.kind === "released") {
          second?.terminate();
          second = null;
          worker.postMessage({ kind: "helper-released" });
        }
      });
      second.postMessage({ kind: "hold", folder: m.folder ?? [], count: m.count ?? 0 });
    } else if (m.kind === "helper-release") {
      if (second === null) worker.postMessage({ kind: "helper-released" });
      else second.postMessage({ kind: "release" });
    }
  });
  worker.addEventListener("message", (e: MessageEvent) => {
    const m = e.data as { kind: string; text?: string; figures?: Figures; message?: string };
    if (m.kind === "progress") {
      banner.textContent = m.text ?? "";
      guideDetail.textContent = `Now: ${m.text ?? ""}`;
    } else if (m.kind === "done" && m.figures !== undefined) {
      const f = m.figures;
      figures = f;
      rows = rowsOf(f);
      render();
      worker.terminate();
      void newWorkerFacts(workerUrl, f.limitFacts === null ? 253 : null).then((more) => {
        rows = [...rows, ...more];
        phase = "done";
        banner.textContent = `Done in ${Math.round((performance.now() - pageBegan) / 1000)} s.`;
        document.body.dataset["storage"] = "done";
        render();
        void sendResults();
      });
    } else if (m.kind === "failed") {
      worker.terminate();
      stop(m.message ?? "the worker gave no reason");
    }
  });
  worker.postMessage({ kind: "start" });
}

main();
