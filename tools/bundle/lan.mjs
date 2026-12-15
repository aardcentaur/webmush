// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// A single-MUD client built with LAN=1 (`make midgaardlocal LAN=1`, for one):
// the relay listens on every network interface so that browsers on other
// machines of the local network can reach it.
//
// The player's own configuration is never changed. From it a second one is
// derived on every run, identical except that it listens on 0.0.0.0 (same
// port), allows that (allow_public_listen), and allows the page addresses
// another machine would use: this machine's IPv4 addresses and host name, as
// well as 127.0.0.1 and localhost. The addresses are read from the machine at
// run time, printed on the terminal and written only to that derived file,
// which git ignores.

import os from "node:os";

/** The port of a `listen` address such as "127.0.0.1:8741" or "[::1]:8741". */
export function portOf(listen) {
  const m = /:(\d+)$/.exec(listen);
  if (!m) throw new Error(`listen ${JSON.stringify(listen)} has no port`);
  return Number(m[1]);
}

/**
 * This machine's IPv4 addresses on interfaces that are up and not loopback,
 * and its host name, as the system gives them.
 * @returns {{ addresses: string[], hostname: string }}
 */
export function machineNames() {
  const addresses = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family === "IPv4" && !a.internal) addresses.push(a.address);
    }
  }
  return { addresses: [...new Set(addresses)], hostname: os.hostname() };
}

/** The page addresses (origins) allowed when listening on the network. */
export function lanOrigins(port, names, existing = []) {
  const list = [
    ...existing,
    `http://127.0.0.1:${port}`,
    `http://localhost:${port}`,
    ...names.addresses.map((a) => `http://${a}:${port}`),
    ...(names.hostname ? [`http://${names.hostname.toLowerCase()}:${port}`] : []),
  ];
  return [...new Set(list)];
}

const LISTEN = /^listen\s*=\s*"([^"]*)"[^\n]*$/m;
const ORIGINS = /^allowed_origins\s*=\s*\[[\s\S]*?\][^\n]*$/m;
const PUBLIC = /^allow_public_listen\s*=[^\n]*\n?/m;

/**
 * The derived configuration's text: `text` with listen, allow_public_listen
 * and allowed_origins replaced (or added where they were absent), every
 * other line as it was.
 * @param {string} text the player's configuration
 * @param {{ addresses: string[], hostname: string }} names
 * @param {string} source the player's file, named in the header
 * @param {string} as the make target named in the header
 */
export function lanConfig(text, names, source, as) {
  if (typeof as !== "string" || as === "") {
    throw new Error("lanConfig needs the make target's name");
  }
  const listen = LISTEN.exec(text);
  if (!listen) throw new Error(`${source} has no listen line`);
  const port = portOf(listen[1]);
  const had = ORIGINS.exec(text);
  const existing = had ? [...had[0].matchAll(/"([^"]*)"/g)].map((m) => m[1]) : [];
  const origins = lanOrigins(port, names, existing);
  const originsLine = `allowed_origins = [${origins.map((o) => JSON.stringify(o)).join(", ")}]`;
  let out = text
    .replace(PUBLIC, "")
    .replace(LISTEN, `listen = "0.0.0.0:${port}"\nallow_public_listen = true`);
  out = had
    ? out.replace(ORIGINS, originsLine)
    : out.replace(LISTEN, (l) => `${l}\n${originsLine}`);
  return [
    `# Made from ${source} by \`make ${as} LAN=1\` on every run; changes here`,
    "# are lost. It holds this machine's network addresses: it is private and git",
    "# ignores it.",
    "",
    out,
  ].join("\n");
}

/**
 * What `LAN=1` prints, every time: where it listens, the addresses to open,
 * and why a page opened at a network address will not work as it does on
 * this machine, with the ways that do.
 * `binary` is the make target that builds the client's single-file binary,
 * named in the way through a web server with a certificate. Without one
 * (`binary: false`) that way is left out and the ways after it are lettered
 * one earlier.
 * @param {{ port: number, names: { addresses: string[], hostname: string }, file: string,
 *   binary: string | false }} o
 */
export function lanNotice(o) {
  const { port } = o;
  const binary = o.binary;
  if (binary !== false && (typeof binary !== "string" || binary === "")) {
    throw new Error("lanNotice needs the binary's make target, or binary: false");
  }
  // The ways' letters: a, b, c, d with the binary's way (b), else a, b, c.
  const letter = (n) => "abcd"[binary ? n : n - 1];
  const host = o.names.hostname || "this-machine";
  const first = o.names.addresses[0] ?? host;
  const pages = lanOrigins(port, o.names).filter((a) => !/127\.0\.0\.1|localhost/.test(a));
  return [
    `LAN=1: the relay listens on every network interface (0.0.0.0:${port}), with ${o.file}.`,
    "Any machine on this network can reach it while it runs. It relays only to the one",
    "MUD in your configuration, within that configuration's connection limits. Ctrl-C",
    "stops it.",
    "",
    "Page addresses it accepts from other machines (printed here only):",
    ...pages.map((p) => `  ${p}/`),
    "",
    "READ THIS, or LAN=1 will look broken. A page opened at a network address over",
    "plain http (such as http://" + first + `:${port}/) is not what browsers call a`,
    "secure context; only https:// pages and http://localhost or http://127.0.0.1 are.",
    "There the browser gives the page no private file storage and no shared memory, so",
    "WebMUSH starts crippled and says so at the top of the page:",
    '  "Nothing will be saved: this browser does not give the page its private file',
    '  system ...", "Dialogs from scripts cannot work: the page is not cross-origin',
    '  isolated ..." and "Runaway scripts cannot be stopped ...". Scripts that ask',
    "  for a GUID fail too.",
    "What works, on the other machine:",
    "  (a) A computer: the simplest, and needs no LAN=1 at all: an SSH tunnel to this",
    `      machine, ssh -L ${port}:127.0.0.1:${port} ${host}`,
    `      then open http://127.0.0.1:${port}/ there.`,
    ...(binary
      ? [
          "  (b) Phones, tablets and Safari: real HTTPS, through the web server with a",
          "      certificate you already have. Build the Linux single-file client with",
          `      make ${binary} TARGET=x86_64-unknown-linux-musl, copy it to the server, run`,
          "      it there listening on 127.0.0.1 with allowed_origins set to the public https://",
          "      address, behind that web server (dist/release/x86_64-unknown-linux-musl/",
          "      README.txt has the steps and a front configuration). No LAN=1 needed.",
        ]
      : []),
    `  (${letter(2)}) Chrome, Edge and other Chromium browsers: open`,
    "      chrome://flags/#unsafely-treat-insecure-origin-as-secure, enter",
    `      http://${first}:${port}, enable it and relaunch; or start the browser with`,
    `      --unsafely-treat-insecure-origin-as-secure=http://${first}:${port}`,
    "      (Chromium's documentation says the switch also needs --user-data-dir=<a folder>).",
    `  (${letter(3)}) Firefox: about:config, set dom.securecontext.allowlist to`,
    `      ${first} (host names, comma-separated). The preference exists; its effect`,
    "      on WebMUSH is untested.",
    ...(binary
      ? [
          "  Safari, and browsers on phones and tablets, have no such setting that is known:",
          "  use (b).",
        ]
      : ["  Safari, and browsers on phones and tablets, have no such setting that is known."]),
  ].join("\n");
}
