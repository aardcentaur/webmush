// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The About box's texts, fixed at build time. The repository's license
// (`LICENSE`) and third-party notices (`THIRD_PARTY_NOTICES.txt`) are copied
// unchanged to the client's root (other tools read them there), beside
// `build.json`, which says which build this is:
//
//   { "product": "WebMUSH", "version": "<package.json's version, or null>",
//     "built": "<the build's time, ISO 8601, UTC>" }
//
// Nothing else goes in it: no user name, no folder, no host. A build may be
// told its version: when the environment variable WEBMUSH_BUILD_VERSION is
// set and not empty, it is the version in place of package.json's (a
// release built from a commit passes the commit's first 7 characters). A
// build without it shows what it always did.
//
// From the same texts it writes `ui/about-text.js`, the module the page
// imports with every text of the About box in it (ui/about.ts composes
// them), so the box reads nothing from the server when it opens. A named
// build (tools/bundle/preloaded-client.mjs) writes that module again with its own
// lead, its license text and its preloaded files' notices; a build with
// preloaded files and no name writes it again with the lead its rules give
// and its preloaded files' notices. A text that is missing or empty stops
// the build.

import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { aboutText, parseBuild } from "../../ui/about.ts";

/** The repository files copied to the client's root, by name. */
export const COPIED = ["LICENSE", "THIRD_PARTY_NOTICES.txt"];

/** The environment variable that tells the build its version. */
export const VERSION_VARIABLE = "WEBMUSH_BUILD_VERSION";

/**
 * The build's facts for the About box.
 * @param {unknown} pkg package.json, parsed
 * @param {Date} now
 * @param {string} [told] the version the build was told; used when not empty
 * @returns {{ product: string, version: string | null, built: string }}
 */
export function buildFacts(pkg, now, told) {
  const v =
    typeof pkg === "object" && pkg !== null
      ? /** @type {Record<string, unknown>} */ (pkg)["version"]
      : undefined;
  const given = typeof told === "string" && told !== "" ? told : null;
  return {
    product: "WebMUSH",
    version: given ?? (typeof v === "string" && v !== "" ? v : null),
    built: now.toISOString(),
  };
}

/** Where the About box's module is written, relative to the client's root. */
export const ABOUT_MODULE = "ui/about-text.js";

/**
 * The About box's module: its texts, composed by ui/about.ts from `sources`
 * (see `AboutSources` there), as one exported constant.
 * @param {Parameters<typeof aboutText>[0]} sources
 * @returns {string} JavaScript
 */
export function aboutModule(sources) {
  return [
    "// The About box's texts, written by the build (tools/build/about-files.mjs).",
    `export const ABOUT_TEXT = ${JSON.stringify(aboutText(sources), null, 2)};`,
    "",
  ].join("\n");
}

/**
 * Writes the About box's module into the client's root `out`, from the
 * build.json, LICENSE and THIRD_PARTY_NOTICES.txt already there, and `named`
 * for a named build or `preloaded` for a build with preloaded files and no
 * name (never both).
 * @param {string} out
 * @param {Parameters<typeof aboutText>[0]["named"]} [named]
 * @param {Parameters<typeof aboutText>[0]["preloaded"]} [preloaded]
 */
export function writeAboutModule(out, named, preloaded) {
  const read = (f) => {
    const p = path.join(out, f);
    if (!existsSync(p)) throw new Error(`${p} is missing: the About box needs it`);
    return readFileSync(p, "utf8");
  };
  const facts = parseBuild(JSON.parse(read("build.json")));
  const text = aboutModule({
    facts,
    license: read("LICENSE"),
    thirdParty: read("THIRD_PARTY_NOTICES.txt"),
    ...(named === undefined ? {} : { named }),
    ...(preloaded === undefined ? {} : { preloaded }),
  });
  mkdirSync(path.join(out, "ui"), { recursive: true });
  writeFileSync(path.join(out, ABOUT_MODULE), text);
}

/**
 * Copies the license files, writes build.json and the About box's module
 * into `out`.
 * @param {string} root repository root
 * @param {string} out the client's root (dist/web)
 * @param {Date} now
 * @param {string | undefined} [told] the version the build was told
 *   (default: the environment's WEBMUSH_BUILD_VERSION)
 * @returns {{ written: string[], errors: string[] }}
 */
export function writeAboutFiles(root, out, now, told = process.env[VERSION_VARIABLE]) {
  const written = [];
  const errors = [];
  for (const f of COPIED) {
    if (!existsSync(path.join(root, f))) {
      errors.push(`${f} is missing from the repository root`);
      continue;
    }
    copyFileSync(path.join(root, f), path.join(out, f));
    written.push(f);
  }
  let pkg = null;
  try {
    pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
  } catch {
    pkg = null;
  }
  writeFileSync(
    path.join(out, "build.json"),
    JSON.stringify(buildFacts(pkg, now, told), null, 2) + "\n",
  );
  written.push("build.json");
  if (errors.length === 0) {
    try {
      writeAboutModule(out);
      written.push(ABOUT_MODULE);
    } catch (e) {
      errors.push(e instanceof Error ? e.message : String(e));
    }
  }
  return { written, errors };
}
