// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The files that are tracked or would be tracked by `git add -A`: everything
// git knows about plus untracked files that no .gitignore excludes. Reads the
// index; never changes it.

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

/**
 * @param {string} root repository root
 * @returns {string[]} paths relative to root, with forward slashes, sorted
 */
export function listRepoFiles(root) {
  const out = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { cwd: root, maxBuffer: 256 * 1024 * 1024 },
  );
  const seen = new Set();
  for (const p of out.toString("utf8").split("\0")) {
    // A file deleted from the work tree but still in the index is listed too.
    if (p !== "" && existsSync(path.join(root, p))) seen.add(p);
  }
  return [...seen].sort();
}

/** The repository root: the folder two levels above tools/lib/. */
export const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
