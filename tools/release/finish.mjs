// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The last step of a single-MUD binary's build: puts the built binary into
// the release folder under a name that says what it is and for which
// platform (`webmush-midgaard-aarch64-apple-darwin`, for one), writes
// README.txt beside it (how to run it behind a web server with TLS), copies
// its license beside it, and writes SHA256SUMS for all three. The license is
// a named edition's license text of the whole, copied as COPYING.txt (by
// path; it is never read as text here, only hashed), or, for WebMUSH itself
// (defaults without an edition's license), WebMUSH's own LICENSE from the
// embedded folder, copied as LICENSE.txt. Those files already there are
// replaced; anything else in the folder stays.
//
//   node tools/release/finish.mjs --as <make target> --bin <built binary> \
//     --defaults <defaults.toml> --web <embedded folder> --out <folder> [--target <platform>]
//
// --as is the make target that runs it, which begins every line it prints.
// Paths are taken from the current folder.
//
// With --target (a binary cross-built for another platform, which cannot run
// here) the version line is made from the defaults and the workspace version
// instead of asked of the binary.
//
// The binary is asked for its own version line, so the name and platform
// written are the ones built in.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "smol-toml";
import { isEdition, LICENSE_TEXT, OWN_LICENSE, readDefaults } from "./defaults.mjs";
import { onThisMachine } from "./service-files.mjs";

/** Lines of at most `width` characters, broken at spaces, each starting with `indent`. */
export function wrap(text, width = 79, indent = "") {
  const out = [];
  let line = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (line !== "" && indent.length + line.length + 1 + word.length > width) {
      out.push(indent + line);
      line = "";
    }
    line = line === "" ? word : `${line} ${word}`;
  }
  if (line !== "") out.push(indent + line);
  return out.join("\n");
}

/** The proxy workspace's version, which every binary of it carries. */
export function crateVersion() {
  const toml = fs.readFileSync(
    fileURLToPath(new URL("../../proxy/Cargo.toml", import.meta.url)),
    "utf8",
  );
  const cargo = /** @type {any} */ (parse(toml));
  const version = cargo.workspace?.package?.version;
  if (typeof version !== "string") {
    throw new Error("proxy/Cargo.toml has no [workspace.package] version");
  }
  return version;
}

/** The version line the binary prints (`--version`), made from its defaults. */
export function versionLineFor(defaults, version, platform) {
  const b = defaults.binary;
  const bundle =
    b.bundle_bytes === 0
      ? "no preloaded bundle"
      : `bundle ${b.bundle_bytes} bytes, sha256 ${b.bundle_sha256}`;
  const line = `${b.name} ${version} (${platform}); client page built ${b.page_built}; ${bundle}`;
  return b.source === undefined ? line : `${line}; source code ${b.source}`;
}

/** `name version (platform); ...` from the binary's `--version` line. */
export function parseVersionLine(line) {
  const m = /^(webmush-[A-Za-z0-9._-]+) (\S+) \(([A-Za-z0-9_.-]+)\);/.exec(line);
  if (!m) throw new Error(`not a version line: ${JSON.stringify(line)}`);
  return { name: m[1], version: m[2], platform: m[3] };
}

/**
 * README.txt for the release folder. Plain text, no real host names: the
 * public address is webmush.example.org.
 * @param {{
 *   file: string,
 *   name: string,
 *   platform: string,
 *   versionLine: string,
 *   defaults: any,
 * }} o
 */
export function readmeText(o) {
  const { name, file } = o;
  const b = o.defaults.binary;
  const c = o.defaults.client;
  const rule = "-".repeat(79);
  const para = (s) => wrap(s);
  const plugins = c.skip_plugins.length === 0 ? "none" : c.skip_plugins.join(", ");
  const edition = isEdition(o.defaults);
  // A binary built with the MUD's address needs none in its configuration,
  // and with a loopback listening address it runs with no configuration.
  const address = o.defaults.relay?.address;
  const listen = o.defaults.relay?.listen;
  // The program listens on an IP address only, so a name is left out here.
  const runsBare =
    address !== undefined &&
    listen !== undefined &&
    onThisMachine(listen) &&
    !/^localhost:/i.test(listen);
  return [
    name.toUpperCase(),
    "=".repeat(name.length),
    "",
    para(
      `${name} is a client for ${c.title} that runs in the browser. This one file holds ` +
        "the client page, the files preloaded into the client's install folder, and " +
        "their license notices. It serves the page to players and relays each player's " +
        "connection to the MUD. Nothing else needs to be installed on the server.",
    ),
    "",
    `  File:     ${file}`,
    wrap(`It runs on ${o.platform} only.`, 79, "            "),
    `  Version:  ${o.versionLine.split(";")[0]}`,
    `  Page:     built ${b.page_built}`,
    ...(b.bundle_bytes > 0
      ? [`  Bundle:   ${b.bundle_bytes} bytes, SHA-256:`, `            ${b.bundle_sha256}`]
      : ["  Bundle:   none (a test build)"]),
    "",
    // The lines the build's rules lead with, word for word: a named
    // edition's license, what it is based on, WebMUSH's own license, the
    // warranty line, and where its source code is; WebMUSH's own build, the
    // one text its rules give.
    ...b.lead.flatMap((line) => [para(line), ""]),
    para(
      edition
        ? `\`${name} --licenses\` prints those lines, then the full text of the license of ` +
            "the whole, which is also beside this file as COPYING.txt, WebMUSH's own license, and " +
            "the third-party copyright and license notices, those of the preloaded files and " +
            `those of the third-party pieces in the page. The page's About box shows them too. \`${name} --version\` prints the ` +
            "version and these facts on one line."
        : `\`${name} --licenses\` prints that text, then WebMUSH's license, which is also ` +
            "beside this file as LICENSE.txt, and the third-party copyright and license " +
            "notices, those of the third-party pieces in the page and those of the preloaded " +
            `files. The page's About box shows them too. \`${name} --version\` prints the ` +
            "version and these facts on one line.",
    ),
    "",
    rule,
    "RUNNING IT",
    rule,
    "",
    ...(runsBare
      ? [
          para(
            `On your own computer no configuration is needed: run ${file} and open the ` +
              `address it prints, http://${listen}/, in the browser. Only that computer can ` +
              "reach it. Ctrl-C stops it.",
          ),
          "",
          "On a server:",
          "",
        ]
      : []),
    para(
      `1. Copy ${file} to the server, for example as /usr/local/bin/${name}, and make it ` +
        "executable (chmod 755). Check it first against SHA256SUMS (below).",
    ),
    "",
    para(
      address === undefined
        ? `2. Write its configuration: \`${name} --print-example-config > ${name}.toml\`. ` +
            "The example explains every setting. Change the lines marked CHANGE: " +
            "allowed_origins (the address players open in the browser, such as " +
            `https://webmush.example.org) and the address of [targets.${c.target}] (the MUD's ` +
            "host and telnet port). Until the address is changed the program refuses to start."
        : `2. Write its configuration: \`${name} --print-example-config > ${name}.toml\`. ` +
            "The example explains every setting. Change the line marked CHANGE: " +
            "allowed_origins (the address players open in the browser, such as " +
            `https://webmush.example.org). The MUD's address, ${address}, is built in; an ` +
            `address in [targets.${c.target}] replaces it.`,
    ),
    "",
    para(
      `3. Run it: \`${name} --config ${name}.toml\`. It stays in the foreground, writes ` +
        "one line per connection and per refusal to standard error, and stops on SIGTERM " +
        "or Ctrl-C, closing open connections with code 1001. Run it under a service " +
        "manager (systemd or similar) as an ordinary user, never as root; it needs no " +
        "files but its configuration, and a folder only if record_dir is set.",
    ),
    "",
    para(
      (runsBare
        ? `\`${name} --help\` says what it needs. `
        : `\`${name}\` with no arguments says what it needs. `) +
        "A configuration it cannot use stops it at once with exit code 2 and one line " +
        "naming the field and the problem.",
    ),
    "",
    rule,
    "WHAT IS BUILT IN, AND WHAT IS CONFIGURED",
    rule,
    "",
    "Built in, fixed when the file was made:",
    `  - the client page, the preloaded bundle and the notices`,
    `  - one MUD: target name "${c.target}", world file ${c.world},`,
    `    title "${c.title}"`,
    wrap(`plugin files of that world not loaded: ${plugins}`, 79, "    ").replace(/^ {4}/, "  - "),
    "",
    "From the configuration file:",
    "  - listen: where it listens (required)",
    "  - allowed_origins: the public address players open (required)",
    address === undefined
      ? `  - [targets.${c.target}] address: the MUD's host and port (required)`
      : wrap(
          `[targets.${c.target}] address: the MUD's host and port (optional; built in as ` +
            `${address})`,
          79,
          "    ",
        ).replace(/^ {4}/, "  - "),
    "  - max_connections, max_connections_per_client, ping_interval, ping_timeout,",
    "    connect_timeout, trusted_proxies, record_dir, send_mud_address (optional;",
    "    defaults in the example)",
    "  - in [client]: title, known_sites, skip_plugins and mask_typing_default may",
    "    replace the built-in values",
    "",
    para(
      "Not configurable: [client] mode, target and world (a value equal to the built-in " +
        "one is accepted, any other is refused), and there is no second target: a " +
        "configuration naming another [targets.*] is refused. The browser never supplies " +
        "an address, so no configuration turns this program into a relay to other hosts.",
    ),
    "",
    rule,
    "BEHIND A WEB SERVER WITH TLS",
    rule,
    "",
    para(
      "The program speaks plain HTTP. Let it listen on 127.0.0.1 and put a web server " +
        "in front that gives players HTTPS (browsers require a secure page for the " +
        "client) and passes WebSocket upgrades through. The front connects to the " +
        "address in `listen`; nothing else should be able to.",
    ),
    "",
    "Headers the program sends itself, on every response, errors included:",
    "  Cross-Origin-Opener-Policy: same-origin",
    "  Cross-Origin-Embedder-Policy: require-corp",
    "  Cross-Origin-Resource-Policy: same-origin",
    "  X-Content-Type-Options: nosniff",
    "  Cache-Control: no-cache on the page's files (keep them, but ask first);",
    "                 no-store on /ws, /targets, /client and every error",
    "and on files: ETag, and Content-Encoding: gzip with Vary: Accept-Encoding",
    "when the browser accepts gzip and a compressed copy was made at build time.",
    "",
    para(
      "The front must not strip or replace any of these. Without the three " +
        "Cross-Origin headers the browser does not isolate the page and the client " +
        "cannot start. In nginx that means no proxy_hide_header for them and no " +
        "add_header of the same names. Do not compress responses again, and do not " +
        "cache /ws, /targets or /client.",
    ),
    "",
    "The front must pass on:",
    "  - the WebSocket upgrade at /ws: HTTP/1.1 with the Upgrade and Connection",
    "    headers",
    "  - the Host header",
    "  - X-Forwarded-For set to the real peer's address, not appended to what the",
    "    browser sent (the program believes it only from addresses listed in",
    "    trusted_proxies, and counts connection limits per address)",
    "  - long read timeouts: the program pings every ping_interval seconds",
    "",
    "An example for nginx, with the relay under a path of its own (/mud/ here; any",
    "path, even a long secret one, works the same way). In the http block:",
    "",
    "  map $http_upgrade $connection_upgrade {",
    "      default upgrade;",
    "      ''      close;",
    "  }",
    "",
    "and the site:",
    "",
    "  server {",
    "      listen 443 ssl;",
    "      server_name webmush.example.org;",
    "      ssl_certificate     /etc/ssl/webmush/fullchain.pem;",
    "      ssl_certificate_key /etc/ssl/webmush/privkey.pem;",
    "",
    "      # The trailing slash on both: /mud/x reaches the relay as /x.",
    "      location /mud/ {",
    "          proxy_pass http://127.0.0.1:8740/;",
    "          # The WebSocket upgrade (/mud/ws) needs HTTP/1.1 and both headers.",
    "          proxy_http_version 1.1;",
    "          proxy_set_header Upgrade    $http_upgrade;",
    "          proxy_set_header Connection $connection_upgrade;",
    "          proxy_set_header Host            $host;",
    "          proxy_set_header X-Forwarded-For $remote_addr;",
    "          # A quiet MUD sends nothing for a while; the relay pings every",
    "          # ping_interval seconds, well inside these.",
    "          proxy_read_timeout 300s;",
    "          proxy_send_timeout 300s;",
    "          proxy_buffering off;",
    "      }",
    "  }",
    "",
    para(
      "Players open https://webmush.example.org/mud/ (nginx sends /mud to /mud/). The " +
        "relay answers its root with a redirect to the page, ui/index.html, given as a " +
        "relative address, so it lands on /mud/ui/index.html; every address in the page " +
        "is relative too. To serve the client at the site's root instead, use " +
        "location / and proxy_pass http://127.0.0.1:8740; (no slash).",
    ),
    "",
    para(
      'With this front the configuration has allowed_origins = ["https://webmush.example.org"] ' +
        '(the origin only, never the path) and trusted_proxies = ["127.0.0.1"]. This nginx ' +
        "configuration has not been run by the build; treat it as a starting point and " +
        "test it.",
    ),
    "",
    rule,
    "CHECKING THE FILES",
    rule,
    "",
    `SHA256SUMS holds the SHA-256 of the binary, of ${edition ? "COPYING.txt" : "LICENSE.txt"} and of this file:`,
    "  shasum -a 256 -c SHA256SUMS      (macOS)",
    "  sha256sum -c SHA256SUMS          (Linux)",
    "",
  ].join("\n");
}

const sha256 = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

function run(bin, flag) {
  const r = spawnSync(bin, [flag], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`${bin} ${flag} exited ${r.status}: ${r.stderr}`);
  return r.stdout;
}

function main(argv) {
  const opt = (n) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : undefined);
  const [as, binArg, defaultsArg, webArg, outArg] = [
    "--as",
    "--bin",
    "--defaults",
    "--web",
    "--out",
  ].map(opt);
  if (!as || !binArg || !defaultsArg || !webArg || !outArg) {
    console.error(
      "finish: usage: node tools/release/finish.mjs --as TARGET --bin BINARY " +
        "--defaults DEFAULTS.toml --web FOLDER --out FOLDER [--target PLATFORM]",
    );
    return 2;
  }
  const say = (s) => console.log(`${as}: ${s}`);
  try {
    const bin = path.resolve(binArg);
    const out = path.resolve(outArg);
    const defaults = readDefaults(fs.readFileSync(path.resolve(defaultsArg), "utf8"));
    const target = opt("--target");
    // A binary built for another platform cannot be run here: its version
    // line is made from what it was built with, the same way it makes it.
    const versionLine =
      target === undefined
        ? run(bin, "--version").trim()
        : versionLineFor(defaults, crateVersion(), target);
    const v = parseVersionLine(versionLine);
    if (v.name !== defaults.binary.name) {
      throw new Error(`the binary is ${v.name}, the defaults are for ${defaults.binary.name}`);
    }
    const file = `${v.name}-${v.platform}`;
    const edition = isEdition(defaults);
    // A named edition's license text of the whole, or WebMUSH's own license.
    const license = path.join(path.resolve(webArg), edition ? LICENSE_TEXT : OWN_LICENSE);
    const licenseCopy = edition ? "COPYING.txt" : "LICENSE.txt";
    if (!fs.existsSync(license) || fs.statSync(license).size === 0) {
      throw new Error(
        `${license} is missing or empty: the license text must travel with the binary`,
      );
    }
    if (edition && sha256(license) !== defaults.binary.license_text_sha256) {
      throw new Error(`${license} is not the license text the binary was built with`);
    }
    if (!edition && fs.existsSync(path.join(path.resolve(webArg), LICENSE_TEXT))) {
      throw new Error(
        `${path.join(path.resolve(webArg), LICENSE_TEXT)} is there, but the binary has no ` +
          "license of its own: the folder is another build's",
      );
    }
    // Only what this script writes is replaced: a binary of this
    // program (any platform), README.txt, the license's copy and SHA256SUMS
    // (and for WebMUSH's own build an edition's COPYING.txt, which would no
    // longer be true). Other files and folders (another platform's release,
    // notes) stay.
    const written = edition
      ? ["README.txt", "COPYING.txt", "SHA256SUMS"]
      : ["README.txt", "LICENSE.txt", "COPYING.txt", "SHA256SUMS"];
    fs.mkdirSync(out, { recursive: true });
    for (const e of fs.readdirSync(out, { withFileTypes: true })) {
      const ours = written.includes(e.name) || e.name.startsWith(`${v.name}-`);
      if (e.isFile() && ours) fs.rmSync(path.join(out, e.name));
    }
    fs.copyFileSync(bin, path.join(out, file));
    fs.chmodSync(path.join(out, file), 0o755);
    const readme = readmeText({ file, name: v.name, platform: v.platform, versionLine, defaults });
    fs.writeFileSync(path.join(out, "README.txt"), readme);
    fs.copyFileSync(license, path.join(out, licenseCopy));
    const sums = [file, licenseCopy, "README.txt"].map((f) => `${sha256(path.join(out, f))}  ${f}`);
    fs.writeFileSync(path.join(out, "SHA256SUMS"), sums.join("\n") + "\n");
    const size = fs.statSync(path.join(out, file)).size;
    say(`${path.join(outArg, file)} (${size} bytes)`);
    say(versionLine);
    say(
      edition
        ? `${path.join(outArg, "COPYING.txt")}, the license text: ` +
            `${fs.statSync(path.join(out, "COPYING.txt")).size} bytes, sha256 ` +
            defaults.binary.license_text_sha256
        : `${path.join(outArg, "LICENSE.txt")}, WebMUSH's license: ` +
            `${fs.statSync(path.join(out, "LICENSE.txt")).size} bytes, sha256 ` +
            sha256(path.join(out, "LICENSE.txt")),
    );
    say(`${path.join(outArg, "README.txt")}, ${path.join(outArg, "SHA256SUMS")}`);
    if (target !== undefined) {
      say(
        `built for ${target} and not run here. On the server: ` +
          `./${file} --version  and  ./${file} --licenses | head`,
      );
    }
  } catch (e) {
    console.error(`${as}: ${e.message}`);
    return 1;
  }
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
