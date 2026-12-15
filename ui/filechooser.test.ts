// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The Browse buttons' file dialog: the tree narrowed to the chosen type,
// where it starts, and the full path a chosen name gives the field.

import assert from "node:assert/strict";
import { test } from "node:test";
import { chooserTree, chosenPath, filterKeeps, folderOf, startAt } from "./filechooser.ts";
import type { FileState, ListedFile } from "./filetree.ts";
import { buildTree, childrenOf, findNode } from "./filetree.ts";

const f = (path: string, state: FileState = "own"): ListedFile => ({
  path,
  size: 1,
  modifiedMs: 0,
  state,
  noDelete: null,
  noRestore: null,
});

const LIST = [
  f("worlds\\Example.mcl"),
  f("worlds\\scripts\\main.lua"),
  f("worlds\\scripts\\notes.txt"),
  f("lua\\example\\tables.lua", "modified"),
  f("lua\\gone.lua", "deleted"),
  f("sounds\\Bell.WAV", "default"),
  f("sounds\\tune.mid"),
  f("logs\\today.txt"),
  f("top.lua"),
];
const LUA = { label: "Lua source files (*.lua)", extensions: ["lua"] };
const ALL = { label: "All files (*.*)", extensions: null };

test("a file type keeps names by extension, without regard to case; All files keeps every name", () => {
  assert.equal(filterKeeps(LUA, "main.lua"), true);
  assert.equal(filterKeeps({ label: "", extensions: ["wav"] }, "Bell.WAV"), true);
  assert.equal(filterKeeps(LUA, "notes.txt"), false);
  assert.equal(filterKeeps(LUA, "lua"), false);
  assert.equal(filterKeeps(ALL, "anything"), true);
});

test("the tree holds the files of the type and the folders leading to them, folders first; never a deleted file", () => {
  const root = chooserTree(LIST, LUA);
  assert.deepEqual(
    childrenOf(root).map((n) => n.name),
    ["lua", "worlds", "top.lua"],
  );
  const lua = findNode(root, "lua");
  assert.ok(lua !== null && lua.kind === "folder");
  assert.deepEqual(
    childrenOf(lua).map((n) => n.name),
    ["example"],
  );
  const scripts = findNode(root, "worlds\\scripts");
  assert.ok(scripts !== null && scripts.kind === "folder");
  assert.deepEqual(
    childrenOf(scripts).map((n) => n.name),
    ["main.lua"],
  );
  assert.deepEqual(
    childrenOf(chooserTree(LIST, ALL)).map((n) => n.name),
    ["logs", "lua", "sounds", "worlds", "top.lua"],
  );
});

test("the dialog starts at the field's file with its folders open, or at its folder", () => {
  const root = chooserTree(LIST, LUA);
  assert.deepEqual(startAt(root, "C:\\MUSHclient\\worlds\\scripts\\main.lua"), {
    selected: "worlds\\scripts\\main.lua",
    open: new Set(["worlds", "worlds\\scripts"]),
    name: "main.lua",
  });
  // Not there: its nearest folder that is.
  const missing = startAt(root, "c:\\mushclient\\worlds\\scripts\\old.lua");
  assert.equal(missing.selected, "worlds\\scripts");
  assert.equal(missing.name, "old.lua");
  // Outside the install folder, or nothing: the top.
  assert.deepEqual(startAt(root, "D:\\elsewhere\\x.lua"), {
    selected: null,
    open: new Set(),
    name: "",
  });
  assert.equal(startAt(root, "").selected, null);
  assert.equal(folderOf(findNode(root, "worlds\\scripts\\main.lua")), "worlds\\scripts");
  assert.equal(folderOf(findNode(root, "top.lua")), "");
  assert.equal(folderOf(null), "");
});

test("the path given to the field is the full path, as MUSHclient's dialog gives it", () => {
  const all = buildTree(LIST);
  // Open: only a file that is there, spelled as the store has it.
  assert.equal(
    chosenPath(all, "worlds\\scripts", "MAIN.lua", false, "lua"),
    "C:\\MUSHclient\\worlds\\scripts\\main.lua",
  );
  assert.equal(chosenPath(all, "worlds\\scripts", "none.lua", false, "lua"), null);
  assert.equal(chosenPath(all, "", "top.lua", false, "lua"), "C:\\MUSHclient\\top.lua");
  // Save: a new name in the folder, given the dialog's extension when it has none.
  assert.equal(
    chosenPath(all, "logs", "session", true, "txt"),
    "C:\\MUSHclient\\logs\\session.txt",
  );
  assert.equal(
    chosenPath(all, "logs", "today.txt", true, "txt"),
    "C:\\MUSHclient\\logs\\today.txt",
  );
  for (const bad of ["", "  ", "a/b", "a:b", "what?", "dot."]) {
    assert.equal(chosenPath(all, "logs", bad, true, "txt"), null, bad);
  }
});
