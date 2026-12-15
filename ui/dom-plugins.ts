// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The World panel's Plugins section, in the manner of MUSHclient's plugins
// dialog: the list (click a heading to sort), and for each plugin Enable or
// Disable, Reload, Remove and Show info. Add takes a plugin file already in
// the player's storage, or files from the player's machine (picked or
// dropped: a plugin, its Lua files, a zip of them, or a folder holding them,
// which keeps its folders), which are imported into the plugins folder and
// then installed. When a plugin does not load,
// the engine's reason is shown in full in a box the player can copy. The
// decisions are in plugins.ts.

import type { ImportResult } from "../protocol/requests.ts";
import type { PageCore } from "./core.ts";
import { button, copyBox, detailsBox, el, missingBox } from "./dom-kit.ts";
import { acceptDrops, pickerInput, unreadableList } from "./dom-picked.ts";
import type { Gathering, Unreadable } from "./picked.ts";
import { gatheringText, readGathered, tooManyText } from "./picked.ts";
import { formatBytes } from "./space.ts";
import { MISSING_HEADING } from "./missing.ts";
import { MessageLine } from "./dom-message.ts";
import { ImportPlan } from "./files.ts";
import type { NotLoadedRow, PluginOutcome, PluginRow, PluginSortKey } from "./plugins.ts";
import {
  changePlugin,
  coverageByOwner,
  coverageSummary,
  deleteStoredFile,
  failureReport,
  installPlugin,
  loadPlugins,
  otherFilesNote,
  PLUGIN_COLUMNS,
  pluginInfoLines,
  PLUGINS_FOLDER,
  pluginsToInstall,
  sortPlugins,
  storedPluginFiles,
} from "./plugins.ts";
import { sentence } from "./itemlists.ts";
import { replyDetail, replyProblem } from "./requests.ts";
import { decodeBytes, encodeText } from "./text.ts";
import { shownPath } from "./installpath.ts";

/** A plugin file in a list: relative to the install folder, its full path as the tooltip. */
function storedFile(file: string): HTMLElement {
  const span = el("span", "stored-file", shownPath(file));
  if (span.textContent !== file) span.title = file;
  return span;
}

const savedNote = (o: PluginOutcome & { ok: true }): string =>
  o.saved ? "" : " The world could not be saved, so this is not remembered yet (see the notices).";

export class DomPlugins {
  readonly element: HTMLElement;
  readonly #core: PageCore;
  readonly #table = el("table", "plugin-list");
  readonly #message = new MessageLine("plugin-message");
  /** Where a failure's reason, an import's plan, the storage list and plugin info appear. */
  readonly #work = el("div", "plugin-work");
  readonly #coverage = el("div", "plugin-coverage");
  readonly #input: HTMLInputElement;
  readonly #folderInput: HTMLInputElement;
  #rows: PluginRow[] = [];
  #notLoaded: NotLoadedRow[] = [];
  #worldWarnings: string | null = null;
  readonly #worldNote = el("div", "world-warnings");
  #sort: PluginSortKey = "name";
  #reverse = false;

  constructor(core: PageCore) {
    this.#core = core;
    const take = (g: Gathering<File>) => void this.addFiles(g);
    this.#input = pickerInput("plugin-input", false, ".xml,.lua,.zip,.txt", take);
    this.#folderInput = pickerInput("plugin-folder-input", true, "", take);
    this.element = el(
      "section",
      "plugins",
      el(
        "div",
        "item-tools",
        button("Add from your computer…", "plugin-add-file", () => this.#input.click()),
        button("Choose a folder…", "plugin-add-folder", () => this.#folderInput.click()),
        button("Add from storage…", "plugin-add-stored", () => void this.#showStored()),
        button("Refresh", "plugin-refresh", () => void this.refresh()),
        this.#input,
        this.#folderInput,
      ),
      el(
        "p",
        "drop-note",
        "You can also drop a plugin's folder, its files, or a zip of them, here. They go into " +
          "the plugins folder of your storage, and the plugin in them is installed.",
      ),
      this.#message.element,
      this.#work,
      el("div", "item-table-wrap", this.#table),
      this.#worldNote,
      this.#coverage,
    );
    acceptDrops(this.element, (g) => void this.addFiles(g));
  }

  /** The installed plugins' names by id, as last read. */
  get names(): ReadonlyMap<string, string> {
    return new Map(this.#rows.map((r) => [r.id, r.name]));
  }

  async refresh(): Promise<void> {
    const loaded = await loadPlugins(this.#core.requests, this.#core.view.encoding);
    if ("problem" in loaded) {
      this.#rows = [];
      this.#notLoaded = [];
      this.#message.say(`The plugins could not be read. ${sentence(loaded.problem)}`, "problem");
    } else {
      this.#rows = loaded.rows;
      this.#notLoaded = loaded.notLoaded;
      this.#worldWarnings = loaded.worldWarnings;
    }
    this.#drawWorldWarnings();
    this.#draw();
    const cov = await this.#core.requests.request<"apiCoverage">({ op: "apiCoverage" });
    if (cov.outcome !== "ok") {
      this.#coverage.replaceChildren(
        el(
          "p",
          "note",
          `Which world functions are missing is not known. ${sentence(replyProblem(cov) ?? "")}`,
        ),
      );
      return;
    }
    const s = coverageSummary(cov.result.missing);
    if (s === null) {
      this.#coverage.replaceChildren();
      return;
    }
    const owners = coverageByOwner(cov.result.byOwner ?? [], this.#core.view.encoding);
    this.#coverage.replaceChildren(
      el("h3", "", "World functions WebMUSH does not have yet"),
      el("p", "", s.heading),
      ...owners.map((o) =>
        el(
          "div",
          "missing-owner",
          el("h4", "", o.title),
          el("ul", "missing-functions", ...o.names.map((n) => el("li", "", n))),
        ),
      ),
    );
  }

  #draw(): void {
    const head = el(
      "tr",
      "",
      ...PLUGIN_COLUMNS.map((c) => {
        const mark = this.#sort === c.key ? (this.#reverse ? " ▲" : " ▼") : "";
        return el(
          "th",
          "",
          button(`${c.title}${mark}`, "sort", () => {
            this.#reverse = this.#sort === c.key ? !this.#reverse : false;
            this.#sort = c.key;
            this.#draw();
          }),
        );
      }),
      el("th", "", ""),
    );
    const body = sortPlugins(this.#rows, this.#sort, this.#reverse).map((r) => {
      const cells = PLUGIN_COLUMNS.map((c) => {
        if (c.key === "enabled") return el("td", c.key, r.enabled ? "Yes" : "No");
        if (c.key !== "file") return el("td", c.key, r[c.key]);
        // The file relative to the install folder; its full path as the tooltip.
        const cell = el("td", c.key, r.shownFile);
        cell.title = r.file;
        return cell;
      });
      const actions = el(
        "td",
        "item-actions",
        button(
          r.enabled ? "Disable" : "Enable",
          "plugin-enable",
          () => void this.#change(r, r.enabled ? "disable" : "enable"),
        ),
        button("Reload", "plugin-reload", () => void this.#change(r, "reload")),
        button("Remove…", "plugin-remove", () => this.#askRemove(r)),
        button("Show info", "plugin-info", () => this.#showInfo(r)),
      );
      return el("tr", `plugin-row${r.enabled ? "" : " disabled"}`, ...cells, actions);
    });
    // The world's plugin files that did not load, after the loaded ones, with why.
    const failed = this.#notLoaded.map((f) =>
      el(
        "tr",
        "plugin-row not-loaded",
        el("td", "name", f.file.split("\\").pop() ?? f.file),
        el("td", "not-loaded-reason"),
        el(
          "td",
          "item-actions",
          button("Show why", "plugin-why", () =>
            this.#show(
              el("h3", "", `${f.shownFile} did not load`),
              copyBox("plugin-failure", f.report),
              ...missingBox(MISSING_HEADING, f.missing),
              this.#closeWork(),
            ),
          ),
          button("Try again", "plugin-retry", () => void this.#install(f.shownFile)),
        ),
      ),
    );
    for (const [i, row] of failed.entries()) {
      const cell = row.children[1] as HTMLTableCellElement;
      cell.colSpan = PLUGIN_COLUMNS.length - 1;
      cell.textContent = `Did not load: ${this.#notLoaded[i]?.reason ?? ""}`;
      const name = row.children[0] as HTMLTableCellElement;
      name.title = this.#notLoaded[i]?.file ?? "";
    }
    const n = this.#rows.length;
    const k = this.#notLoaded.length;
    this.#table.replaceChildren(
      el(
        "caption",
        "",
        (n === 0 ? "No plugins are installed." : `${n} plugin${n === 1 ? "" : "s"}`) +
          (k === 0 ? "" : `; ${k} of the world's plugin files did not load`),
      ),
      el("thead", "", head),
      el("tbody", "", ...body, ...failed),
    );
  }

  /** The world file's own warnings as it opened, beside the plugins that did not load. */
  #drawWorldWarnings(): void {
    const w = this.#worldWarnings;
    if (w === null) {
      this.#worldNote.replaceChildren();
      return;
    }
    this.#worldNote.replaceChildren(
      el("p", "note", "The world file itself gave warnings as it opened. "),
      button("Show them", "world-warnings-show", () => this.showWorldWarnings()),
    );
  }

  /** Shows the world file's warnings, if it gave any. */
  showWorldWarnings(): void {
    const w = this.#worldWarnings;
    if (w === null) return;
    this.#show(
      el("h3", "", "The world file's warnings"),
      copyBox("plugin-failure", w),
      this.#closeWork(),
    );
  }

  #show(...children: (Node | string)[]): void {
    this.#work.replaceChildren(...children);
  }

  #closeWork(): HTMLButtonElement {
    return button("Close", "plugin-work-close", () => this.#show());
  }

  async #change(
    r: PluginRow,
    change: "enable" | "disable" | "reload" | "remove",
    deleteFile = false,
  ): Promise<void> {
    this.#message.say("Asking the engine…", "working");
    const o = await changePlugin(this.#core, r.id, change);
    if (!o.ok) {
      this.#message.clear();
      const action = {
        reload: "Reloading",
        remove: "Removing",
        enable: "Enabling",
        disable: "Disabling",
      }[change];
      this.#show(
        el(
          "h3",
          "",
          change === "reload" ? `“${r.name}” did not load again` : `“${r.name}” was not changed`,
        ),
        ...(change === "reload"
          ? [
              el(
                "p",
                "note",
                "A plugin that fails to reload is no longer installed; add it again once it is fixed.",
              ),
            ]
          : []),
        copyBox("plugin-failure", failureReport(r.file, action, o.problem, o.report)),
        ...missingBox(MISSING_HEADING, o.missing ?? null),
        this.#closeWork(),
      );
    } else {
      const did = { enable: "Enabled", disable: "Disabled", reload: "Reloaded", remove: "Removed" }[
        change
      ];
      let file = "";
      let fileKept = false;
      if (change === "remove") {
        const problem = deleteFile ? await deleteStoredFile(this.#core.requests, r.file) : null;
        file =
          problem === null ? "" : ` Its file ${r.shownFile} was not deleted. ${sentence(problem)}`;
        fileKept = problem !== null;
      }
      // The list shows an enable, a disable or a removal itself: only a file
      // that was not deleted, or a world that could not be saved, is said. A
      // reload changes nothing in the list, so it is still said.
      if (fileKept || !o.saved || change === "reload") {
        this.#message.say(
          `${did} “${r.name}”.${file}${savedNote(o)}`,
          fileKept || !o.saved ? "problem" : "done",
        );
      } else this.#message.clear();
      if (o.warnings !== null) this.#showWarnings(r.name, o.warnings);
    }
    await this.refresh();
  }

  #askRemove(r: PluginRow): void {
    const also = el("input", "remove-file");
    also.type = "checkbox";
    const yes = button("Remove", "confirm-yes", () => {
      this.#show();
      void this.#change(r, "remove", also.checked);
    });
    this.#show(
      el(
        "div",
        "confirm-delete",
        el("p", "", `Remove the plugin “${r.name}” from this world?`),
        el(
          "label",
          "",
          also,
          `Also delete its file from your storage (${r.shownFile}); this cannot be undone`,
        ),
        el(
          "div",
          "form-buttons",
          yes,
          button("Keep it", "confirm-no", () => this.#show()),
        ),
      ),
    );
    yes.focus();
  }

  #showInfo(r: PluginRow): void {
    const lines = pluginInfoLines(r, this.#core.view.encoding);
    this.#show(
      el("h3", "", `“${r.name}”`),
      el(
        "dl",
        "plugin-info-list",
        ...lines.flatMap(([k, v]) => [el("dt", "", k), el("dd", "", v)]),
      ),
      ...(r.description === ""
        ? [el("p", "note", "The plugin has no description.")]
        : [el("h4", "", "Description"), el("pre", "plugin-description", r.description)]),
      this.#closeWork(),
    );
  }

  /** Installs one file from storage, showing the reason in full if it does not load. */
  async #install(file: string): Promise<boolean> {
    const shown = shownPath(file);
    this.#message.say(`Installing ${shown}…`, "working");
    const o = await installPlugin(this.#core, file);
    if (!o.ok) {
      this.#message.clear();
      this.#show(
        el("h3", "", "The plugin did not load"),
        copyBox("plugin-failure", failureReport(file, "Installing", o.problem, o.report)),
        ...missingBox(MISSING_HEADING, o.missing ?? null),
        this.#closeWork(),
      );
      await this.refresh();
      return false;
    }
    const name = o.plugin === null ? shown : decodeBytes(o.plugin.name, this.#core.view.encoding);
    // The plugin shows in the list; only a world that could not be saved is said.
    if (o.saved) this.#message.clear();
    else this.#message.say(`Installed “${name}” from ${shown}.${savedNote(o)}`, "problem");
    if (o.warnings !== null) this.#showWarnings(name, o.warnings);
    await this.refresh();
    return o.warnings === null;
  }

  /** A plugin that loaded with warnings: the loader's words, to read and copy. */
  #showWarnings(name: string, warnings: string): void {
    this.#show(
      el("h3", "", `“${name}” loaded, with warnings`),
      copyBox("plugin-warnings", warnings),
      this.#closeWork(),
    );
  }

  async #showStored(): Promise<void> {
    this.#show(el("p", "", "Looking in your storage…"));
    const found = await storedPluginFiles(this.#core.requests);
    if ("problem" in found) {
      this.#show(
        el("p", "problem", `Your plugin files could not be listed. ${sentence(found.problem)}`),
        this.#closeWork(),
      );
      return;
    }
    const installed = new Set(this.#rows.map((r) => r.file.toLowerCase()));
    const rows = found.files.map((f) => {
      const already = [...installed].some((i) => i.endsWith(f.toLowerCase()));
      return el(
        "li",
        "",
        storedFile(f),
        already
          ? el("span", "note", " (installed)")
          : button(
              "Install",
              "stored-install",
              () =>
                void this.#install(f).then((ok) => {
                  if (ok) this.#show();
                }),
            ),
      );
    });
    this.#show(
      el("h3", "", `Plugin files in ${PLUGINS_FOLDER}`),
      rows.length === 0
        ? el("p", "note", "There are none yet. Add one from your computer.")
        : el("ul", "stored-plugins", ...rows),
      this.#closeWork(),
    );
  }

  /**
   * Imports the player's files into the plugins folder (asking before
   * replacing a file already there), then installs the plugin they hold;
   * with several plugin files, the player picks which to install.
   */
  async addFiles(gathering: Gathering<File> | Promise<Gathering<File>>): Promise<void> {
    this.#show(el("p", "", "Looking through the files…"));
    const g = await gathering;
    if (g.tooMany) {
      this.#show(el("p", "problem", tooManyText()), this.#closeWork());
      return;
    }
    const total = g.files.reduce((n, f) => n + f.file.size, 0);
    this.#show(el("p", "", `Reading ${gatheringText(g, formatBytes(total))}…`));
    const read = await readGathered(g);
    const picked = read.files;
    const unreadable = read.unreadable;
    if (picked.length === 0) {
      this.#show(
        el("p", "problem", "Nothing could be read, so nothing was copied."),
        ...unreadableList(unreadable),
        this.#closeWork(),
      );
      return;
    }
    const folder = encodeText(PLUGINS_FOLDER, "windows-1252");
    // A zip, or a dropped folder, with the plugin inside one top folder lands
    // without that folder.
    const reply = await this.#core.requests.request<"planImport">({
      op: "planImport",
      folder,
      files: picked,
      dropTopFolder: true,
    });
    if (reply.outcome !== "ok") {
      this.#show(
        el(
          "p",
          "problem",
          `The files could not be checked. ${sentence(replyProblem(reply) ?? "")}`,
        ),
        ...detailsBox(replyDetail(reply)),
        this.#closeWork(),
      );
      return;
    }
    const plan = new ImportPlan(picked, reply.result);
    const run = async () => {
      const request = plan.request();
      if (request === null) {
        this.#show(el("p", "", "Nothing was copied."), this.#closeWork());
        return;
      }
      this.#show(el("p", "", "Copying into the plugins folder…"));
      const done =
        request.op === "importZip"
          ? await this.#core.requests.request<"importZip">({
              ...request,
              folder,
              dropTopFolder: true,
            })
          : await this.#core.requests.request<"importFiles">({
              ...request,
              folder,
              dropTopFolder: true,
            });
      if (done.outcome !== "ok") {
        this.#show(
          el("p", "problem", `The files were not copied. ${sentence(replyProblem(done) ?? "")}`),
          ...detailsBox(replyDetail(done)),
          this.#closeWork(),
        );
        return;
      }
      await this.#afterImport(done.result, unreadable);
    };
    const refused = plan.rows.filter((r) => r.status === "refused");
    const replacing = plan.rows
      .map((r, i) => ({ r, i }))
      .filter(({ r }) => r.status === "replaces");
    if (replacing.length === 0 && refused.length === 0) {
      await run();
      return;
    }
    const go = button("Copy and install", "plugin-import-run", () => void run());
    this.#show(
      el("h3", "", "Adding plugin files"),
      ...unreadableList(unreadable),
      ...(refused.length > 0
        ? [
            el(
              "ul",
              "import-failed",
              ...refused.map((r) => el("li", "", `${r.source}: ${r.reason ?? "refused"}`)),
            ),
          ]
        : []),
      ...(replacing.length > 0
        ? [
            el(
              "p",
              "note",
              "These files are in the plugins folder already. Tick the ones to replace; the others are kept as they are.",
            ),
            el(
              "ul",
              "",
              ...replacing.map(({ r, i }) => {
                const tick = el("input", "import-replace");
                tick.type = "checkbox";
                tick.addEventListener("change", () => plan.choose(i, tick.checked));
                return el("li", "", el("label", "", tick, `${r.target} (${r.size})`));
              }),
            ),
          ]
        : []),
      el(
        "div",
        "form-buttons",
        go,
        button("Cancel", "plugin-import-cancel", () => this.#show()),
      ),
    );
  }

  async #afterImport(result: ImportResult, unreadable: readonly Unreadable[]): Promise<void> {
    const failed = result.failed.map(
      (f) => `${decodeBytes(f.source, "windows-1252")}: ${f.reason}`,
    );
    const others = otherFilesNote(result);
    const notes = [
      ...unreadableList(unreadable),
      ...(failed.length > 0
        ? [el("ul", "import-failed", ...failed.map((f) => el("li", "", f)))]
        : []),
      ...(others === null ? [] : [el("p", "note", others)]),
    ];
    const candidates = pluginsToInstall(result);
    if (candidates.length === 0) {
      this.#show(
        el(
          "p",
          "",
          "The files were copied, but none of them is a plugin file (.xml), so nothing was installed.",
        ),
        ...notes,
        this.#closeWork(),
      );
      return;
    }
    if (candidates.length === 1) {
      const ok = await this.#install(candidates[0] ?? "");
      if (ok) this.#show(...(notes.length > 0 ? [...notes, this.#closeWork()] : []));
      return;
    }
    this.#show(
      el("h3", "", "Which plugin should be installed?"),
      el("p", "note", "The files hold more than one plugin file. Install the ones you want."),
      el(
        "ul",
        "stored-plugins",
        ...candidates.map((f) =>
          el(
            "li",
            "",
            storedFile(f),
            button("Install", "stored-install", () => void this.#install(f)),
          ),
        ),
      ),
      ...notes,
      this.#closeWork(),
    );
  }
}
