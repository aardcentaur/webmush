// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// A world function that calls back into Lua is limited by one budget: the
// browser's stack is one stack, whichever Lua thread or state runs on it, so
// a nested call starts no lower than the calling thread's nesting count plus
// `reentryWeight`, and is refused with "C stack overflow" when that would
// reach the run-time limit. At most `reentryCap` re-entries may be nested
// across all states. The test build's `_webmush.host(n)` stands in for such a
// world function: a C function, called from Lua, that calls the host, which
// calls back into Lua. `_webmush.nccalls()` (test build) reads the running
// thread's nesting count; the module's `_vm_nesting` reads any thread's.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { VmEngineColumn, VmState } from "../api/vm.ts";
import { type HostImpl, loadVmHostWith, VmReentryRefusedError } from "./host.ts";
import { LIMITS } from "./limits.ts";
import type { WebmushVmModule } from "./module.ts";
import { b, PROBE_FACTORY, t, UA, values } from "./testing.test.ts";

/** What `_webmush.host(n)` does in each test. */
type Hook = (thread: number, n: number, host: HostImpl) => number;

interface Loaded {
  readonly h: HostImpl;
  readonly M: WebmushVmModule;
  /** The main thread of each state, learnt by `mainOf`. */
  readonly main: Map<VmState, number>;
}

async function load(column: VmEngineColumn, hook: { fn: Hook }): Promise<Loaded> {
  let M: WebmushVmModule | null = null;
  const h = await loadVmHostWith(
    PROBE_FACTORY,
    { userAgent: UA[column] },
    {
      testHost: (thread, n, host) => hook.fn(thread, n, host),
      onModule: (m) => (M = m),
    },
  );
  assert.ok(M !== null);
  return { h, M, main: new Map() };
}

/** Learns the main thread of `state`: the thread `_webmush.host` is called
 * in from a chunk's top level. */
function mainOf(l: Loaded, hook: { fn: Hook }, state: VmState): number {
  let L = 0;
  const saved = hook.fn;
  hook.fn = (thread) => ((L = thread), 0);
  values(l.h.run(state, b("_webmush.host(0)"), b("=main")));
  hook.fn = saved;
  l.main.set(state, L);
  return L;
}

/** Calls `name(...args)` in `target`; -1 if the host refused the re-entry,
 * -3 for any outcome but ok. */
function callBack(host: HostImpl, target: VmState, name: string, ...args: number[]): number {
  try {
    const r = host.call(target, b(name), args);
    if (r.kind !== "ok") return -3;
    const v = r.values[0];
    return typeof v === "number" ? v : 0;
  } catch (e) {
    if (e instanceof VmReentryRefusedError) return -1;
    throw e;
  }
}

/** Every state's main thread is back at rest (count 0), and the module lives. */
function allAtRest(l: Loaded): void {
  assert.equal(l.h.death, null, "the module lives");
  for (const [s, L] of l.main) assert.equal(l.M._vm_nesting(L), 0, `state ${s.owner} at rest`);
}

// Nests to `at` levels with pcall, then calls `then()` there. Returns the
// deepest count reached and the first error.
const NEST = `function nest_to(at, f, ...)
  local function pass(ok, ...)
    if not ok then error((...), 0) end
    return ...
  end
  local function go(...)
    if _webmush.nccalls() >= at then return f(...) end
    return pass(pcall(go, ...))
  end
  return go(...)
end
-- as deep as the limit allows: the count reached, then the error
function deepest()
  local reached = 0
  local function go()
    reached = math.max(reached, (_webmush.nccalls()))
    local ok, e = pcall(go)
    if not ok then error(e, 0) end
  end
  local ok, e = pcall(go)
  return reached, e
end
function count() return (_webmush.nccalls()) end`;

test("a call back into Lua starts at the caller's count plus the weight, in any state", async () => {
  const hook = { fn: (() => 0) as Hook };
  const l = await load("chromium", hook);
  const { h } = l;
  const A = h.createState("world");
  const B = h.createState("plugin");
  const src = `${NEST}
function probe() return _webmush.nccalls(), _webmush.host(0), _webmush.nccalls() end
function probe_in_coroutine(depth)
  local co = coroutine.create(function()
    return nest_to(depth, function() return _webmush.nccalls(), _webmush.host(0), _webmush.nccalls() end)
  end)
  local ok, a, b, c = coroutine.resume(co)
  assert(ok, a)
  return a, b, c
end`;
  for (const s of [A, B]) {
    values(h.run(s, b(src), b("=setup")));
    mainOf(l, hook, s);
  }
  const weight = LIMITS.chromium.reentryWeight;
  for (const target of [A, B]) {
    let nested = -1;
    hook.fn = (_thread, _n, host) => (nested = callBack(host, target, "count"));
    // from the main thread
    const [before, , after] = values(h.call(A, b("probe"))) as number[];
    assert.equal(nested, (before as number) + weight, `main thread -> ${target.owner}`);
    assert.equal(after, before, "the caller's count is unchanged");
    // from a coroutine 100 levels deep: the target's main thread starts there too
    const [cBefore, , cAfter] = values(h.call(A, b("probe_in_coroutine"), [100])) as number[];
    assert.ok((cBefore as number) >= 100);
    assert.equal(nested, (cBefore as number) + weight, `coroutine -> ${target.owner}`);
    assert.equal(cAfter, cBefore);
    allAtRest(l);
  }
});

test("a re-entry that would reach the run-time limit fails with C stack overflow", async () => {
  const hook = { fn: (() => 0) as Hook };
  const l = await load("chromium", hook);
  const { h } = l;
  const A = h.createState("world");
  mainOf(l, hook, A);
  hook.fn = (_thread, _n, host) => callBack(host, A, "leaf");
  const lim = LIMITS.chromium.luaNesting;
  const weight = LIMITS.chromium.reentryWeight;
  // Nest with pcall to count c, then call the host through pcall, so the
  // world function runs at c + 1. The nested call would start at
  // (c + 1) + weight, so it is refused from c + 1 = limit - weight on.
  values(
    h.run(
      A,
      b(`function leaf() return 1 end
function at(n)
  if _webmush.nccalls() >= n then
    local c = _webmush.nccalls()
    local ok, e = pcall(_webmush.host, 0)
    return c, ok, e
  end
  local ok, c, ok2, e = pcall(at, n)
  return c, ok2, e
end`),
      b("=setup"),
    ),
  );
  const results = new Map<number, string>();
  for (let n = lim - weight - 3; n <= lim - weight + 1; n++) {
    const [c, ok, e] = values(h.call(A, b("at"), [n]));
    results.set(c as number, ok === true ? "ok" : t(e as Uint8Array));
  }
  for (const [c, outcome] of results) {
    assert.equal(outcome, c + 1 >= lim - weight ? "C stack overflow" : "ok", `count ${c}`);
  }
  assert.ok(results.has(lim - weight - 2) && results.has(lim - weight - 1), "both sides tested");
  allAtRest(l);
});

test("a coroutine near the limit calling its own state, round after round, ends in C stack overflow", async () => {
  // What CallPlugin to its own plugin from a coroutine does: each round nests
  // as deep as it can in a new coroutine and calls back into the state. The
  // nested call starts where the coroutine is, so the rounds share one budget.
  const hook = { fn: (() => 0) as Hook };
  const l = await load("chromium", hook);
  const { h, M } = l;
  const A = h.createState("plugin");
  values(
    h.run(
      A,
      b(`${NEST}
rounds, reached = 0, 0
function chain(round)
  rounds = math.max(rounds, round)
  local co = coroutine.create(function()
    local function deep()
      local c = _webmush.nccalls()
      reached = math.max(reached, c)
      if c < 185 then
        local ok, e = pcall(deep)
        if not ok then error(e, 0) end
        return
      end
      -- 185 deep (or already deeper): call back into the state from here
      local ok, e = pcall(_webmush.host, round + 1)
      assert(_webmush.nccalls() == c, "the coroutine's count is restored")
      if not ok then error(e, 0) end
    end
    deep()
  end)
  local ok, e = coroutine.resume(co)
  if not ok then error(e, 0) end
  return 0
end
function start() local ok, e = pcall(chain, 1) return rounds, reached, e end`),
      b("=setup"),
    ),
  );
  const main = mainOf(l, hook, A);
  const seen: { round: number; mainBefore: number; mainAfter: number; r: number }[] = [];
  hook.fn = (_thread, n, host) => {
    const mainBefore = M._vm_nesting(main);
    const r = callBack(host, A, "chain", n);
    seen.push({ round: n, mainBefore, mainAfter: M._vm_nesting(main), r });
    // a refusal, or the error it caused further in, goes on as C stack overflow
    return r < 0 ? -1 : 0;
  };
  const [rounds, reached, e] = values(h.call(A, b("start")));
  const lim = LIMITS.chromium.luaNesting;
  assert.equal(t(e as Uint8Array), "C stack overflow");
  assert.ok((reached as number) < lim, `deepest count ${reached} is below the limit ${lim}`);
  assert.ok((rounds as number) >= 1);
  // every round's call back left the main thread's count as it found it
  for (const s of seen) assert.equal(s.mainAfter, s.mainBefore, `round ${s.round}`);
  // the innermost call back (recorded first) was refused: no fresh budget
  // anywhere, and each round started above the one before
  assert.equal(seen[0]?.r, -1, JSON.stringify(seen));
  const starts = seen.map((s) => s.mainBefore).reverse();
  assert.deepEqual(
    starts,
    [...starts].sort((x, y) => x - y),
    JSON.stringify(seen),
  );
  allAtRest(l);
  assert.deepEqual(values(h.run(A, b("return 1 + 1"), b("=x"))), [2]);
});

test("a plugin near the limit calling the world's script near the limit: one budget", async () => {
  const hook = { fn: (() => 0) as Hook };
  const l = await load("chromium", hook);
  const { h, M } = l;
  const world = h.createState("world");
  const plugin = h.createState("plugin");
  for (const s of [world, plugin]) values(h.run(s, b(NEST), b("=setup")));
  const wMain = mainOf(l, hook, world);
  const pMain = mainOf(l, hook, plugin);
  const lim = LIMITS.chromium.luaNesting;
  const weight = LIMITS.chromium.reentryWeight;
  type Inner = { reached: number; error: string; worldBefore: number; worldAfter: number };
  const seenInner: Inner[] = [];
  hook.fn = (_thread, _n, host) => {
    const worldBefore = M._vm_nesting(wMain);
    const r = host.call(world, b("deepest"));
    const [reached, error] = values(r);
    seenInner.push({
      reached: reached as number,
      error: t(error as Uint8Array),
      worldBefore,
      worldAfter: M._vm_nesting(wMain),
    });
    return 0;
  };
  // the plugin nests to 150, then calls the world, which goes as deep as it can
  values(h.run(plugin, b("nest_to(150, _webmush.host, 0)"), b("=go")));
  const got = seenInner[0];
  assert.ok(got !== undefined);
  assert.equal(got.error, "C stack overflow");
  // the world's script started above 150 + weight and stopped below the
  // limit: the two states' depths added together stay within one budget
  assert.equal(got.reached, lim - 1);
  assert.equal(got.worldBefore, got.worldAfter);
  // and from the plugin at limit - weight, the world is not entered at all
  let refused = false;
  hook.fn = (_thread, _n, host) => ((refused = callBack(host, world, "count") === -1), 0);
  values(h.run(plugin, b(`nest_to(${lim - weight}, _webmush.host, 0)`), b("=go")));
  assert.equal(refused, true);
  assert.equal(M._vm_nesting(pMain), 0);
  allAtRest(l);
});

test("a lookup (has) and a hotspot-style callback (has, then call) entered deep", async () => {
  // The mouse code asks `has` and then calls the callback. Both are calls
  // into Lua: an `__index` function run by the lookup, and the callback,
  // start at the caller's count plus the weight.
  const hook = { fn: (() => 0) as Hook };
  const l = await load("chromium", hook);
  const { h } = l;
  const world = h.createState("world");
  const plugin = h.createState("plugin");
  values(h.run(world, b(NEST), b("=setup")));
  values(
    h.run(
      plugin,
      b(`${NEST}
looked_at = 0
hot = setmetatable({}, { __index = function(t, k)
  looked_at = _webmush.nccalls()
  return function() return deepest() end
end })
function result() return looked_at end`),
      b("=setup"),
    ),
  );
  mainOf(l, hook, world);
  mainOf(l, hook, plugin);
  const weight = LIMITS.chromium.reentryWeight;
  const lim = LIMITS.chromium.luaNesting;
  let found: boolean | null = null;
  let deep: readonly unknown[] = [];
  hook.fn = (_thread, _n, host) => {
    found = host.has(plugin, b("hot.click"));
    if (found) deep = values(host.call(plugin, b("hot.click"), [0x10, b("hs1")]));
    return 0;
  };
  const [c] = values(
    h.run(
      world,
      b(
        "return nest_to(120, function() local c = _webmush.nccalls() _webmush.host(0) return c end)",
      ),
      b("=go"),
    ),
  );
  assert.equal(found, true);
  const [looked] = values(h.call(plugin, b("result")));
  // the __index function ran inside the lookup, at least caller + weight deep
  assert.ok((looked as number) >= (c as number) + weight, `looked up at ${looked}, caller ${c}`);
  assert.equal(deep[0], lim - 1);
  assert.equal(t(deep[1] as Uint8Array), "C stack overflow");
  // a lookup refused near the limit means "no"
  hook.fn = (_thread, _n, host) => {
    // as the script host does: a refused lookup is "no"
    try {
      found = host.has(plugin, b("hot.click"));
    } catch (e) {
      if (!(e instanceof VmReentryRefusedError)) throw e;
      found = false;
    }
    return 0;
  };
  values(h.run(world, b(`nest_to(${lim - weight}, _webmush.host, 0)`), b("=go")));
  assert.equal(found, false);
  allAtRest(l);
});

test("a state created from inside a deep call runs its start-up chunk inside the budget", async () => {
  const hook = { fn: (() => 0) as Hook };
  const l = await load("chromium", hook);
  const { h } = l;
  const world = h.createState("world");
  values(h.run(world, b(NEST), b("=setup")));
  mainOf(l, hook, world);
  const lim = LIMITS.chromium.luaNesting;
  const weight = LIMITS.chromium.reentryWeight;
  const made: (VmState | string)[] = [];
  hook.fn = (_thread, _n, host) => {
    try {
      made.push(host.createState("late"));
    } catch (e) {
      made.push(e instanceof VmReentryRefusedError ? "refused" : String(e));
    }
    return 0;
  };
  values(h.run(world, b("nest_to(100, _webmush.host, 0)"), b("=go")));
  values(h.run(world, b(`nest_to(${lim - weight}, _webmush.host, 0)`), b("=go")));
  assert.equal(typeof made[0], "object", "made at 100 deep");
  assert.equal(made[1], "refused", "refused at the limit");
  const late = made[0] as VmState;
  assert.deepEqual(values(h.run(late, b("return 1 + 1"), b("=x"))), [2]);
  allAtRest(l);
});

test("a print handler calling back into Lua from a coroutine starts at the printing thread", async () => {
  // A re-entry need not come from a world function: an output handler that
  // calls back into Lua starts at the count of the thread that printed.
  let host: HostImpl | null = null;
  let nested: number | null = null;
  let A: VmState | null = null;
  const errors: unknown[] = [];
  const h = await loadVmHostWith(PROBE_FACTORY, {
    onOutput: (state, line) => {
      if (t(line) === "go\n" && host && A === state) {
        const r = host.call(state, b("count"));
        nested = r.kind === "ok" ? (r.values[0] as number) : -1;
      }
    },
    onHandlerError: (e) => errors.push(e),
  });
  host = h;
  A = h.createState("world");
  values(h.run(A, b(NEST), b("=setup")));
  const weight = LIMITS.chromium.reentryWeight;
  const [before] = values(h.run(A, b("print('go') return _webmush.nccalls()"), b("=x")));
  assert.equal(nested, (before as number) + weight);
  const [inCo] = values(
    h.run(
      A,
      b(`local co = coroutine.create(function()
  return nest_to(150, function() local c = _webmush.nccalls() print('go') return c end)
end)
local ok, c = coroutine.resume(co)
assert(ok, c)
return c`),
      b("=x"),
    ),
  );
  assert.equal(nested, (inCo as number) + weight);
  // near the limit the handler's call is refused; the handler's exception
  // goes to onHandlerError and the script goes on
  const lim = LIMITS.chromium.luaNesting;
  nested = null;
  values(h.run(A, b(`nest_to(${lim - weight}, print, 'go')`), b("=x")));
  assert.equal(nested, null);
  assert.ok(
    errors.some((e) => e instanceof VmReentryRefusedError),
    String(errors),
  );
  assert.equal(h.death, null);
  assert.deepEqual(values(h.run(A, b("return (_webmush.nccalls())"), b("=x"))), [1]);
});

for (const column of ["chromium", "firefox", "other"] as const) {
  test(`${column} column: re-entries alternating between two states end in C stack overflow`, async () => {
    const hook = { fn: (() => 0) as Hook };
    const l = await load(column, hook);
    const { h, M } = l;
    const states = [h.createState("world"), h.createState("plugin")];
    const refusedAt: number[] = [];
    const mains: number[] = [];
    const counts: { n: number; before: number[]; after: number[] }[] = [];
    // rec(n) in one state calls the host, which calls rec(n + 1) in the
    // other state: a chain of re-entries alternating between the two
    hook.fn = (_thread, n, host) => {
      const before = mains.map((L) => M._vm_nesting(L));
      const r = callBack(host, states[(n + 1) % 2] as VmState, "rec", n + 1);
      counts.push({ n, before, after: mains.map((L) => M._vm_nesting(L)) });
      if (r === -1) refusedAt.push(n + 1);
      return r === -1 ? -1 : Math.max(r, n + 1);
    };
    const src = `deepest = 0
function rec(n)
  deepest = math.max(deepest, n)
  local ok, v = pcall(_webmush.host, n)
  if ok then return v end
  if v ~= "C stack overflow" then error(v, 0) end
  return n
end`;
    for (const s of states) {
      values(h.run(s, b(src), b("=setup")));
      const saved = hook.fn;
      mains.push(mainOf(l, hook, s));
      hook.fn = saved;
    }
    const { reentryCap: cap, reentryWeight: weight, luaNesting: lim } = LIMITS[column];
    // rec(n) runs at count 1 + (weight + 1) n (vm_call's level, then one
    // pcall and the weight per round); the host for rec(n) runs one level
    // deeper, and rec(n + 1) is refused when it would start at the limit,
    // or when it would be the (cap + 1)th re-entry in progress.
    let byLimit = 0;
    while (2 + (weight + 1) * byLimit + weight < lim) byLimit++;
    const expected = Math.min(cap + 1, byLimit + 1);
    const r = values(h.call(states[0] as VmState, b("rec"), [0]));
    assert.deepEqual(refusedAt, [expected], "the first re-entry past either guard is refused");
    assert.equal(r[0], expected - 1, "the deepest call reached");
    for (const c of counts) assert.deepEqual(c.after, c.before, `counts around rec(${c.n + 1})`);
    allAtRest(l);
  });
}
