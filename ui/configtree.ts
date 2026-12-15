// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The World panel's navigation as rules without the DOM: MUSHclient's tree
// of configuration pages (its four groups and their pages in its order),
// then Plugins, then the page of options MUSHclient's tree has no page for.
// Pages not built yet are rows that cannot be opened, with their reason;
// pages left out of this client are not rows at all. The keys follow the
// ARIA tree pattern the file browser's tree follows.

import type { CommandId } from "./commands.ts";
import type { PanelPage } from "./commandrun.ts";
import { CONFIG_TREE, TREE_END } from "./configpages.ts";

/** The last row's name: the World panel's own page of options. */
export const OPTIONS_PAGE_NAME = "Options";

export interface TreeRow {
  /** Unique in the tree: `group:<name>`, `page:<page>`, or `soon:<name>` for a page not built. */
  readonly key: string;
  readonly kind: "group" | "page";
  readonly name: string;
  /** 1 at the top. */
  readonly level: number;
  /** The key of the group holding it; null at the top. */
  readonly parent: string | null;
  /** A group: whether it is open. A page: null. */
  readonly expanded: boolean | null;
  /** The page it opens; null for a group and for a page not built. */
  readonly page: PanelPage | null;
  /** A page not built yet: shown, never opened. */
  readonly disabled: boolean;
  /** Why it cannot be opened; null when it can. */
  readonly reason: string | null;
  /** The menu command that opens the same page; null for a group and the options page. */
  readonly command: CommandId | null;
  readonly setSize: number;
  /** From 1. */
  readonly position: number;
}

/** A page's row key. */
export const pageKey = (page: PanelPage): string => `page:${page}`;

/** A group's row key. */
export const groupKey = (name: string): string => `group:${name}`;

interface Entry {
  readonly kind: "group" | "page";
  readonly name: string;
  readonly page: PanelPage | null;
  readonly reason: string | null;
  readonly command: CommandId | null;
  readonly children: readonly Entry[];
}

function pageEntry(p: (typeof TREE_END)[number]): Entry | null {
  if (p.status === "absent") return null;
  const page =
    p.status === "built" ? (p.page ?? null) : p.status === "existing" ? (p.section ?? null) : null;
  return {
    kind: "page",
    name: p.name,
    page,
    reason: p.status === "notBuilt" ? (p.reason ?? "Not built yet.") : null,
    command: p.command,
    children: [],
  };
}

const ENTRIES: readonly Entry[] = [
  ...CONFIG_TREE.map(
    (g): Entry => ({
      kind: "group",
      name: g.name,
      page: null,
      reason: null,
      command: null,
      children: g.pages.map(pageEntry).filter((e): e is Entry => e !== null),
    }),
  ),
  ...TREE_END.map(pageEntry).filter((e): e is Entry => e !== null),
  {
    kind: "page",
    name: OPTIONS_PAGE_NAME,
    page: "options",
    reason: null,
    command: null,
    children: [],
  },
];

const keyOf = (e: Entry): string =>
  e.kind === "group" ? groupKey(e.name) : e.page === null ? `soon:${e.name}` : pageKey(e.page);

/**
 * The rows shown, top to bottom: every group (open unless its key is in
 * `collapsed`) with its pages while open, then the pages after the tree.
 */
export function treeRows(collapsed: ReadonlySet<string>): TreeRow[] {
  const out: TreeRow[] = [];
  const walk = (entries: readonly Entry[], level: number, parent: string | null): void => {
    entries.forEach((e, i) => {
      const key = keyOf(e);
      const expanded = e.kind === "group" ? !collapsed.has(key) : null;
      out.push({
        key,
        kind: e.kind,
        name: e.name,
        level,
        parent,
        expanded,
        page: e.page,
        disabled: e.kind === "page" && e.page === null,
        reason: e.reason,
        command: e.command,
        setSize: entries.length,
        position: i + 1,
      });
      if (expanded === true) walk(e.children, level + 1, key);
    });
  };
  walk(ENTRIES, 1, null);
  return out;
}

/** The key of the group holding a page, or null for a page at the top. */
export function groupOfPage(page: PanelPage): string | null {
  for (const e of ENTRIES) {
    if (e.children.some((c) => c.page === page)) return keyOf(e);
  }
  return null;
}

/** The groups left closed once a page is shown: its own group is opened. */
export function openFor(collapsed: ReadonlySet<string>, page: PanelPage): Set<string> {
  const out = new Set(collapsed);
  const g = groupOfPage(page);
  if (g !== null) out.delete(g);
  return out;
}

/** A row's name for screen readers: its name, and "changed" while its page has unsaved edits. */
export function rowLabel(row: TreeRow, changed: boolean): string {
  return changed ? `${row.name}, changed` : row.name;
}

/** The mark after a row's name while its page has unsaved edits. */
export function rowMark(changed: boolean): string {
  return changed ? " *" : "";
}

/**
 * What a key does in the tree: the row to focus, and what happens there:
 * `move` only moves, `toggle` opens or closes a group, `open` shows a page.
 * Null for a key the tree leaves alone.
 *
 * Up and Down move one row, Home and End to the ends; Right opens a closed
 * group or moves into an open one; Left closes an open group or moves to the
 * group holding the row; Enter or Space opens or closes a group and shows a
 * page (a page not built yet does nothing).
 */
export function treeKey(
  rows: readonly TreeRow[],
  current: string | null,
  key: string,
): { readonly focus: string; readonly action: "move" | "toggle" | "open" } | null {
  const first = rows[0];
  const last = rows[rows.length - 1];
  if (first === undefined || last === undefined) return null;
  const move = (to: TreeRow | undefined) =>
    to === undefined ? null : { focus: to.key, action: "move" as const };
  if (key === "Home") return move(first);
  if (key === "End") return move(last);
  const i = current === null ? -1 : rows.findIndex((r) => r.key === current);
  const row = rows[i];
  if (row === undefined) {
    if (key === "ArrowDown" || key === "ArrowUp" || key === "ArrowRight") return move(first);
    return null;
  }
  const stay = { focus: row.key, action: "move" as const };
  switch (key) {
    case "ArrowDown":
      return move(rows[i + 1]) ?? stay;
    case "ArrowUp":
      return move(rows[i - 1]) ?? stay;
    case "ArrowRight":
      if (row.expanded === false) return { focus: row.key, action: "toggle" };
      if (row.expanded === true) {
        const next = rows[i + 1];
        return next !== undefined && next.parent === row.key ? move(next) : stay;
      }
      return stay;
    case "ArrowLeft":
      if (row.expanded === true) return { focus: row.key, action: "toggle" };
      return row.parent === null ? stay : { focus: row.parent, action: "move" };
    case "Enter":
    case " ":
      if (row.kind === "group") return { focus: row.key, action: "toggle" };
      return row.disabled ? stay : { focus: row.key, action: "open" };
    default:
      return null;
  }
}

/** The row holding the tree's one Tab stop: the given one when shown, else the first. */
export function stopRow(rows: readonly TreeRow[], wanted: string | null): string | null {
  if (wanted !== null && rows.some((r) => r.key === wanted)) return wanted;
  return rows[0]?.key ?? null;
}
