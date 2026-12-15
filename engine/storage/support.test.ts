// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Helpers for the store's tests. Named *.test.ts so that the browser build
// leaves it out; it holds no tests itself.

import { readFileSync } from "node:fs";
import type { BundleEntry, Storage, StorageError } from "../api/storage.ts";
import { isError } from "./errors.ts";
import { MemoryBackend } from "./memory-backend.ts";
import { Store, type StoreOptions } from "./store.ts";

/** A file of the repository, read as data. */
export function readRepoFile(rel: string): Uint8Array {
  return new Uint8Array(readFileSync(new URL(`../../${rel}`, import.meta.url)));
}

/** A byte string's bytes. */
export function bytes(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/** Bytes as a byte string. */
export function str(u8: Uint8Array): string {
  let s = "";
  for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]!);
  return s;
}

export function hex(u8: Uint8Array): string {
  return [...u8].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The value, or a thrown error naming the StorageError. */
export function ok<T>(r: T | StorageError): T {
  if (isError(r)) throw new Error(`unexpected error ${r.errno} ${r.message}: ${r.detail}`);
  return r;
}

/** The StorageError, or a thrown error when it succeeded. */
export function err(r: unknown): StorageError {
  if (!isError(r)) throw new Error(`expected an error, got ${JSON.stringify(r)}`);
  return r;
}

export async function memoryStore(
  bundle: readonly BundleEntry[] = [],
  options: StoreOptions = {},
  backend: MemoryBackend = new MemoryBackend(),
): Promise<{ store: Store; backend: MemoryBackend }> {
  const store = await Store.open(backend, bundle, options);
  return { store, backend };
}

/** A whole file through the store, as a byte string (binary). */
export function read(store: Storage, path: string): string {
  return str(ok(store.readFile(path)));
}

/** Writes a whole file (binary). */
export function write(store: Storage, path: string, data: string): void {
  ok(store.writeFile(path, bytes(data)));
}

/**
 * Everything visible from the drive's root: path -> "<folder>" or the file's
 * bytes as a byte string. Paths in `skip` (folded) are left out.
 */
export function snapshot(
  store: Storage,
  skip: ReadonlySet<string> = new Set(),
): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string) => {
    const list = store.readdir(dir + "*");
    if (isError(list)) return;
    for (const e of list) {
      if (e.name === "." || e.name === "..") continue;
      const path = dir + e.name;
      if (skip.has(path.toUpperCase())) continue;
      if (e.folder) {
        out.set(path, "<folder>");
        walk(path + "\\");
      } else {
        const data = store.readFile(path);
        out.set(path, isError(data) ? `<error ${data.errno}>` : str(data));
      }
    }
  };
  walk("C:\\");
  return out;
}
