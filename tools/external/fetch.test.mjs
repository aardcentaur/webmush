// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Offline tests of the fetcher: git sources are local repositories made in a
// temporary folder and named by path; downloads go through an injected
// function.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ARCHIVE_RECORD, OWN_LIST, readList, run, SOURCES_SHA256, validateList } from "./fetch.mjs";

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
};

/** @param {string[]} args @param {string} cwd */
function git(args, cwd) {
  const r = spawnSync("git", ["-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    env: ENV,
  });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

/** @param {string} s */
const sha = (s) => createHash("sha256").update(s).digest("hex");

/** A temporary folder, removed after the test. @param {import("node:test").TestContext} t */
function scratch(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "webmush-external-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A source repository with two commits; returns its path and both commits. */
function sourceRepo(/** @type {string} */ root) {
  const dir = path.join(root, "upstream");
  mkdirSync(dir);
  git(["init", "-q", "-b", "main"], dir);
  writeFileSync(path.join(dir, "a.c"), "int a;\n");
  git(["add", "a.c"], dir);
  git(["commit", "-q", "-m", "first"], dir);
  const first = git(["rev-parse", "HEAD"], dir);
  writeFileSync(path.join(dir, "a.c"), "int a = 2;\n");
  git(["commit", "-q", "-am", "second"], dir);
  const second = git(["rev-parse", "HEAD"], dir);
  return { dir, first, second };
}

/** Writes a list file. @param {string} root @param {unknown} list */
function writeList(root, list) {
  const file = path.join(root, "list.json");
  writeFileSync(file, JSON.stringify(list));
  return file;
}

/** Runs the fetcher and collects its lines. @param {Parameters<typeof run>[0]} o */
async function go(o) {
  /** @type {string[]} */
  const lines = [];
  const status = await run({
    allowLocalGit: true,
    sourcesCheck: false,
    ...o,
    log: (l) => lines.push(l),
  });
  return { status, lines, text: lines.join("\n") };
}

const C40 = "0123456789abcdef0123456789abcdef01234567";
const H64 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

test("list validation names each entry and each problem", () => {
  /** @param {unknown} list @param {RegExp} re */
  const bad = (list, re) => assert.throws(() => validateList(list), re);
  bad([], /not a JSON object/);
  bad({ sources: [], extra: 1 }, /the list: unknown key "extra"/);
  bad({}, /the list: missing key "sources"/);
  bad(
    { sources: [{ name: "a", git: "https://x/y.git", commit: C40, branch: "m" }] },
    /entry 1 \("a"\): unknown key "branch"/,
  );
  bad(
    { sources: [{ name: "a", git: "https://x/y.git" }] },
    /entry 1 \("a"\): missing key "commit"/,
  );
  bad(
    { sources: [{ name: "a", git: "https://x/y.git", commit: "abc123" }] },
    /entry 1 \("a"\): "commit" is not 40 or 64/,
  );
  bad(
    { sources: [{ name: "a", git: "https://x/y.git", commit: C40.toUpperCase() }] },
    /"commit" is not 40 or 64/,
  );
  bad(
    { sources: [{ name: "a/b", git: "https://x/y.git", commit: C40 }] },
    /entry 1 \("a\/b"\): "name" must be a plain folder name/,
  );
  bad(
    { sources: [{ name: "a\\b", git: "https://x/y.git", commit: C40 }] },
    /"name" must be a plain folder name/,
  );
  bad(
    { sources: [{ name: "..", git: "https://x/y.git", commit: C40 }] },
    /"name" must be a plain folder name/,
  );
  bad(
    { sources: [{ name: "a", git: "http://x/y.git", commit: C40 }] },
    /entry 1 \("a"\): "git" is not an https:\/\/ URL/,
  );
  bad(
    { sources: [{ name: "a", git: "/some/path", commit: C40 }] },
    /"git" is not an https:\/\/ URL/,
  );
  bad(
    { sources: [{ name: "a", git: "https://x/y.git", commit: C40, files: [] }] },
    /has more than one of "git", "files" and "archive"/,
  );
  bad({ sources: [{ name: "a" }] }, /entry 1 \("a"\): has none of "git", "files" and "archive"/);
  bad(
    { sources: [{ name: "z", archive: "https://x/z.zip", sha256: H64 }] },
    /"archive" is not an https:\/\/ URL of a \.tar\.gz file/,
  );
  bad(
    { sources: [{ name: "z", archive: "https://x/z.tar.gz", sha256: "00" }] },
    /entry 1 \("z"\): "sha256" is not 64 lower-case hex digits/,
  );
  bad(
    {
      sources: [
        { name: "a", git: "https://x/y.git", commit: C40 },
        {
          name: "a",
          git: "https://x/z.git",
          commit: C40,
        },
      ],
    },
    /entry 2 \("a"\): the name is used twice/,
  );
  bad(
    { sources: [{ name: "m", files: [{ url: "ftp://x/m.c", to: "m.c", sha256: H64 }] }] },
    /entry 1 \("m"\), file 1: "url" is not an https:\/\/ URL/,
  );
  bad(
    { sources: [{ name: "m", files: [{ url: "https://x/m.c", to: "m.c", sha256: "00" }] }] },
    /entry 1 \("m"\), file 1: "sha256" is not 64/,
  );
  bad(
    { sources: [{ name: "m", files: [{ url: "https://x/m.c", to: "d/m.c", sha256: H64 }] }] },
    /file 1: "to" must be a plain file name/,
  );
  bad(
    { sources: [{ name: "m", files: [{ url: "https://x/m.c", sha256: H64 }] }] },
    /file 1: missing key "to"/,
  );
  bad(
    {
      sources: [{ name: "m", files: [{ url: "https://x/m.c", to: "m.c", sha256: H64, size: 3 }] }],
    },
    /file 1: unknown key "size"/,
  );
  bad({ sources: [{ name: "m", files: [] }] }, /entry 1 \("m"\): "files" is not a non-empty array/);
  // A 64-digit commit (a SHA-256 repository) is accepted.
  assert.equal(
    validateList({ sources: [{ name: "a", git: "https://x/y.git", commit: H64 }] }).length,
    1,
  );
  // A local path is accepted only when asked for (the tests).
  assert.equal(
    validateList({ sources: [{ name: "a", git: "/p", commit: C40 }] }, { allowLocalGit: true })
      .length,
    1,
  );
});

test("an invalid list stops the run with status 1", async (t) => {
  const root = scratch(t);
  const list = writeList(root, { sources: [{ name: "a", git: "http://x", commit: C40 }] });
  const r = await go({ list, target: path.join(root, "ext") });
  assert.equal(r.status, 1);
  assert.match(r.text, /entry 1 \("a"\): "git" is not an https:\/\/ URL/);
  assert.equal(existsSync(path.join(root, "ext")), false);
});

test("a git source: absent, fetched, then present; --check before and after", async (t) => {
  const root = scratch(t);
  const up = sourceRepo(root);
  const target = path.join(root, "ext");
  const list = writeList(root, { sources: [{ name: "lib", git: up.dir, commit: up.first }] });

  let r = await go({ list, target, check: true });
  assert.equal(r.status, 1);
  assert.equal(r.text, "lib: absent");
  assert.equal(existsSync(target), false, "--check makes nothing");

  r = await go({ list, target });
  assert.equal(r.status, 0, r.text);
  assert.equal(r.text, `lib: fetched (git, commit ${up.first})`);
  const dir = path.join(target, "lib");
  assert.equal(git(["rev-parse", "HEAD"], dir), up.first);
  assert.equal(readFileSync(path.join(dir, "a.c"), "utf8"), "int a;\n");
  assert.deepEqual(readdirSync(target), ["lib"], "no temporary folder is left");

  r = await go({ list, target });
  assert.equal(r.status, 0);
  assert.equal(r.text, `lib: present (git, commit ${up.first})`);

  r = await go({ list, target, check: true });
  assert.equal(r.status, 0);
  assert.equal(r.text, `lib: present (git, commit ${up.first})`);
});

test("a server that refuses a fetch by commit gets a full fetch instead", async (t) => {
  const root = scratch(t);
  const up = sourceRepo(root);
  const target = path.join(root, "ext");
  // The first commit is not a branch tip; the old protocol refuses to send it by name.
  const list = writeList(root, { sources: [{ name: "lib", git: up.dir, commit: up.first }] });
  const gitEnv = {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "protocol.version",
    GIT_CONFIG_VALUE_0: "0",
  };
  const r = await go({ list, target, gitEnv });
  assert.equal(r.status, 0, r.text);
  assert.equal(git(["rev-parse", "HEAD"], path.join(target, "lib")), up.first);
});

test("a commit that the source does not have fails and leaves nothing", async (t) => {
  const root = scratch(t);
  const up = sourceRepo(root);
  const target = path.join(root, "ext");
  const list = writeList(root, { sources: [{ name: "lib", git: up.dir, commit: C40 }] });
  const r = await go({ list, target });
  assert.equal(r.status, 1);
  assert.match(r.text, /^lib: fetch failed: .*nothing was moved$/);
  assert.deepEqual(readdirSync(target), []);
});

test("another commit checked out is refused and nothing is changed", async (t) => {
  const root = scratch(t);
  const up = sourceRepo(root);
  const target = path.join(root, "ext");
  mkdirSync(target);
  const dir = path.join(target, "lib");
  git(["clone", "-q", up.dir, dir], root);
  const list = writeList(root, { sources: [{ name: "lib", git: up.dir, commit: up.first }] });

  for (const check of [false, true]) {
    const r = await go({ list, target, check });
    assert.equal(r.status, 1);
    assert.match(r.text, new RegExp(`lib: wrong: HEAD is ${up.second}, the list says ${up.first}`));
    if (!check) assert.match(r.text, /nothing was changed/);
    assert.equal(git(["rev-parse", "HEAD"], dir), up.second);
    assert.equal(readFileSync(path.join(dir, "a.c"), "utf8"), "int a = 2;\n");
  }
});

test("local changes are refused and kept", async (t) => {
  const root = scratch(t);
  const up = sourceRepo(root);
  const target = path.join(root, "ext");
  const list = writeList(root, { sources: [{ name: "lib", git: up.dir, commit: up.second }] });
  assert.equal((await go({ list, target })).status, 0);
  const file = path.join(target, "lib", "a.c");

  writeFileSync(file, "edited\n");
  let r = await go({ list, target });
  assert.equal(r.status, 1);
  assert.match(r.text, /lib: wrong: 1 file has local changes/);
  assert.match(r.text, /nothing was changed/);
  assert.equal(readFileSync(file, "utf8"), "edited\n");

  writeFileSync(file, "int a = 2;\n");
  writeFileSync(path.join(target, "lib", "new.c"), "x\n");
  r = await go({ list, target, check: true });
  assert.equal(r.status, 1);
  assert.match(r.text, /lib: wrong: 1 file has local changes or is untracked/);
  assert.equal(existsSync(path.join(target, "lib", "new.c")), true);
});

test("a folder that is not a checkout of its own, or a plain file, is wrong", async (t) => {
  const root = scratch(t);
  const up = sourceRepo(root);
  // The target lies inside a git repository, as external/ lies inside this one.
  const outer = path.join(root, "outer");
  mkdirSync(outer);
  git(["init", "-q"], outer);
  const target = path.join(outer, "ext");
  mkdirSync(path.join(target, "lib"), { recursive: true });
  writeFileSync(path.join(target, "lib", "a.c"), "int a;\n");
  writeFileSync(path.join(target, "other"), "a file\n");
  const list = writeList(root, {
    sources: [
      { name: "lib", git: up.dir, commit: up.first },
      { name: "other", files: [{ url: "https://x/o", to: "o", sha256: H64 }] },
    ],
  });
  const r = await go({ list, target });
  assert.equal(r.status, 1);
  assert.match(r.text, /lib: wrong: .* is not a git checkout of its own/);
  assert.match(r.text, /other: wrong: .* exists and is not a folder/);
  assert.equal(readFileSync(path.join(target, "other"), "utf8"), "a file\n");
  assert.deepEqual(readdirSync(path.join(target, "lib")), ["a.c"]);
});

test("a files source: fetched through the given download, then present", async (t) => {
  const root = scratch(t);
  const target = path.join(root, "ext");
  const body = { "https://x/m.c": "int md5;\n", "https://x/m.h": "int md5(void);\n" };
  const list = writeList(root, {
    sources: [
      {
        name: "md5",
        files: [
          { url: "https://x/m.c", to: "md5.c", sha256: sha(body["https://x/m.c"]) },
          { url: "https://x/m.h", to: "md5.h", sha256: sha(body["https://x/m.h"]) },
        ],
      },
    ],
  });
  /** @type {string[]} */
  const asked = [];
  const download = (/** @type {string} */ url) => {
    asked.push(url);
    return Promise.resolve(
      new TextEncoder().encode(/** @type {Record<string, string>} */ (body)[url]),
    );
  };
  let r = await go({ list, target, download });
  assert.equal(r.status, 0, r.text);
  assert.equal(r.text, "md5: fetched (files, SHA-256 as listed)");
  assert.deepEqual(asked, ["https://x/m.c", "https://x/m.h"]);
  assert.equal(readFileSync(path.join(target, "md5", "md5.c"), "utf8"), "int md5;\n");
  assert.deepEqual(readdirSync(target), ["md5"]);

  r = await go({ list, target, download, check: true });
  assert.equal(r.status, 0);
  assert.equal(r.text, "md5: present (files, 2 files, SHA-256 as listed)");
  assert.equal(asked.length, 2, "nothing is downloaded when present");

  // A file there with another hash is refused and kept.
  writeFileSync(path.join(target, "md5", "md5.h"), "changed\n");
  r = await go({ list, target, download });
  assert.equal(r.status, 1);
  assert.match(r.text, /md5: wrong: md5\.h has SHA-256 [0-9a-f]{64}, the list says/);
  assert.match(r.text, /nothing was changed/);
  assert.equal(readFileSync(path.join(target, "md5", "md5.h"), "utf8"), "changed\n");
  assert.equal(asked.length, 2);
});

test("an archive source: unpacked through the given download, then present", async (t) => {
  const root = scratch(t);
  // A gzipped tar file with one folder at its top, as releases are published.
  mkdirSync(path.join(root, "pkg-1.0", "src"), { recursive: true });
  writeFileSync(path.join(root, "pkg-1.0", "README"), "pkg\n");
  writeFileSync(path.join(root, "pkg-1.0", "src", "a.c"), "int a;\n");
  const made = spawnSync("tar", ["-czf", "pkg-1.0.tar.gz", "pkg-1.0"], { cwd: root });
  assert.equal(made.status, 0);
  const tarball = readFileSync(path.join(root, "pkg-1.0.tar.gz"));
  const hash = createHash("sha256").update(tarball).digest("hex");
  const target = path.join(root, "ext");
  const url = "https://x/pkg-1.0.tar.gz";
  const list = writeList(root, { sources: [{ name: "pkg", archive: url, sha256: hash }] });
  let asked = 0;
  const download = () => (asked++, Promise.resolve(new Uint8Array(tarball)));

  let r = await go({ list, target, download });
  assert.equal(r.status, 0, r.text);
  assert.equal(r.text, "pkg: fetched (archive, SHA-256 as listed)");
  assert.equal(readFileSync(path.join(target, "pkg", "src", "a.c"), "utf8"), "int a;\n");
  assert.equal(readFileSync(path.join(target, "pkg", ARCHIVE_RECORD), "utf8"), `${hash}\n`);
  assert.deepEqual(readdirSync(target), ["pkg"]);

  r = await go({ list, target, download, check: true });
  assert.equal(r.status, 0);
  assert.equal(r.text, "pkg: present (archive, SHA-256 as listed)");
  assert.equal(asked, 1, "nothing is downloaded when present");

  // Another archive listed: what is there is refused and kept.
  const other = writeList(root, { sources: [{ name: "pkg", archive: url, sha256: H64 }] });
  r = await go({ list: other, target, download });
  assert.equal(r.status, 1);
  assert.match(r.text, /pkg: wrong: unpacked from SHA-256 [0-9a-f]{64}, the list says/);
  assert.equal(readFileSync(path.join(target, "pkg", "src", "a.c"), "utf8"), "int a;\n");

  // A download with another hash is refused before anything is unpacked.
  const fresh = path.join(root, "ext2");
  r = await go({ list: other, target: fresh, download });
  assert.equal(r.status, 1);
  assert.match(r.text, /pkg: fetch failed: .* has SHA-256 [0-9a-f]{64}, the list says/);
  assert.deepEqual(readdirSync(fresh), []);
});

test("a download with the wrong hash is refused before anything is moved", async (t) => {
  const root = scratch(t);
  const target = path.join(root, "ext");
  const list = writeList(root, {
    sources: [
      {
        name: "md5",
        files: [{ url: "https://x/m.c", to: "md5.c", sha256: sha("good\n") }],
      },
    ],
  });
  const r = await go({
    list,
    target,
    download: () => Promise.resolve(new TextEncoder().encode("bad\n")),
  });
  assert.equal(r.status, 1);
  assert.match(
    r.text,
    /md5: fetch failed: https:\/\/x\/m\.c has SHA-256 [0-9a-f]{64}, the list says/,
  );
  assert.deepEqual(readdirSync(target), [], "neither the folder nor a temporary one is left");
});

test("only temporary folders this script made are removed", async (t) => {
  const root = scratch(t);
  const target = path.join(root, "ext");
  const ours = path.join(target, ".fetch-md5-0123456789ab");
  const theirs = path.join(target, ".fetch-somebody-else");
  mkdirSync(path.join(ours, "work"), { recursive: true });
  writeFileSync(
    path.join(ours, ".made-by-tools-external-fetch"),
    "a temporary folder of tools/external/fetch.mjs\n",
  );
  mkdirSync(theirs);
  const list = writeList(root, {
    sources: [
      {
        name: "md5",
        files: [{ url: "https://x/m.c", to: "md5.c", sha256: sha("good\n") }],
      },
    ],
  });
  const download = () => Promise.resolve(new TextEncoder().encode("good\n"));

  const c = await go({ list, target, download, check: true });
  assert.equal(c.status, 1);
  assert.equal(existsSync(ours), true, "--check removes nothing");

  const r = await go({ list, target, download });
  assert.equal(r.status, 0, r.text);
  assert.match(r.text, /removed \.fetch-md5-0123456789ab/);
  assert.equal(existsSync(ours), false);
  assert.equal(existsSync(theirs), true);
});

test("the checksums of vm/sources.sha256 under external/ are checked when asked", async (t) => {
  const root = scratch(t);
  const target = path.join(root, "ext");
  const sums = path.join(root, "sums");
  const list = writeList(root, {
    sources: [
      {
        name: "md5",
        files: [{ url: "https://x/m.c", to: "md5.c", sha256: sha("good\n") }],
      },
    ],
  });
  const download = () => Promise.resolve(new TextEncoder().encode("good\n"));
  writeFileSync(sums, `${sha("lua\n")}  third_party/x.c\n${sha("good\n")}  external/md5/md5.c\n`);
  let r = await go({ list, target, download, sourcesCheck: true, sumsFile: sums });
  assert.equal(r.status, 0, r.text);
  assert.match(r.text, /vm\/sources\.sha256: 1 of 1 files under external\/ match$/);

  writeFileSync(sums, `${sha("good\n")}  external/md5/md5.c\n${sha("x\n")}  external/md5/md5.h\n`);
  r = await go({ list, target, download, check: true, sourcesCheck: true, sumsFile: sums });
  assert.equal(r.status, 1);
  assert.match(
    r.text,
    /1 of 2 files under external\/ match; these do not: external\/md5\/md5\.h \(missing\)/,
  );
});

test("the repository's own external.json is valid and agrees with vm/sources.sha256", () => {
  const entries = readList(OWN_LIST);
  const names = entries.map((e) => e.name);
  assert.deepEqual(names, [
    "mushclient",
    "mushclient-fiendish",
    "gavinhoward-bc",
    "lua-5.1.4",
    "LuaBitOp-1.0.3",
    "luasocket-3.1.0",
    "lua5.1-tests",
    "liberation-fonts-ttf-2.1.5",
  ]);
  const sums = new Map();
  for (const line of readFileSync(SOURCES_SHA256, "utf8").split("\n")) {
    const m = /^([0-9a-f]{64}) {2}(.+)$/.exec(line);
    if (m) sums.set(m[2], m[1]);
  }
  // Every folder that vm/sources.sha256 reads under external/ has an entry.
  for (const p of sums.keys()) {
    if (p.startsWith("external/")) assert.ok(names.includes(p.split("/")[1]), p);
  }
});
