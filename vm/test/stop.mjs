// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// vm/test/stop.mjs -- patch 02 (lvm.c): the stop check.
//
// The worker runs a runaway script synchronously; the MAIN thread sets the
// stop flag in a SharedArrayBuffer 200 ms later (run.mjs, "stop-after"), as
// the page will. The flag protocol: Module.bridgeRunBegin
// stores the current run id in RUNNING, the main thread copies it into
// STOP_REQ, Module.bridgePollStop compares STOP_REQ with the current run id.
// Pass: the run ends with the outcome "stopped" (vm_run's 6, taken
// from the module's own flag, not from a message) within 1 s of the
// request; the state and a second state still work; a script cannot switch
// the check off (debug.sethook is not involved).
import { Instance, OUTCOME, pass } from './lib.mjs';

export const I_RUNNING = 0, I_STOP_REQ = 1;
export const F_STOP_T = 1;   // Float64 slot: absolute time the stop was requested

const RUNAWAYS = [
  ['while', 'while true do end'],
  ['numeric-for', 'for i = 1, math.huge do end'],
  ['repeat', 'local x = 0 repeat x = x + 1 until false'],
  ['tail-call', 'local function f(n) return f(n + 1) end f(1)'],
  ['recursion-pcall', 'local function f() pcall(f) end while true do f() end'],
  ['pcall-catches', 'while true do pcall(function () while true do end end) end'],
  ['xpcall-handler', 'xpcall(error, function () while true do end end)'],
  ['coroutine', 'local co = coroutine.wrap(function () while true do end end) co()'],   // wrap re-raises with its position: "coroutine:1: interrupted"
  ['c-calls-only', 'local re = rex.new("a+b") local s = string.rep("a", 50) .. "b" while true do re:match(s) end'],
  ['gsub-callback', 'while true do string.gsub(string.rep("x", 100), "x", function () end) end'],
  ['sethook-off', 'debug.sethook() while true do end'],
  ['own-count-hook', 'debug.sethook(function () end, "", 1000) while true do end'],
  ['own-hook-then-off', 'debug.sethook(function () end, "crl") debug.sethook(nil) local n = 0 while true do n = n + 1 end'],
];

export async function run(ctx) {
  const rows = [];
  const i32 = new Int32Array(ctx.sab, 0, 4);
  const f64 = new Float64Array(ctx.sab, 16, 2);
  let runSeq = 0, current = 0, lastStopped = null;
  const now = () => performance.timeOrigin + performance.now();
  const opts = {
    bridgeRunBegin: () => { current = ++runSeq; Atomics.store(i32, I_RUNNING, current); },
    bridgeRunEnd: (_L, stopped) => { Atomics.store(i32, I_RUNNING, 0); lastStopped = !!stopped; current = 0; },
    bridgePollStop: () => (Atomics.load(i32, I_STOP_REQ) === current ? 1 : 0),
  };
  const inst = await Instance.create(undefined, opts);
  const A = inst.newState();
  const B = inst.newState();
  inst.M._vm_set_hook_count(0, 10000);   // the module's default interval
  inst.M._vm_set_calls_per_poll(8);

  for (const [name, code] of RUNAWAYS) {
    ctx.post({ type: 'stop-after', ms: 200 });
    const r = inst.run(A, code, '=' + name);
    const t1 = now();
    const latency = t1 - f64[F_STOP_T];
    const after = inst.run(A, 'print(1 + 1)');
    const other = inst.run(B, 'print("B")');
    const ok = !r.ok && !r.died && r.status === OUTCOME.stopped && latency >= 0 && latency < 1000 &&
      lastStopped !== null && after.ok && after.out === '2\n' && other.ok && other.out === 'B\n';
    rows.push(pass('patch02.stop.' + name, ok,
      r.died ? r.error : (r.ok ? 'finished on its own' : `outcome ${r.status} ("${r.error.split('\n')[0]}") after ${latency.toFixed(1)} ms`),
      `${code} -- stopped by the main thread 200 ms after it began; state A and state B work afterwards`));
    await ctx.sleep(20);
  }
  {
    // a stop requested while nothing runs must not hit the next run
    await ctx.request({ type: 'stop-now' });
    const r = inst.run(A, 'local n = 0 for i = 1, 200000 do n = n + i end print(n)');
    rows.push(pass('patch02.stale-stop', r.ok && r.out === '20000100000\n', r.ok ? 'next run unaffected' : r.error,
      'a stop requested while no script runs does not interrupt the next run'));
  }
  {
    // interval 0 = never poll: proves the stop came from the compiled-in check
    inst.M._vm_set_hook_count(0, 0);
    ctx.post({ type: 'stop-after', ms: 100 });
    const r = inst.run(A, 'local n = 0 for i = 1, 3e7 do n = n + 1 end print(n)');
    inst.M._vm_set_hook_count(0, 10000);
    rows.push(pass('patch02.interval-zero', r.ok && r.out === '30000000\n', r.ok ? 'not stopped (as expected with N = 0)' : r.error,
      'vm_set_hook_count(L, 0) switches polling off from JavaScript; Lua has no way to do the same'));
  }
  return rows;
}
