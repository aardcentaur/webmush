// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// `make midgaardrelease` and `make midgaardservice`: a release or a service
// folder built from the committed tree, never from the working files, which
// other work changes at any time:
//
//   node tools/release/from-tree.mjs (release | service) [--source <tree>]
//       [--repo <repository>] [--work <folder>] -- <that script's options>
//
// It lays the tree to build in at <work>/tree as tools/release/tree.mjs
// does: the committed tree (`git archive HEAD` of --repo, by default this
// repository), or with --source a copy of that tree instead (for trying
// work not yet committed, and for tests), leaving out build outputs and the
// folders that are not in git, with links to what the build needs and git
// does not hold (node_modules, .toolchain, external) in --repo. Then it runs
// that tree's own tools/release/release.mjs or service.mjs with the options
// after `--`, from the current folder, adding --stage <work>/stage and
// taking the --rules given as a path inside the tree. Cargo's output is kept
// in <work>/target between runs (CARGO_TARGET_DIR). Default work folder:
// dist/release-work of the repository.
//
// A build from a commit is told its version, the commit's first 7
// characters (WEBMUSH_BUILD_VERSION, see tools/build/about-files.mjs); a
// build from --source shows the version that tree gives. It prints the
// commit, and says in one line when the repository has uncommitted changes,
// which are not in the build.
//
// For a service folder, what can be checked before anything is laid (this
// machine, the host name, the user, the install folder, the server's
// family) is checked first, with this repository's own service.mjs. Neither
// the output nor the work folder may be inside dist/midgaard (the folder
// `make midgaardlocal` serves), the repository itself or a folder holding
// it.

import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Stop } from "./release.mjs";
import { preflight } from "./service.mjs";
import { claimWork, layTree, TreeProblem } from "./tree.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");

/** Whether `p` is `dir` or inside it. */
function within(p, dir) {
  const r = path.relative(dir, p);
  return r === "" || (!r.startsWith("..") && !path.isAbsolute(r));
}

/**
 * What is wrong with the output and work folders, or null: neither may be
 * inside dist/midgaard (the running client's folder), the repository
 * itself or a folder holding it.
 */
export function placeProblem(out, work, repo) {
  for (const [name, p] of [
    ["--out", out],
    ["--work", work],
  ]) {
    for (const keep of ["dist/midgaard"]) {
      if (within(p, path.join(repo, keep))) {
        return `${name} ${p} is inside ${keep}, which is never written`;
      }
    }
    if (within(repo, p)) return `${name} ${p} holds the repository`;
    if (path.resolve(p) === path.resolve(repo, "dist")) return `${name} must not be dist itself`;
  }
  if (within(out, work) || within(work, out)) return "--out and --work must be apart";
  return null;
}

/**
 * Parses the command line: the script, this tool's own options, and the
 * script's options after `--`.
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  const [script, ...rest] = argv;
  if (script !== "release" && script !== "service") {
    return { problem: `the first argument is release or service, not ${JSON.stringify(script)}` };
  }
  const end = rest.indexOf("--");
  if (end < 0) return { problem: "the script's options follow --" };
  /** @type {{ script: string, source?: string, repo: string, work: string, pass: string[] }} */
  const o = {
    script,
    repo: ROOT,
    work: path.join(ROOT, "dist/release-work"),
    pass: rest.slice(end + 1),
  };
  const own = rest.slice(0, end);
  for (let i = 0; i < own.length; i++) {
    const a = own[i];
    if (!["--source", "--repo", "--work"].includes(a)) {
      return { problem: `unknown argument ${JSON.stringify(a)}` };
    }
    const v = own[++i];
    if (v === undefined || v === "") return { problem: `${a} needs a value` };
    o[a.slice(2)] = v;
  }
  for (const needed of ["--rules", "--out", "--as"]) {
    if (!o.pass.includes(needed)) return { problem: `${needed} is required after --` };
  }
  if (o.pass.includes("--stage")) return { problem: "--stage is this tool's to give" };
  return o;
}

/** The value of option `name` in `argv`. */
const valueOf = (argv, name) => argv[argv.indexOf(name) + 1];

/** The environment for the build: no WEBMUSH_ settings or cargo folder but the ones given. */
function buildEnv(extra) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith("WEBMUSH_") && k !== "CARGO_TARGET_DIR") env[k] = v;
  }
  return { ...env, ...extra };
}

function main(argv) {
  const o = parseArgs(argv);
  if ("problem" in o) {
    console.error(`from-tree: ${o.problem}`);
    return 2;
  }
  const as = valueOf(o.pass, "--as") ?? o.script;
  const say = (s) => console.log(`${as}: ${s}`);
  const cwd = process.cwd();
  try {
    const repo = path.resolve(o.repo);
    const work = path.resolve(o.work);
    const rel = (p) => path.relative(cwd, p) || ".";
    const stage = ["--stage", rel(path.join(work, "stage"))];
    if (o.script === "service") preflight([...o.pass, ...stage]);
    const out = path.resolve(valueOf(o.pass, "--out"));
    const place = placeProblem(out, work, repo);
    if (place !== null) throw new Stop(place, 2);
    claimWork(work, "tools/release/from-tree.mjs");
    const built = layTree({ repo, work, source: o.source }, say);
    const pass = [...o.pass, ...stage];
    const r = pass.indexOf("--rules");
    pass[r + 1] = rel(path.join(built.tree, pass[r + 1]));
    const env = buildEnv({
      CARGO_TARGET_DIR: path.join(work, "target"),
      ...(built.version === null ? {} : { WEBMUSH_BUILD_VERSION: built.version }),
    });
    const script = path.join(built.tree, "tools/release", `${o.script}.mjs`);
    const child = spawnSync(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", script, ...pass],
      { cwd, env, stdio: "inherit" },
    );
    if (child.error) throw new Stop(`${script} could not start: ${child.error.message}`);
    if (child.status === 0) {
      say(built.commit === null ? "built from the source tree" : `built commit ${built.commit}`);
    }
    return child.status ?? 1;
  } catch (e) {
    if (e instanceof TreeProblem) {
      console.error(`${as}: ${e.message}`);
      return 2;
    }
    if (!(e instanceof Stop)) throw e;
    console.error(`${as}: ${e.message}`);
    return e.status;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
