// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// vm/test/lib.mjs -- one module instance with Lua states, for the tests.
// Runs inside a worker thread (see worker.mjs).
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { appendFileSync } from 'node:fs';
import { isMainThread, threadId } from 'node:worker_threads';

// Steps: each is sent to the runner (setStepReporter, from worker.mjs), so a
// group past its time limit is reported with the last step reached, and with
// WEBMUSH_VM_TRACE=<file> also appended to <file> synchronously.
const TRACE_FILE = process.env.WEBMUSH_VM_TRACE;
let reportStep = null;
export const setStepReporter = (fn) => { reportStep = fn; };
export const trace = (what) => {
  if (reportStep) reportStep(what);
  if (TRACE_FILE) appendFileSync(TRACE_FILE, `${(performance.timeOrigin + performance.now()).toFixed(1)} ${process.pid} ${isMainThread ? 'main' : 't' + threadId} ${what}\n`);
};

export const VM_DIR = new URL('../', import.meta.url);                 // vm/
export const MODULE_JS = new URL('dist/webmush-vm.js', VM_DIR);         // the module
export const PROBE_JS = new URL('build/probe/webmush-vm.js', VM_DIR);   // test build
export const SUITE_DIR = new URL('../external/lua5.1-tests/', VM_DIR);

const factories = new Map();
const modules = new Map();

// Compile a module's wasm once per worker; each Instance gets a fresh
// instantiation (fresh memory), so nothing leaks from one test to the next.
async function load(jsUrl) {
  if (!factories.has(jsUrl.href)) {
    trace('import factory ' + jsUrl.href.split('/').slice(-2).join('/'));
    factories.set(jsUrl.href, (await import(jsUrl.href)).default);
    trace('read wasm');
    const bytes = await readFile(fileURLToPath(jsUrl.href.replace(/\.js$/, '.wasm')));
    trace('compile start');
    modules.set(jsUrl.href, await WebAssembly.compile(bytes));
    trace('compile done');
  }
  return [factories.get(jsUrl.href), modules.get(jsUrl.href)];
}

export class Instance {
  // opts: extra Module properties (bridgePollStop and friends), and `now`:
  // when given, the clock (Date.now, ms since 1970) reads `now` while the
  // instance starts, which is when the module seeds the C random generator
  // from the clock
  static async create(jsUrl = MODULE_JS, opts = {}) {
    const { now, ...props } = opts;
    const [factory, wasmModule] = await load(jsUrl);
    const self = new Instance();
    const realNow = Date.now;
    if (now !== undefined) Date.now = () => now;
    try {
      self.M = await factory({
        print: (s) => self.out.push(s + '\n'),
        printErr: (s) => self.stderr.push(s),
        // the module passes bytes (address, length); the tests read them as UTF-8
        onLuaOutput: (_L, p, n) => self.out.push(self.text(p, n)),
        onLuaError: (_L, p, n) => self.errors.push(self.text(p, n)),
        instantiateWasm: (imports, done) => {
          trace('instantiate start');
          WebAssembly.instantiate(wasmModule, imports).then((inst) => { trace('instantiate done'); done(inst, wasmModule); });
          return {};
        },
        ...props,
      });
    } finally {
      Date.now = realNow;
    }
    trace('instance ready');
    return self;
  }
  constructor() { this.out = []; this.stderr = []; this.errors = []; this.dead = null; }
  text(p, n) { return new TextDecoder().decode(this.M.HEAPU8.subarray(p, p + n)); }
  // The failed outcome's message (and traceback, after a newline) from the
  // result buffer (layout: vm/src/vm.c, "Outcomes").
  failureText() {
    const M = this.M;
    const p = M._vm_result_ptr(), n = M._vm_result_len();
    const b = M.HEAPU8.subarray(p, p + n);
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const out = b[0];
    if (out === OUTCOME.stopped) return 'interrupted';
    if (out !== OUTCOME.error && out !== OUTCOME.syntax) return Object.keys(OUTCOME).find((k) => OUTCOME[k] === out) || String(out);
    const str = (at) => { const len = dv.getUint32(at + 1, true); return [this.text(p + at + 5, len), at + 5 + len]; };
    const [msg, next] = str(1);
    if (out === OUTCOME.error && next < n && b[next] === 4) return msg + '\n' + str(next)[0];
    return msg;
  }
  newState() {
    const L = this.M._vm_new();
    if (!L) throw new Error('vm_new failed: ' + this.errors.join('\n'));
    return L;
  }
  // A state with stock Lua only (vm_new_plain)
  newPlainState() {
    const L = this.M._vm_new_plain();
    if (!L) throw new Error('vm_new_plain failed: ' + this.errors.join('\n'));
    return L;
  }
  cstr(s) {
    const n = this.M.lengthBytesUTF8(s) + 1;
    const p = this.M._malloc(n);
    this.M.stringToUTF8(s, p, n);
    return [p, n - 1];
  }
  // Run a chunk; status is the outcome. Never throws: a trap or a browser-level stack overflow
  // inside the module marks the instance dead and is reported as such.
  // `entry` names the export that runs the chunk: _vm_run, or _vm_run_setup
  // (which passes the chunk the table H).
  run(L, code, chunkname = '=chunk', entry = '_vm_run') {
    if (this.dead) return { ok: false, status: -1, died: true, error: 'instance already dead: ' + this.dead, out: '', ms: 0 };
    this.out = []; this.errors = [];
    const [p, len] = this.cstr(code);
    const [q] = this.cstr(chunkname);
    trace('run ' + chunkname);
    const t0 = performance.now();
    let status;
    try {
      status = this.M[entry](L, p, len, q);
    } catch (e) {
      this.dead = `${e && e.constructor && e.constructor.name}: ${e && e.message || e}`;
      return { ok: false, status: -1, died: true, error: 'module died: ' + this.dead, out: this.out.join(''), ms: performance.now() - t0 };
    }
    const ms = performance.now() - t0;
    this.M._free(p); this.M._free(q);
    const error = status === 0 ? '' : this.failureText();
    return { ok: status === 0, status, died: false, error, out: this.out.join(''), ms };
  }
  close(L) { if (!this.dead) this.M._vm_close(L); }
}

// vm_run / vm_call outcomes (vm/src/vm.c)
export const OUTCOME = { ok: 0, error: 2, syntax: 3, memory: 4, handler: 5, stopped: 6, missing: 7 };

export const readSuiteFile = async (name) => new Uint8Array(await readFile(fileURLToPath(new URL(name, SUITE_DIR))));

// A result row. status: PASS | FAIL | EXPECTED-FAIL | EXCLUDED | INFO
export const row = (id, status, value = '', detail = '') => ({ id, status, value: String(value), detail: String(detail || '') });
export const pass = (id, ok, value, detail) => row(id, ok ? 'PASS' : 'FAIL', value, detail);
