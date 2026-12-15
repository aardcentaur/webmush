// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// from-tree.mjs on a small invented repository: the tree it lays (the
// commit, or a source tree), the version it tells the build, and the
// options and environment it gives the tree's own release.mjs or
// service.mjs, which here are stand-ins that run the tree's make build and
// record what they were given.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseArgs, placeProblem } from "./from-tree.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SCRIPT = fileURLToPath(new URL("./from-tree.mjs", import.meta.url));
const HOST = "webmush.example.org";

/** Writes `files` (path -> text) under `dir`. */
function lay(dir, files) {
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    writeFileSync(path.join(dir, p), text);
  }
}

/** A stand-in for the tree's release.mjs or service.mjs. */
const standIn = (name) =>
  [
    'import fs from "node:fs";',
    'import path from "node:path";',
    'import { spawnSync } from "node:child_process";',
    'const root = path.resolve(import.meta.dirname, "../..");',
    'const made = spawnSync("make", ["-C", root, "build"], { stdio: "inherit" });',
    "if (made.status !== 0) process.exit(1);",
    "const a = process.argv.slice(2);",
    'const out = a[a.indexOf("--out") + 1];',
    "fs.mkdirSync(out, { recursive: true });",
    "fs.writeFileSync(path.join(out, 'asked.json'), JSON.stringify({",
    `  script: ${JSON.stringify(name)}, args: a, cwd: process.cwd(),`,
    "  cargoTarget: process.env.CARGO_TARGET_DIR, version: process.env.WEBMUSH_BUILD_VERSION ?? null,",
    "  rules: fs.readFileSync(a[a.indexOf('--rules') + 1], 'utf8'),",
    "  page: fs.readFileSync(path.join(root, 'dist/web/ui/index.html'), 'utf8'),",
    "  build: JSON.parse(fs.readFileSync(path.join(root, 'dist/web/build.json'), 'utf8')) }));",
    "",
  ].join("\n");

/** An invented source tree whose make build writes the client's page and build.json. */
function inventTree(dir) {
  lay(dir, {
    Makefile: [
      "build:",
      "\tmkdir -p dist/web/ui",
      "\tcp page.html dist/web/ui/index.html",
      `\t"${process.execPath}" write-about.mjs`,
      "",
    ].join("\n"),
    "page.html": "<p>committed page</p>\n",
    LICENSE: "an invented license\n",
    "THIRD_PARTY_NOTICES.txt": "invented notices\n",
    "package.json": JSON.stringify({ name: "invented", version: "9.9.9-tree" }),
    "write-about.mjs": [
      'import { writeAboutFiles } from "./tools/build/about-files.mjs";',
      "const r = writeAboutFiles(process.cwd(), 'dist/web', new Date(0));",
      "if (r.errors.length) { console.error(r.errors); process.exit(1); }",
      "",
    ].join("\n"),
    "tools/bundle/midgaard.json": '{ "invented": "rules" }\n',
    "tools/release/release.mjs": standIn("release"),
    "tools/release/service.mjs": standIn("service"),
    "external/stock.txt": "an invented stock install\n",
  });
  for (const f of ["tools/build/about-files.mjs", "ui/about.ts"]) {
    mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    copyFileSync(path.join(ROOT, f), path.join(dir, f));
  }
}

function git(dir, ...args) {
  const r = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-C", dir, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "test",
      GIT_AUTHOR_EMAIL: "test@example.org",
      GIT_COMMITTER_NAME: "test",
      GIT_COMMITTER_EMAIL: "test@example.org",
    },
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

function fromTree(args, cwd) {
  const env = { ...process.env };
  delete env.WEBMUSH_BUILD_VERSION;
  env.CARGO_TARGET_DIR = "/not/this/one";
  return spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", SCRIPT, ...args], {
    encoding: "utf8",
    cwd,
    env,
  });
}

const RELEASE = [
  "--rules",
  "tools/bundle/midgaard.json",
  "--as",
  "midgaardrelease",
  "--local-as",
  "midgaardlocal",
  "--out",
  "dist/release",
];

test("a release of the committed tree: the commit's version, the tree's own script, the options it is given", () => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "webmush-from-tree-")));
  try {
    const repo = path.join(dir, "repo");
    inventTree(repo);
    writeFileSync(path.join(repo, ".gitignore"), "/external/\n/dist/\n");
    git(repo, "init", "-q");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "invented");
    const commit = git(repo, "rev-parse", "HEAD");
    // A working change that must not reach the build.
    writeFileSync(path.join(repo, "page.html"), "<p>working page</p>\n");
    const work = path.join(repo, "dist/release-work");
    const r = fromTree(["release", "--repo", repo, "--work", work, "--", ...RELEASE], repo);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, new RegExp(`^midgaardrelease: building commit ${commit}$`, "m"));
    assert.match(
      r.stdout,
      /^midgaardrelease: the working tree has uncommitted changes; they are not in this release$/m,
    );
    assert.match(r.stdout, new RegExp(`^midgaardrelease: built commit ${commit}$`, "m"));
    const asked = JSON.parse(readFileSync(path.join(repo, "dist/release/asked.json"), "utf8"));
    assert.equal(asked.script, "release");
    // The tree's own script, from the caller's folder, with the tree's rules
    // file and a stage in the work folder, both as paths from there.
    assert.equal(asked.cwd, repo);
    assert.deepEqual(asked.args, [
      "--rules",
      "dist/release-work/tree/tools/bundle/midgaard.json",
      "--as",
      "midgaardrelease",
      "--local-as",
      "midgaardlocal",
      "--out",
      "dist/release",
      "--stage",
      "dist/release-work/stage",
    ]);
    assert.equal(asked.rules, '{ "invented": "rules" }\n');
    assert.equal(asked.cargoTarget, path.join(work, "target"));
    assert.equal(asked.version, commit.slice(0, 7));
    assert.equal(asked.build.version, commit.slice(0, 7));
    assert.equal(asked.page, "<p>committed page</p>\n");
    // What git does not hold is linked from the repository.
    assert.ok(existsSync(path.join(work, "tree/external/stock.txt")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a service from a source tree keeps that tree's version and leaves out what is not in git", () => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "webmush-from-tree-src-")));
  try {
    const repo = path.join(dir, "repo");
    const src = path.join(dir, "src");
    mkdirSync(repo);
    lay(repo, { "external/stock.txt": "an invented stock install\n" });
    inventTree(src);
    rmSync(path.join(src, "external"), { recursive: true });
    lay(src, { "dist/web/stale.txt": "stale\n", "proxy/target/x": "stale\n" });
    const work = path.join(dir, "work");
    const args = [
      "--rules",
      "tools/bundle/midgaard.json",
      "--as",
      "midgaardservice",
      "--local-as",
      "midgaardlocal",
      "--out",
      "out",
      "--host",
      HOST,
      "--target",
      "x86_64-unknown-linux-musl",
      "--distro",
      "rhel",
    ];
    const r = fromTree(
      ["service", "--source", src, "--repo", repo, "--work", work, "--", ...args],
      dir,
    );
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /building the source tree .* \(not a commit/);
    assert.match(r.stdout, /^midgaardservice: built from the source tree$/m);
    const asked = JSON.parse(readFileSync(path.join(dir, "out/asked.json"), "utf8"));
    assert.equal(asked.script, "service");
    assert.deepEqual(asked.args, [
      ...args.slice(0, 1),
      "work/tree/tools/bundle/midgaard.json",
      ...args.slice(2),
      "--stage",
      "work/stage",
    ]);
    assert.equal(asked.version, null);
    assert.equal(asked.build.version, "9.9.9-tree");
    assert.ok(!existsSync(path.join(work, "tree/dist/web/stale.txt")));
    assert.ok(!existsSync(path.join(work, "tree/proxy/target")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a service's bad host name, user or folder stops it before the tree is laid", () => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "webmush-from-tree-bad-")));
  try {
    const work = path.join(dir, "work");
    const base = [
      "service",
      "--work",
      work,
      "--",
      "--rules",
      "tools/bundle/midgaard.json",
      "--as",
      "midgaardservice",
      "--local-as",
      "midgaardlocal",
      "--out",
      path.join(dir, "out"),
      "--target",
      "x86_64-unknown-linux-musl",
      "--distro",
      "debian",
    ];
    for (const extra of [
      [],
      ["--host", "https://webmush.example.org"],
      ["--host", "x.org:80"],
      ["--host", HOST, "--user", "root"],
      ["--host", HOST, "--dir", "/tmp/x"],
    ]) {
      const r = fromTree([...base, ...extra], dir);
      assert.equal(r.status, 2, r.stdout + r.stderr);
      assert.match(r.stderr, /^midgaardservice: /m);
      assert.ok(!existsSync(work), extra.join(" "));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the folders: never the running clients', never around the repository; the command line", () => {
  const repo = "/r/webmush";
  assert.equal(placeProblem("/r/webmush/dist/release", "/r/webmush/dist/release-work", repo), null);
  assert.equal(
    placeProblem("/r/webmush/dist/service/midgaard", "/r/webmush/dist/release-work", repo),
    null,
  );
  assert.match(
    /** @type {string} */ (placeProblem("/r/webmush/dist/midgaard/x", "/w", repo)),
    /dist\/midgaard/,
  );
  assert.match(/** @type {string} */ (placeProblem("/r", "/w", repo)), /holds the repository/);
  assert.match(/** @type {string} */ (placeProblem("/r/webmush/dist", "/w", repo)), /dist itself/);
  assert.match(/** @type {string} */ (placeProblem("/o/a", "/o", repo)), /apart/);
  assert.deepEqual(parseArgs(["build", "--"]), {
    problem: 'the first argument is release or service, not "build"',
  });
  assert.deepEqual(parseArgs(["release", "--bogus", "x", "--", ...RELEASE]), {
    problem: 'unknown argument "--bogus"',
  });
  assert.deepEqual(parseArgs(["release", ...RELEASE]), {
    problem: "the script's options follow --",
  });
  assert.deepEqual(parseArgs(["release", "--", ...RELEASE, "--stage", "x"]), {
    problem: "--stage is this tool's to give",
  });
  // A place it refuses is refused before anything is laid.
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "webmush-from-tree-place-")));
  try {
    const r = fromTree(
      ["release", "--repo", dir, "--work", path.join(dir, "w"), "--", ...RELEASE.slice(0, -1), dir],
      dir,
    );
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /holds the repository/);
    assert.ok(!existsSync(path.join(dir, "w")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
