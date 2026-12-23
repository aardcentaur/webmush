// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// A client for one MUD with that MUD's files preloaded, as `make
// midgaardlocal` builds one (another repository can build a named edition
// with it the same way). From a rules file (midgaard.json, for one; the
// format is in rules.mjs) it lays the layers into one
// bundle, adds a new world file when the rules ask for one and no layer has
// it, adds each font WebMUSH ships (fonts.mjs) that no layer has, puts a copy
// of the built client with that bundle in place of the test one into its own
// output folder, writes the bundle's notices beside it and, for a named
// build (`edition`), a copy of the build's license text
// (`edition.licenseFile`, as bundle/COPYING.txt), makes the proxy
// configuration the first time, and prints the one address to open. `make`
// then runs the proxy itself in the foreground, so Ctrl-C reaches it
// directly and nothing is left running behind a wrapper.
//
//   node tools/bundle/preloaded-client.mjs --check <rules> [--distributed]
//       exits 1, naming what is wrong, when the rules file fails its check
//       (rules.mjs: rulesProblems, which also refuses a copyright line not
//       filled in, a source address that is not https:// and a malformed
//       list of files never replaced), when a layer's source or a font
//       WebMUSH ships is absent, or when an input is not a clean checkout of
//       the commit its list pins; with --distributed (a build given to
//       others) also when there is no source address or the icon file the
//       rules name is absent. The build
//       takes --distributed too; without it a missing source address is a
//       warning and the source line is left out, and a missing icon file a
//       warning and WebMUSH's own icon is kept.
//   node tools/bundle/preloaded-client.mjs <rules> <config> --as <target> --out <folder>
//       [--web <folder>]
//       the build; exits 2 when the configuration holds the placeholder
//       address and needs the MUD's, 1 on any failure (leaving the previous
//       output alone). The rules' `proxy.address`, when given, is the
//       address the configuration is made with, and there is no placeholder.
//   node tools/bundle/preloaded-client.mjs <rules> <config> --lan <derived config>
//       (--binary-as <target> | --no-binary) [...]
//       the same, then a second configuration made from <config> that
//       listens on every network interface (see lan.mjs), and what that
//       means printed; `make midgaardlocal LAN=1` runs the proxy with it.
//       --binary-as names the make target that builds this client's
//       single-file binary, which the notice tells how to use; --no-binary
//       says there is none, and the notice leaves out the way that needs it
//   node tools/bundle/preloaded-client.mjs <rules> --no-config --out <folder> [--web <folder>]
//       the build alone, for a single-file binary's build: no configuration
//       is read or made
//   --as <target>  the make target the messages and the made configuration
//       name, so each build names its own; required for a build with a
//       configuration, and the prefix of every message when given
//   --out <folder>  where the client is laid (required for a build)
//   --web <folder>  the built client (default: dist/web of the repository
//       this builder is in)
//   --external <list>[=<folder>]  a list of outside sources in the shape of
//       external.json, in which the layers' inputs are looked up; each
//       input's folder is in that list's folder of sources: the folder
//       named `external` beside the list, or the folder given after `=`.
//       May be given more than once; an input two lists name is read from
//       the first one's folder. Default: this repository's external.json,
//       with its external/.
//
// Every path on the command line is taken from the current folder, and
// messages show paths from there. `client.icon` in a rules file is taken
// from the folder the rules file is in; its `base` is a file beside this
// builder.
//
// Each layer's input must be named by one of the lists, and its folder must
// be a clean git checkout of the commit the list pins; the build's report
// gives that repository and commit as the layer's origin.
//
// `client.newWorld` ({ "name": ..., "id": <24 hex digits>, "encoding": ... },
// encoding "windows-1252" by default or "utf-8") asks for the client's world
// file to be made when no layer supplies it: the file WebMUSH's own New world
// makes for that name and the client's target, with the given id and no save
// date, so every build gives the same bytes. `client.world` must then be
// `worlds\<name>.mcl`, where New world puts it. A layer's world file wins and
// nothing is made.
//
// The build holds the built client's VM module as it is; the build's report
// gives the size and hash of its webmush-vm.wasm.
//
// `client.icon`, when given, is the tab's icon for this client: a path from
// the rules file's folder (or absolute) to an .ico, .png or .svg file. The
// copy of the built client gets it beside its page as ui/favicon<extension>,
// and its ui/index.html links that file in place of WebMUSH's own icon, so
// the icon shows from the first paint. When the file is absent, a build for
// local use warns and keeps WebMUSH's icon; a build given to others
// (--distributed, and the check with it) stops.
//
// The output is `<out>/web` (served with `--static`) and `<out>/bundle-report.txt`.
// A separate folder keeps `make build`'s test bundle and `make serve` as they
// are. The client listens on its own port, so the browser keeps its store
// for this client apart from the one `make client` serves.

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "smol-toml";
import { bundleTree, unpackBundle } from "../../engine/storage/bundle.ts";
import { targetAddress } from "../serve/client.mjs";
import { shippedFonts } from "./fonts.mjs";
import { lanConfig, lanNotice, machineNames, portOf } from "./lan.mjs";
import { writeAboutModule } from "../build/about-files.mjs";
import { OWN_LIST } from "../external/fetch.mjs";
import { VM_MODULE } from "../build/strip-types.mjs";
import { text } from "../../engine/script/bytes.ts";
import {
  newWorldFile,
  TARGET_NAME,
  worldEntry,
  worldNameProblem,
} from "../../engine/worker-worlds.ts";
import {
  addGenerated,
  fold,
  layBundle,
  layerContents,
  leadLines,
  licenseHeading,
  missingInputs,
  noticesText,
  packLaid,
  preloadedNotices,
  summaryText,
} from "./layers.mjs";
import {
  ANY_HTTPS_SITE,
  ICON_TYPES,
  inputProblems,
  loadRules,
  PLACEHOLDER_ADDRESS,
  readSources,
  sourceAddress,
} from "./rules.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/** The host part of a `host:port` address. */
export function hostOf(address) {
  const v6 = /^\[([^\]]+)\]/.exec(address);
  if (v6) return v6[1];
  const colon = address.lastIndexOf(":");
  return colon < 0 ? address : address.slice(0, colon);
}

const str = (s) => JSON.stringify(s);

/** Stops unless `as`, the make target a text names, is given. */
function needTarget(as) {
  if (typeof as !== "string" || as === "") {
    throw new Error("the make target to name (--as) is required");
  }
}

/**
 * The proxy configuration for a single-MUD client: the rules' `client`, with
 * the relay's `listen`, the MUD's `address` and the sites scripts may
 * request (`webAccess`, the rules' `proxy.webAccess`, written as `web_access`
 * only when it lists any); `as` is the make target that makes it.
 * @param {{ listen: string, target: string, title: string, address: string, world: string,
 *   skipPlugins: string[], maskTypingDefault?: boolean, webAccess?: string[] }} c
 * @param {string} as
 */
export function clientConfig(c, as) {
  needTarget(as);
  // A top-level key: it must come before the first [table].
  const webAccess =
    c.webAccess === undefined || c.webAccess.length === 0
      ? []
      : [
          "# Sites that scripts may request with socket.http and ssl.https.",
          `web_access = [${c.webAccess.map(str).join(", ")}]`,
        ];
  return [
    `# The proxy configuration for \`make ${as}\`: one MUD, its world opened at`,
    `# start. Made the first time \`make ${as}\` runs; yours to edit.`,
    "",
    `listen = ${str(c.listen)}`,
    `allowed_origins = [${str(`http://${c.listen}`)}]`,
    "max_connections = 4",
    "max_connections_per_client = 2",
    ...webAccess,
    "",
    "# The MUD's host and telnet port.",
    `[targets.${c.target}]`,
    `address = ${str(c.address)}`,
    `title = ${str(c.title)}`,
    "",
    "[client]",
    'mode = "single"',
    `target = ${str(c.target)}`,
    "# The world file in the install folder, opened at start.",
    `world = ${str(c.world)}`,
    `title = ${str(c.title)}`,
    "# Host names an imported world may name without a warning.",
    `known_sites = [${str(hostOf(c.address))}]`,
    "# Plugin files of the world that are not loaded, by file name.",
    `skip_plugins = [${c.skipPlugins.map(str).join(", ")}]`,
    "# Whether what is typed while the MUD has echo off is masked until the player chooses.",
    `mask_typing_default = ${c.maskTypingDefault === true}`,
    "",
  ].join("\n");
}

/** The `listen` address of a configuration text (the proxy's default when it has none). */
function listenOf(text) {
  const { listen } = /** @type {{ listen?: unknown }} */ (parse(text));
  return typeof listen === "string" ? listen : "127.0.0.1:8740";
}

/**
 * The rules' web access entries that the configuration `text` does not
 * list in its top-level `web_access`. Entries are compared as exact strings:
 * a configuration made from the rules holds them as the rules give them, so
 * an entry missing from it, or written there another way, is one to show
 * the player. A configuration that lists "https:" (every site) lacks none.
 * A text that is not TOML lacks none here; the relay refuses it at start.
 * @param {string} text
 * @param {string[] | undefined} wanted the rules' `proxy.webAccess`
 * @returns {string[]}
 */
export function missingWebAccess(text, wanted) {
  if (wanted === undefined || wanted.length === 0) return [];
  let listed;
  try {
    listed = /** @type {{ web_access?: unknown }} */ (parse(text)).web_access;
  } catch {
    return [];
  }
  const have = Array.isArray(listed) ? listed.filter((s) => typeof s === "string") : [];
  if (have.some((s) => s.toLowerCase() === ANY_HTTPS_SITE)) return [];
  return wanted.filter((s) => !have.includes(s));
}

/**
 * Makes the configuration if it is absent; an existing one is never
 * rewritten. The MUD's address is the rules' `proxy.address` when given,
 * else the one the player's own `make client` configuration gives the same
 * target, else PLACEHOLDER_ADDRESS. `lacking` is the rules' web access
 * entries an existing configuration does not list (see missingWebAccess).
 * @returns {{ made: boolean, placeholder: boolean, text: string, lacking: string[] }}
 */
export function ensureConfig(configFile, playerConfigFile, client, proxy, as) {
  needTarget(as);
  if (fs.existsSync(configFile)) {
    const text = fs.readFileSync(configFile, "utf8");
    return {
      made: false,
      placeholder: false,
      text,
      lacking: missingWebAccess(text, proxy.webAccess),
    };
  }
  const given = typeof proxy.address === "string" && proxy.address !== "" ? proxy.address : null;
  const player =
    given !== null || !fs.existsSync(playerConfigFile)
      ? null
      : targetAddress(fs.readFileSync(playerConfigFile, "utf8"), client.target);
  const address = given ?? player ?? PLACEHOLDER_ADDRESS;
  const text = clientConfig(
    { ...client, listen: proxy.listen, address, webAccess: proxy.webAccess },
    as,
  );
  fs.writeFileSync(configFile, text);
  return { made: true, placeholder: given === null && player === null, text, lacking: [] };
}

const WORLD_ID = /^[0-9a-f]{24}$/;

/**
 * The world file the rules' `client.newWorld` asks for, or null when it asks
 * for none or a layer already supplies `client.world` (the layer's file
 * wins). The name goes through the page's own check (`worldNameProblem`),
 * against the world files the layers put in the worlds folder, by file name.
 * @returns {null | { path: string, data: Uint8Array } | { problem: string }}
 */
export function newWorldFor(rules, laid) {
  const client = rules.client;
  const nw = client.newWorld;
  if (nw === undefined) return null;
  if (absent(laid, [client.world]).length === 0) return null;
  const bad = (s) => ({ problem: `client.newWorld: ${s}` });
  if (typeof nw !== "object" || nw === null || Array.isArray(nw)) {
    return bad('must be an object with "name" and "id"');
  }
  const encoding = nw.encoding ?? "windows-1252";
  if (encoding !== "windows-1252" && encoding !== "utf-8") {
    return bad(`"encoding" is "windows-1252" or "utf-8", not ${str(encoding)}`);
  }
  if (typeof nw.name !== "string") return bad('"name" must be a string');
  if (encoding === "windows-1252" && /[^\x20-\x7e]/.test(nw.name)) {
    return bad('a "name" beyond printable ASCII needs "encoding": "utf-8"');
  }
  // The page passes the name as bytes in the world's encoding; so does this.
  const name = text(new TextEncoder().encode(nw.name)).replace(/^ +| +$/g, "");
  const existing = laid.entries
    .filter((e) => e.kind === "file" && /^WORLDS\\[^\\]+\.MCL$/.test(fold(e.path)))
    .map((e) => worldEntry(e.path, null));
  const problem = worldNameProblem(name, encoding, existing);
  if (problem !== null) return bad(`${str(nw.name)}: ${problem}`);
  if (typeof nw.id !== "string" || !WORLD_ID.test(nw.id)) {
    return bad('"id" must be 24 hex digits, a-f in lower case');
  }
  if (!TARGET_NAME.test(client.target)) {
    return bad(`the client's target ${str(client.target)} is not a name the proxy takes`);
  }
  if (fold(client.world) !== fold(`worlds\\${name}.mcl`)) {
    return bad(`client.world must be worlds\\${name}.mcl, where New world puts the world`);
  }
  const made = newWorldFile(name, client.target, encoding, () => nw.id);
  if ("failure" in made) return bad(`the world loader refused it: ${made.failure}`);
  return { path: client.world, data: made.data };
}

/** Checks the packed bundle through the engine's own reader. Returns problems. */
export function readBack(packed, laid) {
  const entries = unpackBundle(packed);
  if (!Array.isArray(entries)) {
    return [`the engine's reader refused the bundle: ${entries.message}`];
  }
  const problems = [];
  const files = laid.entries.filter((e) => e.kind === "file");
  const read = entries.filter((e) => e.kind === "file");
  if (read.length !== files.length) {
    problems.push(`${files.length} files packed, ${read.length} read back`);
  }
  problems.push(...bundleTree(entries, Date.now()).problems);
  return problems;
}

/** The names among `wanted` that are not files in the laid bundle. */
function absent(laid, wanted) {
  const have = new Set(laid.entries.filter((e) => e.kind === "file").map((e) => fold(e.path)));
  return wanted.filter((w) => !have.has(fold(w)));
}

/**
 * The laid bundle's file that holds the license of the build as a whole
 * (`edition.licenseFile`, a path in the install folder), or a reason it
 * cannot be used: absent, empty, or, when `edition.licenseSha256` is given,
 * of another hash, so a wrong file is caught without anyone reading it. The
 * file is only ever copied by path and hashed, never read as text: it may
 * come from a package whose files are not to be opened.
 * @returns {{ entry: any } | { problem: string }}
 */
export function buildLicenseEntry(rules, laid) {
  const want = rules.edition?.licenseFile;
  if (typeof want !== "string" || want === "") {
    return { problem: "the rules file names no edition.licenseFile (the build's license text)" };
  }
  const key = fold(want);
  const entry = laid.entries.find((e) => e.kind === "file" && fold(e.path) === key);
  if (entry === undefined) return { problem: `no layer puts ${want} in the bundle` };
  if (entry.size === 0) return { problem: `${want} (from ${entry.abs}) is empty` };
  const pinned = rules.edition.licenseSha256;
  if (pinned !== undefined) {
    const got = createHash("sha256").update(fs.readFileSync(entry.abs)).digest("hex");
    if (got !== pinned) {
      return { problem: `${want} has sha256 ${got}, not the ${pinned} the rules file expects` };
    }
  }
  return { entry };
}

/**
 * The line of the build's report naming the VM module in the built web
 * folder `web`, with the size and hash of its .wasm file.
 */
export function moduleReportLine(web) {
  const file = path.join(web, VM_MODULE[1]);
  if (!fs.existsSync(file)) return "VM module: no webmush-vm.wasm in the built client";
  const wasm = fs.readFileSync(file);
  return (
    `VM module: webmush-vm.wasm ${wasm.length} bytes, sha256 ` +
    createHash("sha256").update(wasm).digest("hex")
  );
}

/** The page's link to WebMUSH's own icon, exactly as the built client's ui/index.html has it. */
export const PLAIN_ICON_LINK = '<link rel="icon" href="./icon.svg" type="image/svg+xml">';

/**
 * The icon the rules name (`client.icon`, already checked by rulesProblems),
 * or null when they name none: the file on disk, whether it is there, the
 * name it is served under beside the page, and its link's type.
 * @returns {null | { file: string, present: boolean, served: string, type: string }}
 */
export function iconFor(rules, root) {
  const icon = rules.client?.icon;
  if (icon === undefined) return null;
  const file = path.resolve(root, icon);
  const ext = path.extname(icon).toLowerCase();
  let present = false;
  try {
    present = fs.statSync(file).isFile();
  } catch {
    present = false;
  }
  return { file, present, served: `favicon${ext}`, type: ICON_TYPES[ext] };
}

/**
 * The page's text with its link to WebMUSH's own icon (PLAIN_ICON_LINK)
 * pointed at `href` with `type`. Throws unless the page has that link
 * exactly once, so a page that changed is noticed rather than left with
 * the wrong icon.
 */
export function withIconLink(html, href, type) {
  const count = html.split(PLAIN_ICON_LINK).length - 1;
  if (count !== 1) {
    throw new Error(
      `the page has ${count} copies of its icon link ${PLAIN_ICON_LINK}, not one, so the ` +
        "icon cannot be replaced",
    );
  }
  const attr = (v) => v.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
  return html.replace(
    PLAIN_ICON_LINK,
    () => `<link rel="icon" href="${attr(href)}" type="${attr(type)}">`,
  );
}

/** Plugin file names the bundle does not hold anywhere under worlds\plugins. */
function absentPlugins(laid, names) {
  const have = new Set(
    laid.entries
      .filter((e) => e.kind === "file" && /^WORLDS\\PLUGINS\\/.test(fold(e.path)))
      .map((e) => fold(e.path.slice(e.path.lastIndexOf("\\") + 1))),
  );
  return names.filter((n) => !have.has(fold(n)));
}

/** A path as messages show it: from the current folder when it is inside it. */
function shownPath(file) {
  const rel = path.relative(process.cwd(), file);
  return rel === "" || rel.startsWith("..") || path.isAbsolute(rel) ? file : rel;
}

/** The line saying the rules' icon file is absent. */
function iconAbsent(icon, rulesName) {
  return `no file at ${shownPath(icon.file)} (client.icon in ${rulesName})`;
}

const GIVEN_ICON = "a build given to others must have the icon its rules name";

function option(argv, name, fallback) {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
}

/** Every value given for an option that may be repeated. */
function options(argv, name) {
  return argv.flatMap((a, i) => (a === name && argv[i + 1] !== undefined ? [argv[i + 1]] : []));
}

/** The options that take a value. */
const VALUED = ["--web", "--out", "--player-config", "--lan", "--as", "--binary-as", "--external"];

/**
 * The lists of outside sources the command line gives (`--external
 * <list>[=<folder>]`, each taken from the current folder), each with its
 * folder of sources: the one given after `=`, else the folder named
 * `external` beside the list. None given: this repository's external.json
 * and external/.
 * @returns {{ list: string, folder: string }[]}
 */
export function externalLists(argv) {
  const given = options(argv, "--external");
  if (given.length === 0) return [{ list: OWN_LIST, folder: path.join(ROOT, "external") }];
  return given.map((g) => {
    const eq = g.indexOf("=");
    const list = path.resolve(eq < 0 ? g : g.slice(0, eq));
    const folder =
      eq < 0 ? path.join(path.dirname(list), "external") : path.resolve(g.slice(eq + 1));
    return { list, folder };
  });
}

/**
 * The sources the lists name (readSources), and for each input's name the
 * folder of sources it is read from: that of the first list naming it.
 * Throws naming the problem with a list.
 */
function sourcesOf(lists) {
  const sources = readSources(lists.map((l) => l.list));
  const folders = new Map();
  for (const { list, folder } of lists) {
    for (const name of readSources([list]).keys()) {
      if (!folders.has(name)) folders.set(name, folder);
    }
  }
  return { sources, folders };
}

/**
 * What stops a build before anything is laid, one message each: the rules'
 * icon file absent from a build given to others, a list of outside sources
 * that cannot be read, a layer's input no list names, a layer's source
 * absent, a font or a stock install's file that this repository supplies
 * absent, and an input that is not a clean checkout of its pinned commit.
 * `say` gets the warnings a local build carries on after.
 */
function inputsProblems(rules, rulesName, rulesFile, argv, say) {
  const distributed = argv.includes("--distributed");
  let icon = iconFor(rules, path.dirname(rulesFile));
  if (icon !== null && !icon.present) {
    if (distributed) return { problems: [`${iconAbsent(icon, rulesName)}; ${GIVEN_ICON}`] };
    say(`warning: ${iconAbsent(icon, rulesName)}; built with WebMUSH's own icon`);
    icon = null;
  }
  let sources;
  let folders;
  try {
    ({ sources, folders } = sourcesOf(externalLists(argv)));
  } catch (e) {
    return { problems: [e.message] };
  }
  // Where an input's folder is, only the list naming it says.
  const unlisted = inputProblems(
    { layers: rules.layers.filter((l) => !sources.has(l.input)) },
    sources,
    () => "",
  );
  if (unlisted.length > 0) return { problems: unlisted };
  const external = (name) => folders.get(name);
  const missing = missingInputs(rules, external);
  if (missing.length > 0) {
    const where = [...new Set(rules.layers.map((l) => shownPath(folders.get(l.input))))];
    return { problems: missing.map((m) => `missing: ${m} (in ${where.join(", ")})`), missing };
  }
  let fonts;
  try {
    // Throws when this repository's copy of a stock install's file is absent.
    for (const layer of rules.layers) layerContents(layer, external);
    fonts = shippedFonts();
  } catch (e) {
    return { problems: [e.message] };
  }
  return { problems: inputProblems(rules, sources, external), icon, external, sources, fonts };
}

const USAGE =
  "usage: node tools/bundle/preloaded-client.mjs <rules> " +
  "(<config> --as <target> | --no-config) --out <folder> [--web <folder>]";

function main(argv) {
  const as = option(argv, "--as", undefined);
  // Without --as the messages name this tool, not a make target.
  const who = as ?? "preloaded-client";
  const say = (s) => console.log(`${who}: ${s}`);
  const fail = (s) => {
    console.error(`${who}: ${s}`);
    return 1;
  };
  const distributed = argv.includes("--distributed");
  const load = (rulesName) => {
    try {
      return {
        rules: loadRules(path.resolve(rulesName), { name: rulesName, distributed }),
        file: path.resolve(rulesName),
      };
    } catch (e) {
      return { problem: `${e.message}. Nothing was built.` };
    }
  };
  if (argv[0] === "--check") {
    if (argv[1] === undefined) return fail(USAGE);
    const loaded = load(argv[1]);
    if (loaded.problem !== undefined) return fail(loaded.problem);
    const checked = inputsProblems(loaded.rules, argv[1], loaded.file, argv, () => {});
    if (checked.problems.length === 0) return 0;
    if (checked.missing !== undefined) {
      for (const m of checked.problems) console.error(`${who}: ${m}`);
      console.error(`${who}: nothing was built. Put the missing files in place and run again.`);
      return 1;
    }
    return fail(`${checked.problems.join("; ")}. Nothing was built.`);
  }
  const buildOnly = argv.includes("--no-config");
  const [rulesArg, configArg] = argv.filter(
    (a, i) => !a.startsWith("--") && !VALUED.includes(argv[i - 1]),
  );
  const outArg = option(argv, "--out", undefined);
  if (
    rulesArg === undefined ||
    outArg === undefined ||
    (!buildOnly && (configArg === undefined || as === undefined))
  ) {
    return fail(USAGE);
  }
  const lanFile = buildOnly ? undefined : option(argv, "--lan", undefined);
  const binaryAs = option(argv, "--binary-as", undefined);
  if (lanFile !== undefined && (binaryAs === undefined) === !argv.includes("--no-binary")) {
    return fail(
      "with --lan, give --binary-as <target> (the make target of this client's single-file " +
        "binary) or --no-binary (it has none)",
    );
  }
  const loaded = load(rulesArg);
  if (loaded.problem !== undefined) return fail(loaded.problem);
  const rules = loaded.rules;
  const client = rules.client;
  if (client === undefined) {
    return fail(`${rulesArg} has no "client": it is not a client's rules file. Nothing was built.`);
  }
  const web = path.resolve(option(argv, "--web", path.join(ROOT, "dist", "web")));
  const out = path.resolve(outArg);
  const checked = inputsProblems(rules, rulesArg, loaded.file, argv, say);
  if (checked.missing !== undefined) {
    for (const m of checked.problems) console.error(`${who}: ${m}`);
    return fail("nothing was built.");
  }
  if (checked.problems.length > 0) {
    return fail(`${checked.problems.join("; ")}. Nothing was built.`);
  }
  const { external, sources } = checked;
  // Without problems the check gives the shipped fonts, and the icon or null
  // for WebMUSH's own.
  const fonts = /** @type {ReturnType<typeof shippedFonts>} */ (checked.fonts);
  const icon = /** @type {ReturnType<typeof iconFor>} */ (checked.icon);
  if (rules.edition !== undefined && sourceAddress(rules) === null) {
    say(
      `warning: the ${rules.edition.name} has no source address set in ${rulesArg} ` +
        '("edition.source"); built without the source code line',
    );
  }
  if (!fs.existsSync(path.join(web, "ui", "index.html"))) {
    return fail(`no built client in ${shownPath(web)}: run make build`);
  }

  const laid = layBundle(rules, external);
  const world = newWorldFor(rules, laid);
  if (world !== null && "problem" in world) return fail(`${world.problem}; nothing was built`);
  if (world !== null) {
    addGenerated(laid, world.path, world.data, "a new world, as WebMUSH's New world makes it");
  }
  for (const f of fonts) {
    if (absent(laid, [f.path]).length > 0) {
      addGenerated(laid, f.path, f.data, "a font WebMUSH ships");
    }
  }
  const noWorld = absent(laid, [client.world]);
  if (noWorld.length > 0) return fail(`the bundle has no world file ${client.world}`);
  for (const p of absentPlugins(laid, client.skipPlugins)) {
    say(`warning: skipPlugins names ${p}, which no layer has under worlds\\plugins`);
  }
  // Only a named build carries a license text of its own.
  const license = rules.edition === undefined ? null : buildLicenseEntry(rules, laid);
  if (license !== null && "problem" in license) {
    return fail(`${license.problem}; nothing was built`);
  }
  // Every license file in the bundle has a row in the rules' notices table,
  // and every row a file; the texts are copied by path and never printed.
  let notices;
  // A build with preloaded files and no name, whose rules give its lead,
  // shows its preloaded files' notices after THIRD_PARTY_NOTICES.txt in the
  // About box, without the texts that file already holds.
  let preloaded;
  try {
    notices = noticesText(rules, laid, rulesArg);
    if (rules.aboutLead !== undefined) {
      const thirdParty = path.join(web, "THIRD_PARTY_NOTICES.txt");
      if (!fs.existsSync(thirdParty)) {
        throw new Error(`no ${shownPath(thirdParty)}: run make build`);
      }
      preloaded = {
        lead: [rules.aboutLead],
        notices: preloadedNotices(rules, laid, fs.readFileSync(thirdParty, "utf8"), rulesArg).text,
      };
    }
  } catch (e) {
    return fail(`${e.message}. Nothing was built.`);
  }
  const packed = packLaid(laid);
  const problems = readBack(packed, laid);
  if (problems.length > 0) {
    for (const p of problems.slice(0, 20)) console.error(`${who}: ${p}`);
    return fail(`the engine's reader found ${problems.length} problems; nothing was replaced`);
  }

  // Build beside the output, then swap, so a failure leaves the old one whole.
  const target = path.join(out, "web");
  const staging = path.join(out, "web.partial");
  fs.rmSync(staging, { recursive: true, force: true });
  try {
    fs.mkdirSync(out, { recursive: true });
    fs.cpSync(web, staging, { recursive: true });
    // The edition's icon beside the page, and the page's link pointed at it.
    if (icon !== null) {
      const page = path.join(staging, "ui", "index.html");
      const html = withIconLink(fs.readFileSync(page, "utf8"), `./${icon.served}`, icon.type);
      fs.copyFileSync(icon.file, path.join(staging, "ui", icon.served));
      fs.writeFileSync(page, html);
    }
    fs.mkdirSync(path.join(staging, "bundle"), { recursive: true });
    fs.writeFileSync(path.join(staging, "bundle", "webmush.bundle"), packed);
    fs.writeFileSync(path.join(staging, "bundle", "NOTICES.txt"), notices);
    // The license of the whole build, beside the notices, so it can be read
    // without unpacking the bundle. Copied by path; only its size and hash
    // are printed.
    if (license !== null) {
      fs.copyFileSync(license.entry.abs, path.join(staging, "bundle", "COPYING.txt"));
    }
    // The About box's texts are fixed into the page: this build's lead, its
    // license text and its notices replace the plain build's. Written from
    // the copies just made; nothing of them is printed.
    if (rules.edition !== undefined) {
      writeAboutModule(staging, {
        product: rules.edition.name,
        lead: leadLines(rules),
        source: sourceAddress(rules),
        licenseHeading: licenseHeading(rules),
        licenseText: fs.readFileSync(path.join(staging, "bundle", "COPYING.txt"), "utf8"),
        bundleNotices: fs.readFileSync(path.join(staging, "bundle", "NOTICES.txt"), "utf8"),
      });
    } else if (preloaded !== undefined) {
      writeAboutModule(staging, undefined, preloaded);
    }
    fs.rmSync(target, { recursive: true, force: true });
    fs.renameSync(staging, target);
  } catch (e) {
    fs.rmSync(staging, { recursive: true, force: true });
    return fail(`could not write ${shownPath(target)}: ${e.message}`);
  }
  if (license !== null) {
    const copied = fs.readFileSync(path.join(target, "bundle", "COPYING.txt"));
    say(
      `the build's license text: bundle/COPYING.txt, ${copied.length} bytes, sha256 ` +
        createHash("sha256").update(copied).digest("hex"),
    );
  }
  if (icon !== null) {
    const served = fs.readFileSync(path.join(target, "ui", icon.served));
    say(
      `the tab's icon: ui/${icon.served}, ${served.length} bytes, sha256 ` +
        `${createHash("sha256").update(served).digest("hex")}, from ${shownPath(icon.file)}`,
    );
  }
  const summary =
    summaryText(rules, laid, packed.length, sources) + "\n" + moduleReportLine(target);
  fs.writeFileSync(path.join(out, "bundle-report.txt"), summary + "\n");
  console.log(summary);
  if (packed.length > 50e6) {
    say("WARNING: the bundle is larger than 50 MB; every page holds it all in memory.");
    say(`see ${shownPath(path.join(out, "bundle-report.txt"))} for the largest files`);
  }
  say(`client with this bundle in ${shownPath(target)}`);
  say(`what is in the bundle: ${shownPath(path.join(out, "bundle-report.txt"))}`);
  if (buildOnly) return 0;

  const configFile = path.resolve(configArg);
  const playerConfig = path.resolve(
    option(argv, "--player-config", path.join(ROOT, "webmush-proxy.local.toml")),
  );
  const cfg = ensureConfig(configFile, playerConfig, client, rules.proxy, as);
  if (cfg.made) say(`made ${shownPath(configFile)}`);
  if (cfg.lacking.length > 0) {
    say(
      `${shownPath(configFile)} was left as it is and its web_access does not list ` +
        `${cfg.lacking.map(str).join(", ")}, which the rules list; add them there for ` +
        "scripts to reach those sites.",
    );
  }
  if (targetAddress(cfg.text, client.target) === PLACEHOLDER_ADDRESS) {
    say(`its [targets.${client.target}] address is a placeholder (${PLACEHOLDER_ADDRESS}).`);
    say(`set it to the MUD's host and telnet port, then run \`make ${as}\` again.`);
    return 2;
  }
  if (lanFile !== undefined) {
    const names = machineNames();
    const file = path.resolve(lanFile);
    fs.writeFileSync(file, lanConfig(cfg.text, names, shownPath(configFile), as));
    const port = portOf(listenOf(cfg.text));
    console.log("");
    const notice = lanNotice({ port, names, file: shownPath(file), binary: binaryAs ?? false });
    for (const line of notice.split("\n")) {
      say(line);
    }
    console.log("");
    say(`on this machine: open  http://127.0.0.1:${port}/`);
    return 0;
  }
  say(`open  http://${listenOf(cfg.text)}/ui/`);
  say("Ctrl-C here stops it.");
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
