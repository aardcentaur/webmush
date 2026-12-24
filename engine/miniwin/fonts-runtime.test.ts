// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Fonts at run time: the shipped fonts read from a store, the substitution
// defaults taken from their roles, and the glyph source chosen for the
// scope. The store here holds this machine's font files or invented ones; a
// test whose fonts are absent is skipped, naming them.

import assert from "node:assert/strict";
import { test } from "node:test";
import { E, Miniwindows } from "./engine.ts";
import { fontFolderStore, glyphSourceFor, loadFonts } from "./fonts-runtime.ts";
import { OutlineGlyphSource } from "./glyphs.ts";
import { fontFilesOf, fs } from "./node-support.test.ts";
import { buildTtf } from "./ttf-build.test.ts";

/** A store holding the machine's files of these families, under their paths. */
function storeOf(families: Record<string, "proportional" | "fixed">) {
  const list: { path: string; role: "proportional" | "fixed" }[] = [];
  for (const [family, role] of Object.entries(families)) {
    for (const path of fontFilesOf(family)) list.push({ path, role });
  }
  return {
    list: () => list,
    read: (p: string) => {
      try {
        return fs.readFileSync(p);
      } catch {
        return null;
      }
    },
  };
}

test("no shipped fonts: a request still gets a font (the built-in fallback font)", () => {
  const m = new Miniwindows();
  assert.deepEqual(loadFonts(m, { list: () => [], read: () => null }), []);
  m.WindowCreate("w", 0, 0, 10, 10, 12, 0, 0);
  assert.equal(m.WindowFont("w", "f", "No Such Font", 10), 0);
  assert.ok((m.WindowFontInfo("w", "f", 1) as number) > 0);
});

test("unreadable and non-font files are left out", () => {
  const m = new Miniwindows();
  const failed: string[] = [];
  const families = loadFonts(
    m,
    {
      list: () => [
        { path: "a", role: "proportional" },
        { path: "b", role: "fixed" },
        { path: "c", role: "fixed" },
      ],
      read: (p) =>
        p === "a" ? null : p === "b" ? Uint8Array.from([1, 2, 3]) : buildTtf({ family: "Good" }),
    },
    (path) => failed.push(path),
  );
  assert.deepEqual(families, ["Good"]);
  assert.deepEqual(failed, ["a", "b"]);
});

test("a font file that names no family is not loaded", () => {
  const nameless = buildTtf({ family: "unused", names: [] });
  const files = { list: () => ["C:\\n.ttf"], read: () => nameless };
  const m = new Miniwindows({ files: { ...files, write: () => 0 } });
  const before = m.fontFamilies();
  const failed: string[] = [];
  assert.deepEqual(
    loadFonts(
      m,
      fontFolderStore("C:\\", () => ["n.ttf"], files.read),
      (path) => failed.push(path),
    ),
    [],
  );
  loadFonts(m, { list: () => [{ path: "C:\\n.ttf" }], read: files.read }, (path) =>
    failed.push(path),
  );
  assert.deepEqual(failed, ["C:\\n.ttf", "C:\\n.ttf"]);
  assert.equal(m.AddFont("C:\\n.ttf"), E.eFileNotFound);
  assert.deepEqual(m.fontFamilies(), before);
});

const verdana = fontFilesOf("Verdana"),
  georgia = fontFilesOf("Georgia");
test("a missing font is substituted by the shipped default of its kind", {
  skip: verdana.length && georgia.length ? false : "Verdana or Georgia is not on this machine",
}, () => {
  const m = new Miniwindows();
  // Georgia stands for a fixed-pitch default only to show the role is used
  const families = loadFonts(m, storeOf({ Verdana: "proportional", Georgia: "fixed" }));
  assert.ok(families.includes("Verdana") && families.includes("Georgia"), families.join());
  m.WindowCreate("w", 0, 0, 10, 10, 12, 0, 0);
  m.WindowFont("w", "p", "No Such Font", 10);
  m.WindowFont("w", "f", "No Such Font", 10, false, false, false, false, 1, 49);
  m.WindowFont("w", "v", "Verdana", 10);
  // Arial and Courier New (Windows' own choices) are not in this store
  assert.equal(m.WindowFontInfo("w", "p", 21), "Verdana");
  assert.equal(m.WindowFontInfo("w", "f", 21), "Georgia");
  assert.equal(m.WindowFontInfo("w", "v", 21), "Verdana");
  // the plugin is told the substitute's numbers
  assert.equal(m.WindowFontInfo("w", "p", 1), m.WindowFontInfo("w", "v", 1));
});

test("the glyph source: the outline source where there is no OffscreenCanvas", () => {
  assert.ok(glyphSourceFor({}, []) instanceof OutlineGlyphSource);
});
