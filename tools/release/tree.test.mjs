// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The tree to build in, laid from local git repositories made in a
// temporary folder: no network.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { MARK, parseArgs } from "./tree.mjs";

const SCRIPT = fileURLToPath(new URL("./tree.mjs", import.meta.url));

function git(dir, ...args) {
  const r = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-C", dir, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
    },
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

function put(dir, rel, text) {
  mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  writeFileSync(path.join(dir, rel), text);
}

function lay(args, cwd) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", cwd });
}

/**
 * A repository with two commits of page.txt ("first", then "second"), a
 * working change ("working") on top, and the folders git does not hold
 * (node_modules, external) present. Returns its path and both commits.
 */
function repository(dir) {
  const repo = path.join(dir, "repo");
  put(repo, ".gitignore", "/node_modules/\n/external/\n/dist/\n");
  put(repo, "Makefile", "build:\n");
  put(repo, "page.txt", "first\n");
  git(repo, "init", "-q", "--template=");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "--no-gpg-sign", "-m", "first");
  const first = git(repo, "rev-parse", "HEAD");
  put(repo, "page.txt", "second\n");
  put(repo, "later.txt", "only in the second commit\n");
  git(repo, "commit", "-q", "--no-gpg-sign", "-am", "second");
  git(repo, "add", "later.txt");
  git(repo, "commit", "-q", "--no-gpg-sign", "-m", "later");
  const second = git(repo, "rev-parse", "HEAD");
  put(repo, "page.txt", "working\n");
  put(repo, "node_modules/dep/index.js", "// a dependency\n");
  put(repo, "external/source/file.txt", "an outside source\n");
  put(repo, "dist/web/stale.txt", "a build output\n");
  return { repo, first, second };
}

test("a named older commit is laid, with its own index and links to what git does not hold", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "webmush-tree-"));
  try {
    const { repo, first, second } = repository(dir);
    assert.notEqual(first, second);
    const work = path.join(dir, "work");
    const r = lay(["--repo", repo, "--commit", first, "--work", work]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const tree = path.join(work, "tree");
    // The tree's path is the last line printed.
    assert.equal(r.stdout.trim().split("\n").pop(), tree);
    assert.match(r.stderr, new RegExp(`building commit ${first}`));
    // The older commit's files: not HEAD's, not the working files.
    assert.equal(readFileSync(path.join(tree, "page.txt"), "utf8"), "first\n");
    assert.ok(!existsSync(path.join(tree, "later.txt")));
    assert.ok(!existsSync(path.join(tree, "dist")));
    // Its own index lists the committed files only.
    assert.deepEqual(git(tree, "ls-files").split("\n"), [".gitignore", "Makefile", "page.txt"]);
    // The links to what git does not hold; none to a folder the repository lacks.
    for (const l of ["node_modules", "external"]) {
      assert.ok(lstatSync(path.join(tree, l)).isSymbolicLink(), l);
      assert.equal(readlinkSync(path.join(tree, l)), path.join(repo, l));
    }
    assert.ok(!existsSync(path.join(tree, ".toolchain")));
    assert.equal(
      readFileSync(path.join(tree, "external/source/file.txt"), "utf8"),
      "an outside source\n",
    );
    assert.ok(existsSync(path.join(work, MARK)));
    // Laid again from another commit, the folder it made is replaced.
    const again = lay(["--repo", repo, "--commit", second, "--work", work]);
    assert.equal(again.status, 0, again.stdout + again.stderr);
    assert.equal(readFileSync(path.join(tree, "page.txt"), "utf8"), "second\n");
    assert.ok(existsSync(path.join(tree, "later.txt")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("paths on the command line are taken from the current folder", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "webmush-tree-cwd-"));
  try {
    const { first } = repository(dir);
    const r = lay(["--repo", "repo", "--commit", first, "--work", "work"], dir);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const tree = /** @type {string} */ (r.stdout.trim().split("\n").pop());
    assert.equal(realpathSync(tree), realpathSync(path.join(dir, "work", "tree")));
    assert.equal(readFileSync(path.join(tree, "page.txt"), "utf8"), "first\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an unknown commit, a short hash and a folder that is not a repository are refused", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "webmush-tree-bad-"));
  try {
    const { repo, first } = repository(dir);
    const work = path.join(dir, "work");
    const unknown = lay(["--repo", repo, "--commit", "0".repeat(40), "--work", work]);
    assert.equal(unknown.status, 2, unknown.stdout + unknown.stderr);
    assert.match(unknown.stderr, /^tree: the commit 0{40} is not in /m);
    const short = lay(["--repo", repo, "--commit", first.slice(0, 12), "--work", work]);
    assert.equal(short.status, 2);
    assert.match(short.stderr, /full commit hash \(40 or 64 hex digits\)/);
    const plain = path.join(dir, "plain");
    mkdirSync(plain);
    const notRepo = lay(["--repo", plain, "--commit", first, "--work", work]);
    assert.equal(notRepo.status, 2);
    assert.match(notRepo.stderr, /is not a git repository/);
    const nowhere = lay(["--repo", path.join(dir, "absent"), "--commit", first, "--work", work]);
    assert.equal(nowhere.status, 2, nowhere.stderr);
    assert.match(nowhere.stderr, /^tree: .*absent is not a git repository/m);
    // A folder inside a repository is not that repository.
    const inside = lay(["--repo", path.join(repo, "dist"), "--commit", first, "--work", work]);
    assert.equal(inside.status, 2);
    assert.match(inside.stderr, /is not a git repository/);
    // Nothing was laid by any of them.
    assert.ok(!existsSync(work));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a work folder it did not make is not replaced", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "webmush-tree-claim-"));
  try {
    const { repo, first } = repository(dir);
    const work = path.join(dir, "work");
    put(work, "tree/keep.txt", "someone else's\n");
    const r = lay(["--repo", repo, "--commit", first, "--work", work]);
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /is not empty and was not made by this tool/);
    assert.equal(readFileSync(path.join(work, "tree/keep.txt"), "utf8"), "someone else's\n");
    assert.ok(!existsSync(path.join(work, MARK)));
    // Nor a folder that holds the repository.
    const around = lay(["--repo", repo, "--commit", first, "--work", dir]);
    assert.equal(around.status, 2);
    assert.match(around.stderr, /holds the repository/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a source tree is copied without what git does not hold", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "webmush-tree-src-"));
  try {
    const { repo } = repository(dir);
    const work = path.join(dir, "work");
    const r = lay(["--repo", repo, "--source", repo, "--work", work]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const tree = path.join(work, "tree");
    assert.equal(readFileSync(path.join(tree, "page.txt"), "utf8"), "working\n");
    assert.ok(!existsSync(path.join(tree, "dist")));
    assert.ok(lstatSync(path.join(tree, "node_modules")).isSymbolicLink());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a source tree may hold the work folder in its own dist/", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "webmush-tree-self-"));
  try {
    const { repo } = repository(dir);
    const work = path.join(repo, "dist", "release-work");
    const r = lay(["--repo", repo, "--source", repo, "--work", work]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const tree = path.join(work, "tree");
    assert.equal(readFileSync(path.join(tree, "page.txt"), "utf8"), "working\n");
    assert.ok(!existsSync(path.join(tree, "dist")));
    // Laid again over the first: the tree from before is not copied into itself.
    const again = lay(["--repo", repo, "--source", repo, "--work", work]);
    assert.equal(again.status, 0, again.stdout + again.stderr);
    assert.ok(!existsSync(path.join(tree, "dist")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the command line needs the repository, the work folder and one of commit and source", () => {
  assert.match(parseArgs(["--work", "w", "--commit", "a"]).problem, /--repo is required/);
  assert.match(parseArgs(["--repo", "r", "--commit", "a"]).problem, /--work is required/);
  assert.match(parseArgs(["--repo", "r", "--work", "w"]).problem, /exactly one/);
  assert.match(
    parseArgs(["--repo", "r", "--work", "w", "--commit", "a", "--source", "s"]).problem,
    /exactly one/,
  );
  assert.deepEqual(parseArgs(["--bogus"]), { problem: 'unknown argument "--bogus"' });
});
