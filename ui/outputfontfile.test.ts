// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { test } from "node:test";
import { ANSWER_WINDOW } from "../protocol/ask.ts";
import { PROTOCOL_VERSION } from "../protocol/envelope.ts";
import type { FontFileAnswer, FontFileMessage } from "../protocol/fonts.ts";
import type { PageState } from "../protocol/startup.ts";
import { STOP_SIGNAL } from "../protocol/stop.ts";
import { PageCore } from "./core.ts";
import { FakeEnv } from "./fakes.test.ts";
import type { OutputFont } from "./outputfont.ts";
import { OutputFontFiles } from "./outputfontfile.ts";
import { asciiBytes } from "./text.ts";

const V = PROTOCOL_VERSION;
const font = (name: string, weight = 0): OutputFont => ({
  name,
  points: 10,
  weight,
  pixelOffset: 0,
  lineSpacing: 0,
});
const answer = (family: string, bold: boolean, a: FontFileAnswer): FontFileMessage => ({
  version: V,
  kind: "fontFile",
  family: asciiBytes(family),
  bold,
  italic: false,
  answer: a,
});

test("asked for only when the browser lacks the font, two styles at most, each once", () => {
  const f = new OutputFontFiles();
  assert.deepEqual(f.wants(null, false), []);
  assert.deepEqual(f.wants(font(""), false), []);
  assert.deepEqual(f.wants(font("Wide"), true), []);
  assert.deepEqual(f.wants(font("Wide"), false), [
    { bold: false, italic: false },
    { bold: true, italic: false },
  ]);
  assert.deepEqual(f.wants(font("WIDE"), false), []);
  // A bold world font is drawn bold: one style.
  assert.deepEqual(f.wants(font("Heavy", 700), false), [{ bold: true, italic: false }]);
  f.reset();
  assert.equal(f.wants(font("Wide"), false).length, 2);
});

test("a file is kept for the browser under the world's font name; the log names it", () => {
  const f = new OutputFontFiles();
  const data = new Uint8Array([1, 2, 3]);
  const step = f.received(
    answer("wide", false, {
      kind: "file",
      path: asciiBytes("C:\\Windows\\Fonts\\wide.ttf"),
      data,
      format: "truetype",
    }),
    font("Wide"),
  );
  assert.deepEqual(step.register, {
    family: "Wide",
    weight: "400",
    data,
    path: "C:\\Windows\\Fonts\\wide.ttf",
  });
  assert.match(step.log ?? "", /using the font file C:\\Windows\\Fonts\\wide\.ttf from your files/);
  assert.equal(f.take().length, 1);
  assert.equal(f.take().length, 0);
  // An answer for a font no longer drawn is dropped.
  const late = f.received(answer("Other", false, { kind: "none" }), font("Wide"));
  assert.deepEqual(late, { register: null, log: null });
});

test("a bitmap font: one line saying a browser cannot draw it as text, nothing registered", () => {
  const f = new OutputFontFiles();
  const plain = f.received(
    answer("FixedSys", false, {
      kind: "bitmap",
      path: asciiBytes("C:\\Windows\\Fonts\\vgafix.fon"),
    }),
    font("FixedSys"),
  );
  assert.equal(plain.register, null);
  assert.match(
    plain.log ?? "",
    /is a bitmap font \(C:\\Windows\\Fonts\\vgafix\.fon\), which a browser cannot draw as text/,
  );
  // The bold face's answer adds no second line.
  const bold = f.received(
    answer("FixedSys", true, { kind: "bitmap", path: asciiBytes("x.fon") }),
    font("FixedSys"),
  );
  assert.deepEqual(bold, { register: null, log: null });
  const none = f.received(answer("Nothing", false, { kind: "none" }), font("Nothing"));
  assert.match(none.log ?? "", /does not have it/);
});

function started() {
  const env = new FakeEnv();
  const core = new PageCore(env);
  const page = (columns: number): PageState => ({
    output: { width: 800, height: 600, columns, rows: 35 },
    font: { family: "Wide", size: 13, charWidth: 800 / columns, lineHeight: 17 },
    focused: true,
    colourScheme: "dark",
    devicePixelRatio: 1,
  });
  core.start(
    { crossOriginIsolated: true, privateFileSystem: true, workers: true },
    {
      stopSignal: new SharedArrayBuffer(STOP_SIGNAL.BYTES),
      answerWindow: new SharedArrayBuffer(ANSWER_WINDOW.BYTES),
    },
    page(100),
    "http://127.0.0.1:8400/ui/",
  );
  env.take();
  return { env, core, page };
}

test("the page asks the engine, registers what comes, and a late-loading font changes the columns once", () => {
  const { env, core, page } = started();
  core.receive({
    version: V,
    kind: "effect",
    effect: {
      effect: "outputFont",
      name: asciiBytes("Wide"),
      points: 10,
      weight: 0,
      pixelOffset: 0,
      lineSpacing: 0,
    },
  });
  core.outputFontMeasured(false);
  core.outputFontMeasured(false);
  // One question at a time: the plain face first.
  const asked = env.take().filter((m) => m.kind === "fontWanted");
  assert.deepEqual(
    asked.map((m) => m.kind === "fontWanted" && [m.bold, m.italic]),
    [[false, false]],
  );
  env.parts.length = 0;
  core.receive(
    answer("Wide", false, {
      kind: "file",
      path: asciiBytes("C:\\Windows\\Fonts\\wide.ttf"),
      data: new Uint8Array(8),
      format: "truetype",
    }),
  );
  assert.ok(env.parts.includes("font"));
  assert.equal(core.fontFiles.take().length, 1);
  // The answer came: the bold face is asked for next, and nothing after its answer.
  const next = env.take().filter((m) => m.kind === "fontWanted");
  assert.deepEqual(
    next.map((m) => m.kind === "fontWanted" && m.bold),
    [true],
  );
  core.receive(answer("Wide", true, { kind: "none" }));
  assert.deepEqual(
    env.take().filter((m) => m.kind === "fontWanted"),
    [],
  );
  assert.ok(core.view.log.some((l) => /using the font file/.test(l.text)));
  // Measured before the font loaded (the fallback), then again each time the
  // browser reports fonts loaded: only the change is reported.
  core.updatePageState(page(100));
  core.updatePageState(page(61));
  core.updatePageState(page(61));
  core.updatePageState(page(61));
  const states = env.take().filter((m) => m.kind === "pageState");
  assert.deepEqual(
    states.map((m) => m.kind === "pageState" && m.page.output.columns),
    [61],
  );
});
