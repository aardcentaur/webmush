// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Paths in the player's store as the page shows them. The store keeps its
// files under a fixed install folder, as MUSHclient's own folder on Windows,
// and scripts see full paths under it; a list of the player's files reads
// better without that folder repeated on every line, so lists show a path
// inside it relative to it (`worlds\plugins\x.xml`). What the page sends to
// the engine is never shortened, and a report that quotes a path (a loader's
// error line, a file asked for) keeps it whole.

/** The store's install folder, as the engine names it to scripts (`GetInfo (66)`). */
export const INSTALL_FOLDER = "C:\\MUSHclient\\";

/**
 * A path inside the install folder relative to it; any other path as it is.
 * The folder is compared without regard to case, as Windows compares names,
 * and either separator is taken. The install folder itself stays whole.
 */
export function shownPath(full: string, install: string = INSTALL_FOLDER): string {
  const norm = (s: string) => s.replace(/\//g, "\\").toUpperCase();
  const folder = norm(install).replace(/\\*$/, "\\");
  if (!norm(full).startsWith(folder) || full.length <= folder.length) return full;
  return full.slice(folder.length);
}

/** A path inside the install folder relative to it, or null for a path outside it. */
export function insideInstall(full: string, install: string = INSTALL_FOLDER): string | null {
  const shown = shownPath(full, install);
  return shown === full ? null : shown;
}
