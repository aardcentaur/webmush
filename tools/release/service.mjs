// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// A service folder from a rules file: a release of the single-MUD program
// (as release.mjs builds it, with the same code) and what installs it on a
// Linux server behind nginx, which holds certbot's certificate, as a
// systemd service:
//
//   node tools/release/service.mjs --rules <file> --as <make target>
//       --local-as <make target> --host <public host name> --out <folder>
//       --stage <folder> [--external <list>[=<folder>]]... [--target <triple>]
//       [--distro debian|rhel] [--user webmush] [--dir /opt/webmush-<target>]
//       [--mud <host:port>] [--check-as <make target>]
//
// --as, --local-as, --stage, --external and --target are release.mjs's.
// --host is the public host name players open. --distro is the server's
// family: debian (Debian, Ubuntu) or rhel (RHEL 9 and its rebuilds); on
// Linux it defaults to this machine's own (from /etc/os-release), on macOS
// to debian. --user and --dir are the service's user and install folder
// (default /opt/webmush-<the rules' client.target>). --mud is the MUD's
// address, when the rules give none or another is wanted. --check-as names
// the make target that checks the deployed service, which the installation
// steps then give (tools/release/check.sh is such a check).
//
// The folder is for a Linux server, so on macOS --target is required (it
// stops before building anything, exit 2, without one); on Linux without
// --target the native program, a static one, is the server's. When the
// server's program cannot run here (any --target), the native one is built
// too, for the check below.
//
// <out> holds the program, its license text and README.txt as finish.mjs
// writes them, the program's configuration, an nginx site, a systemd unit,
// INSTALL.txt and SHA256SUMS over all of them (see service-files.mjs).
// It is written beside <out>, then swapped in, so a failure leaves the old
// folder whole; a folder that is not empty and is not a service folder is
// refused.
//
// Before the folder is written, the native program, with the same client
// folder built in, is started for a few seconds with a copy of the
// configuration (only the listening port and the allowed origin changed, on
// a free port), under the watchdog. Its start-up must name as many files and
// bytes as the folder holds, its `client` answer must be this service's,
// and the page, the bundle and the VM module must each come back 200 whole
// when gzip is not offered and gzip-encoded when it is (the page too, if it
// has a gzip copy), the same bytes as the folder's files either way,
// answered 304 when asked again with their ETag, and every answer must carry
// the three isolation headers. So every key is one the program accepts, and
// the files are served as the folder has them.
//
// The host name comes from the command line only; it is written into the
// output folder and printed, and nowhere else.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { gunzipSync } from "node:zlib";
import { loadRules, normalizeWebAccess } from "../bundle/rules.mjs";
import { readDefaults } from "./defaults.mjs";
import {
  buildEnv,
  buildRelease,
  parseOptions,
  RELEASE_OPTIONS,
  ROOT,
  runner,
  Stop,
} from "./release.mjs";
import {
  configText,
  DISTROS,
  folderProblem,
  hostProblem,
  installText,
  nginxText,
  portOf,
  relayDefaults,
  serviceNames,
  sumsText,
  unitText,
  userProblem,
} from "./service-files.mjs";

/** Ports never used for the configuration check. */
const AVOID = new Set([4000, 8741, 8742]);

/** The options of a service's command line. */
export const SERVICE_OPTIONS = {
  valued: [
    ...RELEASE_OPTIONS.valued,
    "--host",
    "--distro",
    "--user",
    "--dir",
    "--mud",
    "--check-as",
  ],
  repeated: RELEASE_OPTIONS.repeated,
  // A missing host name is told by hostProblem, which names the make variable.
  required: RELEASE_OPTIONS.required,
};

export const USAGE =
  "usage: node tools/release/service.mjs --rules <file> --as <make target> " +
  "--local-as <make target> --host <public host name> --out <folder> --stage <folder> " +
  "[--external <list>[=<folder>]]... [--target <triple>] [--distro debian|rhel] " +
  "[--user <name>] [--dir <install folder>] [--mud <host:port>] [--check-as <make target>]";

/**
 * Why this machine cannot make the folder as asked, or null: it is made on
 * macOS or Linux, and on macOS only for a target given (the native program
 * is not one a Linux server runs).
 * @param {{ platform: string, target?: string, as: string, host?: string }} o
 */
export function platformProblem(o) {
  if (o.platform !== "darwin" && o.platform !== "linux") {
    return `a service folder is made on macOS or Linux only; this system is ${o.platform}`;
  }
  if (o.platform === "darwin" && o.target === undefined) {
    return (
      "this folder is for a Linux server, and a program built on macOS does not run " +
      `there; give the server's target: make ${o.as} HOST=${o.host ?? "<host>"} ` +
      "TARGET=x86_64-unknown-linux-musl (or TARGET=aarch64-unknown-linux-musl)"
    );
  }
  return null;
}

/** The values of `ID` and `ID_LIKE` in an os-release file, as words. */
function osWords(text) {
  const words = [];
  for (const line of text.split("\n")) {
    const m = /^(ID|ID_LIKE)=(.*)$/.exec(line.trim());
    if (m)
      words.push(
        ...m[2]
          .replace(/^["']|["']$/g, "")
          .toLowerCase()
          .split(/\s+/),
      );
  }
  return words.filter(Boolean);
}

/**
 * The server family to write for: the one given; else on Linux this
 * machine's own, read from its os-release text (`osRelease`, null when there
 * is none); else (macOS) debian.
 * @param {{ given?: string, platform: string, osRelease: string | null }} o
 * @returns {{ distro: "debian" | "rhel" } | { problem: string }}
 */
export function chooseDistro(o) {
  if (o.given !== undefined) {
    if (!DISTROS.includes(o.given)) {
      return { problem: `--distro is debian or rhel, not ${JSON.stringify(o.given)}` };
    }
    return { distro: /** @type {"debian" | "rhel"} */ (o.given) };
  }
  if (o.platform !== "linux") return { distro: "debian" };
  const words = o.osRelease === null ? [] : osWords(o.osRelease);
  const debian = words.some((w) => w === "debian" || w === "ubuntu");
  const rhel = words.some((w) => w === "rhel" || w === "fedora" || w === "centos");
  if (debian !== rhel) return { distro: debian ? "debian" : "rhel" };
  return {
    problem:
      "cannot tell this machine's family from /etc/os-release; give the server's: " +
      "--distro debian (Debian, Ubuntu) or --distro rhel (RHEL 9 and its rebuilds)",
  };
}

/** This machine's os-release text, or null. */
function readOsRelease() {
  for (const f of ["/etc/os-release", "/usr/lib/os-release"]) {
    try {
      return fs.readFileSync(f, "utf8");
    } catch {}
  }
  return null;
}

/**
 * What can be checked before anything is built: the command line, this
 * machine, the host name, the user, the install folder when given, and the
 * server's family. Throws Stop (exit 2) naming the first problem.
 * @param {string[]} argv
 * @param {{ platform?: string, osRelease?: string | null }} [ctx]
 */
export function preflight(argv, ctx = {}) {
  const o = parseOptions(argv, SERVICE_OPTIONS);
  if ("problem" in o) throw new Stop(`${o.problem}\n${USAGE}`, 2);
  const platform = ctx.platform ?? process.platform;
  const problem =
    platformProblem({ platform, target: o.target, as: o.as, host: o.host }) ??
    hostProblem(o.host, o.as) ??
    userProblem(o.user ?? "webmush") ??
    (o.dir === undefined ? null : folderProblem(o.dir));
  if (problem !== null) throw new Stop(problem, 2);
  const osRelease =
    ctx.osRelease !== undefined ? ctx.osRelease : platform === "linux" ? readOsRelease() : null;
  const chosen = chooseDistro({ given: o.distro, platform, osRelease });
  if ("problem" in chosen) throw new Stop(chosen.problem, 2);
  return { o, distro: chosen.distro, platform };
}

/** A free TCP port on loopback, never one of AVOID. */
async function freePort() {
  for (let i = 0; i < 20; i++) {
    const port = await new Promise((resolve, reject) => {
      const s = net.createServer();
      s.once("error", reject);
      s.listen(0, "127.0.0.1", () => {
        const p = /** @type {net.AddressInfo} */ (s.address()).port;
        s.close(() => resolve(p));
      });
    });
    if (!AVOID.has(port)) return port;
  }
  throw new Stop("no free port for the configuration check");
}

/** A plain http GET on loopback: status, headers and body as bytes. */
function httpGet(port, pathname, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(
      { host: "127.0.0.1", port, path: pathname, headers, timeout: 10000 },
      (res) => {
        const parts = [];
        res.on("data", (d) => parts.push(d));
        res.on("end", () =>
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }),
        );
      },
    );
    req.on("timeout", () => req.destroy(new Error(`GET ${pathname} timed out`)));
    req.on("error", reject);
  });
}

/** The isolation headers every answer of the program carries. */
export const ISOLATION = {
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-embedder-policy": "require-corp",
  "cross-origin-resource-policy": "same-origin",
};

/** The files the start-up check asks for, and whether each must come gzip-encoded. */
export const CHECKED_FILES = [
  { path: "ui/index.html", gzip: false },
  { path: "bundle/webmush.bundle", gzip: true },
  { path: "vm/dist/webmush-vm.wasm", gzip: true },
];

const hex = (b) => createHash("sha256").update(b).digest("hex");

/**
 * What is wrong with the program's answers for one file, as lines (empty
 * when nothing is): `plain` asked without gzip, `gz` with gzip, `again` and
 * `againPlain` the same two asked again with their ETags; `want` the file's
 * sha256; `mustGzip` whether the gzip answer must be gzip-encoded.
 */
export function fileProblems(name, want, mustGzip, plain, gz, again, againPlain) {
  const out = [];
  const iso = (what, r) => {
    for (const [k, v] of Object.entries(ISOLATION)) {
      if (r.headers[k] !== v) out.push(`${name} ${what}: ${k} is ${r.headers[k] ?? "absent"}`);
    }
  };
  if (plain.status !== 200) out.push(`${name} without gzip: status ${plain.status}`);
  if (plain.headers["content-encoding"] !== undefined) {
    out.push(`${name} without gzip: Content-Encoding ${plain.headers["content-encoding"]}`);
  }
  if (hex(plain.body) !== want) out.push(`${name} without gzip: not the folder's bytes`);
  iso("without gzip", plain);
  if (gz.status !== 200) out.push(`${name} with gzip: status ${gz.status}`);
  const encoded = gz.headers["content-encoding"] === "gzip";
  if (mustGzip && !encoded) out.push(`${name} with gzip offered: not gzip-encoded`);
  let decoded = gz.body;
  if (encoded) {
    try {
      decoded = gunzipSync(gz.body);
    } catch {
      out.push(`${name} with gzip: the body does not decompress`);
    }
  }
  if (hex(decoded) !== want) {
    out.push(`${name} with gzip: not the folder's bytes once decompressed`);
  }
  if (typeof gz.headers.etag !== "string" || gz.headers.etag.startsWith("W/")) {
    out.push(`${name}: no strong ETag (${gz.headers.etag ?? "absent"})`);
  }
  iso("with gzip", gz);
  for (const [what, r] of [
    ["asked again with gzip", again],
    ["asked again without gzip", againPlain],
  ]) {
    if (r.status !== 304) out.push(`${name} ${what} with its ETag: status ${r.status}, not 304`);
    iso(what, r);
  }
  return out;
}

/** The files and bytes the program says it has built in, from its start-up line. */
export function embeddedCount(log) {
  const m = /client files: ([0-9]+) embedded, ([0-9]+) bytes/.exec(log);
  return m ? { files: Number(m[1]), bytes: Number(m[2]) } : null;
}

/** The configuration with its listening port and allowed origin moved to `port`. */
export function checkCopy(text, port) {
  return text
    .replace(/^listen = "127\.0\.0\.1:[0-9]+"$/m, `listen = "127.0.0.1:${port}"`)
    .replace(/^allowed_origins = \[.*\]$/m, `allowed_origins = ["http://127.0.0.1:${port}"]`);
}

/**
 * What the program's `client` answer must be for this service: its
 * built-in settings (from the defaults file it was built with), the host
 * name as the one known site, and the sites scripts may request as the
 * program normalizes them (none when `webAccess` is not given).
 * @param {any} client the defaults file's [client] section
 * @param {string} host
 * @param {string[]} [webAccess] the configuration's `web_access`, as written
 */
export function expectedClient(client, host, webAccess = []) {
  return {
    mode: "single",
    target: client.target,
    world: client.world,
    title: client.title,
    knownSites: [host],
    skipPlugins: client.skip_plugins,
    maskTypingDefault: client.mask_typing_default === true,
    webAccess: normalizeWebAccess(webAccess),
  };
}

function sha256(file) {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

/** Every file under `dir`, relative to `base`, with forward slashes. */
function filesUnder(dir, base) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...filesUnder(p, base));
    else if (e.isFile()) out.push(path.relative(base, p).split(path.sep).join("/"));
    else throw new Stop(`${p} is neither a file nor a folder`);
  }
  return out;
}

/**
 * Starts the native program (with the client folder `web` built in) with a
 * copy of the configuration on a free port for a few seconds, under the
 * watchdog, reads its start-up lines, and asks it for `client` and for the
 * checked files. Returns the start-up lines, the answer, and the problems
 * found.
 */
async function checkProgram(root, program, text, web, scratch) {
  const port = await freePort();
  const file = path.join(scratch, "config-check.toml");
  fs.writeFileSync(file, checkCopy(text, port));
  // The watchdog ends the program after 15 s, and at once if this process dies.
  const watchdog = path.join(root, "tools/lib/watchdog.mjs");
  const child = spawn(process.execPath, [watchdog, "--limit", "15", program, "--config", file], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (b) => (log += b));
  child.stderr.on("data", (b) => (log += b));
  const ended = new Promise((resolve) => child.on("exit", (code, sig) => resolve({ code, sig })));
  const started = await new Promise((resolve) => {
    const t = setInterval(() => {
      if (/listening on http:\/\//.test(log)) {
        clearInterval(t);
        resolve(true);
      }
    }, 50);
    ended.then(() => {
      clearInterval(t);
      resolve(/listening on http:\/\//.test(log));
    });
  });
  if (!started) {
    const e = await ended;
    fs.rmSync(file, { force: true });
    throw new Stop(`the program refused the configuration (exit ${e.code ?? e.sig}):\n${log}`);
  }
  let client;
  const problems = [];
  const served = [];
  try {
    const res = await httpGet(port, "/client");
    client = { status: res.status, body: res.body.toString("utf8") };
    for (const f of CHECKED_FILES) {
      const want = sha256(path.join(web, f.path));
      const url = `/${f.path}`;
      const plain = await httpGet(port, url);
      const gz = await httpGet(port, url, { "accept-encoding": "gzip" });
      const again = await httpGet(port, url, {
        "accept-encoding": "gzip",
        "if-none-match": gz.headers.etag ?? "",
      });
      const againPlain = await httpGet(port, url, { "if-none-match": plain.headers.etag ?? "" });
      problems.push(...fileProblems(f.path, want, f.gzip, plain, gz, again, againPlain));
      served.push(
        `${f.path}: ${plain.body.length} bytes whole, ${gz.body.length} with gzip ` +
          `(${gz.headers["content-encoding"] ?? "not encoded"}), sha256 ${want.slice(0, 12)}..., ` +
          `304 on ETag ${again.status === 304 && againPlain.status === 304 ? "yes" : "NO"}`,
      );
    }
  } finally {
    child.kill("SIGTERM");
    await ended;
    // The copy names the host; it stays only in the output folder.
    fs.rmSync(file, { force: true });
  }
  return { port, log: log.trimEnd(), client, problems, served };
}

/** `p` as shown from `cwd`: relative when inside it, else as it is. */
function shown(p, cwd) {
  const r = path.relative(cwd, path.resolve(cwd, p));
  return r !== "" && !r.startsWith("..") && !path.isAbsolute(r) ? r : path.resolve(cwd, p);
}

/**
 * The command line's work: a service folder into --out. Resolves to the
 * exit status.
 * @param {string[]} argv
 * @param {{ root?: string, cwd?: string, env?: NodeJS.ProcessEnv, platform?: string,
 *   osRelease?: string | null }} [ctx]
 */
export async function main(argv, ctx = {}) {
  const asGiven = argv[argv.indexOf("--as") + 1];
  let as = argv.includes("--as") && asGiven !== undefined ? asGiven : "service";
  const say = (s) => console.log(`${as}: ${s}`);
  const root = ctx.root ?? ROOT;
  const cwd = ctx.cwd ?? process.cwd();
  const t0 = Date.now();
  try {
    const { o, distro } = preflight(argv, ctx);
    as = o.as;
    const host = /** @type {string} */ (o.host);
    const user = o.user ?? "webmush";
    let rules;
    try {
      rules = loadRules(path.resolve(cwd, o.rules), { name: o.rules, distributed: true });
    } catch (e) {
      throw new Stop(e.message, 2);
    }
    if (rules.client === undefined) throw new Stop(`${o.rules} has no "client"`, 2);
    const dir = o.dir ?? `/opt/webmush-${rules.client.target}`;
    const dirProblem = folderProblem(dir);
    if (dirProblem !== null) throw new Stop(dirProblem, 2);
    const address = o.mud ?? rules.proxy?.address;
    if (address === undefined) {
      throw new Stop(
        `${o.rules} gives no MUD address (proxy.address); give it: --mud <host:port>`,
        2,
      );
    }
    if (!/^(?:\[[0-9a-fA-F:.]+\]|[A-Za-z0-9.-]+):[0-9]{1,5}$/.test(address)) {
      throw new Stop(`the MUD's address ${JSON.stringify(address)} is not host:port`, 2);
    }
    const out = path.resolve(cwd, o.out);
    const stage = path.resolve(cwd, o.stage);
    const marker = `webmush-${rules.client.target}.toml`;
    const notOurs = () =>
      fs.existsSync(out) &&
      fs.readdirSync(out).length > 0 &&
      !fs.existsSync(path.join(out, marker));
    if (notOurs()) {
      throw new Stop(`${o.out} is not empty and is not a service folder; give another folder`, 2);
    }
    const env = ctx.env ?? process.env;

    const made = buildRelease(
      {
        rules: o.rules,
        as,
        localAs: o["local-as"],
        out: path.join(o.stage, "release"),
        stage: o.stage,
        external: o.external,
        target: o.target,
        conformance: false,
      },
      { root, cwd, env, say },
    );
    // The configuration check runs the program here: the server's when it
    // is native, else a native build of the same folder and settings.
    let native = made.program;
    if (o.target !== undefined) {
      const built = runner({ cwd, env: buildEnv(env) }).capture(
        "the native program's build",
        "sh",
        [path.join(root, "tools/release/build-program.sh"), "webmush-single"],
        {
          env: {
            ...buildEnv(env),
            WEBMUSH_SINGLE_WEB_DIR: path.resolve(cwd, made.web),
            WEBMUSH_SINGLE_DEFAULTS: path.resolve(cwd, made.defaults),
          },
        },
      );
      native = built.trim().split("\n").pop() ?? "";
      if (native === "" || !fs.existsSync(native)) {
        throw new Stop(`the native program's build named no program: ${built.trim()}`);
      }
    }

    const web = path.resolve(cwd, made.web);
    const defaults = readDefaults(fs.readFileSync(path.resolve(cwd, made.defaults), "utf8"));
    const released = path.resolve(cwd, made.out);
    const license = ["COPYING.txt", "LICENSE.txt"].find((f) =>
      fs.existsSync(path.join(released, f)),
    );
    if (license === undefined) throw new Stop(`${made.out} holds no license text`);
    /** @type {import("./service-files.mjs").Service} */
    const service = {
      host,
      user,
      dir,
      distro,
      client: {
        target: defaults.client.target,
        title: defaults.client.title,
        listen: defaults.relay.listen,
        address,
        ...(rules.proxy?.maxConnections === undefined
          ? {}
          : { maxConnections: rules.proxy.maxConnections }),
        ...(rules.proxy?.webAccess === undefined ? {} : { webAccess: rules.proxy.webAccess }),
      },
      program: { file: path.basename(made.file), platform: made.platform, license },
      limits: relayDefaults(root),
    };
    portOf(service.client.listen);
    const names = serviceNames(service);
    const config = configText(service);

    say(`checking the native program with the client built in (${shown(native, cwd)})`);
    const checked = await checkProgram(root, native, config, web, stage);
    for (const line of checked.log.split("\n")) console.log(`  program: ${line}`);
    for (const line of checked.served) console.log(`  served: ${line}`);
    const want = expectedClient(defaults.client, host, service.client.webAccess);
    let answer;
    try {
      answer = JSON.parse(checked.client.body);
    } catch {
      answer = undefined;
    }
    if (checked.client.status !== 200 || !isDeepStrictEqual(answer, want)) {
      throw new Stop(
        `the program's client answer is ${checked.client.status} ${checked.client.body}, ` +
          `not ${JSON.stringify(want)}`,
      );
    }
    const webFiles = filesUnder(web, web);
    const webBytes = webFiles.reduce((n, f) => n + fs.statSync(path.join(web, f)).size, 0);
    const count = embeddedCount(checked.log);
    if (count === null || count.files !== webFiles.length || count.bytes !== webBytes) {
      throw new Stop(
        `the program has ${count?.files} files, ${count?.bytes} bytes built in; the client ` +
          `folder holds ${webFiles.length} files, ${webBytes} bytes`,
      );
    }
    if (checked.problems.length > 0) {
      throw new Stop(
        `the program did not serve the client as built:\n  ${checked.problems.join("\n  ")}`,
      );
    }
    say(
      `the program took the configuration on port ${checked.port} and served the client as ` +
        `built (${webFiles.length} files, ${webBytes} bytes); client answer: ` +
        checked.client.body.trim(),
    );

    const facts = JSON.parse(fs.readFileSync(path.join(web, "build.json"), "utf8"));
    const again = [
      ...(o.target === undefined ? [] : [`TARGET=${o.target}`]),
      ...(o.distro === undefined ? [] : [`DISTRO=${o.distro}`]),
    ];
    const install = installText(
      service,
      { version: facts.version ?? null, built: String(facts.built) },
      {
        as,
        again,
        out: shown(o.out, cwd),
        ...(o["check-as"] === undefined ? {} : { checkAs: o["check-as"] }),
      },
      names,
    );

    // Written beside the output, then swapped in, so a failure leaves the old one whole.
    const partial = `${out}.partial`;
    fs.rmSync(partial, { recursive: true, force: true });
    if (notOurs()) {
      throw new Stop(`${o.out} is not empty and is not a service folder; give another folder`);
    }
    fs.mkdirSync(partial, { recursive: true });
    for (const f of [names.program, names.license, names.readme]) {
      fs.copyFileSync(path.join(released, f), path.join(partial, f));
    }
    fs.chmodSync(path.join(partial, names.program), 0o755);
    fs.writeFileSync(path.join(partial, names.config), config);
    fs.writeFileSync(path.join(partial, names.nginx), nginxText(service, names));
    fs.writeFileSync(path.join(partial, names.unit), unitText(service, names));
    fs.writeFileSync(path.join(partial, names.install), install);
    const listed = filesUnder(partial, partial);
    fs.writeFileSync(
      path.join(partial, names.sums),
      sumsText(listed.map((p) => ({ path: p, sha256: sha256(path.join(partial, p)) }))),
    );
    fs.rmSync(out, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.renameSync(partial, out);

    say(
      `About box version: ${facts.version ?? "none (development build)"}; ` +
        `for ${distro === "rhel" ? "RHEL 9 and its rebuilds" : "Debian and Ubuntu"}`,
    );
    say(
      `program: ${names.program}, ${fs.statSync(path.join(out, names.program)).size} bytes ` +
        `with the client built in (${webFiles.length} files, ${webBytes} bytes)`,
    );
    say(`the folder to copy to the server: ${shown(o.out, cwd)}`);
    say(`then follow ${path.join(shown(o.out, cwd), names.install)}`);
    say(`took ${Math.round((Date.now() - t0) / 1000)} s`);
    return 0;
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    console.error(`${as}: ${e.message}`);
    return e.status;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(`service: ${e.stack ?? e}`);
      process.exit(1);
    },
  );
}
