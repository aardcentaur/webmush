// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The file browser's rules, without the DOM: the folder tree built from the
// store's list of files (both layers, as scripts see the install folder),
// folders before files and each sorted without regard to case; how each
// file stands against the files that came with the client (default,
// modified, deleted, or the player's own) and each folder's mark; hiding the
// unmodified default files; the rows shown for the folders that are open;
// the tree's keys (the ARIA tree pattern); which actions a selection allows
// and the line that says why one is held back; the questions asked before a
// delete or a restore; where "Import here…" puts files; the words each row
// shows; and the open folders and the selection kept across a new listing.
//
// The store lists files only, so a folder with nothing in it never appears.
// A deleted default file is listed (when asked for) and is a row like any
// other, so that it can be restored.

import type { StoredFile } from "../protocol/requests.ts";
import { formatBytes } from "./space.ts";
import { decodeBytes } from "./text.ts";

/**
 * How a file stands against the files that came with the client: `default`
 * (one of them, unmodified), `modified` (one of them, since written),
 * `deleted` (one of them, deleted), `own` (no file of the client's behind it).
 */
export type FileState = StoredFile["state"];

/** A file of the store as the browser shows it, its path decoded. */
export interface ListedFile {
  /** Relative to the install folder, `\` between names, in the case it was stored with. */
  readonly path: string;
  readonly size: number;
  readonly modifiedMs: number;
  readonly state: FileState;
  /** Why it cannot be deleted now, a sentence for the player; null when it can. */
  readonly noDelete: string | null;
  /** Why its default cannot be restored now; null when it can or there is none. */
  readonly noRestore: string | null;
}

export interface FileNode {
  readonly kind: "file";
  /** The path in lower case: how the page tells nodes apart (the store ignores case). */
  readonly key: string;
  /** The path as the store gave it, for requests. */
  readonly path: string;
  readonly name: string;
  readonly size: number;
  readonly modifiedMs: number;
  readonly state: FileState;
  readonly noDelete: string | null;
  readonly noRestore: string | null;
}

/** How many files of each state a folder holds below it, at any depth. */
export interface FileCounts {
  readonly default: number;
  readonly modified: number;
  readonly deleted: number;
  readonly own: number;
}

export interface FolderNode {
  readonly kind: "folder";
  readonly key: string;
  /** "" for the install folder itself. */
  readonly path: string;
  readonly name: string;
  readonly folders: readonly FolderNode[];
  readonly files: readonly FileNode[];
  readonly counts: FileCounts;
}

export type TreeNode = FileNode | FolderNode;

/** The store's list with each path decoded as the store writes names (Windows-1252). */
export function listedFiles(files: readonly StoredFile[]): ListedFile[] {
  return files.map((f) => ({
    path: decodeBytes(f.path, "windows-1252"),
    size: f.size,
    modifiedMs: f.modifiedMs,
    state: f.state,
    noDelete: f.noDelete ?? null,
    noRestore: f.noRestore ?? null,
  }));
}

interface Building {
  readonly name: string;
  readonly path: string;
  readonly folders: Map<string, Building>;
  readonly files: FileNode[];
}

const byName = (a: { name: string }, z: { name: string }): number => {
  const x = a.name.toLowerCase();
  const y = z.name.toLowerCase();
  if (x !== y) return x < y ? -1 : 1;
  return a.name < z.name ? -1 : a.name > z.name ? 1 : 0;
};

function finish(b: Building): FolderNode {
  const folders = [...b.folders.values()].map(finish).sort(byName);
  const files = [...b.files].sort(byName);
  const counts = { default: 0, modified: 0, deleted: 0, own: 0 };
  for (const f of folders) {
    counts.default += f.counts.default;
    counts.modified += f.counts.modified;
    counts.deleted += f.counts.deleted;
    counts.own += f.counts.own;
  }
  for (const f of files) counts[f.state] += 1;
  return {
    kind: "folder",
    key: b.path.toLowerCase(),
    path: b.path,
    name: b.name,
    folders,
    files,
    counts,
  };
}

/**
 * The tree of the install folder. Folders that differ only in case are one
 * folder, named as the first file listed in it spells it; a file keeps its
 * own path for requests.
 */
export function buildTree(files: readonly ListedFile[]): FolderNode {
  const root: Building = { name: "", path: "", folders: new Map(), files: [] };
  for (const f of files) {
    const parts = f.path.split("\\").filter((p) => p !== "");
    const name = parts.pop();
    if (name === undefined) continue;
    let at = root;
    for (const part of parts) {
      const k = part.toLowerCase();
      let next = at.folders.get(k);
      if (next === undefined) {
        const path = at.path === "" ? part : `${at.path}\\${part}`;
        next = { name: part, path, folders: new Map(), files: [] };
        at.folders.set(k, next);
      }
      at = next;
    }
    const path = parts.length === 0 ? name : `${parts.join("\\")}\\${name}`;
    at.files.push({
      kind: "file",
      key: path.toLowerCase(),
      path,
      name,
      size: f.size,
      modifiedMs: f.modifiedMs,
      state: f.state,
      noDelete: f.noDelete,
      noRestore: f.noRestore,
    });
  }
  return finish(root);
}

/** How many files below a folder are not unmodified default files. */
const changed = (c: FileCounts): number => c.modified + c.deleted + c.own;

/**
 * The tree without the unmodified default files: the modified, deleted and
 * own files and the folders leading to them. Each folder keeps its mark.
 */
export function hideDefaults(folder: FolderNode): FolderNode {
  return {
    ...folder,
    folders: folder.folders.filter((f) => changed(f.counts) > 0).map(hideDefaults),
    files: folder.files.filter((f) => f.state !== "default"),
  };
}

/** A folder's children in the order shown: its folders, then its files. */
export function childrenOf(folder: FolderNode): TreeNode[] {
  return [...folder.folders, ...folder.files];
}

/** A node of the tree by its key, or null. */
export function findNode(root: FolderNode, key: string): TreeNode | null {
  if (key === root.key) return root;
  for (const f of root.files) if (f.key === key) return f;
  for (const f of root.folders) {
    if (key === f.key || key.startsWith(`${f.key}\\`)) {
      const found = findNode(f, key);
      if (found !== null) return found;
    }
  }
  return null;
}

/** One row of the tree as shown. */
export interface Row {
  readonly node: TreeNode;
  /** 1 for the install folder's own files and folders. */
  readonly level: number;
  /** The key of the folder holding it; null at the top level. */
  readonly parent: string | null;
  /** A folder: whether it is open. A file: null. */
  readonly expanded: boolean | null;
  readonly setSize: number;
  /** From 1. */
  readonly position: number;
}

/**
 * The rows shown, top to bottom: the top level always, and the children of
 * each open folder whose own folder is shown.
 */
export function visibleRows(root: FolderNode, open: ReadonlySet<string>): Row[] {
  const out: Row[] = [];
  const walk = (folder: FolderNode, level: number, parent: string | null): void => {
    const kids = childrenOf(folder);
    kids.forEach((node, i) => {
      const expanded = node.kind === "folder" ? open.has(node.key) : null;
      out.push({ node, level, parent, expanded, setSize: kids.length, position: i + 1 });
      if (node.kind === "folder" && expanded === true) walk(node, level + 1, node.key);
    });
  };
  walk(root, 1, null);
  return out;
}

/**
 * What a key does in the tree: the row to focus (and select), and whether
 * the focused folder opens or closes. Null for a key the tree leaves alone.
 *
 * Up and Down move one row, Home and End to the ends; Right opens a closed
 * folder or moves into an open one; Left closes an open folder or moves to
 * the folder holding the row; Enter or Space opens or closes a folder.
 */
export function treeKey(
  rows: readonly Row[],
  current: string | null,
  key: string,
): { readonly focus: string; readonly toggle: boolean } | null {
  if (rows.length === 0) return null;
  const first = rows[0];
  const last = rows[rows.length - 1];
  if (first === undefined || last === undefined) return null;
  const i = current === null ? -1 : rows.findIndex((r) => r.node.key === current);
  const move = (to: Row | undefined) =>
    to === undefined ? null : { focus: to.node.key, toggle: false };
  if (key === "Home") return move(first);
  if (key === "End") return move(last);
  const row = rows[i];
  if (row === undefined) {
    // Nothing focused yet: any key that moves starts at an end.
    if (key === "ArrowDown" || key === "ArrowUp" || key === "ArrowRight") return move(first);
    return null;
  }
  const stay = { focus: row.node.key, toggle: false };
  switch (key) {
    case "ArrowDown":
      return move(rows[i + 1]) ?? stay;
    case "ArrowUp":
      return move(rows[i - 1]) ?? stay;
    case "ArrowRight":
      if (row.expanded === false) return { focus: row.node.key, toggle: true };
      if (row.expanded === true) {
        const next = rows[i + 1];
        return next !== undefined && next.parent === row.node.key ? move(next) : stay;
      }
      return stay;
    case "ArrowLeft":
      if (row.expanded === true) return { focus: row.node.key, toggle: true };
      return row.parent === null ? stay : { focus: row.parent, toggle: false };
    case "Enter":
    case " ":
      return { focus: row.node.key, toggle: row.node.kind === "folder" };
    default:
      return null;
  }
}

/** Whether an action can be used, and why not. */
export interface ActionState {
  readonly enabled: boolean;
  /** "" when enabled, or when there is nothing worth saying. */
  readonly why: string;
  /** Held back by a lock the engine gave for the file: `why` is its sentence, for the lock line. */
  readonly locked: boolean;
}

const yes: ActionState = { enabled: true, why: "", locked: false };
const no = (why: string): ActionState => ({ enabled: false, why, locked: false });
const lockedBy = (why: string): ActionState => ({ enabled: false, why, locked: true });

export interface Actions {
  readonly download: ActionState;
  readonly delete: ActionState;
  readonly restore: ActionState;
}

/**
 * Which of the actions on one row apply to a selection (null: nothing
 * selected). A file that is there can be downloaded and deleted unless the
 * engine holds its delete back; a modified or deleted file's default can be
 * restored unless the engine holds that back.
 */
export function actionsFor(selected: TreeNode | null): Actions {
  if (selected === null) {
    const first = no("Choose a file first.");
    return { download: first, delete: first, restore: no("") };
  }
  if (selected.kind === "folder") {
    return {
      download: no("A folder is not downloaded on its own; choose a file."),
      delete: no("A folder is not deleted; choose a file."),
      restore: no(""),
    };
  }
  const there = selected.state !== "deleted";
  const restorable = selected.state === "modified" || selected.state === "deleted";
  return {
    download: there ? yes : no(""),
    delete: !there ? no("") : selected.noDelete !== null ? lockedBy(selected.noDelete) : yes,
    restore: !restorable
      ? no("")
      : selected.noRestore !== null
        ? lockedBy(selected.noRestore)
        : yes,
  };
}

/**
 * The line under the buttons: the sentences of the locks holding Delete…
 * or Restore default… back, delete's first, and which buttons it describes.
 */
export function lockLine(actions: Actions): {
  readonly text: string;
  readonly delete: boolean;
  readonly restore: boolean;
} {
  const del = actions.delete.locked;
  const restore = actions.restore.locked;
  const said = [del ? actions.delete.why : "", restore ? actions.restore.why : ""];
  return { text: said.filter((t) => t !== "").join(" "), delete: del, restore };
}

/** The question before a file is deleted. */
export function deleteQuestion(file: FileNode): string {
  const ask = `Delete “${file.path}”?`;
  if (file.state === "own") return `${ask} This cannot be undone.`;
  const back = `${ask} It came with the client: Restore default brings the original back.`;
  return file.state === "modified" ? `${back} Your changes will be lost.` : back;
}

/** The question before a modified file's default is restored over it. */
export function restoreQuestion(file: FileNode): string {
  return `Restore the default “${file.path}”? Your version will be lost.`;
}

/**
 * What failed, then the engine's reason, as one sentence ended once (the
 * engine's reasons are sentences that may end with their own full stop).
 */
export function refusalText(lead: string, problem: string | null): string {
  if (problem === null || problem === "") return `${lead}.`;
  return /[.!?]$/.test(problem) ? `${lead}: ${problem}` : `${lead}: ${problem}.`;
}

/**
 * The folder "Import here…" puts files in: the selected folder, the folder
 * holding the selected file, or the install folder ("") when nothing is
 * selected.
 */
export function importFolder(selected: TreeNode | null): string {
  if (selected === null) return "";
  if (selected.kind === "folder") return selected.path;
  const at = selected.path.lastIndexOf("\\");
  return at < 0 ? "" : selected.path.slice(0, at);
}

/** A folder as said to the player. */
export function folderWords(path: string): string {
  return path === "" ? "the install folder" : path;
}

/** A file's size as shown. */
export function sizeText(bytes: number): string {
  return formatBytes(bytes);
}

/**
 * When a file last changed, as a short local date (`2026-12-01`), with the
 * time (`2026-12-12 14:05`) when it is today; "" when the store does not
 * know. `timeZone` is an IANA name, so that the words depend on nothing but
 * the arguments.
 */
export function dateText(ms: number, nowMs: number, timeZone: string): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const parts = (t: number) => {
    const p: Record<string, string> = {};
    for (const x of format.formatToParts(new Date(t))) p[x.type] = x.value;
    return {
      day: `${p["year"]}-${p["month"]}-${p["day"]}`,
      time: `${p["hour"] === "24" ? "00" : p["hour"]}:${p["minute"]}`,
    };
  };
  const at = parts(ms);
  return at.day === parts(nowMs).day ? `${at.day} ${at.time}` : at.day;
}

/**
 * The small mark beside a row. A file: its state, but nothing for the
 * player's own files. A folder: `default` when every file below it is an
 * unmodified default file; otherwise how many below it are modified and
 * deleted, in that order, each only when not nought; nothing when it holds
 * no file, or when none below it is modified or deleted and some are the
 * player's own (those carry no mark of their own either).
 */
export function badgeText(node: TreeNode): string | null {
  if (node.kind === "file") return node.state === "own" ? null : node.state;
  const c = node.counts;
  if (changed(c) === 0) return c.default > 0 ? "default" : null;
  const parts: string[] = [];
  if (c.modified > 0) parts.push(`${c.modified} modified`);
  if (c.deleted > 0) parts.push(`${c.deleted} deleted`);
  return parts.length === 0 ? null : parts.join(", ");
}

/** The row's whole name for assistive technology: what it shows, in words. */
export function rowLabel(node: TreeNode, nowMs: number, timeZone: string): string {
  const mark = badgeText(node);
  const marked = mark === null ? "" : `, ${mark}`;
  if (node.kind === "folder") return `${node.name}, folder${marked}`;
  const when = dateText(node.modifiedMs, nowMs, timeZone);
  return `${node.name}${marked}, ${sizeText(node.size)}${when === "" ? "" : `, changed ${when}`}`;
}

/**
 * The open folders and the selection after a new listing: folders still
 * there stay open; the selection stays where it still exists, or moves to
 * the nearest folder above it that does, or goes.
 */
export function keepState(
  root: FolderNode,
  open: ReadonlySet<string>,
  selected: string | null,
): { readonly open: Set<string>; readonly selected: string | null } {
  const kept = new Set([...open].filter((k) => findNode(root, k)?.kind === "folder"));
  let at = selected;
  while (at !== null && at !== "" && findNode(root, at) === null) {
    const cut = at.lastIndexOf("\\");
    at = cut < 0 ? null : at.slice(0, cut);
  }
  return { open: kept, selected: at === "" ? null : at };
}

/**
 * The row that takes the keyboard (the tree's one stop in the Tab order):
 * the selected one when it is shown, otherwise the first.
 */
export function focusRow(rows: readonly Row[], selected: string | null): string | null {
  if (selected !== null && rows.some((r) => r.node.key === selected)) return selected;
  return rows[0]?.node.key ?? null;
}
