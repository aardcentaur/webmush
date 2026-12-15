// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Windows path rules, applied in one place.
//
// Every path that reaches the store goes through `parsePath` first; nothing
// below it sees a separator, a drive letter, "." or "..". The rules, with the
// Windows recording (windows-oracle/analysis/compare-files.json) where it
// settles them:
//
// - `\` and `/` both separate; runs of separators collapse. A drive letter is
//   accepted and every letter names the one drive (other letters were never
//   recorded). `X:\...` and `\...` start at the drive's root; `X:name` and
//   `name` start at the current folder, the install folder.
// - "." is dropped; ".." goes up and stops at the root.
// - A name ending in a single "." loses it; the last name, when the path does
//   not end in a separator, loses all trailing dots and spaces (Win32 path
//   normalisation; recorded: "dots.txt. . " is "dots.txt").
// - `< > " | ? *` and control characters give "Invalid argument" (recorded).
// - `name:stream` as the last name is an NTFS alternate data stream (recorded:
//   "a:b.txt" creates an empty file "a"); `name::$DATA` is the file itself.
//   A name that is "." or ".." once the stream is taken off (`..:`) gives
//   "Invalid argument" (not recorded), so no stored name is ever "." or "..".
// - A name longer than 255 characters, or a full path of 260 characters or
//   more (Windows' MAX_PATH), gives "No such file or directory" (recorded for
//   a 300-character name: the C library maps ERROR_FILENAME_EXCED_RANGE to
//   ENOENT).
// - CON, PRN, AUX, NUL, COM1-9 and LPT1-9, with any extension and in any
//   folder, are devices (Windows 10, recorded for NUL and nul.txt).
// - UNC paths (`\\server\share`, `\\?\`, `\\.\`) are not supported: ENOENT.
// - Names compare without regard to the case of ASCII letters (`fold`).
// - Names are bytes: one UTF-16 code unit per byte; a code unit above 0xFF
//   gives "Invalid argument".

import type { ByteString, StorageError } from "../api/storage.ts";
import { EINVAL, ENOENT, fail } from "./errors.ts";

/** Where MUSHclient is installed and relative paths start. */
export const INSTALL_FOLDER: ByteString = "C:\\MUSHclient\\";
export const INSTALL_SEGMENTS: readonly ByteString[] = ["MUSHclient"];

/**
 * MUSHclient's folders, as its installer creates them
 * (external/mushclient/install/mushclient.nsi), relative to the install
 * folder. They exist in every store, empty unless the bundle fills them.
 */
export const INSTALL_LAYOUT: readonly ByteString[] = [
  "worlds",
  "worlds\\plugins",
  "worlds\\plugins\\state",
  "logs",
  "sounds",
  "lua",
  "scripts",
  "fonts",
  "locale",
  "names",
  "spell",
  "docs",
  "licences",
  "mime",
  "socket",
];

export const MAX_NAME = 255;
/** Windows' MAX_PATH, counting the terminating NUL. */
export const MAX_PATH = 260;

const DEVICES = new Set([
  "CON",
  "PRN",
  "AUX",
  "NUL",
  ...[1, 2, 3, 4, 5, 6, 7, 8, 9].flatMap((n) => [`COM${n}`, `LPT${n}`]),
]);

export interface ParsedPath {
  /** Absolute segments from the drive's root, in the case written. */
  readonly segs: ByteString[];
  /** The path ended in a separator. */
  readonly trailingSep: boolean;
  /** The device ("NUL", ...) when the last name is a reserved device name. */
  readonly device: string | null;
  /** The stream's name when the last name was `file:stream`. */
  readonly stream: ByteString | null;
}

/** Folds the case of ASCII letters, for comparing names. */
export function fold(name: ByteString): ByteString {
  return /[a-z]/.test(name) ? name.replace(/[a-z]/g, (c) => c.toUpperCase()) : name;
}

/** True when every code unit is a byte. */
export function isByteString(s: string): boolean {
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 0xff) return false;
  return true;
}

/** `C:\a\b`, with a trailing `\` when `folder` (and always for the root). */
export function joinPath(segs: readonly ByteString[], folder: boolean): ByteString {
  if (segs.length === 0) return "C:\\";
  return "C:\\" + segs.join("\\") + (folder ? "\\" : "");
}

/** Characters Windows forbids in a name; `*` and `?` are allowed in a pattern. */
function hasInvalid(name: string, pattern: boolean): boolean {
  for (let i = 0; i < name.length; i++) {
    const c = name.charCodeAt(i);
    if (c < 0x20) return true;
    const ch = name[i]!;
    if ('<>"|'.includes(ch) || (!pattern && (ch === "?" || ch === "*"))) return true;
  }
  return false;
}

/**
 * Parses `path` into absolute segments. `cwd` is the current folder's
 * segments. With `wildcards`, the last name may hold `*` and `?` and keeps
 * its trailing dots (a `_findfirst` pattern).
 */
export function parsePath(
  path: ByteString,
  cwd: readonly ByteString[],
  wildcards = false,
): ParsedPath | StorageError {
  if (path.length === 0) return fail(ENOENT, "empty path");
  if (!isByteString(path)) return fail(EINVAL, "path holds a character above U+00FF");
  const s = path.replace(/\//g, "\\");
  if (s.startsWith("\\\\")) return fail(ENOENT, `UNC and device paths are not supported: ${path}`);
  let segs: ByteString[];
  let rest: string;
  if (/^[A-Za-z]:\\/.test(s)) {
    segs = [];
    rest = s.slice(3);
  } else if (/^[A-Za-z]:/.test(s)) {
    segs = [...cwd];
    rest = s.slice(2);
  } else if (s.startsWith("\\")) {
    segs = [];
    rest = s.slice(1);
  } else {
    segs = [...cwd];
    rest = s;
  }
  const trailingSep = s.endsWith("\\");
  const parts = rest.split("\\").filter((p) => p.length > 0);
  let stream: ByteString | null = null;
  for (let i = 0; i < parts.length; i++) {
    let p = parts[i]!;
    const last = i === parts.length - 1;
    if (p === ".") continue;
    if (p === "..") {
      segs.pop();
      continue;
    }
    const pattern = last && wildcards && hasWildcards(p);
    if (!pattern && !/^\.+$/.test(p)) {
      if (last && !trailingSep) p = p.replace(/[. ]+$/, "");
      else if (p.endsWith(".") && !p.endsWith("..")) p = p.slice(0, -1);
    }
    if (p.length === 0) continue;
    if (hasInvalid(p, pattern)) {
      return fail(EINVAL, `invalid character in ${JSON.stringify(path)}`);
    }
    if (p.includes(":")) {
      if (!last || pattern) return fail(EINVAL, `":" inside a path: ${JSON.stringify(path)}`);
      const colon = p.indexOf(":");
      let st = p.slice(colon + 1);
      if (/:\$DATA$/i.test(st)) st = st.slice(0, -6);
      p = p.slice(0, colon);
      // The rules for "." and ".." ran before the stream was taken off, so
      // `.:` or `..:` would leave a name that means a folder, not a file.
      // No Windows recording covers these; they are refused as invalid names.
      if (p.length === 0 || p === "." || p === ".." || st.includes(":")) {
        return fail(EINVAL, `invalid stream name in ${JSON.stringify(path)}`);
      }
      if (st.length > MAX_NAME) return fail(ENOENT, `stream name longer than ${MAX_NAME}`);
      stream = st.length > 0 ? st : null;
    }
    if (p.length > MAX_NAME) {
      return fail(ENOENT, `a name longer than ${MAX_NAME} characters in ${path}`);
    }
    segs.push(p);
  }
  const full = joinPath(segs, false).length + (stream === null ? 0 : stream.length + 1);
  if (full >= MAX_PATH) return fail(ENOENT, `path of ${full} characters (MAX_PATH is ${MAX_PATH})`);
  let device: string | null = null;
  const lastName = segs[segs.length - 1];
  if (!wildcards && !trailingSep && lastName !== undefined) {
    const base = fold(lastName.split(".")[0]!.replace(/ +$/, ""));
    if (DEVICES.has(base)) device = base;
  }
  return { segs, trailingSep, device, stream };
}

// ---- wildcards (`_findfirst`) ----

// Windows turns a pattern into DOS wildcards before matching (the Win32
// layer of FindFirstFile, as ReactOS and .NET document it): `?` becomes
// DOS_QM, a `.` followed by `?`, `*` or the end becomes DOS_DOT, a `*`
// followed by `.` becomes DOS_STAR; "*" and "*.*" match everything.
// Recorded: "*." lists ".", ".." and names without a dot; "x.*" matches "x".
// Windows also matches 8.3 short names; this store has none.
const STAR = -1;
const DOS_STAR = -2; // any characters up to the name's last dot
const DOS_QM = -3; // one character, or none before a dot or the end
const DOS_DOT = -4; // a dot, or nothing at the end

/** True when the name holds `*` or `?`. */
export function hasWildcards(name: ByteString): boolean {
  return /[*?]/.test(name);
}

/** A matcher for one `_findfirst` pattern (the last name of the path). */
export function compileWildcard(pattern: ByteString): (name: ByteString) => boolean {
  const p = fold(pattern);
  if (p === "*" || p === "*.*") return () => true;
  const tokens: number[] = [];
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    const next = p[i + 1];
    if (c === "?") tokens.push(DOS_QM);
    else if (c === "." && (next === undefined || next === "?" || next === "*")) {
      tokens.push(DOS_DOT);
    } else if (c === "*") tokens.push(next === "." ? DOS_STAR : STAR);
    else tokens.push(p.charCodeAt(i));
  }
  return (name) => matchTokens(tokens, fold(name));
}

function matchTokens(t: readonly number[], n: string): boolean {
  const failed = new Set<number>();
  const go = (ti: number, ni: number): boolean => {
    if (ti === t.length) return ni === n.length;
    const key = ti * (n.length + 1) + ni;
    if (failed.has(key)) return false;
    const tok = t[ti]!;
    let ok = false;
    if (tok === STAR) {
      for (let k = ni; k <= n.length && !ok; k++) ok = go(ti + 1, k);
    } else if (tok === DOS_STAR) {
      const last = n.lastIndexOf(".");
      const limit = last >= ni ? last : n.length;
      for (let k = ni; k <= limit && !ok; k++) ok = go(ti + 1, k);
    } else if (tok === DOS_QM) {
      ok = ni < n.length && n[ni] !== "." ? go(ti + 1, ni + 1) : go(ti + 1, ni);
    } else if (tok === DOS_DOT) {
      if (ni === n.length) ok = go(ti + 1, ni);
      else if (n[ni] === ".") ok = go(ti + 1, ni + 1);
    } else {
      ok = ni < n.length && n.charCodeAt(ni) === tok && go(ti + 1, ni + 1);
    }
    if (!ok) failed.add(key);
    return ok;
  };
  return go(0, 0);
}
