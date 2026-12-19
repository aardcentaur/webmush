// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// An invented tree for the tests of release.mjs and service.mjs: every tool
// they run (the client builder, make build, defaults.mjs, build-program.sh,
// finish.mjs, the watchdog, the conformance check) is a stand-in that does
// to the files what the real one does, in a fraction of a second, and
// writes one line of what it was asked to a log. The program the stand-in
// build makes, when built for this machine, answers as the single-MUD
// program does: its start-up lines, `client`, and the files of the folder it
// was given, gzip-encoded when offered, with strong ETags, 304 and the
// isolation headers.

import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The client settings the stand-in defaults file holds. */
export const CLIENT = {
  target: "testmud",
  title: "Test MUD",
  world: "worlds\\Test MUD.mcl",
  skipPlugins: ["Skipped.xml"],
  maskTypingDefault: false,
};
export const PROXY = { listen: "127.0.0.1:8799", address: "127.0.0.1:4999", maxConnections: 33 };
/** The platform the stand-in program says it is built for, when built for this machine. */
export const NATIVE = "native-test";

/** Writes `files` (path -> text) under `dir`. */
export function lay(dir, files) {
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    writeFileSync(path.join(dir, p), text, { mode: p.endsWith(".sh") ? 0o755 : 0o644 });
  }
}

/** A line of a stand-in that logs what it was asked, then fails if told to. */
const logged = (step) =>
  [
    'import fs from "node:fs";',
    `fs.appendFileSync(process.env.STANDIN_LOG, JSON.stringify({ step: ${JSON.stringify(step)}, args: process.argv.slice(2), cwd: process.cwd() }) + "\\n");`,
    `if (process.env.STANDIN_FAIL === ${JSON.stringify(step)}) process.exit(3);`,
  ].join("\n");

/**
 * The invented tree, at `dir`. Its Makefile, builder, defaults writer,
 * program build, finish, watchdog and conformance check are stand-ins.
 */
export function inventTree(dir) {
  const node = process.execPath;
  lay(dir, {
    Makefile: ["build:", `\t"${node}" make-build.mjs`, ""].join("\n"),
    "make-build.mjs": [
      logged("make build"),
      'fs.mkdirSync("dist/web/ui", { recursive: true });',
      'fs.mkdirSync("dist/web/vm/dist", { recursive: true });',
      'fs.writeFileSync("dist/web/ui/index.html", "<p>the page</p>\\n");',
      'fs.writeFileSync("dist/web/vm/dist/webmush-vm.wasm", "wasm ".repeat(500));',
      'fs.writeFileSync("dist/web/LICENSE", "an invented license\\n");',
      'fs.writeFileSync("dist/web/build.json", JSON.stringify({ product: "WebMUSH", version: process.env.WEBMUSH_BUILD_VERSION || null, built: "2026-01-01T00:00:00.000Z" }));',
      'const t = process.env.CARGO_TARGET_DIR || "proxy/target";',
      'fs.mkdirSync(t + "/release", { recursive: true });',
      'fs.writeFileSync(t + "/release/webmush-proxy", "a stand-in proxy\\n");',
      "",
    ].join("\n"),
    "tools/bundle/preloaded-client.mjs": [
      logged("builder"),
      'import path from "node:path";',
      "const a = process.argv.slice(2);",
      'if (a[0] === "--check") process.exit(0);',
      'const out = a[a.indexOf("--out") + 1];',
      'fs.rmSync(path.join(out, "web"), { recursive: true, force: true });',
      'fs.cpSync(a[a.indexOf("--web") + 1], path.join(out, "web"), { recursive: true });',
      'fs.mkdirSync(path.join(out, "web/bundle"), { recursive: true });',
      'fs.writeFileSync(path.join(out, "web/bundle/webmush.bundle"), "bundle ".repeat(800));',
      "",
    ].join("\n"),
    "tools/release/defaults.mjs": [
      logged("defaults"),
      "const [, , out] = process.argv.slice(2);",
      "const s = JSON.stringify;",
      "fs.writeFileSync(out, [",
      '  "[binary]", "name = \\"webmush-testmud\\"", "",',
      `  "[client]", "target = " + s(${JSON.stringify(CLIENT.target)}), "title = " + s(${JSON.stringify(CLIENT.title)}),`,
      `  "world = " + s(${JSON.stringify(CLIENT.world)}), "skip_plugins = " + s(${JSON.stringify(CLIENT.skipPlugins)}),`,
      `  "mask_typing_default = ${CLIENT.maskTypingDefault}", "",`,
      `  "[relay]", "listen = " + s(${JSON.stringify(PROXY.listen)}), "address = " + s(${JSON.stringify(PROXY.address)}), "",`,
      '].join("\\n"));',
      "",
    ].join("\n"),
    // Built for another platform: a file that is not a program here. For
    // this machine: the stand-in program, with the folder and defaults it
    // was given written in.
    "tools/release/build-program.sh": [
      "#!/bin/sh",
      "set -eu",
      `"${node}" "$(dirname "$0")/log-build.mjs" "$@"`,
      'root="$(cd "$(dirname "$0")/../.." && pwd)"',
      'if [ "$1" = --target ]; then',
      '  out="$CARGO_TARGET_DIR/$2/release/webmush-single"',
      '  mkdir -p "$(dirname "$out")"',
      '  printf "a static program for %s\\n" "$2" > "$out"',
      "else",
      '  out="$CARGO_TARGET_DIR/release/webmush-single"',
      '  mkdir -p "$(dirname "$out")"',
      '  sed -e "s|@WEB@|$WEBMUSH_SINGLE_WEB_DIR|" -e "s|@DEFAULTS@|$WEBMUSH_SINGLE_DEFAULTS|" "$root/program.mjs" > "$out"',
      '  chmod 755 "$out"',
      "fi",
      'echo "$out"',
      "",
    ].join("\n"),
    "tools/release/log-build.mjs": [
      'import fs from "node:fs";',
      'fs.appendFileSync(process.env.STANDIN_LOG, JSON.stringify({ step: "build-program", args: process.argv.slice(2), cwd: process.cwd(), web: process.env.WEBMUSH_SINGLE_WEB_DIR, defaults: process.env.WEBMUSH_SINGLE_DEFAULTS }) + "\\n");',
      'if (process.env.STANDIN_FAIL === "build-program") process.exit(3);',
      "",
    ].join("\n"),
    "tools/release/finish.mjs": [
      logged("finish"),
      'import path from "node:path";',
      'import { spawnSync } from "node:child_process";',
      "const a = process.argv.slice(2);",
      "const opt = (n) => (a.includes(n) ? a[a.indexOf(n) + 1] : undefined);",
      'const bin = opt("--bin");',
      'const platform = opt("--target") ?? /\\(([^)]+)\\)/.exec(spawnSync(bin, ["--version"], { encoding: "utf8" }).stdout)[1];',
      'const out = opt("--out");',
      "fs.mkdirSync(out, { recursive: true });",
      'fs.copyFileSync(bin, path.join(out, "webmush-testmud-" + platform));',
      'fs.copyFileSync(path.join(opt("--web"), "LICENSE"), path.join(out, "LICENSE.txt"));',
      'fs.writeFileSync(path.join(out, "README.txt"), "an invented readme\\n");',
      'fs.writeFileSync(path.join(out, "SHA256SUMS"), "sums\\n");',
      'console.log(opt("--as") + ": finished " + platform);',
      "",
    ].join("\n"),
    "proxy/conformance/single.mjs": [logged("conformance"), ""].join("\n"),
    "tools/lib/watchdog.mjs": [
      logged("watchdog"),
      'import { spawn } from "node:child_process";',
      "const a = process.argv.slice(2);",
      'const rest = a[0] === "--limit" ? a.slice(2) : a;',
      'const c = spawn(rest[0], rest.slice(1), { stdio: "inherit" });',
      'process.on("SIGTERM", () => c.kill("SIGTERM"));',
      'c.on("exit", (code) => process.exit(code ?? 1));',
      "",
    ].join("\n"),
    "proxy/crates/webmush-wire/src/config.rs": [
      "pub const DEFAULT_PING_INTERVAL: f64 = 20.0;",
      "pub const DEFAULT_PING_TIMEOUT: f64 = 90.0;",
      "pub const DEFAULT_MAX_CONNECTIONS: usize = 17;",
      "pub const DEFAULT_MAX_CONNECTIONS_PER_CLIENT: usize = 3;",
      "",
    ].join("\n"),
    // The stand-in program: its version line; with --config, its start-up
    // lines and its answers.
    "program.mjs": [
      `#!${node}`,
      'import fs from "node:fs";',
      'import http from "node:http";',
      'import path from "node:path";',
      'import { createHash } from "node:crypto";',
      'import { gzipSync } from "node:zlib";',
      'const WEB = "@WEB@";',
      'const DEFAULTS = fs.readFileSync("@DEFAULTS@", "utf8");',
      "const a = process.argv.slice(2);",
      `if (a[0] === "--version") { console.log("webmush-testmud 0.1.0 (${NATIVE}); a stand-in"); process.exit(0); }`,
      'const text = fs.readFileSync(a[a.indexOf("--config") + 1], "utf8");',
      "const get = (t, k) => JSON.parse(new RegExp(`^${k} = (.*)$`, 'm').exec(t)[1]);",
      'const port = Number(/:([0-9]+)$/.exec(get(text, "listen"))[1]);',
      "const client = { mode: 'single', target: get(DEFAULTS, 'target'), world: get(DEFAULTS, 'world'),",
      "  title: get(DEFAULTS, 'title'), knownSites: get(text, 'known_sites'),",
      "  skipPlugins: get(DEFAULTS, 'skip_plugins'), maskTypingDefault: get(DEFAULTS, 'mask_typing_default'),",
      // The real program normalizes the entries; the stand-in gives them as written.
      "  webAccess: /^web_access = /m.test(text) ? get(text, 'web_access') : [] };",
      "const files = new Map();",
      "const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) {",
      "  const p = path.join(d, e.name); if (e.isDirectory()) walk(p);",
      "  else files.set('/' + path.relative(WEB, p), fs.readFileSync(p)); } };",
      "walk(WEB);",
      "const bytes = [...files.values()].reduce((n, b) => n + b.length, 0);",
      "process.stderr.write(`client files: ${files.size} embedded, ${bytes} bytes\\n`);",
      "const s = http.createServer((req, res) => {",
      "  res.setHeader('cross-origin-opener-policy', 'same-origin');",
      "  res.setHeader('cross-origin-embedder-policy', 'require-corp');",
      "  res.setHeader('cross-origin-resource-policy', 'same-origin');",
      "  if (req.url === '/client') return res.end(JSON.stringify(client));",
      "  const body = files.get(req.url);",
      "  if (!body) { res.statusCode = 404; return res.end(); }",
      "  const gz = /gzip/.test(req.headers['accept-encoding'] ?? '');",
      "  const tag = '\"' + createHash('sha256').update(body).digest('hex').slice(0, 16) + (gz ? '-gzip' : '') + '\"';",
      "  res.setHeader('etag', tag);",
      "  if (req.headers['if-none-match'] === tag) { res.statusCode = 304; return res.end(); }",
      "  if (gz) res.setHeader('content-encoding', 'gzip');",
      "  res.end(gz ? gzipSync(body) : body);",
      "});",
      "s.listen(port, '127.0.0.1', () => process.stderr.write(`listening on http://127.0.0.1:${port}/\\n`));",
      "process.on('SIGTERM', () => process.exit(0));",
      "setTimeout(() => process.exit(0), 10000);",
      "",
    ].join("\n"),
  });
}

/** A rules file for the stand-in tree's client, written at `file`. */
export function writeRules(file, over = {}) {
  lay(path.dirname(file), {
    [path.basename(file)]: JSON.stringify(
      { aboutLead: "An invented lead.", client: CLIENT, proxy: PROXY, ...over },
      null,
      2,
    ),
  });
}

/** The stand-ins' log: one entry per tool run, in order. */
export function readLog(file) {
  let text = "";
  try {
    text = readFileSync(file, "utf8");
  } catch {}
  return text
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

/**
 * Runs `main` of the script at `script` (release.mjs or service.mjs) in a
 * process of its own, with `ctx` (the tree whose tools it uses and, for
 * service.mjs, the platform and os-release text), from `cwd`.
 */
export function runMain(script, argv, ctx, cwd, env) {
  const driver = fileURLToPath(new URL("./test-driver.mjs", import.meta.url));
  return spawnSync(
    process.execPath,
    [
      "--disable-warning=ExperimentalWarning",
      driver,
      script,
      JSON.stringify(argv),
      JSON.stringify(ctx),
    ],
    { cwd, env, encoding: "utf8" },
  );
}

/** Every file under `dir`, relative, sorted. */
export function walk(dir, base = dir) {
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => {
      const p = path.join(dir, e.name);
      return e.isDirectory() ? walk(p, base) : [path.relative(base, p)];
    })
    .sort();
}

/** Every file under `dir` whose bytes hold `text` (links are not followed). */
export function holding(dir, text) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) out.push(...holding(p, text));
    else if (readFileSync(p).includes(text)) out.push(p);
  }
  return out;
}
