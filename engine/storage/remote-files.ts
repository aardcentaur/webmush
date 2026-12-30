// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The private file system as the engine's worker sees it when the file
// worker holds every open file: the same interfaces the backend uses
// (opfs-backend.ts), with each call sent through the file block
// (protocol/file-block.ts) and waited for.
//
// A remote file has the actions of an open file and touches no file itself.
// Finding a file also returns its size and first bytes. Reading the headers
// at start, or asking for a size, therefore opens no files. A save to the
// disk of a file not written since its last one asks nothing either.
//
// Waiting has a limit. An answer that does not come within it is waited for
// once more, in case the whole tab had only been stopped for a while. After
// that the block is closed, this request and every later one fail at once,
// and `onSilent` is called.

import {
  FILE_BLOCK as B,
  closeFileBlock,
  errorFrom,
  FILE_BLOCK_OP as OP,
  type FileWait,
  FOUND,
  fileBlock,
  getText,
  putText,
  FILE_BLOCK_STATE as S,
} from "../../protocol/file-block.ts";
import { HEADER } from "./header.ts";
import type {
  DirectoryLike,
  FileHandleLike,
  OpfsEnvironment,
  SyncHandleLike,
} from "./opfs-backend.ts";

/** How long one answer is waited for before waiting once more. */
export const ANSWER_MS = 30_000;

/** How many files are found in one request. */
const FIND_MANY = 512;

export interface RemoteOptions {
  /** `Atomics.wait`. */
  readonly wait: FileWait;
  readonly answerMs?: number;
  /** Milliseconds. Default: `Date.now`. */
  readonly now?: () => number;
  /** Called once, when the file worker is taken to have stopped answering. */
  readonly onSilent?: () => void;
}

export interface RemoteFiles {
  /** The private file system, every call of it answered by the file worker. */
  readonly env: OpfsEnvironment;
  /** Files the browser has open now, the most at once so far, and files that have a number. */
  inspect(): { readonly open: number; readonly high: number; readonly known: number };
  /** Whether the file worker has stopped answering. */
  silent(): boolean;
  /** Closes every file and ends the file worker's loop. */
  stop(): void;
}

function named(name: string, message: string): Error {
  const err = new Error(message);
  err.name = name;
  return err;
}

const silence = () =>
  named(
    "FileWorkerSilent",
    "the file worker has stopped answering. Reload the page to start storage again",
  );

interface Found {
  readonly id: number;
  readonly size: number | null;
  readonly head: Uint8Array | null;
}

/**
 * The file worker behind `buffer` as a private file system. `local` gives
 * what needs no file: the lock, the estimate and the browser's name.
 */
export function remoteFiles(
  buffer: SharedArrayBuffer,
  local: Pick<OpfsEnvironment, "locks" | "estimate" | "persisted" | "browser">,
  options: RemoteOptions,
): RemoteFiles {
  const { i32, f64, data } = fileBlock(buffer);
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const answerMs = options.answerMs ?? ANSWER_MS;
  const now = options.now ?? (() => Date.now());
  let silent = false;

  function giveUp(): Error {
    if (!silent) {
      silent = true;
      closeFileBlock(buffer);
      options.onSilent?.();
    }
    return silence();
  }

  /** One request, written already but for its action; returns when it is answered. */
  function call(op: number): void {
    if (silent) throw silence();
    Atomics.store(i32, B.OP, op);
    if (Atomics.compareExchange(i32, B.STATE, S.IDLE, S.REQUEST) !== S.IDLE) throw giveUp();
    Atomics.notify(i32, B.STATE);
    let late = 0;
    for (;;) {
      const state = Atomics.load(i32, B.STATE);
      if (state === S.REPLY) break;
      if (state === S.CLOSED) throw giveUp();
      const before = now();
      options.wait(i32, B.STATE, state, answerMs);
      if (Atomics.load(i32, B.STATE) !== state || now() - before < answerMs) continue;
      late++;
      if (late >= 2) throw giveUp();
    }
    const err =
      Atomics.load(i32, B.RESULT) === 0 ? null : errorFrom(getText(data, Atomics.load(i32, B.LEN)));
    Atomics.store(i32, B.STATE, S.IDLE);
    if (err !== null) throw err;
  }

  function send(text: string): void {
    const bytes = putText(data, text);
    if (bytes < 0) throw new Error("the request is too long for the file block");
    Atomics.store(i32, B.LEN, bytes);
  }

  function remoteFile(found: Found): SyncHandleLike {
    const id = found.id;
    let size = found.size;
    let head = found.head;
    let dirty = false;
    let closed = false;
    const live = () => {
      if (closed) throw named("InvalidStateError", "the file is closed");
    };
    return {
      read(into: Uint8Array, at_: { at: number }): number {
        live();
        const at = at_.at;
        if (head !== null && size !== null) {
          const whole = head.length === size;
          if (at + into.length <= head.length || whole) {
            const n = Math.max(0, Math.min(into.length, head.length - at));
            into.set(head.subarray(at, at + n));
            return n;
          }
        }
        let done = 0;
        while (done < into.length) {
          const n = Math.min(into.length - done, data.length);
          f64[0] = id;
          f64[1] = at + done;
          f64[2] = n;
          call(OP.read);
          const got = Atomics.load(i32, B.LEN);
          into.set(data.subarray(0, got), done);
          done += got;
          if (got < n) break;
        }
        return done;
      },
      write(from: Uint8Array, at_: { at: number }): number {
        live();
        head = null;
        dirty = true;
        let done = 0;
        while (done < from.length) {
          const n = Math.min(from.length - done, data.length);
          data.set(from.subarray(done, done + n));
          Atomics.store(i32, B.LEN, n);
          f64[0] = id;
          f64[1] = at_.at + done;
          call(OP.write);
          const wrote = f64[0]!;
          done += wrote;
          if (size !== null) size = Math.max(size, at_.at + done);
          if (wrote < n) break;
        }
        return done;
      },
      truncate(to: number): void {
        live();
        head = null;
        dirty = true;
        f64[0] = id;
        f64[1] = to;
        call(OP.truncate);
        size = to;
      },
      getSize(): number {
        live();
        if (size === null) {
          f64[0] = id;
          call(OP.size);
          size = f64[0]!;
        }
        return size;
      },
      flush(): void {
        live();
        if (!dirty) return;
        f64[0] = id;
        call(OP.flush);
        dirty = false;
      },
      ready(): void {
        live();
        f64[0] = id;
        call(OP.ready);
      },
      close(): void {
        if (closed) return;
        closed = true;
        f64[0] = id;
        call(OP.close);
      },
    };
  }

  function find(path: readonly string[], create: boolean): Found {
    send(JSON.stringify({ path, create }));
    f64[0] = HEADER;
    call(OP.find);
    const size = f64[1]!;
    const bytes = Atomics.load(i32, B.LEN);
    return {
      id: f64[0]!,
      size: size < 0 ? null : size,
      head: size < 0 ? null : data.slice(0, bytes),
    };
  }

  function remoteFolder(path: readonly string[]): DirectoryLike {
    /** The names the folder last listed, in the order given. */
    let listed: string[] = [];
    /** Files found ahead of being asked for; null for a name that is not a file. */
    const ahead = new Map<string, Found | null>();

    function findAhead(name: string): void {
      const from = listed.indexOf(name);
      const names =
        from < 0
          ? [name]
          : listed
              .slice(from)
              .filter((n) => !ahead.has(n))
              .slice(0, FIND_MANY);
      if (!names.includes(name)) names.unshift(name);
      send(JSON.stringify({ folder: path, names }));
      f64[0] = HEADER;
      call(OP.findMany);
      const each = FOUND.HEAD_AT + HEADER;
      names.forEach((n, i) => {
        const at = i * each;
        const id = view.getFloat64(at + FOUND.FILE, true);
        const size = view.getFloat64(at + FOUND.SIZE, true);
        const bytes = view.getUint32(at + FOUND.HEAD_BYTES, true);
        const start = at + FOUND.HEAD_AT;
        ahead.set(
          n,
          id < 0
            ? null
            : {
                id,
                size: size < 0 ? null : size,
                head: size < 0 ? null : data.slice(start, start + bytes),
              },
        );
      });
    }

    function fileHandle(name: string, first: Found | null): FileHandleLike {
      let found = first;
      return {
        createSyncAccessHandle: async () => {
          const f = found ?? find([...path, name], false);
          found = null;
          return remoteFile(f);
        },
      };
    }

    return {
      getFileHandle: async (name, o) => {
        if (o.create) {
          ahead.delete(name);
          return fileHandle(name, find([...path, name], true));
        }
        if (!ahead.has(name)) findAhead(name);
        const found = ahead.get(name) ?? null;
        ahead.delete(name);
        if (found === null) {
          throw named(
            "NotFoundError",
            "A requested file or directory could not be found at the time an operation was processed.",
          );
        }
        return fileHandle(name, found);
      },
      getDirectoryHandle: async (name, o) => {
        send(JSON.stringify([...path, name]));
        f64[0] = o.create ? 1 : 0;
        call(OP.folder);
        return remoteFolder([...path, name]);
      },
      removeEntry: async (name) => {
        ahead.delete(name);
        send(JSON.stringify([...path, name]));
        call(OP.remove);
      },
      keys: async function* () {
        const all: string[] = [];
        for (;;) {
          send(JSON.stringify(path));
          f64[0] = all.length;
          call(OP.list);
          const total = f64[0]!;
          const names = JSON.parse(getText(data, Atomics.load(i32, B.LEN))) as string[];
          all.push(...names);
          if (all.length >= total || names.length === 0) break;
        }
        listed = all;
        yield* all;
      },
      createFileNow: (name) => {
        ahead.delete(name);
        return remoteFile(find([...path, name], true));
      },
    };
  }

  return {
    env: {
      root: async () => remoteFolder([]),
      locks: local.locks,
      estimate: () => local.estimate(),
      persisted: () => local.persisted(),
      ...(local.browser === undefined ? {} : { browser: local.browser }),
    },
    inspect() {
      call(OP.inspect);
      return { open: f64[0]!, high: f64[1]!, known: f64[2]! };
    },
    silent: () => silent,
    stop() {
      if (silent) return;
      call(OP.stop);
    },
  };
}
