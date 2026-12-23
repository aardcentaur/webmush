// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Update traces: what reaches the page, and when. One pixels message per
// changed visible window per task, none for a hidden window until it is
// shown, at once on a flush in the middle of a task (Repaint), state changes
// in order, transparency, hotspots with the pixels, the text rectangle.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { MiniwinPage } from "../api/miniwin.ts";
import type { SurfaceChange } from "../../protocol/surface.ts";
import { Miniwindows } from "./engine.ts";
import { SurfacePublisher } from "./surfaces.ts";

function setup() {
  const trace: string[] = [];
  const changes: SurfaceChange[] = [];
  const effects: unknown[] = [];
  const page: MiniwinPage = {
    surface(c) {
      changes.push(c);
      trace.push(`${c.op} ${c.surface}`);
    },
    effect(e) {
      effects.push(e);
      trace.push("textRectangle");
    },
  };
  let end: (() => void) | null = null;
  const clock = { ms: 1_000_000 };
  const m = new Miniwindows();
  const pub = new SurfacePublisher(
    m,
    page,
    {
      onTaskEnd(l) {
        end = l;
        return () => (end = null);
      },
    },
    () => clock.ms,
  );
  pub.setOutputArea({ width: 800, height: 600, columns: 100, rows: 40 });
  const task = (run: () => void): string[] => {
    trace.length = 0;
    run();
    end?.();
    return [...trace];
  };
  return { m, pub, task, changes, effects, trace, clock };
}

test("a hidden window sends no pixels until it is shown; then once", () => {
  const { m, task } = setup();
  assert.deepEqual(
    task(() => {
      m.WindowCreate("w", 0, 0, 10, 10, 12, 0, 0);
      m.WindowRectOp("w", 2, 0, 0, 5, 5, 0xff);
    }),
    ["create 1", "textRectangle"],
  );
  assert.deepEqual(
    task(() => m.WindowRectOp("w", 2, 0, 0, 3, 3, 0xff00)),
    [],
  );
  // placed when first shown (a hidden window is not laid out)
  assert.deepEqual(
    task(() => m.WindowShow("w", true)),
    ["move 1", "show 1", "pixels 1"],
  );
  assert.deepEqual(
    task(() => undefined),
    [],
  );
});

test("many calls in one task: one pixels message", () => {
  const { m, task, changes } = setup();
  task(() => {
    m.WindowCreate("w", 0, 0, 4, 2, 12, 0, 0);
    m.WindowShow("w", true);
  });
  changes.length = 0;
  const t = task(() => {
    for (let i = 0; i < 5; i++) m.WindowSetPixel("w", i % 4, 0, 0x0000ff);
  });
  assert.deepEqual(t, ["pixels 1"]);
  const p = changes[0] as Extract<SurfaceChange, { op: "pixels" }>;
  assert.equal(p.width, 4);
  assert.deepEqual([...p.rgba.subarray(0, 4)], [255, 0, 0, 255]);
});

test("a flush in the middle of a task sends at once; the end of the task sends only what came after", () => {
  const { m, pub, task, trace } = setup();
  task(() => {
    m.WindowCreate("w", 0, 0, 4, 2, 12, 0, 0);
    m.WindowShow("w", true);
  });
  const t = task(() => {
    m.WindowSetPixel("w", 0, 0, 1);
    pub.flush(); // Repaint
    assert.deepEqual(trace, ["pixels 1"]);
    m.WindowSetPixel("w", 1, 0, 1);
  });
  assert.deepEqual(t, ["pixels 1", "pixels 1"]);
  assert.deepEqual(
    task(() => pub.flush()),
    [],
  );
});

test("state changes in order: create, size, move, layer, show/hide, pixels, delete", () => {
  const { m, task } = setup();
  task(() => {
    m.WindowCreate("a", 0, 0, 10, 10, 4, 0, 0);
    m.WindowShow("a", true);
  });
  assert.deepEqual(
    task(() => m.WindowResize("a", 20, 10, 0)),
    [
      "size 1",
      "move 1", // the placement's width
      "pixels 1",
    ],
  );
  assert.deepEqual(
    task(() => m.WindowPosition("a", 0, 0, 8, 0)),
    ["move 1"],
  );
  // a window that sorts before it: it gets order 1, "a" moves to 2 (windows
  // are visited in creation order)
  assert.deepEqual(
    task(() => m.WindowCreate("0", 0, 0, 1, 1, 12, 0, 0)),
    ["layer 1", "create 2"],
  );
  assert.deepEqual(
    task(() => m.WindowSetZOrder("a", -5)),
    ["layer 1", "layer 2"],
  );
  assert.deepEqual(
    task(() => m.WindowShow("a", false)),
    ["hide 1"],
  );
  // deleted and made again in one task: a new surface (with z-order 0 again,
  // so "0" goes back to the front of the order)
  assert.deepEqual(
    task(() => {
      m.WindowDelete("a");
      m.WindowCreate("a", 0, 0, 5, 5, 4, 0, 0);
      m.WindowShow("a", true);
    }),
    ["delete 1", "layer 2", "create 3", "show 3", "pixels 3"],
  );
});

test("placement and layer as sent; a changed output area moves windows and re-sends the text rectangle", () => {
  const { m, pub, task, changes } = setup();
  task(() => {
    m.WindowCreate("w", 0, 0, 100, 50, 8, 1, 0);
    m.WindowShow("w", true);
  });
  const create = changes.find((c) => c.op === "create")!;
  assert.deepEqual(create.op === "create" && create.layer, { underneath: true, order: 1 });
  changes.length = 0;
  const t = task(() => pub.setOutputArea({ width: 1000, height: 700, columns: 120, rows: 45 }));
  assert.deepEqual(t, ["move 1", "textRectangle"]);
  const mv = changes[0]!;
  assert.deepEqual(mv.op === "move" && mv.placement, {
    left: 900,
    top: 650,
    width: 100,
    height: 50,
    fit: "none",
  });
});

test("a window without room is hidden on the page until there is room", () => {
  const { m, pub, task } = setup();
  task(() => {
    for (const n of ["a", "b"]) {
      m.WindowCreate(n, 0, 0, 500, 20, 5, 0, 0);
      m.WindowShow(n, true);
    }
  });
  assert.equal(m.WindowInfo("b", 6), true);
  const t = task(() => pub.setOutputArea({ width: 1200, height: 600, columns: 1, rows: 1 }));
  assert.ok(t.includes("show 2") && t.includes("pixels 2"), t.join());
});

test("transparent windows: the background colour has alpha 0 (not when tiled)", () => {
  const { m, task, changes } = setup();
  task(() => {
    m.WindowCreate("t", 0, 0, 2, 1, 12, 4, 0x00ff00);
    m.WindowSetPixel("t", 1, 0, 0x0000ff);
    m.WindowShow("t", true);
    m.WindowCreate("tile", 0, 0, 1, 1, 13, 4, 0x00ff00);
    m.WindowShow("tile", true);
  });
  const px = changes.filter((c) => c.op === "pixels") as Extract<SurfaceChange, { op: "pixels" }>[];
  assert.deepEqual([...px[0]!.rgba], [0, 255, 0, 0, 255, 0, 0, 255]);
  assert.deepEqual([...px[1]!.rgba], [0, 255, 0, 255]);
});

test("a transparent window hides the color its background number draws", () => {
  const { m, task, changes } = setup();
  task(() => {
    // Palette entry 9 is 0xf0caa6.
    m.WindowCreate("palette", 0, 0, 2, 1, 12, 4, 0x01000009);
    m.WindowSetPixel("palette", 1, 0, 0x000009);
    m.WindowShow("palette", true);
    m.WindowCreate("negative", 0, 0, 2, 1, 12, 4, -1);
    m.WindowSetPixel("negative", 1, 0, 0xffffff);
    m.WindowShow("negative", true);
  });
  const px = changes.filter((c) => c.op === "pixels") as Extract<SurfaceChange, { op: "pixels" }>[];
  assert.deepEqual([...px[0]!.rgba], [0xa6, 0xca, 0xf0, 0, 9, 0, 0, 255]);
  assert.deepEqual([...px[1]!.rgba], [0, 0, 0, 0, 255, 255, 255, 255]);
});

test("hotspots go with the pixels, in id order; a hotspot change sends pixels again", () => {
  const { m, task, changes } = setup();
  task(() => {
    m.WindowCreate("w", 0, 0, 10, 10, 12, 0, 0);
    m.WindowShow("w", true);
  });
  changes.length = 0;
  assert.deepEqual(
    task(() => {
      m.WindowAddHotspot("w", "b", 0, 0, 0, 0, "", "", "", "", "", "tip", 1, 0);
      m.WindowAddHotspot("w", "a", 1, 2, 3, 4);
    }),
    ["pixels 1"],
  );
  const p = changes[0] as Extract<SurfaceChange, { op: "pixels" }>;
  assert.deepEqual(
    p.hotspots.map((h) => [String.fromCharCode(...h.id), h.left, h.top, h.right, h.bottom]),
    [
      ["a", 1, 2, 3, 4],
      ["b", 0, 0, 10, 10],
    ],
  );
  assert.equal(String.fromCharCode(...p.hotspots[1]!.tooltip), "tip");
});

test("the text rectangle: resolved, with its border settings", () => {
  const { pub, task, effects } = setup();
  task(() => undefined);
  effects.length = 0;
  task(() =>
    pub.setTextRectangle({
      left: 10,
      top: 20,
      right: -30,
      bottom: -40,
      borderOffset: 2,
      borderColour: 0x123456,
      borderWidth: 3,
      outsideFillColour: 0xff,
      outsideFillStyle: 0,
    }),
  );
  assert.deepEqual(effects, [
    {
      effect: "textRectangle",
      left: 10,
      top: 20,
      right: 770,
      bottom: 560,
      borderOffset: 2,
      borderColour: 0x123456,
      borderWidth: 3,
      outsideFillColour: 0xff,
      outsideFillStyle: 0,
    },
  ]);
});

test("ignoreMouse in the layer: only for the ignore-mouse flag, and re-sent when the flags change", () => {
  const { m, task, changes } = setup();
  task(() => {
    m.WindowCreate("quiet", 0, 0, 10, 10, 4, 8, 0);
    m.WindowCreate("loud", 0, 0, 10, 10, 4, 0, 0);
    m.WindowShow("quiet", true);
    m.WindowShow("loud", true);
  });
  const created = changes.flatMap((c) => (c.op === "create" ? [c] : []));
  assert.deepEqual(
    created.map((c) => c.layer),
    [
      { underneath: false, order: 2, ignoreMouse: true },
      { underneath: false, order: 1 },
    ],
  );
  assert.equal("ignoreMouse" in created[1]!.layer, false);
  // WindowCreate again on the same window with other flags: the same surface, a new layer.
  changes.length = 0;
  assert.deepEqual(
    task(() => m.WindowCreate("quiet", 0, 0, 10, 10, 4, 0, 0)),
    [
      "layer 1",
      "hide 1", // made again, it is not shown until WindowShow
    ],
  );
  assert.deepEqual(changes[0], { op: "layer", surface: 1, layer: { underneath: false, order: 2 } });
  changes.length = 0;
  assert.deepEqual(
    task(() => m.WindowCreate("loud", 0, 0, 10, 10, 4, 9, 0)),
    ["layer 2", "hide 2"],
  );
  assert.deepEqual(changes[0], {
    op: "layer",
    surface: 2,
    layer: { underneath: true, order: 1, ignoreMouse: true },
  });
  // WindowPosition changes the flags too.
  changes.length = 0;
  assert.deepEqual(
    task(() => m.WindowPosition("loud", 0, 0, 4, 0)),
    ["layer 2"],
  );
  assert.deepEqual(changes[0], { op: "layer", surface: 2, layer: { underneath: false, order: 1 } });
});

test("a window with a side of 0 reaches the page with that size and no pixels", () => {
  const { m, task, changes } = setup();
  task(() => {
    m.WindowCreate("w", 0, 0, 0, 5, 12, 2, 0xff);
    m.WindowSetPixel("w", 0, 0, 0xffffff);
    m.WindowShow("w", true);
  });
  for (const c of changes) {
    if (c.op !== "create" && c.op !== "pixels") continue;
    assert.deepEqual([c.width, c.height], [0, 5]);
    if (c.op === "pixels") assert.equal(c.rgba.length, 0);
  }
  assert.ok(changes.some((c) => c.op === "pixels"));
});

/** A shown window whose pixels were just sent, and a way to draw in it. */
function shown() {
  const s = setup();
  s.task(() => {
    s.m.WindowCreate("w", 0, 0, 4, 2, 12, 0, 0);
    s.m.WindowShow("w", true);
  });
  let colour = 0;
  /** Draws, runs `ask`, and says how many pictures that sent. */
  const sent = (ask: () => void): number => {
    s.m.WindowSetPixel("w", 0, 0, ++colour);
    const before = s.trace.length;
    ask();
    return s.trace.length - before;
  };
  return { ...s, sent };
}

test("BufferedRepaint sends at once when its interval has passed since surfaces were sent", () => {
  const { pub, clock, task, sent } = shown();
  const t = task(() => {
    clock.ms += 99;
    assert.equal(
      sent(() => pub.requestRepaint(0.1)),
      0,
    );
    clock.ms += 1;
    assert.equal(
      sent(() => pub.requestRepaint(0.1)),
      1,
    );
    // the time runs from that send, then from a Repaint
    assert.equal(
      sent(() => pub.requestRepaint(0.1)),
      0,
    );
    assert.equal(
      sent(() => pub.requestRepaint(0)),
      1,
    );
    clock.ms += 60;
    assert.equal(
      sent(() => pub.repaint()),
      1,
    );
    clock.ms += 60;
    assert.equal(
      sent(() => pub.requestRepaint(0.1)),
      0,
    );
  });
  assert.equal(t.length, 4, "the end of the task sends what was left");
  // and from the end of a task that sent something
  clock.ms += 60;
  task(() =>
    assert.equal(
      sent(() => pub.requestRepaint(0.1)),
      0,
    ),
  );
  clock.ms += 60;
  task(() => undefined); // sends nothing
  clock.ms += 60;
  task(() =>
    assert.equal(
      sent(() => pub.requestRepaint(0.1)),
      1,
    ),
  );
});

test("BufferedRepaint: the smallest interval asked for counts until a repaint or the task's end", () => {
  const { pub, clock, task, sent } = shown();
  task(() => {
    assert.equal(
      sent(() => pub.requestRepaint(0.1)),
      0,
    );
    clock.ms += 200;
    assert.equal(
      sent(() => pub.requestRepaint(5)),
      1,
    );
    clock.ms += 200;
    assert.equal(
      sent(() => pub.requestRepaint(5)),
      0,
    );
    assert.equal(
      sent(() => pub.repaint()),
      1,
    );
    assert.equal(
      sent(() => pub.requestRepaint(0.1)),
      0,
    );
  });
  clock.ms += 200;
  task(() =>
    assert.equal(
      sent(() => pub.requestRepaint(5)),
      0,
    ),
  );
});

test("a paused BufferedRepaint sends when the pause ends, if its interval has passed", () => {
  const { pub, clock, task, sent } = shown();
  clock.ms += 1000;
  task(() => {
    pub.pauseRepaints(true);
    assert.equal(
      sent(() => pub.requestRepaint(0.1)),
      0,
    );
    assert.equal(
      sent(() => pub.pauseRepaints(false)),
      1,
    );
    // no request, so nothing to send
    clock.ms += 1000;
    pub.pauseRepaints(true);
    assert.equal(
      sent(() => pub.pauseRepaints(false)),
      0,
    );
    // the interval has not passed
    pub.repaint();
    pub.pauseRepaints(true);
    pub.requestRepaint(0.1);
    assert.equal(
      sent(() => pub.pauseRepaints(false)),
      0,
    );
    // Repaint sends while paused, and answers the request
    pub.pauseRepaints(true);
    pub.requestRepaint(0.1);
    assert.equal(
      sent(() => pub.repaint()),
      1,
    );
    clock.ms += 1000;
    assert.equal(
      sent(() => pub.pauseRepaints(false)),
      0,
    );
  });
  // a pause does not hold back the end of the task, and the request is kept past it
  const t = task(() => {
    pub.pauseRepaints(true);
    assert.equal(
      sent(() => pub.requestRepaint(0.1)),
      0,
    );
  });
  assert.deepEqual(t, ["pixels 1"]);
  clock.ms += 1000;
  task(() =>
    assert.equal(
      sent(() => pub.pauseRepaints(false)),
      1,
    ),
  );
});
