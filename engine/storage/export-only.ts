// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// A store opened only to be copied out: the browser would not give a handle
// on every one of its files at start (another tab, window or worker of the
// site holds places, a page only just reloaded has not let go of them, a
// refusal lingers on a file, rarely the store holds more files than the
// browser lets a site hold open, or a file failed to open for another
// reason, such as an error of the browser's own). Nothing of it is offered to the VM,
// and nothing in the store's folder is written while it is open: the
// backend's reader (opfs-backend.ts) reaches it only through a folder that
// throws on every write.
//
// The tree is built as a start would build it, from every file's header,
// read a batch at a time through handles opened for the read: the headers
// are copied into memory and an ordinary store is opened on that copy, so
// its repairs and renames (an entry whose folder is missing shown at the
// root, a second entry of one name renamed beside the first) happen in
// memory only, and the paths a player sees are the ones a normal start
// would give.
//
// An export reads every file whole the same way. A file the browser
// refused a handle in this session is read last through `getFile()`, and
// its bytes are used only where they can be checked:
//
//   - its name is one the folder's listing gave at start;
//   - its first 4,096 bytes hold a good header whose two copies agree
//     (the same entry, or a free header older than the live one), and it
//     is not a free slot;
//   - those bytes are the same as at start (read then through a handle, or
//     through `getFile()` too where the file was refused already);
//   - the file is as long as its entry was at start.
//
// Even then, whether the data after the header is the latest written is not
// known (data writes never touch the header, and whether `getFile()` can
// give an older copy of a file written through a handle is not measured):
// such a file is in the export and named in `notLatest`, as is a folder
// whose header was read that way. A file that fails
// a check is left out and named; one that cannot be read at all is named
// with why; one whose header could not be read is named by the browser's
// own file name. An export is never refused whole for want of one file.
//
// The player's small files may be kept together in one pack (pack.ts),
// which the store's pointer names. The pack is read whole without a handle
// and used only where its length and SHA-256 are the ones the pointer
// holds. A pack is never rewritten, so a file from it is not named in
// `notLatest`. Where the pack cannot be read as it was written, the files
// it holds are not in the export, and the export says so.
//
// A zip cannot carry a file's second stream (Windows' `name:stream`) nor a
// deletion mark over a preloaded file: the streams are named and the marks
// counted in every export.

import type {
  Backend,
  BackendFile,
  BackendReader,
  BundleEntry,
  ByteString,
  ExportOnlyFile,
  ExportOnlyResult,
  ExportOnlyStorage,
  ExportOnlyZip,
  StorageError,
} from "../api/storage.ts";
import { fromThrown, NewerStore } from "./errors.ts";
import { HEADER, newerVersion, steadyHeader } from "./header.ts";
import { Store } from "./store.ts";
import { zipEntries, zipRefusal } from "./zip.ts";

/** One backend file as the copy in memory holds it: its first bytes and its size. */
class HeaderCopy implements BackendFile {
  private head: Uint8Array;
  private length: number;
  constructor(head: Uint8Array, length: number) {
    this.head = head;
    this.length = length;
  }
  read(into: Uint8Array, at: number): number {
    const end = Math.min(at + into.length, this.length);
    if (end <= at) return 0;
    into.fill(0, 0, end - at);
    const have = Math.max(0, Math.min(end, this.head.length) - at);
    if (have > 0) into.set(this.head.subarray(at, at + have));
    return end - at;
  }
  write(data: Uint8Array, at: number): number {
    if (at + data.length > this.head.length) {
      const grown = new Uint8Array(at + data.length);
      grown.set(this.head);
      this.head = grown;
    }
    this.head.set(data, at);
    this.length = Math.max(this.length, at + data.length);
    return data.length;
  }
  truncate(size: number): void {
    this.length = size;
    if (this.head.length > size) this.head = this.head.slice(0, size);
  }
  size(): number {
    return this.length;
  }
  flush(): void {}
}

/** The headers of a store's files, in memory: a store opened on it changes nothing in the browser. */
class HeaderCopies implements Backend {
  readonly name = "export-only";
  readonly persistent = false;
  private readonly files: Map<number, HeaderCopy>;
  private readonly reader: BackendReader;
  constructor(files: Map<number, HeaderCopy>, reader: BackendReader) {
    this.files = files;
    this.reader = reader;
  }
  /** The pack the store's pointer names, as the reader gives it. */
  async readPack(generation: number): Promise<Uint8Array | null> {
    return (await this.reader.readPack?.(generation)) ?? null;
  }
  openAll(): Promise<Map<number, BackendFile>> {
    return Promise.resolve(new Map(this.files));
  }
  create(n: number): Promise<BackendFile> {
    const f = new HeaderCopy(new Uint8Array(0), 0);
    this.files.set(n, f);
    return Promise.resolve(f);
  }
  delete(n: number): Promise<void> {
    this.files.delete(n);
    return Promise.resolve();
  }
  close(): Promise<void> {
    return Promise.resolve();
  }
  estimate(): Promise<null> {
    return Promise.resolve(null);
  }
}

/** The browser's own name for backend file `n`, for a file whose path is not known. */
function backendName(n: number): string {
  return "s" + String(n).padStart(6, "0");
}

/** A full path (`C:\MUSHclient\x`) relative to the drive's root. */
function fromRoot(path: ByteString): ByteString {
  return path.replace(/^[A-Za-z]:\\/, "");
}

function sameBytes(a: Uint8Array, b: Uint8Array, length: number): boolean {
  if (a.length < length || b.length < length) return false;
  for (let i = 0; i < length; i++) if (a[i] !== b[i]) return false;
  return true;
}

const UNSURE =
  "WebMUSH could not be sure the browser gave all of it as it was saved, so it is " +
  "not in the zip";

const STREAM =
  "it is a second stream of a file (Windows' name:stream), which a zip cannot " +
  "carry, so it is not in the zip";

const NOT_LATEST = "read without a handle: it may not hold the latest changes";

/** The name under which a pack that could not be read is reported. */
const PACK_NAME = "your small files";

export class ExportOnlyStore implements ExportOnlyStorage {
  readonly opened: number;
  readonly backendFiles: number;
  /** What building the tree from the headers repaired, in memory only. */
  readonly repairs: readonly string[];
  private readonly reader: BackendReader;
  private readonly entries: ReturnType<Store["layout"]>;
  private readonly marks: number;
  /** Each backend file's first bytes as read at start, by number. */
  private readonly heads: ReadonlyMap<number, Uint8Array>;
  /** Backend files whose header could not be read (or trusted) at start, with why. */
  private readonly unread: ReadonlyArray<{ readonly n: number; readonly reason: string }>;
  /** Backend files whose header was read without a handle at start. */
  private readonly unsure: ReadonlySet<number>;
  /** Why the pack could not be read, or null where it was or there is none. */
  readonly packProblem: string | null;
  /** The export running now: one at a time. */
  private busy: Promise<unknown> = Promise.resolve();

  /** Builds the tree from every file's header; a newer version's header refuses the whole store. */
  static async open(reader: BackendReader): Promise<ExportOnlyStore> {
    const got = await reader.read(reader.files, "header");
    const copies = new Map<number, HeaderCopy>();
    const heads = new Map<number, Uint8Array>();
    const unread: Array<{ n: number; reason: string }> = [];
    const unsure = new Set<number>();
    for (const n of reader.files) {
      const r = got.get(n);
      if (r === undefined || "refused" in r) {
        unread.push({ n, reason: r === undefined ? "it was not read" : r.refused });
        continue;
      }
      const raw = new Uint8Array(HEADER);
      raw.set(r.data.subarray(0, HEADER));
      const v = newerVersion(raw);
      if (v !== null) throw new NewerStore(backendName(n), v);
      if (r.unsure === true && steadyHeader(raw) === null) {
        // read without a handle, and not a header WebMUSH can check: an
        // empty or spare file is named too, since an older copy of a file
        // could read as one
        unread.push({
          n,
          reason:
            "the browser would not open it, and what it gave without opening it could " +
            "not be checked",
        });
        continue;
      }
      if (r.unsure === true) unsure.add(n);
      heads.set(n, raw);
      copies.set(n, new HeaderCopy(raw.slice(0, Math.min(r.size, HEADER)), r.size));
    }
    const store = await Store.open(new HeaderCopies(copies, reader), [], {
      poolTarget: 0,
      maxSpare: 0,
      readOnly: true,
    });
    const layout = store.layout();
    const marks = store.markCount();
    const repairs = [...store.repairs];
    const packProblem = store.packProblem;
    await store.shutdown();
    return new ExportOnlyStore(reader, layout, marks, heads, unread, unsure, repairs, packProblem);
  }

  private constructor(
    reader: BackendReader,
    entries: ReturnType<Store["layout"]>,
    marks: number,
    heads: ReadonlyMap<number, Uint8Array>,
    unread: ReadonlyArray<{ n: number; reason: string }>,
    unsure: ReadonlySet<number>,
    repairs: readonly string[],
    packProblem: string | null,
  ) {
    this.reader = reader;
    this.opened = reader.opened;
    this.backendFiles = reader.files.length;
    this.entries = entries;
    this.marks = marks;
    this.heads = heads;
    this.unread = unread;
    this.unsure = unsure;
    this.repairs = repairs;
    this.packProblem = packProblem;
  }

  private files(): ReturnType<Store["layout"]> {
    return this.entries.filter((e) => e.kind === "file");
  }

  list(): Promise<readonly ExportOnlyFile[]> {
    return Promise.resolve(
      this.files()
        .map((e) => ({ path: e.path, size: e.size, modifiedMs: e.modifiedMs }))
        .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
    );
  }

  folders(): number {
    return this.entries.filter((e) => e.kind === "folder").length;
  }

  /** Runs `work` after whatever runs now. */
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.busy.then(work, work);
    this.busy = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  exportAll(): Promise<ExportOnlyResult | StorageError> {
    return this.serial(() => this.readAll());
  }

  private async readAll(): Promise<ExportOnlyResult | StorageError> {
    const out: BundleEntry[] = [];
    const notExported: Array<{ path: ByteString; reason: string }> = [];
    const notCarried: Array<{ path: ByteString; reason: string }> = [];
    const notLatest: Array<{ path: ByteString; reason: string }> = [];
    const files = this.files().filter((e) => {
      if (!e.stream) return true;
      notCarried.push({ path: e.path, reason: STREAM });
      return false;
    });
    let got;
    try {
      got = await this.reader.read(
        files.filter((f) => f.data === undefined).map((f) => f.slot),
        "whole",
      );
    } catch (err) {
      return fromThrown(err, "reading the store for an export");
    }
    for (const e of this.entries) {
      if (e.kind === "folder") {
        // a folder's name and place read without a handle may be an older copy's
        if (this.unsure.has(e.slot)) notLatest.push({ path: e.path, reason: NOT_LATEST });
        out.push({ path: fromRoot(e.path), kind: "folder", modifiedMs: e.modifiedMs });
        continue;
      }
      if (e.stream) continue;
      if (e.data !== undefined) {
        // a file of the pack, checked whole at start
        out.push({
          path: fromRoot(e.path),
          kind: "file",
          data: e.data.slice(),
          modifiedMs: e.modifiedMs,
        });
        continue;
      }
      const r = got.get(e.slot);
      if (r === undefined || "refused" in r) {
        notExported.push({ path: e.path, reason: r === undefined ? "it was not read" : r.refused });
        continue;
      }
      const head = this.heads.get(e.slot)!;
      const same =
        r.size === e.size + HEADER &&
        r.data.length === r.size &&
        sameBytes(r.data, head, HEADER) &&
        (r.unsure !== true || steadyHeader(r.data.subarray(0, HEADER)) !== null);
      if (!same) {
        notExported.push({
          path: e.path,
          reason:
            r.unsure === true
              ? UNSURE
              : "it is not as WebMUSH read it at the start of this session",
        });
        continue;
      }
      if (r.unsure === true) notLatest.push({ path: e.path, reason: NOT_LATEST });
      out.push({
        path: fromRoot(e.path),
        kind: "file",
        data: r.data.slice(HEADER),
        modifiedMs: e.modifiedMs,
      });
    }
    for (const u of this.unread) {
      notExported.push({
        path: backendName(u.n),
        reason:
          `WebMUSH could not read even its name (${u.reason}); it is the browser's own ` +
          `file ${backendName(u.n)} in WebMUSH's folder`,
      });
    }
    if (this.packProblem !== null) {
      notExported.push({
        path: PACK_NAME,
        reason:
          "WebMUSH keeps your small files together in one file of the browser's, and could " +
          `not read it as it was saved (${this.packProblem}), so they are not in the zip`,
      });
    }
    return { entries: out, notExported, notCarried, notLatest, marks: this.marks };
  }

  exportZip(): Promise<ExportOnlyZip | StorageError> {
    return this.serial(async () => {
      const r = await this.readAll();
      if ("kind" in r) return r;
      let zip: Uint8Array;
      try {
        zip = await zipEntries(r.entries);
      } catch (err) {
        const plain = zipRefusal(err);
        if (plain !== null) return plain;
        return fromThrown(err, "building the zip");
      }
      return {
        zip,
        files: r.entries.filter((e) => e.kind === "file").length,
        notExported: r.notExported,
        notCarried: r.notCarried,
        notLatest: r.notLatest,
        marks: r.marks,
      };
    });
  }

  async shutdown(): Promise<void> {
    await this.busy;
    await this.reader.close();
  }
}
