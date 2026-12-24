// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Files the player drops or picks, each with the folder it sat in, without
// the DOM. A dropped folder is walked through the browser's entries
// (`webkitGetAsEntry`, which Chromium, Firefox and Safari all have): a
// folder's reader gives its entries in batches, and is read until it gives
// none. A folder chosen in the browser's folder picker gives every file at
// once, each with its path below the folder's parent (`webkitRelativePath`).
// Either way a file's folder is its path's folders, joined with `\` as the
// store names them, and a file that was dropped or picked on its own has
// none.
//
// Bounds: at most `MAX_PICKED` files are gathered; past that the walk stops
// and nothing is imported, so dropping a very large folder (a whole disk, a
// home folder) does not read it all into memory first. An entry that cannot
// be read (a file the system will not open, a folder that cannot be listed)
// is left out and named with the browser's reason; the rest still go.
// Folders of version control (`.git`, `.svn`) and the files Finder and
// Explorer leave in folders (`.DS_Store`, `Thumbs.db`) are left out.

import type { ImportFile } from "../protocol/requests.ts";
import { FONT_FOLDER } from "../protocol/fonts.ts";
import { onlyFonts, pickedName } from "./files.ts";
import { encodeText } from "./text.ts";

/** The most files gathered from one drop or pick. */
export const MAX_PICKED = 5000;

/** A file as the browser hands it over, as far as the page uses it. */
export interface PickedSource {
  readonly name: string;
  readonly size: number;
  arrayBuffer(): Promise<ArrayBuffer>;
}

/** A file and the folder it sat in: names joined with `\`, "" for a file on its own. */
export interface Gathered<F extends PickedSource = PickedSource> {
  readonly file: F;
  readonly folder: string;
}

/** Something that could not be read: its path as the player dropped it, and the browser's reason. */
export interface Unreadable {
  readonly path: string;
  readonly reason: string;
}

/** What a drop or a pick gave. */
export interface Gathering<F extends PickedSource = PickedSource> {
  /** Sorted by folder, then name. */
  readonly files: readonly Gathered<F>[];
  readonly unreadable: readonly Unreadable[];
  /** More than `MAX_PICKED` files: the walk stopped, and nothing should be imported. */
  readonly tooMany: boolean;
  /** The names of the folders dropped or picked (the top ones). */
  readonly folders: readonly string[];
}

/** A dropped entry as the browser gives it (`FileSystemEntry` and its two kinds). */
export interface DroppedEntry<F extends PickedSource = PickedSource> {
  readonly name: string;
  readonly isFile: boolean;
  readonly isDirectory: boolean;
  file?(ok: (file: F) => void, fail?: (err: unknown) => void): void;
  createReader?(): DroppedReader<F>;
}

export interface DroppedReader<F extends PickedSource = PickedSource> {
  readEntries(ok: (entries: DroppedEntry<F>[]) => void, fail?: (err: unknown) => void): void;
}

const SKIPPED_FOLDERS = new Set([".git", ".svn"]);
const SKIPPED_FILES = new Set([".ds_store", "thumbs.db"]);

/** Whether a file or folder of a dropped or picked folder is left out. */
export function skipped(name: string, folder: boolean): boolean {
  return folder ? SKIPPED_FOLDERS.has(name.toLowerCase()) : SKIPPED_FILES.has(name.toLowerCase());
}

/** The browser's reason for a failure, in a few words. */
export function reasonOf(err: unknown): string {
  if (err instanceof Error || (typeof err === "object" && err !== null && "name" in err)) {
    const e = err as { name?: unknown; message?: unknown };
    const name = typeof e.name === "string" ? e.name : "";
    const message = typeof e.message === "string" ? e.message : "";
    if (name !== "" && message !== "") return `${name}: ${message}`;
    return name !== "" ? name : message !== "" ? message : "the browser gave no reason";
  }
  return err === undefined || err === null ? "the browser gave no reason" : String(err);
}

const join = (folder: string, name: string): string =>
  folder === "" ? name : `${folder}\\${name}`;

function sorted<F extends PickedSource>(files: Gathered<F>[]): Gathered<F>[] {
  const key = (g: Gathered<F>) => join(g.folder, g.file.name).toLowerCase();
  return files.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}

/**
 * Walks what was dropped: entries (folders walked, files read) and files the
 * browser gave without an entry (taken as loose files).
 */
export async function gatherDropped<F extends PickedSource>(
  entries: readonly DroppedEntry<F>[],
  loose: readonly F[] = [],
  max = MAX_PICKED,
): Promise<Gathering<F>> {
  const files: Gathered<F>[] = loose.map((file) => ({ file, folder: "" }));
  const unreadable: Unreadable[] = [];
  const folders: string[] = [];
  let tooMany = files.length > max;

  const fileOf = (e: DroppedEntry<F>): Promise<F> =>
    new Promise((resolve, reject) => {
      if (typeof e.file !== "function") {
        reject(new Error("the browser gave no file for it"));
        return;
      }
      e.file(resolve, reject);
    });
  const batch = (r: DroppedReader<F>): Promise<DroppedEntry<F>[]> =>
    new Promise((resolve, reject) => r.readEntries(resolve, reject));

  const visit = async (e: DroppedEntry<F>, folder: string): Promise<void> => {
    if (tooMany) return;
    const path = join(folder, e.name);
    if (e.isDirectory) {
      if (folder !== "" && skipped(e.name, true)) return;
      if (typeof e.createReader !== "function") {
        unreadable.push({ path, reason: "the browser cannot list this folder" });
        return;
      }
      const reader = e.createReader();
      // A reader gives a folder's entries in batches (Chromium: 100 at a
      // time), and none once it has given them all.
      for (;;) {
        let got: DroppedEntry<F>[];
        try {
          got = await batch(reader);
        } catch (err) {
          unreadable.push({ path, reason: reasonOf(err) });
          return;
        }
        if (got.length === 0) return;
        for (const child of got) {
          await visit(child, path);
          if (tooMany) return;
        }
      }
    }
    if (!e.isFile || skipped(e.name, false)) return;
    try {
      files.push({ file: await fileOf(e), folder });
    } catch (err) {
      unreadable.push({ path, reason: reasonOf(err) });
      return;
    }
    if (files.length > max) tooMany = true;
  };

  for (const e of entries) {
    if (tooMany) break;
    if (e.isDirectory) folders.push(e.name);
    await visit(e, "");
  }
  return { files: sorted(files), unreadable, tooMany, folders };
}

/**
 * The files a folder picker gave: each `webkitRelativePath` is
 * `Top/sub/name`, so its folder is `Top\sub`. A browser that gives no path
 * leaves every file loose.
 */
export function gatherPicked<F extends PickedSource & { readonly webkitRelativePath: string }>(
  picked: readonly F[],
  max = MAX_PICKED,
): Gathering<F> {
  const files: Gathered<F>[] = [];
  const folders = new Set<string>();
  for (const file of picked) {
    const parts = file.webkitRelativePath.split("/").filter((p) => p !== "");
    const dirs = parts.slice(0, -1);
    if (dirs.slice(1).some((d) => skipped(d, true)) || skipped(file.name, false)) continue;
    if (dirs[0] !== undefined) folders.add(dirs[0]);
    files.push({ file, folder: dirs.join("\\") });
  }
  const tooMany = files.length > max;
  return {
    files: sorted(tooMany ? files.slice(0, max + 1) : files),
    unreadable: [],
    tooMany,
    folders: [...folders],
  };
}

/** Files picked in the browser's file picker: each on its own, with no folder. */
export function gatherLoose<F extends PickedSource>(picked: readonly F[]): Gathering<F> {
  return {
    files: picked.map((file) => ({ file, folder: "" })),
    unreadable: [],
    tooMany: picked.length > MAX_PICKED,
    folders: [],
  };
}

/** Whether any gathered file came from a folder. */
export const fromFolders = (g: Gathering): boolean => g.files.some((f) => f.folder !== "");

/**
 * Reads every gathered file's bytes for the engine, each with its folder;
 * a file that cannot be read is left out and added to the unreadable.
 */
export async function readGathered(
  g: Gathering,
): Promise<{ readonly files: ImportFile[]; readonly unreadable: Unreadable[] }> {
  const files: ImportFile[] = [];
  const unreadable = [...g.unreadable];
  for (const { file, folder } of g.files) {
    try {
      const data = new Uint8Array(await file.arrayBuffer());
      files.push({
        name: pickedName(file.name),
        data,
        ...(folder === "" ? {} : { folder: encodeText(folder, "windows-1252") }),
      });
    } catch (err) {
      unreadable.push({ path: join(folder, file.name), reason: reasonOf(err) });
    }
  }
  return { files, unreadable };
}

const count = (n: number, one: string, many = `${one}s`): string =>
  `${n.toLocaleString("en-GB")} ${n === 1 ? one : many}`;

/** What is being read, in words: "the folder Some_Plugin: 3 files (12 KB)". */
export function gatheringText(g: Gathering, size: string): string {
  const n = g.files.length;
  const loose = g.files.filter((f) => f.folder === "").length;
  const files = `${count(n, "file")} (${size})`;
  if (g.folders.length === 0) return files;
  const named =
    g.folders.length === 1 ? `the folder ${g.folders[0]}` : `${count(g.folders.length, "folder")}`;
  return loose === 0 ? `${named}: ${files}` : `${named} and ${count(loose, "file")}: ${files}`;
}

/** The sentence when a drop or pick holds more than `MAX_PICKED` files. */
export function tooManyText(max = MAX_PICKED): string {
  return (
    `That holds more than ${count(max, "file")}, more than WebMUSH imports at once, so ` +
    "nothing was imported. Import a smaller folder, or a few folders at a time."
  );
}

/** The sentence before the list of what could not be read; null when everything was read. */
export function unreadableText(u: readonly Unreadable[]): string | null {
  if (u.length === 0) return null;
  return u.length === 1
    ? "This could not be read, so it is left out; everything else is imported:"
    : `These ${u.length} could not be read, so they are left out; everything else is imported:`;
}

/** One line of that list. */
export const unreadableLine = (u: Unreadable): string => `${u.path} (${u.reason})`;

const MUSHCLIENT_MARKERS = new Set(["worlds", "lua", "mushclient.exe"]);

/**
 * For an import into the install folder: when everything sits under one top
 * folder that holds a MUSHclient folder (`worlds`, `lua` or
 * `MUSHclient.exe` directly inside it), the files without that top folder,
 * so that a MUSHclient folder dropped whole lands as a zip of one does, its
 * `worlds` in the install folder's `worlds`. Otherwise the files as given.
 */
export function withoutMushclientTop(files: readonly ImportFile[]): ImportFile[] {
  const parts = files.map((f) =>
    f.folder === undefined
      ? []
      : decodeLatin(f.folder)
          .split(/[\\/]/)
          .filter((p) => p !== ""),
  );
  const top = parts[0]?.[0];
  if (top === undefined || parts.some((p) => p[0]?.toLowerCase() !== top.toLowerCase())) {
    return [...files];
  }
  const marked = files.some((f, i) => {
    const p = parts[i] ?? [];
    const inside = p.length > 1 ? p[1] : decodeLatin(f.name);
    return inside !== undefined && MUSHCLIENT_MARKERS.has(inside.toLowerCase());
  });
  if (!marked) return [...files];
  return files.map((f, i) => {
    const rest = (parts[i] ?? []).slice(1);
    const { folder: _gone, ...loose } = f;
    return rest.length === 0
      ? loose
      : { ...loose, folder: encodeText(rest.join("\\"), "windows-1252") };
  });
}

/** Windows-1252 bytes of a name as a string, one character per byte (enough for comparing names). */
function decodeLatin(b: Uint8Array): string {
  let s = "";
  for (const c of b) s += String.fromCharCode(c);
  return s;
}

/**
 * Where the worlds panel's import puts what the player dropped or picked:
 * font files on their own into the font folder; files from folders into
 * the install folder, kept in their folders (a MUSHclient folder without
 * its top folder); otherwise no folder, so that each file goes where its
 * kind belongs (world files to `worlds`, plugins to `worlds\plugins`).
 */
export function worldsImport(files: readonly ImportFile[]): {
  readonly files: ImportFile[];
  readonly folder?: Uint8Array;
} {
  if (files.some((f) => f.folder !== undefined)) {
    return { files: withoutMushclientTop(files), folder: new Uint8Array(0) };
  }
  return onlyFonts(files.map((f) => decodeLatin(f.name)))
    ? { files: [...files], folder: encodeText(FONT_FOLDER, "windows-1252") }
    : { files: [...files] };
}
