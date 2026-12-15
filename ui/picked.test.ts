// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Dropped and picked folders without a browser: a dropped folder walked
// through readers that give their entries in batches, an entry that cannot
// be read left out and named, the bound on how many files are gathered,
// version-control folders and Finder's files left out, a folder picker's
// paths, the bytes read with each file's folder, a MUSHclient folder
// dropped whole, where the worlds panel puts what was dropped, and the
// words.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { DroppedEntry, PickedSource } from "./picked.ts";
import {
  gatherDropped,
  gatheringText,
  gatherPicked,
  readGathered,
  tooManyText,
  unreadableLine,
  unreadableText,
  withoutMushclientTop,
  worldsImport,
} from "./picked.ts";
import { asciiBytes } from "./text.ts";

const latin1 = (b: Uint8Array | undefined): string | undefined =>
  b === undefined ? undefined : String.fromCharCode(...b);

/** A file as a browser hands it over; `broken` throws when read. */
function file(name: string, text = name, broken = false): PickedSource {
  return {
    name,
    size: text.length,
    arrayBuffer: () =>
      broken
        ? Promise.reject(
            Object.assign(new Error("The file could not be read."), {
              name: "NotReadableError",
            }),
          )
        : Promise.resolve(new TextEncoder().encode(text).buffer as ArrayBuffer),
  };
}

type Tree = { readonly [name: string]: Tree | string | Error };

/**
 * A dropped entry for a tree: a folder's reader gives `batch` entries at a
 * time and then none, as browsers' readers do; an `Error` is a file whose
 * `file()` fails, and a folder named `locked` cannot be listed.
 */
function entry(name: string, node: Tree | string | Error, batch = 2): DroppedEntry {
  if (typeof node === "string" || node instanceof Error) {
    return {
      name,
      isFile: true,
      isDirectory: false,
      file: (ok, fail) =>
        typeof node === "string"
          ? setTimeout(() => ok(file(name, node)), 0)
          : setTimeout(() => fail?.(Object.assign(node, { name: "NotFoundError" })), 0),
    };
  }
  return {
    name,
    isFile: false,
    isDirectory: true,
    createReader: () => {
      const children = Object.entries(node).map(([n, c]) => entry(n, c, batch));
      let at = 0;
      return {
        readEntries: (ok, fail) => {
          if (name === "locked") {
            setTimeout(() => fail?.(Object.assign(new Error("denied"), { name: "SecurityError" })));
            return;
          }
          const next = children.slice(at, at + batch);
          at += next.length;
          setTimeout(() => ok(next), 0);
        },
      };
    },
  };
}

const paths = (g: { files: readonly { folder: string; file: PickedSource }[] }) =>
  g.files.map((f) => (f.folder === "" ? f.file.name : `${f.folder}\\${f.file.name}`));

test("a dropped folder is walked to the bottom, its readers read until they give nothing", async () => {
  const plugin: Tree = {
    "Some_Plugin.xml": "<muclient/>",
    modules: { "a.lua": "a", "b.lua": "b", "c.lua": "c", deep: { "d.lua": "d" } },
    sounds: { "c.wav": "RIFF" },
  };
  const g = await gatherDropped([entry("Some_Plugin", plugin)], [file("loose.txt")]);
  assert.deepEqual(paths(g), [
    "loose.txt",
    "Some_Plugin\\modules\\a.lua",
    "Some_Plugin\\modules\\b.lua",
    "Some_Plugin\\modules\\c.lua",
    "Some_Plugin\\modules\\deep\\d.lua",
    "Some_Plugin\\Some_Plugin.xml",
    "Some_Plugin\\sounds\\c.wav",
  ]);
  assert.deepEqual(g.folders, ["Some_Plugin"]);
  assert.deepEqual(g.unreadable, []);
  assert.equal(g.tooMany, false);
  assert.equal(gatheringText(g, "1 KB"), "the folder Some_Plugin and 1 file: 7 files (1 KB)");
});

test("an entry that cannot be read is left out and named; the rest are gathered", async () => {
  const g = await gatherDropped([
    entry("Kit", {
      "good.lua": "x",
      "gone.lua": new Error("gone"),
      locked: { "secret.txt": "s" },
    }),
    entry("alone.xml", "<muclient/>"),
  ]);
  assert.deepEqual(paths(g), ["alone.xml", "Kit\\good.lua"]);
  assert.deepEqual(g.unreadable.map(unreadableLine), [
    "Kit\\gone.lua (NotFoundError: gone)",
    "Kit\\locked (SecurityError: denied)",
  ]);
  assert.equal(
    unreadableText(g.unreadable),
    "These 2 could not be read, so they are left out; everything else is imported:",
  );
  assert.equal(unreadableText([]), null);
});

test("past the bound the walk stops and nothing is to be imported", async () => {
  const big: Record<string, string> = {};
  for (let i = 0; i < 30; i++) big[`f${i}.txt`] = "x";
  const g = await gatherDropped([entry("Big", big, 7), entry("After", { "a.txt": "a" })], [], 10);
  assert.equal(g.tooMany, true);
  assert.equal(g.files.length, 11, "it stopped at the first file past the bound");
  assert.deepEqual(g.folders, ["Big"], "the next folder was not walked");
  assert.match(tooManyText(10), /^That holds more than 10 files, .* nothing was imported\./);
});

test("version-control folders and Finder's and Explorer's files are left out", async () => {
  const g = await gatherDropped([
    entry("Repo", {
      ".git": { HEAD: "ref" },
      ".DS_Store": "junk",
      "Thumbs.db": "junk",
      "plugin.xml": "<muclient/>",
    }),
  ]);
  assert.deepEqual(paths(g), ["Repo\\plugin.xml"]);
});

test("a folder picker's files: each path's folders, joined as the store names them", () => {
  const picked = [
    { ...file("Some_Plugin.xml"), webkitRelativePath: "Some_Plugin/Some_Plugin.xml" },
    { ...file("a.lua"), webkitRelativePath: "Some_Plugin/modules/a.lua" },
    { ...file("x"), webkitRelativePath: "Some_Plugin/.git/x" },
    { ...file("plain.txt"), webkitRelativePath: "" },
  ];
  const g = gatherPicked(picked);
  assert.deepEqual(paths(g), [
    "plain.txt",
    "Some_Plugin\\modules\\a.lua",
    "Some_Plugin\\Some_Plugin.xml",
  ]);
  assert.deepEqual(g.folders, ["Some_Plugin"]);
  assert.equal(gatherPicked(picked, 2).tooMany, true);
});

test("the bytes are read with each file's folder; a file that cannot be read is named", async () => {
  const g = {
    files: [
      { file: file("a.lua", "return 1"), folder: "Kit\\modules" },
      { file: file("bad.wav", "", true), folder: "Kit" },
      { file: file("x.xml", "<x/>"), folder: "" },
    ],
    unreadable: [{ path: "Kit\\locked", reason: "SecurityError" }],
    tooMany: false,
    folders: ["Kit"],
  };
  const read = await readGathered(g);
  assert.deepEqual(
    read.files.map((f) => [latin1(f.folder), latin1(f.name), latin1(f.data)]),
    [
      ["Kit\\modules", "a.lua", "return 1"],
      [undefined, "x.xml", "<x/>"],
    ],
  );
  assert.ok(read.files.every((f) => f.folder !== undefined || !("folder" in f)));
  assert.deepEqual(read.unreadable.map(unreadableLine), [
    "Kit\\locked (SecurityError)",
    "Kit\\bad.wav (NotReadableError: The file could not be read.)",
  ]);
});

const f = (folder: string | undefined, name: string) => ({
  name: asciiBytes(name),
  data: new Uint8Array(0),
  ...(folder === undefined ? {} : { folder: asciiBytes(folder) }),
});

test("a MUSHclient folder dropped whole loses its top folder; any other folder keeps it", () => {
  const whole = withoutMushclientTop([
    f("MUSHclient", "MUSHclient.exe"),
    f("MUSHclient\\worlds", "Mine.mcl"),
    f("MUSHclient\\worlds\\plugins", "p.xml"),
  ]);
  assert.deepEqual(
    whole.map((x) => [latin1(x.folder), latin1(x.name)]),
    [
      [undefined, "MUSHclient.exe"],
      ["worlds", "Mine.mcl"],
      ["worlds\\plugins", "p.xml"],
    ],
  );
  const byLua = withoutMushclientTop([f("Old Install\\lua", "x.lua"), f("Old Install", "a.txt")]);
  assert.deepEqual(
    byLua.map((x) => latin1(x.folder)),
    ["lua", undefined],
  );
  const other = [f("Some_Plugin", "Some_Plugin.xml"), f("Some_Plugin\\modules", "a.lua")];
  assert.deepEqual(withoutMushclientTop(other), other);
  const mixed = [f("MUSHclient\\worlds", "Mine.mcl"), f(undefined, "loose.xml")];
  assert.deepEqual(withoutMushclientTop(mixed), mixed);
});

test("the worlds panel: folders into the install folder, fonts into the font folder, else by kind", () => {
  const dropped = worldsImport([f("Kit", "a.lua"), f(undefined, "b.mcl")]);
  assert.equal(latin1(dropped.folder), "", "the install folder");
  const fonts = worldsImport([f(undefined, "a.ttf"), f(undefined, "b.fon")]);
  assert.equal(latin1(fonts.folder), "C:\\Windows\\Fonts");
  const loose = worldsImport([f(undefined, "a.mcl"), f(undefined, "b.xml")]);
  assert.equal(loose.folder, undefined);
});

test("what is being read, in words", () => {
  const one = { files: [], unreadable: [], tooMany: false, folders: [] };
  assert.equal(
    gatheringText({ ...one, files: [{ file: file("a"), folder: "" }] }, "1 byte"),
    "1 file (1 byte)",
  );
  const two = {
    ...one,
    files: [
      { file: file("a"), folder: "A" },
      { file: file("b"), folder: "B" },
    ],
    folders: ["A", "B"],
  };
  assert.equal(gatheringText(two, "2 bytes"), "2 folders: 2 files (2 bytes)");
});
