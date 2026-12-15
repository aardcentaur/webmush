// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The files a plugin that did not load asked for and did not get, in words,
// for the notice and the Plugins page: a folder of modules beside the plugin
// that was never copied shows here, where the loader's own message names
// only a routine or a line.

import type { MissingFiles } from "../protocol/requests.ts";
import { decodeBytes } from "./text.ts";

const show = (b: Uint8Array): string => decodeBytes(b, "windows-1252");

/** The heading over the files a plugin asked for and did not get. */
export const MISSING_HEADING = "It asked for these files, which are not in your files:";

/**
 * The files a plugin that did not load asked for and did not get, one to a
 * line, for the player to read and copy: each by its full path (with the
 * path the plugin gave, when that differs), a module by its name and the
 * first folder it was looked for in, and how many more when there are more.
 * Null when there are none.
 */
export function missingText(m: MissingFiles | undefined): string | null {
  if (m === undefined || m.total === 0) return null;
  const lines = m.files.map((f) => {
    if (f.kind === "module") {
      const folder = show(f.folder);
      return (
        `The module “${show(f.name)}”` + (folder === "" ? "" : `, looked for first in ${folder}`)
      );
    }
    const resolved = show(f.resolved);
    const asked = show(f.asked);
    const as = asked === resolved ? "" : ` (asked for as ${asked})`;
    return f.use === "database" ? `${resolved}, a database${as}` : `${resolved}${as}`;
  });
  const more = m.total - m.files.length;
  if (more > 0) lines.push(`and ${more} more`);
  return lines.join("\n");
}
