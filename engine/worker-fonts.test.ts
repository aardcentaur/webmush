// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The output font as the page is told it (SetOutputFont and the options),
// and the font files the page may be given for it.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Storage } from "./api/storage.ts";
import type { WorldContext, WorldRegistry } from "./api/world.ts";
import { FONT_FILE_LIMIT } from "../protocol/fonts.ts";
import { buildFnt, buildFon, tinyFixedFon } from "./miniwin/fon-build.test.ts";
import { createOutputFontRegistry, type ScriptOutputFont } from "./script/functions/output-font.ts";
import { bytes, text } from "./script/bytes.ts";
import { startStorage } from "./storage/start.ts";
import { buildTtf } from "./miniwin/ttf-build.test.ts";
import {
  facesOf,
  findFontFile,
  fontFamilies,
  type FontSource,
  pitchesOf,
  sameFamily,
  watchAddFont,
  watchFontOptions,
  WorldFonts,
} from "./worker-fonts.ts";

async function store(files: Record<string, Uint8Array>): Promise<Storage> {
  const started = await startStorage({ backend: "memory", bundle: [] });
  if (started.kind !== "started") throw new Error("no store");
  const s = started.storage;
  for (const [path, data] of Object.entries(files)) {
    const folder = path.slice(0, path.lastIndexOf("\\"));
    let at = "";
    for (const part of folder.split("\\")) {
      at = at === "" ? part : `${at}\\${part}`;
      if (at.length > 2) s.mkdir(at);
    }
    const r = s.writeFile(path, data);
    if (r !== undefined) throw new Error(`could not write ${path}: ${r.message}`);
  }
  return s;
}

/** The fallback of a world that has no other font. */
const same = (family: string): string => family;

const source = (path: string, data: Uint8Array | null): FontSource => ({ path, read: () => data });

test("a font file's own family name and style are read from its tables", () => {
  const [regular] = facesOf(buildTtf({ family: "WebMUSH Wide" }));
  assert.deepEqual(regular, {
    family: "WebMUSH Wide",
    bold: false,
    italic: false,
    kind: "truetype",
  });
  const [bold] = facesOf(buildTtf({ family: "WebMUSH Wide", style: "Bold" }));
  assert.deepEqual(bold, { family: "WebMUSH Wide", bold: true, italic: false, kind: "truetype" });
  const bitmap = facesOf(tinyFixedFon());
  assert.ok(
    bitmap.length > 0 && bitmap.every((f) => f.kind === "bitmap" && f.family === "Tiny Fixed"),
  );
  assert.deepEqual(facesOf(bytes("not a font at all")), []);
});

test("a font file with only Macintosh names is listed and found by its family", () => {
  const roman = (id: number, s: string) => ({
    platform: 1,
    encoding: 0,
    language: 0,
    id,
    bytes: [...bytes(s)],
  });
  const file = source(
    "C:\\Windows\\Fonts\\m.ttf",
    buildTtf({
      family: "unused",
      names: [roman(1, "Mac Mono"), roman(2, "Regular")],
      cmap: [0, 3],
      os2: false,
      postFixed: false,
    }),
  );
  assert.deepEqual(facesOf(file.read()!), [
    { family: "Mac Mono", bold: false, italic: false, kind: "truetype" },
  ]);
  assert.deepEqual(fontFamilies([file]), [{ name: "Mac Mono", fixedPitch: true }]);
  assert.equal(findFontFile([file], "mac mono", false, false)?.kind, "file");
});

test("names match as Windows matches a face name: case ignored, the file's name not used", () => {
  assert.ok(sameFamily("webmush WIDE", "WebMUSH Wide"));
  assert.ok(sameFamily(" WebMUSH Wide ", "WebMUSH Wide"));
  assert.ok(!sameFamily("WebMUSH", "WebMUSH Wide"));
  // The file is found by the family inside it, whatever the file is called.
  const answer = findFontFile(
    [source("C:\\Windows\\Fonts\\zz.ttf", buildTtf({ family: "WebMUSH Wide" }))],
    "WEBMUSH wide",
    false,
    false,
  );
  assert.equal(answer?.kind, "file");
  assert.equal(
    findFontFile(
      [source("C:\\Windows\\Fonts\\WebMUSH Wide.ttf", buildTtf({ family: "Other" }))],
      "WebMUSH Wide",
      false,
      false,
    ),
    null,
  );
});

test("the style asked for: the plain face for plain text, a bold face only for bold", () => {
  const regular = buildTtf({ family: "W" });
  const bold = buildTtf({ family: "W", style: "Bold" });
  const both = [source("b.ttf", bold), source("r.ttf", regular)];
  const plain = findFontFile(both, "W", false, false);
  assert.equal(plain?.kind === "file" && text(plain.path), "r.ttf");
  const heavy = findFontFile(both, "W", true, false);
  assert.equal(heavy?.kind === "file" && text(heavy.path), "b.ttf");
  assert.equal(heavy?.kind === "file" && heavy.format, "truetype");
  // No bold face: none (the browser makes the plain one bold); no plain face: the bold one serves.
  assert.equal(findFontFile([source("r.ttf", regular)], "W", true, false)?.kind, "none");
  const only = findFontFile([source("b.ttf", bold)], "W", false, false);
  assert.equal(only?.kind === "file" && text(only.path), "b.ttf");
});

test("a bitmap font, a collection and a file past the limit are named, not sent", () => {
  assert.deepEqual(
    findFontFile([source("C:\\x\\tiny.fon", tinyFixedFon())], "tiny fixed", false, false),
    {
      kind: "bitmap",
      path: bytes("C:\\x\\tiny.fon"),
    },
  );
  // A TrueType face of the same family wins over a bitmap one.
  const mixed = findFontFile(
    [source("tiny.fon", tinyFixedFon()), source("tiny.ttf", buildTtf({ family: "Tiny Fixed" }))],
    "Tiny Fixed",
    false,
    false,
  );
  assert.equal(mixed?.kind, "file");
  // A collection of one face, made from the test font.
  const face = buildTtf({ family: "Coll" });
  const ttc = new Uint8Array(16 + face.length);
  const d = new DataView(ttc.buffer);
  ttc.set(bytes("ttcf"));
  d.setUint32(4, 0x00010000);
  d.setUint32(8, 1);
  d.setUint32(12, 16);
  // The face's table offsets count from the start of the whole file.
  ttc.set(face, 16);
  const fd = new DataView(ttc.buffer, 16);
  for (let i = 0; i < fd.getUint16(4); i++) {
    fd.setUint32(12 + i * 16 + 8, fd.getUint32(12 + i * 16 + 8) + 16);
  }
  assert.equal(findFontFile([source("c.ttc", ttc)], "Coll", false, false)?.kind, "collection");
  const big = new Uint8Array(FONT_FILE_LIMIT + 1);
  big.set(buildTtf({ family: "Big" }));
  assert.deepEqual(findFontFile([source("big.ttf", big)], "Big", false, false), {
    kind: "tooLarge",
    path: bytes("big.ttf"),
    size: FONT_FILE_LIMIT + 1,
  });
});

test("the files a world can use: the installed fonts folder, then what AddFont added", async () => {
  const s = await store({
    "C:\\Windows\\Fonts\\b.ttf": buildTtf({ family: "WebMUSH Wide" }),
    "C:\\Windows\\Fonts\\readme.txt": bytes("x"),
    "C:\\MUSHclient\\worlds\\plugins\\mine.ttf": buildTtf({ family: "Mine" }),
  });
  const fonts = new WorldFonts();
  // AddFont's success is recorded by its full path, resolved where the script stood.
  let calls = 0;
  const miniwin: WorldRegistry = {
    owner: "miniwin",
    functions: {
      "world.AddFont": {
        status: "done",
        implementation: (_c, a) => (calls++, a[0] === "missing.ttf" ? 30051 : 0),
      },
    },
  };
  const failed: string[] = [];
  const watched = watchAddFont(
    miniwin,
    s,
    (p) => fonts.added(p),
    (p) => failed.push(p),
  );
  const add = watched.functions["world.AddFont"] as {
    implementation: (c: WorldContext, a: unknown[]) => unknown;
  };
  const ctx = {} as WorldContext;
  assert.equal(add.implementation(ctx, ["worlds\\plugins\\mine.ttf"]), 0);
  assert.equal(add.implementation(ctx, ["missing.ttf"]), 30051);
  assert.equal(add.implementation(ctx, ["missing.ttf"]), 30051);
  assert.equal(calls, 3);
  assert.deepEqual(failed, ["missing.ttf"]);
  const paths = fonts.sources(s).map((x) => x.path);
  assert.equal(paths.length, 3);
  assert.equal(paths[0], "C:\\Windows\\Fonts\\b.ttf");
  assert.match(paths[2]!, /\\worlds\\plugins\\mine\.ttf$/i);
  // Only the world's output font is answered, each family and style once.
  const mine = fonts.answer(s, "Mine", "MINE", false, false, same);
  assert.equal(mine?.kind, "file");
  assert.equal(fonts.answer(s, "Mine", "Mine", false, false, same), null);
  assert.equal(fonts.answer(s, "Courier New", "Mine", true, false, same), null);
  assert.deepEqual(fonts.answer(s, "Mine", "Mine", true, false, same), { kind: "none" });
});

test("the files a world can use: the install folder's font files after the installed ones, each once", async () => {
  const s = await store({
    "C:\\Windows\\Fonts\\b.ttf": buildTtf({ family: "WebMUSH Wide" }),
    "C:\\MUSHclient\\Tiny.fon": tinyFixedFon(),
    "C:\\MUSHclient\\a.TTF": buildTtf({ family: "Mine" }),
    "C:\\MUSHclient\\notes.txt": bytes("x"),
    "C:\\MUSHclient\\fonts\\deeper.ttf": buildTtf({ family: "Deeper" }),
    "C:\\MUSHclient\\worlds\\plugins\\added.ttf": buildTtf({ family: "Added" }),
  });
  const fonts = new WorldFonts();
  // AddFont of a file loaded when the world opened is recorded as any other.
  fonts.added("c:\\mushclient\\TINY.FON");
  fonts.added("C:\\MUSHclient\\worlds\\plugins\\added.ttf");
  assert.deepEqual(
    fonts.sources(s).map((x) => x.path),
    [
      "C:\\Windows\\Fonts\\b.ttf",
      "C:\\MUSHclient\\a.TTF",
      "C:\\MUSHclient\\Tiny.fon",
      "C:\\MUSHclient\\worlds\\plugins\\added.ttf",
    ],
  );
  // The Options font list names each family once.
  assert.deepEqual(
    fontFamilies(fonts.sources(s)).map((f) => f.name),
    ["Added", "Mine", "Tiny Fixed", "WebMUSH Wide"],
  );
  // The page's request for the output font finds a file of the install folder.
  const mine = fonts.answer(s, "Mine", "Mine", false, false, same);
  assert.equal(mine?.kind, "file");
  assert.equal(mine?.kind === "file" ? text(mine.path) : "", "C:\\MUSHclient\\a.TTF");
});

test("a family no file has is answered with the fallback family's file for each style", async () => {
  const s = await store({
    "C:\\Windows\\Fonts\\m-bold.ttf": buildTtf({ family: "Mono", style: "Bold" }),
    "C:\\Windows\\Fonts\\m.ttf": buildTtf({ family: "Mono" }),
    "C:\\Windows\\Fonts\\mine.ttf": buildTtf({ family: "Mine" }),
    "C:\\Windows\\Fonts\\tiny.fon": tinyFixedFon(),
  });
  const fonts = new WorldFonts();
  const mono = (): string => "Mono";
  const path = (family: string, bold: boolean, fallback = mono): string => {
    const a = fonts.answer(s, family, family, bold, false, fallback);
    return a?.kind === "file" ? text(a.path) : String(a?.kind);
  };
  assert.equal(path("Courier New", false), "C:\\Windows\\Fonts\\m.ttf");
  assert.equal(path("Courier New", true), "C:\\Windows\\Fonts\\m-bold.ttf");
  // The same file is sent again under another missing name, and under its own.
  assert.equal(path("Consolas", false), "C:\\Windows\\Fonts\\m.ttf");
  assert.equal(path("Mono", false), "C:\\Windows\\Fonts\\m.ttf");
  // A file of the family wins, and its missing bold face is not taken from the fallback.
  assert.equal(path("Mine", false), "C:\\Windows\\Fonts\\mine.ttf");
  assert.equal(path("Mine", true), "none");
  assert.equal(path("Tiny Fixed", false), "bitmap");
  // A fallback that is only a bitmap font cannot be sent.
  assert.equal(
    path("Lucida Console", false, () => "Tiny Fixed"),
    "none",
  );
});

test("SetOutputFont: drawn in place of the options until an output font option is set", () => {
  const options = new Map<string, string | number>([
    ["output_font_name", "Courier New"],
    ["output_font_height", 9],
    ["output_font_weight", 0],
    ["pixel_offset", 1],
    ["line_spacing", 0],
  ]);
  const o = {
    getAlpha: (n: string) =>
      typeof options.get(n) === "string" ? (options.get(n) as string) : null,
    getNumber: (n: string) =>
      typeof options.get(n) === "number" ? (options.get(n) as number) : null,
    onChange: null as ((name: string) => void) | null,
  };
  const fonts = new WorldFonts();
  const seenByCore: string[] = [];
  o.onChange = (n) => void seenByCore.push(n);
  watchFontOptions(o, (n) => fonts.optionSet(n));
  let set: ScriptOutputFont | null = null;
  const reg = createOutputFontRegistry((f) => {
    set = f;
    fonts.setByScript(f);
  });
  const call = (
    reg.functions["world.SetOutputFont"] as {
      implementation: (c: WorldContext, a: unknown[]) => unknown;
    }
  ).implementation;
  assert.equal(call({} as WorldContext, ["Lucida Console", 0]), undefined);
  assert.deepEqual(set, { name: "Lucida Console", points: 10, weight: 400 });
  call({} as WorldContext, ["Dina", 12]);
  const e = fonts.effect(o);
  assert.deepEqual([text(e.name), e.points, e.weight, e.pixelOffset], ["Dina", 12, 400, 1]);
  // Another option leaves it; any output font option, even set to what it was, ends it.
  o.onChange?.("wrap_column");
  assert.equal(text(fonts.effect(o).name), "Dina");
  o.onChange?.("output_font_height");
  assert.deepEqual(seenByCore, ["wrap_column", "output_font_height"]);
  const back = fonts.effect(o);
  assert.deepEqual([text(back.name), back.points, back.weight], ["Courier New", 9, 0]);
});

test("each family's pitch: a monospaced TrueType face, a fixed and a proportional bitmap face", () => {
  assert.deepEqual(pitchesOf(buildTtf({ family: "WebMUSH Wide" })), [
    { family: "WebMUSH Wide", fixed: true },
  ]);
  const sans = buildFon([
    buildFnt({
      family: "Tiny Sans",
      height: 7,
      ascent: 6,
      internalLeading: 1,
      fixed: false,
      width: (c) => 2 + (c % 3),
      pixel: (c, x, y) => (c + x + y) % 2 === 0,
    }),
  ]);
  assert.deepEqual(pitchesOf(sans), [{ family: "Tiny Sans", fixed: false }]);
  assert.deepEqual(pitchesOf(bytes("not a font")), []);
  // Each family once, the first spelling kept, sorted without regard to case; unreadable files skipped.
  assert.deepEqual(
    fontFamilies([
      source("C:\\Windows\\Fonts\\b.fon", sans),
      source("C:\\Windows\\Fonts\\a.ttf", buildTtf({ family: "mono wide" })),
      source("C:\\Windows\\Fonts\\c.ttf", buildTtf({ family: "Mono Wide", style: "Bold" })),
      source("C:\\Windows\\Fonts\\d.fon", tinyFixedFon()),
      source("C:\\Windows\\Fonts\\e.ttf", null),
    ]),
    [
      { name: "mono wide", fixedPitch: true },
      { name: "Tiny Fixed", fixedPitch: true },
      { name: "Tiny Sans", fixedPitch: false },
    ],
  );
});
