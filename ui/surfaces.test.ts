// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Surfaces: layer order, placement, the hotspot under the pointer for the
// cursor and tooltip, moves thinned to one per frame, and dragging.

import assert from "node:assert/strict";
import { test } from "node:test";
import { PROTOCOL_VERSION } from "../protocol/envelope.ts";
import type { Hotspot, Layer, Placement, PointerMessage } from "../protocol/surface.ts";
import { RecordingSurfaces } from "./fakes.test.ts";
import {
  cursorFor,
  notchesOf,
  PointerLooks,
  PointerTracker,
  SurfaceModel,
  WHEEL_DELTA,
} from "./surfaces.ts";
import { asciiBytes } from "./text.ts";

const b = asciiBytes;
const NO_KEYS = { shift: false, ctrl: false, alt: false };

function place(
  left: number,
  top: number,
  width: number,
  height: number,
  fit: Placement["fit"] = "none",
) {
  return { left, top, width, height, fit };
}

function setup() {
  const model = new SurfaceModel();
  const sink = new RecordingSurfaces();
  const create = (surface: number, placement: Placement, layer: Layer, w = 100, h = 50) => {
    model.apply(
      {
        op: "create",
        surface,
        name: b(`s${surface}`),
        width: w,
        height: h,
        placement,
        layer,
      },
      sink,
    );
    model.apply({ op: "show", surface }, sink);
  };
  return { model, sink, create };
}

const hotspot = (
  id: string,
  left: number,
  top: number,
  right: number,
  bottom: number,
  cursor = 1,
): Hotspot => ({
  id: b(id),
  left,
  top,
  right,
  bottom,
  cursor,
  tooltip: b(`tip ${id}`),
});

test("surfaces are stacked by layer, then order, then number; a layer change restacks", () => {
  const { model, sink, create } = setup();
  create(1, place(0, 0, 100, 50), { underneath: false, order: 5 });
  create(2, place(0, 0, 100, 50), { underneath: false, order: 1 });
  create(3, place(0, 0, 100, 50), { underneath: true, order: 0 });
  const z = (s: number) => [sink.items.get(s)?.underneath, sink.items.get(s)?.z];
  assert.deepEqual(
    [z(3), z(2), z(1)],
    [
      [true, 1],
      [false, 1],
      [false, 2],
    ],
  );
  model.apply({ op: "layer", surface: 2, layer: { underneath: false, order: 9 } }, sink);
  assert.deepEqual(
    [z(1), z(2)],
    [
      [false, 1],
      [false, 2],
    ],
  );
  assert.deepEqual(
    model.stacking().map((s) => s.surface),
    [3, 1, 2],
  );
});

test("placement, moves, hiding and deleting reach the sink", () => {
  const { model, sink, create } = setup();
  create(1, place(10, 20, 100, 50), { underneath: false, order: 0 });
  assert.deepEqual(sink.items.get(1)?.placement, place(10, 20, 100, 50));
  model.apply({ op: "move", surface: 1, placement: place(30, 40, 100, 50) }, sink);
  assert.deepEqual(sink.items.get(1)?.placement, place(30, 40, 100, 50));
  model.apply({ op: "hide", surface: 1 }, sink);
  assert.equal(sink.items.get(1)?.visible, false);
  assert.equal(model.hit(35, 45), null, "a hidden surface is not hit");
  model.apply({ op: "delete", surface: 1 }, sink);
  assert.equal(sink.items.has(1), false);
  model.apply({ op: "show", surface: 1 }, sink); // a change for a deleted surface is ignored
});

test("the front-most visible surface is hit, with the point in its own pixels", () => {
  const { model, create } = setup();
  create(1, place(0, 0, 200, 100), { underneath: false, order: 0 }, 200, 100);
  create(2, place(50, 20, 100, 50), { underneath: false, order: 1 });
  assert.deepEqual(model.hit(60, 30), { surface: 2, x: 10, y: 10 });
  assert.deepEqual(model.hit(10, 10), { surface: 1, x: 10, y: 10 });
  assert.equal(model.hit(300, 10), null);
});

test("a surface drawn underneath the text, or one that ignores the mouse, is never hit", () => {
  const { model, create } = setup();
  create(1, place(0, 0, 400, 300), { underneath: true, order: 0 }, 400, 300);
  create(2, place(0, 0, 100, 50), { underneath: false, order: 0, ignoreMouse: true });
  create(3, place(300, 0, 100, 50), { underneath: false, order: 0 });
  assert.equal(model.hit(10, 10), null, "the text is over the underneath window");
  assert.equal(model.hit(150, 150), null);
  assert.deepEqual(model.hit(310, 10), { surface: 3, x: 10, y: 10 }, "one on top still wins");
  const sent: PointerMessage[] = [];
  const tracker = new PointerTracker(model, (m) => sent.push(m));
  // the wheel is the output's own: not taken, nothing sent
  assert.equal(tracker.wheel(150, 150, 100, "pixel", NO_KEYS), false);
  assert.equal(tracker.wheel(10, 10, 3, "line", NO_KEYS), false);
  // a press is not captured, so the browser's own text selection works
  assert.equal(tracker.down(150, 150, "left", false, NO_KEYS), null);
  assert.equal(tracker.captured, null);
  assert.equal(tracker.down(10, 10, "left", false, NO_KEYS), null);
  tracker.up(150, 150, "left", NO_KEYS);
  assert.equal(tracker.move(150, 150, NO_KEYS, "utf-8").surface, null);
  assert.equal(tracker.move(20, 20, NO_KEYS, "utf-8").cursor, "", "no cursor of its own");
  tracker.frame();
  assert.deepEqual(sent, []);
  assert.equal(tracker.wheel(310, 10, 100, "pixel", NO_KEYS), true);
  assert.equal(tracker.down(310, 10, "left", false, NO_KEYS), 3);
});

test("stretched and tiled surfaces map the point back to the picture", () => {
  const { model, create } = setup();
  create(1, place(0, 0, 200, 100, "stretch"), { underneath: false, order: 0 }, 100, 50);
  assert.deepEqual(model.hit(150, 50), { surface: 1, x: 75, y: 25 });
  create(2, place(300, 0, 200, 100, "tile"), { underneath: false, order: 1 }, 30, 40);
  // tiled: reported from the origin without folding into one tile
  assert.deepEqual(model.hit(365, 90), { surface: 2, x: 65, y: 90 });
});

test("the hotspot under the pointer sets the cursor and tooltip at once", () => {
  const { model, sink, create } = setup();
  create(1, place(100, 100, 100, 50), { underneath: false, order: 0 });
  model.apply(
    {
      op: "pixels",
      surface: 1,
      width: 100,
      height: 50,
      rgba: new Uint8Array(100 * 50 * 4),
      hotspots: [hotspot("a", 0, 0, 50, 50, 1), hotspot("b", 40, 0, 100, 50, 11)],
    },
    sink,
  );
  const tracker = new PointerTracker(model, () => {});
  assert.deepEqual(tracker.move(110, 110, NO_KEYS, "utf-8"), {
    surface: 1,
    cursor: "pointer",
    tooltip: "tip a",
  });
  assert.deepEqual(
    tracker.move(145, 110, NO_KEYS, "utf-8").cursor,
    "pointer",
    "where two hotspots overlap, the first in the list",
  );
  assert.equal(tracker.move(185, 110, NO_KEYS, "utf-8").cursor, "not-allowed");
  assert.deepEqual(tracker.move(10, 10, NO_KEYS, "utf-8"), {
    surface: null,
    cursor: "",
    tooltip: "",
  });
  assert.equal(model.hotspotAt(1, 50, 0)?.id.length, 1);
  assert.equal(model.hotspotAt(1, 100, 0), null, "right is exclusive");
  assert.equal(cursorFor(-1), "none");
  assert.equal(cursorFor(12), "help");
  assert.equal(cursorFor(99), "default");
});

test("moves are thinned to the latest one per frame; other events send a waiting move first", () => {
  const { model, create } = setup();
  create(1, place(0, 0, 100, 50), { underneath: false, order: 0 });
  const sent: PointerMessage[] = [];
  const tracker = new PointerTracker(model, (m) => sent.push(m));
  for (let x = 1; x <= 10; x++) tracker.move(x, 5, NO_KEYS, "utf-8");
  assert.equal(sent.length, 0);
  tracker.frame();
  assert.deepEqual(
    sent.map((m) => [m.event, m.x, m.y]),
    [["move", 10, 5]],
  );
  tracker.frame();
  assert.equal(sent.length, 1, "nothing new to send");
  tracker.move(20, 5, NO_KEYS, "utf-8");
  tracker.down(21, 5, "left", false, { shift: true, ctrl: false, alt: false });
  assert.deepEqual(
    sent.slice(1).map((m) => [m.event, m.x, m.button, m.shift]),
    [
      ["move", 20, null, false],
      ["down", 21, "left", true],
    ],
  );
  assert.deepEqual(sent[2], {
    version: PROTOCOL_VERSION,
    kind: "pointer",
    surface: 1,
    event: "down",
    x: 21,
    y: 5,
    button: "left",
    double: false,
    shift: true,
    ctrl: false,
    alt: false,
    wheel: 0,
  });
});

test("a drag keeps reporting to its surface until release, wherever the pointer goes", () => {
  const { model, create } = setup();
  create(1, place(100, 100, 100, 50), { underneath: false, order: 0 });
  create(2, place(300, 100, 100, 50), { underneath: false, order: 0 });
  const sent: PointerMessage[] = [];
  const tracker = new PointerTracker(model, (m) => sent.push(m));
  tracker.down(110, 110, "left", false, NO_KEYS);
  tracker.move(320, 120, NO_KEYS, "utf-8"); // over surface 2
  tracker.frame();
  tracker.move(50, 50, NO_KEYS, "utf-8"); // over nothing
  tracker.leave(NO_KEYS); // left the output area: the drag goes on
  tracker.frame();
  tracker.up(60, 60, "left", NO_KEYS);
  assert.deepEqual(
    sent.map((m) => [m.event, m.surface, m.x, m.y]),
    [
      ["down", 1, 10, 10],
      ["move", 1, 220, 20],
      ["move", 1, -50, -50],
      ["up", 1, -40, -40],
      ["leave", 1, -1, -1],
    ],
  );
  assert.equal(tracker.captured, null);
});

test("moving from one surface to another, or off, sends leave; the wheel goes to the surface under it", () => {
  const { model, create } = setup();
  create(1, place(0, 0, 100, 50), { underneath: false, order: 0 });
  create(2, place(200, 0, 100, 50), { underneath: false, order: 0 });
  const sent: PointerMessage[] = [];
  const tracker = new PointerTracker(model, (m) => sent.push(m));
  tracker.move(10, 10, NO_KEYS, "utf-8");
  tracker.move(210, 10, NO_KEYS, "utf-8");
  tracker.frame();
  assert.equal(tracker.wheel(220, 10, 100, "pixel", NO_KEYS), true);
  assert.equal(tracker.wheel(150, 10, 100, "pixel", NO_KEYS), false);
  tracker.leave(NO_KEYS);
  assert.deepEqual(
    sent.map((m) => [m.event, m.surface, m.wheel]),
    [
      ["move", 1, 0],
      ["leave", 1, 0],
      ["move", 2, 0],
      ["wheel", 2, -120],
      ["leave", 2, 0],
    ],
  );
});

test("a tiled surface reports hits and hotspots in the coordinates of the whole area", () => {
  const { model, sink, create } = setup();
  create(1, place(0, 0, 800, 600, "tile"), { underneath: false, order: 0 }, 30, 40);
  model.apply(
    {
      op: "pixels",
      surface: 1,
      width: 30,
      height: 40,
      rgba: new Uint8Array(30 * 40 * 4),
      hotspots: [hotspot("far", 500, 300, 520, 320, 11)],
    },
    sink,
  );
  const sent: PointerMessage[] = [];
  const tracker = new PointerTracker(model, (m) => sent.push(m));
  assert.deepEqual(model.hit(510, 310), { surface: 1, x: 510, y: 310 });
  assert.equal(tracker.move(510, 310, NO_KEYS, "utf-8").cursor, "not-allowed");
  assert.equal(tracker.move(10, 10, NO_KEYS, "utf-8").cursor, "default", "not the folded spot");
  tracker.down(510, 310, "left", false, NO_KEYS);
  assert.deepEqual(
    sent.map((m) => [m.event, m.x, m.y]),
    [
      ["move", 10, 10],
      ["down", 510, 310],
    ],
  );
});

test("where hotspots overlap the first in the list wins, whatever the cursors", () => {
  const { model, sink, create } = setup();
  create(1, place(0, 0, 100, 50), { underneath: false, order: 0 });
  model.apply(
    {
      op: "pixels",
      surface: 1,
      width: 100,
      height: 50,
      rgba: new Uint8Array(100 * 50 * 4),
      hotspots: [
        hotspot("a", 0, 0, 60, 50),
        hotspot("b", 40, 0, 100, 50),
        hotspot("c", 0, 0, 100, 50),
      ],
    },
    sink,
  );
  assert.equal(new TextDecoder().decode(model.hotspotAt(1, 50, 10)?.id), "a");
  assert.equal(new TextDecoder().decode(model.hotspotAt(1, 80, 10)?.id), "b");
});

test("browser wheel deltas become notches in each delta mode", () => {
  assert.equal(notchesOf(100, "pixel"), 1);
  assert.equal(notchesOf(3, "line"), 1);
  assert.equal(notchesOf(-1, "page"), -1);
  assert.equal(notchesOf(-50, "pixel"), -0.5);
});

function wheelSetup() {
  const { model, create } = setup();
  create(1, place(0, 0, 100, 50), { underneath: false, order: 0 });
  create(2, place(200, 0, 100, 50), { underneath: false, order: 0 });
  const sent: PointerMessage[] = [];
  const tracker = new PointerTracker(model, (m) => sent.push(m));
  const wheels = () => sent.filter((m) => m.event === "wheel").map((m) => m.wheel);
  return { tracker, wheels };
}

test("one notch of a mouse wheel is 120 in each delta mode, negative towards the player", () => {
  const { tracker, wheels } = wheelSetup();
  tracker.wheel(10, 10, 100, "pixel", NO_KEYS); // scrolling down
  tracker.wheel(10, 10, -100, "pixel", NO_KEYS); // scrolling up
  tracker.wheel(10, 10, 3, "line", NO_KEYS);
  tracker.wheel(10, 10, -3, "line", NO_KEYS);
  tracker.wheel(10, 10, 1, "page", NO_KEYS);
  tracker.wheel(10, 10, -1, "page", NO_KEYS);
  assert.deepEqual(wheels(), [-WHEEL_DELTA, WHEEL_DELTA, -120, 120, -120, 120]);
});

test("a fast wheel sends one message per notch, and a trackpad's small deltas add up", () => {
  const { tracker, wheels } = wheelSetup();
  tracker.wheel(10, 10, 250, "pixel", NO_KEYS); // 2.5 notches: 2 now, half left
  assert.deepEqual(wheels(), [-120, -120]);
  assert.equal(tracker.wheel(10, 10, 30, "pixel", NO_KEYS), true, "taken, though nothing sent");
  assert.deepEqual(wheels(), [-120, -120]);
  tracker.wheel(10, 10, 20, "pixel", NO_KEYS); // 0.5 + 0.3 + 0.2 = 1 notch
  assert.deepEqual(wheels(), [-120, -120, -120]);
  for (let i = 0; i < 9; i++) tracker.wheel(10, 10, 10, "pixel", NO_KEYS);
  assert.deepEqual(wheels(), [-120, -120, -120], "0.9 of a notch so far");
  tracker.wheel(10, 10, 10, "pixel", NO_KEYS);
  assert.deepEqual(wheels(), [-120, -120, -120, -120], "nothing lost");
  for (let i = 0; i < 3; i++) tracker.wheel(10, 10, 1, "line", NO_KEYS); // 3 events of a third
  assert.deepEqual(wheels(), [-120, -120, -120, -120, -120]);
});

test("the unfinished notch is dropped when the direction or the surface changes", () => {
  const { tracker, wheels } = wheelSetup();
  tracker.wheel(10, 10, 60, "pixel", NO_KEYS);
  tracker.wheel(10, 10, -60, "pixel", NO_KEYS); // other way: starts again, not cancelled to 0
  tracker.wheel(10, 10, -60, "pixel", NO_KEYS);
  assert.deepEqual(wheels(), [120]);
  tracker.wheel(210, 10, -60, "pixel", NO_KEYS); // another surface
  tracker.wheel(10, 10, -50, "pixel", NO_KEYS); // back: 0.5 only, the 0.2 is gone
  assert.deepEqual(wheels(), [120]);
});

test("browsers' wheel events: one notch each as Chromium, Firefox and a trackpad give them", () => {
  // Chromium: a notch is deltaY 100 in pixels
  let w = wheelSetup();
  w.tracker.wheel(10, 10, 100, "pixel", NO_KEYS);
  w.tracker.wheel(10, 10, 200, "pixel", NO_KEYS); // a fast spin, two notches in one event
  assert.deepEqual(w.wheels(), [-120, -120, -120]);
  // Firefox, asked for the mode first: a notch is deltaY 3 in lines; up is negative
  w = wheelSetup();
  w.tracker.wheel(10, 10, 3, "line", NO_KEYS);
  w.tracker.wheel(10, 10, -6, "line", NO_KEYS);
  assert.deepEqual(w.wheels(), [-120, 120, 120]);
  // a trackpad (Firefox, Safari, Chromium alike): many small pixel deltas, fractions kept
  w = wheelSetup();
  for (let i = 0; i < 40; i++) w.tracker.wheel(10, 10, 2.5, "pixel", NO_KEYS);
  assert.deepEqual(w.wheels(), [-120], "40 x 2.5 pixels is one notch");
  for (let i = 0; i < 7; i++) w.tracker.wheel(10, 10, 0.5, "pixel", NO_KEYS);
  assert.deepEqual(w.wheels(), [-120]);
  // a system set to scroll a page at a time
  w = wheelSetup();
  w.tracker.wheel(10, 10, 1, "page", NO_KEYS);
  assert.deepEqual(w.wheels(), [-120]);
});

/** Surface 1 at (100, 100), 100 x 50, with the given hotspots. */
function withHotspots(...hotspots: Hotspot[]) {
  const t = setup();
  t.create(1, place(100, 100, 100, 50), { underneath: false, order: 0 });
  const pixels = (...list: Hotspot[]) =>
    t.model.apply(
      {
        op: "pixels",
        surface: 1,
        width: 100,
        height: 50,
        rgba: new Uint8Array(100 * 50 * 4),
        hotspots: list,
      },
      t.sink,
    );
  pixels(...hotspots);
  return { ...t, pixels, tracker: new PointerTracker(t.model, () => {}) };
}

test("a refresh finds what is under a pointer that did not move", () => {
  const { model, sink, pixels, tracker } = withHotspots(hotspot("a", 0, 0, 50, 50, 1));
  assert.equal(tracker.refresh("utf-8"), null, "before the pointer moves");
  tracker.move(110, 110, NO_KEYS, "utf-8");
  // The hotspot is replaced with another cursor and tooltip.
  pixels({ ...hotspot("a", 0, 0, 50, 50, 11), tooltip: b("new tip") });
  assert.deepEqual(tracker.refresh("utf-8"), {
    x: 110,
    y: 110,
    hover: { surface: 1, cursor: "not-allowed", tooltip: "new tip" },
  });
  // The hotspot is deleted.
  pixels();
  assert.deepEqual(tracker.refresh("utf-8")?.hover, {
    surface: 1,
    cursor: "default",
    tooltip: "",
  });
  // A hotspot comes back, then the surface is hidden, shown and deleted.
  pixels(hotspot("b", 0, 0, 50, 50, 2));
  assert.equal(tracker.refresh("utf-8")?.hover.cursor, "text");
  model.apply({ op: "hide", surface: 1 }, sink);
  const none = { surface: null, cursor: "", tooltip: "" };
  assert.deepEqual(tracker.refresh("utf-8")?.hover, none);
  model.apply({ op: "show", surface: 1 }, sink);
  assert.equal(tracker.refresh("utf-8")?.hover.cursor, "text");
  model.apply({ op: "delete", surface: 1 }, sink);
  assert.deepEqual(tracker.refresh("utf-8")?.hover, none);
});

test("a surface moved under the pointer is found by a refresh", () => {
  const { model, sink, tracker } = withHotspots(hotspot("a", 0, 0, 50, 50, 1));
  tracker.move(20, 20, NO_KEYS, "utf-8");
  assert.equal(tracker.refresh("utf-8")?.hover.surface, null);
  model.apply({ op: "move", surface: 1, placement: place(0, 0, 100, 50) }, sink);
  assert.deepEqual(tracker.refresh("utf-8")?.hover, {
    surface: 1,
    cursor: "pointer",
    tooltip: "tip a",
  });
});

test("there is nothing to refresh after the pointer leaves the output area", () => {
  const { pixels, tracker } = withHotspots(hotspot("a", 0, 0, 50, 50, 1));
  tracker.move(110, 110, NO_KEYS, "utf-8");
  tracker.leave(NO_KEYS);
  pixels(hotspot("a", 0, 0, 50, 50, 11));
  assert.equal(tracker.refresh("utf-8"), null);
});

test("during a drag a refresh reads the captured surface, as a move does", () => {
  const { pixels, tracker } = withHotspots(hotspot("a", 0, 0, 50, 50, 1));
  tracker.down(110, 110, "left", false, NO_KEYS);
  // Outside the surface, at (-10, -10) in its pixels.
  const moved = tracker.move(90, 90, NO_KEYS, "utf-8");
  assert.deepEqual(moved, { surface: 1, cursor: "default", tooltip: "" });
  pixels(hotspot("a", -20, -20, 50, 50, 11));
  assert.deepEqual(tracker.refresh("utf-8")?.hover, {
    surface: 1,
    cursor: "not-allowed",
    tooltip: "tip a",
  });
  assert.deepEqual(tracker.move(90, 90, NO_KEYS, "utf-8"), tracker.refresh("utf-8")?.hover);
});

test("the cursor and tooltip shown, and a script's cursor kept through a refresh", () => {
  const looks = new PointerLooks();
  const over = { surface: 1, cursor: "pointer", tooltip: "tip" };
  const at = { x: 110, y: 110, hover: over };
  assert.deepEqual(looks.moved(at, false), {
    cursor: "pointer",
    tooltip: { text: "tip", left: 124, top: 128 },
  });
  looks.setCursor("wait");
  // A refresh, or a move with a button held, keeps the script's cursor.
  const gone = { x: 110, y: 110, hover: { surface: 1, cursor: "default", tooltip: "" } };
  assert.deepEqual(looks.refreshed(gone), { cursor: null, tooltip: null });
  assert.deepEqual(looks.refreshed(gone), { cursor: null, tooltip: null });
  assert.deepEqual(looks.moved(gone, true), { cursor: null, tooltip: null });
  // A move with no button held ends it.
  assert.deepEqual(looks.moved(gone, false), { cursor: "default", tooltip: null });
  assert.deepEqual(looks.refreshed(at).cursor, "pointer");
  // The empty string is no cursor of the script's own.
  looks.setCursor("");
  assert.equal(looks.refreshed(at).cursor, "pointer");
});
