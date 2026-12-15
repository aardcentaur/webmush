// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// When the browser's private file system throws: the store's error keeps
// the browser's exception name and message, which call failed on which of
// the backend's files, how many handles were open and how the store stood,
// so that a failure seen only as "could not read or write the file" can be
// told apart afterwards. A refusal for want of room is "No space left on
// device" under every name a browser uses for it, never a general failure.
//
// The browser is a fake that can throw any exception from any call, and can
// refuse synchronous handles past a set number held open at once.

import assert from "node:assert/strict";
import { test } from "node:test";
import { blobOf } from "./fake-opfs.ts";
import { MemFile } from "./memory-backend.ts";
import {
  type DirectoryLike,
  type FileHandleLike,
  openOpfsBackend,
  type OpfsEnvironment,
  type SyncHandleLike,
} from "./opfs-backend.ts";
import {
  BackendFailure,
  EIO,
  EMFILE,
  ENOSPC,
  fromThrown,
  isQuotaThrown,
  plainReason,
  thrownDetail,
} from "./errors.ts";
import { startStorage } from "./start.ts";
import { Store } from "./store.ts";
import { bytes, err, ok, read, write } from "./support.test.ts";

function named(name: string, message = `${name} from the fake browser`): Error {
  return Object.assign(new Error(message), { name });
}

type SyncOp = "read" | "write" | "truncate" | "flush" | "getSize";

/** One origin's private file system, with faults on demand. */
class Browser {
  /** Synchronous handles open now, across every file. */
  open = 0;
  /** At most this many handles open at once; the next is refused with `limitError`. */
  limit = Infinity;
  limitError: () => unknown = () => named("UnknownError", "Invalid platform file handle");
  /** Thrown by the next synchronous call of this kind (then cleared). */
  syncFault: { op: SyncOp; error: unknown } | null = null;
  /** Thrown by the next getFileHandle (then cleared). */
  getFault: unknown = null;
  readonly files = new Map<string, MemFile>();
  readonly env: OpfsEnvironment;

  constructor() {
    const sync = (file: MemFile): SyncHandleLike => {
      let closed = false;
      const guard = (op: SyncOp) => {
        if (closed) throw named("InvalidStateError");
        const f = this.syncFault;
        if (f !== null && f.op === op) {
          this.syncFault = null;
          throw f.error;
        }
      };
      return {
        read(buffer, { at }) {
          guard("read");
          const n = Math.max(0, Math.min(buffer.length, file.len - at));
          buffer.set(file.buf.subarray(at, at + n));
          return n;
        },
        write(buffer, { at }) {
          guard("write");
          file.write(buffer, at);
          return buffer.length;
        },
        truncate(size) {
          guard("truncate");
          file.truncate(size);
        },
        getSize() {
          guard("getSize");
          return file.len;
        },
        flush() {
          guard("flush");
        },
        close: () => {
          if (!closed) this.open--;
          closed = true;
        },
      };
    };
    const handle = (name: string): FileHandleLike => ({
      // needs no place, as in Safari at its limit
      getFile: () =>
        Promise.resolve(blobOf(this.files.get(name)!.buf.slice(0, this.files.get(name)!.len))),
      createSyncAccessHandle: async () => {
        await Promise.resolve();
        if (this.open >= this.limit) throw this.limitError();
        this.open++;
        return sync(this.files.get(name)!);
      },
    });
    const files = this.files;
    const dir: DirectoryLike = {
      getFileHandle: async (name, { create }) => {
        await Promise.resolve();
        if (this.getFault !== null) {
          const e = this.getFault;
          this.getFault = null;
          throw e;
        }
        if (!this.files.has(name)) {
          if (!create) throw named("NotFoundError");
          this.files.set(name, new MemFile());
        }
        return handle(name);
      },
      getDirectoryHandle: () => Promise.resolve(dir),
      removeEntry: (name) => {
        this.files.delete(name);
        return Promise.resolve();
      },
      async *keys() {
        await Promise.resolve();
        yield* [...files.keys()];
      },
    };
    this.env = {
      root: () => Promise.resolve(dir),
      locks: null,
      estimate: () => Promise.resolve(null),
      persisted: () => Promise.resolve(null),
    };
  }
}

async function storeOn(b: Browser, poolTarget = 8): Promise<Store> {
  return await Store.open(await openOpfsBackend(b.env), [], { poolTarget });
}

const QUOTA_REFUSALS: Array<[string, unknown]> = [
  ["QuotaExceededError (every engine's name at the quota)", named("QuotaExceededError")],
  ["a DOMException named QuotaExceededError", new DOMException("over", "QuotaExceededError")],
  ["Gecko's internal name for a full disk", named("NS_ERROR_FILE_NO_DEVICE_SPACE")],
  ["Gecko's internal name for a reached quota", named("NS_ERROR_DOM_QUOTA_REACHED")],
  ["an UnknownError that says the quota is exceeded", named("UnknownError", "Quota exceeded.")],
  ["an InvalidStateError that says there is no space", named("InvalidStateError", "No space")],
];

const OTHER_FAILURES: Array<[string, unknown]> = [
  ["UnknownError", named("UnknownError", "Unknown error.")],
  ["InvalidStateError", named("InvalidStateError", "The handle is closed.")],
  ["NoModificationAllowedError", named("NoModificationAllowedError")],
  ["NotFoundError", named("NotFoundError")],
  ["a DOMException of another kind", new DOMException("broken", "OperationError")],
  ["a thrown string", "something odd"],
];

test("every name a browser gives a refusal for want of room is a full store", () => {
  for (const [what, e] of QUOTA_REFUSALS) assert.ok(isQuotaThrown(e), what);
  for (const [what, e] of OTHER_FAILURES) assert.ok(!isQuotaThrown(e), what);
  assert.ok(!isQuotaThrown(named("UnknownError", "the disk spun down")));
});

test("each synchronous call the browser refuses: errno, the player's sentence, and the detail", async () => {
  for (const op of ["write", "truncate", "flush"] as const) {
    for (const [what, thrown] of [...QUOTA_REFUSALS, ...OTHER_FAILURES]) {
      const b = new Browser();
      const store = await storeOn(b);
      write(store, "logs\\before.txt", "kept");
      const id = ok(store.open("logs\\x.txt", "wb"));
      ok(store.write(id, bytes("0123456789")));
      b.syncFault = { op, error: thrown };
      // a close flushes and writes the header: whichever call meets the fault
      const e = err(op === "truncate" ? store.truncate(id, 3) : store.close(id));
      const quota = isQuotaThrown(thrown);
      assert.equal(e.errno, quota ? ENOSPC : EIO, `${op}, ${what}`);
      assert.equal(
        plainReason(e),
        quota
          ? "The browser's storage for this site is full."
          : "The browser's storage could not read or write the file.",
      );
      const name =
        typeof thrown === "object" && thrown !== null
          ? (thrown as { name: string }).name
          : "(no name)";
      assert.ok(e.detail.includes(`${name}: `), `${op}, ${what}: ${e.detail}`);
      assert.match(e.detail, new RegExp(`during ${op} of s\\d{6}`), e.detail);
      assert.match(e.detail, /\d+ handles open/, e.detail);
      assert.match(e.detail, /the store holds \d+ backend files, \d+ of them spare/, e.detail);
      if (op === "write") assert.match(e.detail, /at \d+, \d+ bytes/, e.detail);
      // nothing already stored is damaged, and the store carries on
      assert.equal(read(store, "logs\\before.txt"), "kept");
      write(store, "logs\\after.txt", "works");
      assert.equal(read(store, "logs\\after.txt"), "works");
      await store.shutdown();
    }
  }
});

test("a handle limit while preparing room for an import: the import's error names the call, the file and the count", async () => {
  const b = new Browser();
  const lines: string[] = [];
  const store = await Store.open(await openOpfsBackend(b.env), [], {
    poolTarget: 8,
    onLimit: (l) => lines.push(l),
  });
  write(store, "logs\\before.txt", "kept");
  b.limit = b.open + 5;
  const entries = Array.from({ length: 40 }, (_, i) => ({
    path: `worlds\\many\\f${i}.txt`,
    kind: "file" as const,
    data: bytes(`file ${i}`),
  }));
  // too few open to be the browser's limit: no place now, "Too many open files"
  const e = err(await store.importEntries("C:\\MUSHclient\\", entries));
  assert.equal(e.errno, EMFILE);
  assert.match(plainReason(e), /^The browser gave WebMUSH no room for another file just now/);
  const line = lines.find((l) => /gave no place for a new file/.test(l)) ?? "";
  assert.match(line, /UnknownError: Invalid platform file handle/);
  assert.match(line, /during createSyncAccessHandle of s\d{6}, \d+ handles open/);
  assert.match(line, new RegExp(`${b.limit} handles open`));
  // the store still works within what it holds
  assert.equal(read(store, "logs\\before.txt"), "kept");
  write(store, "logs\\after.txt", "works");
  const slots = (await store.usage()).slots;
  await store.shutdown();
  assert.equal(b.open, 0, "every handle is let go at shut-down");
  // the file the browser made and then refused a handle for is left, empty,
  // and never asked for again: one refusal, one such file, named in the
  // record beside the store's folder (the fake keeps both in one map)
  assert.equal(b.files.size, slots + 2);
  const record = JSON.parse(
    new TextDecoder()
      .decode(b.files.get("webmush-store.handle-limit.json")!.buf.slice(0, 4096))
      .replace(/\0+$/, ""),
  ) as { browsers: Record<string, { empties: string[] }> };
  const empty = Object.values(record.browsers)[0]!.empties;
  assert.equal(empty.length, 1);
  assert.equal(b.files.get(empty[0]!)!.len, 0);
  b.limit = Infinity;
  const again = await startStorage(
    { backend: "browser", bundle: [] },
    {
      opfs: b.env,
      store: { poolTarget: 8 },
    },
  );
  assert.equal(again.kind, "started", again.kind === "started" ? "" : JSON.stringify(again));
  if (again.kind === "started") {
    assert.equal(read(again.storage, "logs\\after.txt"), "works");
    await again.storage.shutdown();
  }
  // the next start removed the empty file: it could be held and read as holding nothing
  assert.equal(b.files.has(empty[0]!), false);
});

test("a quota refusal when creating a file for an import is a full store, not a general failure", async () => {
  const b = new Browser();
  const store = await storeOn(b);
  b.limit = b.open + 2;
  b.limitError = () => named("QuotaExceededError", "The quota has been exceeded.");
  const entries = Array.from({ length: 20 }, (_, i) => ({
    path: `logs\\f${i}.txt`,
    kind: "file" as const,
    data: bytes("x"),
  }));
  const e = err(await store.importEntries("C:\\MUSHclient\\", entries));
  assert.equal(e.errno, ENOSPC);
  assert.equal(plainReason(e), "The browser's storage for this site is full.");
  assert.match(e.detail, /QuotaExceededError: The quota has been exceeded\./);
  await store.shutdown();
});

test("getFileHandle failing: the error names the call and the file", async () => {
  const b = new Browser();
  const store = await storeOn(b, 2);
  b.getFault = named("TypeMismatchError", "not a file");
  const e = err(await store.prepare(10));
  assert.equal(e.errno, EIO);
  assert.match(e.detail, /TypeMismatchError: not a file; during getFileHandle of s\d{6}/);
  await store.shutdown();
});

test("opening a store with more files than the browser lets be open: export only, never refused, no handle left open", async () => {
  const b = new Browser();
  const store = await storeOn(b, 8);
  ok(await store.prepare(40));
  for (let i = 0; i < 30; i++) write(store, `logs\\f${i}.txt`, `file ${i}`);
  await store.shutdown();
  assert.equal(b.open, 0);
  b.limit = 20;
  const r = await startStorage({ backend: "browser", bundle: [] }, { opfs: b.env });
  assert.equal(r.kind, "exportOnly", JSON.stringify(r).slice(0, 200));
  if (r.kind !== "exportOnly") return;
  assert.equal(b.open, 0, "nothing held");
  assert.equal(r.storage.opened, 20);
  assert.equal((await r.storage.list()).length, 30);
  await r.storage.shutdown();
  assert.equal(b.open, 0);
  // with the limit gone the same files open, intact
  b.limit = Infinity;
  const again = await startStorage({ backend: "browser", bundle: [] }, { opfs: b.env });
  assert.equal(again.kind, "started");
  if (again.kind === "started") {
    assert.equal(read(again.storage, "logs\\f29.txt"), "file 29");
    await again.storage.shutdown();
  }
});

test("a store the browser refuses for another reason at start: open only to be copied out, every file exported, no handle left open", async () => {
  const b = new Browser();
  const store = await storeOn(b, 8);
  ok(await store.prepare(40));
  for (let i = 0; i < 30; i++) write(store, `logs\\f${i}.txt`, `file ${i}`);
  await store.shutdown();
  b.limit = 20;
  b.limitError = () => named("NotReadableError", "the file could not be read");
  const r = await startStorage({ backend: "browser", bundle: [] }, { opfs: b.env });
  assert.equal(r.kind, "exportOnly", JSON.stringify(r).slice(0, 200));
  assert.equal(b.open, 0, "the handles opened before the refusal are closed");
  if (r.kind !== "exportOnly") return;
  assert.equal(r.storage.opened, 20);
  const x = await r.storage.exportAll();
  assert.ok(!("kind" in x));
  if ("kind" in x) return;
  assert.equal(x.entries.filter((e) => e.kind === "file").length, 30);
  await r.storage.shutdown();
  assert.equal(b.open, 0);
});

test("a browser call that never answers is named as a time-out", async () => {
  const b = new Browser();
  const env: OpfsEnvironment = {
    ...b.env,
    root: async () => {
      const d = await b.env.root();
      const hanging: DirectoryLike = {
        ...d,
        getFileHandle: () => new Promise<FileHandleLike>(() => {}),
        getDirectoryHandle: () => Promise.resolve(hanging),
      };
      return hanging;
    },
  };
  const backend = await openOpfsBackend(env, { timeoutMs: 20 });
  await assert.rejects(backend.create(0), (e: unknown) => {
    assert.ok(e instanceof BackendFailure);
    assert.match(thrownDetail(e), /^TimeoutError: getFileHandle of s000000 did not answer/);
    return true;
  });
  await backend.close();
});

test("the detail of a thrown value that is not an Error", () => {
  const e = fromThrown("odd", "writing x");
  assert.equal(e.errno, EIO);
  assert.equal(e.detail, "writing x: (no name): odd");
});
