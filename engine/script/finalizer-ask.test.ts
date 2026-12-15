// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// A finalizer (`__gc` on a `newproxy` userdata) runs when its state is
// closed, which happens outside any run: it can still call a world function
// that waits for the page. A stop answered there marks the VM as stopping
// with no run to end, and the mark must not stop the next run.

import assert from "node:assert/strict";
import { test } from "node:test";
import { REQUEST, RUNNING } from "../vm-host/stop.ts";
import { isStopping } from "./script-host.ts";
import { testWorld } from "./world-testing.test.ts";

const FINALIZER = `
  local u = newproxy (true)
  getmetatable (u).__gc = function ()
    local ok, e = pcall (utils.msgbox, "from a finalizer")
    pcall (Note, "after: " .. tostring (ok) .. " " .. tostring (e))
  end
  u = nil`;

test("a finalizer run by closing a state asks the page outside any run", async () => {
  const w = await testWorld();
  w.lua(null, FINALIZER);
  assert.equal(w.asker.asked.length, 0, "not collected during the run");
  const signal = new Int32Array(w.scripts.host!.stopSignal!);
  let running = -1;
  w.asker.during = () => {
    running = Atomics.load(signal, RUNNING);
  };
  w.scripts.closeState(null);
  assert.equal(w.asker.asked.length, 1);
  assert.equal(w.asker.asked[0]!.request.type, "msgbox");
  assert.equal(running, 0, "no run in progress while it waits");
});

test("a stop answered in such a finalizer leaves the mark until the next run, which it does not stop", async () => {
  const w = await testWorld();
  w.asker.answers.push({ status: "stopped" });
  w.lua(null, FINALIZER);
  const host = w.scripts.host!;
  w.scripts.closeState(null);
  assert.equal(w.asker.asked.length, 1);
  assert.equal(isStopping(host), true, "no run ended to clear it");
  // The worker's own stop request named no run.
  assert.equal(Atomics.load(new Int32Array(host.stopSignal!), REQUEST), 0);
  w.scripts.createState(null);
  const r = w.scripts.run(null, "return 1", "=t");
  assert.deepEqual(r, { kind: "ok", values: [1] });
  assert.equal(isStopping(host), false);
});
