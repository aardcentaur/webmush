// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// vm/test/run.mjs -- the VM's test gate (called by `make -C vm check`).
//
//   node vm/test/run.mjs [group ...] [-v]
//
// Groups, each in its own worker thread (a dead module or a crashed worker is
// reported, never hangs the run; every group has a limit on its running time,
// below, and a group past it is reported with the last step its worker reached):
//   smoke    a smoke test per library
//   hashes   utils.md5 and utils.sha256 against the standards' test vectors
//            and digests of this machine's md5 and shasum
//   bc       the bc library: its functions, MUSHclient's results, the digits
//            setting shared by states, math.random untouched by bc, running
//            out of memory, the bc objects in the module's linker map
//   random   math.random: seeded from the clock once per instance,
//            math.randomseed's fixed sequence, one sequence for every state
//            of an instance
//   plain    the state with stock Lua only (vm_new_plain), vm_run_setup's
//            table H, LuaSocket's socket.core in the module and its sleep,
//            its mime.core,
//            the private (host) functions of the world table, os.clock
//            after a long uptime
//   changes  one test per change to third-party source (vm/patches/) or
//            build setting
//   fixes    rex, sqlite3 and utils behaviour: gmatch's empty matches,
//            callback errors, statements that outlive their database, busy
//            statements, released callbacks, utils.decompress on bad data
//   lpeg     the lpeg changes (patches 11 to 13): regression, boundary,
//            ordinary
//   stop     the stop check, with the main thread setting the stop flag
//   sqlite   SQLite's C interface for the host (vm_sqlite_*), stop included
//   database the same interface through engine/vm-host on the store's memory
//            backend, with engine/storage's Database* functions on top
//   wal      SQLite's write-ahead log on the store: the log's index in the
//            module's memory, shared between connections, and its locks
//   suite    the Lua 5.1 test suite, with its expected locale failures
// Exit status 0 only if no row is FAIL.
//
// WEBMUSH_VM_TRACE=<file> appends every step of both threads to <file> with a
// timestamp, written synchronously (worker started, module compiled and
// instantiated, each chunk run), for finding where a run stopped.
import { Worker } from 'node:worker_threads';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { trace } from './lib.mjs';

const ALL = ['smoke', 'hashes', 'bc', 'random', 'plain', 'changes', 'fixes', 'lpeg', 'stop', 'sqlite', 'database', 'wal', 'suite'];
// Seconds of running time each group may take: about fifteen times or more its
// time in Node 26 on a loaded Mac (smoke 0.1 s, hashes 0.3 s, bc 1 s,
// random 0.3 s, plain 0.5 s, changes 7 to 13 s, fixes 0.2 s, lpeg 2 s, stop 3 s, sqlite 0.6 s,
// database 0.2 s, wal 1 s, suite 2.5 s).
const LIMIT = { smoke: 30, hashes: 30, bc: 30, random: 30, plain: 30, changes: 180, fixes: 30, lpeg: 60, stop: 60, sqlite: 30, database: 30, wal: 60, suite: 120 };
const args = process.argv.slice(2);
const verbose = args.includes('-v');
const named = args.filter((a) => !a.startsWith('-'));
const groups = named.length ? named : ALL;
const vm = new URL('../', import.meta.url);
const path = (rel) => fileURLToPath(new URL(rel, vm));

for (const f of ['dist/webmush-vm.wasm', 'build/probe/webmush-vm.wasm']) {
  if (!existsSync(path(f))) { console.error(`vm-test: ${f} missing; run vm/build.sh first`); process.exit(2); }
}

// Time limits count only time this process was running. When the Mac sleeps
// (an unattended Mac sleeps about 15 minutes at a time between short
// maintenance wakes) every thread stops, but Node's clock keeps counting the
// sleep, so a limit on that clock fires on waking for a group that was simply
// asleep. A heartbeat on this thread measures the pauses: a gap between beats
// of more than PAUSE_GAP ms is counted as paused, and the limits are checked on
// the beat, after the pause is counted. A group whose worker hangs is still
// caught, because this thread keeps beating.
const BEAT = 500, PAUSE_GAP = 5000;
let paused = 0, lastBeat = performance.now();
const watchers = new Set();
const heartbeat = setInterval(() => {
  const now = performance.now();
  if (now - lastBeat > PAUSE_GAP) paused += now - lastBeat - BEAT;
  lastBeat = now;
  for (const check of watchers) check(now);
}, BEAT);
const clock = () => ({ t: performance.now(), p: paused });
const runningSince = (c) => (performance.now() - c.t) - (paused - c.p);

function runGroup(group) {
  return new Promise((resolve) => {
    const sab = new SharedArrayBuffer(64);
    const i32 = new Int32Array(sab, 0, 4);
    const f64 = new Float64Array(sab, 16, 2);
    trace('new worker ' + group);
    const w = new Worker(new URL('./worker.mjs', import.meta.url), { workerData: { group, sab } });
    const started = clock();
    let step = 'worker not started', stepAt = clock();
    const setStep = (text) => { step = text; stepAt = clock(); };
    w.on('online', () => { trace('online ' + group); setStep('worker started'); });
    const timers = new Set();
    let settled = false;
    const finish = (rows, hung) => {
      if (settled) return; settled = true;
      trace('finish ' + group);
      watchers.delete(check); for (const t of timers) clearTimeout(t);
      const ended = w.terminate().then(() => true);
      if (!hung) { resolve(rows); return; }
      // a hung worker: say whether it could be ended at all
      Promise.race([ended, new Promise((r) => setTimeout(() => r(false), 10e3))]).then((ok) => {
        if (!ok) rows[0].detail += '\nthe worker did not end within 10 s of terminate()';
        resolve(rows);
      });
    };
    const check = () => {
      const ran = runningSince(started);
      if (ran < LIMIT[group] * 1000) return;
      const p = (paused - started.p) / 1000;
      finish([{ id: group, status: 'FAIL', value: `hung: no result after ${LIMIT[group]} s of running time; last step: ${step}, ${(runningSince(stepAt) / 1000).toFixed(1)} s before`,
        detail: `the group's normal time is a few seconds${p ? `; the process was also paused for ${p.toFixed(0)} s (not counted)` : ''}` }], true);
    };
    watchers.add(check);
    const stopNow = () => { Atomics.store(i32, 1, Atomics.load(i32, 0)); f64[1] = performance.timeOrigin + performance.now(); };
    w.on('message', (m) => {
      if (m.type === 'step') { setStep(m.text); return; }
      if (m.type !== 'progress') trace('message ' + group + ' ' + m.type + (m.msg ? ' ' + m.msg.type : ''));
      if (m.type === 'done') finish(m.rows);
      else if (m.type === 'crash') finish([{ id: group, status: 'FAIL', value: 'worker crashed', detail: m.error }]);
      else if (m.type === 'progress') { if (verbose) console.log('  ' + m.text); }
      else if (m.type === 'ctl') {
        if (m.msg.type === 'stop-after') { const t = setTimeout(() => { timers.delete(t); stopNow(); }, m.msg.ms); timers.add(t); }
        if (m.msg.type === 'stop-now') stopNow();
        if (m.id) w.postMessage({ type: 'reply', id: m.id });
      }
    });
    w.on('error', (e) => finish([{ id: group, status: 'FAIL', value: 'worker error', detail: String(e && e.stack || e) }]));
    w.on('exit', (code) => { trace('exit ' + group + ' ' + code); finish([{ id: group, status: 'FAIL', value: `worker exited with code ${code} (last step: ${step})`, detail: '' }]); });
  });
}

let fails = 0;
const totals = {};
for (const g of groups) {
  if (!ALL.includes(g)) { console.error(`vm-test: unknown group ${g}`); process.exit(2); }
}
for (const g of groups) {
  const t0 = clock();
  const label = g;
  trace('group ' + label);
  const rows = await runGroup(g);
  const s = (totals[label] = { PASS: 0, FAIL: 0, 'EXPECTED-FAIL': 0, EXCLUDED: 0, INFO: 0 });
  const w = Math.max(...rows.map((x) => x.id.length));
  for (const x of rows) {
    s[x.status] = (s[x.status] || 0) + 1;
    console.log(`${x.status.padEnd(13)} ${x.id.padEnd(w)}  ${x.value}`);
    if (x.detail && (verbose || x.status === 'FAIL')) console.log(' '.repeat(14) + x.detail.split('\n').join('\n' + ' '.repeat(14)));
  }
  fails += s.FAIL;
  const parts = Object.entries(s).filter(([, n]) => n).map(([k, n]) => `${n} ${k}`);
  const p = (paused - t0.p) / 1000;
  console.log(`vm-test: ${label}: ${parts.join(', ')} (${(runningSince(t0) / 1000).toFixed(1)} s${p ? `; paused ${p.toFixed(0)} s more, not counted: the machine slept or the process was stopped` : ''})\n`);
}
console.log(`vm-test: ${Object.entries(totals).map(([g, s]) => `${g} ${s.PASS}/${s.PASS + s.FAIL} pass`).join('; ')}`);
console.log(fails ? `vm-test: FAILED (${fails} failing rows)` : 'vm-test: all groups pass');
clearInterval(heartbeat);
process.exit(fails ? 1 : 0);
