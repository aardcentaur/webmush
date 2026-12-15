// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Node-only support for this folder's tests:
// reading files, and finding a file the way Windows does (names compared
// without regard to case).
//
// Not a test (it defines none). It is named *.test.ts because it runs only in
// Node: the build leaves test files out, and the dependency lint lets only
// test files use Node's built-ins.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export { fs, path };

/** The process environment. */
export const env = process.env;

/** The repository root. */
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

/** A file's bytes, or null if there is no such file. */
export function readFileOrNull(p: string): Uint8Array | null {
  try {
    return fs.readFileSync(p);
  } catch {
    return null;
  }
}

/**
 * Finds `relative` (parts separated by `\` or `/`) under `base`, comparing
 * each name without regard to ASCII case, as a Windows file system does.
 * Returns the path on this machine, or null.
 */
export function findCaseless(base: string, relative: string): string | null {
  let cur = base;
  const parts = relative.split(/[\\/]+/).filter((p) => p !== "" && p !== ".");
  for (const part of parts) {
    if (part === "..") {
      cur = path.dirname(cur);
      continue;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      return null;
    }
    const want = part.toLowerCase();
    const hit = entries.find((e) => e.name.toLowerCase() === want);
    if (!hit) return null;
    cur = path.join(cur, hit.name);
  }
  return cur;
}

/** One byte per character, as the loader's paths and texts are. */
export function byteString(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return s;
}
