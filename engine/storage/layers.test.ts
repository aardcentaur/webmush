// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The two layers. Bundle read; write-over;
// delete-hides; a new bundle updating untouched files and not touched ones.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { BundleEntry } from "../api/storage.ts";
import { MemoryBackend } from "./memory-backend.ts";
import { Store } from "./store.ts";
import { bytes, err, memoryStore, ok, read, str, write } from "./support.test.ts";

const L = "C:\\MUSHclient\\";

function bundle(version: string): BundleEntry[] {
  return [
    { path: "lua\\keep.lua", kind: "file", data: bytes(`keep ${version}`), modifiedMs: 1000 },
    { path: "lua\\edit.lua", kind: "file", data: bytes(`edit ${version}`) },
    { path: "lua\\gone.lua", kind: "file", data: bytes(`gone ${version}`) },
    { path: "worlds/plugins/stock.xml", kind: "file", data: bytes(`<stock ${version}/>`) },
    { path: "sounds\\empty", kind: "folder" },
  ];
}

test("bundle files read as files; they take no backend file", async () => {
  const { store } = await memoryStore(bundle("v1"), { poolTarget: 8 });
  assert.equal(read(store, L + "lua\\keep.lua"), "keep v1");
  assert.equal(read(store, "lua/KEEP.LUA"), "keep v1");
  const s = ok(store.stat(L + "lua\\keep.lua"));
  assert.deepEqual([s.kind, s.layer, s.size, s.modifiedMs], ["file", "bundle", 7, 1000]);
  assert.deepEqual(
    ok(store.readdir(L + "lua\\*.lua")).map((e) => e.name),
    ["edit.lua", "gone.lua", "keep.lua"],
  );
  assert.equal(ok(store.stat(L + "sounds\\empty")).kind, "folder");
  const u = await store.usage();
  assert.deepEqual([u.bundleFiles, u.slots, u.files], [4, 8, 0]);
  // read-only open does not copy
  const f = ok(store.open(L + "lua\\keep.lua", "rb"));
  const buf = new Uint8Array(4);
  assert.equal(str(buf.subarray(0, ok(store.read(f, buf)))), "keep");
  ok(store.close(f));
  assert.equal(ok(store.stat(L + "lua\\keep.lua")).layer, "bundle");
});

test("write-over: a written bundle file is the player's copy; the bundle's is hidden", async () => {
  const { store } = await memoryStore(bundle("v1"));
  // r+ keeps the content (copy-up)
  const f = ok(store.open(L + "lua\\edit.lua", "r+b"));
  ok(store.seek(f, 0, "end"));
  ok(store.write(f, bytes(" changed")));
  ok(store.close(f));
  assert.equal(read(store, L + "lua\\edit.lua"), "edit v1 changed");
  assert.equal(ok(store.stat(L + "lua\\edit.lua")).layer, "player");
  // w replaces
  write(store, L + "worlds\\plugins\\stock.xml", "<mine/>");
  assert.equal(read(store, L + "worlds\\plugins\\stock.xml"), "<mine/>");
  // a handle reading the bundle's copy follows the copy-up
  const r = ok(store.open(L + "lua\\keep.lua", "rb"));
  const w = ok(store.open(L + "lua\\keep.lua", "r+b"));
  ok(store.write(w, bytes("KEEP")));
  ok(store.close(w));
  const buf = new Uint8Array(16);
  assert.equal(str(buf.subarray(0, ok(store.read(r, buf)))), "KEEP v1");
  ok(store.close(r));
});

test("delete-hides: a removed bundle file stays removed, also after a restart; it can be made again", async () => {
  const backend = new MemoryBackend();
  const { store } = await memoryStore(bundle("v1"), {}, backend);
  ok(store.remove(L + "lua\\gone.lua"));
  assert.equal(err(store.open(L + "lua\\gone.lua", "r")).errno, 2);
  assert.ok(!ok(store.readdir(L + "lua\\*")).some((e) => e.name === "gone.lua"));
  assert.equal(err(store.remove(L + "lua\\gone.lua")).errno, 2);
  await store.shutdown();
  const again = await Store.open(backend, bundle("v1"));
  assert.equal(err(again.stat(L + "lua\\gone.lua")).errno, 2);
  write(again, L + "lua\\gone.lua", "back");
  assert.equal(read(again, L + "lua\\gone.lua"), "back");
  // a removed player copy of a bundle file also hides the bundle's
  write(again, L + "lua\\keep.lua", "mine");
  ok(again.remove(L + "lua\\keep.lua"));
  assert.equal(err(again.stat(L + "lua\\keep.lua")).errno, 2);
});

test("a new bundle updates the files the player did not change, and only those", async () => {
  const backend = new MemoryBackend();
  const { store } = await memoryStore(bundle("v1"), {}, backend);
  write(store, L + "lua\\edit.lua", "player's edit");
  ok(store.remove(L + "lua\\gone.lua"));
  await store.shutdown();
  const v2 = [
    ...bundle("v2"),
    {
      path: "lua\\new.lua",
      kind: "file" as const,
      data: bytes("new v2"),
    },
  ];
  const s2 = await Store.open(backend, v2);
  assert.equal(read(s2, L + "lua\\keep.lua"), "keep v2", "untouched: updated");
  assert.equal(read(s2, L + "lua\\edit.lua"), "player's edit", "changed: the player's");
  assert.equal(err(s2.stat(L + "lua\\gone.lua")).errno, 2, "removed: stays removed");
  assert.equal(read(s2, L + "lua\\new.lua"), "new v2", "new in the bundle: appears");
});

test("bundle folders: removing, making again (not merged), renaming with their contents", async () => {
  const backend = new MemoryBackend();
  const { store } = await memoryStore(bundle("v1"), {}, backend);
  assert.equal(err(store.rmdir(L + "lua")).errno, 41, "not empty");
  for (const n of ["keep", "edit", "gone"]) ok(store.remove(L + `lua\\${n}.lua`));
  ok(store.rmdir(L + "lua"));
  assert.equal(err(store.stat(L + "lua")).errno, 2);
  ok(store.mkdir(L + "lua"));
  assert.deepEqual(
    err(store.readdir(L + "lua\\*.lua")).errno,
    2,
    "the bundle's files do not come back",
  );
  await store.shutdown();
  const s2 = await Store.open(backend, bundle("v2"));
  assert.equal(err(s2.readdir(L + "lua\\*.lua")).errno, 2, "not even with a new bundle");
  // rename a bundle folder with a player file inside
  write(s2, L + "worlds\\plugins\\mine.xml", "<mine/>");
  ok(s2.rename(L + "worlds\\plugins", L + "worlds\\plugins-old"));
  assert.equal(err(s2.stat(L + "worlds\\plugins")).errno, 2);
  assert.equal(read(s2, L + "worlds\\plugins-old\\stock.xml"), "<stock v2/>");
  assert.equal(read(s2, L + "worlds\\plugins-old\\mine.xml"), "<mine/>");
  assert.equal(read(s2, L + "worlds\\plugins-old\\state\\..\\mine.xml"), "<mine/>");
  await s2.shutdown();
  const s3 = await Store.open(backend, bundle("v3"));
  assert.equal(err(s3.stat(L + "worlds\\plugins\\stock.xml")).errno, 2);
  assert.equal(
    read(s3, L + "worlds\\plugins-old\\stock.xml"),
    "<stock v2/>",
    "the moved copy is the player's",
  );
  ok(s3.rename(L + "worlds\\plugins-old", L + "worlds\\plugins"));
  assert.equal(read(s3, L + "worlds\\plugins\\mine.xml"), "<mine/>");
});

test("export: the player layer by default, the merged view on request", async () => {
  const { store } = await memoryStore(bundle("v1"));
  write(store, L + "lua\\edit.lua", "mine");
  ok(store.mkdir(L + "lua\\sub"));
  const player = ok(await store.exportFolder(L + "lua"));
  assert.deepEqual(
    player.map((e) => [e.path, e.kind, e.data && str(e.data)]),
    [
      ["edit.lua", "file", "mine"],
      ["sub", "folder", undefined],
    ],
  );
  const merged = ok(await store.exportFolder(L + "lua", { layers: "merged" }));
  assert.deepEqual(
    merged.map((e) => e.path),
    ["edit.lua", "gone.lua", "keep.lua", "sub"],
  );
  assert.equal(str(merged[0]!.data!), "mine");
  assert.equal(err(await store.exportFolder(L + "nope")).errno, 2);
});
