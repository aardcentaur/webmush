// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The file browser: a panel beside the output (which narrows, as for the
// World panel) showing every file this browser keeps for the client, those
// that came with the client (as they came, modified, or deleted) and the
// player's own, as a folder tree. A file can be downloaded, deleted after a
// question, a modified or deleted file's default restored (a modified one
// after a question), files imported into a folder (the import's plan shows
// where each goes and what it would replace first), and everything the
// player wrote downloaded as one zip. When the engine holds a delete or a
// restore back, the line under the buttons says why. The rules are in
// filetree.ts.
//
// The tree follows the ARIA tree pattern with one Tab stop. A folder's rows
// are made only when it opens, so a store of thousands of files draws only
// what is open.

import type { PageCore } from "./core.ts";
import { button, el, icon } from "./dom-kit.ts";
import { DomFiles, downloadBytes } from "./dom-files.ts";
import { MessageLine } from "./dom-message.ts";
import { downloadName } from "./files.ts";
import type { Actions, FileNode, FolderNode, Row, TreeNode } from "./filetree.ts";
import {
  actionsFor,
  badgeText,
  buildTree,
  childrenOf,
  dateText,
  deleteQuestion,
  findNode,
  focusRow,
  folderWords,
  hideDefaults,
  importFolder,
  keepState,
  listedFiles,
  lockLine,
  refusalText,
  restoreQuestion,
  rowLabel,
  sizeText,
  treeKey,
  visibleRows,
} from "./filetree.ts";
import { replyDetail, replyProblem } from "./requests.ts";
import { formatBytes, storageLine } from "./space.ts";
import { decodeBytes, encodeText } from "./text.ts";

export interface FileBrowserOptions {
  /** The panel closed by the player: the input line takes the focus back. */
  readonly closed: () => void;
  /** The panel is opening: whatever shares its place beside the output closes. */
  readonly opening: () => void;
}

export class DomFileBrowser {
  readonly element = el("aside", "file-browser");
  readonly #core: PageCore;
  readonly #options: FileBrowserOptions;
  readonly #heading = el("h2", "", "Files");
  readonly #hideDefaults = el("input", "file-hide-defaults");
  readonly #download: HTMLButtonElement;
  readonly #delete: HTMLButtonElement;
  readonly #restore: HTMLButtonElement;
  readonly #importHere: HTMLButtonElement;
  readonly #everything: HTMLButtonElement;
  readonly #refresh: HTMLButtonElement;
  readonly #confirm = el("div", "confirm-delete file-confirm");
  /** Why the selected file's Delete… or Restore default… is held back; empty otherwise. */
  readonly #lock = el("p", "file-lock");
  readonly #message = new MessageLine("file-message");
  readonly #status = el("p", "note file-status");
  readonly #tree = el("ul", "file-tree");
  /** The storage line, as the Options page shows it, at the panel's bottom. */
  readonly #storage = el("p", "note file-storage");
  readonly #files: DomFiles;
  /** The whole tree as last listed; null before the first listing. */
  #root: FolderNode | null = null;
  #open = new Set<string>();
  #selected: string | null = null;
  #rows: Row[] = [];
  readonly #rowElements = new Map<string, HTMLElement>();
  /** Counts listings, so that only the newest one's answer is drawn. */
  #listing = 0;

  constructor(core: PageCore, options: FileBrowserOptions) {
    this.#core = core;
    this.#options = options;
    this.element.hidden = true;
    this.#heading.id = "file-browser-heading";
    this.#heading.tabIndex = -1;
    this.element.setAttribute("aria-labelledby", this.#heading.id);
    this.#files = new DomFiles(
      core,
      (text, tone, detail) => this.#message.say(text, tone, detail),
      () => void this.#afterChange(),
      () => encodeText(importFolder(this.#selectedNode()), "windows-1252"),
    );
    this.#download = button("Download", "file-download", () => void this.#downloadSelected());
    this.#delete = button("Delete…", "file-delete", () => this.#askDelete());
    this.#restore = button("Restore default…", "file-restore", () => this.#askRestore());
    this.#importHere = button("Import here…", "file-import", () => this.#files.pick());
    this.#everything = button(
      "Download everything",
      "file-everything",
      () => void this.#files.downloadEverything(),
    );
    this.#everything.title = "Saves every file you or a script wrote as one zip.";
    this.#refresh = button("Refresh", "file-refresh", () => void this.refresh());
    this.#hideDefaults.type = "checkbox";
    this.#hideDefaults.id = "file-hide-defaults";
    this.#hideDefaults.addEventListener("change", () => this.#draw());
    const hideLabel = el(
      "label",
      "file-hide-defaults-label",
      this.#hideDefaults,
      "Hide unmodified default files",
    );
    hideLabel.htmlFor = this.#hideDefaults.id;
    this.#lock.id = "file-lock";
    this.#lock.setAttribute("role", "status");
    this.#confirm.hidden = true;
    this.#confirm.setAttribute("role", "alertdialog");
    this.#tree.setAttribute("role", "tree");
    this.#tree.setAttribute("aria-labelledby", this.#heading.id);
    this.#tree.addEventListener("click", (e) => this.#clicked(e));
    this.#tree.addEventListener("keydown", (e) => this.#key(e));
    this.element.append(
      el(
        "header",
        "file-browser-head",
        this.#heading,
        button("Close", "file-browser-close", () => this.close()),
      ),
      el(
        "div",
        "file-browser-body",
        el(
          "p",
          "note",
          "The files this browser keeps for the client. Those that came with the client are " +
            "marked “default”, “modified” once you or a script wrote them, or “deleted”; files " +
            "without a mark are yours.",
        ),
        hideLabel,
        el(
          "div",
          "file-actions",
          this.#download,
          this.#delete,
          this.#restore,
          this.#importHere,
          this.#everything,
          this.#refresh,
          this.#files.input,
        ),
        this.#lock,
        this.#confirm,
        this.#message.element,
        this.#files.section,
        this.#status,
        this.#tree,
      ),
      this.#storage,
    );
    this.element.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        e.preventDefault();
        this.close();
      }
    });
    this.#updateActions();
  }

  get isOpen(): boolean {
    return !this.element.hidden;
  }

  /**
   * Opens the panel and lists the files again. The focus goes to the tree
   * once listed, or with `"everything"` to "Download everything" at once.
   */
  async open(focus: "tree" | "everything" = "tree"): Promise<void> {
    this.#options.opening();
    this.element.hidden = false;
    if (focus === "everything") this.#everything.focus();
    else this.#heading.focus();
    void this.#readStorage();
    await this.refresh();
    // The player may have moved on while the list was read: the focus is moved only from the heading.
    if (focus === "tree" && document.activeElement === this.#heading) this.#focusTree();
  }

  /** Closes the panel; `giveBack` false when another panel takes its place and the focus. */
  close(giveBack = true): void {
    if (this.element.hidden) return;
    this.element.hidden = true;
    this.#closeConfirm();
    if (giveBack) this.#options.closed();
  }

  /** Lists the files again, keeping open folders open and the selection where it still exists. */
  async refresh(): Promise<void> {
    const n = ++this.#listing;
    if (this.#core.view.phase !== "ready") {
      this.#root = null;
      this.#draw();
      this.#status.textContent = "The files are not ready yet. Try Refresh in a moment.";
      return;
    }
    if (this.#root === null) this.#status.textContent = "Reading the list of files…";
    // Deleted default files are listed too, so that they can be restored.
    const reply = await this.#core.requests.request<"listFiles">({
      op: "listFiles",
      deleted: true,
    });
    if (n !== this.#listing) return;
    if (reply.outcome !== "ok") {
      this.#message.say(
        `The list of files could not be read: ${replyProblem(reply)}.`,
        "problem",
        replyDetail(reply),
      );
      if (this.#root === null) this.#status.textContent = "No list of files to show.";
      return;
    }
    const root = buildTree(listedFiles(reply.result.files));
    const kept = keepState(root, this.#open, this.#selected);
    this.#root = root;
    this.#open = kept.open;
    this.#selected = kept.selected;
    this.#draw();
  }

  /** The tree as shown: the whole tree, or without the unmodified default files. */
  #shown(): FolderNode | null {
    if (this.#root === null) return null;
    return this.#hideDefaults.checked ? hideDefaults(this.#root) : this.#root;
  }

  #selectedNode(): TreeNode | null {
    const shown = this.#shown();
    return shown === null || this.#selected === null ? null : findNode(shown, this.#selected);
  }

  /** Draws the tree from the open folders, keeping the focus on the tree if it was there. */
  #draw(): void {
    const hadFocus = this.#tree.contains(document.activeElement);
    const shown = this.#shown();
    this.#rowElements.clear();
    if (shown === null) {
      this.#rows = [];
      this.#tree.replaceChildren();
      this.#tree.hidden = true;
      this.#updateActions();
      return;
    }
    if (this.#selected !== null && findNode(shown, this.#selected) === null) {
      // Narrowed away: the selection moves to the nearest folder still shown.
      this.#selected = keepState(shown, new Set(), this.#selected).selected;
    }
    this.#rows = visibleRows(shown, this.#open);
    const now = Date.now();
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    this.#tree.replaceChildren(...this.#items(shown, 1, now, zone));
    this.#tree.hidden = this.#rows.length === 0;
    this.#status.textContent =
      this.#rows.length > 0
        ? ""
        : this.#hideDefaults.checked
          ? "No file has been written, deleted or added since the client's files came."
          : "This browser keeps no files for the client yet.";
    this.#syncSelection();
    if (hadFocus) this.#focusTree();
  }

  /** The rows of a folder's children, each open folder's own rows inside it. */
  #items(folder: FolderNode, level: number, now: number, zone: string): HTMLElement[] {
    const kids = childrenOf(folder);
    return kids.map((node, i) => {
      const deleted = node.kind === "file" && node.state === "deleted";
      const item = el("li", `file-item ${node.kind}${deleted ? " deleted" : ""}`);
      item.setAttribute("role", "treeitem");
      item.setAttribute("aria-level", String(level));
      item.setAttribute("aria-setsize", String(kids.length));
      item.setAttribute("aria-posinset", String(i + 1));
      item.setAttribute("aria-label", rowLabel(node, now, zone));
      item.dataset["key"] = node.key;
      item.tabIndex = -1;
      const line = el("div", "file-line");
      line.style.paddingInlineStart = `${(level - 1) * 1.25 + 0.25}em`;
      const badge = badgeText(node);
      const mark =
        badge === null
          ? []
          : [el("span", node.kind === "file" ? `file-badge ${node.state}` : "file-badge", badge)];
      if (node.kind === "folder") {
        const open = this.#open.has(node.key);
        item.setAttribute("aria-expanded", String(open));
        const twisty = el("span", "file-twisty", open ? "▾" : "▸");
        twisty.setAttribute("aria-hidden", "true");
        line.append(twisty, icon("folder-open"), el("span", "file-name", node.name), ...mark);
        item.append(line);
        if (open) {
          const group = el("ul", "file-group", ...this.#items(node, level + 1, now, zone));
          group.setAttribute("role", "group");
          item.append(group);
        }
      } else {
        const spacer = el("span", "file-twisty");
        spacer.setAttribute("aria-hidden", "true");
        line.append(
          spacer,
          icon("file-text"),
          el("span", "file-name", node.name),
          ...mark,
          el("span", "file-size", sizeText(node.size)),
          el("span", "file-date", dateText(node.modifiedMs, now, zone)),
        );
        item.append(line);
      }
      this.#rowElements.set(node.key, item);
      return item;
    });
  }

  /** Marks the selected row and gives the tree's one Tab stop to it (or the first row). */
  #syncSelection(): void {
    const stop = focusRow(this.#rows, this.#selected);
    for (const [key, item] of this.#rowElements) {
      item.setAttribute("aria-selected", String(key === this.#selected));
      item.tabIndex = key === stop ? 0 : -1;
    }
    this.#updateActions();
  }

  #focusTree(): void {
    const stop = focusRow(this.#rows, this.#selected);
    const item = stop === null ? undefined : this.#rowElements.get(stop);
    if (item === undefined) return;
    item.focus();
    item.scrollIntoView({ block: "nearest" });
  }

  /** Selects a row and puts the keyboard on it. */
  #select(key: string): void {
    this.#selected = key;
    this.#syncSelection();
    this.#focusTree();
  }

  #toggle(key: string): void {
    if (this.#open.has(key)) this.#open.delete(key);
    else this.#open.add(key);
    this.#selected = key;
    this.#draw();
    this.#focusTree();
  }

  #clicked(e: MouseEvent): void {
    const item =
      e.target instanceof Element ? e.target.closest<HTMLElement>("[role=treeitem]") : null;
    const key = item?.dataset["key"];
    if (key === undefined) return;
    const row = this.#rows.find((r) => r.node.key === key);
    if (row === undefined) return;
    if (row.node.kind === "folder") this.#toggle(key);
    else this.#select(key);
  }

  #key(e: KeyboardEvent): void {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const current = focusRow(this.#rows, this.#selected);
    const move = treeKey(this.#rows, current, e.key);
    if (move === null) return;
    // The key is the tree's: opening a folder draws its rows again, taking the
    // row the key came from out of the page, where the page's own handlers
    // would no longer see that it came from this panel.
    e.preventDefault();
    e.stopPropagation();
    if (move.toggle) this.#toggle(move.focus);
    else this.#select(move.focus);
  }

  #updateActions(): void {
    const sel = this.#selectedNode();
    const a = actionsFor(sel);
    const ready = this.#root !== null;
    const set = (b: HTMLButtonElement, enabled: boolean, why: string): void => {
      b.disabled = !enabled;
      if (enabled || why === "") b.removeAttribute("title");
      else b.title = why;
    };
    set(this.#download, ready && a.download.enabled, ready ? a.download.why : "No list yet.");
    set(this.#delete, ready && a.delete.enabled, ready ? a.delete.why : "No list yet.");
    set(this.#restore, ready && a.restore.enabled, ready ? a.restore.why : "No list yet.");
    // A lock's reason is said on the line under the buttons, not in a tooltip,
    // which a disabled button does not reliably show; the line describes the
    // button it holds back.
    const lock = ready ? lockLine(a) : { text: "", delete: false, restore: false };
    if (this.#lock.textContent !== lock.text) this.#lock.textContent = lock.text;
    const describe = (b: HTMLButtonElement, on: boolean): void => {
      if (on) {
        b.setAttribute("aria-describedby", this.#lock.id);
        b.removeAttribute("title");
      } else b.removeAttribute("aria-describedby");
    };
    describe(this.#delete, lock.delete);
    describe(this.#restore, lock.restore);
    this.#importHere.disabled = !ready;
    this.#importHere.title = ready
      ? `Imports files into ${folderWords(importFolder(sel))}; you see where each goes first.`
      : "No list yet.";
  }

  async #downloadSelected(): Promise<void> {
    const node = this.#selectedNode();
    if (node === null || node.kind !== "file") return;
    this.#message.say(`Preparing “${node.path}” for download…`, "working");
    const reply = await this.#core.requests.request<"exportFile">({
      op: "exportFile",
      path: encodeText(node.path, "windows-1252"),
    });
    if (reply.outcome !== "ok") {
      this.#message.say(
        `“${node.path}” could not be downloaded: ${replyProblem(reply)}.`,
        "problem",
        replyDetail(reply),
      );
      return;
    }
    const name = downloadName(decodeBytes(reply.result.name, "windows-1252"), node.name);
    downloadBytes(name, reply.result.data, "application/octet-stream");
    this.#message.say(
      `Downloaded “${node.path}” as ${name} (${formatBytes(reply.result.data.length)}).`,
    );
  }

  #closeConfirm(): void {
    this.#confirm.hidden = true;
    this.#confirm.replaceChildren();
  }

  /**
   * Shows a question inline above the message line; the safe answer has the
   * focus, and Escape gives the same answer without closing the panel.
   */
  #ask(question: string, yes: HTMLButtonElement, safe: string, safeClass: string): void {
    this.#message.say("");
    const keep = button(safe, safeClass, () => {
      this.#closeConfirm();
      this.#focusTree();
    });
    this.#confirm.replaceChildren(el("p", "", question), el("div", "form-buttons", yes, keep));
    this.#confirm.onkeydown = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        this.#closeConfirm();
        this.#focusTree();
      }
    };
    this.#confirm.hidden = false;
    keep.focus();
  }

  /** The selected file, when an action on it is allowed now. */
  #selectedFile(allowed: (a: Actions) => boolean): FileNode | null {
    const node = this.#selectedNode();
    if (node === null || node.kind !== "file" || !allowed(actionsFor(node))) return null;
    return node;
  }

  /** Asks before deleting the selected file, in words that depend on how it stands. */
  #askDelete(): void {
    const node = this.#selectedFile((a) => a.delete.enabled);
    if (node === null) return;
    const yes = button(`Delete “${node.name}”`, "file-delete-yes", () => {
      this.#closeConfirm();
      void this.#change("delete", node.path);
    });
    this.#ask(deleteQuestion(node), yes, "Keep it", "file-keep");
  }

  /**
   * Restores the selected file's default: a deleted file's at once (nothing
   * of the player's is lost), a modified file's after a question.
   */
  #askRestore(): void {
    const node = this.#selectedFile((a) => a.restore.enabled);
    if (node === null) return;
    if (node.state === "deleted") {
      this.#closeConfirm();
      void this.#change("restore", node.path);
      return;
    }
    const yes = button("Restore default", "file-restore-yes", () => {
      this.#closeConfirm();
      void this.#change("restore", node.path);
    });
    this.#ask(restoreQuestion(node), yes, "Keep mine", "file-keep-mine");
  }

  /**
   * Deletes a file or restores its default, then lists the files again with
   * the selection kept on that path (a deleted default file is still
   * listed), and puts the keyboard back on the tree.
   */
  async #change(what: "delete" | "restore", path: string): Promise<void> {
    const del = what === "delete";
    this.#message.say(del ? `Deleting “${path}”…` : `Restoring the default “${path}”…`, "working");
    const bytes = encodeText(path, "windows-1252");
    const reply = del
      ? await this.#core.requests.request<"deleteFile">({ op: "deleteFile", path: bytes })
      : await this.#core.requests.request<"restoreDefault">({ op: "restoreDefault", path: bytes });
    if (reply.outcome !== "ok") {
      this.#message.say(
        refusalText(`“${path}” was not ${del ? "deleted" : "restored"}`, replyProblem(reply)),
        "problem",
        replyDetail(reply),
      );
      this.#focusTree();
      return;
    }
    // The tree shows the file deleted or restored.
    this.#message.clear();
    await this.#afterChange();
    this.#focusTree();
  }

  /** The storage line read again: when the panel opens, and after an import, a delete or a restore. */
  async #readStorage(): Promise<void> {
    if (this.#core.view.phase !== "ready") {
      this.#storage.textContent = "";
      return;
    }
    const u = await this.#core.requests.request<"storageUsage">({ op: "storageUsage" });
    this.#storage.textContent = storageLine(
      u.outcome === "ok" ? { ok: u.result } : { problem: replyProblem(u) },
    );
  }

  /**
   * After an import, a delete or a restore: the list again, the storage
   * line, and the worlds, which may have changed.
   */
  async #afterChange(): Promise<void> {
    void this.#readStorage();
    await this.refresh();
    await this.#core.refreshClientWorld();
    await this.#core.refreshWorlds();
  }
}
