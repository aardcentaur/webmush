// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// A release from a rules file: the single-MUD program (webmush-single) with
// the client, the bundle the rules describe and the notices built in, with
// the texts that travel with it (its license text, README.txt, SHA256SUMS).
// Nothing about where it will be installed (see service.mjs for that).
//
//   node tools/release/release.mjs --rules <file> --as <make target>
//       --local-as <make target> --out <folder> --stage <folder>
//       [--external <list>[=<folder>]]... [--target <triple>]
//
// --as is the make target that runs this, which begins every line it and
// finish.mjs print; --local-as is the make target that runs the same client
// locally, which the client builder's messages name. --stage is a folder of
// this build's own (the client folder and the defaults file are laid
// there); --external is passed to the client builder as it is.
//
// Every step uses the tools of the tree this script is in, and that tree is
// where `make build` and cargo run (cargo's output goes to CARGO_TARGET_DIR
// when it is set, an absolute path, else to the tree's proxy/target):
//
//   1. the client builder's check of the rules, as a build given to others
//   2. make build
//   3. the client builder: the client with its bundle into <stage>/web
//   4. defaults.mjs: the program's built-in settings into <stage>/defaults.toml
//   5. build-program.sh [--target <triple>] webmush-single, with that folder
//      and those settings
//   6. finish.mjs: the program, its license text, README.txt and SHA256SUMS
//      into <out>, or into <out>/<triple> with --target
//   7. when the program runs on this machine (no --target), the conformance
//      check proxy/conformance/single.mjs against it, under the watchdog
//
// Paths on the command line are taken from the current folder, and the
// tools are run there, so their messages show paths from there. It works
// for both kinds of rules file (`edition` and `aboutLead`). The first step
// that fails stops it, named, with exit status 1; a command line it cannot
// use, exit status 2.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readDefaults } from "./defaults.mjs";
import { parseVersionLine } from "./finish.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** The tree this script is in, whose tools every step uses. */
export const ROOT = path.resolve(HERE, "../..");

/** A problem that stops the script, with its exit status. */
export class Stop extends Error {
  /** @param {string} message @param {number} [status] */
  constructor(message, status = 1) {
    super(message);
    this.status = status;
  }
}

/**
 * Parses a command line of `--name value` options. `valued` names every
 * option, `repeated` those that may be given more than once (collected in a
 * list), `required` those that must be given.
 * @param {string[]} argv
 * @param {{ valued: string[], repeated?: string[], required?: string[] }} spec
 * @returns {{ problem: string } | Record<string, any>}
 */
export function parseOptions(argv, spec) {
  const repeated = spec.repeated ?? [];
  /** @type {Record<string, any>} */
  const o = {};
  for (const r of repeated) o[r.slice(2)] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!spec.valued.includes(a) && !repeated.includes(a)) {
      return { problem: `unknown argument ${JSON.stringify(a)}` };
    }
    const v = argv[++i];
    if (v === undefined || v === "") return { problem: `${a} needs a value` };
    const key = a.slice(2);
    if (repeated.includes(a)) o[key].push(v);
    else if (o[key] !== undefined) return { problem: `${a} is given twice` };
    else o[key] = v;
  }
  for (const r of spec.required ?? []) {
    if (o[r.slice(2)] === undefined) return { problem: `${r} is required` };
  }
  return o;
}

/** The options of a release's command line. */
export const RELEASE_OPTIONS = {
  valued: ["--rules", "--as", "--local-as", "--out", "--stage", "--target"],
  repeated: ["--external"],
  required: ["--rules", "--as", "--local-as", "--out", "--stage"],
};

export const USAGE =
  "usage: node tools/release/release.mjs --rules <file> --as <make target> " +
  "--local-as <make target> --out <folder> --stage <folder> " +
  "[--external <list>[=<folder>]]... [--target <triple>]";

/** Parses a release's command line. */
export function parseArgs(argv) {
  return parseOptions(argv, RELEASE_OPTIONS);
}

/**
 * The environment the build steps get: this one, without the variables
 * that tell a build which client folder and defaults to embed, which the
 * program's build step sets itself.
 * @param {NodeJS.ProcessEnv} env
 */
export function buildEnv(env) {
  const out = { ...env };
  for (const k of ["WEBMUSH_SINGLE_WEB_DIR", "WEBMUSH_SINGLE_DEFAULTS", "WEBMUSH_WEB_DIR"]) {
    delete out[k];
  }
  return out;
}

/**
 * Where cargo puts its output for the tree `root`: CARGO_TARGET_DIR when
 * it is set (it must be absolute, since the steps run cargo in different
 * folders), else the tree's proxy/target.
 */
export function cargoTargetOf(root, env) {
  const set = env.CARGO_TARGET_DIR;
  if (set === undefined || set === "") return path.join(root, "proxy", "target");
  if (!path.isAbsolute(set)) {
    throw new Stop(`CARGO_TARGET_DIR is ${JSON.stringify(set)}; it must be an absolute path`, 2);
  }
  return set;
}

/**
 * How the steps are run: each child gets the current folder and the build
 * environment, and its output goes straight to this one's. A step that
 * fails stops the build, named.
 * @param {{ cwd: string, env: NodeJS.ProcessEnv }} ctx
 */
export function runner(ctx) {
  const go = (name, cmd, args, opts = {}) => {
    const r = spawnSync(cmd, args, {
      cwd: ctx.cwd,
      env: ctx.env,
      stdio: "inherit",
      maxBuffer: 1 << 30,
      ...opts,
    });
    if (r.error) throw new Stop(`${name}: ${cmd} could not start: ${r.error.message}`);
    if (r.status !== 0) throw new Stop(`${name} failed (exit ${r.status ?? r.signal})`);
    return r;
  };
  return {
    /** Runs a step to its end. */
    run: (name, cmd, args, opts = {}) => {
      go(name, cmd, args, opts);
    },
    /** Runs a step and returns what it printed on standard output. */
    capture: (name, cmd, args, opts = {}) =>
      String(
        go(name, cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], ...opts })
          .stdout,
      ),
  };
}

/**
 * Builds a release, steps 1 to 6 (and 7 when `o.conformance` is true and
 * the program runs here). Returns the paths of what it made.
 * @param {{ rules: string, as: string, localAs: string, out: string, stage: string,
 *   external: string[], target?: string, conformance: boolean }} o
 *   the paths as given, taken from `ctx.cwd`
 * @param {{ root: string, cwd: string, env: NodeJS.ProcessEnv, say: (s: string) => void }} ctx
 * @returns {{ web: string, defaults: string, program: string, file: string, out: string,
 *   platform: string, name: string, cargoTarget: string }}
 */
export function buildRelease(o, ctx) {
  const { root, cwd, say } = ctx;
  const env = buildEnv(ctx.env);
  const cargoTarget = cargoTargetOf(root, env);
  const { run, capture } = runner({ cwd, env });
  const node = [process.execPath, "--disable-warning=ExperimentalWarning"];
  const tool = (p) => path.join(root, p);
  const external = o.external.flatMap((e) => ["--external", e]);
  const builder = tool("tools/bundle/preloaded-client.mjs");
  const web = path.join(o.stage, "web");
  const defaults = path.join(o.stage, "defaults.toml");
  const abs = (p) => path.resolve(cwd, p);

  run("the check of the rules", node[0], [
    ...node.slice(1),
    builder,
    "--check",
    o.rules,
    "--as",
    o.localAs,
    "--distributed",
    ...external,
  ]);
  run("make build", "make", ["--no-print-directory", "-C", root, "build"]);
  run("the client's build", node[0], [
    ...node.slice(1),
    builder,
    o.rules,
    "--no-config",
    "--as",
    o.localAs,
    "--distributed",
    ...external,
    "--web",
    path.join(root, "dist", "web"),
    "--out",
    o.stage,
  ]);
  run("the built-in settings", node[0], [
    ...node.slice(1),
    tool("tools/release/defaults.mjs"),
    o.rules,
    web,
    defaults,
  ]);
  const built = capture(
    "the program's build",
    "sh",
    [
      tool("tools/release/build-program.sh"),
      ...(o.target === undefined ? [] : ["--target", o.target]),
      "webmush-single",
    ],
    {
      env: {
        ...env,
        WEBMUSH_SINGLE_WEB_DIR: abs(web),
        WEBMUSH_SINGLE_DEFAULTS: abs(defaults),
      },
    },
  );
  const program = built.trim().split("\n").pop() ?? "";
  if (program === "" || !fs.existsSync(program)) {
    throw new Stop(`the program's build named no program: ${JSON.stringify(built.trim())}`);
  }

  const out = o.target === undefined ? o.out : path.join(o.out, o.target);
  run("finish", node[0], [
    ...node.slice(1),
    tool("tools/release/finish.mjs"),
    "--as",
    o.as,
    "--bin",
    program,
    "--defaults",
    defaults,
    "--web",
    web,
    "--out",
    out,
    ...(o.target === undefined ? [] : ["--target", o.target]),
  ]);
  // The name finish.mjs gave the program: its own name and platform.
  const name = readDefaults(fs.readFileSync(abs(defaults), "utf8")).binary.name;
  const platform =
    o.target ??
    parseVersionLine(capture("the program's version", program, ["--version"]).trim()).platform;
  const file = path.join(out, `${name}-${platform}`);
  if (!fs.existsSync(abs(file))) throw new Stop(`finish made no ${file}`);

  if (o.conformance) {
    if (o.target === undefined) {
      run("the conformance check", node[0], [
        tool("tools/lib/watchdog.mjs"),
        "--limit",
        "300",
        node[0],
        tool("proxy/conformance/single.mjs"),
        "--bin",
        file,
        "--static-bin",
        path.join(cargoTarget, "release", "webmush-proxy"),
        "--web",
        web,
        "--defaults",
        defaults,
      ]);
    } else {
      say(
        `the conformance check (proxy/conformance/single.mjs) cannot run a program built ` +
          `for ${o.target} on this machine; it is run on a native build of the same sources ` +
          `(make ${o.as} without TARGET)`,
      );
    }
  }
  return { web, defaults, program, file, out, platform, name, cargoTarget };
}

/**
 * The command line's work: a release into --out. Returns the exit status.
 * @param {string[]} argv
 * @param {{ root?: string, cwd?: string, env?: NodeJS.ProcessEnv }} [ctx]
 */
export function main(argv, ctx = {}) {
  const o = parseArgs(argv);
  const asAt = argv.indexOf("--as");
  const as = asAt >= 0 && argv[asAt + 1] ? argv[asAt + 1] : "release";
  const say = (s) => console.log(`${as}: ${s}`);
  if ("problem" in o) {
    console.error(`${as}: ${o.problem}\n${USAGE}`);
    return 2;
  }
  const t0 = Date.now();
  try {
    const made = buildRelease(
      {
        rules: o.rules,
        as: o.as,
        localAs: o["local-as"],
        out: o.out,
        stage: o.stage,
        external: o.external,
        target: o.target,
        conformance: true,
      },
      {
        root: ctx.root ?? ROOT,
        cwd: ctx.cwd ?? process.cwd(),
        env: ctx.env ?? process.env,
        say,
      },
    );
    say(`the release: ${made.out}`);
    say(`took ${Math.round((Date.now() - t0) / 1000)} s`);
    return 0;
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    console.error(`${as}: ${e.message}`);
    return e.status;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
