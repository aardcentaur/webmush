// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The miniwindow world functions from Lua: the real module, the real
// world-function binding (engine/script) with the miniwindow registry
// (engine/miniwin/registry.ts), every function called at least once with
// its return code; argument errors as MUSHclient gives them; the calling
// plugin recorded; a hotspot callback run in the plugin's own state;
// WindowMenu's request and answers; Repaint and BufferedRepaint sending at
// once, and BufferedRepaint's and SetBufferedRepaintPaused's arguments.
//
// It sits directly in engine/ because it needs both engine/script and
// engine/miniwin, which only files here may import together.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { MiniwinAskResult, MiniwinScripts } from "./api/miniwin.ts";
import type { ScriptOutcome } from "./api/script.ts";
import type { LuaValue, VmState } from "./api/vm.ts";
import type { MenuAsk } from "../protocol/ask.ts";
import type { SurfaceChange } from "../protocol/surface.ts";
import { BoxGlyphSource } from "./miniwin/glyphs.ts";
import { encodePng } from "./miniwin/images.ts";
import { MINIWIN_FUNCTIONS } from "./miniwin/registry.ts";
import { MiniwinSession } from "./miniwin/session.ts";
import { bindWorldFunctions } from "./script/binding.ts";
import { WORLD_SIGNATURES } from "./script/world-table.ts";
import { loadVmHost } from "./vm-host/host.ts";

const b = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);
const t = (u: Uint8Array): string => String.fromCharCode(...u);

async function world() {
  const host = await loadVmHost();
  const states = new Map<string, VmState>();
  const queue: (() => void)[] = [];
  const changes: SurfaceChange[] = [];
  const asks: { request: MenuAsk; plugin: string }[] = [];
  const answers: MiniwinAskResult[] = [];
  const files = new Map<string, Uint8Array>();
  const scripts: MiniwinScripts = {
    submit: (run) => queue.push(run),
    plugin: (id) => (id === "" || states.has(id) ? "enabled" : "absent"),
    has: () => true,
    call(plugin, name, args): ScriptOutcome {
      const s = states.get(plugin === "" ? "world" : plugin)!;
      const r = host.call(s, b(name), args);
      if (r.kind === "ok") return { kind: "ok", values: r.values };
      if (r.kind === "error") return { kind: "error", message: t(r.message), traceback: null };
      if (r.kind === "missing") return { kind: "missing" };
      return { kind: "stopped", disable: false };
    },
  };
  let end: () => void = () => undefined;
  const clock = { ms: 1_000_000 };
  const session = new MiniwinSession({
    page: { surface: (c) => changes.push(c), effect: () => undefined },
    tasks: {
      onTaskEnd(l) {
        end = l;
        return () => undefined;
      },
    },
    scripts,
    asker: {
      ask(request, plugin) {
        asks.push({ request, plugin });
        return answers.shift() ?? { status: "cancelled" };
      },
    },
    files: {
      read: (p) => files.get(p) ?? null,
      write: (p, bytes) => (files.set(p, bytes.slice()), 0),
    },
    decodeImage: (image, swapAlpha) => host.decodeImage(image, swapAlpha),
    blendScaled: (blend) => host.blendScaled(blend),
    blendPixels: (...args) => host.blendPixels(...args),
    glyphs: new BoxGlyphSource(),
    worldOwner: "world",
    now: () => clock.ms,
  });
  session.setOutputArea({ width: 800, height: 600, columns: 100, rows: 40 });
  bindWorldFunctions(host, { registries: [session.registry], log: () => undefined });
  for (const owner of ["world", "plug1"]) states.set(owner, host.createState(owner));
  const run = (owner: string, src: string) => {
    const r = host.run(states.get(owner)!, b(src), b("=test"));
    return r;
  };
  const value = (owner: string, src: string): unknown => {
    const r = run(owner, src);
    if (r.kind !== "ok") assert.fail(`${r.kind}: ${"message" in r ? t(r.message) : ""}`);
    const v = r.values[0] as LuaValue;
    return v instanceof Uint8Array ? t(v) : v;
  };
  return {
    host,
    session,
    run,
    value,
    queue,
    changes,
    asks,
    answers,
    files,
    endTask: () => end(),
    clock,
  };
}

test("every miniwindow function the registry names has a signature", () => {
  const known = new Set(WORLD_SIGNATURES.map((s) => s.name));
  for (const name of MINIWIN_FUNCTIONS) assert.ok(known.has(name), name);
  // and every Window* function MUSHclient has is in the registry
  const windowFns = WORLD_SIGNATURES.filter((s) => s.name.startsWith("Window")).map((s) => s.name);
  assert.deepEqual(
    windowFns.filter((n) => !MINIWIN_FUNCTIONS.includes(n)),
    [],
  );
});

test('WindowCreate("x") reports argument 8, as MUSHclient does', async () => {
  const w = await world();
  const r = w.run("world", `WindowCreate("x")`);
  assert.equal(r.kind, "error");
  assert.match(t((r as { message: Uint8Array }).message), /bad argument #8 to 'WindowCreate'/);
});

test("every function from Lua, with its return code", async () => {
  const w = await world();
  w.files.set("pic.png", encodePng(2, 2, Uint32Array.from([0xff, 0xff00, 0xff0000, 0])));
  w.answers.push({ status: "answered", value: 2 });
  const out = w.value(
    "world",
    `
    local r = {}
    local function put(k, v) r[#r + 1] = k .. "=" .. tostring(v) end
    local function list(t) return t and table.concat(t, ",") or "nil" end
    put("Create", WindowCreate("w", 0, 0, 40, 20, 12, 0, 0))
    put("CreateBad", WindowCreate("w", 0, 0, -1, 20, 12, 0, 0))
    put("Show", WindowShow("w", true))
    put("ShowNone", WindowShow("none", true))
    put("Position", WindowPosition("w", 0, 0, 12, 0))
    put("SetZOrder", WindowSetZOrder("w", 0))
    put("Resize", WindowResize("w", 50, 30, 0))
    put("Info3", WindowInfo("w", 3))
    put("Info23", WindowInfo("w", 23))
    put("InfoNone", WindowInfo("none", 3))
    put("List", list(WindowList()))
    put("SetPixel", WindowSetPixel("w", 1, 1, 0xFF))
    put("GetPixel", WindowGetPixel("w", 1, 1))
    put("RectOp", WindowRectOp("w", 2, 0, 0, 5, 5, 0xFFFFFF))
    put("RectOpBad", WindowRectOp("w", 99, 0, 0, 5, 5, 0))
    put("CircleOp", WindowCircleOp("w", 1, 0, 0, 10, 10, 0, 0, 1, 0xFF, 0))
    put("Line", WindowLine("w", 0, 0, 10, 10, 0xFF, 0, 1))
    put("LineBadPen", WindowLine("w", 0, 0, 10, 10, 0xFF, 7, 1))
    put("Arc", WindowArc("w", 0, 0, 10, 10, 0, 0, 10, 10, 0xFF, 0, 1))
    put("Bezier", WindowBezier("w", "0,0,1,1,2,2,3,3", 0xFF, 0, 1))
    put("BezierBad", WindowBezier("w", "0,0,1", 0xFF, 0, 1))
    put("Polygon", WindowPolygon("w", "0,0,5,0,5,5", 0xFF, 0, 1, 0xFF, 0, true, false))
    put("Gradient", WindowGradient("w", 0, 0, 10, 10, 0, 0xFFFFFF, 1))
    put("Filter", WindowFilter("w", 0, 0, 10, 10, 7, 10))
    put("Font", WindowFont("w", "f", "Arial", 10))
    put("FontInfo", WindowFontInfo("w", "f", 1) > 0)
    put("FontList", list(WindowFontList("w")))
    put("Text", WindowText("w", "f", "Hi", 0, 0, 0, 0, 0xFFFFFF) > 0)
    put("TextNoFont", WindowText("w", "nofont", "Hi", 0, 0, 0, 0, 0))
    put("TextWidth", WindowTextWidth("w", "f", "Hi") > 0)
    put("LoadImage", WindowLoadImage("w", "img", "pic.png"))
    put("LoadImageMissing", WindowLoadImage("w", "x", "nope.png"))
    put("LoadImageMemory", WindowLoadImageMemory("w", "mem", png))
    put("CreateImage", WindowCreateImage("w", "mono", 1, 2, 3, 4, 5, 6, 7, 8))
    put("ImageFromWindow", WindowImageFromWindow("w", "copy", "w"))
    put("ImageList", list(WindowImageList("w")))
    put("ImageInfo", WindowImageInfo("w", "img", 2))
    put("DrawImage", WindowDrawImage("w", "img", 0, 0, 0, 0, 1))
    put("DrawImageMissing", WindowDrawImage("w", "none", 0, 0, 0, 0, 1))
    put("ImageOp", WindowImageOp("w", 2, 0, 0, 8, 8, 0xFF, 0, 1, 0xFF, "mono"))
    put("TransformImage", WindowTransformImage("w", "img", 0, 0, 1, 1, 0, 0, 1))
    put("BlendImage", WindowBlendImage("w", "copy", 0, 0, 0, 0, 1, 0.5))
    put("MergeImageAlpha", WindowMergeImageAlpha("w", "copy", "copy", 0, 0, 0, 0, 0, 1))
    put("DrawImageAlpha", WindowDrawImageAlpha("w", "img", 0, 0, 0, 0))
    put("GetImageAlpha", WindowGetImageAlpha("w", "img", 0, 0, 0, 0))
    put("AddHotspot", WindowAddHotspot("w", "h", 0, 0, 10, 10, "", "", "", "", "", "tip", 1, 0))
    put("AddHotspotBadLabel", WindowAddHotspot("w", "h2", 0, 0, 10, 10, "1bad"))
    put("HotspotInfo", WindowHotspotInfo("w", "h", 10))
    put("HotspotList", list(WindowHotspotList("w")))
    put("MoveHotspot", WindowMoveHotspot("w", "h", 1, 1, 5, 5))
    put("HotspotTooltip", WindowHotspotTooltip("w", "h", "new"))
    put("DragHandler", WindowDragHandler("w", "h", "dragmove", "dragrelease", 0))
    put("ScrollwheelHandler", WindowScrollwheelHandler("w", "h", "wheel"))
    put("DragHandlerNone", WindowDragHandler("w", "nope", "", "", 0))
    put("DeleteHotspot", WindowDeleteHotspot("w", "h"))
    put("DeleteHotspotAgain", WindowDeleteHotspot("w", "h"))
    put("DeleteAllHotspots", WindowDeleteAllHotspots("w"))
    put("Write", WindowWrite("w", "out.png"))
    put("WriteBad", WindowWrite("w", "out.gif"))
    put("BlendPixel", BlendPixel(0xFFFFFF, 0, 1, 1))
    put("FilterPixel", FilterPixel(0x101010, 7, 16))
    put("TextRectangle", TextRectangle(10, 10, -10, -10, 2, 0xFF, 1, 0, 1))
    put("TextRectangleBad", TextRectangle(0, 0, 0, 0, 0, 0, 0, 0, 13))
    put("Menu", WindowMenu("w", 5, 5, "!one|two"))
    put("MenuCancel", WindowMenu("w", 5, 5, "one"))
    put("MenuOutside", WindowMenu("w", 500, 5, "one"))
    Repaint()
    put("Delete", WindowDelete("w"))
    put("DeleteAgain", WindowDelete("w"))
    return table.concat(r, " ")
  `.replace(
      "png)",
      `"${[...encodePng(1, 1, Uint32Array.from([0xff]))].map((x) => `\\${x}`).join("")}")`,
    ),
  );
  assert.deepEqual(String(out).split(" "), [
    "Create=0",
    "CreateBad=30046",
    "Show=0",
    "ShowNone=30073",
    "Position=0",
    "SetZOrder=0",
    "Resize=0",
    "Info3=50",
    "Info23=",
    "InfoNone=nil",
    "List=w",
    "SetPixel=0",
    "GetPixel=255",
    "RectOp=0",
    "RectOpBad=30025",
    "CircleOp=0",
    "Line=0",
    "LineBadPen=30066",
    "Arc=0",
    "Bezier=0",
    "BezierBad=30069",
    "Polygon=0",
    "Gradient=0",
    "Filter=0",
    "Font=0",
    "FontInfo=true",
    "FontList=f",
    "Text=true",
    "TextNoFont=-2",
    "TextWidth=true",
    "LoadImage=0",
    "LoadImageMissing=30051",
    "LoadImageMemory=0",
    "CreateImage=0",
    "ImageFromWindow=0",
    "ImageList=copy,img,mem,mono",
    "ImageInfo=2",
    "DrawImage=0",
    "DrawImageMissing=30068",
    "ImageOp=0",
    "TransformImage=0",
    "BlendImage=0",
    "MergeImageAlpha=0",
    // a 24-bit image: eImageNotInstalled, as MUSHclient answers for no alpha
    "DrawImageAlpha=30068",
    "GetImageAlpha=30068",
    "AddHotspot=0",
    "AddHotspotBadLabel=30008",
    "HotspotInfo=tip",
    "HotspotList=h",
    "MoveHotspot=0",
    "HotspotTooltip=0",
    "DragHandler=0",
    "ScrollwheelHandler=0",
    "DragHandlerNone=30072",
    "DeleteHotspot=0",
    "DeleteHotspotAgain=30072",
    "DeleteAllHotspots=0",
    "Write=0",
    "WriteBad=30046",
    `BlendPixel=${0xffffff}`,
    `FilterPixel=${0x202020}`,
    "TextRectangle=0",
    "TextRectangleBad=30074",
    "Menu=2",
    "MenuCancel=",
    "MenuOutside=",
    "Delete=0",
    "DeleteAgain=30073",
  ]);
  assert.ok(w.files.get("out.png")!.length > 8);
  // WindowMenu's request: the surface, and the point plus where the window
  // was last drawn; nothing had been drawn yet in this task, so (0, 0), as
  // in MUSHclient, which reads the rectangle of the last paint
  assert.equal(w.asks.length, 2);
  const ask = w.asks[0]!;
  assert.equal(ask.plugin, "");
  assert.equal(ask.request.x, 5);
  assert.equal(ask.request.y, 5);
  assert.equal(ask.request.surface, 1);
  assert.deepEqual(
    ask.request.entries.map((e) => e.type === "item" && t(e.label)),
    ["one", "two"],
  );
  // the menu let the page see the window first; Repaint sent at once
  assert.deepEqual(
    w.changes.slice(0, 3).map((c) => c.op),
    ["create", "show", "pixels"],
  );
});

test("WindowDrawImageAlpha from Lua: the source rectangle, and coordinates no long can hold", async () => {
  const w = await world();
  // a 24-bit image, all red: taken only when the source rectangle is given
  w.files.set("pic.png", encodePng(2, 2, Uint32Array.from([0xff, 0xff, 0xff, 0xff])));
  const out = w.value(
    "world",
    `
    local r = {}
    local function put(k, v) r[#r + 1] = k .. "=" .. tostring(v) end
    WindowCreate("w", 0, 0, 4, 4, 12, 0, 0)
    WindowLoadImage("w", "img", "pic.png")
    put("ownSize", WindowDrawImageAlpha("w", "img", 0, 0, 0, 0, 1, 0, 0))
    put("nilBounds", WindowDrawImageAlpha("w", "img", 0, 0, 0, 0, 1, 0, 0, nil, nil))
    put("untouched", WindowGetPixel("w", 3, 3))
    put("rightOnly", WindowDrawImageAlpha("w", "img", 0, 0, 0, 0, 1, 0, 0, 2))
    put("bottomOnly", WindowDrawImageAlpha("w", "img", 0, 0, 0, 0, 1, 0, 0, nil, 2))
    put("scaled", WindowDrawImageAlpha("w", "img", 0, 0, 0, 0, 1, 0, 0, 2, 2))
    put("drawn", WindowGetPixel("w", 3, 3))
    put("outside", WindowDrawImageAlpha("w", "img", 0, 0, 0, 0, 1, 0, 0, 3, 2))
    put("boundNaN", WindowDrawImageAlpha("w", "img", 0, 0, 0, 0, 1, 0, 0, 0/0, 2))
    put("alphaNaN", WindowDrawImageAlpha("w", "img", 0/0, 0, 0, 0))
    put("alphaHuge", WindowDrawImageAlpha("w", "img", 0, 0, 0, 0, 1, math.huge))
    put("draw", WindowDrawImage("w", "img", 0, 0, 2^31, 0, 1))
    put("drawSource", WindowDrawImage("w", "img", 0, 0, 0, 0, 1, 0, 0, 0, -math.huge))
    put("blend", WindowBlendImage("w", "img", 0, 0/0, 0, 0, 1, 1))
    put("merge", WindowMergeImageAlpha("w", "img", "img", 0, 0, 0, -2^31 - 1, 0, 1))
    put("getAlpha", WindowGetImageAlpha("w", "img", 0, 0, 0, 0, 0, 0/0))
    put("noWindow", WindowDrawImage("none", "img", 0/0, 0, 0, 0, 1))
    put("edge", WindowDrawImage("w", "img", -2^31, 0, 2^31 - 1, 0, 1))
    return table.concat(r, " ")
    `,
  );
  assert.equal(
    out,
    "ownSize=30068 nilBounds=30068 untouched=0 rightOnly=30046 bottomOnly=30046 scaled=0 " +
      "drawn=255 outside=30046 boundNaN=30046 alphaNaN=30046 alphaHuge=30046 draw=30046 " +
      "drawSource=30046 blend=30046 merge=30046 getAlpha=30046 noWindow=30046 edge=0",
  );
  const r = w.run("world", `WindowDrawImageAlpha("w", "img", 0, 0, 0, 0, 1, 0, 0, {}, 2)`);
  assert.equal(r.kind, "error");
  assert.match(
    t((r as { message: Uint8Array }).message),
    /bad argument #10 to 'WindowDrawImageAlpha' \(number expected, got table\)/,
  );
});

test("a plugin's window and hotspots are the plugin's; its callback runs in its own state", async () => {
  const w = await world();
  w.value(
    "plug1",
    `
    clicked = "no"
    function onclick(flags, id) clicked = id .. ":" .. flags end
    WindowCreate("p", 0, 0, 20, 20, 4, 0, 0)
    WindowShow("p", true)
    return WindowAddHotspot("p", "spot", 0, 0, 0, 0, "", "", "onclick")
  `,
  );
  assert.equal(w.value("world", `return WindowInfo("p", 23)`), "plug1");
  // the world cannot add hotspots to the plugin's window
  assert.equal(w.value("world", `return WindowAddHotspot("p", "x", 0, 0, 1, 1)`), 30071);
  w.endTask();
  w.session.mouse.pointer({
    version: 1,
    kind: "pointer",
    surface: w.session.surfaces.surfaceOf("p")!,
    event: "down",
    x: 3,
    y: 3,
    button: "left",
    double: false,
    shift: true,
    ctrl: false,
    alt: false,
    wheel: 0,
  });
  assert.equal(w.queue.length, 1);
  w.queue.shift()!();
  assert.equal(w.value("plug1", `return clicked`), "spot:17");
});

test('WindowMenu without shared memory raises a Lua error; a stopped menu raises "stopped"', async () => {
  const w = await world();
  w.value("world", `WindowCreate("m", 0, 0, 10, 10, 12, 0, 0) WindowShow("m", true)`);
  w.endTask();
  // drawn centred: (800 - 10) / 2 = 395, (600 - 10) / 2 = 295
  w.answers.push({ status: "answered", value: 1 });
  assert.equal(w.value("world", `return WindowMenu("m", 1, 2, "~CBa|b")`), "a");
  const req = w.asks[0]!.request;
  assert.deepEqual(
    [req.x, req.y, req.align],
    [
      396,
      297,
      {
        horizontal: "centre",
        vertical: "bottom",
      },
    ],
  );
  w.answers.push({ status: "unavailable", message: "dialogs need shared memory" });
  const r = w.run("world", `return WindowMenu("m", 1, 1, "a|b")`);
  assert.equal(r.kind, "error");
  assert.match(t((r as { message: Uint8Array }).message), /dialogs need shared memory/);
  // hidden: no menu, no request
  w.value("world", `WindowShow("m", false)`);
  assert.equal(w.value("world", `return WindowMenu("m", 1, 1, "a|b")`), "");
  assert.equal(w.asks.length, 2);
  // The player stopped the script instead of choosing: the call ends in an
  // error, and no world function runs again in that run. (Last here: this
  // harness enters Lua without the script host, which is what clears the
  // stopping mark when the next run starts.)
  w.value("world", `WindowShow("m", true)`);
  w.endTask();
  w.answers.push({ status: "stopped" });
  const stopped = w.run("world", `return WindowMenu("m", 1, 1, "a|b")`);
  assert.equal(stopped.kind, "error");
  assert.match(t((stopped as { message: Uint8Array }).message), /stopped/);
  assert.equal(w.asks.length, 3);
});

/** Two windows "A" and "B" at the top left, both 50 x 50, and a pointer
 * move to (5, 5). "A" is in front unless `bInFront`. */
async function twoWindows(bInFront: boolean) {
  const w = await world();
  w.value(
    "world",
    `
    results = {}
    function rec(v) results[#results + 1] = v end
    WindowCreate("A", 0, 0, 50, 50, 0, 2, 0)
    WindowCreate("B", 0, 0, 50, 50, 0, 2, 0)
    WindowSetZOrder(${bInFront ? `"B"` : `"A"`}, 1)
    WindowShow("A", true)
    WindowShow("B", true)
  `,
  );
  w.endTask();
  w.session.mouse.pointer({
    version: 1,
    kind: "pointer",
    surface: w.session.surfaces.surfaceOf(bInFront ? "B" : "A")!,
    event: "move",
    x: 5,
    y: 5,
    button: null,
    double: false,
    shift: false,
    ctrl: false,
    alt: false,
    wheel: 0,
  });
  w.queue.shift()!();
  const results = () => w.value("world", `return table.concat(results, ",")`) as string;
  return { ...w, results };
}

test("WindowAddHotspot refuses a nested add on the same window and allows one on another window", async () => {
  const w = await twoWindows(false);
  w.value(
    "world",
    `
    function overA(flags, id)
      rec("overA " .. id .. " " .. flags)
      rec(WindowAddHotspot("A", "x", 40, 40, 50, 50))
      WindowShow("A", false)
      rec(WindowAddHotspot("B", "hb", 0, 0, 50, 50, "overB"))
    end
    function overB(flags, id)
      rec("overB " .. id .. " " .. flags)
      rec(WindowAddHotspot("B", "y", 40, 40, 50, 50))
      rec(WindowAddHotspot("A", "z", 40, 40, 50, 50))
    end
    rec(WindowAddHotspot("A", "h", 0, 0, 50, 50, "overA"))
  `,
  );
  // The add on "B" runs its own replay, which moves over "B" now that "A" is hidden.
  assert.equal(w.results(), "overA h 0,30063,overB hb 0,30063,30063,0,0");
  // Both marks are released.
  assert.equal(w.value("world", `return WindowAddHotspot("A", "x", 40, 40, 50, 50)`), 0);
  assert.equal(w.value("world", `return WindowAddHotspot("B", "y", 40, 40, 50, 50)`), 0);
});

test("a hotspot that calls back on every move cannot make WindowAddHotspot recurse without end", async () => {
  const w = await twoWindows(false);
  w.value(
    "world",
    `
    function overA(flags, id)
      rec("overA " .. flags)
      rec(WindowAddHotspot("B", "hb", 0, 0, 50, 50))
    end
    rec(WindowAddHotspot("A", "ha", 0, 0, 50, 50, "overA", "", "", "", "", "", 0, 1))
  `,
  );
  // The add on "B" replays the move, which is over "A" again. The second add
  // on "B" is refused because the first has not finished.
  assert.equal(w.results(), "overA 0,overA 128,30063,0,0");
});

test("the WindowAddHotspot mark is released after a callback error", async () => {
  const w = await twoWindows(false);
  w.value(
    "world",
    `
    function overA(flags, id) error("boom") end
    rec(WindowAddHotspot("A", "h", 0, 0, 50, 50, "overA"))
  `,
  );
  assert.equal(w.results(), "0");
  assert.equal(w.value("world", `return WindowAddHotspot("A", "x", 40, 40, 50, 50)`), 0);
});

test("a window deleted and created again during WindowAddHotspot does not keep its mark", async () => {
  const w = await twoWindows(true);
  w.value(
    "world",
    `
    armed = false
    function overB(flags, id)
      if not armed then return end
      armed = false
      rec(WindowDelete("A"))
      WindowCreate("A", 0, 0, 50, 50, 0, 2, 0)
      rec(WindowAddHotspot("A", "hn", 0, 0, 50, 50))
    end
    WindowAddHotspot("B", "hb", 0, 0, 50, 50, "overB", "", "", "", "", "", 0, 1)
    armed = true
    rec(WindowAddHotspot("A", "ha", 0, 0, 50, 50))
  `,
  );
  // The add on "A" replays the move, which is over "B" in front.
  assert.equal(w.results(), "0,0,0");
  assert.equal(w.value("world", `return WindowAddHotspot("A", "x", 40, 40, 50, 50)`), 0);
});

/** One line of Lua that calls `call` and gives its error or how many values it returned. */
const outcome = (call: string): string =>
  `(function () local r local ok, e = pcall (function () r = select ("#", ${call}) end) if ok then return r end return e end) ()`;

/** What each call of `calls` gives, by `outcome`. */
function outcomes(w: Awaited<ReturnType<typeof world>>, calls: readonly string[]): unknown[] {
  return calls.map((call) => w.value("world", `return ${outcome(call)}`));
}

test("BufferedRepaint takes an optional number, 0.1 by default, and returns nothing", async () => {
  const w = await world();
  assert.deepEqual(
    outcomes(w, [
      "BufferedRepaint ()",
      "BufferedRepaint (nil)",
      "BufferedRepaint (0)",
      "BufferedRepaint (2.5)",
      'BufferedRepaint ("0.25")',
      "world.BufferedRepaint (1)",
    ]),
    [0, 0, 0, 0, 0, 0],
  );
  const signature = WORLD_SIGNATURES.find((g) => g.name === "BufferedRepaint");
  assert.deepEqual(signature?.args, [{ kind: "optional number", default: 0.1 }]);
});

test("BufferedRepaint refuses what is not a finite nonnegative number", async () => {
  const w = await world();
  const range =
    "bad argument #1 to 'BufferedRepaint' (min_interval must be a finite nonnegative number)";
  const type = (got: string) =>
    `bad argument #1 to 'BufferedRepaint' (number expected, got ${got})`;
  assert.deepEqual(
    outcomes(w, [
      "BufferedRepaint (-1)",
      'BufferedRepaint ("-2")',
      "BufferedRepaint (0/0)",
      "BufferedRepaint (math.huge)",
      "BufferedRepaint (-math.huge)",
      'BufferedRepaint ("x")',
      "BufferedRepaint (true)",
      "BufferedRepaint ({})",
    ]),
    [range, range, range, range, range, type("string"), type("boolean"), type("table")].map(
      (m) => `test:1: ${m}`,
    ),
  );
});

test("SetBufferedRepaintPaused takes an optional boolean and returns nothing", async () => {
  const w = await world();
  const type = (got: string) =>
    `test:1: bad argument #1 to 'SetBufferedRepaintPaused' (number expected, got ${got})`;
  assert.deepEqual(
    outcomes(w, [
      "SetBufferedRepaintPaused ()",
      "SetBufferedRepaintPaused (nil)",
      "SetBufferedRepaintPaused (true)",
      "SetBufferedRepaintPaused (false)",
      "SetBufferedRepaintPaused (0)",
      'SetBufferedRepaintPaused ("1")',
      'SetBufferedRepaintPaused ("x")',
      "SetBufferedRepaintPaused ({})",
    ]),
    [0, 0, 0, 0, 0, 0, type("string"), type("table")],
  );
  const signature = WORLD_SIGNATURES.find((g) => g.name === "SetBufferedRepaintPaused");
  assert.deepEqual(signature?.args, [{ kind: "optional boolean", default: false }]);
});

test("BufferedRepaint from Lua sends in the middle of a script, as Repaint does", async () => {
  const w = await world();
  w.value("world", `WindowCreate ("w", 0, 0, 4, 4, 12, 0, 0) WindowShow ("w", true)`);
  w.endTask();
  const sent = (src: string): string[] => {
    w.changes.length = 0;
    w.value("world", src);
    return w.changes.map((c) => c.op);
  };
  w.clock.ms += 100;
  assert.deepEqual(sent(`WindowSetPixel ("w", 0, 0, 1) BufferedRepaint ()`), ["pixels"]);
  assert.deepEqual(sent(`WindowSetPixel ("w", 0, 0, 2) BufferedRepaint ()`), []);
  assert.deepEqual(sent(`Repaint ()`), ["pixels"]);
  w.clock.ms += 500;
  assert.deepEqual(
    sent(`WindowSetPixel ("w", 0, 0, 3) SetBufferedRepaintPaused (true) BufferedRepaint ()`),
    [],
  );
  assert.deepEqual(sent(`SetBufferedRepaintPaused (false)`), ["pixels"]);
});
