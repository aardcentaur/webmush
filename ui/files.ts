// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Bringing files in and taking them out, without the DOM. An import is two
// steps: the engine plans where each picked file would go and what it would
// replace (nothing is written), the player ticks which existing files to
// replace (none by default), and then the import runs with those choices and
// says what was written, what was kept and what failed. dom-files.ts reads
// the player's files and draws this.

import type { ImportFile, ImportResult, PlannedImport, RequestOf } from "../protocol/requests.ts";
import { formatBytes } from "./space.ts";
import { decodeBytes, encodeText } from "./text.ts";

/** Store paths and picked file names are shown as Windows-1252 bytes, as the store holds them. */
const show = (b: Uint8Array): string => decodeBytes(b, "windows-1252");

/** A picked file's name as the store takes it: Windows-1252, unknown characters as `?`. */
export const pickedName = (name: string): Uint8Array => encodeText(name, "windows-1252");

/** Whether a picked file is a zip whose contents are imported. */
export const isZip = (name: string): boolean => /\.zip$/i.test(name);

/**
 * A picked file as the plan names it (`source`): its name, or for a file
 * from a dropped or picked folder, `folder\name`.
 */
export function sourceName(f: ImportFile): string {
  const folder = f.folder === undefined ? "" : show(f.folder).replace(/\//g, "\\");
  return folder === "" ? show(f.name) : `${folder}\\${show(f.name)}`;
}

/** One row of the plan, for the player. */
export interface PlanRow {
  /** The picked file's name, `folder\name` for one from a folder, or `zip name/path in the zip`. */
  readonly source: string;
  /** Where it would go, as a path in the store; empty when refused. */
  readonly target: string;
  readonly status: PlannedImport["status"];
  /** Why it is refused, for the player. */
  readonly reason: string | null;
  readonly size: string;
  /** The target as the engine gave it, to name it in `replace`. */
  readonly targetBytes: Uint8Array;
  /** For a world file the engine could read: the host its `site` names ("" for none); else null. */
  readonly site: string | null;
}

/**
 * Where font files go: Windows' font folder in the store, whose fonts the
 * engine loads when a world opens.
 */
export const FONT_FOLDER = "C:\\Windows\\Fonts";

/** Whether every picked file is a font file (TrueType, OpenType, a collection, a Windows bitmap font). */
export function onlyFonts(names: readonly string[]): boolean {
  return names.length > 0 && names.every((n) => /\.(ttf|otf|ttc|fon|fnt)$/i.test(n));
}

/** The plan as the page shows it, and the player's choices. */
export class ImportPlan {
  readonly rows: readonly PlanRow[];
  /** Folders a zip holds, created on import. */
  readonly folders: readonly string[];
  readonly #files: readonly ImportFile[];
  /** The folder the files go to, when the page chose one (font files). */
  readonly #folder: Uint8Array | undefined;
  /** The rows (by index) whose existing file the player chose to replace. */
  readonly #replace = new Set<number>();

  constructor(
    files: readonly ImportFile[],
    plan: { readonly files: readonly PlannedImport[]; readonly folders: readonly Uint8Array[] },
    folder?: Uint8Array,
  ) {
    this.#files = files;
    this.#folder = folder;
    this.rows = plan.files.map((f) => ({
      source: show(f.source),
      target: show(f.target),
      status: f.status,
      reason: f.reason,
      size: formatBytes(f.size),
      targetBytes: f.target,
      site: f.site === undefined ? null : show(f.site),
    }));
    this.folders = plan.folders.map(show);
  }

  /** Ticks or unticks replacing row `i`'s existing file. Only a `replaces` row can be ticked. */
  choose(i: number, replace: boolean): void {
    if (this.rows[i]?.status !== "replaces") return;
    if (replace) this.#replace.add(i);
    else this.#replace.delete(i);
  }

  replaces(i: number): boolean {
    return this.#replace.has(i);
  }

  /** How many files the import would write with the choices as they stand. */
  get writes(): number {
    let n = 0;
    this.rows.forEach((r, i) => {
      if (r.status === "new" || (r.status === "replaces" && this.#replace.has(i))) n++;
    });
    return n;
  }

  /** The counts in words: "2 new, 1 would replace a file, 1 refused". */
  get summary(): string {
    const count = (s: PlanRow["status"]) => this.rows.filter((r) => r.status === s).length;
    const parts = [`${count("new")} new`];
    const rep = count("replaces");
    if (rep > 0) parts.push(`${rep} already there`);
    const ref = count("refused");
    if (ref > 0) parts.push(`${ref} refused`);
    return parts.join(", ");
  }

  /**
   * The request that imports the plan with the choices: `importZip` when one
   * zip was picked on its own, otherwise `importFiles` with the picked files
   * that are not wholly refused. Null when it would write nothing.
   */
  request(): RequestOf<"importFiles"> | RequestOf<"importZip"> | null {
    if (this.writes === 0) return null;
    const replace = this.rows.filter((_r, i) => this.#replace.has(i)).map((r) => r.targetBytes);
    const only = this.#files.length === 1 ? this.#files[0] : undefined;
    if (only !== undefined && only.folder === undefined && isZip(show(only.name))) {
      return {
        op: "importZip",
        zip: only.data,
        replace,
        ...(this.#folder === undefined ? {} : { folder: this.#folder }),
      };
    }
    const wanted = this.#files.filter((f) => {
      const name = sourceName(f);
      // A zip's rows are `zip name/path`; a plain file's row is its own name,
      // or `folder\name` (a zip in a folder is a plain file).
      return this.rows.some(
        (r) =>
          r.status !== "refused" &&
          (r.source === name || (f.folder === undefined && r.source.startsWith(`${name}/`))),
      );
    });
    return {
      op: "importFiles",
      files: wanted,
      replace,
      ...(this.#folder === undefined ? {} : { folder: this.#folder }),
    };
  }
}

/** What an import did, in sentences, with the failures listed. */
export function importSummary(r: ImportResult): {
  readonly text: string;
  readonly failed: string[];
} {
  const files = (n: number) => `${n} file${n === 1 ? "" : "s"}`;
  const parts: string[] = [];
  parts.push(r.written.length === 0 ? "Nothing was written." : `Wrote ${files(r.written.length)}.`);
  if (r.kept.length > 0) {
    parts.push(`Kept ${files(r.kept.length)} already there, as you chose.`);
  }
  if (r.failed.length > 0) parts.push(`${files(r.failed.length)} could not be imported:`);
  return {
    text: parts.join(" "),
    failed: r.failed.map((f) => `${show(f.source)}: ${f.reason}`),
  };
}

/** A name for the browser to save a download under: no folder, no characters a file system refuses. */
export function downloadName(name: string, fallback = "download"): string {
  const base = [...name.replace(/^.*[\\/]/, "")]
    .map((c) => (c < " " || c === "\x7f" || '<>:"/\\|?*'.includes(c) ? "_" : c))
    .join("")
    .trim();
  return base === "" || base === "." || base === ".." ? fallback : base;
}

/** The name of the zip of everything, dated so successive copies do not collide. */
export function everythingName(now: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `webmush-${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}.zip`;
}
