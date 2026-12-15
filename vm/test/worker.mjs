// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// vm/test/worker.mjs -- runs one test group in a Node worker thread, so that a
// module that dies (or a worker that crashes) is observed by run.mjs instead
// of taking the runner down.
import { parentPort, workerData } from 'node:worker_threads';
import { setStepReporter, trace } from './lib.mjs';

setStepReporter((text) => parentPort.postMessage({ type: 'step', text }));
trace('worker start ' + workerData.group);

const pending = new Map();
let seq = 0;
parentPort.on('message', (m) => {
  if (m && m.type === 'reply' && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
});
const ctx = {
  sab: workerData.sab,
  post: (msg) => parentPort.postMessage({ type: 'ctl', msg }),
  request: (msg) => new Promise((resolve) => { const id = ++seq; pending.set(id, resolve); parentPort.postMessage({ type: 'ctl', msg, id }); }),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  progress: (text) => parentPort.postMessage({ type: 'progress', text }),
};

try {
  const mod = await import(new URL(`./${workerData.group}.mjs`, import.meta.url).href);
  trace('group module loaded');
  const rows = await mod.run(ctx);
  trace('posting done');
  parentPort.postMessage({ type: 'done', rows });
  trace('posted done');
} catch (e) {
  parentPort.postMessage({ type: 'crash', error: String(e && e.stack || e) });
}
