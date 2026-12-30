// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import {
  engineOf,
  fileNameFor,
  MAX_BYTES,
  measuredText,
  measureLines,
  measureTable,
  modeOf,
  reentryCost,
  runFailed,
  startResultsReceiver,
  storageLines,
  summarise,
} from "./results.mjs";

/**
 * A measurement table, in the tests that know there is one.
 * @typedef {NonNullable<ReturnType<typeof measureTable>>} Table
 */

const UA = {
  firefox: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:133.0) Gecko/20100101 Firefox/133.0",
  safari:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like " +
    "Gecko) Version/18.2 Safari/605.1.15",
  chrome:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like " +
    "Gecko) Chrome/131.0.0.0 Safari/537.36",
  ladybird:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Ladybird/2026.52.1 AppleWebKit/537.36 " +
    "(KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36",
};

const run = (over = {}) => ({
  page: "WebMUSH walking skeleton",
  userAgent: UA.firefox,
  mode: "auto",
  phase: "done",
  stopped: null,
  results: [
    { n: "1", status: "PASS", observed: "fine" },
    { n: "7", status: "UNTESTED", observed: "answered by a person after 1.5 s" },
    { n: "11", status: "FAIL", observed: "the module died" },
  ],
  ...over,
});

describe("names and summaries", () => {
  test("the engine comes from a fixed set of words", () => {
    assert.equal(engineOf(UA.firefox), "firefox");
    assert.equal(engineOf(UA.safari), "safari");
    assert.equal(engineOf(UA.chrome), "chromium");
    assert.equal(engineOf(UA.ladybird), "ladybird");
    assert.equal(engineOf("../../etc/passwd"), "other");
    assert.equal(engineOf(undefined), "other");
  });

  test("the file name is built from fixed words and the time only", () => {
    const when = new Date(2026, 11, 9, 12, 11, 55);
    assert.equal(fileNameFor(run(), when), "firefox-auto-20261209-121155.json");
    assert.equal(
      fileNameFor(run({ mode: "../x", userAgent: "/" }), when),
      "other-unknown-20261209-121155.json",
    );
  });

  test("the summary counts each status and lists every step that is not PASS", () => {
    assert.deepEqual(summarise(run()), [
      "firefox auto: 1 PASS, 1 FAIL, 1 UNTESTED",
      "  7 UNTESTED: answered by a person after 1.5 s",
      "  11 FAIL: the module died",
    ]);
    assert.match(
      summarise(run({ phase: "after-reload", stopped: "boom" }))[0],
      /stopped early: boom/,
    );
  });

  test("the summary line carries the stack measurement and a forced column", () => {
    const measure = {
      lpeg: { luaDepth: 193, survived: 1500, killedAt: null, to: 1500 },
      pcall: { survived: 1795, killedAt: 1800, to: 2000 },
    };
    assert.equal(
      summarise(run({ figures: { measure, forcedColumn: "other" } }))[0],
      "firefox auto (limits column forced to other): 1 PASS, 1 FAIL, 1 UNTESTED; measured: " +
        "nested lpeg captures from Lua depth 193: largest survived 1500, killed none to 1500; " +
        "nested pcall: largest survived 1795, killed at 1800",
    );
    assert.equal(measuredText(undefined), null);
    assert.match(
      summarise(run({ figures: { dieLimits: 5000 } }))[0],
      /^firefox auto \(dielimits: step 11 kills the module on purpose\): /,
    );
  });

  test("a run fails on any FAIL, on an early stop, or when it has no rows", () => {
    assert.equal(runFailed(run()), true);
    assert.equal(runFailed(run({ results: [{ n: "1", status: "UNTESTED" }] })), false);
    assert.equal(runFailed(run({ phase: "kill", results: [{ n: "1", status: "PASS" }] })), true);
    assert.equal(runFailed(run({ results: [] })), true);
  });
});

describe("the measurement run's table", () => {
  const sw = (over) => ({ done: true, killedAt: null, error: null, untested: null, ...over });
  const figures = {
    measureTookS: 66,
    measureRun: {
      limits: {
        column: "chromium",
        luaNesting: 200,
        parserNesting: 200,
        sqliteExpressionDepth: 249,
        lpegCaptureNesting: 200,
        reentryWeight: 4,
        reentryCap: 16,
      },
      sweeps: {
        "pcall#2": sw({ kind: "pcall", repeat: 2, killedAt: 720 }),
        "pcall#1": sw({ kind: "pcall", repeat: 1, killedAt: 830 }),
        "pcall#3": sw({ kind: "pcall", repeat: 3, done: false }),
        "lpeg#1": sw({ kind: "lpeg", repeat: 1, killedAt: 1600, depth: 193 }),
        "like-shallow": sw({ kind: "like", where: "shallow", killedAt: 2424 }),
        "like-deep": sw({ kind: "like", where: "deep", killedAt: 300 }),
        "json-deep": sw({ kind: "json", where: "deep", to: 1000 }),
        "expr-deep": sw({ kind: "expr", where: "deep", error: "500: too large" }),
        "parser-deep": sw({ kind: "parser", where: "deep", untested: "not the test build" }),
        "views-cold-100": sw({ kind: "views", where: "deep", cold: true, to: 100 }),
        "views-cold-200": sw({ kind: "views", where: "deep", cold: true, killedAt: 200 }),
        "views-cold-300": sw({ kind: "views", where: "deep", cold: true, skipped: true }),
        "views-deep": sw({ kind: "views", where: "deep", killedAt: 425 }),
        "reent-k0": sw({ kind: "reent", k: 0, killedAt: 240 }),
        "reent-k1": sw({ kind: "reent", k: 8, killedAt: 61 }),
        "reent-k2": sw({ kind: "reent", k: 32, killedAt: 21 }),
      },
    },
  };
  const row = (name) =>
    /** @type {Table} */ (measureTable(figures)).rows.find((r) => r.name.startsWith(name));

  test("every figure in repeat order, the smallest, the limit and limit / smallest", () => {
    const r = row("nested pcall");
    assert.deepEqual(r.figures, ["830", "720", "not finished"]);
    assert.equal(r.smallest, 720);
    assert.equal(r.spread, 110);
    assert.equal(r.limit, 200);
    assert.equal(Math.round(r.ratio * 1000), 278);
    assert.equal(r.warn, false);
    assert.equal(row("nested lpeg captures from Lua depth 193").smallest, 1600);
  });

  test("LIKE and GLOB in wildcards and bytes, against the pattern limit in bytes", () => {
    const shallow = row("LIKE from shallow");
    assert.deepEqual(shallow.figures, ["2424 wildcards = 4849 bytes"]);
    assert.equal(shallow.smallest, 4849);
    assert.equal(shallow.limit, 498);
    const deep = row("LIKE from deep");
    assert.equal(deep.smallest, 601);
    assert.equal(deep.warn, true, "498 bytes is above half of a death at 601");
    assert.deepEqual(row("GLOB from shallow").figures, ["not run"]);
  });

  test("no death, an ordinary error and an untested sweep are words, never numbers", () => {
    assert.deepEqual(row("JSON nested arrays from deep").figures, ["none to 1000"]);
    assert.equal(row("JSON nested arrays from deep").smallest, null);
    assert.deepEqual(row("SQLite expression depth, deep Lua, Lua's").figures, [
      "no death: ordinary error at 500: too large",
    ]);
    assert.deepEqual(row("parser").figures, ["UNTESTED (not the test build)"]);
    assert.equal(row("parser").ratio, null);
  });

  test("stacked views: the cold ladder without its skipped values, then the rising sweep", () => {
    const cold = row("stacked views, deep Lua, Database*, first use");
    assert.deepEqual(cold.figures, ["none to 100", "200"]);
    assert.equal(cold.smallest, 200);
    assert.equal(cold.limit, 123, "views the expression depth 249 admits");
    assert.equal(cold.warn, true, "123 is above half of 200");
    assert.equal(row("stacked views, deep Lua, Database*, rising").smallest, 425);
    assert.equal(row("JSON nested arrays from deep").limit, 498, "twice the expression depth");
  });

  test("the re-entry cost, with its arithmetic", () => {
    const c = reentryCost({
      P: 830,
      R0: 240,
      R1: 61,
      R2: 21,
      k1: 8,
      k2: 32,
      weight: 4,
      cap: 16,
      luaNesting: 200,
    });
    // (21*32 - 61*8) / (61 - 21) = (672 - 488) / 40 = 4.6
    assert.equal(c.fromK, 4.6);
    assert.deepEqual(
      c.fromP.map((x) => Math.round(x * 100) / 100),
      [3.46, 5.61, 7.52],
    );
    // 200 + min(16, 50) * (7.52 - 4) = 256.4
    assert.equal(Math.round(/** @type {number} */ (c.worst) * 10) / 10, 256.4);
    assert.ok(c.lines.some((l) => l.includes("(21*32 - 61*8) / (61 - 21) = 4.6")));
    const t = /** @type {Table} */ (measureTable(figures));
    assert.equal(
      Math.round(/** @type {number} */ (t.cost.fromK) * 10) / 10,
      4.6,
      "P is the smallest pcall death",
    );
    assert.equal(row("re-entries at death, k = 0").limit, 16);
    assert.equal(reentryCost({ P: null, R0: null }).lines.length, 0);
  });

  test("the summary of a measurement run carries the table", () => {
    const results = {
      userAgent: UA.chrome,
      mode: "measure",
      phase: "done",
      results: [{ n: "O5", status: "FAIL", observed: "THE MODULE DIED in: x" }],
      figures,
    };
    assert.equal(modeOf(results), "measure");
    assert.equal(
      fileNameFor(results, new Date(2026, 0, 2, 3, 4, 5)),
      "chromium-measure-20260102-030405.json",
    );
    const lines = summarise(results);
    assert.match(lines[0], /^chromium measure: 0 PASS, 1 FAIL, 0 UNTESTED/);
    assert.ok(
      lines.some((l) =>
        /nested pcall \(Lua nesting\) \| 830, 720, not finished \| 720 \(spread 110\) \| 200 \| 0\.28$/.test(
          l,
        ),
      ),
    );
    assert.ok(lines.some((l) => /ABOVE HALF/.test(l)));
    assert.ok(lines.some((l) => /took 66 s/.test(l)));
    assert.ok(/** @type {string} */ (lines.at(-1)).startsWith("  O5 FAIL"));
    assert.deepEqual(measureLines({}), []);
  });

  test("the summary of a storage measurement is a table of every row", () => {
    const results = {
      userAgent: UA.safari,
      mode: "storage",
      phase: "done",
      results: [
        { n: "handles", status: "PASS", observed: "250 open, then file 251 refused" },
        { n: "store-import", status: "FAIL", observed: "the import did not run" },
      ],
      figures: { storage: { tookMs: 41000 } },
    };
    assert.equal(modeOf(results), "storage");
    assert.equal(
      fileNameFor(results, new Date(2026, 0, 2, 3, 4, 5)),
      "safari-storage-20260102-030405.json",
    );
    const lines = summarise(results);
    assert.match(lines[0], /^safari storage: 1 PASS, 1 FAIL, 0 UNTESTED/);
    assert.deepEqual(lines.slice(1), [
      "  storage measurement | result | observed",
      "  handles | PASS | 250 open, then file 251 refused",
      "  store-import | FAIL | the import did not run",
      "  the storage measurement took 41 s",
    ]);
    assert.deepEqual(
      storageLines({ mode: "storage", origin: "http://127.0.0.1:8080", results: [] }).at(-1),
      "  page origin: http://127.0.0.1:8080",
    );
    assert.deepEqual(
      storageLines({
        mode: "storage",
        results: [],
        figures: { storage: { written: { peakBytes: 268435456 } } },
      }).at(-1),
      "  peak scratch data written: 256 MB (the test's own scratch data, removed afterwards; " +
        "not what the client stores)",
    );
    assert.deepEqual(storageLines({ mode: "measure", results: [] }), []);
  });
});

describe("the receiver", () => {
  const origin = "http://127.0.0.1:8501";
  let dir, receiver, url;
  const saved = [];
  before(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "webmush-results-"));
    receiver = await startResultsReceiver({
      port: 0,
      origin,
      dir: path.join(dir, "skeleton-results"),
      onSaved: (s) => saved.push(s),
      now: () => new Date(2026, 11, 9, 12, 11, 55),
    });
    url = `http://127.0.0.1:${receiver.port}/results`;
  });
  after(() => {
    receiver.server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const post = (body, headers = {}) =>
    fetch(url, {
      method: "POST",
      headers: { origin, "content-type": "application/json", ...headers },
      body,
    });

  test("answers the preflight from the page's origin with CORS headers", async () => {
    const r = await fetch(url, {
      method: "OPTIONS",
      headers: { origin, "access-control-request-method": "POST" },
    });
    assert.equal(r.status, 204);
    assert.equal(r.headers.get("access-control-allow-origin"), origin);
    assert.match(r.headers.get("access-control-allow-headers") ?? "", /content-type/);
  });

  test("writes a run to a file it names itself, and reports it", async () => {
    const r = await post(JSON.stringify(run()));
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("access-control-allow-origin"), origin);
    assert.deepEqual(await r.json(), { file: "firefox-auto-20261209-121155.json" });
    const files = readdirSync(path.join(dir, "skeleton-results"));
    assert.deepEqual(files, ["firefox-auto-20261209-121155.json"]);
    const written = JSON.parse(readFileSync(path.join(dir, "skeleton-results", files[0]), "utf8"));
    assert.equal(written.results.length, 3);
    assert.equal(saved.at(-1).name, "firefox-auto-20261209-121155.json");
  });

  test("a second run in the same second gets its own file", async () => {
    const r = await post(JSON.stringify(run()));
    assert.deepEqual(await r.json(), { file: "firefox-auto-20261209-121155-2.json" });
  });

  test("refuses other origins, other paths, other methods and other types", async () => {
    assert.equal((await post("{}", { origin: "http://evil.test" })).status, 403);
    assert.equal((await post("{}", { origin: "" })).status, 403);
    const other = await fetch(url.replace("/results", "/x"), {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(other.status, 404);
    assert.equal((await fetch(url, { headers: { origin } })).status, 405);
    assert.equal((await post("{}", { "content-type": "text/plain" })).status, 415);
  });

  test("refuses what is not a run's JSON, and bodies over the limit", async () => {
    assert.equal((await post("not json")).status, 400);
    assert.equal((await post(JSON.stringify({ hello: 1 }))).status, 400);
    const big = JSON.stringify(run({ pad: "x".repeat(MAX_BYTES) }));
    const r = await post(big).catch(() => null);
    assert.ok(r === null || r.status === 413);
    assert.equal(readdirSync(path.join(dir, "skeleton-results")).length, 2);
  });
});
