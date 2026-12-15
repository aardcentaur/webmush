// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Whole-file saves without a kill: a save of one of the player's files
// writes a copy and frees the old slot; where it writes in place instead (a
// handle open on the file, no spare file, no room for the copy); text mode;
// how a start chooses between the two copies an interrupted save leaves,
// a clock that went backwards included. Then three error paths: a creation
// whose header landed while nothing could be written after it, a folder
// removed with a mark whose leftovers could not be freed and then made
// again, and the names a start gives entries it renames.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Backend, BackendFile } from "../api/storage.ts";
import { isError } from "./errors.ts";
import { copyOrigin, fakeOrigin, named, originFiles } from "./fake-opfs.ts";
import {
  COPY,
  encodeHeader,
  HEADER,
  newestHeader,
  type SlotType,
  T_DIR,
  T_FILE,
  T_FREE,
} from "./header.ts";
import { MemFile, MemoryBackend } from "./memory-backend.ts";
import {
  type DirectoryLike,
  type FileHandleLike,
  openOpfsBackend,
  type OpfsEnvironment,
} from "./opfs-backend.ts";
import { startStorage } from "./start.ts";
import { Store } from "./store.ts";
import { bytes, ok, read, str, write } from "./support.test.ts";

const L = "C:\\MUSHclient\\";

function slotOf(s: Store, path: string): number {
  const e = s.layout().find((x) => x.path.toUpperCase() === path.toUpperCase());
  assert.ok(e !== undefined, `${path} is in the layout`);
  return e.slot;
}

function headerOf(mem: MemoryBackend, n: number) {
  const f = mem.files.get(n)!;
  const raw = new Uint8Array(HEADER);
  raw.set(f.buf.subarray(0, Math.min(f.len, HEADER)));
  return { h: newestHeader(raw), len: f.len };
}

/** A backend file holding one header (in the copy its sequence number picks) and data. */
function slotFile(
  seq: number,
  type: SlotType,
  uid: number,
  parent: number,
  name: string,
  mtime: number,
  data = "",
): MemFile {
  const f = new MemFile();
  f.write(new Uint8Array(HEADER), 0);
  f.write(
    encodeHeader({ seq, type, opaque: false, uid, parent, ctime: 1, mtime, name }),
    (seq & 1) * COPY,
  );
  if (data.length > 0) f.write(bytes(data), HEADER);
  return f;
}

test("a save of one of the player's files writes a copy into a spare file and frees the old one", async () => {
  const mem = new MemoryBackend();
  const s = await Store.open(mem, [], { poolTarget: 8 });
  write(s, `${L}mine.txt`, "o".repeat(3000));
  const before = slotOf(s, `${L}mine.txt`);
  const uid = headerOf(mem, before).h!.uid;
  write(s, `${L}mine.txt`, "new bytes");
  const after = slotOf(s, `${L}mine.txt`);
  assert.notEqual(after, before, "the file is in another slot");
  assert.equal(headerOf(mem, after).h!.uid, uid, "as the same entry");
  assert.equal(headerOf(mem, before).h!.type, T_FREE, "the old slot is free");
  assert.equal(headerOf(mem, before).len, HEADER, "and holds no data");
  assert.equal(read(s, `${L}mine.txt`), "new bytes");
  await s.shutdown();
  const again = await Store.open(mem, [], { poolTarget: 8 });
  assert.deepEqual(again.repairs, []);
  assert.equal(read(again, `${L}mine.txt`), "new bytes");
  await again.shutdown();
});

test("a save writes in place, as before, where a handle is open on the file", async () => {
  const mem = new MemoryBackend();
  const s = await Store.open(mem, [], { poolTarget: 8 });
  write(s, `${L}mine.txt`, "old bytes");
  const before = slotOf(s, `${L}mine.txt`);
  const fd = ok(s.open(`${L}mine.txt`, "rb"));
  ok(s.writeFile(`${L}mine.txt`, bytes("new bytes, longer")));
  assert.equal(slotOf(s, `${L}mine.txt`), before, "the same slot");
  const buf = new Uint8Array(64);
  const n = ok(s.read(fd, buf));
  assert.equal(str(buf.subarray(0, n)), "new bytes, longer", "the open handle reads the new bytes");
  ok(s.close(fd));
  await s.shutdown();
});

test("a save writes in place where SQLite holds a lock on the file", async () => {
  const mem = new MemoryBackend();
  const s = await Store.open(mem, [], { poolTarget: 8 });
  write(s, `${L}map.db`, "old bytes");
  const before = slotOf(s, `${L}map.db`);
  const db = ok(
    s.sqlite.open(`${L}map.db`, {
      readWrite: true,
      create: false,
      exclusive: false,
      deleteOnClose: false,
    }),
  );
  ok(s.sqlite.lock(db, 1));
  ok(s.writeFile(`${L}map.db`, bytes("new bytes")));
  assert.equal(slotOf(s, `${L}map.db`), before, "the same slot");
  ok(s.sqlite.unlock(db, 0));
  ok(s.sqlite.close(db));
  assert.equal(read(s, `${L}map.db`), "new bytes");
  await s.shutdown();
});

test("a save writes in place where no spare file is ready", async () => {
  const mem = new MemoryBackend();
  const s = await Store.open(mem, [], { poolTarget: 4 });
  write(s, `${L}a.txt`, "old a");
  // every spare file taken; the top-up has not run
  for (let i = 0; !isError(s.writeFile(`${L}f${i}.txt`, bytes("f"))); i++) assert.ok(i < 8);
  const before = slotOf(s, `${L}a.txt`);
  ok(s.writeFile(`${L}a.txt`, bytes("new a")));
  assert.equal(slotOf(s, `${L}a.txt`), before, "the same slot");
  assert.equal(read(s, `${L}a.txt`), "new a");
  await s.shutdown();
});

test("a save writes in place where the quota has no room for the copy, the spare file given back clean", async () => {
  const mem = new MemoryBackend();
  let full = 0;
  let refused = 0;
  const wrap = (f: BackendFile): BackendFile => ({
    read: (b, at) => f.read(b, at),
    write: (b, at) => {
      try {
        return f.write(b, at);
      } catch (e) {
        refused++;
        throw e;
      }
    },
    truncate: (n) => f.truncate(n),
    size: () => f.size(),
    flush: () => f.flush(),
  });
  const backend: Backend = {
    name: "counting",
    persistent: false,
    openAll: async () => new Map([...(await mem.openAll())].map(([n, f]) => [n, wrap(f)])),
    create: async (n) => wrap(await mem.create(n)),
    delete: (n) => mem.delete(n),
    close: () => mem.close(),
    estimate: () => mem.estimate(),
  };
  const s = await Store.open(backend, [], { poolTarget: 8, onNoSpace: () => full++ });
  write(s, `${L}mine.txt`, "o".repeat(3000));
  const before = slotOf(s, `${L}mine.txt`);
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
  mem.quotaBytes = mem.bytes() + 1000; // room for the file in place, not beside it
  ok(s.writeFile(`${L}mine.txt`, bytes("n".repeat(3000))));
  assert.equal(refused, 1, "the copy was tried and refused for the quota");
  assert.equal(slotOf(s, `${L}mine.txt`), before, "the same slot");
  assert.equal(read(s, `${L}mine.txt`), "n".repeat(3000));
  assert.equal(full, 0, "a save that succeeded tells nobody the store is full");
  for (const [n, f] of mem.files) {
    if (n === before) continue;
    const { h } = headerOf(mem, n);
    // a spare holds its header and nothing more (an empty one is the top-up's, refused room)
    if (h === null || h.type === T_FREE) assert.ok(f.len <= HEADER, `spare ${n} is clean`);
  }
  await s.shutdown();
  mem.quotaBytes = null;
  const again = await Store.open(mem, [], { poolTarget: 8 });
  assert.deepEqual(again.repairs, []);
  assert.equal(read(again, `${L}mine.txt`), "n".repeat(3000));
  await again.shutdown();
});

test("a save in text mode stores byte for byte what writing the file in text mode stores", async () => {
  const mem = new MemoryBackend();
  const s = await Store.open(mem, [], { poolTarget: 8 });
  const data = bytes("line one\nline two\r\nthree\n\x1a tail\n");
  const fd = ok(s.open(`${L}by-hand.txt`, "wt"));
  ok(s.write(fd, data));
  ok(s.close(fd));
  const want = read(s, `${L}by-hand.txt`);
  write(s, `${L}saved.txt`, "old contents");
  const before = slotOf(s, `${L}saved.txt`);
  ok(s.writeFile(`${L}saved.txt`, data, { text: true }));
  assert.notEqual(slotOf(s, `${L}saved.txt`), before, "written as a copy");
  assert.equal(read(s, `${L}saved.txt`), want, "a replaced file");
  ok(s.writeFile(`${L}new.txt`, data, { text: true }));
  assert.equal(read(s, `${L}new.txt`), want, "a new file");
  assert.equal(
    str(ok(s.readFile(`${L}saved.txt`, { text: true }))),
    str(ok(s.readFile(`${L}by-hand.txt`, { text: true }))),
  );
  await s.shutdown();
});

test("a save after the clock went backwards: the copy's modified time is still later than the old one's", async () => {
  let t = 5_000_000;
  const mem = new MemoryBackend();
  const s = await Store.open(mem, [], { poolTarget: 8, now: () => (t -= 1000) });
  write(s, `${L}mine.txt`, "old");
  const old = s.layout().find((e) => e.path === `${L}mine.txt`)!.modifiedMs;
  write(s, `${L}mine.txt`, "new");
  const now = s.layout().find((e) => e.path === `${L}mine.txt`)!.modifiedMs;
  assert.ok(now > old, `modified ${now} after ${old}`);
  await s.shutdown();
});

test("a start meeting two copies of one file (same entry, folder and name): the later modified time is kept, the lower slot when equal, and only then", async () => {
  const at = (files: Array<[number, MemFile]>) => new MemoryBackend(new Map(files));
  // the higher slot is the later copy
  {
    const s = await Store.open(
      at([
        [0, slotFile(2, T_FILE, 77, 0, "x.txt", 1000, "old copy")],
        [1, slotFile(2, T_FILE, 77, 0, "x.txt", 2000, "new copy")],
      ]),
      [],
      { poolTarget: 4 },
    );
    assert.equal(read(s, "C:\\x.txt"), "new copy");
    assert.equal(s.repairs.length, 1, s.repairs.join("; "));
    assert.match(s.repairs[0]!, /slot 0: .*left by a save that was cut short/);
    await s.shutdown();
  }
  // the lower slot is the later copy
  {
    const s = await Store.open(
      at([
        [0, slotFile(2, T_FILE, 77, 0, "x.txt", 3000, "new copy")],
        [1, slotFile(2, T_FILE, 77, 0, "x.txt", 2000, "old copy")],
      ]),
      [],
      { poolTarget: 4 },
    );
    assert.equal(read(s, "C:\\x.txt"), "new copy");
    assert.match(s.repairs.join("; "), /slot 1: .*left by a save that was cut short/);
    await s.shutdown();
  }
  // equal times: the lower slot
  {
    const s = await Store.open(
      at([
        [0, slotFile(2, T_FILE, 77, 0, "x.txt", 2000, "lower")],
        [1, slotFile(2, T_FILE, 77, 0, "x.txt", 2000, "higher")],
      ]),
      [],
      { poolTarget: 4 },
    );
    assert.equal(read(s, "C:\\x.txt"), "lower");
    assert.match(s.repairs.join("; "), /slot 1: .*left by a save that was cut short/);
    await s.shutdown();
  }
  // another name, another folder, or a folder: a duplicate uid as before (the lower slot kept)
  for (const second of [
    slotFile(2, T_FILE, 77, 0, "y.txt", 9000, "later"),
    slotFile(2, T_FILE, 77, 55, "x.txt", 9000, "later"),
    slotFile(2, T_DIR, 77, 0, "x.txt", 9000),
  ]) {
    const s = await Store.open(
      at([
        [0, slotFile(2, T_FILE, 77, 0, "x.txt", 1000, "first")],
        [1, slotFile(2, T_DIR, 55, 0, "d", 1000)],
        [2, second],
      ]),
      [],
      { poolTarget: 4 },
    );
    assert.equal(read(s, "C:\\x.txt"), "first");
    assert.deepEqual(s.repairs, ["slot 2: duplicate uid 77; discarded"]);
    await s.shutdown();
  }
});

/** A backend over `mem` that can be told: the next flush fails, and every write after it. */
function failing(mem: MemoryBackend): {
  backend: Backend;
  arm: () => void;
  failWrite: (nth: number) => void;
  failTruncates: () => void;
  heal: () => void;
} {
  let flushFails = false;
  let writesFail = false;
  let nthWrite = 0;
  let truncatesFail = false;
  const wrap = (f: BackendFile): BackendFile => ({
    read: (b, at) => f.read(b, at),
    write: (b, at) => {
      if (writesFail) throw named("UnknownError", "the write failed");
      if (nthWrite > 0 && --nthWrite === 0) throw named("UnknownError", "the write failed");
      return f.write(b, at);
    },
    truncate: (n) => {
      if (truncatesFail) throw named("UnknownError", "the resize failed");
      f.truncate(n);
    },
    size: () => f.size(),
    flush: () => {
      if (flushFails) {
        flushFails = false;
        writesFail = true;
        throw named("UnknownError", "the flush failed");
      }
      f.flush();
    },
  });
  return {
    backend: {
      name: "failing",
      persistent: false,
      openAll: async () => new Map([...(await mem.openAll())].map(([n, f]) => [n, wrap(f)])),
      create: async (n) => wrap(await mem.create(n)),
      delete: (n) => mem.delete(n),
      close: () => mem.close(),
      estimate: () => mem.estimate(),
    },
    arm: () => {
      flushFails = true;
    },
    failWrite: (nth) => {
      nthWrite = nth;
    },
    failTruncates: () => {
      truncatesFail = true;
    },
    heal: () => {
      flushFails = false;
      writesFail = false;
      nthWrite = 0;
      truncatesFail = false;
    },
  };
}

test("a new file whose header landed, whose flush failed, and whose free header could not be written: not brought back at the next start", async () => {
  const mem = new MemoryBackend();
  const { backend, arm, heal } = failing(mem);
  const s = await Store.open(backend, [], { poolTarget: 8 });
  write(s, `${L}first.txt`, "first"); // the folder exists
  arm();
  const e = s.writeFile(`${L}ghost.txt`, bytes("never"));
  heal();
  assert.ok(e !== undefined && isError(e), "the creation reported failing");
  assert.ok(isError(s.stat(`${L}ghost.txt`)), "not in this session");
  await s.shutdown();
  const again = await Store.open(mem, [], { poolTarget: 8 });
  assert.ok(isError(again.stat(`${L}ghost.txt`)), "nor at the next start");
  assert.equal(read(again, `${L}first.txt`), "first");
  await again.shutdown();
});

test("a folder that came with the client removed with a mark whose leftovers could not be freed, then made again: none of them in the new folder, now or at the next start", async () => {
  const bundle = [{ path: "lua\\sub\\c.lua", kind: "file" as const, data: bytes("c") }];
  const mem = new MemoryBackend();
  const { backend, failWrite, heal } = failing(mem);
  const s = await Store.open(backend, bundle, { poolTarget: 8 });
  ok(s.remove(`${L}lua\\sub\\c.lua`)); // a mark in a player folder over the bundle's
  assert.equal(s.markCount(), 1);
  failWrite(2); // the folder's mark lands; freeing the mark under it fails
  // what rmdir answers here is not what this test is about; the folder is gone either way
  s.rmdir(`${L}lua\\sub`);
  heal();
  assert.ok(isError(s.stat(`${L}lua\\sub`)), "the folder is gone");
  ok(s.mkdir(`${L}lua\\sub`));
  assert.deepEqual(
    ok(s.readdir(`${L}lua\\sub\\*`)).map((x) => x.name),
    [".", ".."],
  );
  assert.equal(s.markCount(), 0, "the new folder holds no mark of the old one");
  await s.shutdown();
  const again = await Store.open(mem, bundle, { poolTarget: 8 });
  assert.deepEqual(again.repairs, []);
  assert.equal(again.markCount(), 0, "nor at the next start");
  await again.shutdown();
});

test("a start's renames never take a name already in the folder", async () => {
  // a file already named as the second copy would be renamed
  {
    const s = await Store.open(
      new MemoryBackend(
        new Map([
          [0, slotFile(2, T_FILE, 30, 0, "x.txt~20", 1, "already")],
          [1, slotFile(2, T_FILE, 10, 0, "x.txt", 1, "first")],
          [2, slotFile(2, T_FILE, 20, 0, "x.txt", 1, "second")],
        ]),
      ),
      [],
      { poolTarget: 4 },
    );
    const names = ok(s.readdir("C:\\*"))
      .filter((e) => !e.folder)
      .map((e) => e.name);
    assert.equal(names.length, 3, `every file listed: ${names.join(", ")}`);
    const all = names.map((n) => read(s, "C:\\" + n)).sort();
    assert.deepEqual(all, ["already", "first", "second"]);
    await s.shutdown();
  }
});

test("a start's move of an entry without a folder to the root never hides one already named so", async () => {
  {
    const s = await Store.open(
      new MemoryBackend(
        new Map([
          [0, slotFile(2, T_FILE, 30, 0, "orphan-40-y.txt", 1, "already")],
          [1, slotFile(2, T_FILE, 40, 999, "y.txt", 1, "lost parent")],
        ]),
      ),
      [],
      { poolTarget: 4 },
    );
    const names = ok(s.readdir("C:\\*"))
      .filter((e) => !e.folder)
      .map((e) => e.name);
    assert.equal(names.length, 2, `every file listed: ${names.join(", ")}`);
    const all = names.map((n) => read(s, "C:\\" + n)).sort();
    assert.deepEqual(all, ["already", "lost parent"]);
    await s.shutdown();
  }
});

test("a start's renames never take a name an entry in a higher slot holds", async () => {
  // two of one name, and the player's own file already named as the second would be renamed
  {
    const s = await Store.open(
      new MemoryBackend(
        new Map([
          [0, slotFile(2, T_FILE, 10, 0, "x.txt", 1, "first")],
          [1, slotFile(2, T_FILE, 20, 0, "x.txt", 1, "second")],
          [2, slotFile(2, T_FILE, 30, 0, "x.txt~20", 1, "already")],
        ]),
      ),
      [],
      { poolTarget: 4 },
    );
    assert.equal(read(s, "C:\\x.txt~20"), "already", "the player's own name is kept");
    assert.equal(read(s, "C:\\x.txt"), "first");
    const names = ok(s.readdir("C:\\*"))
      .filter((e) => !e.folder)
      .map((e) => e.name);
    assert.equal(names.length, 3, names.join(", "));
    await s.shutdown();
  }
  // an entry without a folder, and a file at the root already named as it would be moved
  {
    const s = await Store.open(
      new MemoryBackend(
        new Map([
          [0, slotFile(2, T_FILE, 40, 999, "y.txt", 1, "lost parent")],
          [1, slotFile(2, T_FILE, 30, 0, "orphan-40-y.txt", 1, "already")],
        ]),
      ),
      [],
      { poolTarget: 4 },
    );
    assert.equal(read(s, "C:\\orphan-40-y.txt"), "already", "the player's own name is kept");
    const names = ok(s.readdir("C:\\*"))
      .filter((e) => !e.folder)
      .map((e) => e.name);
    assert.equal(names.length, 2, names.join(", "));
    await s.shutdown();
  }
});

/** A store whose next save writes its copy and then fails to free the old slot. */
async function oldSlotNotFreed(truncatesToo: boolean) {
  const mem = new MemoryBackend();
  const f = failing(mem);
  const s = await Store.open(f.backend, [], { poolTarget: 8 });
  ok(s.mkdir(`${L}imp`));
  write(s, `${L}imp\\one.txt`, "OLD");
  await new Promise((r) => setTimeout(r, 0));
  // a save's writes: the data, the copy's header, the old slot's free header
  const fail = () => {
    f.failWrite(3);
    if (truncatesToo) f.failTruncates();
  };
  return { mem, s, fail, heal: f.heal };
}

test("a save whose old slot's free header could not be written, then the file deleted: it stays deleted", async () => {
  const { mem, s, fail, heal } = await oldSlotNotFreed(false);
  fail();
  assert.equal(s.writeFile(`${L}imp\\one.txt`, bytes("NEW")), undefined);
  heal();
  assert.equal(read(s, `${L}imp\\one.txt`), "NEW");
  ok(s.remove(`${L}imp\\one.txt`));
  await s.shutdown();
  const again = await Store.open(mem, [], { poolTarget: 8 });
  assert.ok(isError(again.stat(`${L}imp\\one.txt`)), "the old bytes did not come back");
  await again.shutdown();
});

test("a save whose old slot's free header could not be written, then the file renamed: only the new bytes, at the new name", async () => {
  const { mem, s, fail, heal } = await oldSlotNotFreed(false);
  fail();
  assert.equal(s.writeFile(`${L}imp\\one.txt`, bytes("NEW")), undefined);
  heal();
  ok(s.rename(`${L}imp\\one.txt`, `${L}imp\\two.txt`));
  await s.shutdown();
  const again = await Store.open(mem, [], { poolTarget: 8 });
  assert.ok(isError(again.stat(`${L}imp\\one.txt`)), "the old name did not come back");
  assert.equal(read(again, `${L}imp\\two.txt`), "NEW");
  await again.shutdown();
});

test("an import that replaces a file with an older modified time, its old slot's free header not written: the imported bytes", async () => {
  const { mem, s, fail, heal } = await oldSlotNotFreed(false);
  fail();
  const r = ok(
    await s.importEntries(
      `${L}imp`,
      [{ path: "one.txt", kind: "file", data: bytes("NEW"), modifiedMs: 1000 }],
      { replace: true },
    ),
  );
  heal();
  assert.equal(r.files, 1);
  await s.shutdown();
  const again = await Store.open(mem, [], { poolTarget: 8 });
  assert.equal(read(again, `${L}imp\\one.txt`), "NEW");
  await again.shutdown();
});

test("a save whose old slot could be neither freed nor emptied: what is left on disk", async () => {
  // nothing else changed: the next start keeps the later copy, the new bytes
  {
    const { mem, s, fail, heal } = await oldSlotNotFreed(true);
    fail();
    assert.equal(s.writeFile(`${L}imp\\one.txt`, bytes("NEW")), undefined);
    heal();
    await s.shutdown();
    const again = await Store.open(mem, [], { poolTarget: 8 });
    assert.equal(read(again, `${L}imp\\one.txt`), "NEW");
    assert.match(again.repairs.join("; "), /left by a save that was cut short/);
    await again.shutdown();
  }
  // the file then deleted: the old copy is all that names it, and it comes back
  {
    const { mem, s, fail, heal } = await oldSlotNotFreed(true);
    fail();
    assert.equal(s.writeFile(`${L}imp\\one.txt`, bytes("NEW")), undefined);
    heal();
    ok(s.remove(`${L}imp\\one.txt`));
    await s.shutdown();
    const again = await Store.open(mem, [], { poolTarget: 8 });
    assert.equal(read(again, `${L}imp\\one.txt`), "OLD");
    await again.shutdown();
  }
});

test("a save over a deleted file that came with the client, its header landed and nothing writable after: not there at the next start", async () => {
  const bundle = [{ path: "worlds\\given.mcl", kind: "file" as const, data: bytes("<shipped/>") }];
  const mem = new MemoryBackend();
  const { backend, arm, heal } = failing(mem);
  const s = await Store.open(backend, bundle, { poolTarget: 8 });
  ok(s.remove(`${L}worlds\\given.mcl`));
  arm();
  const e = s.writeFile(`${L}worlds\\given.mcl`, bytes("never"));
  heal();
  assert.ok(e !== undefined && isError(e), "told failed");
  assert.ok(isError(s.stat(`${L}worlds\\given.mcl`)), "still deleted in this session");
  await s.shutdown();
  const again = await Store.open(mem, bundle, { poolTarget: 8 });
  assert.ok(isError(again.stat(`${L}worlds\\given.mcl`)), "still deleted at the next start");
  assert.equal(again.markCount(), 1);
  await again.shutdown();
});

test("a store whose new spare files fail at open for a reason that is not the quota still opens, and a new file past its spares is refused with that reason", async () => {
  const mem = new MemoryBackend();
  const first = await Store.open(mem, [], { poolTarget: 2 });
  write(first, `${L}kept.txt`, "kept");
  await first.shutdown();
  const backend: Backend = {
    name: "unreadable",
    persistent: false,
    openAll: () => mem.openAll(),
    create: (n) =>
      mem.files.has(n)
        ? mem.create(n)
        : Promise.reject(named("NotReadableError", "The file could not be read.")),
    delete: (n) => mem.delete(n),
    close: () => mem.close(),
    estimate: () => mem.estimate(),
  };
  const s = await Store.open(backend, [], { poolTarget: 16 });
  assert.equal(read(s, `${L}kept.txt`), "kept");
  assert.match(s.lastTopUpError?.detail ?? "", /NotReadableError/);
  let e: unknown;
  for (let i = 0; i < 40 && !isError(e); i++) e = s.writeFile(`${L}new${i}.txt`, bytes("x"));
  assert.ok(isError(e));
  assert.equal(e.errno, s.lastTopUpError!.errno);
  assert.match(e.detail, /NotReadableError/);
  await s.shutdown();
});

test("a store whose new spare files fail at open on the private file system: the start ends started", async () => {
  const o = fakeOrigin("Maker/1.0");
  const made = await Store.open(await openOpfsBackend(o.env), [], { poolTarget: 2 });
  ok(await made.prepare(12));
  for (let i = 0; i < 10; i++) ok(made.writeFile(`C:\\f${i}.txt`, bytes(`file ${i}`)));
  await made.shutdown();
  const c = copyOrigin(originFiles(o.root), {}, "Chrome/140");
  const existing = new Set([...c.root.dir("webmush-store").files.keys()]);
  const wrapDir = (d: DirectoryLike, store: boolean): DirectoryLike => ({
    getFileHandle: async (n, opt) => {
      const fh = await d.getFileHandle(n, opt);
      if (!store || existing.has(n)) return fh;
      const out: FileHandleLike = {
        ...(fh.getFile === undefined ? {} : { getFile: fh.getFile.bind(fh) }),
        createSyncAccessHandle: () =>
          Promise.reject(named("NotReadableError", "The file could not be read.")),
      };
      return out;
    },
    getDirectoryHandle: async (n, opt) =>
      wrapDir(await d.getDirectoryHandle(n, opt), n === "webmush-store"),
    removeEntry: (n) => d.removeEntry(n),
    keys: () => d.keys(),
  });
  const env: OpfsEnvironment = { ...c.env, root: async () => wrapDir(await c.env.root(), false) };
  const r = await startStorage(
    { backend: "browser", bundle: [] },
    {
      opfs: env,
      store: { poolTarget: 16 },
    },
  );
  if (r.kind === "started" || r.kind === "exportOnly") await r.storage.shutdown();
  assert.equal(r.kind, "started");
});

test("an import sized to the budget that replaces the player's copy of a file the client keeps, the record's file deleted: applied whole", async () => {
  const bundle = [
    { path: "worlds\\kept.mcl", kind: "file" as const, data: bytes("<kept/>"), keep: true },
  ];
  const mem = new MemoryBackend();
  const limited: Backend = {
    name: "limited",
    persistent: false,
    openAll: () => mem.openAll(),
    create: (n) => mem.create(n),
    delete: (n) => mem.delete(n),
    close: () => mem.close(),
    estimate: () => mem.estimate(),
    handleLimit: () => 40,
  };
  const s = await Store.open(limited, bundle, { poolTarget: 8 });
  assert.equal(ok(s.stat(`${L}worlds\\kept.mcl`)).origin, "default", "a copy nobody has written");
  ok(s.remove(`${L}webmush\\defaults.json`));
  let n = 0;
  while (s.refusalForNewFiles(n + 1) === null) n++;
  assert.ok(n > 2, `room for ${n}`);
  const entries = [
    { path: "kept.mcl", kind: "file" as const, data: bytes("player's edit") },
    ...Array.from({ length: n }, (_, i) => ({
      path: `new${i}.txt`,
      kind: "file" as const,
      data: bytes(`${i}`),
    })),
  ];
  const r = ok(await s.importEntries(`${L}worlds`, entries, { replace: true }));
  assert.deepEqual(
    r.failed.map((f) => f.path),
    [],
    "nothing refused part-way",
  );
  assert.equal(r.files, n + 1);
  assert.equal(ok(s.stat(`${L}worlds\\kept.mcl`)).origin, "modified");
  await s.shutdown();
  const again = await Store.open(mem, bundle, { poolTarget: 8 });
  assert.equal(read(again, `${L}worlds\\kept.mcl`), "player's edit");
  assert.equal(ok(again.stat(`${L}worlds\\kept.mcl`)).origin, "modified");
  await again.shutdown();
});

test("a save over a deleted file that came with the client with no spare file ready, its header landed and nothing writable after: what is left on disk", async () => {
  // The mark's own slot is made into the file; a header that landed cannot
  // be undone without a write, so the save the player was told failed is
  // there, whole, at the next start.
  const bundle = [{ path: "worlds\\given.mcl", kind: "file" as const, data: bytes("<shipped/>") }];
  const mem = new MemoryBackend();
  const { backend, arm, heal } = failing(mem);
  const s = await Store.open(backend, bundle, { poolTarget: 3 });
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
  ok(s.remove(`${L}worlds\\given.mcl`));
  for (let i = 0; i < 50 && s.writeFile(`${L}x${i}.txt`, bytes("")) === undefined; i++);
  assert.equal(s.roomForNewFiles(), 0, "no spare file ready");
  arm();
  const e = s.writeFile(`${L}worlds\\given.mcl`, bytes("never"));
  heal();
  assert.ok(e !== undefined && isError(e), "told failed");
  assert.ok(isError(s.stat(`${L}worlds\\given.mcl`)), "still deleted in this session");
  await s.shutdown();
  const again = await Store.open(mem, bundle, { poolTarget: 8 });
  assert.equal(read(again, `${L}worlds\\given.mcl`), "never");
  await again.shutdown();
});
