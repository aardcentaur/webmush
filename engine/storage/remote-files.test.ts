// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The file worker and the engine's side of it, in two threads over the
// tests' stand-in for the private file system: a remote file behaves as an
// open file does, files are found without being opened, at most so many
// are open at once and a closed one is opened again when next used, a file
// the browser refuses fails the open with "Too many open files", and a file
// worker that stops answering fails every request after a limited wait.

import assert from "node:assert/strict";
import { test } from "node:test";
import { isError } from "./errors.ts";
import type { EntryConfig } from "./file-service-entry.test.ts";
import { MAX_OPEN } from "./file-service.ts";
import { type DirectoryLike, openOpfsBackend, type SyncHandleLike } from "./opfs-backend.ts";
import type { RemoteOptions } from "./remote-files.ts";
import { fileWorker, type TestFileWorker } from "./remote-support.test.ts";
import { FREE_KEPT, startStorage } from "./start.ts";
import { bytes, err, ok, read, str, write } from "./support.test.ts";

const L = "C:\\MUSHclient\\";

async function withWorker(
  config: Omit<EntryConfig, "buffer" | "control">,
  options: Partial<RemoteOptions>,
  fn: (w: TestFileWorker) => Promise<void>,
): Promise<void> {
  const w = fileWorker(config, options);
  try {
    await fn(w);
  } finally {
    await w.end();
  }
}

async function make(dir: DirectoryLike, name: string): Promise<SyncHandleLike> {
  return await (await dir.getFileHandle(name, { create: true })).createSyncAccessHandle();
}

async function found(dir: DirectoryLike, name: string): Promise<SyncHandleLike> {
  return await (await dir.getFileHandle(name, { create: false })).createSyncAccessHandle();
}

/** The store as the default way of storing starts it. */
async function start(w: TestFileWorker) {
  const r = await startStorage(
    { backend: "browser", bundle: [] },
    {
      opfs: w.env,
      opfsOptions: { unlimited: true },
      store: { poolTarget: 0, maxSpare: FREE_KEPT },
    },
  );
  if (r.kind !== "started") throw new Error(`the store did not start: ${r.kind}`);
  return r.storage;
}

test("a remote file reads, writes, resizes and gives its size as an open file does", async () => {
  await withWorker({}, {}, async (w) => {
    const root = await w.env.root();
    const dir = await root.getDirectoryHandle("d", { create: true });
    const h = await make(dir, "a");
    assert.equal(h.getSize(), 0);
    assert.equal(h.write(bytes("hello"), { at: 0 }), 5);
    h.write(bytes("!"), { at: 10 });
    assert.equal(h.getSize(), 11);
    const buf = new Uint8Array(20);
    assert.equal(h.read(buf, { at: 0 }), 11);
    assert.equal(str(buf.subarray(0, 11)), "hello\0\0\0\0\0!");
    assert.equal(h.read(buf, { at: 20 }), 0);
    h.truncate(2);
    assert.equal(h.getSize(), 2);
    h.flush();
    h.close();
    assert.throws(() => h.getSize(), { name: "InvalidStateError" });
    assert.equal(w.remote.inspect().open, 0);

    // found again: its size and its start are known, and reading them opens nothing
    const again = await found(dir, "a");
    assert.equal(again.getSize(), 2);
    assert.equal(again.read(buf, { at: 0 }), 2);
    assert.equal(str(buf.subarray(0, 2)), "he");
    assert.equal(again.read(buf, { at: 2 }), 0);
    again.flush();
    assert.equal(w.remote.inspect().open, 0);
    // a write does open it, and what was known of its start is no longer used
    again.write(bytes("HEY"), { at: 0 });
    assert.equal(w.remote.inspect().open, 1);
    assert.equal(again.getSize(), 3);
    assert.equal(again.read(buf, { at: 0 }), 3);
    assert.equal(str(buf.subarray(0, 3)), "HEY");

    await assert.rejects(dir.getFileHandle("missing", { create: false }), {
      name: "NotFoundError",
    });
    await assert.rejects(root.getDirectoryHandle("nowhere", { create: false }));
    await dir.removeEntry("a");
    await assert.rejects(dir.getFileHandle("a", { create: false }), { name: "NotFoundError" });
  });
});

test("a read or a write larger than the file block goes in pieces", async () => {
  await withWorker({}, {}, async (w) => {
    const dir = await w.env.root();
    const h = await make(dir, "big");
    const size = 9 * 1024 * 1024 + 123;
    const data = new Uint8Array(size);
    for (let i = 0; i < size; i += 4099) data[i] = (i * 7) & 0xff;
    data[size - 1] = 0x5a;
    assert.equal(h.write(data, { at: 0 }), size);
    assert.equal(h.getSize(), size);
    const back = new Uint8Array(size + 10);
    assert.equal(h.read(back, { at: 0 }), size);
    assert.deepEqual(back.subarray(0, size), data);
    const tail = new Uint8Array(4);
    assert.equal(h.read(tail, { at: size - 2 }), 2);
    assert.equal(tail[1], 0x5a);
  });
});

test("700 files are listed and found without opening one", async () => {
  await withWorker({}, {}, async (w) => {
    const root = await w.env.root();
    const dir = await root.getDirectoryHandle("many", { create: true });
    const name = (i: number) => `s${String(i).padStart(6, "0")}`;
    const handles: SyncHandleLike[] = [];
    for (let i = 0; i < 700; i++) {
      const h = await make(dir, name(i));
      h.write(bytes(`file ${i}`), { at: 0 });
      handles.push(h);
    }
    const made = w.remote.inspect();
    assert.equal(made.high, MAX_OPEN);
    assert.equal(made.open, MAX_OPEN);
    // every file closed, so that one opened below would show
    for (const h of handles) h.close();
    assert.equal(w.remote.inspect().open, 0);

    const fresh = await root.getDirectoryHandle("many", { create: false });
    const names: string[] = [];
    for await (const n of fresh.keys()) names.push(n);
    assert.equal(names.length, 700);
    assert.deepEqual(names, [...names].sort());
    const buf = new Uint8Array(32);
    for (let i = 699; i >= 0; i--) {
      const h = await found(fresh, name(i));
      const text = `file ${i}`;
      assert.equal(h.getSize(), text.length);
      assert.equal(h.read(buf, { at: 0 }), text.length);
      assert.equal(str(buf.subarray(0, text.length)), text);
    }
    const after = w.remote.inspect();
    assert.equal(after.open, 0);
    assert.equal(after.known, 700);
    assert.equal((await w.report()).open, 0);
  });
});

test("at most so many files are open at once; a closed one is opened again when next used", async () => {
  await withWorker({ maxOpen: 3 }, {}, async (w) => {
    const dir = await w.env.root();
    const files: SyncHandleLike[] = [];
    for (let i = 0; i < 8; i++) files.push(await make(dir, `f${i}`));
    for (let round = 0; round < 3; round++) {
      files.forEach((h, i) => {
        h.write(bytes(`${round}${i};`), { at: round * 3 });
      });
    }
    const buf = new Uint8Array(16);
    files.forEach((h, i) => {
      assert.equal(h.getSize(), 9);
      assert.equal(h.read(buf, { at: 0 }), 9);
      assert.equal(str(buf.subarray(0, 9)), `0${i};1${i};2${i};`);
      h.flush();
    });
    const seen = w.remote.inspect();
    assert.equal(seen.high, 3);
    assert.equal(seen.open, 3);
    assert.equal((await w.report()).open, 3);
  });
});

test("a file the browser refuses: the same refusal again at once, and the other files still work", async () => {
  await withWorker({ limit: 4, maxOpen: 100 }, {}, async (w) => {
    const dir = await w.env.root();
    const files: SyncHandleLike[] = [];
    for (let i = 0; i < 5; i++) files.push(await make(dir, `f${i}`));
    for (let i = 0; i < 4; i++) files[i]!.ready!();
    assert.throws(() => files[4]!.ready!(), {
      name: "UnknownError",
      message: "Invalid platform file handle",
    });
    // a place is free now, but the refused file is not asked for again yet
    files[0]!.close();
    assert.throws(() => files[4]!.write(bytes("x"), { at: 0 }), { name: "UnknownError" });
    files[1]!.write(bytes("still here"), { at: 0 });
    assert.equal(files[1]!.getSize(), 10);
  });
});

test("a file another holder still has, as after a reload: asked for again until it opens", async () => {
  await withWorker({ busyOpens: 4 }, {}, async (w) => {
    const store = await start(w);
    write(store, `${L}logs\\kept.txt`, "kept over the reload");
    assert.equal(read(store, `${L}logs\\kept.txt`), "kept over the reload");
    await store.shutdown();
  });
});

test("a file held elsewhere past the wait: the open fails, and fails at once when tried again", async () => {
  await withWorker({ busyOpens: 100000, busyMs: 80 }, {}, async (w) => {
    const dir = await w.env.root();
    const h = await make(dir, "held");
    const before = Date.now();
    assert.throws(() => h.ready!(), { name: "InvalidStateError" });
    const waited = Date.now() - before;
    assert.ok(waited >= 70 && waited < 2000, `waited ${waited} ms`);
    const again = Date.now();
    assert.throws(() => h.write(bytes("x"), { at: 0 }), { name: "InvalidStateError" });
    assert.ok(Date.now() - again < 60);
  });
});

test("the same where the browser refuses as Chromium and Firefox do: one wait, then refused at once", async () => {
  await withWorker({ busyOpens: 100000, busyMs: 80, busyAsOthers: true }, {}, async (w) => {
    const dir = await w.env.root();
    const h = await make(dir, "held");
    const before = Date.now();
    assert.throws(() => h.ready!(), { name: "NoModificationAllowedError" });
    const waited = Date.now() - before;
    assert.ok(waited >= 70 && waited < 2000, `waited ${waited} ms`);
    const again = Date.now();
    assert.throws(() => h.write(bytes("x"), { at: 0 }), { name: "NoModificationAllowedError" });
    assert.ok(Date.now() - again < 60, `waited ${Date.now() - again} ms again`);
  });
});

test("the store: a new file past what the browser allows is refused with Too many open files", async () => {
  await withWorker({ limit: 40, maxOpen: 100 }, {}, async (w) => {
    const store = await start(w);
    let made = 0;
    let refusal = null;
    for (; made < 200; made++) {
      const f = store.open(`${L}logs\\f${made}.txt`, "w");
      if (isError(f)) {
        refusal = f;
        break;
      }
      ok(store.write(f, bytes(`file ${made}`)));
      ok(store.close(f));
    }
    assert.ok(made > 10 && made < 40, `made ${made}`);
    assert.equal(err(refusal).errno, 24);
    assert.equal(err(refusal).message, "Too many open files");
    assert.equal(read(store, `${L}logs\\f0.txt`), "file 0");
  });
});

test("a file worker that stops answering: the request fails after two waits, later ones at once", async () => {
  await withWorker({}, { answerMs: 40 }, async (w) => {
    const dir = await w.env.root();
    const h = await make(dir, "a");
    h.write(bytes("x"), { at: 0 });
    w.hang();
    const before = Date.now();
    assert.throws(() => h.write(bytes("y"), { at: 1 }), { name: "FileWorkerSilent" });
    const waited = Date.now() - before;
    assert.ok(waited >= 70 && waited < 2000, `waited ${waited} ms`);
    assert.equal(w.silences(), 1);
    assert.equal(w.remote.silent(), true);
    const again = Date.now();
    assert.throws(() => h.truncate(0), { name: "FileWorkerSilent" });
    assert.throws(() => w.remote.inspect(), { name: "FileWorkerSilent" });
    // two requests that waited would have taken four times the limit
    assert.ok(Date.now() - again < 70);
    assert.equal(w.silences(), 1);
  });
});

test("the store starts on files a session left without opening them, and asking usage opens none", async () => {
  await withWorker({}, {}, async (w) => {
    const first = await start(w);
    for (let i = 0; i < 60; i++) write(first, `${L}logs\\f${i}.txt`, `file ${i} `.repeat(i + 1));
    await first.shutdown();
    assert.equal(w.remote.inspect().open, 0);

    const second = await start(w);
    const opened = w.remote.inspect().open;
    assert.ok(opened <= 4, `${opened} files open after the start`);
    const usage = await second.usage();
    assert.equal(usage.files, 60);
    assert.equal(usage.fileBudget, null);
    assert.equal(w.remote.inspect().open, opened);
    for (let i = 0; i < 60; i++) {
      assert.equal(read(second, `${L}logs\\f${i}.txt`), `file ${i} `.repeat(i + 1));
    }
    await second.shutdown();
  });
});

test("the store makes any number of new files in one run, with no spare files kept", async () => {
  await withWorker({}, {}, async (w) => {
    const store = await start(w);
    assert.equal((await store.usage()).spareSlots, 0);
    for (let i = 0; i < 150; i++) write(store, `${L}logs\\n${i}.txt`, `new ${i}`);
    ok(store.mkdir(`${L}logs\\deeper`));
    ok(store.mkdir(`${L}logs\\deeper\\still`));
    for (let i = 0; i < 150; i += 7) assert.equal(read(store, `${L}logs\\n${i}.txt`), `new ${i}`);
    // files a deletion frees are kept for the next new file
    for (let i = 0; i < 30; i++) ok(store.remove(`${L}logs\\n${i}.txt`));
    assert.ok((await store.usage()).spareSlots >= 30);
    await store.shutdown();
    // and all but a few are removed at the next start
    const next = await start(w);
    assert.equal((await next.usage()).spareSlots, FREE_KEPT);
    assert.equal(read(next, `${L}logs\\n149.txt`), "new 149");
    await next.shutdown();
  });
});

test("files a script holds open are closed and opened again behind its back", async () => {
  await withWorker({ maxOpen: 4 }, {}, async (w) => {
    const store = await start(w);
    const ids: number[] = [];
    for (let i = 0; i < 10; i++) ids.push(ok(store.open(`${L}logs\\o${i}.txt`, "w+b")));
    for (let round = 0; round < 3; round++) {
      ids.forEach((id, i) => {
        assert.equal(ok(store.write(id, bytes(`r${round}f${i} `))), 5);
      });
    }
    const buf = new Uint8Array(32);
    ids.forEach((id, i) => {
      ok(store.seek(id, 0, "set"));
      assert.equal(ok(store.read(id, buf)), 15);
      assert.equal(str(buf.subarray(0, 15)), `r0f${i} r1f${i} r2f${i} `);
      ok(store.close(id));
    });
    assert.equal(w.remote.inspect().high, 4);
    await store.shutdown();
  });
});

test("the backend on a file worker: files made, written, deleted and found again", async () => {
  await withWorker({}, {}, async (w) => {
    const backend = await openOpfsBackend(w.env, { unlimited: true });
    assert.equal((await backend.openAll()).size, 0);
    assert.equal(backend.handleLimit?.(), null);
    const a = await backend.create(3);
    const b = backend.createNow!(10);
    assert.equal(a.size(), 0);
    assert.equal(a.write(bytes("hello"), 0), 5);
    b.write(bytes("b"), 0);
    a.flush();
    await backend.delete(10);
    backend.createNow!(7);
    await backend.close();
    const again = await openOpfsBackend(w.env, { unlimited: true });
    const files = await again.openAll();
    assert.deepEqual([...files.keys()], [3, 7]);
    assert.equal(files.get(3)!.size(), 5);
    const buf = new Uint8Array(8);
    assert.equal(files.get(3)!.read(buf, 0), 5);
    assert.equal(str(buf.subarray(0, 5)), "hello");
    await again.close();
    // nothing was written beside the store's folder: no figure is remembered
    const report = await w.report();
    assert.deepEqual(
      [...report.files.files.keys()].filter((p) => !p.startsWith("webmush-store/")),
      [],
    );
  });
});
