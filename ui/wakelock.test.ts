// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Keeping the device awake, with a stand-in for the browser's wake lock: off
// unless chosen, held only while chosen, connected and showing, asked again
// when the page is shown again, let go on a disconnect and when turned off;
// a refusal and a browser without it are plain lines; the choice is kept.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { WakeLocks, WakeSentinel } from "./wakelock.ts";
import { KEEP_AWAKE_NOTE, KeepAwake } from "./wakelock.ts";

class FakeSentinel implements WakeSentinel {
  released = false;
  #listeners: (() => void)[] = [];
  release(): Promise<void> {
    if (!this.released) {
      this.released = true;
      for (const l of this.#listeners) l();
    }
    return Promise.resolve();
  }
  addEventListener(_type: "release", listener: () => void): void {
    this.#listeners.push(listener);
  }
}

class FakeLocks implements WakeLocks {
  asked = 0;
  refuse: string | null = null;
  held: FakeSentinel[] = [];
  request(_type: "screen"): Promise<WakeSentinel> {
    this.asked++;
    if (this.refuse !== null) {
      return Promise.reject(Object.assign(new Error(this.refuse), { name: "NotAllowedError" }));
    }
    const s = new FakeSentinel();
    this.held.push(s);
    return Promise.resolve(s);
  }
  get holding(): number {
    return this.held.filter((s) => !s.released).length;
  }
}

const settle = () => new Promise((done) => setTimeout(done, 0));

function make(locks: FakeLocks | null, kept: string | null = null, secure = true) {
  let value = kept;
  let draws = 0;
  const awake = new KeepAwake({
    locks,
    secure,
    store: { get: () => value, set: (v) => (value = v) },
    changed: () => draws++,
  });
  return { awake, kept: () => value, draws: () => draws };
}

test("off by default: nothing is asked of the browser, and nothing is said", async () => {
  const locks = new FakeLocks();
  const { awake } = make(locks);
  assert.equal(awake.enabled, false);
  awake.update(true, true);
  await settle();
  assert.equal(locks.asked, 0);
  assert.equal(awake.state, "off");
  assert.equal(awake.text, "");
});

test("held only while chosen, connected and showing; let go on a disconnect and when turned off", async () => {
  const locks = new FakeLocks();
  const { awake, kept } = make(locks);
  awake.setEnabled(true);
  assert.equal(kept(), "on", "the choice is kept for the next visit");
  assert.equal(awake.state, "waiting", "not connected yet");
  assert.equal(locks.asked, 0);
  awake.update(true, true);
  assert.equal(awake.state, "asking");
  await settle();
  assert.equal(awake.state, "held");
  assert.equal(locks.holding, 1);
  // Disconnected (or the world closed): let go.
  awake.update(false, true);
  assert.equal(locks.holding, 0);
  assert.equal(awake.state, "waiting");
  awake.update(true, true);
  await settle();
  assert.equal(locks.holding, 1);
  // Turned off: let go, and the choice is forgotten.
  awake.setEnabled(false);
  assert.equal(locks.holding, 0);
  assert.equal(awake.state, "off");
  assert.equal(kept(), null);
  assert.equal(locks.asked, 2);
});

test("the browser takes it back when the page is hidden; it is asked again when shown", async () => {
  const locks = new FakeLocks();
  const { awake } = make(locks, "on");
  assert.equal(awake.enabled, true, "a kept choice holds on the next visit");
  awake.update(true, true);
  await settle();
  // The browser releases first, then the page hears it is hidden.
  await locks.held[0]?.release();
  awake.update(true, false);
  assert.equal(awake.state, "waiting");
  awake.update(true, true);
  await settle();
  assert.equal(awake.state, "held");
  assert.equal(locks.asked, 2);
  // Let go while still showing (saving battery): said plainly, not asked again at once.
  await locks.held[1]?.release();
  assert.equal(awake.state, "lost");
  assert.match(awake.text, /stopped keeping the screen on/);
  awake.update(true, true);
  await settle();
  assert.equal(locks.asked, 2);
});

test("an answer that comes after the world disconnected is let go at once", async () => {
  const locks = new FakeLocks();
  const { awake } = make(locks, "on");
  awake.update(true, true);
  awake.update(false, true);
  await settle();
  assert.equal(locks.holding, 0);
  assert.equal(awake.state, "waiting");
});

test("a refusal is a plain line, asked again only on the next connect or showing", async () => {
  const locks = new FakeLocks();
  locks.refuse = "Wake lock permission request denied";
  const { awake } = make(locks, "on");
  awake.update(true, true);
  await settle();
  assert.equal(awake.state, "refused");
  assert.match(awake.text, /^The browser did not allow it \(Wake lock permission request denied\)/);
  locks.refuse = null;
  awake.update(true, false);
  awake.update(true, true);
  await settle();
  assert.equal(awake.state, "held");
});

test("a browser without it, or a page that is not secure, says so beside the option", async () => {
  const none = make(null, "on");
  none.awake.update(true, true);
  assert.equal(none.awake.state, "unsupported");
  assert.match(none.awake.text, /does not offer it/);
  const locks = new FakeLocks();
  const insecure = make(locks, "on", false);
  insecure.awake.update(true, true);
  await settle();
  assert.equal(locks.asked, 0);
  assert.match(insecure.awake.text, /served securely/);
});

test("the option's note, in its words", () => {
  assert.equal(
    KEEP_AWAKE_NOTE,
    "This signals your browser to keep the screen on while this page is showing and the " +
      "world is connected.",
  );
});
