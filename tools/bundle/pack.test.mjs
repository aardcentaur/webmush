// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { packBundle, unpackBundle } from "../../engine/storage/bundle.ts";
import { shippedFonts } from "./fonts.mjs";
import { folderEntries, packEntries, packFolder } from "./pack.mjs";
import { NO_FONTS, runWithoutExternal } from "./test-layers.mjs";

const PACK = fileURLToPath(new URL("./pack.mjs", import.meta.url));
const byteString = (u8) => String.fromCharCode(...u8);

function sampleFolder() {
  const dir = mkdtempSync(path.join(tmpdir(), "bundle-pack-"));
  const root = path.join(dir, "world");
  mkdirSync(path.join(root, "worlds", "plugins"), { recursive: true });
  mkdirSync(path.join(root, "lua"), { recursive: true });
  writeFileSync(path.join(root, "worlds", "a.mcl"), "<muclient/>\r\n");
  writeFileSync(path.join(root, "worlds", "plugins", "p.xml"), "<plugin/>");
  writeFileSync(path.join(root, "lua", "empty.lua"), "");
  writeFileSync(path.join(root, "lua", "bytes.bin"), new Uint8Array([0, 255, 13, 10, 26]));
  writeFileSync(path.join(root, "café.txt"), "accented name");
  writeFileSync(path.join(root, ".DS_Store"), "left out");
  return { dir, root };
}

test("a packed folder reads back through the engine's own reader, byte for byte", () => {
  const { dir, root } = sampleFolder();
  try {
    const packed = packFolder(root);
    const entries = unpackBundle(packed);
    assert.ok(Array.isArray(entries), `the reader refused it: ${JSON.stringify(entries)}`);
    const shown = entries.map((e) => `${e.kind} ${e.path} ${e.data?.length ?? "-"}`);
    assert.deepEqual(shown, [
      "file cafÃ©.txt 13",
      "folder lua -",
      "file lua\\bytes.bin 5",
      "file lua\\empty.lua 0",
      "folder worlds -",
      "file worlds\\a.mcl 13",
      "folder worlds\\plugins -",
      "file worlds\\plugins\\p.xml 9",
    ]);
    const bin = entries.find((e) => e.path === "lua\\bytes.bin");
    assert.ok(bin?.data);
    assert.deepEqual([...bin.data], [0, 255, 13, 10, 26]);
    assert.ok(entries.every((e) => (e.modifiedMs ?? 0) > 0));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the packer writes exactly what the engine's packBundle writes for the same entries", () => {
  const { dir, root } = sampleFolder();
  try {
    const entries = folderEntries(root);
    const ours = packEntries(entries);
    const theirs = packBundle(entries.map((e) => ({ ...e, path: byteString(e.path) })));
    assert.deepEqual(ours, theirs);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a file marked keep carries the flag, as the engine's packBundle writes it; a folder never does", () => {
  const e = (path, kind, keep) => ({
    path: new TextEncoder().encode(path),
    kind,
    ...(kind === "file" ? { data: new TextEncoder().encode(path) } : {}),
    modifiedMs: 1,
    ...(keep === undefined ? {} : { keep }),
  });
  const entries = [
    e("a.db", "file", true),
    e("b.txt", "file", false),
    e("c.txt", "file"),
    e("state", "folder", true),
  ];
  const ours = packEntries(entries);
  const theirs = packBundle(entries.map((x) => ({ ...x, path: byteString(x.path) })));
  assert.deepEqual(ours, theirs);
  const read = unpackBundle(ours);
  assert.ok(Array.isArray(read));
  assert.deepEqual(
    read.map((x) => [x.path, x.keep === true]),
    [
      ["a.db", true],
      ["b.txt", false],
      ["c.txt", false],
      ["state", false],
    ],
  );
  // unmarked, the same entries pack with every flags byte 0
  const plain = packEntries(entries.map(({ keep: _, ...x }) => x));
  assert.deepEqual(plain, packEntries(entries.map((x) => ({ ...x, keep: false }))));
  assert.notDeepEqual(plain, ours);
});

test("damage is detected by the reader's checksums", () => {
  const { dir, root } = sampleFolder();
  try {
    const packed = packFolder(root);
    const flipped = packed.slice();
    flipped[flipped.length - 1] ^= 1;
    assert.ok(!Array.isArray(unpackBundle(flipped)));
    assert.ok(Array.isArray(unpackBundle(packed)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the command line packs a folder and the shipped fonts into a file, making its folder", {
  skip: NO_FONTS,
}, () => {
  const { dir, root } = sampleFolder();
  try {
    const out = path.join(dir, "out", "deeper", "x.bundle");
    const said = execFileSync(process.execPath, [PACK, root, out], { encoding: "utf8" });
    assert.match(said, /13 files, 3 folders/);
    const packed = new Uint8Array(readFileSync(out));
    assert.deepEqual(packed, packFolder(root, shippedFonts()));
    const entries = unpackBundle(packed);
    assert.ok(Array.isArray(entries));
    assert.deepEqual(
      entries.filter((e) => e.path.startsWith("C:\\")).map((e) => e.path),
      [
        "C:\\Windows\\Fonts\\LiberationMono-Bold.ttf",
        "C:\\Windows\\Fonts\\LiberationMono-BoldItalic.ttf",
        "C:\\Windows\\Fonts\\LiberationMono-Italic.ttf",
        "C:\\Windows\\Fonts\\LiberationMono-Regular.ttf",
        "C:\\Windows\\Fonts\\LiberationSans-Bold.ttf",
        "C:\\Windows\\Fonts\\LiberationSans-BoldItalic.ttf",
        "C:\\Windows\\Fonts\\LiberationSans-Italic.ttf",
        "C:\\Windows\\Fonts\\LiberationSans-Regular.ttf",
      ],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an empty path is refused", () => {
  assert.throws(() => packEntries([{ path: new Uint8Array(0), kind: "folder" }]), /1 to 65535/);
});

test("--notices copies a text file beside the bundle as NOTICES.txt", { skip: NO_FONTS }, () => {
  const { dir, root } = sampleFolder();
  try {
    const out = path.join(dir, "out", "x.bundle");
    const notes = path.join(dir, "notes.txt");
    writeFileSync(notes, "what is in it\n");
    execFileSync(process.execPath, [PACK, root, out, "--notices", notes], { encoding: "utf8" });
    assert.equal(readFileSync(path.join(dir, "out", "NOTICES.txt"), "utf8"), "what is in it\n");
    assert.deepEqual(new Uint8Array(readFileSync(out)), packFolder(root, shippedFonts()));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an absent font file stops the command line, which says to run make external", () => {
  const { dir, root } = sampleFolder();
  try {
    const out = path.join(dir, "out", "x.bundle");
    const r = runWithoutExternal(path.join(dir, "repo"), "pack.mjs", [root, out]);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /no font file at .*LiberationMono-Bold\.ttf.*\. Run make external/);
    assert.ok(!existsSync(out));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
