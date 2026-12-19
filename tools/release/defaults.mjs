// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The defaults file the single-MUD binary is built with, from a rules file
// that has a client. A rules file is one of two kinds, and the defaults file
// says which by the keys of its [binary] section:
//
// - a named build (`edition`): the edition's name, license and source
//   address, the lines it leads with, and the size and SHA-256 of its
//   license text, bundle/COPYING.txt, which must be in the folder;
// - WebMUSH itself (`aboutLead`): the product WebMUSH, the rules' aboutLead
//   as the one line it leads with, and none of those four keys (`license`,
//   `source`, `license_text_bytes`, `license_text_sha256`). Its license is
//   WebMUSH's own, the folder's LICENSE; the folder must not hold a
//   bundle/COPYING.txt, which would be some other build's.
//
// Either way it holds the client settings of the rules file (target, title,
// world, plugins left out), the placeholder address the builder makes
// configurations with, facts about the folder it embeds (when the page was
// built, the bundle's size and SHA-256), and in its [relay] section the
// rules' proxy.listen and, when the rules give one, proxy.address. A binary
// built with that address needs no configuration file for it, and when it
// also listens on a loopback address it runs with no arguments at all, for
// the computer it is on. When the rules' proxy.webAccess lists any site, the
// [relay] section also holds it as `web_access`, as the rules write it: the
// sites scripts may request unless a configuration file gives its own
// `web_access`. The binary's build script reads it, so these values
// exist in one place, the rules file. The rules file is read and checked as
// every tool reads one (tools/bundle/rules.mjs), as a build given to others.
//
//   node tools/release/defaults.mjs <rules.json> <web folder> <out.toml> [--no-bundle]
//
// Paths are taken from the current folder; the header names the rules file
// as it was given.
//
// `--no-bundle` is for a test build whose folder has no bundle; otherwise a
// missing bundle is an error.

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { leadLines, sourceLine } from "../bundle/layers.mjs";
import { loadRules, PLACEHOLDER_ADDRESS, rulesProblems, sourceAddress } from "../bundle/rules.mjs";

export const BUNDLE = "bundle/webmush.bundle";
/** The license of a named build as a whole, copied beside the notices by preloaded-client.mjs. */
export const LICENSE_TEXT = "bundle/COPYING.txt";
/** WebMUSH's own license, in every client folder: the license of a build without an edition. */
export const OWN_LICENSE = "LICENSE";
/** The product a build without an edition names: WebMUSH itself. */
export const STOCK_PRODUCT = "WebMUSH";

/** A TOML basic string (JSON's escapes are a subset of TOML's). */
const str = (s) => JSON.stringify(s);

/**
 * Facts about the folder to embed. A named build's folder (`edition`, the
 * default) must hold its license text, which is measured; any other's must
 * not hold one.
 * @param {string} web
 * @param {{ bundle: boolean, edition?: boolean }} o
 * @returns {{ pageBuilt: string, bundleBytes: number, bundleSha256: string,
 *   licenseTextBytes?: number, licenseTextSha256?: string }}
 */
export function folderFacts(web, o) {
  const buildJson = path.join(web, "build.json");
  if (!fs.existsSync(buildJson)) throw new Error(`${buildJson} is missing: run make build`);
  const built = JSON.parse(fs.readFileSync(buildJson, "utf8")).built;
  if (typeof built !== "string" || built === "") {
    throw new Error(`${buildJson} has no "built" time`);
  }
  const licenseFile = path.join(web, LICENSE_TEXT);
  let licenseFacts = {};
  if (o.edition === false) {
    if (fs.existsSync(licenseFile)) {
      throw new Error(
        `${licenseFile} is there, but these rules have no "edition": the folder is another build's`,
      );
    }
  } else {
    // Hashed and measured, never printed: it may be a package's own file.
    if (!fs.existsSync(licenseFile)) {
      throw new Error(`${licenseFile} is missing: the build's license text must travel with it`);
    }
    const license = fs.readFileSync(licenseFile);
    if (license.length === 0) throw new Error(`${licenseFile} is empty`);
    licenseFacts = {
      licenseTextBytes: license.length,
      licenseTextSha256: createHash("sha256").update(license).digest("hex"),
    };
  }
  if (!o.bundle) {
    return { pageBuilt: built, bundleBytes: 0, bundleSha256: "", ...licenseFacts };
  }
  const file = path.join(web, BUNDLE);
  if (!fs.existsSync(file)) throw new Error(`${file} is missing`);
  const bytes = fs.readFileSync(file);
  return {
    pageBuilt: built,
    bundleBytes: bytes.length,
    bundleSha256: createHash("sha256").update(bytes).digest("hex"),
    ...licenseFacts,
  };
}

/** The program's name for a rules file's client: `webmush-<target>`. */
export const programName = (client) => `webmush-${client.target}`;

/** Whether a defaults file (as `readDefaults` gives it) is a named build's: it has a license of the whole. */
export const isEdition = (defaults) => defaults.binary.license !== undefined;

/**
 * The defaults file's text. The rules are checked first, as a build given to
 * others: a client, and either a named build (`edition`) with a source
 * address or WebMUSH itself (`aboutLead`).
 * @param {any} rules a rules file's rules, merged over its base (see tools/bundle/rules.mjs)
 * @param {{ pageBuilt: string, bundleBytes: number, bundleSha256: string,
 *   licenseTextBytes?: number, licenseTextSha256?: string }} facts
 * @param {string} rulesName the rules file as named in the header
 */
export function defaultsToml(rules, facts, rulesName) {
  const problems = rulesProblems(rules, rulesName, { distributed: true });
  if (problems.length > 0) throw new Error(problems.join("; "));
  const c = rules.client;
  if (c === undefined) throw new Error(`${rulesName} has no "client"`);
  if (rules.edition === undefined && rules.aboutLead === undefined) {
    throw new Error(`${rulesName} has neither "edition" nor "aboutLead"`);
  }
  if (rules.proxy.address === PLACEHOLDER_ADDRESS) {
    throw new Error(
      `${rulesName}: "proxy.address" is the example configuration's placeholder, not a MUD`,
    );
  }
  const webAccess = rules.proxy.webAccess ?? [];
  const e = rules.edition;
  if (e !== undefined && typeof facts.licenseTextBytes !== "number") {
    throw new Error(`${rulesName} has "edition", but the folder's facts have no license text`);
  }
  // A named build: its license, source address and lead lines, and its
  // license text's facts. WebMUSH itself: the rules' lead, word for word.
  const kind =
    e === undefined
      ? [`product = ${str(STOCK_PRODUCT)}`, `lead = [${str(rules.aboutLead)}]`]
      : [
          `product = ${str(e.name)}`,
          `license = ${str(e.license)}`,
          `source = ${str(sourceAddress(rules))}`,
          `lead = [${[...leadLines(rules), sourceLine(rules)].map(str).join(", ")}]`,
        ];
  const licenseText =
    e === undefined
      ? []
      : [
          `license_text_bytes = ${facts.licenseTextBytes}`,
          `license_text_sha256 = ${str(facts.licenseTextSha256)}`,
        ];
  return [
    "# Copyright (c) 2026 aardcentaur",
    "# SPDX-License-Identifier: MIT",
    "",
    `# Made by tools/release/defaults.mjs from ${rulesName}; not edited by hand.`,
    "# The settings built into the single-MUD binary.",
    "",
    "[binary]",
    `name = ${str(programName(c))}`,
    ...kind,
    `placeholder_address = ${str(PLACEHOLDER_ADDRESS)}`,
    `page_built = ${str(facts.pageBuilt)}`,
    `bundle_bytes = ${facts.bundleBytes}`,
    `bundle_sha256 = ${str(facts.bundleSha256)}`,
    ...licenseText,
    "",
    "[client]",
    `target = ${str(c.target)}`,
    `title = ${str(c.title)}`,
    `world = ${str(c.world)}`,
    `skip_plugins = [${c.skipPlugins.map(str).join(", ")}]`,
    `mask_typing_default = ${c.maskTypingDefault === true}`,
    "",
    "[relay]",
    `listen = ${str(rules.proxy.listen)}`,
    ...(rules.proxy.address === undefined ? [] : [`address = ${str(rules.proxy.address)}`]),
    ...(webAccess.length === 0 ? [] : [`web_access = [${webAccess.map(str).join(", ")}]`]),
    "",
  ].join("\n");
}

/**
 * Reads back a defaults file this script wrote: `{ section: { key: value } }`.
 * Every value it writes is also JSON, so each is read with JSON.parse.
 */
export function readDefaults(text) {
  const out = {};
  let section = null;
  for (const line of text.split("\n")) {
    const head = /^\[(\w+)\]$/.exec(line);
    if (head) {
      section = out[head[1]] = {};
      continue;
    }
    const kv = /^(\w+) = (.*)$/.exec(line);
    if (kv && section) section[kv[1]] = JSON.parse(kv[2]);
  }
  return out;
}

function main(argv) {
  const files = argv.filter((a) => !a.startsWith("--"));
  if (files.length !== 3) {
    console.error(
      "usage: node tools/release/defaults.mjs <rules.json> <web folder> <out.toml> [--no-bundle]",
    );
    return 2;
  }
  const [rulesFile, web, out] = files.map((f) => path.resolve(f));
  try {
    const name = files[0];
    const rules = loadRules(rulesFile, { name, distributed: true });
    const facts = folderFacts(web, {
      bundle: !argv.includes("--no-bundle"),
      edition: rules.edition !== undefined,
    });
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, defaultsToml(rules, facts, name));
  } catch (e) {
    console.error(`defaults: ${e.message}`);
    return 1;
  }
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
