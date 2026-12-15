// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The file dialog MUSHclient's Browse buttons open, drawn as a modal dialog
// in the words of Windows' own file dialog: the title MUSHclient gives it,
// the player's files as a tree (the file browser's tree and keys), "File
// name:", "Files of type:" with MUSHclient's list, and Open (Save for a save
// dialog) and Cancel. The rules are in filechooser.ts.

import type { BrowseSpec } from "./configfields.ts";
import type { PageCore } from "./core.ts";
import { button, el, icon } from "./dom-kit.ts";
import { chooserTree, chosenPath, folderOf, startAt } from "./filechooser.ts";
import type { FolderNode, Row } from "./filetree.ts";
import {
  buildTree,
  childrenOf,
  findNode,
  focusRow,
  listedFiles,
  refusalText,
  treeKey,
  visibleRows,
} from "./filetree.ts";
import { replyProblem } from "./requests.ts";

let opened = 0;

/**
 * Opens the dialog and settles with the full path chosen, or null when the
 * player cancelled (Cancel, Escape, or the list could not be read and was
 * closed).
 */
export async function chooseFile(
  core: PageCore,
  spec: BrowseSpec,
  current: string,
): Promise<string | null> {
  const n = ++opened;
  const box = el("dialog", "config-dialog file-chooser");
  const heading = el("h2", "", spec.title);
  heading.id = `file-chooser-${n}`;
  box.setAttribute("aria-labelledby", heading.id);
  const tree = el("ul", "file-tree file-chooser-tree");
  tree.setAttribute("role", "tree");
  tree.setAttribute("aria-labelledby", heading.id);
  const problem = el("p", "problem file-chooser-problem");
  problem.hidden = true;
  const name = el("input", "file-chooser-name");
  name.type = "text";
  name.spellcheck = false;
  name.id = `file-chooser-name-${n}`;
  const nameLabel = el(
    "label",
    "config-label",
    el("span", "config-label-text", "File name:"),
    name,
  );
  const type = el("select", "file-chooser-type");
  spec.filters.forEach((f, i) => {
    const o = el("option", "", f.label);
    o.value = String(i);
    type.append(o);
  });
  const typeLabel = el(
    "label",
    "config-label",
    el("span", "config-label-text", "Files of type:"),
    type,
  );
  const ok = el("button", "file-chooser-ok", spec.save ? "Save" : "Open");
  ok.type = "submit";
  const cancel = button("Cancel", "file-chooser-cancel", () => box.close());
  const form = el(
    "form",
    "config-form",
    tree,
    problem,
    el("div", "config-row", nameLabel),
    el("div", "config-row", typeLabel),
    el("div", "form-buttons", ok, cancel),
  );
  form.method = "dialog";
  box.append(heading, form);

  let all: FolderNode = buildTree([]);
  let files: ReturnType<typeof listedFiles> = [];
  let root: FolderNode = all;
  let open = new Set<string>();
  let selected: string | null = null;
  let rows: Row[] = [];
  let chosen: string | null = null;

  const path = (): string | null =>
    chosenPath(
      all,
      folderOf(selected === null ? null : findNode(root, selected)),
      name.value,
      spec.save,
      spec.defaultExtension,
    );
  const updateOk = (): void => {
    ok.disabled = path() === null;
  };

  const draw = (focus: boolean): void => {
    rows = visibleRows(root, open);
    const stop = focusRow(rows, selected);
    const items = (folder: FolderNode, level: number): HTMLElement[] => {
      const kids = childrenOf(folder);
      return kids.map((node, i) => {
        const item = el("li", `file-item ${node.kind}`);
        item.setAttribute("role", "treeitem");
        item.setAttribute("aria-level", String(level));
        item.setAttribute("aria-setsize", String(kids.length));
        item.setAttribute("aria-posinset", String(i + 1));
        item.setAttribute("aria-selected", String(node.key === selected));
        item.dataset["key"] = node.key;
        item.tabIndex = node.key === stop ? 0 : -1;
        const line = el("div", "file-line");
        line.style.paddingInlineStart = `${(level - 1) * 1.25 + 0.25}em`;
        const twisty = el("span", "file-twisty");
        twisty.setAttribute("aria-hidden", "true");
        if (node.kind === "folder") {
          const isOpen = open.has(node.key);
          item.setAttribute("aria-expanded", String(isOpen));
          twisty.textContent = isOpen ? "▾" : "▸";
          line.append(twisty, icon("folder-open"), el("span", "file-name", node.name));
          item.append(line);
          if (isOpen) {
            const group = el("ul", "file-group", ...items(node, level + 1));
            group.setAttribute("role", "group");
            item.append(group);
          }
        } else {
          line.append(twisty, icon("file-text"), el("span", "file-name", node.name));
          item.append(line);
        }
        return item;
      });
    };
    tree.replaceChildren(...items(root, 1));
    if (focus && stop !== null) {
      const item = tree.querySelector<HTMLElement>(`[data-key="${CSS.escape(stop)}"]`);
      item?.focus();
      item?.scrollIntoView({ block: "nearest" });
    }
    updateOk();
  };

  /** Selects a row; a file's name goes into "File name:", as Windows' dialog does. */
  const select = (key: string, toggle: boolean): void => {
    selected = key;
    const node = findNode(root, key);
    if (node?.kind === "folder" && toggle) {
      if (open.has(key)) open.delete(key);
      else open.add(key);
    }
    if (node?.kind === "file") name.value = node.name;
    draw(true);
  };

  const filterNow = () => spec.filters[Number(type.value)] ?? spec.filters[0]!;
  const rebuild = (): void => {
    root = chooserTree(files, filterNow());
    open = new Set([...open].filter((k) => findNode(root, k)?.kind === "folder"));
    if (selected !== null && findNode(root, selected) === null) selected = null;
    draw(false);
  };

  tree.addEventListener("click", (e) => {
    const item =
      e.target instanceof Element ? e.target.closest<HTMLElement>("[role=treeitem]") : null;
    const key = item?.dataset["key"];
    if (key !== undefined) select(key, true);
  });
  tree.addEventListener("dblclick", (e) => {
    const item =
      e.target instanceof Element ? e.target.closest<HTMLElement>("[role=treeitem]") : null;
    const key = item?.dataset["key"];
    if (key !== undefined && findNode(root, key)?.kind === "file") form.requestSubmit();
  });
  tree.addEventListener("keydown", (e) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const move = treeKey(rows, focusRow(rows, selected), e.key);
    if (move === null) return;
    e.preventDefault();
    e.stopPropagation();
    select(move.focus, move.toggle);
  });
  name.addEventListener("input", updateOk);
  type.addEventListener("change", rebuild);
  form.addEventListener("submit", (e) => {
    const p = path();
    if (p === null) {
      e.preventDefault();
      return;
    }
    chosen = p;
  });
  // Escape and Enter inside belong to the dialog, not the panel behind it.
  box.addEventListener("keydown", (e) => {
    if (e.key === "Escape") e.stopPropagation();
  });

  const closed = new Promise<string | null>((resolve) => {
    box.addEventListener("close", () => {
      box.remove();
      resolve(chosen);
    });
  });
  document.body.append(box);
  box.showModal();
  heading.tabIndex = -1;
  heading.focus();
  const reply = await core.requests.request<"listFiles">({ op: "listFiles" });
  if (!box.open) return closed;
  if (reply.outcome !== "ok") {
    problem.textContent = refusalText("The list of files could not be read", replyProblem(reply));
    problem.hidden = false;
    ok.disabled = true;
    cancel.focus();
  } else {
    files = listedFiles(reply.result.files);
    all = buildTree(files.filter((f) => f.state !== "deleted"));
    root = chooserTree(files, filterNow());
    const start = startAt(root, current);
    open = start.open;
    selected = start.selected;
    name.value = start.name;
    draw(true);
    if (selected === null) name.focus();
  }
  return closed;
}
