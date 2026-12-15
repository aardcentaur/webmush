// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The plan of the browser measurement run: which page loads it makes, on
// which build of the VM, and what each sweep tries. Kept apart from the page
// so that Node can test it.
//
// Every sweep rises from a starting value in fixed steps until the module
// dies (the expected end of a measurement), a value ends in an ordinary Lua
// error, or the sweep's last value is reached. It runs on the VM's test
// build with the one limit it measures lifted out of the way and every other
// limit at this browser engine's production value:
//
//   killable    the test build with the Lua nesting limit and the host's
//               re-entry cap lifted when the module is loaded (nested pcall,
//               re-entry);
//   testbuild   the test build with the production limits; the plugin lifts
//               the one limit it measures while it runs (lpeg captures, the
//               parser, one SQLite connection's expression depth or LIKE
//               pattern length);
//   module      the production module, for the kill attempts.

/** The limits of one column of the engine's table, as the page knows them. */
export interface MeasureLimits {
  readonly column: "chromium" | "firefox" | "other";
  readonly luaNesting: number;
  readonly parserNesting: number;
  readonly sqliteExpressionDepth: number;
  readonly lpegCaptureNesting: number;
  readonly reentryWeight: number;
  readonly reentryCap: number;
}

export type MeasureBuild = "module" | "killable" | "testbuild";

/** What a sweep nests, and how the plugin is asked for one value of it. */
export type SweepKind =
  "pcall" | "lpeg" | "like" | "glob" | "json" | "expr" | "dbexpr" | "parser" | "views" | "reent";

export interface SweepSpec {
  /** Unique in the run: kind, where, and the repeat or the k. */
  readonly key: string;
  readonly kind: SweepKind;
  /** The results row the sweep belongs to. */
  readonly row: string;
  readonly label: string;
  /** Lua nesting the thing runs from: the alias's own call, or five levels
   * short of the deepest the engine allows. */
  readonly where: "shallow" | "deep";
  readonly from: number;
  readonly step: number;
  readonly to: number;
  /** Re-entry only: Lua levels each call is nested below the last. */
  readonly k?: number;
  /** pcall and lpeg: which of the repeats (1 ...). */
  readonly repeat?: number;
  /** One value in a fresh page load, so that it is the first use of that
   * path's code (skipped once a smaller value of the same ladder died). */
  readonly cold?: boolean;
}

export interface LoadSpec {
  readonly id: string;
  readonly build: MeasureBuild;
  /** What the hands-off notice says this load does. */
  readonly what: string;
  /** The sweeps, in order; "attacks" for the kill attempts' load. */
  readonly tasks: readonly (SweepSpec | "attacks")[];
  /** Rough seconds the load takes in Chromium, for the time-left estimate. */
  readonly estimateS: number;
}

/** How many fresh page loads nested pcall and nested lpeg captures each get. */
export const REPEATS = 5;

/** The highest values the module can be asked for at all. */
export const CEILING = {
  pcall: 5000,
  lpeg: 20000,
  /** SQLite's compile-time LIKE and GLOB pattern ceiling is 50,000 bytes. */
  like: 24000,
  /** SQLite's JSON parser refuses deeper nesting (a compile-time constant). */
  json: 1000,
  /** The test build's compile-time expression depth ceiling. */
  expr: 100000,
  parser: 50000,
  reent: 5000,
  /** Views stacked in one database: far past any browser's stack. */
  views: 5000,
} as const;

const fine = (l: MeasureLimits): boolean => l.column === "other";

/** The pcall sweep of one repeat. */
export function pcallSweep(l: MeasureLimits, repeat: number): SweepSpec {
  return {
    key: `pcall#${repeat}`,
    kind: "pcall",
    row: "pcall",
    label: `nested pcall, load ${repeat}`,
    where: "shallow",
    from: l.luaNesting,
    step: fine(l) ? 2 : 5,
    to: CEILING.pcall,
    repeat,
  };
}

/** The nested-capture sweep of one repeat (from deep Lua nesting). */
export function lpegSweep(l: MeasureLimits, repeat: number): SweepSpec {
  return {
    key: `lpeg#${repeat}`,
    kind: "lpeg",
    row: "lpeg",
    label: `nested lpeg captures from deep Lua nesting, load ${repeat}`,
    where: "deep",
    from: l.lpegCaptureNesting,
    step: fine(l) ? 5 : 20,
    to: CEILING.lpeg,
    repeat,
  };
}

/** The sweeps of the SQLite and parser load. */
export function sqliteSweeps(l: MeasureLimits): SweepSpec[] {
  const out: SweepSpec[] = [];
  // LIKE and GLOB: the production pattern limit is 2 x the expression
  // depth in bytes, and each wildcard takes two bytes ("%a"), so the limit
  // admits about as many wildcards as the expression depth.
  for (const kind of ["like", "glob"] as const) {
    for (const where of ["shallow", "deep"] as const) {
      out.push({
        key: `${kind}-${where}`,
        kind,
        row: "like",
        label: `${kind.toUpperCase()} wildcards from ${where} Lua nesting`,
        where,
        from: l.sqliteExpressionDepth,
        step: fine(l) ? 5 : 25,
        to: CEILING.like,
      });
    }
  }
  for (const where of ["shallow", "deep"] as const) {
    out.push({
      key: `json-${where}`,
      kind: "json",
      row: "json",
      label: `JSON nested arrays from ${where} Lua nesting`,
      where,
      from: fine(l) ? 10 : 25,
      step: fine(l) ? 10 : 25,
      to: CEILING.json,
    });
  }
  out.push({
    key: "expr-deep",
    kind: "expr",
    row: "expr",
    label: "SQLite expression depth from deep Lua nesting (Lua's sqlite3)",
    where: "deep",
    from: l.sqliteExpressionDepth,
    step: fine(l) ? 3 : 10,
    to: CEILING.expr,
  });
  out.push({
    key: "dbexpr-deep",
    kind: "dbexpr",
    row: "expr",
    label: "SQLite expression depth from deep Lua nesting (Database* functions)",
    where: "deep",
    from: l.sqliteExpressionDepth,
    step: fine(l) ? 3 : 10,
    to: CEILING.expr,
  });
  out.push({
    key: "parser-deep",
    kind: "parser",
    row: "parser",
    label: "nested function definitions from deep Lua nesting",
    where: "deep",
    from: l.parserNesting,
    step: fine(l) ? 3 : 10,
    to: CEILING.parser,
  });
  return out;
}

/**
 * Views stacked on views (`SELECT x FROM v<n-1>`), queried through the
 * Database* functions from deep Lua with the expression depth (which also
 * bounds this nesting) lifted for that database. The first query of a chain
 * works out every view's columns by a recursion through all the views below
 * it, the deepest path; SQLite remembers them afterwards. `viewsColdLadder`:
 * one chain per fresh page load, rising, until one kills the module, so that
 * each value is that code's first use in the load. `viewsSweep`: the same
 * rising in steps in one load (each value a new database, so SQLite's side
 * is cold every time, but the browser's code is warm after the first).
 */
export function viewsColdLadder(l: MeasureLimits): SweepSpec[] {
  const values = fine(l)
    ? [20, 40, 60, 80, 120, 160, 240, 320]
    : [100, 200, 300, 400, 600, 800, 1200, 1600];
  return values.map((v) => ({
    key: `views-cold-${v}`,
    kind: "views" as const,
    row: "views",
    label: `${v} stacked views queried from deep Lua nesting, first use in a fresh load`,
    where: "deep" as const,
    from: v,
    step: 1,
    to: v,
    cold: true,
  }));
}

export function viewsSweep(l: MeasureLimits): SweepSpec {
  return {
    key: "views-deep",
    kind: "views",
    row: "views",
    label: "stacked views queried from deep Lua nesting, rising in one load",
    where: "deep",
    from: fine(l) ? 5 : 25,
    step: fine(l) ? 5 : 25,
    to: CEILING.views,
  };
}

/** The deepest chain of views the production expression depth admits:
 * the outer SELECT counts 1 and each view 2, down to the view at its foot. */
export function viewsAllowed(l: Pick<MeasureLimits, "sqliteExpressionDepth">): number {
  return Math.floor((l.sqliteExpressionDepth - 1) / 2) - 1;
}

/**
 * The two values of k for the re-entry sweeps, from the smallest nested
 * pcall depth at death in this run: about a hundredth of it, and four times
 * that, so that a chain of re-entries still has many links in every engine.
 */
export function reentryKs(pcallDeaths: readonly number[]): [number, number] {
  const known = pcallDeaths.filter((x) => Number.isFinite(x) && x > 0);
  const smallest = known.length === 0 ? 200 : Math.min(...known);
  const k1 = Math.max(1, Math.round(smallest / 100));
  return [k1, 4 * k1];
}

/** The re-entry sweeps: k = 0 (the call and nothing else), then k1 and k2. */
export function reentrySweeps(ks: readonly [number, number]): SweepSpec[] {
  return [0, ks[0], ks[1]].map((k, i) => ({
    key: `reent-k${i}`,
    kind: "reent" as const,
    row: "reentry",
    label:
      k === 0
        ? "CallPlugin into itself, each call adding nothing else"
        : `CallPlugin into itself, each call ${k} Lua levels below the last`,
    where: "shallow" as const,
    from: 1,
    step: 1,
    to: CEILING.reent,
    k,
  }));
}

/**
 * The run's page loads, in order: the kill attempts on the production
 * module (which also confirms this engine's limits), the repeats of nested
 * pcall and nested lpeg captures (each its own fresh load, alternating), the
 * SQLite and parser sweeps, stacked views (first cold, one fresh load per
 * value, then rising in one load), and the re-entry sweeps (whose k values the page
 * fills in from the pcall figures when it gets there).
 */
export function measurePlan(l: MeasureLimits, repeats = REPEATS): LoadSpec[] {
  const loads: LoadSpec[] = [
    {
      id: "attacks",
      build: "module",
      what: "the kill attempts on the production module",
      tasks: ["attacks"],
      estimateS: 3,
    },
  ];
  for (let r = 1; r <= repeats; r++) {
    loads.push({
      id: `pcall#${r}`,
      build: "killable",
      what: `nested pcall, fresh load ${r} of ${repeats}`,
      tasks: [pcallSweep(l, r)],
      estimateS: 4,
    });
    loads.push({
      id: `lpeg#${r}`,
      build: "testbuild",
      what: `nested lpeg captures from deep Lua nesting, fresh load ${r} of ${repeats}`,
      tasks: [lpegSweep(l, r)],
      estimateS: 3,
    });
  }
  loads.push({
    id: "sqlite",
    build: "testbuild",
    what: "SQLite (LIKE, GLOB, JSON, expressions) and the parser",
    tasks: sqliteSweeps(l),
    estimateS: 20,
  });
  for (const spec of viewsColdLadder(l)) {
    loads.push({
      id: spec.key,
      build: "testbuild",
      what: `stacked views, ${spec.from} deep, in a fresh load`,
      tasks: [spec],
      estimateS: 3,
    });
  }
  loads.push({
    id: "views",
    build: "testbuild",
    what: "stacked views, rising in one load",
    tasks: [viewsSweep(l)],
    estimateS: 10,
  });
  loads.push({
    id: "reentry",
    build: "killable",
    what: "re-entry through CallPlugin",
    tasks: [],
    estimateS: 10,
  });
  return loads;
}

/**
 * Seconds left, roughly: the estimates of the loads not yet finished,
 * scaled by how the finished loads compared with their own estimates.
 */
export function secondsLeft(
  plan: readonly LoadSpec[],
  next: number,
  tookS: readonly number[],
): number {
  let est = 0,
    took = 0;
  for (let i = 0; i < next && i < plan.length; i++) {
    const t = tookS[i];
    if (t !== undefined && Number.isFinite(t)) {
      est += plan[i]?.estimateS ?? 0;
      took += t;
    }
  }
  const scale = est > 0 && took > 0 ? Math.min(20, Math.max(0.2, took / est)) : 1;
  let left = 0;
  for (let i = next; i < plan.length; i++) left += plan[i]?.estimateS ?? 0;
  return Math.round(left * scale);
}

/** The values a sweep tries, in order. */
export function sweepValues(s: Pick<SweepSpec, "from" | "step" | "to">): number[] {
  const out: number[] = [];
  for (let v = s.from; v <= s.to; v += s.step) out.push(v);
  return out;
}
