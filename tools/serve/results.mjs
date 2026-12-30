// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The receiver for the self-running test page's results. The page is served
// by the proxy and is cross-origin isolated, so it cannot post to the proxy
// (which only serves files and relays the MUD); instead it posts to this
// small server on a second port of 127.0.0.1, which answers CORS requests
// from the page's own origin only. Each accepted run is written to one file
// in the results folder, under a name this module builds from fixed words
// and the time; nothing from the request goes into the path.

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";

/** The largest body accepted: a run's JSON is a few tens of kilobytes. */
export const MAX_BYTES = 1024 * 1024;

/** The browser engine named by a user agent, as one of a fixed set of words. */
export function engineOf(userAgent) {
  const ua = typeof userAgent === "string" ? userAgent : "";
  // Ladybird names Chrome and Safari too, so it is looked for first.
  if (/\bLadybird\/\d/.test(ua)) return "ladybird";
  if (/\bFirefox\/\d/.test(ua)) return "firefox";
  if (/\b(Chrome|Chromium|Edg)\/\d/.test(ua)) return "chromium";
  if (/\bSafari\/\d/.test(ua) && /\bVersion\/\d/.test(ua)) return "safari";
  return "other";
}

/** The run's mode as one of a fixed set of words. */
export function modeOf(results) {
  const m = results?.mode;
  return m === "hand" || m === "auto" || m === "measure" || m === "storage" ? m : "unknown";
}

const pad = (n) => String(n).padStart(2, "0");

/** `firefox-auto-20261209-121155.json`, built from fixed words and the local time. */
export function fileNameFor(results, when) {
  const stamp =
    `${when.getFullYear()}${pad(when.getMonth() + 1)}${pad(when.getDate())}-` +
    `${pad(when.getHours())}${pad(when.getMinutes())}${pad(when.getSeconds())}`;
  return `${engineOf(results?.userAgent)}-${modeOf(results)}-${stamp}.json`;
}

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** The stack measurement's figures (the page's `figures.measure`) in words, or null. */
export function measuredText(measure) {
  if (typeof measure !== "object" || measure === null) return null;
  const parts = [];
  const lpeg = measure.lpeg;
  if (typeof lpeg === "object" && lpeg !== null) {
    const killed = num(lpeg.killedAt);
    parts.push(
      `nested lpeg captures from Lua depth ${num(lpeg.luaDepth) ?? "?"}: largest survived ` +
        `${num(lpeg.survived) ?? "none"}, killed ${
          killed === null ? `none to ${num(lpeg.to) ?? "?"}` : `at ${killed}`
        }`,
    );
  }
  const pcall = measure.pcall;
  if (typeof pcall === "object" && pcall !== null) {
    const killed = num(pcall.killedAt);
    parts.push(
      `nested pcall: largest survived ${num(pcall.survived) ?? "none"}, killed ${
        killed === null ? `none to ${num(pcall.to) ?? "?"}` : `at ${killed}`
      }`,
    );
  }
  return parts.length === 0 ? null : parts.join("; ");
}

// ---------------------------------------------------------------------------
// The browser measurement run (`figures.measureRun`): one table row per
// measurement with every figure, the smallest death, the production limit,
// and the ratio of the limit to the smallest death; then the arithmetic of
// the re-entry cost.

/** A ratio above this marks a limit set closer to the death than half. */
export const RATIO_WARN = 0.5;

/** One sweep's figure in words: the value that killed the module, or why none did. */
export function sweepFigure(s, unit = (v) => String(v)) {
  if (typeof s !== "object" || s === null) return "not run";
  if (typeof s.untested === "string") return `UNTESTED (${s.untested})`;
  if (s.done !== true) return "not finished";
  if (num(s.killedAt) !== null) return unit(s.killedAt);
  if (typeof s.error === "string") return `no death: ordinary error at ${s.error}`;
  return `none to ${unit(num(s.to) ?? 0)}`;
}

const deathOf = (s) => (s?.done === true && s.untested == null ? num(s?.killedAt) : null);

/** limit / smallest death, or null when either is missing. */
export function ratio(limit, smallest) {
  return num(limit) !== null && num(smallest) !== null && smallest > 0 ? limit / smallest : null;
}

const round = (x, d = 2) => Math.round(x * 10 ** d) / 10 ** d;

/**
 * The re-entry cost from the measurement's figures. P is the smallest
 * nested-pcall depth at death; R0, R1, R2 the re-entries at death with each
 * call nested 0, k1 and k2 Lua levels below the last. With S the stack, p
 * the stack one Lua level takes, and c the levels one re-entry takes apart
 * from its k: S = R (c + k) p, so
 *   from the two k values alone:  c = (R2 k2 - R1 k1) / (R1 - R2)
 *   from P (S = P p) and each k:  c = P / R - k
 * The host charges `weight` levels per re-entry; when a re-entry really
 * costs c > weight, a script can reach the Lua nesting limit L plus, for
 * each of up to min(cap, L / weight) re-entries, c - weight levels more
 * than the limit counts: the worst case, compared with P. A figure that is
 * missing or not a number leaves out the lines that need it.
 * @param {{ P?: any, R0?: any, R1?: any, R2?: any, k1?: any, k2?: any, weight?: any,
 *   cap?: any, luaNesting?: any }} figures
 */
export function reentryCost({ P, R0, R1, R2, k1, k2, weight, cap, luaNesting }) {
  /**
   * @type {{ lines: string[], fromK: number | null, fromP: number[], worst: number | null,
   *   worstRatio: number | null }}
   */
  const out = { lines: [], fromK: null, fromP: [], worst: null, worstRatio: null };
  const ok = (x) => num(x) !== null && x > 0;
  if (ok(R1) && ok(R2) && ok(k1) && ok(k2) && R1 !== R2) {
    out.fromK = (R2 * k2 - R1 * k1) / (R1 - R2);
    out.lines.push(
      `from the two k values: c = (R2*k2 - R1*k1) / (R1 - R2) = (${R2}*${k2} - ${R1}*${k1}) / ` +
        `(${R1} - ${R2}) = ${round(out.fromK, 1)} levels per re-entry`,
    );
  }
  if (ok(P)) {
    for (const [k, R] of [
      [0, R0],
      [k1, R1],
      [k2, R2],
    ]) {
      if (!ok(R) || num(k) === null) continue;
      const c = P / R - k;
      out.fromP.push(c);
      out.lines.push(
        `from P and k = ${k}: c = P / R - k = ${P} / ${R} - ${k} = ${round(
          c,
          1,
        )} levels per re-entry`,
      );
    }
  }
  const all = /** @type {number[]} */ ([out.fromK, ...out.fromP].filter((x) => num(x) !== null));
  if (all.length > 0 && ok(weight) && ok(cap) && ok(luaNesting)) {
    const c = Math.max(...all);
    const r = Math.min(cap, Math.floor(luaNesting / weight));
    out.worst = luaNesting + r * Math.max(0, c - weight);
    out.lines.push(
      `production weight ${weight}, cap ${cap}: with the largest c (${round(c, 1)}), the worst ` +
        `case is L + min(cap, L/weight) * max(0, c - weight) = ${luaNesting} + ${r} * ` +
        `${round(Math.max(0, c - weight), 1)} = ${round(out.worst, 1)} levels of stack`,
    );
    if (ok(P)) {
      out.worstRatio = /** @type {number} */ (out.worst) / P;
      out.lines.push(
        `that is ${round(out.worstRatio)} of the smallest nested-pcall death (${P})` +
          (out.worstRatio > RATIO_WARN ? " (above half)" : ""),
      );
    }
  }
  return out;
}

/** The measurement table of one run: rows of figures, and the re-entry arithmetic. */
export function measureTable(figures) {
  const m = figures?.measureRun;
  if (typeof m !== "object" || m === null) return null;
  const L = m.limits ?? {};
  const sweeps = Object.values(m.sweeps ?? {});
  const of = (kind, where) =>
    sweeps.filter((s) => s?.kind === kind && (where === undefined || s.where === where));
  const rows = [];
  const add = (name, list, limit, unit = (v) => String(v), deathUnit = (v) => v) => {
    const deaths = list
      .map(deathOf)
      .filter((x) => x !== null)
      .map(deathUnit);
    const smallest = deaths.length > 0 ? Math.min(...deaths) : null;
    const r = ratio(limit, smallest);
    rows.push({
      name,
      figures: list.length === 0 ? ["not run"] : list.map((s) => sweepFigure(s, unit)),
      smallest,
      spread: deaths.length > 1 ? Math.max(...deaths) - /** @type {number} */ (smallest) : null,
      limit: num(limit),
      ratio: r,
      warn: r !== null && r > RATIO_WARN,
    });
  };
  const byRepeat = (a, b) => (num(a.repeat) ?? 0) - (num(b.repeat) ?? 0);
  add("nested pcall (Lua nesting)", of("pcall").sort(byRepeat), L.luaNesting);
  const lpeg = of("lpeg").sort(byRepeat);
  const depth = lpeg.map((s) => num(s.depth)).find((x) => x !== null);
  add(`nested lpeg captures from Lua depth ${depth ?? "?"}`, lpeg, L.lpegCaptureNesting);
  const bytes = (v) => 2 * v + 1;
  const wild = (v) => `${v} wildcards = ${bytes(v)} bytes`;
  const likeLimit = num(L.sqliteExpressionDepth) === null ? null : 2 * L.sqliteExpressionDepth;
  for (const kind of ["like", "glob"]) {
    for (const where of ["shallow", "deep"]) {
      add(
        `${kind.toUpperCase()} from ${where} Lua, bytes`,
        of(kind, where),
        likeLimit,
        wild,
        bytes,
      );
    }
  }
  // SQLite's JSON nesting limit follows the expression depth (twice it, at
  // most SQLite's own 1,000)
  const jsonLimit =
    num(L.sqliteExpressionDepth) === null ? null : Math.min(1000, 2 * L.sqliteExpressionDepth);
  for (const where of ["shallow", "deep"]) {
    add(`JSON nested arrays from ${where} Lua`, of("json", where), jsonLimit);
  }
  add("SQLite expression depth, deep Lua, Lua's sqlite3", of("expr"), L.sqliteExpressionDepth);
  add("SQLite expression depth, deep Lua, Database*", of("dbexpr"), L.sqliteExpressionDepth);
  add("parser: nested functions, deep Lua", of("parser"), L.parserNesting);
  // the deepest chain of views the production expression depth admits: the
  // outer SELECT counts 1 and each view 2, down to the view at its foot
  const viewsLimit =
    num(L.sqliteExpressionDepth) === null
      ? null
      : Math.floor((L.sqliteExpressionDepth - 1) / 2) - 1;
  const views = of("views", "deep").filter((s) => s.skipped !== true);
  add(
    "stacked views, deep Lua, Database*, first use in a fresh load",
    views.filter((s) => s.cold === true),
    viewsLimit,
  );
  add(
    "stacked views, deep Lua, Database*, rising in one load",
    views.filter((s) => s.cold !== true),
    viewsLimit,
  );
  const reent = of("reent").sort((a, b) => (num(a.k) ?? 0) - (num(b.k) ?? 0));
  const [r0, r1, r2] = reent;
  if (r0 !== undefined) add("re-entries at death, k = 0 (cap)", [r0], L.reentryCap);
  for (const r of [r1, r2]) {
    if (r !== undefined) add(`re-entries at death, k = ${r.k}`, [r], null);
  }
  const pcalls = of("pcall")
    .map(deathOf)
    .filter((x) => x !== null);
  const cost = reentryCost({
    P: pcalls.length > 0 ? Math.min(...pcalls) : null,
    R0: deathOf(r0),
    R1: deathOf(r1),
    R2: deathOf(r2),
    k1: num(r1?.k),
    k2: num(r2?.k),
    weight: num(L.reentryWeight),
    cap: num(L.reentryCap),
    luaNesting: num(L.luaNesting),
  });
  return { column: L.column ?? "?", rows, cost, tookS: num(figures?.measureTookS) };
}

/** The measurement table as terminal lines. */
export function measureLines(figures) {
  const t = measureTable(figures);
  if (t === null) return [];
  const lines = [
    `  measurement (limits column ${t.column}) | figures at death | smallest | production limit ` +
      `| limit / smallest`,
  ];
  for (const r of t.rows) {
    const ratioText = r.ratio === null ? "-" : `${round(r.ratio)}${r.warn ? " ABOVE HALF" : ""}`;
    lines.push(
      `  ${r.name} | ${r.figures.join(", ")} | ${r.smallest ?? "-"}${
        r.spread === null ? "" : ` (spread ${r.spread})`
      } | ${r.limit ?? "-"} | ${ratioText}`,
    );
  }
  if (t.cost.lines.length > 0) {
    lines.push("  re-entry cost, in Lua nesting levels (c):");
    for (const l of t.cost.lines) lines.push(`    ${l}`);
  }
  if (t.tookS !== null) lines.push(`  the measurement run took ${t.tookS} s in this browser`);
  return lines;
}

/**
 * The storage measurement's table (`make skeleton-storage`): every row with
 * its result and what the page observed, since each row is a figure, and
 * the page's origin (whose private file system was measured). Empty for any
 * other run.
 */
export function storageLines(results) {
  if (modeOf(results) !== "storage") return [];
  const rows = Array.isArray(results?.results) ? results.results : [];
  const lines = ["  storage measurement | result | observed"];
  for (const r of rows) {
    lines.push(`  ${String(r?.n)} | ${String(r?.status)} | ${String(r?.observed)}`);
  }
  const took = num(results?.figures?.storage?.tookMs);
  if (took !== null) lines.push(`  the storage measurement took ${Math.round(took / 1000)} s`);
  if (typeof results?.origin === "string") lines.push(`  page origin: ${results.origin}`);
  const peak = num(results?.figures?.storage?.written?.peakBytes);
  if (peak !== null) {
    lines.push(
      `  peak scratch data written: ${Math.round((peak / (1024 * 1024)) * 10) / 10} MB ` +
        "(the test's own scratch data, removed afterwards; not what the client stores)",
    );
  }
  return lines;
}

/**
 * The terminal's summary of one run: a count line (with the stack
 * measurement's figures, any limits forced for testing, and a run that
 * kills the module in step 11 on purpose), then each step
 * that is not PASS with what the page observed.
 */
export function summarise(results) {
  const rows = Array.isArray(results?.results) ? results.results : [];
  const count = (s) => rows.filter((r) => r?.status === s).length;
  const figures = results?.figures ?? {};
  const measured = measuredText(figures.measure);
  const forced =
    typeof figures.forcedColumn === "string"
      ? ` (limits column forced to ${figures.forcedColumn})`
      : "";
  const died =
    typeof figures.dieLimits === "number"
      ? ` (dielimits: step 11 kills the module on purpose)`
      : "";
  const storage = typeof figures.storage === "string" ? `, storage ${figures.storage}` : "";
  const head =
    `${engineOf(results?.userAgent)} ${modeOf(results)}${storage}${forced}${died}: ${count("PASS")} ` +
    `PASS, ${count("FAIL")} FAIL, ${count("UNTESTED")} UNTESTED` +
    (results?.phase === "done" ? "" : ` (the run stopped early: ${String(results?.stopped)})`) +
    (measured === null ? "" : `; measured: ${measured}`);
  const table = storageLines(results);
  const lines = [head, ...measureLines(figures), ...table];
  for (const r of table.length > 0 ? [] : rows) {
    if (r?.status !== "PASS") {
      lines.push(`  ${String(r?.n)} ${String(r?.status)}: ${String(r?.observed)}`);
    }
  }
  return lines;
}

/** Whether a run has a failure, or did not reach its end. */
export function runFailed(results) {
  const rows = Array.isArray(results?.results) ? results.results : [];
  return results?.phase !== "done" || rows.length === 0 || rows.some((r) => r?.status === "FAIL");
}

/**
 * Starts the receiver on 127.0.0.1:`port` (0 for any free port). Accepts
 * `POST /results` with a JSON body of at most MAX_BYTES whose Origin header
 * is exactly `origin`, writes it into `dir`, and calls `onSaved` with the
 * file's name, its path and the parsed results. Resolves to the server and
 * its port.
 */
export function startResultsReceiver({ port, origin, dir, onSaved, now = () => new Date() }) {
  const server = http.createServer((req, res) => {
    const from = req.headers.origin;
    const cors = {
      "access-control-allow-origin": origin,
      "access-control-allow-methods": "POST",
      "access-control-allow-headers": "content-type",
      "access-control-max-age": "600",
      "cross-origin-resource-policy": "cross-origin",
      vary: "origin",
    };
    const reply = (status, body) => {
      res.writeHead(status, {
        ...(from === origin ? cors : {}),
        "content-type": "application/json",
      });
      res.end(JSON.stringify(body));
    };
    if (from !== origin) return reply(403, { error: "not from the test page's origin" });
    if (req.url !== "/results") return reply(404, { error: "not found" });
    if (req.method === "OPTIONS") {
      res.writeHead(204, cors);
      return res.end();
    }
    if (req.method !== "POST") return reply(405, { error: "POST only" });
    if (!/^application\/json\b/.test(req.headers["content-type"] ?? "")) {
      return reply(415, { error: "JSON only" });
    }
    const declared = Number(req.headers["content-length"] ?? 0);
    if (declared > MAX_BYTES) {
      reply(413, { error: "too large" });
      return req.destroy();
    }
    const chunks = [];
    let size = 0;
    let refused = false;
    req.on("data", (c) => {
      if (refused) return;
      size += c.length;
      if (size > MAX_BYTES) {
        refused = true;
        reply(413, { error: "too large" });
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (refused) return;
      let results;
      try {
        results = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        return reply(400, { error: "not JSON" });
      }
      if (typeof results !== "object" || results === null || !Array.isArray(results.results)) {
        return reply(400, { error: "not a run's results" });
      }
      try {
        mkdirSync(dir, { recursive: true });
        let name = fileNameFor(results, now());
        for (let i = 2; existsSync(path.join(dir, name)); i++) {
          name = fileNameFor(results, now()).replace(/\.json$/, `-${i}.json`);
        }
        const file = path.join(dir, name);
        writeFileSync(file, `${JSON.stringify(results, null, 2)}\n`, { flag: "wx" });
        reply(200, { file: name });
        onSaved?.({ name, file, results });
      } catch (e) {
        reply(500, { error: `could not write the file: ${e.message}` });
      }
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () =>
      resolve({
        server,
        port: /** @type {import("node:net").AddressInfo} */ (server.address()).port,
      }),
    );
  });
}
