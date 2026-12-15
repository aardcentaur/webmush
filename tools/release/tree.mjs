// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// A source tree to build in, laid out apart from the working files, which
// other work changes at any time:
//
//   node tools/release/tree.mjs --repo <repository>
//       (--commit <hash> | --source <tree>) --work <folder>
//
// With --commit it exports that commit of the repository (`git archive`;
// any full commit hash, 40 or 64 hex digits) into <work>/tree; with
// --source it copies that tree there instead (for trying work not yet
// committed, and for tests), leaving out build outputs and the folders that
// are not in git. The tree gets a git index of its own (the build lists its
// files through git), and links to what the build needs and git does not
// hold (node_modules, .toolchain, external) in the repository. It prints the
// tree's path as its last line.
//
// The work folder must be empty, absent, or one this tool or the release
// made (it carries a marker file): a folder it did not make is never
// replaced. Exits 2 with a plain message when the repository is not a git
// repository, the commit is not in it, or the work folder cannot be used.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The marker file in a work folder this tool made. */
export const MARK = ".webmush-release-work";
/** Folders of a source tree that are never copied: not in git, or build outputs. */
const SKIP_TOP = new Set([".git", "node_modules", ".toolchain", "external", "dist"]);
const SKIP_PATHS = new Set(["vm/build", "vm/dist"]);
/** What the build needs that git does not hold, linked from the repository. */
export const LINKED = ["node_modules", ".toolchain", "external"];
/** A full commit hash: SHA-1 (40 hex digits) or SHA-256 (64). */
const FULL_HASH = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** A problem that stops the tree being laid, with a plain message. */
export class TreeProblem extends Error {}
const stop = (s) => {
  throw new TreeProblem(s);
};

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { stdio: ["ignore", "ignore", "inherit"], ...opts });
  if (r.error) stop(`${cmd} could not start: ${r.error.message}`);
  if (r.status !== 0) stop(`${cmd} ${args.join(" ")} failed (exit ${r.status ?? r.signal})`);
}

function capture(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 1 << 30, ...opts });
  if (r.error) stop(`${cmd} could not start: ${r.error.message}`);
  if (r.status !== 0) {
    stop(`${cmd} ${args.join(" ")} failed (exit ${r.status}): ${(r.stderr ?? "").trim()}`);
  }
  return r.stdout;
}

/** git's answer, without stopping: whether it succeeded, and what it printed. */
function ask(args) {
  const r = spawnSync("git", args, { encoding: "utf8" });
  return { ok: !r.error && r.status === 0, out: (r.stdout ?? "").trim() };
}

/** Whether `p` is `dir` or inside it. */
function within(p, dir) {
  const r = path.relative(dir, p);
  return r === "" || (!r.startsWith("..") && !path.isAbsolute(r));
}

/**
 * Claims a work folder: it must be empty, absent, or hold the marker (a
 * folder this tool made); then it is made and marked, `by` naming the tool.
 */
export function claimWork(work, by) {
  if (
    fs.existsSync(work) &&
    fs.readdirSync(work).length > 0 &&
    !fs.existsSync(path.join(work, MARK))
  ) {
    stop(`${work} is not empty and was not made by this tool; give another folder`);
  }
  fs.mkdirSync(work, { recursive: true });
  fs.writeFileSync(path.join(work, MARK), `made by ${by}\n`);
}

/**
 * Copies a source tree, leaving out what is not in git and build outputs.
 * Walked here rather than with fs.cpSync, which refuses any destination
 * inside the source, even one the filter leaves out (a work folder under
 * the source tree's own dist/).
 */
function copyTree(src, dest) {
  const skip = (rel, p) => {
    if (!rel.includes("/") && SKIP_TOP.has(rel)) return true;
    if (SKIP_PATHS.has(rel)) return true;
    return path.basename(p) === "target" && fs.statSync(p).isDirectory();
  };
  const walk = (from, to, base) => {
    fs.mkdirSync(to, { recursive: true });
    for (const e of fs.readdirSync(from, { withFileTypes: true })) {
      const p = path.join(from, e.name);
      const rel = base === "" ? e.name : `${base}/${e.name}`;
      if (skip(rel, p)) continue;
      const q = path.join(to, e.name);
      if (e.isDirectory()) walk(p, q, rel);
      else if (e.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(p), q);
      else if (e.isFile()) fs.copyFileSync(p, q);
    }
  };
  walk(src, dest, "");
}

/**
 * The commit to export: `commit` (a full hash) or, when it is undefined, the
 * repository's HEAD. Stops when the repository is not a git repository's top
 * folder or the commit is not in it.
 */
export function resolveCommit(repo, commit) {
  const top = fs.existsSync(repo)
    ? ask(["-C", repo, "rev-parse", "--show-toplevel"])
    : { ok: false, out: "" };
  if (!top.ok || fs.realpathSync(top.out) !== fs.realpathSync(repo)) {
    stop(`${repo} is not a git repository`);
  }
  if (commit === undefined) return capture("git", ["-C", repo, "rev-parse", "HEAD"]).trim();
  const hash = commit.toLowerCase();
  if (!FULL_HASH.test(hash)) {
    stop(
      `--commit must be a full commit hash (40 or 64 hex digits), not ${JSON.stringify(commit)}`,
    );
  }
  const found = ask(["-C", repo, "rev-parse", "--verify", "--quiet", `${hash}^{commit}`]);
  if (!found.ok || found.out !== hash) stop(`the commit ${hash} is not in ${repo}`);
  return hash;
}

/**
 * Lays the tree to build in <work>/tree: the commit (`o.commit`, or HEAD
 * when neither it nor `o.source` is given) or the source tree `o.source`,
 * its own git index, and links to what git does not hold in `o.repo`. The
 * work folder must already be claimed (claimWork). `say` gets what is worth
 * telling: the commit built, and whether HEAD's working tree has changes
 * that are not in it.
 * @param {{ repo: string, work: string, commit?: string, source?: string }} o
 * @param {(line: string) => void} [say]
 * @returns {{ tree: string, commit: string | null, version: string | null }}
 */
export function layTree(o, say = () => {}) {
  const repo = path.resolve(o.repo);
  const tree = path.join(path.resolve(o.work), "tree");
  let commit = null;
  let src = null;
  if (o.source === undefined) {
    commit = resolveCommit(repo, o.commit);
  } else {
    src = path.resolve(o.source);
    if (!fs.existsSync(path.join(src, "Makefile"))) {
      stop(`${src} is not a source tree (no Makefile)`);
    }
  }
  fs.rmSync(tree, { recursive: true, force: true });
  fs.mkdirSync(tree, { recursive: true });
  if (commit !== null) {
    say(`building commit ${commit}`);
    if (o.commit === undefined) {
      const dirty = capture("git", ["-C", repo, "status", "--porcelain"]).trim();
      if (dirty !== "") {
        say("the working tree has uncommitted changes; they are not in this release");
      }
    }
    const tar = path.join(path.dirname(tree), "head.tar");
    run("git", ["-C", repo, "archive", "--format=tar", "-o", tar, commit]);
    run("tar", ["-xf", tar, "-C", tree]);
    fs.rmSync(tar);
  } else {
    say(`building the source tree ${src} (not a commit; its version is as that tree gives it)`);
    copyTree(src, tree);
  }
  const git = (...a) => capture("git", ["-c", "core.hooksPath=/dev/null", "-C", tree, ...a]);
  git("init", "-q", "--template=");
  fs.mkdirSync(path.join(tree, ".git/info"), { recursive: true });
  fs.writeFileSync(path.join(tree, ".git/info/exclude"), LINKED.map((l) => `/${l}\n`).join(""));
  git("add", "-A");
  for (const l of LINKED) {
    const from = path.join(repo, l);
    if (fs.existsSync(from)) fs.symlinkSync(from, path.join(tree, l));
  }
  return { tree, commit, version: commit === null ? null : commit.slice(0, 7) };
}

/** Parses the command line. */
export function parseArgs(argv) {
  const known = ["--repo", "--commit", "--source", "--work"];
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!known.includes(a)) return { problem: `unknown argument ${JSON.stringify(a)}` };
    const v = argv[++i];
    if (v === undefined || v === "") return { problem: `${a} needs a value` };
    o[a.slice(2)] = v;
  }
  if (o.repo === undefined) return { problem: "--repo is required" };
  if (o.work === undefined) return { problem: "--work is required" };
  if ((o.commit === undefined) === (o.source === undefined)) {
    return { problem: "give exactly one of --commit and --source" };
  }
  return o;
}

const USAGE =
  "usage: node tools/release/tree.mjs --repo <repository> " +
  "(--commit <hash> | --source <tree>) --work <folder>";

function main(argv) {
  const o = parseArgs(argv);
  if ("problem" in o) {
    console.error(`tree: ${o.problem}\n${USAGE}`);
    return 2;
  }
  const say = (s) => console.error(`tree: ${s}`);
  try {
    const repo = path.resolve(o.repo);
    const work = path.resolve(o.work);
    if (within(repo, work)) stop(`--work ${work} holds the repository`);
    if (o.commit !== undefined) resolveCommit(repo, o.commit);
    claimWork(work, "tools/release/tree.mjs");
    const laid = layTree({ ...o, repo, work }, say);
    console.log(laid.tree);
    return 0;
  } catch (e) {
    if (!(e instanceof TreeProblem)) throw e;
    console.error(`tree: ${e.message}`);
    return 2;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
