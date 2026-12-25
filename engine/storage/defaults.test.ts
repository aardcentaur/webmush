// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The files that come with the client: how each file stands against them,
// the record of what each changed or deleted one started from, the sweep at
// start, the deleted ones listed, restored, the files kept as the player's
// own copied in at start, the bundle's flags, the page's helpers, a limited
// browser's budget, and a killed page at every point.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { BundleEntry, FileStat, StorageError } from "../api/storage.ts";
import { packBundle, unpackBundle } from "./bundle.ts";
import { decodeRecord, DEFAULTS_RECORD, hash64 } from "./defaults.ts";
import { EACCES, EEXIST, EMFILE, ENOENT, isError, plainReason } from "./errors.ts";
import { fakeOrigin } from "./fake-opfs.ts";
import { limitHandles } from "./handle-limit.ts";
import { MemoryBackend, replay } from "./memory-backend.ts";
import { openOpfsBackend } from "./opfs-backend.ts";
import { Store } from "./store.ts";
import { bytes, err, memoryStore, ok, read, str, write } from "./support.test.ts";
import { deleteFile, listExportOnly, listFiles, restoreDefault } from "./transfer.ts";
import { ExportOnlyStore } from "./export-only.ts";

const L = "C:\\MUSHclient\\";
const RECORD = L + DEFAULTS_RECORD;

function bundle(version: string, extra: BundleEntry[] = []): BundleEntry[] {
  return [
    { path: "lua\\a.lua", kind: "file", data: bytes(`a ${version}`), modifiedMs: 1000 },
    { path: "lua\\b.lua", kind: "file", data: bytes(`b ${version}`), modifiedMs: 2000 },
    { path: "lua\\sub\\c.lua", kind: "file", data: bytes(`c ${version}`), modifiedMs: 3000 },
    { path: "lua\\sub\\d.lua", kind: "file", data: bytes(`d ${version}`), modifiedMs: 4000 },
    { path: "worlds\\plugins\\p.xml", kind: "file", data: bytes(`<p ${version}/>`) },
    ...extra,
  ];
}

const KEEP: BundleEntry = {
  path: "docs\\Kept.txt",
  kind: "file",
  data: bytes("kept v1"),
  modifiedMs: 5000,
  keep: true,
};

const key = (rel: string) => (L + rel).toUpperCase();
const origin = (s: Store, rel: string) => (ok(s.stat(L + rel)) as FileStat).origin;
const entry = (s: Store, rel: string) => s.defaultsRecord().get(key(rel));
const keys = (s: Store) => [...s.defaultsRecord().keys()].sort();

/** The record's file as the store wrote it. */
function recordFile(s: Store): ReturnType<typeof decodeRecord> {
  const data = s.readFile(RECORD);
  return isError(data) ? null : decodeRecord(str(data));
}

test("FNV-1a 64: the published values", () => {
  assert.equal(hash64(new Uint8Array(0)), "cbf29ce484222325");
  assert.equal(hash64(bytes("a")), "af63dc4c8601ec8c");
  assert.equal(hash64(bytes("foobar")), "85944171f73967e8");
});

test("origin of each kind of file and folder", async () => {
  const { store } = await memoryStore(bundle("v1"));
  assert.equal(origin(store, "lua\\a.lua"), "default");
  write(store, L + "lua\\b.lua", "mine");
  assert.equal(origin(store, "lua\\b.lua"), "modified");
  assert.equal(ok(store.stat(L + "lua\\b.lua")).layer, "player");
  write(store, L + "lua\\own.lua", "own");
  assert.equal(origin(store, "lua\\own.lua"), "own");
  write(store, L + "lua\\own.lua:meta", "stream");
  assert.equal(origin(store, "lua\\own.lua:meta"), "own");
  assert.equal(origin(store, "lua"), "default", "a bundle folder merged with the player's");
  assert.equal(origin(store, "lua\\sub"), "default", "a bundle folder only the bundle has");
  ok(store.mkdir(L + "mine"));
  assert.equal(origin(store, "mine"), "own");
  assert.equal(origin(store, "."), "default", "the install folder");
  // the record file itself
  assert.equal(origin(store, DEFAULTS_RECORD), "own");
  // a folder removed and made again is the player's own
  for (const n of ["c", "d"]) ok(store.remove(L + `lua\\sub\\${n}.lua`));
  ok(store.rmdir(L + "lua\\sub"));
  ok(store.mkdir(L + "lua\\sub"));
  assert.equal(origin(store, "lua\\sub"), "own");
  // a file written there, where a default was, is that default modified
  write(store, L + "lua\\sub\\c.lua", "mine again");
  assert.equal(origin(store, "lua\\sub\\c.lua"), "modified");
});

test("the record: written at a write-over, a removal, a rename, a case-only rename and an import's replacement", async () => {
  const v1 = bundle("v1");
  const { store } = await memoryStore(v1);
  assert.equal(store.stat(RECORD).kind, "error", "no record while nothing is hidden");
  const want = (data: string) => ({
    size: data.length,
    hash: hash64(bytes(data)),
    pristine: false,
  });
  // r+ keeps the content
  const f = ok(store.open(L + "lua\\a.lua", "r+b"));
  assert.deepEqual(entry(store, "lua\\a.lua"), want("a v1"), "at the open");
  ok(store.write(f, bytes("A")));
  ok(store.close(f));
  ok(store.remove(L + "lua\\b.lua"));
  ok(store.rename(L + "lua\\sub\\c.lua", L + "lua\\moved.lua"));
  ok(store.rename(L + "lua\\sub\\d.lua", L + "lua\\sub\\D.LUA"));
  ok(
    await store.importEntries(
      L + "worlds",
      [{ path: "plugins\\p.xml", kind: "file", data: bytes("<mine/>") }],
      { replace: true },
    ),
  );
  assert.deepEqual(
    keys(store),
    [
      "lua\\a.lua",
      "lua\\b.lua",
      "lua\\sub\\c.lua",
      "lua\\sub\\d.lua",
      "worlds\\plugins\\p.xml",
    ].map(key),
  );
  assert.deepEqual(entry(store, "lua\\sub\\d.lua"), want("d v1"));
  assert.deepEqual(entry(store, "worlds\\plugins\\p.xml"), want("<p v1/>"));
  // the file holds the same
  assert.deepEqual(recordFile(store), store.defaultsRecord());
  const text = read(store, RECORD);
  assert.match(text, /^\{"version":1,"files":\{/);
  // a file the player made that hides nothing is not in it
  write(store, L + "lua\\new.lua", "new");
  assert.equal(entry(store, "lua\\new.lua"), undefined);
});

test("the record survives a restart and keeps what the default was, under a newer bundle too", async () => {
  const backend = new MemoryBackend();
  const { store } = await memoryStore(bundle("v1"), {}, backend);
  write(store, L + "lua\\a.lua", "mine");
  ok(store.remove(L + "lua\\b.lua"));
  const before = store.defaultsRecord();
  const recordBytes = read(store, RECORD);
  const recordTime = ok(store.stat(RECORD)).modifiedMs;
  await store.shutdown();
  const again = await Store.open(backend, bundle("v1"));
  assert.deepEqual(again.defaultsRecord(), before);
  assert.equal(read(again, RECORD), recordBytes, "nothing changed: not written");
  assert.equal(ok(again.stat(RECORD)).modifiedMs, recordTime);
  await again.shutdown();
  const v2 = await Store.open(backend, bundle("v2"));
  assert.deepEqual(v2.defaultsRecord(), before, "what it started from: v1");
  assert.equal(entry(v2, "lua\\a.lua")!.hash, hash64(bytes("a v1")));
});

test("the sweep: a missing record, a damaged one, a modified file with no entry, a folder removed or renamed, stale entries", async () => {
  const backend = new MemoryBackend();
  const { store } = await memoryStore(bundle("v1"), {}, backend);
  write(store, L + "lua\\a.lua", "mine");
  ok(store.remove(L + "lua\\b.lua"));
  // a folder renamed: its defaults are noted at the next start, or as the rename copies them
  ok(store.rename(L + "lua\\sub", L + "lua\\sub2"));
  // the record removed: as an older WebMUSH would leave a store
  ok(store.remove(RECORD));
  await store.shutdown();
  const s2 = await Store.open(backend, bundle("v2"));
  assert.deepEqual(
    keys(s2),
    ["lua\\a.lua", "lua\\b.lua", "lua\\sub\\c.lua", "lua\\sub\\d.lua"].map(key),
  );
  // rebuilt from the bundle as it is now: the best guess
  assert.equal(entry(s2, "lua\\a.lua")!.hash, hash64(bytes("a v2")));
  assert.deepEqual(recordFile(s2), s2.defaultsRecord());
  // garbage in the file
  write(s2, RECORD, "not json {");
  await s2.shutdown();
  const s3 = await Store.open(backend, bundle("v2"));
  assert.deepEqual(
    keys(s3),
    ["lua\\a.lua", "lua\\b.lua", "lua\\sub\\c.lua", "lua\\sub\\d.lua"].map(key),
  );
  assert.deepEqual(recordFile(s3), s3.defaultsRecord());
  // valid JSON of another version
  write(s3, RECORD, '{"version":2,"files":{}}');
  await s3.shutdown();
  const s4 = await Store.open(backend, bundle("v2"));
  assert.equal(keys(s4).length, 4);
  assert.deepEqual(recordFile(s4), s4.defaultsRecord());
  await s4.shutdown();
  // a bundle that no longer has b.lua nor the sub folder: those entries go
  const fewer = bundle("v3").filter((e) => e.path === "lua\\a.lua");
  const s5 = await Store.open(backend, fewer);
  assert.deepEqual(keys(s5), [key("lua\\a.lua")]);
  assert.deepEqual(recordFile(s5), s5.defaultsRecord());
});

test("defaults gone with a renamed folder are in the record at once and after a restart", async () => {
  const backend = new MemoryBackend();
  const { store } = await memoryStore(bundle("v1"), {}, backend);
  ok(store.rename(L + "lua\\sub", L + "lua\\sub2"));
  assert.deepEqual(keys(store), ["lua\\sub\\c.lua", "lua\\sub\\d.lua"].map(key));
  assert.equal(origin(store, "lua\\sub2\\c.lua"), "own");
  await store.shutdown();
  const again = await Store.open(backend, bundle("v1"));
  assert.deepEqual(keys(again), ["lua\\sub\\c.lua", "lua\\sub\\d.lua"].map(key));
  assert.deepEqual(recordFile(again), again.defaultsRecord());
});

test("the record is never read nor written in a store opened only to read its headers", async () => {
  const backend = new MemoryBackend();
  const { store } = await memoryStore(bundle("v1", [KEEP]), {}, backend);
  ok(store.remove(L + "lua\\a.lua"));
  await store.shutdown();
  backend.log = [];
  const ro = await Store.open(backend, bundle("v1", [KEEP]), {
    poolTarget: 0,
    maxSpare: 0,
    readOnly: true,
  });
  assert.equal(ro.defaultsRecord().size, 0);
  assert.equal(ro.stat(L + "docs\\Kept.txt").kind, "file");
  assert.deepEqual(
    backend.log.filter((op) => op.kind === "write"),
    [],
    "nothing written: no record, no copy",
  );
});

test("deletedDefaults: a deleted file, under a removed, a renamed and a remade folder; a player's folder or file there is not listed", async () => {
  const { store } = await memoryStore(
    bundle("v1", [
      { path: "docs\\x\\one.txt", kind: "file", data: bytes("one"), modifiedMs: 7000 },
      { path: "docs\\y\\two.txt", kind: "file", data: bytes("two!"), modifiedMs: 8000 },
      { path: "docs\\z\\three.txt", kind: "file", data: bytes("3"), modifiedMs: 9000 },
      { path: "docs\\Taken.txt", kind: "file", data: bytes("t") },
      { path: "docs\\w\\four.txt", kind: "file", data: bytes("4") },
    ]),
  );
  ok(store.remove(L + "lua\\b.lua"));
  write(store, L + "lua\\a.lua", "modified, not deleted");
  // a removed folder
  ok(store.remove(L + "docs\\x\\one.txt"));
  ok(store.rmdir(L + "docs\\x"));
  // a renamed folder
  ok(store.rename(L + "docs\\y", L + "docs\\y2"));
  // a folder made again
  ok(store.remove(L + "docs\\z\\three.txt"));
  ok(store.rmdir(L + "docs\\z"));
  ok(store.mkdir(L + "docs\\Z"));
  // a name now taken by a player's folder
  ok(store.remove(L + "docs\\Taken.txt"));
  ok(store.mkdir(L + "docs\\taken.txt"));
  // a player's file where a folder above was
  ok(store.remove(L + "docs\\w\\four.txt"));
  ok(store.rmdir(L + "docs\\w"));
  write(store, L + "docs\\w", "a file");
  assert.deepEqual(ok(store.deletedDefaults(L)), [
    { path: L + "docs\\x\\one.txt", size: 3, modifiedMs: 7000 },
    { path: L + "docs\\y\\two.txt", size: 4, modifiedMs: 8000 },
    { path: L + "docs\\z\\three.txt", size: 1, modifiedMs: 9000 },
    { path: L + "lua\\b.lua", size: 4, modifiedMs: 2000 },
  ]);
  assert.deepEqual(
    ok(store.deletedDefaults(L + "docs\\Y")).map((d) => d.path),
    [L + "docs\\y\\two.txt"],
  );
  assert.deepEqual(ok(store.deletedDefaults(L + "nothing")), []);
  assert.deepEqual(ok(store.deletedDefaults(L + "lua\\a.lua")), []);
});

test("deletedDefaults of a thousand defaults with half deleted lists quickly", async () => {
  const many: BundleEntry[] = [];
  for (let i = 0; i < 1000; i++) {
    many.push({ path: `big\\d${i % 10}\\f${i}.txt`, kind: "file", data: new Uint8Array(1000) });
  }
  const { store } = await memoryStore(many, { poolTarget: 8 });
  for (let i = 0; i < 1000; i += 2) {
    ok(store.remove(`${L}big\\d${i % 10}\\f${i}.txt`));
    if (store.roomForNewFiles() < 4) await store.prepare(64);
  }
  const t = performance.now();
  const gone = ok(store.deletedDefaults(L));
  const ms = performance.now() - t;
  assert.equal(gone.length, 500);
  assert.ok(ms < 500, `${ms} ms`);
});

test("restoreDefault: a deletion mark; a player's copy (no mark left); an open file refused", async () => {
  const backend = new MemoryBackend();
  const { store } = await memoryStore(bundle("v1"), {}, backend);
  ok(store.remove(L + "lua\\b.lua"));
  const marks = store.markCount();
  ok(store.restoreDefault(L + "lua\\b.lua"));
  assert.equal(read(store, L + "lua\\b.lua"), "b v1");
  assert.equal(ok(store.stat(L + "lua\\b.lua")).layer, "bundle");
  assert.equal(store.markCount(), marks - 1);
  assert.equal(entry(store, "lua\\b.lua"), undefined);
  write(store, L + "lua\\a.lua", "mine");
  const marksNow = store.markCount();
  const f = ok(store.open(L + "lua\\a.lua", "rb"));
  assert.equal(err(store.restoreDefault(L + "lua\\a.lua")).errno, EACCES);
  assert.equal(read(store, L + "lua\\a.lua"), "mine", "nothing changed");
  ok(store.close(f));
  ok(store.restoreDefault(L + "LUA\\A.LUA"));
  assert.equal(read(store, L + "lua\\a.lua"), "a v1");
  assert.equal(origin(store, "lua\\a.lua"), "default");
  assert.equal(store.markCount(), marksNow, "no mark left");
  assert.deepEqual(keys(store), []);
  assert.deepEqual(recordFile(store), new Map());
  // already the default: nothing done
  backend.log = [];
  ok(store.restoreDefault(L + "lua\\a.lua"));
  assert.deepEqual(backend.log, []);
  // no default there
  assert.equal(err(store.restoreDefault(L + "lua\\nothing.lua")).errno, ENOENT);
  assert.equal(err(store.restoreDefault(L + "lua")).errno, ENOENT, "a folder of the bundle");
  write(store, L + "lua\\own.lua", "own");
  assert.equal(err(store.restoreDefault(L + "lua\\own.lua")).errno, ENOENT);
  // a player's folder where the default was
  ok(store.remove(L + "lua\\b.lua"));
  ok(store.mkdir(L + "lua\\b.lua"));
  backend.log = [];
  assert.equal(err(store.restoreDefault(L + "lua\\b.lua")).errno, EEXIST);
  assert.deepEqual(backend.log, [], "nothing changed");
  assert.equal(ok(store.stat(L + "lua\\b.lua")).kind, "folder");
  // after a restore a new bundle updates the file again
  await store.shutdown();
  const v2 = await Store.open(backend, bundle("v2"));
  assert.equal(read(v2, L + "lua\\a.lua"), "a v2");
});

test("restoreDefault under a removed folder: only that file comes back, as a copy that counts as the default", async () => {
  const backend = new MemoryBackend();
  const { store } = await memoryStore(bundle("v1"), {}, backend);
  for (const n of ["c", "d"]) ok(store.remove(L + `lua\\sub\\${n}.lua`));
  ok(store.rmdir(L + "lua\\sub"));
  ok(store.restoreDefault(L + "lua\\sub\\c.lua"));
  assert.equal(read(store, L + "lua\\sub\\c.lua"), "c v1");
  const st = ok(store.stat(L + "lua\\sub\\c.lua"));
  assert.deepEqual([st.origin, st.layer, st.modifiedMs], ["default", "player", 3000]);
  assert.equal(err(store.stat(L + "lua\\sub\\d.lua")).errno, ENOENT, "not its neighbour");
  assert.deepEqual(entry(store, "lua\\sub\\c.lua"), {
    size: 4,
    hash: hash64(bytes("c v1")),
    pristine: true,
  });
  assert.deepEqual(
    ok(store.deletedDefaults(L + "lua")).map((d) => d.path),
    [L + "lua\\sub\\d.lua"],
  );
  // kept across a restart, and a newer bundle does not replace the copy
  await store.shutdown();
  const v2 = await Store.open(backend, bundle("v2"));
  assert.equal(read(v2, L + "lua\\sub\\c.lua"), "c v1");
  assert.equal(origin(v2, "lua\\sub\\c.lua"), "default");
  assert.equal(entry(v2, "lua\\sub\\c.lua")!.pristine, true);
  // the first write makes it modified
  const f = ok(v2.open(L + "lua\\sub\\c.lua", "ab"));
  ok(v2.close(f));
  assert.equal(origin(v2, "lua\\sub\\c.lua"), "modified");
  assert.equal(recordFile(v2)!.get(key("lua\\sub\\c.lua"))!.pristine, false);
  // restoring a modified file under the remade folder replaces it with the default again
  write(v2, L + "lua\\sub\\c.lua", "changed");
  ok(v2.restoreDefault(L + "lua\\sub\\c.lua"));
  assert.equal(read(v2, L + "lua\\sub\\c.lua"), "c v2");
  assert.equal(origin(v2, "lua\\sub\\c.lua"), "default");
});

test("restoreDefault under a folder made again, under a renamed folder, and with a file where its folder was", async () => {
  const { store } = await memoryStore(bundle("v1"));
  for (const n of ["c", "d"]) ok(store.remove(L + `lua\\sub\\${n}.lua`));
  ok(store.rmdir(L + "lua\\sub"));
  ok(store.mkdir(L + "lua\\sub"));
  write(store, L + "lua\\sub\\mine.txt", "mine");
  ok(store.restoreDefault(L + "lua\\sub\\d.lua"));
  assert.equal(read(store, L + "lua\\sub\\d.lua"), "d v1");
  assert.equal(read(store, L + "lua\\sub\\mine.txt"), "mine");
  assert.equal(err(store.stat(L + "lua\\sub\\c.lua")).errno, ENOENT);
  // renamed: the source path is marked; one file comes back there
  ok(store.rename(L + "worlds\\plugins", L + "worlds\\plugins-old"));
  ok(store.restoreDefault(L + "worlds\\plugins\\p.xml"));
  assert.equal(read(store, L + "worlds\\plugins\\p.xml"), "<p v1/>");
  assert.equal(read(store, L + "worlds\\plugins-old\\p.xml"), "<p v1/>");
  assert.equal(err(store.stat(L + "worlds\\plugins\\state")).errno, ENOENT);
  // a file of the player's where a folder above was
  ok(store.rename(L + "lua\\sub", L + "lua\\sub-old"));
  write(store, L + "lua\\sub", "a file");
  assert.equal(err(store.restoreDefault(L + "lua\\sub\\c.lua")).errno, EEXIST);
  assert.equal(read(store, L + "lua\\sub"), "a file");
});

test("files kept as the player's own: copied in once at start, pristine, not again after a deletion, not replaced by a newer bundle", async () => {
  const backend = new MemoryBackend();
  const { store } = await memoryStore(bundle("v1", [KEEP]), {}, backend);
  const st = ok(store.stat(L + "docs\\kept.txt"));
  assert.deepEqual(
    [st.layer, st.origin, st.modifiedMs, st.name],
    ["player", "default", 5000, "Kept.txt"],
  );
  assert.equal(entry(store, "docs\\Kept.txt")!.pristine, true);
  assert.equal(recordFile(store)!.get(key("docs\\Kept.txt"))!.pristine, true);
  await store.shutdown();
  const v2 = await Store.open(backend, bundle("v2", [{ ...KEEP, data: bytes("kept v2") }]));
  assert.equal(read(v2, L + "docs\\kept.txt"), "kept v1", "not replaced");
  assert.equal(origin(v2, "docs\\kept.txt"), "default");
  write(v2, L + "docs\\kept.txt", "edited");
  assert.equal(origin(v2, "docs\\kept.txt"), "modified");
  ok(v2.remove(L + "docs\\kept.txt"));
  await v2.shutdown();
  const v3 = await Store.open(backend, bundle("v3", [{ ...KEEP, data: bytes("kept v3") }]));
  assert.equal(err(v3.stat(L + "docs\\kept.txt")).errno, ENOENT, "deleted stays deleted");
  ok(v3.restoreDefault(L + "docs\\kept.txt"));
  assert.equal(read(v3, L + "docs\\kept.txt"), "kept v3");
  await v3.shutdown();
  // restored, it is the bundle's: the next start copies it in again
  const v4 = await Store.open(backend, bundle("v4", [{ ...KEEP, data: bytes("kept v4") }]));
  assert.equal(read(v4, L + "docs\\kept.txt"), "kept v4");
  assert.equal(ok(v4.stat(L + "docs\\kept.txt")).layer, "player");
  await v4.shutdown();
  const v5 = await Store.open(backend, bundle("v5", [{ ...KEEP, data: bytes("kept v5") }]));
  assert.equal(read(v5, L + "docs\\kept.txt"), "kept v4");
});

test("a kept file the budget refuses is skipped, said once, and copied at a later start", async () => {
  const o = fakeOrigin();
  // a store filled to its budget at a limit of 40, the kept file not yet in the bundle
  const env = limitHandles(o.env, 40);
  const s1 = await Store.open(await openOpfsBackend(env), [], { poolTarget: 8, packs: false });
  err(await s1.prepare(100));
  let made = 0;
  for (;;) {
    const r = s1.writeFile(`${L}logs\\f${made}.txt`, bytes("x"));
    if (r === undefined) {
      made++;
      continue;
    }
    if (r.errno === EMFILE) break;
    await s1.prepare(1);
  }
  await s1.shutdown();
  const lines: string[] = [];
  const s2 = await Store.open(await openOpfsBackend(limitHandles(o.env, 40)), [KEEP], {
    poolTarget: 8,
    packs: false,
    onLimit: (l) => lines.push(l),
  });
  assert.equal(ok(s2.stat(L + "docs\\Kept.txt")).layer, "bundle", "not copied");
  const said = lines.filter((l) => /kept as the player's own/.test(l));
  assert.equal(said.length, 1, JSON.stringify(lines));
  assert.equal(entry(s2, "docs\\Kept.txt"), undefined);
  for (let i = 0; i < 6; i++) ok(s2.remove(`${L}logs\\f${i}.txt`));
  await s2.shutdown();
  const s3 = await Store.open(await openOpfsBackend(limitHandles(o.env, 40)), [KEEP], {
    poolTarget: 8,
    packs: false,
  });
  const st = ok(s3.stat(L + "docs\\Kept.txt"));
  assert.deepEqual([st.layer, st.origin], ["player", "default"]);
});

test("a store open only to be copied out: its files listed as the player's own, nothing written", async () => {
  const backend = new MemoryBackend();
  const { store } = await memoryStore([], {}, backend);
  write(store, L + "logs\\x.txt", "x");
  await store.shutdown();
  backend.log = [];
  const eo = await ExportOnlyStore.open({
    files: [...backend.files.keys()],
    opened: 0,
    read: (ns, part) => {
      const out = new Map();
      for (const n of ns) {
        const f = backend.files.get(n)!;
        const data = f.buf.slice(0, part === "header" ? Math.min(f.len, 4096) : f.len);
        out.set(n, { data, size: f.len });
      }
      return Promise.resolve(out);
    },
    close: () => Promise.resolve(),
  });
  assert.deepEqual(
    (await eo.list()).map((f) => f.path),
    [L + "logs\\x.txt"],
  );
  assert.deepEqual(
    (await listExportOnly(eo)).map((f) => [f.path, f.state]),
    [["logs\\x.txt", "own"]],
  );
  assert.deepEqual(backend.log, []);
});

test("bundle flags: keep round-trips; a bundle packed before them reads as no flags", () => {
  const entries: BundleEntry[] = [
    { path: "a.txt", kind: "file", data: bytes("a"), modifiedMs: 1 },
    { path: "k.txt", kind: "file", data: bytes("k"), modifiedMs: 2, keep: true },
    { path: "d", kind: "folder", modifiedMs: 3 },
  ];
  const back = unpackBundle(packBundle(entries));
  assert.ok(Array.isArray(back));
  assert.deepEqual(
    back.map((e) => [e.path, e.keep === true]),
    [
      ["a.txt", false],
      ["k.txt", true],
      ["d", false],
    ],
  );
  assert.equal("keep" in back[0]!, false);
  // a file packed without flags has 0 in the second byte of every index
  // record, and reads as no flags
  const old = packBundle(entries.map(({ keep: _k, ...e }) => e));
  let p = 24;
  for (let n = 0; n < entries.length; n++) {
    assert.equal(old[p + 1], 0);
    p += 20 + entries[n]!.path.length;
  }
  const read0 = unpackBundle(old);
  assert.ok(Array.isArray(read0));
  assert.ok(read0.every((e) => e.keep === undefined));
  // the keep flag is bit 0 of that byte
  const kept = packBundle([entries[1]!]);
  assert.equal(kept[25], 1);
});

test("listFiles: each file's state; with deleted, the deleted defaults merged in, sorted", async () => {
  const { store } = await memoryStore(bundle("v1"));
  write(store, L + "lua\\a.lua", "mine");
  ok(store.remove(L + "lua\\b.lua"));
  write(store, L + "lua\\own.lua", "own");
  const plain = ok(listFiles(store, "lua"));
  assert.deepEqual(
    plain.map((f) => [f.path, f.layer, f.state]),
    [
      ["lua\\a.lua", "player", "modified"],
      ["lua\\own.lua", "player", "own"],
      ["lua\\sub\\c.lua", "bundle", "default"],
      ["lua\\sub\\d.lua", "bundle", "default"],
    ],
  );
  const all = ok(listFiles(store, "lua", { deleted: true }));
  assert.deepEqual(
    all.map((f) => [f.path, f.layer, f.state, f.size, f.modifiedMs]),
    [
      ["lua\\a.lua", "player", "modified", 4, ok(store.stat(L + "lua\\a.lua")).modifiedMs],
      ["lua\\b.lua", "bundle", "deleted", 4, 2000],
      ["lua\\own.lua", "player", "own", 3, ok(store.stat(L + "lua\\own.lua")).modifiedMs],
      ["lua\\sub\\c.lua", "bundle", "default", 4, 3000],
      ["lua\\sub\\d.lua", "bundle", "default", 4, 4000],
    ],
  );
  // the whole install folder lists the record as the player's own
  assert.ok(ok(listFiles(store)).some((f) => f.path === DEFAULTS_RECORD && f.state === "own"));
});

test("deleteFile: a default file leaves a mark; a kept path refused with its reason; a folder and an open file refused", async () => {
  const { store } = await memoryStore(bundle("v1"));
  ok(deleteFile(store, "lua\\b.lua"));
  assert.equal(err(store.stat(L + "lua\\b.lua")).errno, ENOENT);
  assert.equal(store.markCount(), 1);
  assert.ok(entry(store, "lua\\b.lua") !== undefined);
  const reason = "lua\\a.lua is the open world's file: close the world to delete it.";
  const kept = err(deleteFile(store, "lua\\a.lua", [{ path: L + "LUA\\A.LUA", reason }]));
  assert.equal(kept.errno, EACCES);
  assert.equal(plainReason(kept), reason);
  assert.equal(read(store, L + "lua\\a.lua"), "a v1");
  assert.equal(err(deleteFile(store, "lua\\sub")).errno, EACCES);
  const f = ok(store.open(L + "lua\\a.lua", "rb"));
  assert.match(plainReason(err(deleteFile(store, "lua\\a.lua"))), /is open/);
  ok(store.close(f));
});

test("restoreDefault of the page: the store's refusals as plain sentences", async () => {
  const { store } = await memoryStore(bundle("v1"));
  ok(deleteFile(store, "lua\\b.lua"));
  ok(restoreDefault(store, "lua\\b.lua"));
  assert.equal(read(store, L + "lua\\b.lua"), "b v1");
  write(store, L + "lua\\own.lua", "own");
  const none = err(restoreDefault(store, "lua\\own.lua"));
  assert.equal(
    plainReason(none),
    "lua\\own.lua did not come with the client, so there is no default to restore.",
  );
  const reason = "lua\\a.lua is the open world's file: close the world to restore it.";
  write(store, L + "lua\\a.lua", "mine");
  assert.equal(
    plainReason(err(restoreDefault(store, "lua\\a.lua", [{ path: L + "lua\\a.lua", reason }]))),
    reason,
  );
  const f = ok(store.open(L + "lua\\a.lua", "rb"));
  assert.equal(
    plainReason(err(restoreDefault(store, "lua\\a.lua"))),
    "lua\\a.lua is open (a log being written, or a database a script holds), so it cannot be " +
      "restored now.",
  );
  ok(store.close(f));
  ok(restoreDefault(store, "lua\\a.lua"));
  assert.equal(read(store, L + "lua\\a.lua"), "a v1");
  assert.match(plainReason(err(restoreDefault(store, "lua\\sub"))), /is a folder/);
  ok(store.remove(L + "lua\\b.lua"));
  ok(store.mkdir(L + "lua\\b.lua"));
  assert.match(plainReason(err(restoreDefault(store, "lua\\b.lua"))), /is a folder/);
  ok(store.rename(L + "lua\\sub", L + "lua\\old"));
  write(store, L + "lua\\sub", "file");
  assert.equal(err(restoreDefault(store, "lua\\sub\\c.lua")).errno, EEXIST);
  assert.match(plainReason(err(restoreDefault(store, "lua\\sub\\c.lua"))), /stands where/);
});

test("a limited browser's budget: a default file deleted at the budget; a restore that needs a place refused before writing", async () => {
  const o = fakeOrigin();
  const given: BundleEntry[] = [
    { path: "docs\\g\\given.txt", kind: "file", data: bytes("given") },
    { path: "docs\\g\\other.txt", kind: "file", data: bytes("other") },
  ];
  const env = limitHandles(o.env, 40);
  const store = await Store.open(await openOpfsBackend(env), given, {
    poolTarget: 8,
    packs: false,
  });
  err(await store.prepare(100));
  // remove the folder first (two marks), then fill to the budget
  ok(store.remove(L + "docs\\g\\given.txt"));
  ok(store.remove(L + "docs\\g\\other.txt"));
  ok(store.rmdir(L + "docs\\g"));
  let refusal: StorageError | null = null;
  for (let i = 0; refusal === null; i++) {
    const r = store.writeFile(`${L}logs\\f${i}.txt`, bytes("x"));
    if (r === undefined) continue;
    if (r.errno === EMFILE) refusal = r;
    else await store.prepare(1);
  }
  const u = await store.usage();
  assert.equal(u.ownFiles, u.fileBudget);
  // a restore that needs a place for the file: refused, nothing written
  const e = err(store.restoreDefault(L + "docs\\g\\given.txt"));
  assert.equal(e.errno, EMFILE);
  assert.equal(err(store.stat(L + "docs\\g")).errno, ENOENT, "no folder made over its mark");
  assert.equal((await store.usage()).ownFiles, u.ownFiles);
  assert.equal(entry(store, "docs\\g\\given.txt")?.pristine ?? false, false);
  await store.shutdown();
});

test("a limited browser's budget: deleting a default file at the budget leaves its mark", async () => {
  const o = fakeOrigin();
  const env = limitHandles(o.env, 40);
  const store = await Store.open(await openOpfsBackend(env), bundle("v1"), {
    poolTarget: 8,
    packs: false,
  });
  err(await store.prepare(100));
  for (let i = 0; ; i++) {
    const r = store.writeFile(`${L}logs\\f${i}.txt`, bytes("x"));
    if (r === undefined) continue;
    if (r.errno === EMFILE) break;
    await store.prepare(1);
  }
  ok(deleteFile(store, "lua\\b.lua"));
  assert.equal(err(store.stat(L + "lua\\b.lua")).errno, ENOENT);
  assert.ok(entry(store, "lua\\b.lua") !== undefined, "in the record in memory");
  await store.shutdown();
  const again = await Store.open(await openOpfsBackend(limitHandles(o.env, 40)), bundle("v1"), {
    poolTarget: 8,
    packs: false,
  });
  assert.equal(err(again.stat(L + "lua\\b.lua")).errno, ENOENT, "deleted stays deleted");
  assert.ok(entry(again, "lua\\b.lua") !== undefined, "the sweep notes it");
});

// ---- a killed page ----

/** The bundle's files the store does not serve from the bundle, as the record keys them. */
function hiddenKeys(s: Store, b: readonly BundleEntry[]): string[] {
  return b
    .filter((e) => {
      const st = s.stat(L + e.path);
      return isError(st) || st.layer !== "bundle";
    })
    .map((e) => key(e.path))
    .sort();
}

test("a killed page at every point of changes to default files and restores: the file whole, the record made right", async () => {
  const B = bundle("v1", [KEEP]);
  const backend = new MemoryBackend();
  const store = await Store.open(backend, B, { poolTarget: 24 });
  const base = backend.snapshot();
  backend.log = [];
  type Step = {
    run: (s: Store) => void;
    path: string;
    before: string | null;
    after: string | null;
    /** The file is open for writing inside the step: only its state after the step is promised. */
    opened?: true;
    /** A restore that frees the player's file before writing the copy: deleted for a moment. */
    gap?: true;
  };
  const steps: Step[] = [
    {
      run: (s) => write(s, L + "lua\\a.lua", "mine"),
      path: "lua\\a.lua",
      before: "a v1",
      after: "mine",
      opened: true,
    },
    { run: (s) => ok(s.remove(L + "lua\\b.lua")), path: "lua\\b.lua", before: "b v1", after: null },
    {
      run: (s) => ok(s.restoreDefault(L + "lua\\b.lua")),
      path: "lua\\b.lua",
      before: null,
      after: "b v1",
    },
    {
      run: (s) => ok(s.restoreDefault(L + "lua\\a.lua")),
      path: "lua\\a.lua",
      before: "mine",
      after: "a v1",
    },
    {
      run: (s) => ok(s.remove(L + "lua\\sub\\c.lua")),
      path: "lua\\sub\\c.lua",
      before: "c v1",
      after: null,
    },
    {
      run: (s) => ok(s.remove(L + "lua\\sub\\d.lua")),
      path: "lua\\sub\\d.lua",
      before: "d v1",
      after: null,
    },
    { run: (s) => ok(s.rmdir(L + "lua\\sub")), path: "lua\\sub\\c.lua", before: null, after: null },
    {
      run: (s) => ok(s.restoreDefault(L + "lua\\sub\\c.lua")),
      path: "lua\\sub\\c.lua",
      before: null,
      after: "c v1",
    },
    {
      opened: true,
      run: (s) => write(s, L + "lua\\sub\\c.lua", "edited"),
      path: "lua\\sub\\c.lua",
      before: "c v1",
      after: "edited",
    },
    {
      run: (s) => ok(s.restoreDefault(L + "lua\\sub\\c.lua")),
      path: "lua\\sub\\c.lua",
      before: "edited",
      after: "c v1",
      gap: true,
    },
    {
      opened: true,
      run: (s) => write(s, L + "docs\\Kept.txt", "kept edit"),
      path: "docs\\Kept.txt",
      before: "kept v1",
      after: "kept edit",
    },
  ];
  const ends: number[] = [];
  for (const step of steps) {
    step.run(store);
    ends.push(backend.log.length);
  }
  const log = backend.log;
  const failures: string[] = [];
  for (let k = 0; k <= log.length; k++) {
    let i = ends.findIndex((e) => e >= k);
    if (i < 0) i = steps.length - 1;
    const step = steps[i]!;
    let s: Store;
    try {
      s = await Store.open(replay(base, log, k), B, { poolTarget: 24 });
    } catch (e) {
      failures.push(`cut ${k}: did not open: ${String(e)}`);
      continue;
    }
    const got = s.readFile(L + step.path);
    const text = isError(got) ? null : str(got);
    const exact = ends[i] === k;
    const allowed = [step.before, step.after, ...(step.gap === true ? [null] : [])];
    if (exact ? text !== step.after : step.opened !== true && !allowed.includes(text)) {
      failures.push(`cut ${k} in step ${i}: ${step.path} is ${JSON.stringify(text)}`);
    }
    const hidden = hiddenKeys(s, B);
    if (JSON.stringify(keys(s)) !== JSON.stringify(hidden)) {
      failures.push(
        `cut ${k}: record ${JSON.stringify(keys(s))}, hidden ${JSON.stringify(hidden)}`,
      );
    }
    for (const [k2, e] of s.defaultsRecord()) {
      if (!e.pristine) continue;
      const p = k2.slice(L.length);
      const st = s.stat(L + p);
      if (isError(st) || st.layer !== "player") {
        failures.push(`cut ${k}: ${k2} pristine with no copy`);
      }
    }
    const disk = recordFile(s);
    if (
      hidden.length > 0 &&
      JSON.stringify([...(disk ?? new Map()).keys()].sort()) !== JSON.stringify(hidden)
    ) {
      failures.push(`cut ${k}: the record's file is not right after the start`);
    }
    await s.shutdown();
  }
  assert.deepEqual(failures.slice(0, 10), []);
  assert.ok(log.length > 30, `only ${log.length} points`);
});
