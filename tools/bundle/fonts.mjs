// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The fonts WebMUSH ships. Every bundle the tools build holds them in
// Windows' font folder, where a world loads them when it opens.

import { readFileSync } from "node:fs";
import path from "node:path";
import { REPO_ROOT } from "../lib/repo-files.mjs";

/** The folder under external/ the fonts are read from, an entry of external.json. */
const SOURCE = "liberation-fonts-ttf-2.1.5";

/** The bundle's folder for them. */
const FOLDER = "C:\\Windows\\Fonts";

const FILES = [
  "LiberationMono-Bold.ttf",
  "LiberationMono-BoldItalic.ttf",
  "LiberationMono-Italic.ttf",
  "LiberationMono-Regular.ttf",
  "LiberationSans-Bold.ttf",
  "LiberationSans-BoldItalic.ttf",
  "LiberationSans-Italic.ttf",
  "LiberationSans-Regular.ttf",
];

/**
 * The shipped fonts, each with its path in the bundle and its bytes. Throws
 * when one of the files is absent.
 * @param {string} [external] the folder of outside sources
 * @returns {{ path: string, data: Uint8Array }[]}
 */
export function shippedFonts(external = path.join(REPO_ROOT, "external")) {
  return FILES.map((name) => {
    const file = path.join(external, SOURCE, name);
    try {
      return { path: `${FOLDER}\\${name}`, data: readFileSync(file) };
    } catch {
      throw new Error(`no font file at ${file}, which every bundle holds. Run make external`);
    }
  });
}
