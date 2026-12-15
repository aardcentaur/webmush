// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// `make client`: the proxy alone, serving the built client and relaying to
// the MUDs its configuration names. Nothing else is started: no fake MUD and
// no test page. This script only prepares: it checks the configuration and
// prints the address; `make` then runs the proxy itself in the foreground, so
// Ctrl-C reaches it directly and nothing is left running behind a wrapper.
//
// The configuration is the player's own file (git ignores it). The first run
// makes it from the proxy's example, with the allowed origin set to the
// address the proxy listens on, and stops so the player can name their MUD.
//
// usage: node tools/serve/client.mjs <config file>

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "smol-toml";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/**
 * A configuration text, parsed.
 * @param {string} text
 * @returns {{ listen?: unknown, targets?: Record<string, { address?: unknown }> }}
 */
const config = (text) => /** @type {any} */ (parse(text));

/** The `listen` address a configuration text names, or the proxy's default. */
export function listenAddress(text) {
  const { listen } = config(text);
  return typeof listen === "string" ? listen : "127.0.0.1:8740";
}

/** The example configuration with its allowed origin set to the listen address. */
export function firstConfig(example) {
  const origin = `http://${listenAddress(example)}`;
  return example.replace(/^allowed_origins\s*=.*$/m, `allowed_origins = ["${origin}"]`);
}

/** The target names a configuration text declares. */
export function targetNames(text) {
  return Object.keys(config(text).targets ?? {});
}

/** The `address` of the target `name` in a configuration text, or null. */
export function targetAddress(text, name) {
  const address = config(text).targets?.[name]?.address;
  return typeof address === "string" ? address : null;
}

function main(argv) {
  const config = resolve(root, argv[0] ?? "webmush-proxy.local.toml");
  if (!existsSync(config)) {
    const example = readFileSync(resolve(root, "proxy/webmush-proxy.example.toml"), "utf8");
    writeFileSync(config, firstConfig(example));
    console.log(`client: made ${config} from the example.`);
    console.log("client: edit its [targets] section so it names your MUD's host and port,");
    console.log("client: then run `make client` again.");
    return 2;
  }
  const bin = resolve(root, "proxy/target/release/webmush-proxy");
  if (!existsSync(bin)) {
    console.error(`client: no proxy binary at ${bin}: run make build`);
    return 1;
  }
  const text = readFileSync(config, "utf8");
  const names = targetNames(text);
  console.log(
    `client: MUDs offered: ${
      names.length ? names.join(", ") : "none (add a [targets.name] section)"
    }`,
  );
  console.log(`client: open  http://${listenAddress(text)}/ui/index.html`);
  console.log("client: Ctrl-C here stops it.");
  console.log(`client: starting ${bin}`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
