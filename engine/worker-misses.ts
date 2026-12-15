// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// What a plugin asked the store for, as it loaded, and did not get: so that
// a plugin that does not load can say which of its files are missing (a
// folder of modules beside it that was never copied, say), where MUSHclient
// itself says only that a routine was not found or a line failed.
//
// The store is watched in one place: the worker hands the VM, the script
// host and the miniwindows a store whose file opens, whole-file reads and
// database opens are seen here on their way through, and nothing else about
// the store changes. While a plugin loads (the world loader says when it
// begins and ends), each of those that fails because there is no such file
// is noted with the path as asked and as the store resolved it. Opens to
// write or create are not noted.
//
// `require` tries a file name on each search path in turn; those are not
// noted one by one. The module searchers keep their own note (preload.ts),
// which the world loader reads as the plugin's load ends: each module found
// nowhere becomes one entry, its name and the first folder searched, and
// the file names tried for any module are dropped from the files.
//
// What is kept is shown only for a plugin that did not load. A plugin that
// probes for an optional file and loads cleanly shows nothing.

import type { MissingFile, MissingFiles } from "../protocol/requests.ts";
import type { ByteString, Storage, StorageError } from "./api/storage.ts";
import { bytes } from "./script/bytes.ts";
import type { PluginLoadWatch } from "./script/world-loader.ts";
import { fold } from "./storage/winpath.ts";

/** How many entries a load's report shows; the rest are counted. */
export const MISSING_SHOWN = 20;

/** How many file misses one load keeps before only counting. */
const KEPT = 1000;

/** The C library's "No such file or directory". */
const ENOENT = 2;

interface Noted {
  readonly use: "open" | "database" | "read";
  readonly asked: ByteString;
  readonly resolved: ByteString;
}

interface Load {
  readonly source: ByteString;
  readonly noted: Noted[];
  /** Misses past `KEPT`, counted only. */
  more: number;
}

const isMissing = (v: unknown): v is StorageError =>
  typeof v === "object" &&
  v !== null &&
  (v as { kind?: unknown }).kind === "error" &&
  (v as { errno?: unknown }).errno === ENOENT;

/** The folder of a Windows path, with its backslash ("" for a bare name). */
function folderOf(path: ByteString): ByteString {
  const i = Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/"));
  return i < 0 ? "" : path.slice(0, i + 1);
}

export class MissRecorder implements PluginLoadWatch {
  #store: Storage | null = null;
  #load: Load | null = null;
  /** Finished loads, by full path folded, waiting for their result. */
  readonly #done = new Map<string, MissingFiles>();

  /**
   * The store as the engine's scripts see it: the same store, with the
   * misses of a loading plugin noted.
   */
  wrap(store: Storage): Storage {
    this.#store = store;
    const opened = (path: ByteString, mode: string): ReturnType<Storage["open"]> => {
      const r = store.open(path, mode);
      // An open to read (with or without update) asks for an existing file.
      if (isMissing(r) && mode.startsWith("r")) this.#note("open", path);
      return r;
    };
    const readFile: Storage["readFile"] = (path, options) => {
      const r = store.readFile(path, options);
      if (isMissing(r)) this.#note("read", path);
      return r;
    };
    const sqlite = store.sqlite;
    const files: Storage["sqlite"] = new Proxy(sqlite, {
      get: (target, key) => {
        if (key === "open") {
          return (path: ByteString | null, flags: Parameters<Storage["sqlite"]["open"]>[1]) => {
            const r = target.open(path, flags);
            // The database itself, opened without creating it; never its journal or log.
            if (
              path !== null &&
              !flags.create &&
              isMissing(r) &&
              !/-(journal|wal|shm)$/i.test(path)
            ) {
              this.#note("database", path);
            }
            return r;
          };
        }
        const v = Reflect.get(target, key, target) as unknown;
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    const bound = new Map<PropertyKey, unknown>();
    return new Proxy(store, {
      get: (target, key) => {
        if (key === "open") return opened;
        if (key === "readFile") return readFile;
        if (key === "sqlite") return files;
        const v = Reflect.get(target, key, target) as unknown;
        if (typeof v !== "function") return v;
        let b = bound.get(key);
        if (b === undefined) {
          b = (v as (...a: unknown[]) => unknown).bind(target);
          bound.set(key, b);
        }
        return b;
      },
    });
  }

  /** Reads made while this is above zero are the loader's own, not the script's. */
  #quiet = 0;

  quiet<T>(run: () => T): T {
    this.#quiet++;
    try {
      return run();
    } finally {
      this.#quiet--;
    }
  }

  #note(use: Noted["use"], asked: ByteString): void {
    const load = this.#load;
    if (load === null || this.#quiet > 0) return;
    if (load.noted.length >= KEPT) {
      load.more++;
      return;
    }
    const full = this.#store?.fullPath(asked);
    load.noted.push({ use, asked, resolved: typeof full === "string" ? full : asked });
  }

  begin(source: ByteString): void {
    this.#load = { source, noted: [], more: 0 };
  }

  end(modules: string): void {
    const load = this.#load;
    this.#load = null;
    if (load === null) return;
    const tried = new Set<string>();
    const missing: MissingFile[] = [];
    let modulesMissing = 0;
    for (const line of modules.split("\n")) {
      const [kind, a, b] = line.split("\t");
      if (kind === "P" && a !== undefined) tried.add(a);
      else if (kind === "M" && a !== undefined) {
        modulesMissing++;
        const first = b ?? "";
        const full = first === "" ? null : this.#store?.fullPath(first);
        missing.push({
          kind: "module",
          name: bytes(a),
          folder: bytes(folderOf(typeof full === "string" ? full : first)),
        });
      }
    }
    const files = load.noted.filter((n) => n.use !== "open" || !tried.has(n.asked));
    const total = files.length + load.more + modulesMissing;
    if (total === 0) return;
    const all: MissingFile[] = [
      ...missing,
      ...files.map(
        (n): MissingFile => ({
          kind: "file",
          use: n.use,
          asked: bytes(n.asked),
          resolved: bytes(n.resolved),
        }),
      ),
    ];
    this.#done.set(fold(load.source), { files: all.slice(0, MISSING_SHOWN), total });
  }

  /** What the load of `path` (a full path) left noted, taken; null for nothing. */
  take(path: ByteString): MissingFiles | null {
    const key = fold(path);
    const m = this.#done.get(key) ?? null;
    this.#done.delete(key);
    return m;
  }
}

/** The lines the engine's log gets for a plugin's missing files. */
export function missingLines(plugin: ByteString, m: MissingFiles): string[] {
  const t = (b: Uint8Array): string => String.fromCharCode(...b);
  const out = [`the plugin ${plugin} asked for ${m.total} file(s) the store does not have:`];
  for (const f of m.files) {
    out.push(
      f.kind === "module"
        ? `  module ${t(f.name)} (first looked for in ${t(f.folder) || "the current folder"})`
        : `  ${t(f.resolved)} (${f.use}, asked for as ${t(f.asked)})`,
    );
  }
  if (m.total > m.files.length) out.push(`  and ${m.total - m.files.length} more`);
  return out;
}
