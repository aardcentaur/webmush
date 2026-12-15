// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Node-only support for this folder's tests: reading files, and finding the
// machine's font files by family.
//
// Not a test (it defines none). It is named *.test.ts because it runs only in
// Node: the build leaves test files out of dist/web, and the dependency lint
// lets only test files use Node's built-ins.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export { fs, path };

// --- font files, found by name

const FONT_DIRS = (): string[] => {
  const home = os.homedir();
  const dirs = [
    "/System/Library/Fonts",
    "/System/Library/Fonts/Supplemental",
    "/Library/Fonts",
    path.join(home, "Library/Fonts"),
    "/usr/share/fonts",
    "/usr/local/share/fonts",
    path.join(home, ".fonts"),
    path.join(home, ".local/share/fonts"),
    "C:\\Windows\\Fonts",
  ];
  const extra = process.env["WEBMUSH_FONT_DIRS"];
  if (extra) dirs.unshift(...extra.split(path.delimiter).filter(Boolean));
  return dirs;
};

/** Windows' short file names for the families the recording asks for. */
const ALIASES: Record<string, string[]> = {
  "courier new": ["cour", "courbd", "couri", "courbi"],
  arial: ["arial", "arialbd", "ariali", "arialbi"],
  "times new roman": ["times", "timesbd", "timesi", "timesbi"],
  verdana: ["verdana", "verdanab", "verdanai", "verdanaz"],
  tahoma: ["tahoma", "tahomabd"],
  consolas: ["consola", "consolab", "consolai", "consolaz"],
  "lucida console": ["lucon"],
  "segoe ui": ["segoeui", "segoeuib", "segoeuii", "segoeuiz"],
  "segoe ui symbol": ["seguisym"],
  "microsoft sans serif": ["micross"],
  "lucida sans unicode": ["l_10646"],
  "ms gothic": ["msgothic"],
};
/** Bitmap families: WebMUSH reads TrueType only, and a TrueType file of the
 * same name (a Mac's Courier) is another font. */
const BITMAP = new Set(["courier", "ms sans serif", "system", "terminal", "fixedsys"]);
const STYLE = /^(regular|bold|italic|bolditalic|oblique|boldoblique|book|roman)?$/;
const squash = (s: string): string => s.toLowerCase().replace(/[^a-z0-9_]/g, "");

let allFiles: string[] | null = null;
function fontFiles(): string[] {
  if (allFiles) return allFiles;
  const out: string[] = [];
  const walk = (d: string, depth: number): void => {
    let ents;
    try {
      ents = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      if (e.isDirectory() && depth < 4) walk(path.join(d, e.name), depth + 1);
      else if (/\.(ttf|ttc)$/i.test(e.name)) out.push(path.join(d, e.name));
    }
  };
  for (const d of FONT_DIRS()) walk(d, 0);
  allFiles = out;
  return out;
}

/** The paths of this machine's font files of a family (every style), by
 * file name. Empty when the family is absent. */
export function fontFilesOf(family: string): string[] {
  const fam = family.trim().toLowerCase();
  if (!fam || BITMAP.has(fam)) return [];
  const want = squash(fam),
    aliases = ALIASES[fam] ?? [];
  return fontFiles().filter((p) => {
    const file = p.slice(Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\")) + 1).toLowerCase();
    const base = file.replace(/\.[a-z]+$/, "");
    if (aliases.includes(base)) return true;
    const b = squash(base);
    return b.startsWith(want) && STYLE.test(b.slice(want.length));
  });
}
