// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Import and download on the page: reading the files the player picks or
// drops, showing the engine's plan with a tick for each file that would be
// replaced, running the import, and handing the browser a file to save.
// The decisions are in files.ts.
//
// A dropped folder, or one chosen with "Choose a folder…", keeps its
// structure: each file goes with the folder it sat in, into the install
// folder (a MUSHclient folder without its own top folder). What could not be
// read is left out and listed with the plan.
//
// Large files: the page reads each picked file with `File.arrayBuffer()`,
// which the browser does off the page's thread; planning, unzipping and
// zipping happen in the engine's worker. What remains on the page's thread is
// the copy of the bytes into the worker for the plan (the import itself hands
// them over without a copy) and making the download's Blob.
//
// In a client for one MUD, an imported world file is taken to be for that
// MUD, whatever host it names: the plan warns (it does not refuse) when a
// world file names a site the client does not know, and after the import
// the page offers to make one of the world files it wrote the client's world
// (client.ts decides which). A failed request shows its plain sentence, and
// what the engine logged about it behind a closed "Details".

import type { PageCore } from "./core.ts";
import type { SingleClient } from "./client.ts";
import { samePath, siteWarning, worldOffer } from "./client.ts";
import { detailsBox } from "./dom-kit.ts";
import { acceptDrops, pickerInput, unreadableList } from "./dom-picked.ts";
import type { MessageTone } from "./notices.ts";
import { messageLifetime } from "./notices.ts";
import { downloadName, everythingName, ImportPlan, importSummary } from "./files.ts";
import { sentence } from "./itemlists.ts";
import type { Gathering, Unreadable } from "./picked.ts";
import { gatheringText, readGathered, tooManyText, worldsImport } from "./picked.ts";
import { replyDetail, replyProblem } from "./requests.ts";
import { formatBytes } from "./space.ts";
import { decodeBytes, encodeText } from "./text.ts";

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls = "",
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls !== "") e.className = cls;
  e.append(...children);
  return e;
}

function button(label: string, cls: string, onClick: () => void): HTMLButtonElement {
  const b = el("button", cls, label);
  b.type = "button";
  b.addEventListener("click", onClick);
  return b;
}

/** Hands the browser bytes to save as a file named `name`. */
export function downloadBytes(name: string, data: Uint8Array, type: string): void {
  const blob = new Blob([data as Uint8Array<ArrayBuffer>], { type });
  const url = URL.createObjectURL(blob);
  const a = el("a");
  a.href = url;
  a.download = name;
  a.hidden = true;
  document.body.append(a);
  a.click();
  a.remove();
  // The browser has started the download by now; the address is kept a
  // while longer for browsers that read it late.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export class DomFiles {
  /** The import's plan and result, shown in the worlds panel. */
  readonly section = el("section", "import");
  /** The hidden file input the Import button opens. */
  readonly input: HTMLInputElement;
  /** The hidden folder input "Choose a folder…" opens. */
  readonly folderInput: HTMLInputElement;
  readonly #core: PageCore;
  readonly #say: (text: string, tone?: MessageTone, detail?: string | null) => void;
  readonly #imported: () => void;
  readonly #into: (() => Uint8Array) | undefined;
  #busy = false;

  /**
   * `say` puts a sentence in the worlds panel's message line; `imported`
   * runs after an import wrote something (to refresh the worlds list).
   * `into`, when given, names the folder (relative to the install folder)
   * every import goes to, asked as the import starts; the picker then takes
   * files of any kind. Without it each file goes where its kind belongs.
   */
  constructor(
    core: PageCore,
    say: (text: string, tone?: MessageTone, detail?: string | null) => void,
    imported: () => void,
    into?: () => Uint8Array,
  ) {
    this.#core = core;
    this.#say = say;
    this.#imported = imported;
    this.#into = into;
    this.section.hidden = true;
    this.section.setAttribute("aria-live", "polite");
    const take = (g: Gathering<File>) => void this.importFiles(g);
    this.input = pickerInput(
      "import-input",
      false,
      into === undefined ? ".mcl,.xml,.lua,.zip,.txt,.db,.wav,.ogg,.mp3" : "",
      take,
    );
    this.folderInput = pickerInput("import-folder-input", true, "", take);
  }

  /** Opens the browser's file picker. */
  pick(): void {
    this.input.click();
  }

  /** Opens the browser's folder picker. */
  pickFolder(): void {
    this.folderInput.click();
  }

  /** Lets the player drop files and folders on `target` to import them. */
  acceptDrops(target: HTMLElement): void {
    acceptDrops(target, (g) => void this.importFiles(g));
  }

  #show(...children: (Node | string)[]): void {
    this.section.replaceChildren(el("h3", "", "Import"), ...children);
    this.section.hidden = false;
  }

  #close(): void {
    this.section.hidden = true;
    this.section.replaceChildren();
  }

  /**
   * Reads what the player dropped or picked, asks the engine where each file
   * would go, and shows the plan.
   */
  async importFiles(gathering: Gathering<File> | Promise<Gathering<File>>): Promise<void> {
    if (this.#busy) {
      this.#say("An import is already under way; finish it first.", "problem");
      return;
    }
    this.#busy = true;
    // The folder is read now: the selection it comes from may change while the files are read.
    const into = this.#into?.();
    try {
      this.#show(el("p", "", "Looking through the files…"));
      const g = await gathering;
      if (g.tooMany) {
        this.#show(
          el("p", "problem", tooManyText()),
          button("Close", "import-close", () => this.#close()),
        );
        return;
      }
      const total = g.files.reduce((n, f) => n + f.file.size, 0);
      this.#show(el("p", "", `Reading ${gatheringText(g, formatBytes(total))}…`));
      const read = await readGathered(g);
      if (read.files.length === 0) {
        this.#show(
          el("p", "problem", "Nothing could be read, so nothing was imported."),
          ...unreadableList(read.unreadable),
          button("Close", "import-close", () => this.#close()),
        );
        return;
      }
      this.#show(el("p", "", "Checking where each file would go…"));
      // Font files go to the store's font folder, where a world finds them as
      // it opens; files from folders go to the install folder in their folders.
      // A named folder takes every file, those from folders in their folders.
      const { files: picked, folder } =
        into === undefined ? worldsImport(read.files) : { files: [...read.files], folder: into };
      const reply = await this.#core.requests.request<"planImport">({
        op: "planImport",
        files: picked,
        ...(folder === undefined ? {} : { folder }),
      });
      if (reply.outcome !== "ok") {
        this.#show(
          el(
            "p",
            "problem",
            `The files could not be checked. ${sentence(replyProblem(reply) ?? "")}`,
          ),
          ...detailsBox(replyDetail(reply)),
          button("Close", "import-close", () => this.#close()),
        );
        return;
      }
      this.#showPlan(new ImportPlan(picked, reply.result, folder), read.unreadable);
    } catch (e) {
      this.#show(
        el("p", "problem", `The files could not be read: ${e instanceof Error ? e.message : e}`),
        button("Close", "import-close", () => this.#close()),
      );
    } finally {
      this.#busy = false;
    }
  }

  #showPlan(plan: ImportPlan, unreadable: readonly Unreadable[]): void {
    const go = button("", "import-run", () => void this.#run(plan));
    const update = (): void => {
      const n = plan.writes;
      go.textContent = n === 0 ? "Nothing to import" : `Import ${n} file${n === 1 ? "" : "s"}`;
      go.disabled = n === 0;
    };
    const rows = plan.rows.map((r, i) => {
      let what: Node | string;
      const warning = siteWarning(this.#core.view.client, r.site);
      if (r.status === "new") what = "New";
      else if (r.status === "refused") what = `Refused: ${r.reason ?? "not allowed"}`;
      else {
        const tick = el("input", "import-replace");
        tick.type = "checkbox";
        tick.checked = plan.replaces(i);
        tick.addEventListener("change", () => {
          plan.choose(i, tick.checked);
          update();
        });
        what = el("label", "", tick, "Replace the file already there");
      }
      return el(
        "tr",
        `import-row ${r.status}`,
        el("td", "import-source", r.source),
        el("td", "import-target", r.target),
        el("td", "import-size", r.size),
        el(
          "td",
          "import-what",
          what,
          ...(warning === null || r.status === "refused"
            ? []
            : [el("p", "import-site-warning", `Warning: ${warning}`)]),
        ),
      );
    });
    update();
    const table = el(
      "table",
      "import-plan",
      el(
        "thead",
        "",
        el(
          "tr",
          "",
          el("th", "", "File"),
          el("th", "", "Goes to"),
          el("th", "", "Size"),
          el("th", "", ""),
        ),
      ),
      el("tbody", "", ...rows),
    );
    const replaces = plan.rows.some((r) => r.status === "replaces");
    this.#show(
      el("p", "", `${plan.summary}.`),
      ...unreadableList(unreadable),
      ...(replaces
        ? [el("p", "note", "Files already there are kept unless you tick them to be replaced.")]
        : []),
      table,
      el(
        "div",
        "form-buttons",
        go,
        button("Cancel", "import-cancel", () => this.#close()),
      ),
    );
    go.focus();
  }

  async #run(plan: ImportPlan): Promise<void> {
    const request = plan.request();
    if (request === null) return;
    this.#show(el("p", "", "Importing…"));
    const reply =
      request.op === "importZip"
        ? await this.#core.requests.request<"importZip">(request)
        : await this.#core.requests.request<"importFiles">(request);
    if (reply.outcome !== "ok") {
      this.#show(
        el("p", "problem", `The import did not run. ${sentence(replyProblem(reply) ?? "")}`),
        ...detailsBox(replyDetail(reply)),
        button("Close", "import-close", () => this.#close()),
      );
      return;
    }
    const client = this.#core.view.client;
    const offer =
      client.mode === "single"
        ? this.#offer(client, plan, reply.result.written.map(showPath))
        : null;
    const s = importSummary(reply.result);
    const result = el("p", "import-result", s.text);
    this.#show(
      result,
      ...(s.failed.length > 0
        ? [el("ul", "import-failed", ...s.failed.map((f) => el("li", "", f)))]
        : []),
      ...(offer === null ? [] : [offer]),
      button("Close", "import-close", () => this.#close()),
    );
    if (reply.result.written.length > 0) this.#imported();
    // An import that went wholly well is a confirmation: it goes by itself (and can be closed
    // at once); one with failures, or with a world file to offer, stays until closed.
    if (s.failed.length === 0 && offer === null) {
      const wait = (): void => {
        setTimeout(() => {
          if (!result.isConnected) return;
          if (this.section.matches(":hover, :focus-within")) wait();
          else this.#close();
        }, messageLifetime("done") ?? 8000);
      };
      wait();
    }
  }

  /**
   * After an import in a client for one MUD that wrote world files: the
   * offer to open one of them as the client's world from now on (the
   * configured file stays the fallback, and is replaced only when the player
   * ticked it in the plan). Null when no world file was written.
   */
  #offer(client: SingleClient, plan: ImportPlan, written: readonly string[]): HTMLElement | null {
    const { candidates, preferred } = worldOffer(client, written);
    if (candidates.length === 0) return null;
    const box = el("div", "import-offer");
    const said = el("p", "import-offer-said");
    const warningFor = (file: string): string | null => {
      const row = plan.rows.find((r) => r.target.toLowerCase().endsWith(`\\${file.toLowerCase()}`));
      return siteWarning(client, row?.site ?? null);
    };
    let picked = preferred;
    const choices =
      candidates.length > 1
        ? el(
            "fieldset",
            "import-offer-choices",
            el("legend", "", "Which world file should this client open?"),
            ...candidates.map((file) => {
              const radio = el("input", "import-offer-choice");
              radio.type = "radio";
              radio.name = "import-offer";
              radio.value = file;
              radio.addEventListener("change", () => {
                picked = file;
                use.disabled = false;
              });
              const w = warningFor(file);
              return el(
                "label",
                "",
                radio,
                file,
                ...(w === null ? [] : [el("span", "import-site-warning", ` Warning: ${w}`)]),
              );
            }),
          )
        : null;
    const single = candidates.length === 1 ? (candidates[0] ?? "") : "";
    const warning = single === "" ? null : warningFor(single);
    const use = button(
      candidates.length === 1 ? `Use ${single} as ${client.title}'s world` : "Use the one chosen",
      "import-offer-use",
      () => void run(),
    );
    use.disabled = picked === null;
    const run = async (): Promise<void> => {
      if (picked === null) return;
      use.disabled = true;
      said.textContent = "Saving the choice…";
      const failed = await this.#core.useWorld(encodeText(picked, "windows-1252"));
      if (failed !== null) {
        said.replaceChildren(`Not changed: ${failed.problem}.`, ...detailsBox(failed.detail));
        use.disabled = false;
        return;
      }
      const w = this.#core.view.world;
      const busy = w.state === "open" || w.state === "opening";
      said.replaceChildren(
        samePath(picked, client.world)
          ? `This client opens its own world file, ${picked}.`
          : `From now on this client opens ${picked}; ${client.world} stays as it was.`,
        ...(busy
          ? [
              " ",
              button("Open it now", "import-offer-open", () => {
                this.#core.openClientWorld();
                this.#close();
              }),
            ]
          : []),
      );
      if (!busy) this.#core.openClientWorld();
    };
    box.append(
      el(
        "p",
        "",
        candidates.length === 1
          ? `This import brought the world file ${single}. Its settings can be ${client.title}'s.`
          : `This import brought ${candidates.length} world files. One of them can be ` +
              `${client.title}'s world.`,
      ),
      ...(warning === null ? [] : [el("p", "import-site-warning", `Warning: ${warning}`)]),
      ...(choices === null ? [] : [choices]),
      el("div", "form-buttons", use),
      said,
    );
    return box;
  }

  /** Downloads one world's file. */
  async downloadWorld(file: Uint8Array, name: string): Promise<void> {
    this.#say(`Preparing “${name}” for download…`, "working");
    const reply = await this.#core.requests.request<"exportFile">({ op: "exportFile", path: file });
    if (reply.outcome !== "ok") {
      this.#say(
        `“${name}” could not be downloaded: ${replyProblem(reply)}.`,
        "problem",
        replyDetail(reply),
      );
      return;
    }
    const saveAs = downloadName(decodeBytes(reply.result.name, "windows-1252"), `${name}.mcl`);
    downloadBytes(saveAs, reply.result.data, "application/xml");
    this.#say(`Downloaded “${name}” as ${saveAs} (${formatBytes(reply.result.data.length)}).`);
  }

  /** Downloads everything the player and their scripts have saved, as one zip. */
  async downloadEverything(): Promise<void> {
    this.#say("Gathering your worlds and files into a zip…", "working");
    const reply = await this.#core.requests.request<"exportZip">({
      op: "exportZip",
      folder: new Uint8Array(0),
      layers: "player",
    });
    if (reply.outcome !== "ok") {
      this.#say(
        `Your files could not be downloaded: ${replyProblem(reply)}.`,
        "problem",
        replyDetail(reply),
      );
      return;
    }
    const name = everythingName(new Date());
    downloadBytes(name, reply.result.zip, "application/zip");
    this.#say(`Downloaded everything as ${name} (${formatBytes(reply.result.zip.length)}).`);
  }
}

/** A store path the engine gave, as shown (Windows-1252). */
function showPath(b: Uint8Array): string {
  return decodeBytes(b, "windows-1252");
}
