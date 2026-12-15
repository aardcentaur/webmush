// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Bringing files into the player's layer and taking them out, for the page's
// file picker and downloads.
//
// Import is two calls. `planImport` looks at what the player picked (world
// files, plugins, other files, or a zip of a MUSHclient folder or of any
// folder) and says where each file would go, which would replace a file
// already there, and which cannot go in at all (a name Windows refuses, or
// two picked files that Windows would see as one name). Nothing is written.
// The page shows that to the player, who chooses which existing files to
// replace; `runImport` then writes, planning again first so that a file that
// appeared in the meantime is not replaced unasked.
//
// Where a file goes when the player names no folder:
//
//   *.mcl                         worlds\
//   *.xml, *.lua                  worlds\plugins\
//   a zip of a MUSHclient folder  the install folder, keeping its folders
//                                 (recognised by a worlds\, lua\ or
//                                 MUSHclient.exe at its top, or inside one
//                                 folder that holds them)
//   anything else, any other zip  nowhere: the player must name a folder
//
// A zip imported into a folder keeps its folders. When everything in it sits
// under one top folder (a plugin zipped with its folder, say), the plan names
// that folder (`topFolders`) and the caller may ask for it to be dropped
// (`dropTopFolder`), so that its contents land in the chosen folder itself.
// By default it is kept. Names count only when the chosen folder is the
// install folder itself: there a top folder that is one of MUSHclient's own
// (`worlds`, `lua`, ...) or that wraps a MUSHclient folder (one holding
// `worlds`, `lua` or `MUSHclient.exe`) is the install's own shape and is not
// offered. Into any other folder, whatever the folders are called, one top
// folder is offered.
//
// A browser that limits how many files can be open at once gives the store a
// budget of files of the player's own (`StorageUsage.fileBudget`). A plan
// whose new files and folders would take the store past it is refused whole:
// every file is marked refused with a plain sentence that gives the budget,
// the count now and what the import would add, and no folder is planned, so
// that `runImport` writes nothing.
//
// A picked file may carry the folder it sat in (a dropped folder, or files
// picked from folders): it goes to destination\folder\name, its folders
// are planned as a zip's are, and its source reads `folder\name`. A folder
// that is not a plain relative path of names Windows allows makes that file
// refused, never placed outside the destination. A set of picked files that
// all sit under one top folder offers it for dropping by the zip's rule
// (`topFolders`, with `zip` empty); loose files among them, or a loose zip,
// offer none. Files with a folder need a chosen folder. A `.zip` inside a
// folder is stored as a file; only a loose one is opened as a zip.
//
// Export is a folder of the player's layer as one zip, with the folder's own
// name as its top folder (so a whole layer comes back as a MUSHclient folder
// and is recognised as one on import), or one file's bytes.
//
// The page can also list the files in a folder (both layers, as scripts see
// them, each with how it stands against the files that came with the client,
// and on request the client's files that are not there now), delete a file
// (one of the client's leaves a deletion mark, as a script's `os.remove`
// does), and put one of the client's files back as it came.
//
// Every path the page gives is relative to the install folder (`fromInstall`),
// never to the folder a script made current with `ChangeDir`. Every refusal
// carries a plain sentence for the player (`plainReason`).

import type {
  BundleEntry,
  ByteString,
  ExportOnlyResult,
  ExportOnlyStorage,
  Storage,
  StorageError,
} from "../api/storage.ts";
import { EACCES, EEXIST, EINVAL, EMFILE, ENOENT, isError, refuse as refusal } from "./errors.ts";
import { budgetFor, importSentence } from "./handle-limit.ts";
import { fold, INSTALL_FOLDER, joinPath, parsePath } from "./winpath.ts";
import { unzipEntries, zipEntries, zipRefusal } from "./zip.ts";

/** A file the player picked: its name (a byte string, no folder) and bytes. */
export interface PickedFile {
  readonly name: ByteString;
  readonly data: Uint8Array;
  /**
   * The folder the file sat in, relative to what the player dropped or
   * picked: parts joined with `\` (`/` is accepted too), no drive, no
   * leading or trailing separator, no empty, `.` or `..` part. Absent or ""
   * for a loose file.
   */
  readonly folder?: ByteString;
}

/** One file of an import, as planned. */
export interface PlannedFile {
  /** Where it came from: the picked file's name, or `zip name/path in zip`. */
  readonly source: ByteString;
  /** Where it goes: a full path, `C:\...`, with existing names in their stored
   * case; "" when it has nowhere to go. */
  readonly target: ByteString;
  /**
   * `new`: nothing is there; `replaces`: a file is there and is replaced only
   * if the player says so; `refused`: it cannot go in (`error` says why).
   */
  readonly status: "new" | "replaces" | "refused";
  readonly error?: StorageError;
  readonly size: number;
}

/** What `planImport` found. */
export interface ImportPlan {
  readonly files: readonly PlannedFile[];
  /** Folders a zip holds, created on import (full paths). */
  readonly folders: readonly ByteString[];
  /**
   * Zips imported into a folder whose every entry sits under one top folder
   * that is not one of MUSHclient's own: the zip's name, that folder's name
   * as the zip gives it, and whether it is dropped in this plan.
   */
  readonly topFolders: readonly TopFolder[];
}

/** A zip's single top folder (`ImportPlan.topFolders`). */
export interface TopFolder {
  /** The zip's name; "" for picked files that all sit under one folder. */
  readonly zip: ByteString;
  readonly folder: ByteString;
  readonly dropped: boolean;
}

/** What `runImport` did. */
export interface ImportOutcome {
  /** Full paths written. */
  readonly written: readonly ByteString[];
  /** Full paths left alone because a file was there and the player did not
   * choose to replace it. */
  readonly kept: readonly ByteString[];
  /** Files not written, with why (refused at planning, or failed writing). */
  readonly failed: readonly { readonly source: ByteString; readonly error: StorageError }[];
}

export interface ImportOptions {
  /** The folder to put everything in (a zip keeps its folders below it);
   * absent: by kind, as above. */
  readonly folder?: ByteString;
  /**
   * With `folder`: a zip whose entries all sit under one top folder that is
   * not one of MUSHclient's own goes in without that folder (its contents
   * straight into `folder`). Default false: the folder is kept.
   */
  readonly dropTopFolder?: boolean;
}

export interface RunImportOptions extends ImportOptions {
  /** Targets the player chose to replace (full paths, as planned), or "all". */
  readonly replace?: readonly ByteString[] | "all";
}

interface Incoming {
  readonly source: ByteString;
  /** Relative to the install folder or to `folder`; "" when it has no place. */
  readonly rel: ByteString;
  readonly kind: "file" | "folder";
  readonly data: Uint8Array;
  readonly modifiedMs?: number;
  /** Why it cannot be read at all (a damaged zip). */
  readonly error?: StorageError;
}

const MARKERS = new Set(["worlds", "lua", "mushclient.exe"].map(fold));

/** The folders MUSHclient's installer makes, at the top and inside `worlds`. */
const MUSHCLIENT_FOLDERS = new Set(
  [
    "worlds",
    "plugins",
    "state",
    "logs",
    "locale",
    "sounds",
    "names",
    "spell",
    "docs",
    "licences",
    "fonts",
    "scripts",
    "lua",
    "mime",
    "socket",
  ].map(fold),
);

/**
 * The one top folder every entry of a zip sits under; else null. When the
 * zip goes into the install folder itself (`atRoot`), also null for a top
 * folder that is one of MUSHclient's own or that wraps a MUSHclient folder.
 */
function singleTopFolder(entries: readonly BundleEntry[], atRoot: boolean): ByteString | null {
  const first = entries.find((e) => e.path.includes("\\"));
  if (first === undefined) return null;
  const root = first.path.split("\\")[0]!;
  const prefix = fold(root + "\\");
  const inside = entries.every(
    (e) => fold(e.path) === fold(root) || fold(e.path).startsWith(prefix),
  );
  if (!inside) return null;
  if (atRoot && (MUSHCLIENT_FOLDERS.has(fold(root)) || mushclientRoot(entries) !== null)) {
    return null;
  }
  return root;
}

function extension(name: ByteString): string {
  const dot = name.lastIndexOf(".");
  return dot < 0 ? "" : name.slice(dot + 1).toLowerCase();
}

/** The folder a single picked file goes to by its kind, relative to the install folder. */
function folderFor(name: ByteString): ByteString | null {
  switch (extension(name)) {
    case "mcl":
      return "worlds\\";
    case "xml":
    case "lua":
      return "worlds\\plugins\\";
    default:
      return null;
  }
}

/** A zip's entries relative to the MUSHclient folder it holds, or null when
 * it holds none. */
function mushclientRoot(entries: readonly BundleEntry[]): BundleEntry[] | null {
  const top = (p: string) => p.split("\\")[0]!;
  const tops = new Set(entries.map((e) => fold(top(e.path))));
  if ([...tops].some((t) => MARKERS.has(t))) return [...entries];
  if (tops.size !== 1) return null;
  const only = entries.find((e) => e.path.includes("\\"));
  if (only === undefined) return null;
  const root = top(only.path);
  const inner = entries
    .filter((e) => e.path.length > root.length + 1)
    .map((e) => ({ ...e, path: e.path.slice(root.length + 1) }));
  return inner.some((e) => MARKERS.has(fold(top(e.path)))) ? inner : null;
}

const OUTSIDE = "Its path would put it outside the folder it is imported into.";

/**
 * A picked file's folder as its parts ([] for a loose file), or why it
 * cannot be placed. `/` separates as `\` does.
 */
export function folderParts(folder: ByteString | undefined): ByteString[] | StorageError {
  if (folder === undefined || folder === "") return [];
  const s = folder.replace(/\//g, "\\");
  // a drive, a leading separator (a UNC start included), or `..`: outside the destination
  if (/^[A-Za-z]:/.test(s) || s.startsWith("\\")) return refusal(EINVAL, OUTSIDE);
  const parts = s.split("\\");
  if (parts.includes("..")) return refusal(EINVAL, OUTSIDE);
  if (parts.some((p) => p === "" || p === ".")) {
    return refusal(
      EINVAL,
      `The folder it came from (${folder}) has an empty or "." part, so WebMUSH cannot place it.`,
    );
  }
  for (const p of parts) {
    const one = parsePath(p, []);
    if (
      isError(one) ||
      one.segs.length !== 1 ||
      one.segs[0] !== p ||
      one.device !== null ||
      one.stream !== null
    ) {
      return refusal(
        EINVAL,
        `The folder it came from (${folder}) has a name Windows does not allow: ${p}.`,
      );
    }
  }
  return parts;
}

async function gather(
  files: readonly PickedFile[],
  options: ImportOptions,
  atRoot: boolean,
): Promise<{ incoming: Incoming[]; tops: TopFolder[] }> {
  const out: Incoming[] = [];
  const tops: TopFolder[] = [];
  // Picked files that all sit under one top folder offer it, by the zip's rule.
  const parts = files.map((f) => folderParts(f.folder));
  let pickedTop: ByteString | null = null;
  if (options.folder !== undefined && parts.every((p) => !isError(p) && p.length > 0)) {
    pickedTop = singleTopFolder(
      files.map((f, i) => ({
        path: [...(parts[i] as ByteString[]), f.name].join("\\"),
        kind: "file" as const,
      })),
      atRoot,
    );
  }
  const dropTop = pickedTop !== null && options.dropTopFolder === true;
  if (pickedTop !== null) tops.push({ zip: "", folder: pickedTop, dropped: dropTop });
  const madeFolders = new Set<string>();
  for (const [i, f] of files.entries()) {
    const fp = parts[i]!;
    if (isError(fp)) {
      const source = `${f.folder!.replace(/\//g, "\\")}\\${f.name}`;
      out.push({ source, rel: "", kind: "file", data: f.data, error: fp });
      continue;
    }
    if (fp.length > 0) {
      // a file from a folder: placed with its folder, a zip stored as it is
      const source = `${fp.join("\\")}\\${f.name}`;
      const kept = dropTop ? fp.slice(1) : fp;
      if (options.folder === undefined) {
        out.push({ source, rel: "", kind: "file", data: f.data });
        continue;
      }
      for (let k = 1; k <= kept.length; k++) {
        const folder = kept.slice(0, k).join("\\");
        if (madeFolders.has(fold(folder))) continue;
        madeFolders.add(fold(folder));
        out.push({ source: folder, rel: folder, kind: "folder", data: new Uint8Array(0) });
      }
      out.push({ source, rel: [...kept, f.name].join("\\"), kind: "file", data: f.data });
      continue;
    }
    if (extension(f.name) === "zip") {
      const entries = await unzipEntries(f.data);
      if (isError(entries)) {
        out.push({ source: f.name, rel: "", kind: "file", data: f.data, error: entries });
        continue;
      }
      let placed = options.folder !== undefined ? entries : mushclientRoot(entries);
      const top = options.folder !== undefined ? singleTopFolder(entries, atRoot) : null;
      if (top !== null) {
        const dropped = options.dropTopFolder === true;
        tops.push({ zip: f.name, folder: top, dropped });
        if (dropped) {
          placed = entries
            .filter((e) => e.path.length > top.length + 1)
            .map((e) => ({ ...e, path: e.path.slice(top.length + 1) }));
        }
      }
      for (const e of placed ?? entries) {
        // The zip's own separator throughout: `backup.zip/logs/x.db`.
        out.push({
          source: `${f.name}/${e.path.replace(/\\/g, "/")}`,
          rel: placed === null ? "" : e.path,
          kind: e.kind,
          data: e.data ?? new Uint8Array(0),
          ...(e.modifiedMs === undefined ? {} : { modifiedMs: e.modifiedMs }),
        });
      }
      continue;
    }
    const folder = options.folder !== undefined ? "" : folderFor(f.name);
    out.push({
      source: f.name,
      rel: folder === null ? "" : folder + f.name,
      kind: "file",
      data: f.data,
    });
  }
  return { incoming: out, tops };
}

/**
 * A path the page named, made full: relative to the install folder, or
 * full already (`C:\...`, or `\...` from the drive's root). Never relative
 * to the folder a script made current with `ChangeDir`. A drive letter
 * without a separator after it (`C:x`, relative to that drive's current
 * folder) is refused, as it would depend on that folder.
 */
export function fromInstall(storage: Storage, path: ByteString): ByteString | StorageError {
  if (/^[A-Za-z]:(?![\\/])/.test(path)) {
    return refusal(EINVAL, `${path} is neither a full path nor relative to the install folder.`);
  }
  const full = /^([A-Za-z]:)?[\\/]/.test(path) ? path : storage.installFolder + path;
  return storage.fullPath(full);
}

/** The base folder (full path, ending in `\`) everything is placed under. */
function baseOf(storage: Storage, options: ImportOptions): ByteString | StorageError {
  if (options.folder === undefined) return storage.installFolder;
  const full = fromInstall(storage, options.folder);
  if (isError(full)) return full;
  return full.endsWith("\\") ? full : full + "\\";
}

/**
 * Why `target` cannot be planned, or null. A planned target must be exactly
 * the path Windows resolves it to: strictly inside `base` (a full path ending
 * in `\`), no part "." or "..", and the same path when parsed again, with
 * no stream and no device. Otherwise the player would be shown one name and
 * the file stored under another, or written into another file or a device.
 */
function notItself(target: ByteString, base: ByteString): StorageError | null {
  if (fold(target.replace(/\\$/, "")) === fold(base.slice(0, -1))) {
    return refusal(
      EINVAL,
      "Its name would be the folder it is imported into, not a file or folder inside it.",
    );
  }
  if (!fold(target).startsWith(fold(base))) return refusal(EINVAL, OUTSIDE);
  const parts = target.slice(base.length).split("\\");
  if (parts.some((p) => p === "." || p === "..")) {
    return refusal(EINVAL, `Its path has a part named "." or "..", which Windows does not keep.`);
  }
  const again = parsePath(target, []);
  if (isError(again)) {
    return refusal(EINVAL, "Windows would not accept this name as it would be stored.");
  }
  if (again.device !== null) {
    return refusal(EINVAL, `${again.device} is a device in Windows, not a file.`);
  }
  if (again.stream !== null) {
    return refusal(
      EINVAL,
      "Windows reads a colon in a name as a stream of another file, so this cannot be stored " +
        "under its own name.",
    );
  }
  if (joinPath(again.segs, again.trailingSep) !== target) {
    return refusal(
      EINVAL,
      "Windows drops dots and spaces at the end of a name, so this would be stored under a " +
        "different name.",
    );
  }
  return null;
}

async function plan(
  storage: Storage,
  files: readonly PickedFile[],
  options: ImportOptions,
): Promise<{ plan: ImportPlan; incoming: Map<ByteString, Incoming> } | StorageError> {
  const base = baseOf(storage, options);
  if (isError(base)) return base;
  const atRoot = fold(base) === fold(storage.installFolder);
  const { incoming, tops } = await gather(files, options, atRoot);
  const planned: PlannedFile[] = [];
  const folders: ByteString[] = [];
  const seen = new Set<string>();
  const bySource = new Map<ByteString, Incoming>();
  for (const f of incoming) {
    const refuse = (error: StorageError) =>
      planned.push({ source: f.source, target: "", status: "refused", error, size: f.data.length });
    if (f.error !== undefined) {
      refuse(f.error);
      continue;
    }
    if (f.rel === "" && options.folder === undefined) {
      if (f.kind === "folder") continue;
      refuse(
        refusal(EINVAL, "WebMUSH cannot tell which folder this file goes in: choose a folder."),
      );
      continue;
    }
    const rel = f.rel === "" ? f.source.split("/").pop()! : f.rel;
    if (/^([A-Za-z]:|[\\/])/.test(rel) || rel.split(/[\\/]/).includes("..")) {
      refuse(refusal(EINVAL, OUTSIDE));
      continue;
    }
    const target = storage.fullPath(base + rel);
    if (isError(target)) {
      refuse(target);
      continue;
    }
    const unlike = notItself(target, base);
    if (unlike !== null) {
      refuse(unlike);
      continue;
    }
    if (f.kind === "folder") {
      if (!seen.has(fold(target))) folders.push(target);
      seen.add(fold(target));
      continue;
    }
    if (seen.has(fold(target))) {
      refuse(
        refusal(
          EEXIST,
          "Another file of this import has the same name (Windows does not tell upper and " +
            "lower case apart).",
        ),
      );
      continue;
    }
    seen.add(fold(target));
    const there = storage.stat(target);
    if (!isError(there) && there.kind === "folder") {
      refuse(refusal(EEXIST, "A folder of that name is there already."));
      continue;
    }
    planned.push({
      source: f.source,
      target,
      status: isError(there) ? "new" : "replaces",
      size: f.data.length,
    });
    bySource.set(f.source, f);
  }
  const over = await overBudget(storage, planned, folders);
  if (over !== null) {
    const refused = planned.map(
      (p): PlannedFile => (p.status === "refused" ? p : { ...p, status: "refused", error: over }),
    );
    return { plan: { files: refused, folders: [], topFolders: tops }, incoming: new Map() };
  }
  return { plan: { files: planned, folders, topFolders: tops }, incoming: bySource };
}

/**
 * The refusal for a plan whose new files and folders the store's budget
 * cannot take, or null. Counts each file with no file of the player's
 * there (a new one, or the client's own copied into the player's layer
 * when replaced) and each folder along the way with no player folder.
 */
async function overBudget(
  storage: Storage,
  planned: readonly PlannedFile[],
  folders: readonly ByteString[],
): Promise<StorageError | null> {
  const usage = await storage.usage();
  if (usage.fileBudget === null || usage.handleLimit === null) return null;
  const seen = new Set<string>();
  let adding = 0;
  const folder = (full: ByteString) => {
    const parts = full.replace(/\\$/, "").split("\\");
    for (let i = 2; i <= parts.length; i++) {
      const path = parts.slice(0, i).join("\\");
      if (seen.has(fold(path))) continue;
      seen.add(fold(path));
      const st = storage.stat(path);
      if (isError(st) || st.layer !== "player") adding++;
    }
  };
  for (const f of folders) folder(f);
  for (const p of planned) {
    if (p.status === "refused") continue;
    folder(p.target.slice(0, p.target.lastIndexOf("\\")));
    const st = storage.stat(p.target);
    if (isError(st) || st.layer !== "player") adding++;
  }
  const budget = budgetFor(usage.handleLimit);
  if (usage.ownFiles + adding <= budget.files) return null;
  return refusal(EMFILE, importSentence(budget, usage.ownFiles, adding));
}

/** Where each picked file would go, and what it would replace. Writes nothing. */
export async function planImport(
  storage: Storage,
  files: readonly PickedFile[],
  options: ImportOptions = {},
): Promise<ImportPlan | StorageError> {
  const p = await plan(storage, files, options);
  return isError(p) ? p : p.plan;
}

/** Writes the picked files where `planImport` puts them, replacing only the
 * files the player chose. */
export async function runImport(
  storage: Storage,
  files: readonly PickedFile[],
  options: RunImportOptions = {},
): Promise<ImportOutcome | StorageError> {
  const p = await plan(storage, files, options);
  if (isError(p)) return p;
  const replace =
    options.replace === "all" ? null : new Set((options.replace ?? []).map((t) => fold(t)));
  const failed: { source: ByteString; error: StorageError }[] = [];
  const kept: ByteString[] = [];
  const entries: BundleEntry[] = [];
  const sourceOf = new Map<ByteString, ByteString>();
  const strip = (full: ByteString) => full.slice("C:\\".length);
  for (const folder of p.plan.folders) entries.push({ path: strip(folder), kind: "folder" });
  for (const f of p.plan.files) {
    if (f.status === "refused") {
      failed.push({ source: f.source, error: f.error! });
      continue;
    }
    if (f.status === "replaces" && replace !== null && !replace.has(fold(f.target))) {
      kept.push(f.target);
      continue;
    }
    const inc = p.incoming.get(f.source)!;
    entries.push({
      path: strip(f.target),
      kind: "file",
      data: inc.data,
      ...(inc.modifiedMs === undefined ? {} : { modifiedMs: inc.modifiedMs }),
    });
    sourceOf.set(strip(f.target), f.source);
  }
  const report = await storage.importEntries("C:\\", entries, { replace: true });
  if (isError(report)) return report;
  const bad = new Set(report.failed.map((x) => x.path));
  for (const x of report.failed) {
    failed.push({ source: sourceOf.get(x.path) ?? x.path, error: x.error });
  }
  const written = entries
    .filter((e) => e.kind === "file" && !bad.has(e.path))
    .map((e) => "C:\\" + e.path);
  return { written, kept, failed };
}

/**
 * A folder of the player's layer (default: all of it; relative to the
 * install folder) as one zip file whose top folder is the folder's own name
 * (`MUSHclient/` for the whole layer). `merged` adds the bundle's files the
 * player has not changed.
 */
export async function exportZip(
  storage: Storage,
  folder: ByteString = storage.installFolder,
  options: { readonly layers?: "player" | "merged" } = {},
): Promise<Uint8Array | StorageError> {
  const full = fromInstall(storage, folder);
  if (isError(full)) return full;
  const entries = await storage.exportFolder(full, options);
  if (isError(entries)) return entries;
  const name = full.replace(/\\$/, "").split("\\").pop()!;
  const top = name.endsWith(":") ? "" : name + "\\";
  const prefixed: BundleEntry[] =
    top === ""
      ? entries
      : [{ path: name, kind: "folder" }, ...entries.map((e) => ({ ...e, path: top + e.path }))];
  try {
    return await zipEntries(prefixed);
  } catch (err) {
    const plain = zipRefusal(err);
    if (plain === null) throw err;
    return plain;
  }
}

/**
 * Everything of a store opened only for export, as one zip whose folders
 * start at the drive's root (`MUSHclient/worlds/x.mcl`, as an export of the
 * install folder has them): the files left out and the files a zip cannot
 * carry named as `listFiles` names files (relative to the install folder
 * where in it), with why, and the deletion marks the zip cannot carry.
 */
export async function exportEverything(storage: ExportOnlyStorage): Promise<
  | {
      readonly zip: Uint8Array;
      readonly notExported: ExportOnlyResult["notExported"];
      readonly notCarried: ExportOnlyResult["notCarried"];
      readonly notLatest: ExportOnlyResult["notLatest"];
      readonly marks: number;
      readonly files: number;
    }
  | StorageError
> {
  const r = await storage.exportZip();
  if (isError(r)) return r;
  const install = fold(INSTALL_FOLDER);
  const named = (n: { readonly path: ByteString; readonly reason: string }) => ({
    path: fold(n.path).startsWith(install) ? n.path.slice(INSTALL_FOLDER.length) : n.path,
    reason: n.reason,
  });
  return {
    zip: r.zip,
    notExported: r.notExported.map(named),
    notCarried: r.notCarried.map(named),
    notLatest: r.notLatest.map(named),
    marks: r.marks,
    files: r.files,
  };
}

/**
 * Every file of a store opened only for export, as `listFiles` gives a
 * normal store's: paths relative to the install folder where they are in
 * it, full paths otherwise.
 */
export async function listExportOnly(storage: ExportOnlyStorage): Promise<ListedFile[]> {
  const install = fold(INSTALL_FOLDER);
  // nothing is known there of the client's files: each is listed as the player's own
  return (await storage.list()).map((f) => ({
    path: fold(f.path).startsWith(install) ? f.path.slice(INSTALL_FOLDER.length) : f.path,
    size: f.size,
    modifiedMs: f.modifiedMs,
    layer: "player",
    state: "own",
  }));
}

/**
 * One file, for the player to download (`path` relative to the install
 * folder): its name as stored and its bytes.
 */
export function exportFile(
  storage: Storage,
  path: ByteString,
): { readonly name: ByteString; readonly data: Uint8Array } | StorageError {
  const full = fromInstall(storage, path);
  if (isError(full)) return full;
  const st = storage.stat(full);
  if (isError(st)) return st;
  if (st.kind !== "file") return refusal(EINVAL, `${path} is a folder, not a file.`);
  const data = storage.readFile(full);
  if (isError(data)) return data;
  return { name: st.name, data };
}

/** A file as `listFiles` gives it. */
export interface ListedFile {
  /** Relative to the install folder (a full path for a file outside it). */
  readonly path: ByteString;
  readonly size: number;
  readonly modifiedMs: number;
  /** Where the bytes are: "bundle" for a file of the client's not written, and for a deleted one. */
  readonly layer: "bundle" | "player";
  /**
   * How it stands against the files that came with the client: "default"
   * (one of them, as it came), "modified" (one of them, written since),
   * "deleted" (one of them, not there now: its size and time are the
   * client's file's), or "own" (none of them is behind it).
   */
  readonly state: "default" | "modified" | "deleted" | "own";
}

/**
 * Every file in `folder` (relative to the install folder; default the
 * install folder itself) and the folders below it, both layers as scripts
 * see them, sorted by path. Folders are not listed. With `deleted`, the
 * client's files under the folder that are not there now are listed too
 * (`Storage.deletedDefaults`).
 */
export function listFiles(
  storage: Storage,
  folder: ByteString = "",
  options: { readonly deleted?: boolean } = {},
): ListedFile[] | StorageError {
  const full = fromInstall(storage, folder);
  if (isError(full)) return full;
  const top = storage.stat(full);
  if (isError(top)) return top;
  if (top.kind !== "folder") return refusal(EINVAL, `${folder} is a file, not a folder.`);
  const install = fold(storage.installFolder);
  const relative = (p: ByteString) => (fold(p).startsWith(install) ? p.slice(install.length) : p);
  const out: ListedFile[] = [];
  const walk = (dir: ByteString): void => {
    const found = storage.readdir(dir + "*");
    if (!Array.isArray(found)) return;
    for (const e of found) {
      if (e.name === "." || e.name === "..") continue;
      if (e.folder) {
        walk(dir + e.name + "\\");
        continue;
      }
      const st = storage.stat(dir + e.name);
      if (isError(st)) continue;
      out.push({
        path: relative(st.path),
        size: st.size,
        modifiedMs: st.modifiedMs,
        layer: st.layer,
        state: st.origin,
      });
    }
  };
  walk(top.path.endsWith("\\") ? top.path : top.path + "\\");
  if (options.deleted === true) {
    const gone = storage.deletedDefaults(top.path);
    if (isError(gone)) return gone;
    for (const d of gone) {
      out.push({
        path: relative(d.path),
        size: d.size,
        modifiedMs: d.modifiedMs,
        layer: "bundle",
        state: "deleted",
      });
    }
  }
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** A file the page may not delete or restore now, with why, as a plain sentence. */
export interface KeptFile {
  /** A full path. */
  readonly path: ByteString;
  readonly reason: string;
}

/**
 * Deletes one file (`path` relative to the install folder). Refused for a
 * folder, any of `keep` (with its reason), and a file that is open.
 * Deleting one of the client's files, or the player's changed copy of one,
 * leaves a deletion mark, as a script's `os.remove` would: the client's
 * file does not come back, not even with a newer client, until it is
 * restored.
 */
export function deleteFile(
  storage: Storage,
  path: ByteString,
  keep: readonly KeptFile[] = [],
): undefined | StorageError {
  const full = fromInstall(storage, path);
  if (isError(full)) return full;
  const st = storage.stat(full);
  if (isError(st)) return st;
  if (st.kind === "folder") {
    return refusal(EACCES, `${path} is a folder; only files can be deleted here.`);
  }
  const kept = keep.find((k) => fold(k.path) === fold(st.path));
  if (kept !== undefined) return refusal(EACCES, kept.reason);
  const removed = storage.remove(st.path);
  if (removed !== undefined && removed.errno === EACCES) {
    return refusal(
      EACCES,
      `${path} is open (a log being written, or a database a script holds), so it cannot be ` +
        "deleted now.",
    );
  }
  return removed;
}

/**
 * Puts one of the client's files back as it came (`path` relative to the
 * install folder): the player's copy or the deletion mark is dropped
 * (`Storage.restoreDefault`). Refused for any of `keep` (with its reason),
 * a folder, a path where no file of the client's is, and a file that is
 * open; each with a plain sentence.
 */
export function restoreDefault(
  storage: Storage,
  path: ByteString,
  keep: readonly KeptFile[] = [],
): undefined | StorageError {
  const full = fromInstall(storage, path);
  if (isError(full)) return full;
  const kept = keep.find((k) => fold(k.path) === fold(full));
  if (kept !== undefined) return refusal(EACCES, kept.reason);
  const st = storage.stat(full);
  if (!isError(st) && st.kind === "folder") {
    return refusal(EACCES, `${path} is a folder; only files can be restored here.`);
  }
  const r = storage.restoreDefault(full);
  if (r === undefined) return undefined;
  switch (r.errno) {
    case ENOENT:
      return refusal(
        ENOENT,
        `${path} did not come with the client, so there is no default to restore.`,
      );
    case EACCES:
      return refusal(
        EACCES,
        `${path} is open (a log being written, or a database a script holds), so it cannot be ` +
          "restored now.",
      );
    case EEXIST:
      return refusal(
        EEXIST,
        `A file of the player's stands where one of the folders above ${path} was, so it ` +
          "cannot be restored there.",
      );
    default:
      return r;
  }
}
