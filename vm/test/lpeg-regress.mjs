// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// vm/test/lpeg-regress.mjs -- the lpeg regression test (patches 11 and 13:
// the stack check before nested-capture pushes, and the capture nesting
// limit). It runs through the module's interface (vm_run's outcome and result
// buffer, byte callbacks) and expects the nesting limit of patch 13.
//
// Every case builds a pattern with n nested captures of one shape, matches
// it in a NEW lua_State, and checks the values (or, beyond the limit, the
// error), that the globals are intact and that the state still works
// afterwards. A module that dies or hangs fails the case.
//
// Used two ways:
//   - by the gate (vm/test/lpeg.mjs): a reduced range, in the group's worker;
//   - from the command line, the full sweep (`make -C vm lpeg-full`):
//
//     node vm/test/lpeg-regress.mjs [options]
//       --module dist|probe|apicheck|<path to .js>   default dist (vm/dist)
//       --from N --to N --step N     nesting depths (default 1..2000, every n)
//       --shapes a,b,...             default: all (SHAPES below)
//       --where a,b,...              top | coroutine | deep (default all three)
//       --mode exact|packed          exact (default): results come back through
//            pcall(lpeg.match, ...), exactly as windows-oracle's lpeg probe and
//            kit do. packed: results are packed into a table inside the
//            pcall'd function. Use packed on the API-check build
//            (`vm/build.sh --apicheck`, --module apicheck): stock Lua 5.1.4's
//            luaB_pcall pushes its status one slot past its API limit whenever
//            the callee returns about 20 or more values (any C function, not
//            only lpeg), which an API-check build reports as an assertion.
//       --timeout S                  no-progress limit per worker (default 60)
//       --json FILE                  summary, counts per shape and the first 200 failures
//       --print-lua                  print the Lua chunk and exit
//     Exit status 0 only if every case passed.
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';

// patch 13: levels of nested captures evaluated (lpcap.c
// webmush_lpeg_maxreclevel), when the module's limit is never set; runCases
// can set another limit (vm_set_lpeg_limit) before the first state.
export const LIMIT = 200;
export const MESSAGE = 'subcapture nesting too deep';

// How many levels patch 13 counts for a pattern of shape `shape` built with
// n nestings: one per active pushcapture (and per string or substitution
// capture evaluated into a buffer). Cmt nested in Cmt never nests at capture
// time: each match-time capture runs during the match and is replaced by
// its values, so it counts 0 whatever n is.
export function levels(shape, n) {
  switch (shape) {
    case 'C': case 'kit_C': case 'Cmt_of_C': case 'Cs': case 'strcap': return n;
    case 'Cg': return 2 * n;
    case 'Ct': case 'numcap': case 'funcap': case 'Cf': case 'Cb': return n + 1;
    case 'Cmt': case 'kit_Cmt': return 0;
    default: throw new Error('unknown shape ' + shape);
  }
}

// The regression's shapes, plus two for patch 13 only
export const SHAPES = ['C', 'Cmt', 'kit_C', 'kit_Cmt', 'Cg', 'Ct', 'numcap', 'Cmt_of_C', 'funcap', 'Cf', 'Cb'];
export const EXTRA_SHAPES = ['Cs', 'strcap'];
export const WHERES = ['top', 'coroutine', 'deep'];

const LUA = String.raw`
local n, shape, where, mode, limited = N, SHAPE, WHERE, MODE, LIMITED
local MESSAGE = "subcapture nesting too deep"
ORACLE = {}  -- the kit's globals check looks for it
local P, C, Cmt = lpeg.P, lpeg.C, lpeg.Cmt
local function pack(...) return { n = select("#", ...), ... } end
local function nestC(k) local p = P"x"; for _ = 1, k do p = C(p) end; return p end
local function allx(r, k)
  if r.n ~= k then return false end
  for i = 1, k do if r[i] ~= "x" then return false end end
  return true
end
local function one(v) return function (r) return r.n == 1 and r[1] == v end end

-- shape -> function returning pattern, check(results)
local SHAPES = {
  C        = function () return nestC(n), function (r) return allx(r, n) end end,
  Cmt      = function ()
    local p = P"x"; for _ = 1, n do p = Cmt(p, function (s, i) return i end) end
    return p, one(2) end,
  Cg       = function ()
    local p = P"x"; for _ = 1, n do p = lpeg.Cg(C(p)) end
    return p, function (r) return allx(r, n) end end,
  Ct       = function () return lpeg.Ct(nestC(n)), function (r)
    return r.n == 1 and type(r[1]) == "table" and allx(pack(unpack(r[1])), n) end end,
  numcap   = function () return nestC(n) / 1, one("x") end,
  Cmt_of_C = function () return Cmt(nestC(n), function (s, i, ...) return i, select("#", ...) end), one(n) end,
  funcap   = function () return nestC(n) / function (...) return select("#", ...) end, one(n) end,
  Cf       = function () return lpeg.Cf(nestC(n), function (a) return a end), one("x") end,
  Cb       = function () return lpeg.Cg(nestC(n), "g") * lpeg.Cb("g"), function (r) return allx(r, n) end end,
  -- patch 13 only: substitution captures inside substitution captures, and
  -- string captures inside string captures (recursion without pushcapture)
  Cs       = function () local p = P"x"; for _ = 1, n do p = lpeg.Cs(p) end; return p, one("x") end,
  strcap   = function () local p = C"x"; for _ = 1, n do p = p / "%1" end; return p, one("x") end,
}

-- the two Windows-kit shapes, as in windows-oracle/kit/oracle_risky.lua
local function lpeg_captures(n, kind)
  if not lpeg then return "lpeg absent" end
  local p = lpeg.P("x")
  for i = 1, n do
    if kind == "C" then p = lpeg.C(p)
    else p = lpeg.Cmt(p, function (s, i) return i end) end
  end
  local res = { pcall(lpeg.match, p, "x") }
  local intact = type(rawget(_G, "print")) == "function" and type(rawget(_G, "string")) == "table"
                 and type(rawget(_G, "ORACLE")) == "table"
  return { ok = res[1], first = res[1] and res[2] or tostring(res[2]), results = #res - 1, globals_intact = intact }
end
local function lpeg_captures_co(n, kind)
  if not lpeg then return "lpeg absent" end
  local co = coroutine.create(function () return lpeg_captures(n, kind) end)
  local ok, r = coroutine.resume(co)
  if not ok then return { coroutine_error = tostring(r) } end
  return r
end

local function run_case()
  if shape == "kit_C" or shape == "kit_Cmt" then
    local kind = shape == "kit_C" and "C" or "Cmt"
    local r = (where == "coroutine" and lpeg_captures_co or lpeg_captures)(n, kind)
    if type(r) ~= "table" then return "kit: " .. tostring(r) end
    if limited then
      if r.ok == false and type(r.first) == "string" and r.first:find(MESSAGE, 1, true)
         and r.results == 1 and r.globals_intact == true then return "ok" end
    else
      local want_first, want_n = kind == "C" and "x" or 2, kind == "C" and n or 1
      if r.ok == true and r.first == want_first and r.results == want_n and r.globals_intact == true then return "ok" end
    end
    return string.format("kit: ok=%s first=%s results=%s intact=%s %s", tostring(r.ok), tostring(r.first),
      tostring(r.results), tostring(r.globals_intact), tostring(r.coroutine_error or ""))
  end
  local p, check = SHAPES[shape]()
  local ok, r
  if mode == "packed" then
    ok, r = pcall(function () return pack(lpeg.match(p, "x")) end)
  else
    local res = { pcall(lpeg.match, p, "x") }
    ok = res[1]
    r = { n = #res - 1 }
    for i = 2, #res do r[i - 1] = res[i] end
  end
  if limited then
    local msg = ok == false and tostring(type(r) == "table" and r[1] or r) or ""
    if not ok and msg:find(MESSAGE, 1, true) then return "ok" end
    return "expected the nesting error, got " .. (ok and ("values: " .. tostring(r.n)) or ("error: " .. msg))
  end
  if not ok then return "error: " .. tostring(type(r) == "table" and r[1] or r) end
  if not check(r) then
    return string.format("wrong result: %d values, first %s", r.n, tostring(r[1]))
  end
  return "ok"
end

local function deep(k, ...)  -- grow the Lua stack with live locals, then run
  local a, b, c, d, e, f, g, h = k, k, k, k, k, k, k, k
  if k > 0 then return deep(k - 1, a, b, c, d, e, f, g, h) end
  return run_case()
end

local ok, v
if where == "coroutine" and not shape:match("^kit_") then
  ok, v = coroutine.resume(coroutine.create(run_case))
elseif where == "deep" then
  ok, v = pcall(deep, 40)
else
  ok, v = pcall(run_case)
end
local intact = type(rawget(_G, "print")) == "function" and type(rawget(_G, "string")) == "table"
  and type(rawget(_G, "lpeg")) == "table"
local after = pcall(function () return string.rep("a", 3) .. tostring(12) end)
  and lpeg.match(lpeg.C(lpeg.C"a" * lpeg.C"b"), "ab") == "ab"
if ok and v == "ok" and intact and after then print("PASS")
else print("FAIL " .. tostring(ok) .. " " .. tostring(v) .. " intact=" .. tostring(intact) .. " after=" .. tostring(after)) end
`;

const q = (s) => JSON.stringify(s); // shape names and modes are plain ASCII

/** The Lua chunk for one case. */
export function chunk(c) {
  const limited = levels(c.shape, c.n) > (c.limit ?? LIMIT);
  return `N, SHAPE, WHERE, MODE, LIMITED = ${c.n}, ${q(c.shape)}, ${q(c.where)}, ${q(c.mode)}, ${limited}\n` + LUA;
}

/** Every (n, shape, where) case; the kit shapes have no "deep" form and run exact only. */
export function makeCases({ ns, shapes = SHAPES, wheres = WHERES, mode = 'exact' }) {
  const cases = [];
  for (const n of ns) {
    for (const shape of shapes) {
      for (const where of wheres) {
        if (shape.startsWith('kit_') && (where === 'deep' || mode === 'packed')) continue;
        cases.push({ n, shape, where, mode });
      }
    }
  }
  return cases;
}

/**
 * Runs cases on fresh states of `Instance`s of the module at `js` (vm/test/
 * lib.mjs). A case that kills the module fails and a new instance is made
 * for the next. `report(result)` gets every result as it comes. With
 * `limit`, every instance has its lpeg capture nesting limit set to it
 * before its first state, and the cases expect the error beyond it.
 */
export async function runCases(Instance, js, cases, report, { limit } = {}) {
  const make = async () => {
    const inst = await Instance.create(js);
    if (limit !== undefined) {
      const rc = inst.M._vm_set_lpeg_limit(limit);
      if (rc !== 0) throw new Error(`vm_set_lpeg_limit(${limit}) refused: ${rc}`);
    }
    return inst;
  };
  let inst = await make();
  for (const raw of cases) {
    const c = limit === undefined ? raw : { ...raw, limit };
    if (inst.dead) inst = await make();
    const L = inst.newState();
    const r = inst.run(L, chunk(c), '=lpeg_regress');
    const text = (r.out || '').trim();
    let closeError = '';
    try {
      inst.close(L);
    } catch (e) {
      inst.dead = String(e && e.message || e);
      closeError = 'module died in vm_close: ' + inst.dead;
    }
    const pass = r.ok && text === 'PASS' && !closeError;
    report({ ...c, pass, status: closeError || (r.died ? r.error : r.ok ? 'ok' : r.error), out: text });
  }
}

// ---------------------------------------------------------- command line
function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i > 0 ? process.argv[i + 1] : def;
}

function modulePath(m) {
  const vm = new URL('../', import.meta.url);
  if (m === 'dist') return new URL('dist/webmush-vm.js', vm);
  if (m === 'probe') return new URL('build/probe/webmush-vm.js', vm);
  if (m === 'apicheck') return new URL('build/apicheck/webmush-vm.js', vm);
  return new URL('file://' + fs.realpathSync(m));
}

async function workerMain() {
  const { Instance } = await import('./lib.mjs');
  const { js, cases } = workerData;
  await runCases(Instance, new URL(js), cases, (r) => parentPort.postMessage(r));
  parentPort.postMessage({ done: true });
}

async function main() {
  if (process.argv.includes('--print-lua')) {
    process.stdout.write(LUA);
    return;
  }
  const js = modulePath(arg('module', 'dist'));
  if (!fs.existsSync(fileURLToPath(js))) {
    console.error(`lpeg-regress: ${fileURLToPath(js)} missing (build it: vm/build.sh${arg('module') === 'apicheck' ? ' --apicheck' : ''})`);
    process.exit(2);
  }
  const from = +arg('from', 1), to = +arg('to', 2000), step = +arg('step', 1);
  const ns = [];
  for (let n = from; n <= to; n += step) ns.push(n);
  const shapes = arg('shapes', SHAPES.join(',')).split(',');
  const wheres = arg('where', WHERES.join(',')).split(',');
  const mode = arg('mode', 'exact');
  const timeout = +arg('timeout', 60) * 1000;
  const jsonOut = arg('json', '');
  const cases = makeCases({ ns, shapes, wheres, mode });
  const results = [];
  const t0 = Date.now();
  let next = 0;
  while (next < cases.length) {
    const batch = cases.slice(next);
    const got = await new Promise((resolve) => {
      const recs = [];
      const w = new Worker(fileURLToPath(import.meta.url), { workerData: { js: js.href, cases: batch } });
      let timer;
      const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          w.terminate();
          recs.push({ ...batch[recs.length], pass: false, status: `no progress in ${timeout / 1000} s (hang)` });
          resolve(recs);
        }, timeout);
      };
      arm();
      w.on('message', (m) => {
        if (m.done) {
          clearTimeout(timer);
          w.terminate();
          resolve(recs);
          return;
        }
        recs.push(m);
        arm();
        if (recs.length % 1000 === 0) process.stderr.write(`  ${next + recs.length}/${cases.length}\n`);
      });
      w.on('error', (e) => {
        clearTimeout(timer);
        if (recs.length < batch.length) recs.push({ ...batch[recs.length], pass: false, status: 'worker error: ' + String(e).slice(0, 200) });
        resolve(recs);
      });
    });
    if (got.length === 0) {
      results.push({ ...batch[0], pass: false, status: 'worker gave no result' });
      next += 1;
    } else {
      results.push(...got);
      next += got.length;
    }
  }
  const failed = results.filter((r) => !r.pass);
  const limited = results.filter((r) => levels(r.shape, r.n) > LIMIT).length;
  const summary = {
    module: fileURLToPath(js), mode, from, to, step, shapes, where: wheres,
    cases: results.length, passed: results.length - failed.length, failed: failed.length,
    beyondLimit: limited, seconds: (Date.now() - t0) / 1000,
  };
  const byGroup = {};
  for (const r of results) {
    const k = r.shape + '/' + r.where;
    const g = byGroup[k] || (byGroup[k] = { passed: 0, failed: 0, failedN: [] });
    if (r.pass) g.passed++;
    else {
      g.failed++;
      if (g.failedN.length < 50) g.failedN.push(r.n);
    }
  }
  if (jsonOut) {
    fs.writeFileSync(jsonOut, JSON.stringify({ summary, byGroup, failed: failed.slice(0, 200) }, null, 1));
  }
  console.log(JSON.stringify(summary));
  const firsts = new Map();
  for (const r of failed) if (!firsts.has(r.shape + '/' + r.where)) firsts.set(r.shape + '/' + r.where, r);
  for (const [k, r] of firsts) console.log(`first failure ${k}: n=${r.n} status=${r.status} ${r.out || ''}`.slice(0, 300));
  process.exit(failed.length ? 1 : 0);
}

if (isMainThread && process.argv[1] === fileURLToPath(import.meta.url)) await main();
else if (!isMainThread && workerData && workerData.cases) await workerMain();
