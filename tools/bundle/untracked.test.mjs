// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Bundles are build outputs and may hold files under licenses the
// repository's own source is not under, so none may ever be tracked or
// staged: nothing under dist/ or external/ (where every build output and
// release binary is written), no packed bundle anywhere, and no player's
// proxy configuration.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

function git(args) {
  return spawnSync("git", ["-C", ROOT, ...args], { encoding: "utf8" });
}

test("no build output, bundle, external source copy or local configuration is tracked or staged", (t) => {
  if (git(["rev-parse", "--git-dir"]).status !== 0) {
    t.skip("not a git checkout: nothing can be tracked");
    return;
  }
  const listed = git([
    "ls-files",
    "--cached",
    "--",
    "dist",
    "external",
    ":(glob)**/*.bundle",
    ":(glob)**/*.local.toml",
  ]);
  assert.equal(listed.status, 0, listed.stderr);
  assert.deepEqual(
    listed.stdout.split("\n").filter((l) => l !== ""),
    [],
  );
});

test("the bundle's and the release's outputs and the local configurations are ignored by git", (t) => {
  if (git(["rev-parse", "--git-dir"]).status !== 0) {
    t.skip("not a git checkout");
    return;
  }
  const paths = [
    "dist/web/bundle/NOTICES.txt",
    "webmush-proxy.local.toml",
    "dist/midgaard/web/bundle/webmush.bundle",
    "webmush-midgaard.local.toml",
    "webmush-midgaard-lan.local.toml",
    "dist/service/midgaard/INSTALL.txt",
    "dist/release/x86_64-unknown-linux-musl/README.txt",
    "dist/release/SHA256SUMS",
  ];
  // The rules are asked of a copy of .gitignore in an empty repository: git
  // refuses to judge a path that lies beyond a symbolic link, and a checkout
  // may have external/ as a link to a copy kept elsewhere.
  const dir = mkdtempSync(join(tmpdir(), "webmush-ignore-"));
  try {
    copyFileSync(join(ROOT, ".gitignore"), join(dir, ".gitignore"));
    const made = spawnSync("git", ["-C", dir, "init", "-q"], { encoding: "utf8" });
    assert.equal(made.status, 0, made.stderr);
    const r = spawnSync("git", ["-C", dir, "check-ignore", "--no-index", ...paths], {
      encoding: "utf8",
    });
    assert.deepEqual(
      r.stdout.split("\n").filter((l) => l !== ""),
      paths,
      r.stderr,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
