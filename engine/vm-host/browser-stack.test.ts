// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// A browser worker's stack, reproduced in Node for the kill attempts (a .test.ts
// file so that it is never built for the browser; it holds no tests of its
// own). Two things make Node kinder than a browser to a script that nests:
//
// - Depth. Node's main thread lets nested pcall reach about 900 levels on
//   the test build, a browser worker 720 to 830 (Chromium) or about 50
//   (Safari, in the running engine).
// - Code tier. V8 first compiles WebAssembly with its baseline compiler,
//   whose frames are the largest, and replaces hot functions with optimised
//   code later. A path a script takes for the first time after a load runs
//   in baseline code, so it is the path that dies first. The kill attempts
//   therefore run in a process started with `--liftoff-only` (V8's flag; it
//   cannot be set once the process runs), where nothing is ever optimised.
//
// The depth is set by running each attempt at the bottom of a tower of
// nested pcall levels in a second module instance (the eater): the attempt
// starts with that much of the stack already used, exactly as if the stack
// were smaller. One eater level is one level of nested pcall on the test
// build, measured, so the calibration is in those units: the eater is made
// so deep that nested pcall on a fresh test build at its bottom dies at the
// depth the column's browser allows. The tower is measured at each run, so
// a different Node or machine keeps the same calibration.
//
// One stack size cannot reproduce every browser figure: relative to nested
// pcall, Chromium's frames for SQLite's LIKE matcher, for Lua's parser and
// for SQLite's views are larger than Node's, by about 1.6, 1.8 and 1.9
// times. Each column's figure
// is therefore the smallest of the depths that reproduce each of that
// browser's measurements (so that in Node every measured path dies no later
// than in the browser); `figures` keeps the browser's own numbers, which the
// gate checks the calibrated stack against.

import type { VmEngineColumn } from "../api/vm.ts";
import { type HostImpl, loadVmHostWith } from "./host.ts";
import { loadKillableVmHost, loadTestBuildVmHost } from "./test-build.ts";
import { b, PROBE_FACTORY, t, UA } from "./testing.test.ts";

/** A measured path: Lua that dies in the browser at `death`, run from Node. */
export interface BrowserFigure {
  readonly name: string;
  /** Where the browser's figure comes from. */
  readonly source: string;
  /** The value that killed the module in the browser. */
  readonly death: number;
  /** "killable": the test build with the Lua nesting limit lifted;
   * "testbuild": the test build with this column's limits (the script lifts
   * the one it measures). */
  readonly build: "killable" | "testbuild";
  /** Lua defining probe(v), which nests v deep and returns. */
  readonly lua: string;
}

export interface BrowserStack {
  /** The depth at which nested pcall on the test build dies, from the eater's
   * bottom: the calibration; 0 for Node's own stack. */
  readonly pcallDeath: number;
  /** How it was chosen. */
  readonly basis: string;
  /** The browser's own figures, each of which must kill the test build in
   * Node at or below the browser's value under this calibration. */
  readonly figures: readonly BrowserFigure[];
}

// Lua shared by the probes: the same nesting as the measurement page's plugin
// (ui/dev/skeleton/world/worlds/plugins/skeleton.lua): pcall levels, and "deep"
// meaning five levels short of the deepest Lua nesting the limits allow.
const COMMON = `
local reached = 0
local function nest(n)
  if n > reached then reached = n end
  local ok, e = pcall(nest, n + 1)
  if not ok then error(e, 0) end
end
function at_depth(n, target, f)
  if n >= target then return f() end
  local ok, r = pcall(at_depth, n + 1, target, f)
  if not ok then error(r, 0) end
  return r
end
function deep(f)
  reached = 0
  pcall(nest, 1)
  return at_depth(1, math.max(1, reached - 5), f)
end
function lifted(which, n)
  local db = sqlite3.open_memory()
  _webmush.sqlite_limit(db, which, n)
  return db
end
`;

const PCALL = `${COMMON}
function probe(v) return at_depth(1, v, function() return 0 end) end`;

const likeProbe = (where: "deep" | "shallow") =>
  `${COMMON}
function probe(v)
  local db = lifted("like", 50000)
  local sql = "SELECT '" .. string.rep("a", v + 10) .. "' LIKE '" .. string.rep("%a", v) .. "b'"
  local run = function() return db:exec(sql) end
  return ${where === "deep" ? "deep(run)" : "run()"}
end`;

const EXPR = `${COMMON}
function probe(v)
  local db = lifted("expr", 100000)
  local sql = "SELECT " .. string.rep("abs(", v) .. "1" .. string.rep(")", v)
  return deep(function() return db:exec(sql) end)
end`;

const PARSER = `${COMMON}
function probe(v)
  local src = string.rep("function f() ", v) .. string.rep(" end", v)
  local before = _webmush.parse_limit(50000)
  local ok = deep(function() return loadstring(src) ~= nil end)
  _webmush.parse_limit(before)
  return ok
end`;

const LPEG = `${COMMON}
function probe(v)
  _webmush.lpeg_limit(v)
  local p = lpeg.P "x"
  for _ = 1, v do p = lpeg.C(p) end
  return deep(function() return lpeg.match(p, "x") end)
end`;

const VIEWS = `${COMMON}
function probe(v)
  local db = lifted("expr", 100000)
  db:exec("CREATE VIEW v0 AS SELECT 1 AS x")
  for i = 1, v do db:exec("CREATE VIEW v" .. i .. " AS SELECT x FROM v" .. (i - 1)) end
  return deep(function() return db:exec("SELECT * FROM v" .. v) end)
end`;

export const BROWSER_STACKS: Readonly<Record<VmEngineColumn, BrowserStack>> = {
  // Chromium 156 (the measurement page, production limits, tab in front):
  // nested pcall died at 830 in five loads, 720 on the first load after a
  // rebuild (no optimised code cached yet). In Node on arm64, baseline code only,
  // the depths that reproduce each figure are: nested pcall 720 -> 720;
  // expression depth from deep Lua 889 -> 653; lpeg captures from Lua depth
  // 193, 1,600 -> 595; LIKE from deep Lua 1,774 wildcards -> 534; parser
  // 630 -> 491; LIKE from the alias's own call 2,424 wildcards -> 466;
  // views stacked on views from deep Lua, queried once each in one load,
  // 325 -> 455. On x86-64 the smallest is the LIKE from the alias's own call,
  // at 402. The calibration is the smallest, less a little so that each
  // figure dies in Node with some room to spare.
  chromium: {
    pcallDeath: 400,
    basis:
      "Chromium 156: the smallest of the depths reproducing each measured figure " +
      "(on x86-64, LIKE wildcards from the alias's call, 2,424)",
    figures: [
      {
        name: "nested pcall",
        source: "Chromium 156, cold",
        death: 720,
        build: "killable",
        lua: PCALL,
      },
      {
        name: "LIKE wildcards from the alias's call",
        source: "Chromium 156",
        death: 2424,
        build: "testbuild",
        lua: likeProbe("shallow"),
      },
      {
        name: "LIKE wildcards from deep Lua",
        source: "Chromium 156",
        death: 1774,
        build: "testbuild",
        lua: likeProbe("deep"),
      },
      {
        name: "expression depth from deep Lua",
        source: "Chromium 156",
        death: 889,
        build: "testbuild",
        lua: EXPR,
      },
      {
        name: "nested functions compiled from deep Lua",
        source: "Chromium 156",
        death: 630,
        build: "testbuild",
        lua: PARSER,
      },
      {
        name: "lpeg captures from deep Lua",
        source: "Chromium 156",
        death: 1600,
        build: "testbuild",
        lua: LPEG,
      },
      {
        name: "views stacked on views, queried from deep Lua",
        source: "Chromium 156",
        death: 325,
        build: "testbuild",
        lua: VIEWS,
      },
    ],
  },
  // Firefox has no figures at death yet (Firefox 161 held every limit of
  // its column without dying), so its column runs with Node's own stack
  // (0: no tower), in baseline code. With Chromium's stack instead, chains
  // of views at the Firefox column's expression depth of 437 kill the
  // module: Firefox's stack must be deeper than Chromium's for its column to
  // be safe, which its measurement run is to show.
  firefox: {
    pcallDeath: 0,
    basis: "no Firefox figures at death yet: Node's own stack",
    figures: [],
  },
  // Safari 27.2, in the running engine: nested pcall died at 55 (50 held),
  // and from Lua depth 23, 130 nested lpeg captures died (120 held). 50 is
  // the calibration; in Node it makes lpeg die at about 97 from depth 23,
  // below Safari's 130.
  other: {
    pcallDeath: 50,
    basis: "Safari 27.2 in the running engine: nested pcall died at 55, 50 held",
    figures: [
      { name: "nested pcall", source: "Safari 27.2", death: 55, build: "killable", lua: PCALL },
      {
        name: "lpeg captures from Lua depth 23",
        source: "Safari 27.2",
        death: 130,
        build: "testbuild",
        lua: LPEG,
      },
    ],
  },
};

/** Runs work with part of the stack already used. */
export interface Eater {
  /** pcall levels of the test build below the work. */
  readonly levels: number;
  /** Calls f at the bottom of the tower; f's exceptions are rethrown. */
  run<T>(f: () => T): T;
}

const EAT = `function eat(n)
  if n <= 0 then return _webmush.host(0) end
  local ok, r = pcall(eat, n - 1)
  if not ok then error(r, 0) end
  return r
end`;

/** An eater `levels` deep: a test build whose `_webmush.host` runs the work. */
export async function loadEater(levels: number): Promise<Eater> {
  let pending: (() => void) | null = null;
  const host = await loadVmHostWith(
    PROBE_FACTORY,
    { userAgent: UA.chromium },
    {
      limitsOverride: { luaNesting: 50000 },
      testHost: () => {
        const f = pending;
        pending = null;
        f?.();
        return 0;
      },
    },
  );
  const state = host.createState("eater");
  const r = host.run(state, b(EAT), b("=eater"));
  if (r.kind !== "ok") throw new Error(`the eater does not load: ${r.kind}`);
  return {
    levels,
    run<T>(f: () => T): T {
      let out: { value: T } | { error: unknown } | null = null;
      pending = () => {
        try {
          out = { value: f() };
        } catch (e) {
          out = { error: e };
        }
      };
      const r = host.call(state, b("eat"), [levels]);
      if (host.death !== null) throw new Error(`the eater died: ${host.death.description}`);
      const got = out as { value: T } | { error: unknown } | null;
      if (got === null) {
        const why = r.kind === "error" ? t(r.message) : r.kind;
        throw new Error(`the eater did not reach its bottom at ${levels} levels: ${why}`);
      }
      if ("error" in got) throw got.error;
      return got.value;
    },
  };
}

/** Whether `lua`'s probe(v) kills a fresh host of `build` at the eater's bottom. */
export async function kills(
  eater: Eater,
  column: VmEngineColumn,
  build: "killable" | "testbuild",
  lua: string,
  v: number,
): Promise<boolean> {
  const opts = { userAgent: UA[column], onOutput: () => {} };
  const host: HostImpl =
    build === "killable" ? await loadKillableVmHost(opts) : await loadTestBuildVmHost(opts);
  const state = host.createState("probe");
  const r = host.run(state, b(lua), b("=probe"));
  if (r.kind !== "ok") throw new Error(`the probe does not load: ${r.kind}`);
  eater.run(() => {
    try {
      host.call(state, b("probe"), [v]);
    } catch {
      // a death is read from host.death below
    }
  });
  return host.death !== null;
}

/** The smallest v whose probe kills, searched upward; null if `limit` survives. */
export async function deathUpward(
  eater: Eater,
  column: VmEngineColumn,
  build: "killable" | "testbuild",
  lua: string,
  limit: number,
): Promise<number | null> {
  let lo = 0;
  let hi = 1;
  while (!(await kills(eater, column, build, lua, hi))) {
    if (hi >= limit) return null;
    lo = hi;
    hi = Math.min(hi * 2, limit);
  }
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (await kills(eater, column, build, lua, mid)) hi = mid;
    else lo = mid;
  }
  return hi;
}

/**
 * The eater for a column: measures where nested pcall dies with no eater,
 * then makes the eater that many levels shallower than that depth minus the
 * column's calibration. Checks the result: nested pcall dies exactly at the
 * calibration.
 */
export async function calibratedEater(column: VmEngineColumn): Promise<Eater> {
  const want = BROWSER_STACKS[column].pcallDeath;
  const none = await loadEater(0);
  if (want <= 0) return none;
  // Upward: a process's first successful probe dies early when it runs near the limit.
  const measure = (eater: Eater) => deathUpward(eater, column, "killable", PCALL, 20000);
  const free = await measure(none);
  if (free === null) throw new Error("nested pcall did not die by 20,000 levels");
  const levels = free - want;
  if (levels < 0) {
    throw new Error(`Node's stack (nested pcall dies at ${free}) is smaller than the target`);
  }
  const eater = await loadEater(levels);
  const dies = await kills(eater, column, "killable", PCALL, want);
  const holds = !(await kills(eater, column, "killable", PCALL, want - 1));
  if (!dies || !holds) {
    throw new Error(
      `calibration: nested pcall died at ${free}; with ${levels} levels eaten it ` +
        `${dies ? "dies" : "holds"} at ${want} and ${holds ? "holds" : "dies"} at ${want - 1}; ` +
        `measured again it dies at ${await measure(none)}, and at ${await measure(eater)} ` +
        `with the levels eaten`,
    );
  }
  return eater;
}
