// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// release.mjs run on an invented tree whose tools are stand-ins (see
// test-tree.mjs): the steps, in order, with the arguments and folders each
// is given, and the step a failure is named by.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { cargoTargetOf, parseArgs, parseOptions, RELEASE_OPTIONS } from "./release.mjs";
import { inventTree, NATIVE, readLog, runMain, walk, writeRules } from "./test-tree.mjs";

const SCRIPT = fileURLToPath(new URL("./release.mjs", import.meta.url));
const TARGET = "x86_64-unknown-linux-musl";

/** A temporary folder with an invented tree in it and a rules file beside. */
function setUp() {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "webmush-release-")));
  const root = path.join(dir, "tree");
  inventTree(root);
  writeRules(path.join(dir, "rules", "mine.json"));
  return { dir, root, log: path.join(dir, "log.jsonl") };
}

function release(t, args, extraEnv = {}) {
  return runMain(SCRIPT, args, { root: t.root }, t.dir, {
    ...process.env,
    STANDIN_LOG: t.log,
    CARGO_TARGET_DIR: path.join(t.dir, "target"),
    WEBMUSH_SINGLE_WEB_DIR: "/somewhere/else",
    ...extraEnv,
  });
}

const ARGS = [
  "--rules",
  "rules/mine.json",
  "--as",
  "minerelease",
  "--local-as",
  "minelocal",
  "--out",
  "dist/release",
  "--stage",
  "dist/stage",
  "--external",
  "lists/a.json",
  "--external",
  "lists/b.json=srcs",
];

test("a native release: every step in order, each with its arguments, then the conformance check", () => {
  const t = setUp();
  try {
    const r = release(t, ARGS);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const log = readLog(t.log);
    assert.deepEqual(
      log.map((e) => e.step),
      [
        "builder",
        "make build",
        "builder",
        "defaults",
        "build-program",
        "finish",
        "watchdog",
        "conformance",
      ],
    );
    const node = process.execPath;
    const tool = (p) => path.join(t.root, p);
    const ext = ["--external", "lists/a.json", "--external", "lists/b.json=srcs"];
    // The rules' check, as a build given to others, naming the local target.
    assert.deepEqual(log[0].args, [
      "--check",
      "rules/mine.json",
      "--as",
      "minelocal",
      "--distributed",
      ...ext,
    ]);
    // make build runs in the tree.
    assert.equal(log[1].cwd, t.root);
    // The client into the stage, from the tree's built client.
    assert.deepEqual(log[2].args, [
      "rules/mine.json",
      "--no-config",
      "--as",
      "minelocal",
      "--distributed",
      ...ext,
      "--web",
      tool("dist/web"),
      "--out",
      "dist/stage",
    ]);
    assert.deepEqual(log[3].args, [
      "rules/mine.json",
      "dist/stage/web",
      "dist/stage/defaults.toml",
    ]);
    // The program, native, with the stage's folder and defaults (not the
    // caller's own WEBMUSH_SINGLE_WEB_DIR).
    assert.deepEqual(log[4].args, ["webmush-single"]);
    assert.equal(log[4].web, path.join(t.dir, "dist/stage/web"));
    assert.equal(log[4].defaults, path.join(t.dir, "dist/stage/defaults.toml"));
    const program = path.join(t.dir, "target/release/webmush-single");
    assert.deepEqual(log[5].args, [
      "--as",
      "minerelease",
      "--bin",
      program,
      "--defaults",
      "dist/stage/defaults.toml",
      "--web",
      "dist/stage/web",
      "--out",
      "dist/release",
    ]);
    // The conformance check, under the watchdog with its limit.
    const file = `dist/release/webmush-testmud-${NATIVE}`;
    const check = [
      "--bin",
      file,
      "--static-bin",
      path.join(t.dir, "target/release/webmush-proxy"),
      "--web",
      "dist/stage/web",
      "--defaults",
      "dist/stage/defaults.toml",
    ];
    assert.deepEqual(log[6].args, [
      "--limit",
      "300",
      node,
      tool("proxy/conformance/single.mjs"),
      ...check,
    ]);
    assert.deepEqual(log[7].args, check);
    // Every tool but make ran from the caller's folder.
    for (const e of log.filter((x) => x.step !== "make build")) assert.equal(e.cwd, t.dir, e.step);
    assert.deepEqual(walk(path.join(t.dir, "dist/release")), [
      "LICENSE.txt",
      "README.txt",
      "SHA256SUMS",
      `webmush-testmud-${NATIVE}`,
    ]);
    assert.match(r.stdout, /^minerelease: finished native-test$/m);
    assert.match(r.stdout, /^minerelease: the release: dist\/release$/m);
  } finally {
    rmSync(t.dir, { recursive: true, force: true });
  }
});

test("a release for another platform goes into <out>/<target>, and the conformance check says why it is not run", () => {
  const t = setUp();
  try {
    const r = release(t, [...ARGS, "--target", TARGET]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const log = readLog(t.log);
    assert.deepEqual(
      log.map((e) => e.step),
      ["builder", "make build", "builder", "defaults", "build-program", "finish"],
    );
    assert.deepEqual(log[4].args, ["--target", TARGET, "webmush-single"]);
    assert.deepEqual(log[5].args.slice(-4), [
      "--out",
      `dist/release/${TARGET}`,
      "--target",
      TARGET,
    ]);
    assert.deepEqual(walk(path.join(t.dir, "dist/release")), [
      `${TARGET}/LICENSE.txt`,
      `${TARGET}/README.txt`,
      `${TARGET}/SHA256SUMS`,
      `${TARGET}/webmush-testmud-${TARGET}`,
    ]);
    const lines = r.stdout.split("\n").filter((l) => /conformance check/.test(l));
    assert.equal(lines.length, 1);
    assert.match(
      lines[0],
      new RegExp(
        `^minerelease: .*cannot run a program built for ${TARGET} on this machine; .*native build of the same sources`,
      ),
    );
  } finally {
    rmSync(t.dir, { recursive: true, force: true });
  }
});

test("a failing step stops the release, named, and nothing after it runs", () => {
  for (const [fail, name, before] of [
    ["builder", "the check of the rules", 1],
    ["make build", "make build", 2],
    ["defaults", "the built-in settings", 4],
    ["build-program", "the program's build", 5],
    ["finish", "finish", 6],
    ["conformance", "the conformance check", 8],
  ]) {
    const t = setUp();
    try {
      const r = release(t, ARGS, { STANDIN_FAIL: String(fail) });
      assert.equal(r.status, 1, `${fail}: ${r.stdout}${r.stderr}`);
      // make passes on a failing recipe as its own exit status 2.
      const status = fail === "make build" ? 2 : 3;
      assert.match(
        r.stderr,
        new RegExp(`^minerelease: ${name} failed \\(exit ${status}\\)$`, "m"),
        String(fail),
      );
      assert.equal(readLog(t.log).length, before, String(fail));
    } finally {
      rmSync(t.dir, { recursive: true, force: true });
    }
  }
});

test("the command line: what is required, what may repeat, and nothing unknown", () => {
  assert.deepEqual(parseArgs(ARGS), {
    rules: "rules/mine.json",
    as: "minerelease",
    "local-as": "minelocal",
    out: "dist/release",
    stage: "dist/stage",
    external: ["lists/a.json", "lists/b.json=srcs"],
  });
  for (const drop of ["--rules", "--as", "--local-as", "--out", "--stage"]) {
    const i = ARGS.indexOf(drop);
    const argv = [...ARGS.slice(0, i), ...ARGS.slice(i + 2)];
    assert.deepEqual(parseArgs(argv), { problem: `${drop} is required` });
  }
  assert.deepEqual(parseArgs([...ARGS, "--bogus", "x"]), { problem: 'unknown argument "--bogus"' });
  assert.deepEqual(parseArgs([...ARGS, "--target"]), { problem: "--target needs a value" });
  assert.deepEqual(parseArgs([...ARGS, "--out", "x"]), { problem: "--out is given twice" });
  assert.deepEqual(parseOptions([], RELEASE_OPTIONS), { problem: "--rules is required" });
  // A command line it cannot use: exit 2, the usage, nothing run.
  const t = setUp();
  try {
    const r = release(t, ARGS.slice(2));
    assert.equal(r.status, 2);
    assert.match(r.stderr, /--rules is required\nusage: node tools\/release\/release\.mjs --rules/);
    assert.deepEqual(readLog(t.log), []);
    const rel = release(t, ARGS, { CARGO_TARGET_DIR: "target" });
    assert.equal(rel.status, 2);
    assert.match(rel.stderr, /CARGO_TARGET_DIR is "target"; it must be an absolute path/);
    assert.deepEqual(readLog(t.log), []);
    assert.ok(!existsSync(path.join(t.dir, "dist")));
  } finally {
    rmSync(t.dir, { recursive: true, force: true });
  }
  assert.equal(cargoTargetOf("/t", {}), "/t/proxy/target");
  assert.equal(cargoTargetOf("/t", { CARGO_TARGET_DIR: "/c" }), "/c");
});
