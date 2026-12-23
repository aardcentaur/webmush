// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Timers: kinds, schedules and MUSHclient's rules for when they fire.

import assert from "node:assert/strict";
import { test } from "node:test";
import { bufferTexts, harness, PLAIN, str } from "./testing.test.ts";

function fired(trace: readonly string[]): string[] {
  return trace.filter((t) => t.startsWith("fired"));
}

test("an interval timer fires every interval, less its offset the first time", () => {
  const h = harness({
    world(core) {
      core.model.timers.add({
        name: "t",
        every_second: 10,
        offset_second: 4,
        script: "f",
        active_closed: true,
      });
    },
  });
  h.scripts.quiet.add("f");
  const start = h.clock.time;
  h.scripts.define(null, "f", () => {
    // Checks come every 0.1 s, so a firing is up to 0.1 s after its time.
    h.trace.push(`fired ${Math.floor((h.clock.time - start) / 100) / 10}`);
  });
  h.loop.advance(17_000, 50);
  assert.deepEqual(fired(h.take()), ["fired 6", "fired 16"]);
});

test("an at-time timer fires daily at its time", () => {
  const h = harness({});
  const now = new Date(h.clock.time);
  const at = new Date(now.getTime() + 90_000);
  h.core.model.timers.add({
    name: "daily",
    at_time: true,
    at_hour: at.getHours(),
    at_minute: at.getMinutes(),
    at_second: at.getSeconds(),
    send_to: 2,
    send: "daily",
    active_closed: true,
  });
  const timer = h.core.model.timers.get("daily");
  assert.ok(timer !== undefined && timer.fireTime > h.clock.time && timer.fireTime <= at.getTime());
  h.loop.advance(100_000, 100);
  assert.equal(bufferTexts(h.core).filter((t) => t === "daily").length, 1);
  assert.ok((h.core.model.timers.get("daily")?.fireTime ?? 0) > h.clock.time + 86_000_000);
});

test("a timer not active when closed waits for a connection", () => {
  const h = harness({ connect: false });
  h.core.model.timers.add({ name: "c", every_second: 1, send_to: 2, send: "closed" });
  h.core.model.timers.add({
    name: "o",
    every_second: 1,
    send_to: 2,
    send: "open",
    active_closed: true,
  });
  h.loop.advance(1500, 50);
  assert.deepEqual(
    bufferTexts(h.core).filter((t) => t === "closed" || t === "open"),
    ["open"],
  );
});

test("EnableTimer does not reschedule: a timer enabled after its time fires at the next check", () => {
  const h = harness({});
  h.core.model.timers.add({
    name: "t",
    every_second: 5,
    send_to: 2,
    send: "late",
    enabled: true,
    active_closed: true,
  });
  h.core.model.timers.update("t", { enabled: false });
  h.loop.advance(20_000, 100);
  h.core.model.timers.update("t", { enabled: true });
  h.loop.advance(200, 50);
  assert.equal(bufferTexts(h.core).filter((t) => t === "late").length, 1);
});

test("a timer disabled by an earlier timer in the same check does not fire", () => {
  const h = harness({
    world(core) {
      core.model.timers.add({ name: "a", every_second: 1, script: "a", active_closed: true });
      core.model.timers.add({ name: "b", every_second: 1, script: "b", active_closed: true });
    },
  });
  h.scripts.define(null, "a", () => {
    h.core.model.timers.update("b", { enabled: false });
  });
  h.scripts.define(null, "b", () => {
    h.trace.push("fired b");
  });
  h.loop.advance(1050, 50);
  assert.deepEqual(fired(h.take()), []);
  assert.equal(h.core.model.timers.get("b")?.fields.enabled, false);
});

test("DoAfter makes a one-shot, temporary, active-when-closed timer for the current owner; bad times refused", () => {
  const h = harness({});
  h.core.submit({
    kind: "page",
    run: () => {
      assert.equal(h.core.doAfterSpecial(0.05, "x", 0), 30022);
      assert.equal(h.core.doAfterSpecial(86_400, "x", 0), 30022);
      assert.equal(h.core.doAfterSpecial(1, "x", 15), 30026);
      assert.equal(h.core.doAfterSpecial(2.5, "after", 2), 0);
    },
  });
  h.loop.run();
  const name = h.core.model.timers.names().find((n) => n.startsWith("*timer"));
  assert.ok(name !== undefined && /^\*timer\d{10}$/.test(name));
  const timer = h.core.model.timers.get(name);
  assert.deepEqual(
    [
      timer?.fields.one_shot,
      timer?.fields.temporary,
      timer?.fields.active_closed,
      timer?.fields.every_second,
    ],
    [true, true, true, 2.5],
  );
  h.loop.advance(2600, 50);
  assert.ok(bufferTexts(h.core).includes("after"));
  assert.equal(h.core.model.timers.get(name), undefined);
});

test("at connect the world's timers are reset, a plugin's are not", () => {
  const h = harness({
    connect: false,
    world(core) {
      core.model.timers.add({ name: "w", every_second: 10, send_to: 2, send: "world" });
    },
    plugins: [
      {
        id: "p",
        setup: (_c, p) => p.timers.add({ name: "p", every_second: 10, send_to: 2, send: "plugin" }),
      },
    ],
  });
  h.clock.time += 30_000;
  h.core.submit({ kind: "connected" });
  h.loop.run();
  h.loop.advance(200, 50);
  // The plugin's timer came due while disconnected: it fires once at the first check.
  assert.deepEqual(
    bufferTexts(h.core).filter((t) => t === "world" || t === "plugin"),
    ["plugin"],
  );
});

test("timers are checked when data arrives, before the data is processed", () => {
  const h = harness({
    world(core) {
      core.model.timers.add({
        name: "t",
        every_second: 1,
        send_to: 2,
        send: "timer",
        active_closed: true,
      });
    },
  });
  h.take();
  h.clock.time += 1500; // no clock tick has run yet
  h.mud("line\n");
  assert.deepEqual(bufferTexts(h.core).slice(-3), ["timer", "line", ""]);
});

test("a one-shot timer whose function is missing stays, disabled", () => {
  const h = harness({});
  h.core.model.timers.add({
    name: "m",
    every_second: 1,
    one_shot: true,
    script: "nowhere",
    active_closed: true,
  });
  h.loop.advance(1100, 50);
  // The first call finds nothing; the timer is disabled, then removed after its script.
  assert.equal(h.core.model.timers.get("m"), undefined);
  h.core.model.timers.add({
    name: "m2",
    every_second: 1,
    one_shot: true,
    script: "nowhere",
    active_closed: true,
  });
  const item = h.core.model.timers.get("m2");
  if (item !== undefined) (item as { scriptFailed: boolean }).scriptFailed = true;
  h.loop.advance(1100, 50);
  assert.equal(h.core.model.timers.get("m2")?.fields.enabled, false);
  assert.ok(
    bufferTexts(h.core).includes('Timer function "nowhere" not found or had a previous error.'),
  );
});

test("with enable_timers off no timer fires", () => {
  const h = harness({
    world(core) {
      core.model.options.setNumber("enable_timers", 0);
      core.model.timers.add({
        name: "t",
        every_second: 1,
        send_to: 2,
        send: "x",
        active_closed: true,
      });
    },
  });
  h.loop.advance(3000, 50);
  assert.ok(!bufferTexts(h.core).includes("x"));
});

test("a timer's send text goes as it is; its script gets the timer's name", () => {
  const h = harness({
    world(core) {
      core.model.timers.add({
        name: "Named",
        every_second: 1,
        send_to: 2,
        send: "%1 stays",
        script: "f",
        active_closed: true,
      });
    },
  });
  h.scripts.define(null, "f", ({ args }) => {
    h.core.note(`name ${str(args[0])}`, PLAIN);
  });
  h.loop.advance(1050, 50);
  assert.deepEqual(bufferTexts(h.core).slice(-3), ["%1 stays", "name Named", ""]);
});
