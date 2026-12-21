// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The mouse, against MUSHclient's view code (mushview.cpp): hit testing
// across windows, layers and the ignore-mouse flag, the hotspot order,
// mouse-over and its cancel, down, up and their cancel, drags that keep the
// mouse until release, the wheel, moves thinned, callbacks run as tasks in
// order, and a callback that fails or is stopped.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { MiniwinScripts } from "../api/miniwin.ts";
import type { ScriptOutcome } from "../api/script.ts";
import type { LuaValue } from "../api/vm.ts";
import type { PointerMessage } from "../../protocol/surface.ts";
import { PROTOCOL_VERSION } from "../../protocol/envelope.ts";
import { E, Miniwindows } from "./engine.ts";
import { MiniwinMouse } from "./mouse.ts";
import { SurfacePublisher } from "./surfaces.ts";

const str = (v: LuaValue): string => String.fromCharCode(...(v as Uint8Array));

function setup(plugin = "p1") {
  const calls: string[] = [];
  const queue: (() => void)[] = [];
  const plugins = new Map<string, "enabled" | "disabled">([[plugin, "enabled"]]);
  const outcomes = new Map<string, ScriptOutcome>();
  const functions = new Set([
    "over",
    "cancelover",
    "down",
    "canceldown",
    "up",
    "drag",
    "release",
    "wheel",
  ]);
  let during: ((name: string) => void) | null = null;
  let moved: ((name: string) => void) | null = null;
  const scripts: MiniwinScripts = {
    submit: (run) => queue.push(run),
    plugin: (id) => (id === "" ? "enabled" : (plugins.get(id) ?? "absent")),
    has: (_p, name) => functions.has(name),
    call(_p, name, args): ScriptOutcome {
      calls.push(`${name} ${str(args[1]!)} ${(args[0] as number).toString(16)}`);
      during?.(name);
      return outcomes.get(name) ?? { kind: "ok", values: [] };
    },
    mouseMoved: (_x, _y, name) => moved?.(name),
  };
  let current = plugin;
  const m = new Miniwindows({ currentPlugin: () => current });
  const pub = new SurfacePublisher(m, { surface() {}, effect() {} });
  pub.setOutputArea({ width: 800, height: 600, columns: 80, rows: 30 });
  const mouse = new MiniwinMouse(m, scripts, pub);
  // "w": centred, 100 x 100 at (350, 250); hotspots "a" (0..50) and "b" (40..100) overlap
  m.WindowCreate("w", 0, 0, 100, 100, 12, 0, 0);
  m.WindowShow("w", true);
  const cb = ["over", "cancelover", "down", "canceldown", "up"] as const;
  m.WindowAddHotspot("w", "a", 0, 0, 50, 50, ...cb, "", 1, 0);
  m.WindowAddHotspot("w", "b", 40, 40, 100, 100, ...cb, "", 1, 0);
  pub.flush();
  const ev = (
    event: PointerMessage["event"],
    x: number,
    y: number,
    extra: Partial<PointerMessage> = {},
  ): PointerMessage => ({
    version: PROTOCOL_VERSION,
    kind: "pointer",
    surface: 1,
    event,
    x,
    y,
    button: event === "down" || event === "up" ? "left" : null,
    double: false,
    shift: false,
    ctrl: false,
    alt: false,
    wheel: 0,
    ...extra,
  });
  const run = (...msgs: PointerMessage[]): string[] => {
    calls.length = 0;
    for (const msg of msgs) mouse.pointer(msg);
    while (queue.length) queue.shift()!();
    return [...calls];
  };
  return {
    m,
    pub,
    mouse,
    run,
    ev,
    calls,
    plugins,
    outcomes,
    functions,
    setPlugin: (p: string) => (current = p),
    setDuring: (f: (name: string) => void) => (during = f),
    setMoved: (f: (name: string) => void) => (moved = f),
  };
}

test("mouse-over, the same hotspot again, another hotspot, leaving", () => {
  const { run, ev, m } = setup();
  assert.deepEqual(run(ev("move", 10, 10)), ["over a 0"]);
  assert.deepEqual(run(ev("move", 12, 12)), []);
  // where they overlap, the first by id wins
  assert.deepEqual(run(ev("move", 45, 45)), []);
  assert.deepEqual(run(ev("move", 60, 60)), ["cancelover a 0", "over b 0"]);
  assert.equal(m.WindowInfo("w", 19), "b");
  assert.deepEqual(
    [14, 15].map((i) => m.WindowInfo("w", i)),
    [60, 60],
  );
  assert.deepEqual(run(ev("leave", -1, -1)), ["cancelover b 0"]);
  assert.equal(m.WindowInfo("w", 19), "");
});

test("hotspot flag 1: every move, with 0x80 after the first; keys added to the flags", () => {
  const { run, ev, m } = setup();
  m.WindowAddHotspot("w", "a", 0, 0, 50, 50, "over", "", "", "", "", "", 0, 1);
  assert.deepEqual(run(ev("move", 1, 1)), ["over a 0"]);
  assert.deepEqual(run(ev("move", 2, 2, { shift: true, alt: true })), ["over a 85"]);
});

test("click: cancel the mouse-over, down, up, then over again", () => {
  const { run, ev, m } = setup();
  run(ev("move", 10, 10));
  assert.deepEqual(run(ev("down", 10, 10)), ["cancelover a 0", "down a 10"]);
  assert.equal(m.WindowInfo("w", 20), "a");
  assert.deepEqual(run(ev("up", 10, 10)), ["up a 10", "over a 0"]);
  // right button, double click
  assert.deepEqual(run(ev("down", 10, 10, { button: "right", double: true })), [
    "cancelover a 0",
    "down a 60",
  ]);
  assert.deepEqual(run(ev("up", 10, 10, { button: "right" })), ["up a 60", "over a 0"]);
  assert.deepEqual(run(ev("down", 10, 10, { button: "middle", ctrl: true })), [
    "cancelover a 2", // the keys held are added to every callback's flags
    "down a 202",
  ]);
});

test("released over another hotspot: cancel the mouse-down", () => {
  const { run, ev } = setup();
  run(ev("down", 10, 10));
  assert.deepEqual(run(ev("up", 70, 70)), ["canceldown a 10", "over b 0"]);
});

test("a drag keeps the mouse until release, wherever the pointer goes", () => {
  const { run, ev, m } = setup();
  assert.equal(m.WindowDragHandler("w", "a", "drag", "release", 0), E.eOK);
  run(ev("down", 10, 10));
  // over the other hotspot, then outside the window: the move callback of "a"
  assert.deepEqual(run(ev("move", 70, 70)), ["drag a 10"]);
  assert.deepEqual(run(ev("move", 300, -200)), ["drag a 10"]);
  assert.deepEqual(
    [17, 18].map((i) => m.WindowInfo("w", i)),
    [650, 50],
  );
  // released outside: the release, then the mouse-down cancelled
  assert.deepEqual(run(ev("up", 300, -200)), ["release a 10", "canceldown a 10"]);
  // free again
  assert.deepEqual(run(ev("move", 10, 10)), ["over a 0"]);
});

test("layers and flags: hidden, underneath and ignore-mouse windows are passed over", () => {
  const { run, ev, m, pub } = setup();
  // a window in front, over the same place, which ignores the mouse
  m.WindowCreate("z", 0, 0, 100, 100, 12, 8, 0);
  m.WindowSetZOrder("z", 10);
  m.WindowShow("z", true);
  m.WindowAddHotspot("z", "zz", 0, 0, 0, 0, "over");
  pub.flush();
  const zSurface = pub.surfaceOf("z")!;
  assert.deepEqual(run(ev("move", 10, 10, { surface: zSurface })), ["over a 0"]);
  // without the flag it takes the mouse
  m.WindowPosition("z", 0, 0, 12, 0);
  pub.flush();
  assert.deepEqual(run(ev("move", 11, 11, { surface: zSurface })), ["cancelover a 0", "over zz 0"]);
  // drawn underneath: not clickable
  m.WindowPosition("z", 0, 0, 12, 1);
  pub.flush();
  // ("zz" has no cancel-mouse-over callback)
  assert.deepEqual(run(ev("move", 12, 12, { surface: zSurface })), ["over a 0"]);
  // hidden
  m.WindowShow("w", false);
  pub.flush();
  assert.deepEqual(run(ev("move", 13, 13)), ["cancelover a 0"]);
});

test("the wheel: Windows' amount in the high word, 0x100 when turned towards the player", () => {
  const { run, ev, m } = setup();
  assert.equal(m.WindowScrollwheelHandler("w", "b", "wheel"), E.eOK);
  // towards the player (scrolling down): negative, one notch
  assert.deepEqual(run(ev("wheel", 70, 70, { wheel: -120, shift: true })), [
    `wheel b ${((120 << 16) | 0x101).toString(16)}`,
  ]);
  // away from the player (scrolling up): positive, one notch
  assert.deepEqual(run(ev("wheel", 70, 70, { wheel: 120 })), [
    `wheel b ${(120 << 16).toString(16)}`,
  ]);
  // several notches in one message: one call with the whole amount
  assert.deepEqual(run(ev("wheel", 70, 70, { wheel: -360 })), [
    `wheel b ${((360 << 16) | 0x100).toString(16)}`,
  ]);
  assert.deepEqual(run(ev("wheel", 70, 70, { wheel: 240 })), [
    `wheel b ${(240 << 16).toString(16)}`,
  ]);
  assert.deepEqual(run(ev("wheel", 70, 70, { wheel: 0 })), []); // no wheel
  assert.deepEqual(run(ev("wheel", 10, 10, { wheel: 120 })), []); // "a" has no wheel callback
});

test("moves overtaken by later moves are dropped; other events keep their order", () => {
  const { run, ev, m } = setup();
  m.WindowAddHotspot("w", "a", 0, 0, 50, 50, "over", "", "down", "", "up", "", 0, 1);
  const out = run(
    ev("move", 1, 1),
    ev("move", 2, 2),
    ev("move", 3, 3),
    ev("down", 4, 4),
    ev("move", 5, 5),
    ev("up", 5, 5),
    ev("move", 6, 6),
    ev("move", 70, 70),
  );
  assert.deepEqual(out, [
    "over a 0", // the third move only
    "down a 10",
    "up a 10", // the move between down and up was not overtaken by a move
    "over a 0",
    "over b 0", // "a" was re-added without a cancel-mouse-over callback
  ]);
});

test("a callback that fails: reported by the script host, the mouse goes on; the window can be deleted after", () => {
  const { run, ev, m, outcomes, setDuring } = setup();
  outcomes.set("over", { kind: "error", message: "boom", traceback: null });
  let inUse = -1;
  setDuring((name) => {
    if (name === "over") inUse = m.WindowDelete("w");
  });
  assert.deepEqual(run(ev("move", 10, 10)), ["over a 0"]);
  assert.equal(inUse, E.eItemInUse); // m_bExecutingScript while it ran
  assert.deepEqual(run(ev("move", 70, 70)), ["cancelover a 0", "over b 0"]);
  assert.equal(m.WindowDelete("w"), E.eOK);
});

test("stopped and disabled: the plugin is disabled by the core, and its hotspots go quiet", () => {
  const { run, ev, outcomes, plugins, setDuring } = setup();
  outcomes.set("down", { kind: "stopped", disable: true });
  setDuring((name) => {
    if (name === "down") plugins.set("p1", "disabled"); // what the core does
  });
  run(ev("move", 10, 10));
  assert.deepEqual(run(ev("down", 10, 10)), ["cancelover a 0", "down a 10"]);
  assert.deepEqual(run(ev("up", 10, 10)), []);
});

test("the module died: no more callbacks for that event", () => {
  const { run, ev, outcomes } = setup();
  run(ev("move", 10, 10));
  outcomes.set("cancelover", { kind: "died", description: "gone" });
  assert.deepEqual(run(ev("down", 10, 10)), ["cancelover a 0"]);
});

test("missing functions and absent plugins are passed over", () => {
  const { run, ev, functions, plugins } = setup();
  functions.delete("over");
  assert.deepEqual(run(ev("move", 10, 10)), []);
  plugins.delete("p1");
  assert.deepEqual(run(ev("down", 10, 10)), []);
});

test("the world's own callbacks are looked up when the hotspot is added", () => {
  const { run, ev, m, mouse, functions, setPlugin } = setup("");
  setPlugin("");
  m.WindowDeleteAllHotspots("w");
  functions.delete("over");
  m.WindowAddHotspot("w", "h", 0, 0, 0, 0, "over", "", "down");
  mouse.rememberWorldCallbacks("w", "h", ["mouseOver", "mouseDown"]);
  functions.add("over"); // defined later: still not called
  assert.deepEqual(run(ev("move", 1, 1)), []);
  assert.deepEqual(run(ev("down", 1, 1)), ["down h 10"]);
});

test("a hotspot added under the mouse is moused over at once, inside the call", () => {
  const { run, ev, m, mouse, calls } = setup();
  run(ev("move", 95, 5)); // over the window, no hotspot
  calls.length = 0;
  m.WindowAddHotspot("w", "c", 90, 0, 100, 10, "over");
  mouse.hotspotAdded("w", "c");
  assert.deepEqual(calls, ["over c 0"]);
  assert.equal(m.WindowInfo("w", 19), "c");
});

test("re-creating a window keeps its hotspots only with flag 0x10 (0x08 is ignore-mouse)", () => {
  const { m } = setup();
  m.WindowCreate("w", 0, 0, 100, 100, 12, 0x08, 0);
  assert.equal(m.WindowHotspotList("w"), null);
  m.WindowAddHotspot("w", "k", 0, 0, 1, 1);
  m.WindowCreate("w", 0, 0, 100, 100, 12, 0x10, 0);
  assert.deepEqual(m.WindowHotspotList("w"), ["k"]);
});

test("a pointer message for an ignore-mouse or underneath surface with nothing behind it runs nothing", () => {
  const { run, ev, m, pub } = setup();
  const cb = ["over", "cancelover", "down", "canceldown", "up"] as const;
  // top left, away from "w"
  m.WindowCreate("quiet", 0, 0, 50, 50, 4, 8, 0);
  m.WindowShow("quiet", true);
  m.WindowAddHotspot("quiet", "q", 0, 0, 0, 0, ...cb, "", 1, 0);
  m.WindowCreate("under", 0, 0, 50, 50, 6, 1, 0);
  m.WindowShow("under", true);
  m.WindowAddHotspot("under", "u", 0, 0, 0, 0, ...cb, "", 1, 0);
  pub.flush();
  for (const name of ["quiet", "under"]) {
    const surface = pub.surfaceOf(name)!;
    assert.deepEqual(
      run(
        ev("move", 5, 5, { surface }),
        ev("down", 5, 5, { surface }),
        ev("up", 5, 5, { surface }),
        ev("wheel", 5, 5, { surface, wheel: 120 }),
      ),
      [],
      name,
    );
  }
  // Without the flags the same windows take the pointer.
  m.WindowPosition("quiet", 0, 0, 4, 0);
  pub.flush();
  assert.deepEqual(run(ev("move", 5, 5, { surface: pub.surfaceOf("quiet")! })), ["over q 0"]);
});

/** A second window "v", 100 x 100 at (300, 250), behind "w" where they
 * overlap. Its hotspot "hv" is its left half. Returns its surface. */
function addV(t: ReturnType<typeof setup>): number {
  const cb = ["over", "cancelover", "down", "canceldown", "up"] as const;
  t.m.WindowCreate("v", 300, 250, 100, 100, 0, 2, 0);
  t.m.WindowShow("v", true);
  t.m.WindowAddHotspot("v", "hv", 0, 0, 50, 100, ...cb, "", 1, 0);
  t.pub.flush();
  return t.pub.surfaceOf("v")!;
}

test("a callback cannot delete its window after a nested callback on that window ends", () => {
  const t = setup();
  const { run, ev, m, mouse } = t;
  const v = addV(t);
  run(ev("move", 10, 10, { surface: v }));
  let deleted = -1;
  t.setDuring((name) => {
    if (name !== "cancelover" || deleted !== -1) return;
    // Hiding "w" puts "v" under the pointer, and the new hotspot is under it.
    m.WindowShow("w", false);
    m.WindowAddHotspot("v", "hv2", 50, 0, 100, 50, "over");
    mouse.hotspotAdded("v", "hv2");
    deleted = m.WindowDelete("v");
  });
  // From "v" alone to where "w" covers "v".
  assert.deepEqual(run(ev("move", 10, 10)), ["cancelover hv 0", "over hv2 0", "over a 0"]);
  assert.equal(deleted, E.eItemInUse);
  assert.equal(m.WindowDelete("v"), E.eOK);
});

test("the window under the pointer cannot be deleted by another window's callback", () => {
  const t = setup();
  const { run, ev, m } = t;
  const v = addV(t);
  const codes: number[] = [];
  const deleteW = (when: string) =>
    t.setDuring((name) => {
      if (name === when) codes.push(m.WindowDelete("w"));
    });
  // A move from "v" to "w". The mouse-over of "w" still runs.
  run(ev("move", 10, 10, { surface: v }));
  deleteW("cancelover");
  assert.deepEqual(run(ev("move", 70, 70)), ["cancelover hv 0", "over b 0"]);
  // A button down in "v", released over "w".
  deleteW("");
  run(ev("move", 10, 10, { surface: v }), ev("down", 10, 10, { surface: v }));
  deleteW("canceldown");
  assert.deepEqual(run(ev("up", 70, 70)), ["canceldown hv 10", "over b 0"]);
  assert.deepEqual(codes, [E.eItemInUse, E.eItemInUse]);
  assert.equal(m.WindowDelete("w"), E.eOK);
});

test("OnPluginMouseMoved cannot delete the window under the pointer", () => {
  const t = setup();
  const { run, ev, m } = t;
  addV(t);
  const codes: number[] = [];
  t.setMoved((name) => {
    if (name === "w") codes.push(m.WindowDelete("w"), m.WindowDelete("v"));
  });
  assert.deepEqual(run(ev("move", 70, 70)), ["over b 0"]);
  // "v" is not under the pointer and runs no callback, so it goes.
  assert.deepEqual(codes, [E.eItemInUse, E.eOK]);
  assert.equal(m.WindowDelete("w"), E.eOK);
});

test("deleting the hovered or pressed hotspot clears it from the window", () => {
  const { run, ev, m, mouse, calls } = setup();
  run(ev("move", 10, 10));
  assert.equal(m.WindowInfo("w", 19), "a");
  assert.equal(m.WindowDeleteHotspot("w", "a"), E.eOK);
  assert.equal(m.WindowInfo("w", 19), "");
  // Added again under the pointer, it is moused over.
  calls.length = 0;
  m.WindowAddHotspot("w", "a", 0, 0, 50, 50, "over");
  mouse.hotspotAdded("w", "a");
  assert.deepEqual(calls, ["over a 0"]);
  run(ev("down", 10, 10));
  assert.equal(m.WindowInfo("w", 20), "a");
  assert.equal(m.WindowDeleteHotspot("w", "a"), E.eOK);
  assert.equal(m.WindowInfo("w", 20), "");
});
