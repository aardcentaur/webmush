// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The file dialog MUSHclient's Browse buttons open, as rules: the player's
// files as the file browser's tree (folders first, sorted without regard to
// case; deleted files left out), narrowed to the chosen file type with the
// folders leading to such files; where the dialog starts (the field's file,
// its folders open); the name in "File name:" when a file is chosen; and the
// path the field is given, which MUSHclient takes from the dialog whole
// (`GetPathName`), so here it is the full path under the store's install
// folder. An open dialog takes only a file that is there; a save dialog
// takes a new name in the chosen folder, given the dialog's extension when
// it has none, as Windows' save dialog does.

import type { FileFilter } from "./configfields.ts";
import type { FolderNode, ListedFile, TreeNode } from "./filetree.ts";
import { buildTree, findNode } from "./filetree.ts";
import { insideInstall, INSTALL_FOLDER } from "./installpath.ts";

/** Whether a file's name has one of the filter's extensions (any name, for every file). */
export function filterKeeps(filter: FileFilter, name: string): boolean {
  if (filter.extensions === null) return true;
  const dot = name.lastIndexOf(".");
  const ext = dot < 0 ? "" : name.slice(dot + 1).toLowerCase();
  return filter.extensions.some((e) => e.toLowerCase() === ext);
}

/** A folder narrowed to the files the filter keeps and the folders leading to them. */
function narrow(folder: FolderNode, filter: FileFilter): FolderNode {
  const folders = folder.folders
    .map((f) => narrow(f, filter))
    .filter((f) => f.files.length > 0 || f.folders.length > 0);
  return { ...folder, folders, files: folder.files.filter((f) => filterKeeps(filter, f.name)) };
}

/** The chooser's tree: the player's files that are there, of the chosen type. */
export function chooserTree(files: readonly ListedFile[], filter: FileFilter): FolderNode {
  return narrow(buildTree(files.filter((f) => f.state !== "deleted")), filter);
}

/** The folder a node stands for: itself, or the folder holding a file ("" for the install folder). */
export function folderOf(node: TreeNode | null): string {
  if (node === null) return "";
  if (node.kind === "folder") return node.path;
  const at = node.path.lastIndexOf("\\");
  return at < 0 ? "" : node.path.slice(0, at);
}

/**
 * Where the dialog starts, from the field's value: the file it names (or,
 * when that is not listed, its folder) selected, with the folders above it
 * open; nothing selected for a path outside the install folder or none.
 */
export function startAt(
  root: FolderNode,
  current: string,
): { readonly selected: string | null; readonly open: Set<string>; readonly name: string } {
  const open = new Set<string>();
  const rel = insideInstall(current.trim());
  if (rel === null) return { selected: null, open, name: "" };
  const parts = rel.split("\\").filter((p) => p !== "");
  const name = parts[parts.length - 1] ?? "";
  let at: string | null = null;
  let path = "";
  for (const part of parts.slice(0, -1)) {
    path = path === "" ? part : `${path}\\${part}`;
    const node = findNode(root, path.toLowerCase());
    if (node === null || node.kind !== "folder") break;
    open.add(node.key);
    at = node.key;
  }
  const file = findNode(root, rel.toLowerCase());
  return { selected: file !== null && file.kind === "file" ? file.key : at, open, name };
}

/** A name Windows takes for a file: not blank, and none of its forbidden characters. */
const goodName = (name: string): boolean =>
  name.trim() !== "" &&
  !/[\\/:*?"<>|]/.test(name) &&
  ![...name].some((c) => c.charCodeAt(0) < 32) &&
  !/[. ]$/.test(name);

/**
 * The full path the field is given for the name in "File name:" in the
 * chosen folder, or null when the dialog cannot take it: an open dialog
 * needs a file that is there (in `all`, every file whatever its type, as
 * Windows opens a typed name of any type); a save dialog a good name, given
 * `defaultExtension` when it has none.
 */
export function chosenPath(
  all: FolderNode,
  folder: string,
  name: string,
  save: boolean,
  defaultExtension: string,
): string | null {
  const n = name.trim();
  if (!goodName(n)) return null;
  const withExt =
    save && !n.includes(".") && defaultExtension !== "" ? `${n}.${defaultExtension}` : n;
  const rel = folder === "" ? withExt : `${folder}\\${withExt}`;
  if (!save) {
    const file = findNode(all, rel.toLowerCase());
    if (file === null || file.kind !== "file") return null;
    return `${INSTALL_FOLDER}${file.path}`;
  }
  return `${INSTALL_FOLDER}${rel}`;
}
