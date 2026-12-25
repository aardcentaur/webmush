// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The pack: the player's own small files kept together in one backend
// file where the browser limits how many files can be open at once, over a
// private file system in memory with such a limit imposed.
//
// Covers: the pack's format and the pointer's header; a file of the pack
// read, listed, written over, deleted, renamed and moved as any file of the
// player's, and shown as the player's own; a new client's file at a packed
// file's path; a repack once half the budget is used, the files changed
// longest ago first, and what never goes into a pack; a script changing a
// file while its pack is written; an import larger than the budget; a pack
// that cannot be read; exports the same as from slots.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { BundleEntry, ExportOnlyStorage, Storage } from "../api/storage.ts";
import { EMFILE, isError, plainReason } from "./errors.ts";
import { ExportOnlyStore } from "./export-only.ts";
import {
  copyOrigin,
  type FakeOrigin,
  fakeOrigin,
  originFiles,
  safari,
  storeFolder,
  type Unkind,
} from "./fake-opfs.ts";
import {
  budgetFor,
  encodeRecord,
  folderMoveSentence,
  limitFileName,
  limitHandles,
} from "./handle-limit.ts";
import { COPY, decodeHeader, HEADER, newerVersion, newestHeader, T_POINTER } from "./header.ts";
import { MemoryBackend } from "./memory-backend.ts";
import { openOpfsBackend } from "./opfs-backend.ts";
import {
  decodePack,
  decodePointer,
  encodePack,
  encodePointer,
  PACK_FILE_CEILING,
  sha256Hex,
} from "./pack.ts";
import { startStorage } from "./start.ts";
import { Store, type StoreOptions } from "./store.ts";
import { bytes, err, ok, read, snapshot, str, write } from "./support.test.ts";
import { exportZip, planImport, runImport } from "./transfer.ts";
import { zipEntries } from "./zip.ts";

const L = "C:\\MUSHclient\\";
const UA = "TestBrowser/1.0";
/** The limit most tests impose: a budget of 30 entries, half of it 15, a quarter 7. */
const LIMIT = 40;

/** Records `limit` beside the store's folder, as a session that met it would have. */
function remember(o: FakeOrigin, limit = LIMIT): void {
  const f = o.root.file(limitFileName("webmush-store"))!;
  f.data.truncate(0);
  f.data.write(encodeRecord(new Map(), UA, { figure: limit, refused: [], empties: [] }, 0), 0);
}

/** A store on `o` under a limit of `limit` handles. */
async function limited(
  o: FakeOrigin,
  options: StoreOptions = {},
  bundle: readonly BundleEntry[] = [],
  limit = LIMIT,
): Promise<Store> {
  return await Store.open(await openOpfsBackend(limitHandles(o.env, limit)), bundle, {
    poolTarget: 8,
    ...options,
  });
}

/** Lets the store's work between script runs happen. */
async function betweenRuns(store: Store): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setTimeout(r, 0));
    await store.prepare(0);
  }
}

/** The files of an import, relative to the drive's root. */
function entriesOf(files: Record<string, string>, modifiedMs = 500): BundleEntry[] {
  return Object.entries(files).map(([path, text]) => ({
    path,
    kind: "file" as const,
    data: bytes(text),
    modifiedMs,
  }));
}

/** The full paths of the files the pack holds, as the store shows them. */
function packed(store: Store): string[] {
  return store
    .layout()
    .filter((e) => e.kind === "file" && e.slot === -1)
    .map((e) => e.path);
}

/** The full paths of the files that have a slot of their own. */
function inSlots(store: Store): string[] {
  return store
    .layout()
    .filter((e) => e.kind === "file" && e.slot !== -1)
    .map((e) => e.path);
}

/** The store's folder now. */
const folderOf = (o: FakeOrigin) => originFiles(o.root.dir("webmush-store"));

/** The pack files in the store's folder. */
const packFiles = (o: FakeOrigin) =>
  [...o.root.dir("webmush-store").files.keys()].filter((n) => /^p\d{6,}$/.test(n)).sort();

const BUNDLE: BundleEntry[] = [
  { path: "lua\\keep.lua", kind: "file", data: bytes("keep v1"), modifiedMs: 1000 },
  { path: "worlds\\plugins\\stock.xml", kind: "file", data: bytes("<stock/>") },
];

const OWN: Record<string, string> = {
  "MUSHclient\\worlds\\plugins\\mine.xml": "<mine/>",
  "MUSHclient\\worlds\\plugins\\state\\a.lua": "a = 1",
  "MUSHclient\\worlds\\plugins\\state\\b.lua": "b = 2",
  "MUSHclient\\mine\\deep\\c.txt": "c",
  "MUSHclient\\mine\\d.txt": "d",
};

/** A store under the limit whose files `OWN` and one empty folder were imported, so are in the pack. */
async function packedStore(
  bundle: readonly BundleEntry[] = BUNDLE,
  options: StoreOptions = {},
): Promise<{ o: FakeOrigin; store: Store }> {
  const o = fakeOrigin();
  remember(o);
  const store = await limited(o, options, bundle);
  const report = ok(
    await store.importEntries("C:\\", [
      ...entriesOf(OWN),
      { path: "MUSHclient\\mine\\empty", kind: "folder", modifiedMs: 77 },
    ]),
  );
  assert.deepEqual([report.files, report.folders, report.failed], [5, 1, []]);
  return { o, store };
}

// ---- the format ----

test("pack: round trip with times, folders and the retire list; a short, torn or foreign file is refused", () => {
  const packedBytes = encodePack(
    7,
    123456,
    [
      { path: "MUSHclient\\a.txt", kind: "file", createdMs: 10, modifiedMs: 20, data: bytes("A") },
      { path: "MUSHclient\\sub", kind: "folder", createdMs: 30, modifiedMs: 40 },
      {
        path: "MUSHclient\\sub\\caf\xe9.bin",
        kind: "file",
        createdMs: 50,
        modifiedMs: 60,
        size: 3,
        fill: (into) => into.set([0, 255, 7]),
      },
      { path: "MUSHclient\\empty", kind: "file", createdMs: 1, modifiedMs: 2, data: bytes("") },
    ],
    [
      { slot: 4, uid: 2 ** 40 + 5, seq: 9, type: 1 },
      { slot: 5, uid: 77, seq: 0xffffffff, type: 3 },
    ],
  );
  const back = ok(decodePack(packedBytes));
  assert.deepEqual([back.generation, back.createdMs], [7, 123456]);
  assert.deepEqual(
    back.entries.map((e) => [e.path, e.kind, e.createdMs, e.modifiedMs, e.data && str(e.data)]),
    [
      ["MUSHclient\\a.txt", "file", 10, 20, "A"],
      ["MUSHclient\\sub", "folder", 30, 40, undefined],
      ["MUSHclient\\sub\\caf\xe9.bin", "file", 50, 60, "\x00\xff\x07"],
      ["MUSHclient\\empty", "file", 1, 2, ""],
    ],
  );
  assert.deepEqual(back.retired, [
    { slot: 4, uid: 2 ** 40 + 5, seq: 9, type: 1 },
    { slot: 5, uid: 77, seq: 0xffffffff, type: 3 },
  ]);
  // any shorter file, as a write cut short leaves, and one that is too long
  for (let n = 0; n < packedBytes.length; n++) {
    assert.ok(isError(decodePack(packedBytes.subarray(0, n))), `cut to ${n} bytes`);
  }
  const longer = new Uint8Array(packedBytes.length + 1);
  longer.set(packedBytes);
  assert.ok(isError(decodePack(longer)));
  const foreign = packedBytes.slice();
  foreign[0] = 0x58;
  assert.equal(err(decodePack(foreign)).errno, 5);
  assert.throws(() =>
    encodePack(1, 0, [{ path: "\u0101", kind: "folder", createdMs: 0, modifiedMs: 0 }], []),
  );
});

test("the pointer: its name field names generation, length and SHA-256; its header is version 2, which nothing but a pointer may be", async () => {
  const sha256 = ok2(await sha256Hex(bytes("abc")));
  assert.equal(sha256, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  const named = { generation: 12, length: 3456, sha256 };
  assert.deepEqual(decodePointer(encodePointer(named)), named);
  assert.equal(decodePointer("pack 1 2 nothex"), null);
  assert.equal(decodePointer("worlds"), null);
  // a store with a pack holds one pointer, written as version 2
  const { o, store } = await packedStore();
  await store.shutdown();
  const pointers = [...folderOf(o).files].filter(([, raw]) => {
    const h = raw.length >= HEADER ? newestHeader(raw) : null;
    return h !== null && h.type === T_POINTER;
  });
  assert.equal(pointers.length, 1);
  const raw = pointers[0]![1];
  const h = newestHeader(raw)!;
  const copy = raw.subarray((h.seq & 1) * COPY, (h.seq & 1) * COPY + COPY);
  assert.equal(new DataView(copy.buffer, copy.byteOffset).getUint32(4, true), 2);
  assert.equal(newerVersion(raw), null, "this WebMUSH reads it");
  const pack = folderOf(o).files.get(`webmush-store/${packFiles(o)[0]}`)!;
  assert.deepEqual(decodePointer(h.name), {
    generation: 1,
    length: pack.length,
    sha256: await sha256Hex(pack),
  });
  // version 2 with any other type is not a header this WebMUSH knows
  const odd = copy.slice();
  odd[12] = 1;
  assert.equal(decodeHeader(odd), null);
});

function ok2<T>(x: T | null): T {
  assert.ok(x !== null);
  return x;
}

// ---- a file of the pack is a file of the player's ----

test("packed files read as files and take no slot; they are the player's own, and nothing of the client's", async () => {
  const { o, store } = await packedStore(BUNDLE, { now: () => 9000 });
  assert.equal(read(store, L + "worlds\\plugins\\mine.xml"), "<mine/>");
  assert.equal(read(store, "WORLDS/plugins/MINE.XML"), "<mine/>");
  const s = ok(store.stat(L + "mine\\deep\\c.txt"));
  assert.deepEqual(
    [s.kind, s.layer, s.origin, s.size, s.createdMs, s.modifiedMs, s.path],
    ["file", "player", "own", 1, 9000, 500, L + "mine\\deep\\c.txt"],
  );
  assert.deepEqual(
    ok(store.readdir(L + "worlds\\plugins\\*")).map((e) => e.name),
    [".", "..", "mine.xml", "state", "stock.xml"],
  );
  assert.deepEqual(
    ok(store.readdir(L + "mine\\*")).map((e) => [e.name, e.folder, e.modifiedMs]),
    [
      [".", true, 500],
      ["..", true, 9000],
      ["d.txt", false, 500],
      ["deep", true, 500],
      ["empty", true, 77],
    ],
  );
  assert.equal(ok(store.stat(L + "mine")).origin, "own");
  assert.equal(ok(store.stat(L + "mine\\empty")).origin, "own");
  assert.equal(ok(store.stat(L + "worlds\\plugins")).origin, "default");
  assert.equal(ok(store.stat(L + "worlds\\plugins\\stock.xml")).layer, "bundle");
  const u = await store.usage();
  // the pointer is the one entry that takes a place
  assert.deepEqual([u.files, u.folders, u.dataBytes, u.ownFiles, u.bundleFiles], [5, 3, 19, 1, 2]);
  assert.equal(packed(store).length, 5);
  assert.deepEqual(inSlots(store), []);
  // a read-only open does not copy
  const f = ok(store.open(L + "mine\\d.txt", "rb"));
  const buf = new Uint8Array(4);
  assert.equal(str(buf.subarray(0, ok(store.read(f, buf)))), "d");
  ok(store.close(f));
  assert.deepEqual(inSlots(store), []);
  // the files that came with the client are tracked as before: none is hidden
  assert.equal(store.defaultsRecord().size, 0);
  assert.deepEqual(ok(store.deletedDefaults(L)), []);
  assert.deepEqual(packFiles(o), ["p000001"]);
  // and after a restart
  const snap = snapshot(store);
  await store.shutdown();
  const again = await limited(o, {}, BUNDLE);
  assert.deepEqual(snapshot(again), snap);
  assert.deepEqual(again.repairs, []);
  assert.equal(ok(again.stat(L + "mine\\deep\\c.txt")).createdMs, 9000);
  await again.shutdown();
});

test("write-over: a written packed file is copied into a slot with its bytes and created time; a handle reading it follows", async () => {
  const { o, store } = await packedStore(BUNDLE, { now: () => 9000 });
  const f = ok(store.open(L + "worlds\\plugins\\state\\a.lua", "r+b"));
  ok(store.seek(f, 0, "end"));
  ok(store.write(f, bytes(" -- changed")));
  ok(store.close(f));
  assert.equal(read(store, L + "worlds\\plugins\\state\\a.lua"), "a = 1 -- changed");
  const s = ok(store.stat(L + "worlds\\plugins\\state\\a.lua"));
  assert.deepEqual([s.layer, s.origin, s.createdMs], ["player", "own", 9000]);
  assert.deepEqual(inSlots(store), [L + "worlds\\plugins\\state\\a.lua"]);
  // "w" replaces
  write(store, L + "worlds\\plugins\\mine.xml", "<new/>");
  assert.equal(read(store, L + "worlds\\plugins\\mine.xml"), "<new/>");
  assert.equal(ok(store.stat(L + "worlds\\plugins\\mine.xml")).origin, "own");
  // a handle reading the pack's copy follows the copy into a slot
  const r = ok(store.open(L + "worlds\\plugins\\state\\b.lua", "rb"));
  const w = ok(store.open(L + "worlds\\plugins\\state\\b.lua", "r+b"));
  ok(store.write(w, bytes("B")));
  ok(store.close(w));
  const buf = new Uint8Array(16);
  assert.equal(str(buf.subarray(0, ok(store.read(r, buf)))), "B = 2");
  ok(store.close(r));
  assert.equal(store.defaultsRecord().size, 0);
  const snap = snapshot(store);
  await store.shutdown();
  const again = await limited(o, {}, BUNDLE);
  assert.deepEqual(snapshot(again), snap);
  await again.shutdown();
});

test("delete-hides: a removed packed file stays removed, also after a restart; it can be made again; no default is counted as deleted", async () => {
  const { o, store } = await packedStore();
  ok(store.remove(L + "mine\\d.txt"));
  assert.equal(err(store.open(L + "mine\\d.txt", "r")).errno, 2);
  assert.ok(!ok(store.readdir(L + "mine\\*")).some((e) => e.name === "d.txt"));
  assert.equal(err(store.remove(L + "mine\\d.txt")).errno, 2);
  assert.equal(store.markCount(), 0, "a mark over a packed file is no deletion of a client's file");
  assert.deepEqual(ok(store.deletedDefaults(L)), []);
  assert.equal((await store.usage()).files, 4);
  await store.shutdown();
  const again = await limited(o, {}, BUNDLE);
  assert.equal(err(again.stat(L + "mine\\d.txt")).errno, 2);
  write(again, L + "mine\\d.txt", "back");
  assert.equal(read(again, L + "mine\\d.txt"), "back");
  assert.equal(ok(again.stat(L + "mine\\d.txt")).origin, "own");
  assert.equal(again.defaultsRecord().size, 0);
  await again.shutdown();
});

test("a packed file renamed, a packed folder moved, an empty packed folder removed and made again", async () => {
  const { o, store } = await packedStore();
  ok(await store.prepare(16));
  ok(store.rename(L + "worlds\\plugins\\mine.xml", L + "worlds\\plugins\\yours.xml"));
  assert.equal(err(store.stat(L + "worlds\\plugins\\mine.xml")).errno, 2);
  assert.equal(read(store, L + "worlds\\plugins\\yours.xml"), "<mine/>");
  ok(store.rename(L + "mine", L + "moved"));
  assert.equal(err(store.stat(L + "mine")).errno, 2);
  assert.equal(read(store, L + "moved\\deep\\c.txt"), "c");
  assert.equal(read(store, L + "moved\\d.txt"), "d");
  assert.equal(ok(store.stat(L + "moved\\empty")).kind, "folder");
  assert.equal(ok(store.stat(L + "moved")).origin, "own");
  ok(store.rmdir(L + "moved\\empty"));
  assert.equal(err(store.stat(L + "moved\\empty")).errno, 2);
  ok(store.mkdir(L + "moved\\empty"));
  // a name freed by the move can be used again
  ok(store.mkdir(L + "mine"));
  write(store, L + "mine\\d.txt", "new d");
  const snap = snapshot(store);
  await store.shutdown();
  const again = await limited(o, {}, BUNDLE);
  assert.deepEqual(snapshot(again), snap);
  assert.equal(read(again, L + "mine\\d.txt"), "new d");
  await again.shutdown();
});

test("a folder of more packed files than one call has spare slots for is not moved, with a sentence that says why", async () => {
  const o = fakeOrigin();
  remember(o);
  const store = await limited(o);
  const many: Record<string, string> = {};
  for (let i = 0; i < 20; i++) many[`MUSHclient\\big\\f${i}.txt`] = `file ${i}`;
  ok(await store.importEntries("C:\\", entriesOf(many)));
  const before = snapshot(store);
  const e = err(store.rename(L + "big", L + "bigger"));
  assert.equal(e.errno, EMFILE);
  // the move counts four places for the folders it makes and the mark it leaves
  assert.equal(plainReason(e), folderMoveSentence(20, store.roomForNewFiles() - 4));
  assert.match(plainReason(e), /^This folder holds 20 files that WebMUSH keeps together/);
  assert.deepEqual(snapshot(store), before, "nothing changed");
  // a file at a time works
  ok(store.rename(L + "big\\f0.txt", L + "f0.txt"));
  assert.equal(read(store, L + "f0.txt"), "file 0");
  await store.shutdown();
});

// ---- a newer client ----

test("a newer client brings a file to a packed file's path: the player's file stands over it; a deletion mark made over the packed file does not hide it; a folder of the pack stands where the client brings a file", async () => {
  const o = fakeOrigin();
  remember(o);
  const s1 = await limited(o, {}, BUNDLE);
  ok(
    await s1.importEntries(
      "C:\\",
      entriesOf({
        "MUSHclient\\worlds\\plugins\\new.xml": "<player/>",
        "MUSHclient\\lua\\gone.lua": "gone",
        "MUSHclient\\extras\\x.txt": "x",
        "MUSHclient\\other.txt": "other",
      }),
    ),
  );
  ok(s1.remove(L + "lua\\gone.lua"));
  await s1.shutdown();
  const v2: BundleEntry[] = [
    ...BUNDLE,
    { path: "worlds\\plugins\\new.xml", kind: "file", data: bytes("<client/>") },
    { path: "lua\\gone.lua", kind: "file", data: bytes("client gone") },
    { path: "extras", kind: "file", data: bytes("a file of the client's") },
  ];
  const s2 = await limited(o, {}, v2);
  assert.equal(read(s2, L + "worlds\\plugins\\new.xml"), "<player/>");
  const mine = ok(s2.stat(L + "worlds\\plugins\\new.xml"));
  assert.deepEqual([mine.layer, mine.origin, mine.modifiedMs], ["player", "modified", 500]);
  assert.equal(read(s2, L + "lua\\gone.lua"), "client gone");
  assert.equal(ok(s2.stat(L + "lua\\gone.lua")).origin, "default");
  assert.equal(read(s2, L + "extras\\x.txt"), "x");
  assert.equal(ok(s2.stat(L + "extras")).kind, "folder");
  assert.equal(read(s2, L + "other.txt"), "other");
  assert.deepEqual(packed(s2), [L + "other.txt"], "the pack was written again without them");
  assert.deepEqual(packFiles(o), ["p000002"]);
  const record = new Set([(L + "webmush\\defaults.json").toUpperCase()]);
  const snap = snapshot(s2, record);
  // the client's file comes back when the player asks for it, and stays
  ok(s2.restoreDefault(L + "worlds\\plugins\\new.xml"));
  assert.equal(read(s2, L + "worlds\\plugins\\new.xml"), "<client/>");
  await s2.shutdown();
  const s3 = await limited(o, {}, v2);
  assert.equal(read(s3, L + "worlds\\plugins\\new.xml"), "<client/>");
  assert.equal(ok(s3.stat(L + "worlds\\plugins\\new.xml")).origin, "default");
  snap.set(L + "worlds\\plugins\\new.xml", "<client/>");
  assert.deepEqual(snapshot(s3, record), snap);
  assert.deepEqual(s3.repairs, []);
  await s3.shutdown();
});

// ---- the repack ----

/** Writes `n` small files `prefix0..`, one clock tick apart, waiting between runs where the pool runs dry. */
async function fill(store: Store, prefix: string, n: number, clock: { t: number }): Promise<void> {
  for (let i = 0; i < n; i++) {
    clock.t += 10;
    const r = store.writeFile(`${L}${prefix}${i}.txt`, bytes(`${prefix} ${i}`));
    if (r === undefined) continue;
    assert.equal(r.errno, 28, r.detail);
    await betweenRuns(store);
    i--;
  }
}

test("past half the budget the files changed longest ago go into the pack, down to a quarter; the newest keep their slots", async () => {
  const o = fakeOrigin();
  remember(o);
  const clock = { t: 1000 };
  const store = await limited(o, { now: () => clock.t });
  const b = budgetFor(LIMIT);
  assert.equal(b.files, 30);
  await fill(store, "logs\\f", 14, clock);
  await betweenRuns(store);
  // the install folder, logs and 14 files: 16 entries, past half of 30
  const u = await store.usage();
  assert.ok(u.ownFiles <= 15, `${u.ownFiles} entries after the repack`);
  assert.equal(u.files, 14);
  assert.deepEqual(packFiles(o).length, 1);
  assert.ok(packed(store).includes(L + "logs\\f0.txt"), "the oldest is packed");
  assert.ok(inSlots(store).includes(L + "logs\\f13.txt"), "the newest is not");
  // every packed file is older than every file left in a slot
  const age = (path: string) => ok(store.stat(path)).modifiedMs;
  const newestPacked = Math.max(...packed(store).map(age));
  const oldestKept = Math.min(...inSlots(store).map(age));
  assert.ok(newestPacked < oldestKept);
  for (let i = 0; i < 14; i++) assert.equal(read(store, `${L}logs\\f${i}.txt`), `logs\\f ${i}`);
  // many more files than the budget, a few at a time
  await fill(store, "logs\\g", 100, clock);
  await betweenRuns(store);
  const u2 = await store.usage();
  assert.equal(u2.files, 114);
  assert.ok(u2.ownFiles <= 15);
  const snap = snapshot(store);
  assert.equal([...snap.values()].filter((v) => v !== "<folder>").length, 114);
  await store.shutdown();
  assert.equal(packFiles(o).length, 1, "the packs before it were removed");
  const again = await limited(o);
  assert.deepEqual(snapshot(again), snap);
  assert.deepEqual(again.repairs, []);
  await again.shutdown();
});

test("what never goes into a pack: a database, a large file, an open file, a file with a stream, a changed file of the client's, the record of default files", async () => {
  const o = fakeOrigin();
  remember(o);
  const clock = { t: 1000 };
  const store = await limited(o, { now: () => clock.t }, BUNDLE);
  ok(await store.prepare(8));
  write(store, L + "worlds\\my.db", "SQLite format 3\0 and a page");
  ok(store.writeFile(L + "logs\\large.txt", new Uint8Array(PACK_FILE_CEILING)));
  ok(store.writeFile(L + "logs\\almost.txt", new Uint8Array(PACK_FILE_CEILING - 1)));
  ok(await store.prepare(8));
  const open = ok(store.open(L + "logs\\open.txt", "wb"));
  ok(store.write(open, bytes("still open")));
  write(store, L + "logs\\streamed.txt", "has a stream");
  const stream = ok(store.open(L + "logs\\streamed.txt:meta", "wb"));
  ok(store.close(stream));
  await betweenRuns(store);
  write(store, L + "lua\\keep.lua", "keep, changed");
  await betweenRuns(store);
  await fill(store, "logs\\s", 12, clock);
  await betweenRuns(store);
  const kept = inSlots(store);
  for (const name of [
    "worlds\\my.db",
    "logs\\large.txt",
    "logs\\open.txt",
    "logs\\streamed.txt",
    "lua\\keep.lua",
    "webmush\\defaults.json",
  ]) {
    assert.ok(kept.includes(L + name), `${name} keeps its slot`);
  }
  assert.ok(packed(store).includes(L + "logs\\almost.txt"), "one byte under the ceiling is packed");
  assert.ok(packed(store).includes(L + "logs\\s0.txt"));
  assert.equal(ok(store.stat(L + "lua\\keep.lua")).origin, "modified");
  ok(store.close(open));
  await store.shutdown();
});

test("a new file past the budget is refused only when the places are taken by what a pack cannot hold", async () => {
  const o = fakeOrigin();
  remember(o);
  const store = await limited(o);
  let refusal: ReturnType<typeof err> | null = null;
  let made = 0;
  for (; made < 200 && refusal === null; made++) {
    const r = store.writeFile(`${L}logs\\d${made}.db`, bytes(`SQLite format 3\0 ${made}`));
    if (r === undefined) continue;
    made--;
    if (r.errno === EMFILE) refusal = r;
    else await betweenRuns(store);
  }
  assert.ok(refusal !== null);
  assert.match(
    plainReason(refusal!),
    /^WebMUSH can keep about 30 databases, logs, large files and files changed lately in this browser, and there are 30 now/,
  );
  // 30 places: the install folder, logs and 28 databases (no pack was made, so no pointer)
  assert.equal(made, 28);
  assert.deepEqual(packFiles(o), []);
  await store.shutdown();
});

// ---- a script running while a pack is written ----

/** What a script does to one of the files a repack is taking in, and what the tree is afterwards. */
interface Meddle {
  readonly name: string;
  readonly run: (s: Store) => void;
  readonly after?: (s: Store) => void;
}

const MEDDLES: Meddle[] = [
  { name: "writes it whole", run: (s) => write(s, L + "logs\\f0.txt", "written meanwhile") },
  {
    name: "opens it for writing and keeps it open",
    run: (s) => {
      const f = ok(s.open(L + "logs\\f1.txt", "ab"));
      ok(s.write(f, bytes(" appended")));
      held.push(() => ok(s.close(f)));
    },
    after: () => held.splice(0).forEach((close) => close()),
  },
  { name: "renames it", run: (s) => ok(s.rename(L + "logs\\f2.txt", L + "logs\\renamed.txt")) },
  { name: "removes it", run: (s) => ok(s.remove(L + "logs\\f3.txt")) },
  {
    name: "gives it a second stream",
    run: (s) => ok(s.close(ok(s.open(L + "logs\\f4.txt:note", "wb")))),
  },
];
const held: Array<() => void> = [];

for (const m of MEDDLES) {
  test(`a script ${m.name} while its pack is being written: that pack is given up, nothing is lost, and the next one takes the rest in`, async () => {
    let meddle: (() => void) | null = null;
    const unkind: Unkind = {
      pause: (op, name) => {
        if (op === "getFile" && /\/p\d+$/.test(name) && meddle !== null) {
          const run = meddle;
          meddle = null;
          run();
        }
      },
    };
    const o = fakeOrigin(UA, unkind);
    remember(o);
    const clock = { t: 1000 };
    const store = await limited(o, { now: () => clock.t, poolTarget: 16 });
    const log = o.record();
    ok(await store.prepare(24));
    // 15 files in one run: the repack starts once the run ends
    await fill(store, "logs\\f", 15, clock);
    let expected: Map<string, string> | null = null;
    meddle = () => {
      m.run(store);
      expected = snapshot(store);
    };
    await betweenRuns(store);
    assert.ok(expected !== null, "the script ran while a pack was being written");
    m.after?.(store);
    if (m.after !== undefined) expected = snapshot(store);
    assert.deepEqual(snapshot(store), expected);
    const made = log.filter((op) => op.kind === "create" && /\/p\d+$/.test(op.path)).length;
    assert.ok(made >= 2, `${made} packs were written: the first was given up`);
    assert.equal(packFiles(o).length, 1);
    assert.ok((await store.usage()).ownFiles <= 15);
    o.stopRecording();
    await store.shutdown();
    const again = await limited(o);
    assert.deepEqual(snapshot(again), expected);
    assert.deepEqual(again.repairs, []);
    await again.shutdown();
  });
}

// ---- an import ----

/** `files` small files spread over ten folders of the install, `worlds` among them. */
function manyFiles(files: number): BundleEntry[] {
  const folders = ["worlds", ...Array.from({ length: 9 }, (_, i) => `folder${i}`)];
  return [
    ...folders.map((f): BundleEntry => ({ path: `MUSHclient\\${f}`, kind: "folder" })),
    ...Array.from(
      { length: files },
      (_, i): BundleEntry => ({
        path: `MUSHclient\\${folders[i % folders.length]}\\file${i}.txt`,
        kind: "file",
        data: bytes(`file ${i}`),
      }),
    ),
  ];
}

test("a limit of 253 met for the first time by an import of 361 files: the import goes through, and a larger one after it", async () => {
  const o = fakeOrigin("Safari/27.2");
  const env = safari(o.env);
  const lines: string[] = [];
  const store = await Store.open(await openOpfsBackend(env), [], { onLimit: (l) => lines.push(l) });
  write(store, L + "worlds\\kept.txt", "kept");
  const picked = [{ name: "plugins.zip", data: await zipEntries(manyFiles(361)) }];
  const plan = ok(await planImport(store, picked));
  assert.ok(plan.files.every((f) => f.status === "new"));
  const done = ok(await runImport(store, picked));
  assert.deepEqual([done.written.length, done.kept, done.failed], [361, [], []]);
  const u = await store.usage();
  assert.deepEqual([u.handleLimit, u.fileBudget, u.files], [253, 217, 362]);
  assert.ok(u.ownFiles <= 108, `${u.ownFiles} places in use`);
  assert.ok(env.openNow() <= 237, `${env.openNow()} handles open`);
  assert.ok(lines.some((l) => /refused WebMUSH another file with 253 open/.test(l)));
  // the import went through, so the log says nothing of a refused file or import
  assert.deepEqual(
    lines.filter((l) => /was refused/.test(l)),
    [],
  );
  for (let i = 0; i < 361; i += 37) {
    assert.equal(
      read(store, `${L}folder${(i % 10) - 1}\\file${i}.txt`.replace("folder-1", "worlds")),
      `file ${i}`,
    );
  }
  assert.equal(read(store, L + "worlds\\kept.txt"), "kept");
  // the limit is known now: a larger import still goes through, and replaces what is there
  const more = [{ name: "more.zip", data: await zipEntries(manyFiles(1000)) }];
  const again = ok(await runImport(store, more, { replace: "all" }));
  assert.deepEqual([again.written.length, again.failed], [1000, []]);
  assert.equal((await store.usage()).files, 1001);
  const snap = snapshot(store);
  await store.shutdown();
  await new Promise((r) => setTimeout(r, 20));
  const next = await startStorage({ backend: "browser", bundle: [] }, { opfs: safari(o.env) });
  assert.equal(next.kind, "started", JSON.stringify(next).slice(0, 300));
  if (next.kind !== "started") return;
  assert.deepEqual(snapshot(next.storage), snap);
  assert.deepEqual(next.repairs, []);
  await next.storage.shutdown();
});

test("an import of more files a pack cannot hold than the budget has places is refused whole; its small files beside fewer of them go through", async () => {
  const o = fakeOrigin();
  remember(o);
  const store = await limited(o);
  const databases = (n: number): BundleEntry[] =>
    Array.from({ length: n }, (_, i) => ({
      path: `MUSHclient\\worlds\\db${i}.db`,
      kind: "file" as const,
      data: bytes(`SQLite format 3\0 database ${i}`),
    }));
  const small = entriesOf({ "MUSHclient\\worlds\\a.txt": "a", "MUSHclient\\worlds\\b.txt": "b" });
  const e = err(await store.importEntries("C:\\", [...small, ...databases(40)]));
  assert.equal(e.errno, EMFILE);
  assert.match(plainReason(e), /this import would add 42, so nothing was imported/);
  assert.equal((await store.usage()).files, 0, "nothing written");
  const r = ok(await store.importEntries("C:\\", [...small, ...databases(10)]));
  assert.deepEqual([r.files, r.failed], [12, []]);
  assert.deepEqual(packed(store), [L + "worlds\\a.txt", L + "worlds\\b.txt"]);
  assert.equal(inSlots(store).length, 10);
  // an import over what is there: a packed file replaced or left, a file in a slot written
  write(store, L + "worlds\\b.txt", "b in a slot");
  const kept = ok(
    await store.importEntries("C:\\", entriesOf({ "MUSHclient\\worlds\\a.txt": "A2" })),
  );
  assert.deepEqual([kept.files, kept.skipped], [0, ["MUSHclient\\worlds\\a.txt"]]);
  const over = ok(
    await store.importEntries(
      "C:\\",
      entriesOf({ "MUSHclient\\worlds\\a.txt": "A2", "MUSHclient\\worlds\\b.txt": "B2" }, 900),
      { replace: true },
    ),
  );
  assert.equal(over.files, 2);
  assert.equal(read(store, L + "worlds\\a.txt"), "A2");
  assert.equal(read(store, L + "worlds\\b.txt"), "B2");
  assert.equal(ok(store.stat(L + "worlds\\a.txt")).modifiedMs, 900);
  await store.shutdown();
});

test("no limit known: an import writes every file to a slot, and no pack is made", async () => {
  const o = fakeOrigin();
  const store = await Store.open(await openOpfsBackend(o.env), [], { poolTarget: 8 });
  const r = ok(await store.importEntries("C:\\", manyFiles(300)));
  assert.equal(r.files, 300);
  assert.equal(inSlots(store).length, 300);
  assert.deepEqual(packFiles(o), []);
  await store.shutdown();
  // the memory backend the same
  const mem = new MemoryBackend();
  const s = await Store.open(mem, [], { poolTarget: 8 });
  ok(await s.importEntries("C:\\", manyFiles(50)));
  assert.equal(mem.packs.size, 0);
  await s.shutdown();
});

// ---- a pack that cannot be read ----

/** Starts on `o` under the limit. */
async function start(o: FakeOrigin, bundle: readonly BundleEntry[] = BUNDLE) {
  return await startStorage(
    { backend: "browser", bundle },
    { opfs: limitHandles(o.env, LIMIT), store: { poolTarget: 8 } },
  );
}

for (const damage of ["one byte changed", "cut short", "missing"] as const) {
  test(`a pack ${damage}: the store opens only to be copied out, nothing is written, and the export says the small files are not in it`, async () => {
    const { o, store } = await packedStore();
    write(store, L + "logs\\in-a-slot.txt", "in a slot");
    await store.shutdown();
    const dir = await storeFolder(o.root);
    const name = packFiles(o)[0]!;
    const file = dir.files.get(name)!;
    if (damage === "one byte changed") file.data.buf[file.data.len - 1]! ^= 1;
    else if (damage === "cut short") file.data.truncate(file.data.len - 1);
    else dir.files.delete(name);
    file.settle();
    const before = folderOf(o);
    for (let i = 0; i < 2; i++) {
      const r = await start(o);
      assert.equal(r.kind, "exportOnly", JSON.stringify(r).slice(0, 300));
      if (r.kind !== "exportOnly") return;
      const x = ok(await r.storage.exportAll());
      assert.deepEqual(
        x.entries.filter((e) => e.kind === "file").map((e) => [e.path, str(e.data!)]),
        [["MUSHclient\\logs\\in-a-slot.txt", "in a slot"]],
      );
      assert.equal(x.notExported.length, 1);
      assert.equal(x.notExported[0]!.path, "your small files");
      assert.match(x.notExported[0]!.reason, /could not read it as it was saved/);
      await r.storage.shutdown();
      assert.deepEqual(folderOf(o), before, "nothing written");
    }
  });
}

test("a pack the browser gives stale without a handle is read through one, and the store opens", async () => {
  const { o, store } = await packedStore();
  const snap = snapshot(store);
  await store.shutdown();
  const stale = copyOrigin(originFiles(o.root), { getFile: "stale" }, UA);
  // what `getFile()` gives is what an earlier session left: not this pack
  for (const name of packFiles(stale)) stale.root.dir("webmush-store").files.get(name)!.settle();
  const dir = stale.root.dir("webmush-store");
  const pack = dir.files.get(packFiles(stale)[0]!)!;
  const good = pack.bytes();
  pack.data.truncate(0);
  pack.settle();
  pack.settle();
  pack.data.write(good, 0);
  const r = await start(stale);
  assert.equal(r.kind, "started", JSON.stringify(r).slice(0, 300));
  if (r.kind !== "started") return;
  assert.deepEqual(snapshot(r.storage), snap);
  await r.storage.shutdown();
});

// ---- exports ----

test("an export of packed files is the zip the same files give from slots, byte for byte, also from a store open only to be copied out", async () => {
  const files: Record<string, string> = {};
  for (let i = 0; i < 12; i++) files[`MUSHclient\\mine\\sub${i % 3}\\f${i}.txt`] = `file ${i}`;
  files["MUSHclient\\worlds\\plugins\\p.xml"] = "<p/>";
  const entries = [
    ...entriesOf(files, 4000),
    { path: "MUSHclient\\mine\\empty", kind: "folder" as const, modifiedMs: 4000 },
  ];
  const make = async (packs: boolean) => {
    const o = fakeOrigin();
    remember(o);
    const s = await limited(o, { now: () => 4000, packs, poolTarget: 24 });
    const r = ok(await s.importEntries("C:\\", entries));
    assert.deepEqual([r.files, r.folders, r.failed], [13, 1, []]);
    return { o, s };
  };
  const slots = await make(false);
  const packs = await make(true);
  assert.equal(packed(slots.s).length, 0);
  assert.equal(packed(packs.s).length, 13);
  const a = ok(await exportZip(slots.s as Storage));
  const b = ok(await exportZip(packs.s as Storage));
  assert.deepEqual(b, a);
  assert.deepEqual(
    ok(await exportZip(packs.s as Storage, "mine", { layers: "merged" })),
    ok(await exportZip(slots.s as Storage, "mine", { layers: "merged" })),
  );
  await slots.s.shutdown();
  await packs.s.shutdown();
  // open only to be copied out: the same files with the same bytes
  const copyOut = async (o: FakeOrigin): Promise<ExportOnlyStorage> => {
    const backend = await openOpfsBackend(limitHandles(o.env, LIMIT));
    await backend.openAll();
    return await ExportOnlyStore.open(backend.readerAfterFailure()!);
  };
  const fromSlots = await copyOut(slots.o);
  const fromPack = await copyOut(packs.o);
  const shape = async (eo: ExportOnlyStorage) => {
    const x = ok(await eo.exportAll());
    assert.deepEqual([x.notExported, x.notLatest, x.notCarried, x.marks], [[], [], [], 0]);
    return x.entries.map((e) => [
      e.path,
      e.kind,
      e.kind === "file" ? str(e.data!) : "",
      e.kind === "file" ? e.modifiedMs : 0,
    ]);
  };
  assert.deepEqual(await shape(fromPack), await shape(fromSlots));
  assert.deepEqual(await fromPack.list(), await fromSlots.list());
  await fromSlots.shutdown();
  await fromPack.shutdown();
});
