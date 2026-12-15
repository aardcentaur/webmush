// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The file browser's rules: the tree from the store's list, how each file
// stands against the files that came with the client and each folder's
// mark, the narrowed tree, the rows shown, the tree's keys, the actions and
// the lock line, the questions, the words, and what a new listing keeps.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { FileState, FolderNode, ListedFile, TreeNode } from "./filetree.ts";
import {
  actionsFor,
  badgeText,
  buildTree,
  dateText,
  deleteQuestion,
  findNode,
  focusRow,
  folderWords,
  hideDefaults,
  importFolder,
  keepState,
  listedFiles,
  lockLine,
  refusalText,
  restoreQuestion,
  rowLabel,
  sizeText,
  treeKey,
  visibleRows,
} from "./filetree.ts";
import { asciiBytes } from "./text.ts";

const f = (
  path: string,
  state: FileState = "default",
  size = 10,
  locks: { noDelete?: string; noRestore?: string } = {},
): ListedFile => ({
  path,
  size,
  modifiedMs: 1_700_000_000_000,
  state,
  noDelete: locks.noDelete ?? null,
  noRestore: locks.noRestore ?? null,
});

const LIST: ListedFile[] = [
  f("worlds\\Example.mcl", "own"),
  f("worlds\\plugins\\example_helper.xml"),
  f("worlds\\plugins\\Beta.lua", "modified"),
  f("worlds\\plugins\\state\\example_helper_state.xml", "own"),
  f("lua\\alpha.lua"),
  f("Lua\\Zed.lua"),
  f("logs\\example.txt", "own"),
  f("sounds\\bell.wav", "deleted"),
  f("readme.txt"),
  f("Apple.txt"),
];

const names = (nodes: readonly TreeNode[]) => nodes.map((n) => n.name);
/** The one top folder of a tree built from `files`. */
const first = (files: ListedFile[]): FolderNode => first0(buildTree(files));
const first0 = (root: FolderNode): FolderNode => {
  const top = root.folders[0];
  assert.ok(top !== undefined);
  return top;
};
const at = (root: FolderNode, key: string): TreeNode => {
  const n = findNode(root, key);
  assert.ok(n !== null, key);
  return n;
};

test("folders first, then files, each sorted without regard to case; folders merged by case", () => {
  const root = buildTree(LIST);
  assert.deepEqual(names(root.folders), ["logs", "lua", "sounds", "worlds"]);
  assert.deepEqual(names(root.files), ["Apple.txt", "readme.txt"]);
  const lua = at(root, "lua") as FolderNode;
  assert.deepEqual(names(lua.files), ["alpha.lua", "Zed.lua"]);
  // A file keeps its own spelling of its path for requests.
  assert.equal(lua.files[1]?.path, "Lua\\Zed.lua");
  const plugins = at(root, "worlds\\plugins") as FolderNode;
  assert.deepEqual(names(plugins.folders), ["state"]);
  assert.deepEqual(names(plugins.files), ["Beta.lua", "example_helper.xml"]);
});

test("paths are decoded as the store writes names; state and locks are kept", () => {
  const listed = listedFiles([
    {
      path: asciiBytes("logs\\caf\xe9.txt"),
      size: 3,
      modifiedMs: 5,
      layer: "player",
      state: "own",
    },
    {
      path: asciiBytes("worlds\\a.mcl"),
      size: 4,
      modifiedMs: 6,
      layer: "player",
      state: "modified",
      noDelete: "No delete.",
      noRestore: "No restore.",
    },
  ]);
  assert.deepEqual(listed, [
    {
      path: "logs\\café.txt",
      size: 3,
      modifiedMs: 5,
      state: "own",
      noDelete: null,
      noRestore: null,
    },
    {
      path: "worlds\\a.mcl",
      size: 4,
      modifiedMs: 6,
      state: "modified",
      noDelete: "No delete.",
      noRestore: "No restore.",
    },
  ]);
  const root = buildTree(listed);
  const a = at(root, "worlds\\a.mcl");
  assert.ok(a.kind === "file");
  assert.equal(a.state, "modified");
  assert.equal(a.noDelete, "No delete.");
  assert.equal(a.noRestore, "No restore.");
});

test("each file's badge says how it stands; the player's own files have none", () => {
  const root = buildTree(LIST);
  assert.equal(badgeText(at(root, "readme.txt")), "default");
  assert.equal(badgeText(at(root, "worlds\\plugins\\beta.lua")), "modified");
  assert.equal(badgeText(at(root, "sounds\\bell.wav")), "deleted");
  assert.equal(badgeText(at(root, "worlds\\example.mcl")), null);
});

test("a folder's mark: default when every file below is; else the modified and deleted, counted, in order", () => {
  const root = buildTree(LIST);
  // Every file below it, at any depth, is a default file.
  assert.equal(badgeText(at(root, "lua")), "default");
  assert.equal(badgeText(first([f("a\\b\\c.txt"), f("a\\d.txt")])), "default");
  // Each count alone.
  assert.equal(badgeText(at(root, "sounds")), "1 deleted");
  // Only the player's own files below: no mark, as those files have none.
  assert.equal(badgeText(at(root, "logs")), null);
  assert.equal(badgeText(first([f("m\\x", "modified"), f("m\\y")])), "1 modified");
  // Mixed, at any depth: modified, then deleted; a count of nought is left out, and the
  // player's own files are not counted.
  assert.equal(badgeText(at(root, "worlds")), "1 modified");
  assert.equal(badgeText(at(root, "worlds\\plugins")), "1 modified");
  const mixed = buildTree([
    f("z\\o1", "own"),
    f("z\\d1", "deleted"),
    f("z\\deep\\m1", "modified"),
    f("z\\deep\\m2", "modified"),
    f("z\\deep\\d2", "deleted"),
    f("z\\deep\\x"),
    f("z\\o2", "own"),
    f("z\\o3", "own"),
  ]);
  assert.equal(badgeText(first0(mixed)), "2 modified, 2 deleted");
  assert.equal(badgeText(first([f("q\\d", "deleted"), f("q\\o", "own")])), "1 deleted");
  // Default files beside the player's own: not every file is a default one, so no mark.
  assert.equal(badgeText(first([f("r\\x"), f("r\\o", "own")])), null);
  // No file below: nothing (the install folder of an empty store).
  assert.equal(badgeText(buildTree([])), null);
});

test("hide unmodified default files: modified, deleted and own files and the folders to them", () => {
  const shown = hideDefaults(buildTree(LIST));
  assert.deepEqual(names(shown.folders), ["logs", "sounds", "worlds"]);
  assert.deepEqual(names(shown.files), []);
  const worlds = at(shown, "worlds") as FolderNode;
  assert.deepEqual(names(worlds.files), ["Example.mcl"]);
  const plugins = at(shown, "worlds\\plugins") as FolderNode;
  assert.deepEqual(names(plugins.files), ["Beta.lua"]);
  assert.deepEqual(names(plugins.folders), ["state"]);
  assert.deepEqual(names((at(shown, "sounds") as FolderNode).files), ["bell.wav"]);
  // Narrowed, a folder keeps its mark.
  assert.equal(badgeText(worlds), "1 modified");
});

test("rows: the top level always, children only of open folders, with level and place", () => {
  const root = buildTree(LIST);
  const top = visibleRows(root, new Set());
  assert.deepEqual(
    top.map((r) => r.node.key),
    ["logs", "lua", "sounds", "worlds", "apple.txt", "readme.txt"],
  );
  assert.deepEqual(
    top.map((r) => r.expanded),
    [false, false, false, false, null, null],
  );
  assert.deepEqual(
    top.map((r) => [r.level, r.position, r.setSize]),
    [
      [1, 1, 6],
      [1, 2, 6],
      [1, 3, 6],
      [1, 4, 6],
      [1, 5, 6],
      [1, 6, 6],
    ],
  );
  // An open folder inside a closed one shows nothing until its parent opens.
  const nested = visibleRows(root, new Set(["worlds\\plugins"]));
  assert.equal(nested.length, 6);
  const open = visibleRows(root, new Set(["worlds", "worlds\\plugins"]));
  assert.deepEqual(
    open.slice(3, 9).map((r) => [r.node.key, r.level, r.parent]),
    [
      ["worlds", 1, null],
      ["worlds\\plugins", 2, "worlds"],
      ["worlds\\plugins\\state", 3, "worlds\\plugins"],
      ["worlds\\plugins\\beta.lua", 3, "worlds\\plugins"],
      ["worlds\\plugins\\example_helper.xml", 3, "worlds\\plugins"],
      ["worlds\\example.mcl", 2, "worlds"],
    ],
  );
});

test("a deleted file is a row like any other, sorted with the files by name", () => {
  const root = buildTree([f("s\\b.wav"), f("s\\a.wav", "deleted"), f("s\\C.wav", "own")]);
  const rows = visibleRows(root, new Set(["s"]));
  assert.deepEqual(
    rows.map((r) => r.node.key),
    ["s", "s\\a.wav", "s\\b.wav", "s\\c.wav"],
  );
  assert.deepEqual(rows.map((r) => [r.position, r.setSize]).slice(1), [
    [1, 3],
    [2, 3],
    [3, 3],
  ]);
  // The keys reach it and leave it as any row.
  assert.deepEqual(treeKey(rows, "s", "ArrowDown"), { focus: "s\\a.wav", toggle: false });
  assert.deepEqual(treeKey(rows, "s\\a.wav", "ArrowDown"), { focus: "s\\b.wav", toggle: false });
  assert.deepEqual(treeKey(rows, "s\\b.wav", "ArrowUp"), { focus: "s\\a.wav", toggle: false });
  assert.deepEqual(treeKey(rows, "s\\a.wav", "ArrowLeft"), { focus: "s", toggle: false });
  assert.deepEqual(treeKey(rows, "s\\a.wav", "Enter"), { focus: "s\\a.wav", toggle: false });
  assert.equal(focusRow(rows, "s\\a.wav"), "s\\a.wav");
  // The last row deleted: End goes there.
  const last = visibleRows(buildTree([f("a.txt"), f("z.txt", "deleted")]), new Set());
  assert.deepEqual(treeKey(last, "a.txt", "End"), { focus: "z.txt", toggle: false });
});

test("keys: Up, Down, Home, End move; Right opens or goes in; Left closes or goes up", () => {
  const root = buildTree(LIST);
  const closed = visibleRows(root, new Set());
  const open = visibleRows(root, new Set(["worlds"]));
  assert.deepEqual(treeKey(closed, null, "ArrowDown"), { focus: "logs", toggle: false });
  assert.deepEqual(treeKey(closed, "logs", "ArrowDown"), { focus: "lua", toggle: false });
  assert.deepEqual(treeKey(closed, "logs", "ArrowUp"), { focus: "logs", toggle: false });
  assert.deepEqual(treeKey(closed, "readme.txt", "ArrowDown"), {
    focus: "readme.txt",
    toggle: false,
  });
  assert.deepEqual(treeKey(closed, "lua", "End"), { focus: "readme.txt", toggle: false });
  assert.deepEqual(treeKey(closed, "lua", "Home"), { focus: "logs", toggle: false });
  // Right: a closed folder opens; an open one gives its first child; a file stays.
  assert.deepEqual(treeKey(closed, "worlds", "ArrowRight"), { focus: "worlds", toggle: true });
  assert.deepEqual(treeKey(open, "worlds", "ArrowRight"), {
    focus: "worlds\\plugins",
    toggle: false,
  });
  assert.deepEqual(treeKey(closed, "apple.txt", "ArrowRight"), {
    focus: "apple.txt",
    toggle: false,
  });
  // Left: an open folder closes; anything else goes to its folder, or stays at the top.
  assert.deepEqual(treeKey(open, "worlds", "ArrowLeft"), { focus: "worlds", toggle: true });
  assert.deepEqual(treeKey(open, "worlds\\example.mcl", "ArrowLeft"), {
    focus: "worlds",
    toggle: false,
  });
  assert.deepEqual(treeKey(closed, "lua", "ArrowLeft"), { focus: "lua", toggle: false });
  // Enter and Space open or close a folder; on a file they do nothing more.
  assert.deepEqual(treeKey(closed, "lua", "Enter"), { focus: "lua", toggle: true });
  assert.deepEqual(treeKey(open, "worlds", " "), { focus: "worlds", toggle: true });
  assert.deepEqual(treeKey(closed, "readme.txt", "Enter"), {
    focus: "readme.txt",
    toggle: false,
  });
  assert.equal(treeKey(closed, "lua", "a"), null);
  assert.equal(treeKey([], null, "ArrowDown"), null);
});

test("an open folder with no children shown: Right stays on it", () => {
  const root = buildTree([f("a\\b.txt")]);
  const narrowed = hideDefaults(root);
  assert.deepEqual(visibleRows(narrowed, new Set(["a"])), []);
  const rows = visibleRows(root, new Set(["a"]));
  assert.deepEqual(treeKey(rows, "a", "ArrowRight"), { focus: "a\\b.txt", toggle: false });
});

const YES = { enabled: true, why: "", locked: false };
const OFF = { enabled: false, why: "", locked: false };

test("actions: nothing selected, or a folder", () => {
  const none = actionsFor(null);
  assert.equal(none.download.enabled, false);
  assert.equal(none.delete.enabled, false);
  assert.equal(none.restore.enabled, false);
  assert.ok(none.download.why !== "");
  assert.equal(none.download.locked || none.delete.locked || none.restore.locked, false);
  const folder = actionsFor(at(buildTree(LIST), "worlds"));
  assert.equal(folder.download.enabled, false);
  assert.equal(folder.delete.enabled, false);
  assert.equal(folder.delete.locked, false);
  assert.deepEqual(folder.restore, OFF);
  assert.deepEqual(lockLine(none), { text: "", delete: false, restore: false });
  assert.deepEqual(lockLine(folder), { text: "", delete: false, restore: false });
});

test("actions for each state without a lock", () => {
  const one = (state: FileState) => {
    const root = buildTree([f("x.txt", state)]);
    return actionsFor(at(root, "x.txt"));
  };
  // default: download and delete; nothing to restore.
  assert.deepEqual(one("default"), { download: YES, delete: YES, restore: OFF });
  // modified: all three.
  assert.deepEqual(one("modified"), { download: YES, delete: YES, restore: YES });
  // deleted: only restore.
  const deleted = one("deleted");
  assert.equal(deleted.download.enabled, false);
  assert.equal(deleted.delete.enabled, false);
  assert.equal(deleted.download.locked || deleted.delete.locked, false);
  assert.deepEqual(deleted.restore, YES);
  // own: download and delete; no default behind it.
  assert.deepEqual(one("own"), { download: YES, delete: YES, restore: OFF });
  for (const s of ["default", "modified", "deleted", "own"] as const) {
    assert.deepEqual(lockLine(one(s)), { text: "", delete: false, restore: false }, s);
  }
});

test("actions for each state with each lock: the lock's sentence, said on the lock line", () => {
  const ND = "x.txt is the open world's file: close the world to delete it.";
  const NR = "x.txt is the open world's file: close the world to restore its default.";
  const one = (state: FileState, locks: { noDelete?: string; noRestore?: string }) => {
    const root = buildTree([f("x.txt", state, 10, locks)]);
    return actionsFor(at(root, "x.txt"));
  };
  const lockedDelete = { enabled: false, why: ND, locked: true };
  const lockedRestore = { enabled: false, why: NR, locked: true };
  // noDelete: delete is held back with its reason, for every file that is there.
  for (const s of ["default", "modified", "own"] as const) {
    const a = one(s, { noDelete: ND });
    assert.deepEqual(a.delete, lockedDelete, s);
    assert.deepEqual(a.download, YES, s);
    assert.deepEqual(lockLine(a), { text: ND, delete: true, restore: false }, s);
  }
  assert.deepEqual(one("modified", { noDelete: ND }).restore, YES);
  // A deleted file is not deleted again: its noDelete says nothing.
  const gone = one("deleted", { noDelete: ND });
  assert.equal(gone.delete.locked, false);
  assert.deepEqual(gone.restore, YES);
  assert.deepEqual(lockLine(gone), { text: "", delete: false, restore: false });
  // noRestore: restore is held back with its reason for a modified or deleted file.
  for (const s of ["modified", "deleted"] as const) {
    const a = one(s, { noRestore: NR });
    assert.deepEqual(a.restore, lockedRestore, s);
    assert.deepEqual(lockLine(a), { text: NR, delete: false, restore: true }, s);
  }
  // A default or own file has nothing to restore: its noRestore says nothing.
  for (const s of ["default", "own"] as const) {
    const a = one(s, { noRestore: NR });
    assert.deepEqual(a.restore, OFF, s);
    assert.deepEqual(lockLine(a), { text: "", delete: false, restore: false }, s);
  }
  // Both: both sentences, delete's first, and both buttons described by the line.
  const both = one("modified", { noDelete: ND, noRestore: NR });
  assert.deepEqual(both.delete, lockedDelete);
  assert.deepEqual(both.restore, lockedRestore);
  assert.deepEqual(lockLine(both), { text: `${ND} ${NR}`, delete: true, restore: true });
});

test("the questions before a delete or a restore, by state", () => {
  const root = buildTree([
    f("worlds\\mine.txt", "own"),
    f("worlds\\a.mcl"),
    f("worlds\\b.mcl", "modified"),
  ]);
  const file = (key: string) => {
    const n = at(root, key);
    assert.ok(n.kind === "file");
    return n;
  };
  assert.equal(
    deleteQuestion(file("worlds\\mine.txt")),
    "Delete “worlds\\mine.txt”? This cannot be undone.",
  );
  assert.equal(
    deleteQuestion(file("worlds\\a.mcl")),
    "Delete “worlds\\a.mcl”? It came with the client: Restore default brings the original back.",
  );
  assert.equal(
    deleteQuestion(file("worlds\\b.mcl")),
    "Delete “worlds\\b.mcl”? It came with the client: Restore default brings the original " +
      "back. Your changes will be lost.",
  );
  assert.equal(
    restoreQuestion(file("worlds\\b.mcl")),
    "Restore the default “worlds\\b.mcl”? Your version will be lost.",
  );
});

test("a refusal: the lead, then the engine's sentence, ended once", () => {
  assert.equal(
    refusalText("“a” was not deleted", "it is open"),
    "“a” was not deleted: it is open.",
  );
  assert.equal(
    refusalText("“a” was not deleted", "a is open, so it cannot be deleted now."),
    "“a” was not deleted: a is open, so it cannot be deleted now.",
  );
  assert.equal(refusalText("“a” was not restored", null), "“a” was not restored.");
});

test("import here: the selected folder, the selected file's folder, or the install folder", () => {
  const root = buildTree(LIST);
  assert.equal(importFolder(null), "");
  assert.equal(importFolder(at(root, "worlds\\plugins")), "worlds\\plugins");
  assert.equal(importFolder(at(root, "worlds\\plugins\\beta.lua")), "worlds\\plugins");
  assert.equal(importFolder(at(root, "readme.txt")), "");
  // A deleted file: its folder.
  assert.equal(importFolder(at(root, "sounds\\bell.wav")), "sounds");
  assert.equal(folderWords(""), "the install folder");
  assert.equal(folderWords("worlds\\plugins"), "worlds\\plugins");
});

test("sizes in bytes, KB and MB, sensibly rounded", () => {
  assert.equal(sizeText(0), "0 bytes");
  assert.equal(sizeText(1), "1 byte");
  assert.equal(sizeText(1023), "1023 bytes");
  assert.equal(sizeText(1536), "1.5 KB");
  assert.equal(sizeText(20 * 1024 + 300), "20 KB");
  assert.equal(sizeText(3.25 * 1024 * 1024), "3.3 MB");
});

test("dates: the local day, with the time when it is today, in the time zone given", () => {
  const now = Date.UTC(2026, 11, 12, 15, 0);
  assert.equal(dateText(Date.UTC(2026, 11, 12, 9, 5), now, "UTC"), "2026-12-12 09:05");
  assert.equal(dateText(Date.UTC(2026, 11, 1, 9, 5), now, "UTC"), "2026-12-01");
  // 02:30 UTC on the 13th is still the 12th in New York (UTC-5): today there, with its time.
  const late = Date.UTC(2026, 11, 13, 2, 30);
  assert.equal(dateText(late, now, "America/New_York"), "2026-12-12 21:30");
  assert.equal(dateText(late, now, "UTC"), "2026-12-13");
  assert.equal(dateText(Date.UTC(2026, 11, 12, 0, 0), now, "UTC"), "2026-12-12 00:00");
  // The store does not know: nothing said.
  assert.equal(dateText(0, now, "UTC"), "");
});

test("each row's name for assistive technology says what the row shows", () => {
  const now = Date.UTC(2026, 11, 12, 15, 0);
  const row = (path: string, state: FileState, size: number, modifiedMs: number): ListedFile => ({
    path,
    size,
    modifiedMs,
    state,
    noDelete: null,
    noRestore: null,
  });
  const root = buildTree([
    row("logs\\example.txt", "own", 2048, Date.UTC(2026, 11, 12, 9, 5)),
    row("readme.txt", "default", 1, Date.UTC(2026, 0, 2)),
    row("notes.txt", "modified", 1, Date.UTC(2026, 0, 2)),
    row("gone.txt", "deleted", 1, Date.UTC(2026, 0, 2)),
    row("a\\b\\c.txt", "own", 1, 0),
    row("d\\e.txt", "default", 1, 0),
    row("m\\x.txt", "modified", 1, 0),
    row("m\\y.txt", "deleted", 1, 0),
  ]);
  assert.equal(
    rowLabel(at(root, "logs\\example.txt"), now, "UTC"),
    "example.txt, 2.0 KB, changed 2026-12-12 09:05",
  );
  assert.equal(
    rowLabel(at(root, "readme.txt"), now, "UTC"),
    "readme.txt, default, 1 byte, changed 2026-01-02",
  );
  assert.equal(
    rowLabel(at(root, "notes.txt"), now, "UTC"),
    "notes.txt, modified, 1 byte, changed 2026-01-02",
  );
  assert.equal(
    rowLabel(at(root, "gone.txt"), now, "UTC"),
    "gone.txt, deleted, 1 byte, changed 2026-01-02",
  );
  assert.equal(rowLabel(at(root, "a\\b\\c.txt"), now, "UTC"), "c.txt, 1 byte");
  assert.equal(rowLabel(at(root, "a"), now, "UTC"), "a, folder");
  assert.equal(rowLabel(at(root, "d"), now, "UTC"), "d, folder, default");
  assert.equal(rowLabel(at(root, "m"), now, "UTC"), "m, folder, 1 modified, 1 deleted");
});

test("a new listing keeps open folders and the selection where they still exist", () => {
  const before = buildTree(LIST);
  const open = new Set(["worlds", "worlds\\plugins", "lua"]);
  const same = keepState(before, open, "worlds\\plugins\\beta.lua");
  assert.deepEqual([...same.open].sort(), ["lua", "worlds", "worlds\\plugins"]);
  assert.equal(same.selected, "worlds\\plugins\\beta.lua");
  // The file and its folder went: the selection moves up to the nearest folder still there.
  const after = buildTree(LIST.filter((x) => !x.path.startsWith("worlds\\plugins\\")));
  const kept = keepState(after, open, "worlds\\plugins\\beta.lua");
  assert.deepEqual([...kept.open].sort(), ["lua", "worlds"]);
  assert.equal(kept.selected, "worlds");
  // A top-level file gone, nothing above it: no selection.
  assert.equal(keepState(after, open, "gone.txt").selected, null);
  assert.equal(keepState(after, open, null).selected, null);
});

test("a file that changes state keeps its selection: deleted, restored, modified", () => {
  const open = new Set(["worlds\\plugins"]);
  const key = "worlds\\plugins\\example_helper.xml";
  const relist = (state: FileState) =>
    buildTree(LIST.map((x) => (x.path.toLowerCase() === key ? { ...x, state } : x)));
  for (const state of ["deleted", "default", "modified"] as const) {
    const root = relist(state);
    const kept = keepState(root, open, key);
    assert.equal(kept.selected, key, state);
    assert.deepEqual([...kept.open], ["worlds\\plugins"], state);
    const n = findNode(root, key);
    assert.ok(n !== null && n.kind === "file" && n.state === state, state);
    assert.equal(
      focusRow(visibleRows(root, new Set(["worlds", ...kept.open])), kept.selected),
      key,
    );
  }
});

test("the tree's one Tab stop: the selected row when shown, otherwise the first", () => {
  const root = buildTree(LIST);
  const rows = visibleRows(root, new Set());
  assert.equal(focusRow(rows, "lua"), "lua");
  assert.equal(focusRow(rows, "lua\\alpha.lua"), "logs");
  assert.equal(focusRow(rows, null), "logs");
  assert.equal(focusRow([], null), null);
});
