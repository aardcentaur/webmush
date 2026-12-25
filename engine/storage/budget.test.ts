// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The browser's limit on files open at once and the store's budget below
// it, over a private file system in memory with a limit imposed as Safari
// imposes its own (253 handles, the next refused with `UnknownError:
// Invalid platform file handle`), and at a low number.
//
// Covers: the figure met for the first time and kept, raised by a session
// that holds more, used by an updated browser; a passing refusal tested and
// raised at the next start; an import past the budget refused before
// anything is written, at the plan once the figure is known; a new file past
// the budget refused with "Too many open files" (from TypeScript and from
// Lua), while SQLite's journal and a deletion still work; a store filled to
// its budget reopening; a store with more files than the browser lets be
// open opening for export only, writing nothing, refusing no file of its own
// once the figure is known, exporting every file byte for byte, and opening
// normally where the browser allows; spare files trimmed at start; nothing
// removed that was not read as empty through a handle held at that moment,
// even where the browser refuses to remove a file at its limit.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { BundleEntry, ExportOnlyStorage, Storage } from "../api/storage.ts";
import { loadVmHost } from "../vm-host/host.ts";
import { EMFILE, isError, plainReason } from "./errors.ts";
import {
  type FakeDir,
  type FakeOrigin,
  fakeOrigin,
  named,
  originFiles,
  storeFolder,
} from "./fake-opfs.ts";
import {
  budgetFor,
  budgetSentence,
  limitFileName,
  limitHandles,
  SAFARI_MEASURED,
} from "./handle-limit.ts";
import { MemoryBackend } from "./memory-backend.ts";
import {
  type FileHandleLike,
  openOpfsBackend,
  type OpfsEnvironment,
  RAISE_CAP,
} from "./opfs-backend.ts";
import { startStorage } from "./start.ts";
import { Store, type StoreOptions } from "./store.ts";
import { bytes, err, memoryStore, ok, read, str, write } from "./support.test.ts";
import { exportEverything, listFiles, planImport, runImport } from "./transfer.ts";
import { unzipEntries, zipEntries } from "./zip.ts";

const L = "C:\\MUSHclient\\";

/** A store that keeps every file in a slot of its own, so that the budget is what limits it. */
async function storeOn(env: OpfsEnvironment, options: StoreOptions = {}): Promise<Store> {
  return await Store.open(await openOpfsBackend(env), [], { packs: false, ...options });
}

/** The figure's file beside the store's folder, as JSON; null when there is none. */
function limitRecord(
  o: FakeOrigin,
  browser = "TestBrowser/1.0",
): { figure: number | null; refused: string[]; empties: string[] } | null {
  const f = o.root.files.get(limitFileName("webmush-store"));
  return f === undefined ? null : (JSON.parse(str(f.bytes())).browsers[browser] ?? null);
}

/** The backend files in the store's folder. */
function slotFiles(dir: FakeDir): number {
  return [...dir.files.keys()].filter((n) => /^s\d{6,}$/.test(n)).length;
}

/** Lets the store's work between script runs happen. */
async function betweenRuns(store: Store): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setTimeout(r, 0));
    await store.prepare(0);
  }
}

test("the budget below a limit: headroom, ceiling, reserve and files", () => {
  assert.deepEqual(budgetFor(253), {
    limit: 253,
    headroom: 16,
    ceiling: 237,
    sqlite: 12,
    marks: 8,
    files: 217,
  });
  assert.deepEqual(budgetFor(40), {
    limit: 40,
    headroom: 4,
    ceiling: 36,
    sqlite: 4,
    marks: 2,
    files: 30,
  });
});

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

test("a limit of 253 met for the first time by an import of 1,000 files, without a pack: refused, nothing written, kept beside the folder and known to the next session", async () => {
  const o = fakeOrigin();
  // Safari at its limit refuses even to remove a file
  const env = limitHandles(o.env, 253);
  o.root.refuseRemove = () => env.openNow() >= 253;
  const lines: string[] = [];
  const store = await storeOn(env, { onLimit: (l) => lines.push(l) });
  write(store, L + "worlds\\kept.txt", "kept");
  const zip = await zipEntries(manyFiles(1000));
  const picked = [{ name: "big.zip", data: zip }];
  // the limit is not known yet: the plan cannot refuse it
  const plan = ok(await planImport(store, picked));
  assert.ok(plan.files.every((f) => f.status === "new"));
  const e = err(await runImport(store, picked));
  assert.equal(e.errno, EMFILE);
  assert.equal(e.message, "Too many open files");
  assert.match(
    plainReason(e),
    /^WebMUSH can keep about 217 databases, logs, large files and files changed lately in this browser\. There are 3 now and this import would add 1009, so nothing was imported\. There is room for 214 more in total\. Import fewer of them, or use a browser without this limit, such as Chrome\.$/,
  );
  assert.deepEqual(
    ok(listFiles(store)).map((f) => f.path),
    ["worlds\\kept.txt"],
  );
  const u = await store.usage();
  assert.deepEqual([u.handleLimit, u.fileBudget, u.ownFiles], [253, 217, 3]);
  assert.ok(env.openNow() <= 237, `${env.openNow()} handles open`);
  assert.ok(
    lines.some((l) => /refused WebMUSH another file with 253 open/.test(l)),
    lines.join("\n"),
  );
  assert.equal(store.refusalForNewFiles(214), null);
  assert.equal(plainReason(err(store.refusalForNewFiles(1009))), plainReason(e));
  assert.ok(lines.some((l) => /import of 1009 new files and folders was refused/.test(l)));
  // now known: the plan itself refuses, every file with the same sentence, no folder
  const again = ok(await planImport(store, picked));
  assert.ok(again.files.every((f) => f.status === "refused"));
  assert.equal(plainReason(again.files[0]!.error!), plainReason(e));
  assert.deepEqual(again.folders, []);
  // the store works on
  write(store, L + "worlds\\after.txt", "after");
  await betweenRuns(store);
  const slots = (await store.usage()).slots;
  await store.shutdown();
  assert.equal(o.counts.open, 0, "every handle let go");
  const dir = await storeFolder(o.root);
  assert.ok(slotFiles(dir) <= slots + 1, `${slotFiles(dir)} backend files for ${slots} slots`);
  // kept beside the store's folder, never in it
  assert.equal(limitRecord(o)?.figure, 253);
  assert.deepEqual(
    [...dir.files.keys()].filter((n) => !/^s\d{6,}$/.test(n)),
    [],
  );
  // the next session knows it at once
  const s4 = await storeOn(limitHandles(o.env, 253));
  assert.equal((await s4.usage()).handleLimit, 253);
  assert.equal(read(s4, L + "worlds\\after.txt"), "after");
  const refused = ok(await planImport(s4, picked));
  assert.ok(refused.files.every((f) => f.status === "refused"));
  await s4.shutdown();
  // an updated browser starts from the figure of the one before it
  const s3 = await storeOn(limitHandles({ ...o.env, browser: "TestBrowser/2.0" }, 253));
  assert.equal((await s3.usage()).handleLimit, 253);
  await s3.shutdown();
  assert.equal(limitRecord(o, "TestBrowser/2.0")?.figure, 253);
});

test("one refusal with Safari's signature mid-session is a figure; the next start tests it, finds it too low and raises it", async () => {
  const o = fakeOrigin();
  let made = 0;
  const flaky: OpfsEnvironment = {
    ...o.env,
    root: async () => {
      const root = await o.env.root();
      const wrapDir = (d: FakeDir) => ({
        getFileHandle: async (name: string, opts: { create: boolean }) => {
          const fh = await d.getFileHandle(name, opts);
          return {
            createSyncAccessHandle: () => {
              made++;
              return made === 100
                ? Promise.reject(named("UnknownError", "Invalid platform file handle"))
                : fh.createSyncAccessHandle();
            },
          } satisfies FileHandleLike;
        },
        getDirectoryHandle: async (name: string, opts: { create: boolean }) =>
          wrapDir(await d.getDirectoryHandle(name, opts)),
        removeEntry: (name: string) => d.removeEntry(name),
        keys: () => d.keys(),
      });
      return wrapDir(root as FakeDir);
    },
  };
  const store = await storeOn(flaky, { poolTarget: 8 });
  // the refused file is not asked for again; the figure is the count held then
  assert.equal(err(await store.prepare(200)).errno, EMFILE);
  const met = (await store.usage()).handleLimit;
  assert.ok(met !== null && met >= 90 && met < 100, String(met));
  await store.shutdown();
  assert.equal(limitRecord(o)?.figure, met);
  // without the refusal: the probes after the start open past the figure,
  // so it was too low, and it is raised (at most RAISE_CAP in one start)
  const again = await storeOn(o.env, { poolTarget: 8 });
  assert.equal((await again.usage()).handleLimit, met + RAISE_CAP);
  ok(await again.prepare(200));
  await again.shutdown();
  assert.equal(limitRecord(o)?.figure, met + RAISE_CAP);
});

/** A store under a limit of 40 that has learned it: budget 32 files and folders. */
async function lowLimitStore(o = fakeOrigin(), lines: string[] = []) {
  const env = limitHandles(o.env, 40);
  const store = await Store.open(
    await openOpfsBackend(env),
    [{ path: "worlds\\given.txt", kind: "file", data: bytes("given") }],
    { poolTarget: 8, packs: false, onLimit: (l) => lines.push(l) },
  );
  const e = err(await store.prepare(100));
  assert.equal(e.errno, EMFILE);
  assert.equal((await store.usage()).handleLimit, 40);
  return { o, env, store, lines };
}

/** Writes files until the budget refuses one; returns the refusal. */
async function fillToBudget(
  store: Store,
): Promise<{ made: number; refusal: ReturnType<typeof err> }> {
  let made = 0;
  for (;;) {
    const r = store.writeFile(`${L}logs\\f${made}.txt`, bytes(`file ${made}`));
    if (r === undefined) {
      made++;
      continue;
    }
    if (r.errno === EMFILE) return { made, refusal: r };
    assert.equal(r.errno, 28, r.detail); // the pool ran dry: the store prepares more between runs
    await betweenRuns(store);
  }
}

test("a store filled to its budget at a limit of 40: a new file is Too many open files, SQLite's journal and a deletion still work, and it reopens", async () => {
  const { o, env, store, lines } = await lowLimitStore();
  const { made, refusal } = await fillToBudget(store);
  assert.equal(refusal.message, "Too many open files");
  const own = (await store.usage()).ownFiles;
  assert.equal(own, 30);
  assert.equal(plainReason(refusal), budgetSentence(budgetFor(40), 30));
  assert.equal(store.roomForNewFiles(), 0);
  // refused again: not logged again until a file has been made
  const logged = lines.length;
  err(store.writeFile(L + "logs\\more.txt", bytes("x")));
  assert.equal(lines.length, logged);
  assert.match(
    lines.find((l) => /a new file was refused/.test(l))!,
    /budget is 30, below the 40 files the browser let WebMUSH open at once/,
  );
  // a folder, a bulk room request: refused as well, nothing made
  assert.equal(err(store.mkdir(L + "logs\\sub")).errno, EMFILE);
  assert.equal(err(await store.prepare(5)).errno, EMFILE);
  // SQLite's journal takes a place of its own
  const j = ok(
    store.sqlite.open(L + "logs\\x.db-journal", {
      readWrite: true,
      create: true,
      exclusive: false,
      deleteOnClose: false,
    }),
  );
  ok(store.sqlite.write(j, bytes("journal"), 0));
  ok(store.sqlite.close(j));
  ok(store.sqlite.delete(L + "logs\\x.db-journal"));
  // deleting the bundle's file leaves a mark, which may go a little past the budget
  ok(store.remove(L + "worlds\\given.txt"));
  assert.ok(isError(store.stat(L + "worlds\\given.txt")));
  // (the mark and the player's own worlds folder it sits in took two)
  for (const i of [0, 1, 2]) ok(store.remove(`${L}logs\\f${i}.txt`));
  write(store, L + "logs\\again.txt", "room again");
  assert.ok(env.openNow() <= 36);
  await store.shutdown();
  assert.equal(o.counts.open, 0);
  const again = await startStorage(
    { backend: "browser", bundle: [] },
    {
      opfs: limitHandles(o.env, 40),
      store: { poolTarget: 8, packs: false },
    },
  );
  assert.equal(again.kind, "started");
  if (again.kind !== "started") return;
  assert.equal(read(again.storage, `${L}logs\\f${made - 1}.txt`), `file ${made - 1}`);
  assert.equal(read(again.storage, L + "logs\\again.txt"), "room again");
  const u = await again.storage.usage();
  // known at start, and tested: a probe was refused at the figure, which stays
  assert.equal(u.handleLimit, 40);
  await again.storage.shutdown();
});

test('io.open from Lua past the budget: nil, "Too many open files", 24', async () => {
  const { store } = await lowLimitStore();
  await fillToBudget(store);
  const host = await loadVmHost({ storage: store as Storage });
  const state = host.createState("test");
  const r = host.run(
    state,
    bytes(`local f, msg, code = io.open("logs\\\\lua.txt", "w")
      return f == nil, msg, code`),
    bytes("=test"),
  );
  assert.equal(r.kind, "ok");
  if (r.kind !== "ok") return;
  assert.deepEqual(
    r.values.map((v) => (v instanceof Uint8Array ? str(v) : v)),
    [true, "logs\\lua.txt: Too many open files", 24],
  );
  host.closeState(state);
  await store.shutdown();
});

/** A store of `files` files made where nothing limits handles; its origin. */
async function bigStore(files: number): Promise<FakeOrigin> {
  const o = fakeOrigin();
  const store = await storeOn(o.env, { poolTarget: 8 });
  ok(await store.prepare(files + 4));
  for (let i = 0; i < files; i++) {
    write(store, `${L}worlds\\plugins\\p${String(i).padStart(4, "0")}.lua`, `-- plugin ${i}`);
  }
  await store.shutdown();
  return o;
}

/** Starts on `env` and expects a store open for export only. */
async function exportOnlyOn(env: OpfsEnvironment): Promise<ExportOnlyStorage> {
  const r = await startStorage(
    { backend: "browser", bundle: [] },
    {
      opfs: env,
      store: { poolTarget: 8 },
    },
  );
  assert.equal(r.kind, "exportOnly", JSON.stringify(r));
  if (r.kind !== "exportOnly") throw new Error("not export only");
  return r.storage;
}

/** The store's own files the browser refused, of all it refused. */
const storeRefused = (env: { refusedPaths(): readonly string[] }) =>
  env.refusedPaths().filter((p) => p.startsWith("webmush-store/"));

/** Every plugin file of a zip made by `exportEverything`, checked byte for byte. */
async function checkExported(zip: Uint8Array, files: number): Promise<void> {
  const entries = ok(await unzipEntries(zip)).filter((x) => x.kind === "file");
  assert.equal(entries.length, files);
  for (const x of entries) {
    const i = Number(/^MUSHclient\\worlds\\plugins\\p(\d{4})\.lua$/.exec(x.path)![1]);
    assert.equal(str(x.data!), `-- plugin ${i}`);
  }
}

/** The store's folder now. */
const folderOf = (o: FakeOrigin) => originFiles(o.root.dir("webmush-store"));

for (const [limit, files] of [
  [253, 300],
  [40, 50],
  [253, 254],
] as const) {
  test(`a store of ${files} files where at most ${limit} handles can be: export only at the first meeting with at most a group refused, then with not one of its files refused, nothing written, every file exported`, async () => {
    const o = await bigStore(files);
    const before = folderOf(o);
    // the first meeting: one group's worth refused at most, the figure kept
    const env = limitHandles(o.env, limit, SAFARI_MEASURED);
    const first = await exportOnlyOn(env);
    assert.ok(env.refusals() > 0 && env.refusals() <= 64, `${env.refusals()} refused`);
    assert.equal(env.openNow(), 0, "nothing is held once open for export only");
    assert.equal(first.opened, limit);
    assert.equal(first.backendFiles, slotFiles(await storeFolder(o.root)));
    const listed = await first.list();
    assert.equal(listed.length, files);
    assert.equal(listed[0]!.path, `${L}worlds\\plugins\\p0000.lua`);
    const x1 = ok(await exportEverything(first));
    assert.ok(
      x1.notExported.every((n) => /^s\d{6}$/.test(n.path)),
      "only spare files unchecked",
    );
    // the files and folders refused at start were read without a handle, and named
    assert.ok(x1.notLatest.length > 0);
    assert.equal(x1.notLatest.length + x1.notExported.length, storeRefused(env).length);
    await checkExported(x1.zip, files);
    await first.shutdown();
    assert.deepEqual(folderOf(o), before, "not one byte written");
    assert.equal(limitRecord(o)?.figure, limit);
    // every later start: a probe beside the folder is refused, never a file of the store's;
    // the files refused at the first meeting are not asked for again (a
    // refusal may linger), so they are read without a handle and named
    const firstRefused = storeRefused(env).length;
    for (const _ of [2, 3]) {
      const env2 = limitHandles(o.env, limit, SAFARI_MEASURED);
      const second = await exportOnlyOn(env2);
      assert.equal(env2.refusals(), 1);
      assert.ok(
        env2.refusedPaths()[0]!.startsWith("webmush-store.probe-"),
        "no file of the store's",
      );
      assert.equal(second.opened, limit);
      const x2 = ok(await exportEverything(second));
      assert.equal(x2.files, files);
      assert.ok(
        x2.notExported.every((n) => /^s\d{6}$/.test(n.path)),
        "only spare files unchecked",
      );
      assert.equal(x2.notLatest.length + x2.notExported.length, firstRefused);
      await checkExported(x2.zip, files);
      // a second export gives the same
      await checkExported(ok(await exportEverything(second)).zip, files);
      await second.shutdown();
      assert.equal(storeRefused(env2).length, 0);
      assert.equal(limitRecord(o)?.figure, limit);
    }
    assert.equal(o.counts.open, 0);
    assert.deepEqual(folderOf(o), before, "not one byte written");
    // another browser, which allows them all, opens the store as it was
    const again = await storeOn({ ...o.env, browser: "AnotherBrowser/1.0" });
    assert.equal(
      read(again, `${L}worlds\\plugins\\p${String(files - 1).padStart(4, "0")}.lua`),
      `-- plugin ${files - 1}`,
    );
    await again.shutdown();
  });
}

test("a store holding 254 spare files where 253 can be open: never trimmed at start (that would ask for refused files again), and no file of it refused once the figure is known", async () => {
  const o = fakeOrigin();
  const s1 = await storeOn(o.env, { poolTarget: 254 });
  await s1.shutdown();
  const dir = await storeFolder(o.root);
  assert.equal(slotFiles(dir), 254);
  const before = folderOf(o);
  const eo1 = await exportOnlyOn(limitHandles(o.env, 253, SAFARI_MEASURED));
  await eo1.shutdown();
  assert.deepEqual(folderOf(o), before, "no spare removed");
  const env = limitHandles(o.env, 253, SAFARI_MEASURED);
  const eo = await exportOnlyOn(env);
  const x = ok(await eo.exportZip());
  // the spare refused at the first meeting is not asked for again: named, unread
  assert.deepEqual([x.files, x.notLatest], [0, []]);
  assert.ok(x.notExported.length <= 1 && x.notExported.every((n) => /^s\d{6}$/.test(n.path)));
  await eo.shutdown();
  assert.equal(storeRefused(env).length, 0);
  assert.deepEqual(folderOf(o), before, "no spare removed");
  // with room for them all, a normal start trims them as spares
  const r = await startStorage(
    { backend: "browser", bundle: [] },
    {
      opfs: limitHandles(o.env, 300, SAFARI_MEASURED),
      store: { poolTarget: 8 },
    },
  );
  assert.equal(r.kind, "started");
  if (r.kind === "started") await r.storage.shutdown();
  assert.ok(slotFiles(dir) < 254);
});

test("without a limit, spare files above the pool are trimmed at start", async () => {
  const backend = new MemoryBackend();
  const { store } = await memoryStore([], { poolTarget: 16 }, backend);
  ok(await store.prepare(200));
  await store.shutdown();
  const again = await Store.open(backend, [], { poolTarget: 16 });
  assert.equal(again.roomForNewFiles(), 16);
  assert.equal(backend.files.size, 16);
  const u = await again.usage();
  assert.deepEqual([u.handleLimit, u.fileBudget], [null, null]);
});

// Unkind answers beside the measured ones: a closed handle freeing its
// place late, a refused file handle refused again. None of it may write a
// byte or export a file with other bytes; what could not be read is named.
const UNKIND_LIMITS: Array<[string, Parameters<typeof limitHandles>[2]]> = [
  ["a closed handle frees its place 30 ms late", { releaseMs: 30 }],
  ["a refused file handle stays refused", { sticky: true }],
  ["both", { releaseMs: 30, sticky: true }],
];
for (const [what, how] of UNKIND_LIMITS) {
  test(`a store of 300 files where at most 253 can be open and ${what}: export only in both sessions, nothing written, nothing exported wrong`, async () => {
    const o = await bigStore(300);
    const before = folderOf(o);
    for (const _ of [1, 2]) {
      const eo = await exportOnlyOn(limitHandles(o.env, 253, { ...SAFARI_MEASURED, ...how }));
      const x = ok(await exportEverything(eo));
      const files = ok(await unzipEntries(x.zip)).filter((e) => e.kind === "file").length;
      assert.equal(files + x.notExported.filter((n) => !/^s\d{6}$/.test(n.path)).length, 300);
      await checkExported(x.zip, files);
      await eo.shutdown();
      assert.deepEqual(folderOf(o), before);
      await new Promise((r) => setTimeout(r, 50)); // the closed places come back
    }
  });
}

test("places held by someone else leaving fewer than 16: open only to copy out, every file read without a handle and named, no figure learned, nothing written; normal once they are free", async () => {
  const o = await bigStore(300);
  const before = folderOf(o);
  for (const taken of [240, 253]) {
    const env = limitHandles(o.env, 253, { ...SAFARI_MEASURED, taken });
    const eo = await exportOnlyOn(env);
    assert.equal(env.openNow(), 0);
    // the first start met the refusal on a group of the store's files; the
    // second, with the site's refusal on record, on probes only
    if (taken === 253) assert.equal(storeRefused(env).length, 0);
    else assert.ok(storeRefused(env).length <= 64);
    const x = ok(await exportEverything(eo));
    assert.equal(x.notLatest.length, 303, "fewer than 16 places: nothing more is asked for");
    await checkExported(x.zip, 300);
    await eo.shutdown();
    assert.equal(storeRefused(env).length <= (taken === 253 ? 0 : 64), true);
  }
  assert.deepEqual(folderOf(o), before);
  assert.equal(limitRecord(o)?.figure, null, "no figure from fewer than 16");
  const again = await storeOn(o.env);
  assert.equal((await again.usage()).handleLimit, null);
  assert.equal(read(again, `${L}worlds\\plugins\\p0299.lua`), "-- plugin 299");
  await again.shutdown();
});

test("a creation refused at the limit leaves one empty file, never removed on a guess: the record names it, the next start neither opens nor counts it and removes it once held and read as empty", async () => {
  const o = fakeOrigin();
  let taken = 0;
  const how = { ...SAFARI_MEASURED, taken: () => taken };
  const env = limitHandles(o.env, 253, how);
  const backend = await openOpfsBackend(env);
  const store = await Store.open(backend, [], { packs: false });
  assert.equal(err(await store.prepare(1000)).errno, EMFILE); // the figure met
  const { made } = await fillToBudget(store);
  assert.equal((await store.usage()).ownFiles, 217);
  assert.ok(made > 200);
  // no place left (another page takes them all): a new backend file is
  // made and its handle refused; it is left as it is, empty
  taken = 253;
  await assert.rejects(backend.create(9999));
  const dir = await storeFolder(o.root);
  assert.ok(dir.files.has("s009999"));
  assert.equal(dir.files.get("s009999")!.data.len, 0);
  // never asked for again in the session, nor any new file until one is let go of
  await assert.rejects(backend.create(9999), /not asked for/);
  await assert.rejects(backend.create(10000), /not asked for/);
  assert.equal(dir.files.has("s010000"), false);
  taken = 0; // the other page lets go: the record can be written at shut-down
  await store.shutdown();
  const empties = limitRecord(o)?.empties ?? [];
  assert.ok(empties.includes("s009999"), JSON.stringify(empties));
  await new Promise((r) => setTimeout(r, 40)); // the closed handles' places come back
  const again = await storeOn(limitHandles(o.env, 253, how));
  const u = await again.usage();
  assert.equal(u.ownFiles, 217);
  assert.equal(read(again, `${L}logs\\f${made - 1}.txt`), `file ${made - 1}`);
  await again.shutdown();
  for (const name of empties) {
    assert.equal(dir.files.has(name), false, `${name} removed: held and read as holding nothing`);
  }
  assert.deepEqual(limitRecord(o)?.empties, []);
  // Spare files whose removal the browser refused at its limit are still
  // there, free; a start where removal works trims them, and counts the
  // same files as before.
  const third = await storeOn(o.env);
  const u3 = await third.usage();
  assert.equal(u3.ownFiles, 217);
  await third.shutdown();
  assert.equal(slotFiles(dir), u3.slots, "no backend file beyond the store's own");
});

test("spare files the browser would not remove stay, free; never removed at start; a start with places for them all trims them", async () => {
  const o = fakeOrigin();
  const dir = await storeFolder(o.root);
  let refuse = true;
  dir.refuseRemove = () => refuse;
  const backend = await openOpfsBackend(limitHandles(o.env, 40));
  const store = await Store.open(backend, [], { poolTarget: 8, packs: false });
  write(store, L + "kept.txt", "kept");
  // the limit met while preparing room: the spares made beyond the pool
  // are let go, and the browser refuses every removal
  assert.equal(err(await store.prepare(100)).errno, EMFILE);
  const spares = (await store.usage()).slots;
  assert.ok(slotFiles(dir) > spares, "files let go of are still there");
  await store.shutdown();
  assert.deepEqual(
    [...dir.files.keys()].filter((n) => !/^s\d{6,}$/.test(n)).sort(),
    [],
    "no list of files to remove, and the figure kept beside the folder",
  );
  refuse = false;
  // more files than the limit allows: never trimmed at start, nothing written
  const before = folderOf(o);
  if (slotFiles(dir) - (limitRecord(o)?.empties.length ?? 0) > 40) {
    const eo = await exportOnlyOn(limitHandles(o.env, 40, SAFARI_MEASURED));
    await eo.shutdown();
    assert.deepEqual(folderOf(o), before);
  }
  // a start with places for them all trims them as spares
  const again = await storeOn({ ...o.env, browser: "AnotherBrowser/1.0" }, { poolTarget: 8 });
  assert.equal(slotFiles(dir), (await again.usage()).slots);
  assert.equal(read(again, L + "kept.txt"), "kept");
  await again.shutdown();
});
