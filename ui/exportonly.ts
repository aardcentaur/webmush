// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The page when the engine opened the player's files only to copy them out
// (`exportOnly`): WebMUSH could not open all of its files in this browser
// just now, or it met an error reading them. One message for each of the
// two, and one action: download everything. After a download the page says what the copy
// holds, naming every file left out and every file read without a handle
// (which may not hold the latest changes); it calls the copy complete only
// where every file was read through a handle.
//
// No DOM here: dom-exportonly.ts draws it.

import { decodeBytes } from "./text.ts";
import type { RequestClient } from "./requests.ts";
import { replyDetail, replyProblem } from "./requests.ts";
import { formatBytes } from "./space.ts";

/** A path and why, as the engine named them. */
interface Named {
  readonly path: string;
  readonly reason: string;
}

/** Where the player is. */
export type ExportOnlyStep =
  | { readonly step: "start" }
  | { readonly step: "exporting" }
  | {
      readonly step: "exported";
      readonly name: string;
      readonly files: number;
      readonly bytes: number;
      readonly notExported: readonly Named[];
      readonly notLatest: readonly Named[];
      readonly notCarried: readonly Named[];
      readonly marks: number;
    }
  | { readonly step: "export-failed"; readonly problem: string; readonly detail: string | null };

export const DOWNLOAD_BUTTON = "Download everything";

/** The button where WebMUSH met an error reading the player's files, so not everything can be had. */
export const UNREADABLE_DOWNLOAD_BUTTON = "Download Files";

/** The button's label for either case. */
export function downloadButton(unreadable = false): string {
  return unreadable ? UNREADABLE_DOWNLOAD_BUTTON : DOWNLOAD_BUTTON;
}

const n = (x: number) => x.toLocaleString("en-GB");

/** "1 file", "2 files". */
function count(x: number, one: string, many: string): string {
  return `${n(x)} ${x === 1 ? one : many}`;
}

/** The heading of the panel. */
export const EXPORT_ONLY_HEADING = "WebMUSH could not open all of its files just now";

/** The heading where WebMUSH met an error reading the player's files. */
export const UNREADABLE_HEADING = "WebMUSH could not read all of your files";

/** The heading for either case. */
export function exportOnlyHeading(unreadable = false): string {
  return unreadable ? UNREADABLE_HEADING : EXPORT_ONLY_HEADING;
}

/**
 * The message: what happened, that nothing was changed or lost, and what to
 * do. With `unreadable`, WebMUSH met an error reading the player's files,
 * and the message says what can still be downloaded.
 */
export function exportOnlyMessage(files: number, folders: number, unreadable = false): string {
  if (unreadable) {
    return (
      "WebMUSH encountered an error reading your files, so it has not opened your world. " +
      "You can download the files it can still read: databases, logs and large files."
    );
  }
  return (
    "WebMUSH could not open all of its files in this browser just now, so it has not " +
    "opened your world. Nothing has been changed or lost: WebMUSH holds " +
    `${count(files, "file", "files")} and ${count(folders, "folder", "folders")} of yours here. ` +
    "This happens when another tab or window of this site is open, or a page has only just " +
    "been reloaded, or, rarely, when WebMUSH holds more files than this browser lets a site " +
    "have open at once. Close the other tabs and windows of this site, then reload this page. " +
    `Meanwhile, “${DOWNLOAD_BUTTON}” saves a copy of all your files as one zip. If this keeps ` +
    "happening with no other tab open, bring that copy into another browser (open WebMUSH " +
    "there and import the zip); once it is safe there, you can remove this browser's stored " +
    "data for this site in the browser's own settings (in Safari on a Mac: Settings, Privacy, " +
    "Manage Website Data), after which WebMUSH starts empty here."
  );
}

/** The download's name: the date and the time, so that two copies never share a name. */
export function copyName(now: Date): string {
  const p = (x: number) => String(x).padStart(2, "0");
  return (
    `webmush-copy-${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}-` +
    `${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}.zip`
  );
}

/** What a copy does not hold: deletions of preloaded files, and second streams. */
export function notCarriedText(marks: number, notCarried: readonly Named[]): string {
  const parts: string[] = [];
  if (marks > 0) {
    parts.push(
      `It does not hold your deletions of ${count(marks, "preloaded file", "preloaded files")} ` +
        "or folders (a zip cannot hold a deletion): where it is imported into WebMUSH in another " +
        `browser, ${marks === 1 ? "that one" : "those"} would be back.`,
    );
  }
  if (notCarried.length > 0) {
    parts.push(
      `${count(notCarried.length, "file is", "files are")} not in it, because a zip cannot ` +
        `hold a file's second stream: ${notCarried.map((x) => x.path).join("; ")}.`,
    );
  }
  return parts.join(" ");
}

/** What is said at each step, or null when nothing beyond the message is. */
export function stepText(step: ExportOnlyStep): string | null {
  switch (step.step) {
    case "start":
      return null;
    case "exporting":
      return "Reading your files and putting them in a zip…";
    case "exported": {
      const saved =
        `Downloaded ${count(step.files, "file", "files")} as ${step.name} ` +
        `(${formatBytes(step.bytes)}).`;
      const missing = notCarriedText(step.marks, step.notCarried);
      const tail = missing === "" ? "" : ` ${missing}`;
      if (step.notExported.length === 0 && step.notLatest.length === 0) {
        return `${saved} Every one of your files is in it.${tail}`;
      }
      const parts = [saved];
      const k = step.notLatest.length;
      if (k > 0) {
        parts.push(
          `${k === 1 ? "One file" : `${n(k)} files`} in it ${k === 1 ? "was" : "were"} read ` +
            `without a handle (the browser would not open ${k === 1 ? "it" : "them"} just now), ` +
            `so ${k === 1 ? "it" : "they"} may not hold the latest changes: ` +
            `${step.notLatest.map((x) => x.path).join("; ")}.`,
        );
      }
      const left = step.notExported.length;
      if (left > 0) {
        parts.push(
          `${left === 1 ? "One file" : `${n(left)} files`} could not be read and ` +
            `${left === 1 ? "is" : "are"} not in the zip: ` +
            `${step.notExported.map((x) => `${x.path} (${x.reason})`).join("; ")}.`,
        );
      }
      parts.push(
        "For a copy WebMUSH can be sure of, close the other tabs and windows of this site and " +
          "reload this page.",
      );
      return parts.join(" ") + tail;
    }
    case "export-failed":
      return `Your files could not be downloaded: ${step.problem}`;
  }
}

/** The steps, driven by the player's action; `changed` is called after each. */
export class ExportOnlyFlow {
  readonly files: number;
  readonly folders: number;
  /** WebMUSH met an error reading the player's files. */
  readonly unreadable: boolean;
  #step: ExportOnlyStep = { step: "start" };
  readonly #requests: RequestClient;
  readonly #download: (name: string, zip: Uint8Array) => void;
  readonly #changed: () => void;
  readonly #now: () => Date;

  constructor(options: {
    readonly files: number;
    readonly folders: number;
    readonly unreadable?: boolean;
    readonly requests: RequestClient;
    readonly download: (name: string, zip: Uint8Array) => void;
    readonly changed: () => void;
    readonly now?: () => Date;
  }) {
    this.files = options.files;
    this.folders = options.folders;
    this.unreadable = options.unreadable === true;
    this.#requests = options.requests;
    this.#download = options.download;
    this.#changed = options.changed;
    this.#now = options.now ?? (() => new Date());
  }

  get step(): ExportOnlyStep {
    return this.#step;
  }

  get busy(): boolean {
    return this.#step.step === "exporting";
  }

  #to(step: ExportOnlyStep): void {
    this.#step = step;
    this.#changed();
  }

  async downloadEverything(): Promise<void> {
    if (this.busy) return;
    this.#to({ step: "exporting" });
    const reply = await this.#requests.request<"exportEverything">({ op: "exportEverything" });
    if (reply.outcome !== "ok") {
      this.#to({
        step: "export-failed",
        problem: replyProblem(reply) ?? "",
        detail: replyDetail(reply),
      });
      return;
    }
    const r = reply.result;
    const name = copyName(this.#now());
    this.#download(name, r.zip);
    const named = (x: { readonly path: Uint8Array; readonly reason: string }) => ({
      path: decodeBytes(x.path, "windows-1252"),
      reason: x.reason,
    });
    this.#to({
      step: "exported",
      name,
      files: r.files,
      bytes: r.zip.length,
      notExported: r.notExported.map(named),
      notLatest: r.notLatest.map(named),
      notCarried: r.notCarried.map(named),
      marks: r.marks,
    });
  }
}
