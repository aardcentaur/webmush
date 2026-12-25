// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The rules files that describe a client's preloaded bundle, and the one
// check every tool runs on a rules file before it uses it.
//
// A rules file is JSON. A base file holds what several clients share (the
// stock install's rules); a client's file names the base and adds its own
// parts. Every key, and what it holds:
//
//   "base": "stock-install"
//       the base file this one adds to: tools/bundle/<name>.json, beside the
//       builder. Merged: "excludeExtensions" is the union of both lists;
//       "neverReplaced" is this file's when given, else the base's; "layers"
//       and "notices" are the base's, then this file's.
//   "excludeExtensions": [".dll", ...]
//       files with one of these extensions are left out of every layer
//   "neverReplaced": { "extensions": [".db"], "folders": ["state"] }
//       files marked in the bundle so that the client copies them into the
//       player's files at first start and a newer build's file never replaces
//       them: by extension, or under a folder of one of these names at any
//       depth, without regard to case (either list may be left out)
//   "layers": [ ... ]
//       each a set of files laid out as a MUSHclient install folder; a later
//       layer replaces an earlier one's file at the same path:
//     "name"       what the build's report calls it
//     "work", "copyright"
//                  the work the layer is and its copyright line, as the work
//                  itself names its holder. A named build leads with them
//                  ("Based on MUSHclient, Copyright 1995 onwards Nick Gammon,
//                  and ..."), so it refuses to run while one is empty or
//                  still starts with FILL IN.
//     "input"      the outside source the layer is read from: the name of an
//                  entry in a list of outside sources (external.json, or one
//                  in the same shape given to the builder), read from that
//                  name's folder in the list's folder of sources (external/
//                  beside the list, unless the builder is told another).
//                  The repository address and
//                  the pinned commit come from the list, and the build stops
//                  unless the folder is a clean git checkout of that commit.
//     "installer"  a stock install as the installer script at this path lays
//                  it out, or
//     "folder"     the folder at this path, standing for the install folder
//     "exclude"    paths left out (a trailing \ means a folder and all in it)
//     "keep"       paths kept although their extension is left out or they
//                  lie under a folder "exclude" names
//     "add"        [{ "from": ..., "to": ... }]: files from elsewhere in the
//                  input, put at "to" in the bundle, which is a path in the
//                  install folder or a full path ("C:\Windows\Fonts\x.ttf").
//                  A layer with neither "installer" nor "folder" is these
//                  files alone.
//   "notices": [{ "name": "...", "texts": ["path", ...] }, ...]
//       the license files in the bundle, by the software they belong to.
//       Rows of one name are merged, and the notices show each name once, in
//       the order the rows are written (the base's first), with each distinct
//       text once. Every license file in the bundle but the edition's own
//       license text must be in some row, and every path a row names must be
//       a license file in the bundle; otherwise the build stops.
//   "edition": { "name", "license", "licenseFile", "licenseSha256", "source" }
//       a named build: its name, its license (a phrase after "licensed
//       under"), the bundle's file holding that license's full text and,
//       optionally, that file's SHA-256, and the https:// address where its
//       source code is published. An empty "source" is a warning for a local
//       build and stops a build given to others.
//   "aboutLead": "..."
//       for a client without a name of its own: the About box's lead, shown
//       under its heading in place of the plain build's sentence. Such a
//       client can also be built as the single-MUD binary, which is then
//       WebMUSH under WebMUSH's own license (LICENSE): its notices lead with
//       this text and nothing else, and it has no source address
//   "client": { "target", "title", "world", "newWorld", "skipPlugins",
//               "maskTypingDefault", "icon" }
//       the single-MUD client: the proxy's target name, the title, the world
//       file opened at start, the new world to make there when no layer has
//       one ({ "name", "id", "encoding" }, optional), the world's plugin files
//       that are not loaded, whether typing is masked while the MUD has echo
//       off until the player chooses, and the tab's icon (optional: a path
//       from the folder the rules file is in to an .ico, .png or .svg file,
//       or an absolute one). A file
//       with "client" has exactly one of "edition" and "aboutLead".
//   "proxy": { "listen", "address", "maxConnections", "webAccess" }
//       the relay: where it listens, the MUD's host and telnet port (when
//       absent, the configuration is made with PLACEHOLDER_ADDRESS for the
//       player to replace), and how many players the MUD accepts at once
//       (optional; the release writes it as the relay's max_connections).
//       The single-MUD binary carries "listen" and, when given, "address"
//       built in; with an address it needs no configuration file for it,
//       and with a loopback "listen" as well it runs with no configuration
//       at all, for the machine it is on only.
//       "webAccess" (optional) lists the HTTPS sites scripts may request,
//       each entry as the relay's `web_access` takes it and checked by the
//       same rules (see webAccessEntryProblem). The configurations the
//       tools make list them as `web_access`, written as given here (the
//       relay normalizes them), and the single-MUD binary has them built in.
//       An absent or empty list allows no site.
//
// A base file has none of "base", "edition", "aboutLead", "client" and
// "proxy". Two kinds of path: paths on disk ("installer", "folder",
// "add[].from", "client.icon") use `/` and never `\`; paths in the bundle
// ("exclude", "keep", "add[].to", "notices[].texts", "client.world",
// "edition.licenseFile") use `\` and never `/`. A key not named here is
// refused wherever it is.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { examine, OWN_LIST, readList } from "../external/fetch.mjs";
import { maxConnectionsProblem } from "../release/service-files.mjs";

/** The folder base files are found in: this one. */
export const BASES = path.dirname(fileURLToPath(import.meta.url));

/** The MUD's address a configuration is made with when the rules give none. */
export const PLACEHOLDER_ADDRESS = "mud.example.org:4000";

/** The start of a copyright value not yet filled in. */
export const UNFILLED = "FILL IN";

/** The `type` of the page's icon link for each icon file's extension the rules may name. */
export const ICON_TYPES = Object.freeze({
  ".ico": "image/x-icon",
  ".png": "image/png",
  ".svg": "image/svg+xml",
});

const str = (s) => JSON.stringify(s);

const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

const TOP = [
  "base",
  "excludeExtensions",
  "neverReplaced",
  "layers",
  "notices",
  "edition",
  "aboutLead",
  "client",
  "proxy",
];
const NOT_IN_BASE = ["base", "edition", "aboutLead", "client", "proxy"];
const LAYER = {
  required: ["name", "input"],
  optional: ["work", "copyright", "installer", "folder", "exclude", "keep", "add"],
};
const ADD = { required: ["from", "to"], optional: [] };
const NOTICE = { required: ["name", "texts"], optional: [] };
const EDITION = {
  required: ["name", "license", "licenseFile", "source"],
  optional: ["licenseSha256"],
};
const CLIENT = {
  required: ["target", "title", "world", "skipPlugins", "maskTypingDefault"],
  optional: ["newWorld", "icon"],
};
const NEW_WORLD = { required: ["name", "id"], optional: ["encoding"] };
const PROXY = { required: ["listen"], optional: ["address", "maxConnections", "webAccess"] };

/** Unknown and missing keys of `obj`, as problems naming `where`. */
function keyProblems(obj, { required, optional }, where) {
  const out = [];
  for (const k of Object.keys(obj)) {
    if (!required.includes(k) && !optional.includes(k)) {
      out.push(`${where} has an unknown key ${str(k)}`);
    }
  }
  for (const k of required) {
    if (!(k in obj)) out.push(`${where} is missing the key ${str(k)}`);
  }
  return out;
}

/** What is wrong with a path on disk, or null: text, `/` separators only. */
function diskPathProblem(v, where, inside) {
  if (typeof v !== "string" || v.trim() === "") return `${where} must be a path, not ${str(v)}`;
  if (v.includes("\\")) return `${where} is a path on disk and uses / , not \\: ${str(v)}`;
  if (inside && (path.posix.isAbsolute(v) || v.split("/").includes(".."))) {
    return `${where} must be a path inside the input's folder: ${str(v)}`;
  }
  return null;
}

/** What is wrong with a path in the bundle, or null: text, `\` separators only. */
function bundlePathProblem(v, where) {
  if (typeof v !== "string" || v.trim() === "") return `${where} must be a path, not ${str(v)}`;
  if (v.includes("/")) return `${where} is a path in the bundle and uses \\ , not /: ${str(v)}`;
  return null;
}

/** Problems with a list of bundle paths. */
function bundlePathsProblems(v, where) {
  if (!Array.isArray(v)) return [`${where} must be a list of paths in the bundle`];
  return v.map((p, i) => bundlePathProblem(p, `${where}[${i}]`)).filter((p) => p !== null);
}

/** Text that is not empty. */
const text = (v) => typeof v === "string" && v.trim() !== "";

/**
 * What is wrong with the rules' `client.maskTypingDefault` (whether the page
 * masks what is typed while the MUD has echo off, until the player chooses),
 * or null: true or false.
 */
export function maskTypingDefaultProblem(v) {
  if (v === undefined || typeof v === "boolean") return null;
  return `client.maskTypingDefault is ${str(v)}, not true or false`;
}

/**
 * What is wrong with a rules file's `neverReplaced`, a plain message, or
 * null when it is absent or well formed: an object with no keys but
 * `extensions` (each a name's ending from its last dot, such as ".db") and
 * `folders` (each one folder's name), each a list of such strings.
 */
export function neverReplacedProblem(rules, rulesName = "the rules file") {
  const n = rules.neverReplaced;
  if (n === undefined) return null;
  const where = `"neverReplaced" in ${rulesName}`;
  if (!isObject(n)) {
    return `${where} must be an object with "extensions" and "folders" lists`;
  }
  const other = Object.keys(n).filter((k) => k !== "extensions" && k !== "folders");
  if (other.length > 0) {
    return (
      `${where} has keys it does not know: ${other.join(", ")} (only "extensions" and ` +
      `"folders")`
    );
  }
  const list = (key, good, what) => {
    const v = n[key];
    if (v === undefined) return null;
    if (!Array.isArray(v)) return `${where}: "${key}" must be a list of ${what}`;
    const bad = v.filter((x) => typeof x !== "string" || !good(x));
    return bad.length === 0
      ? null
      : `${where}: "${key}" must be a list of ${what}; not: ${bad.map((x) => str(x)).join(", ")}`;
  };
  return (
    list("extensions", isExtension, EXTENSIONS) ??
    list(
      "folders",
      (x) => x !== "" && x !== "." && x !== ".." && !/[\\/:]/.test(x),
      "folder names, each one name without a separator",
    )
  );
}

const EXTENSIONS = 'extensions, each a dot and the ending after it (".db")';
const isExtension = (x) => typeof x === "string" && /^\.[^.\\/:]+$/.test(x);

/**
 * Each layer's copyright line that a named build must carry and does not:
 * one line each, naming the layer and the rules file. A named build
 * (`edition`) credits every layer by its work and copyright line, which are
 * copied from the work and never invented, so an empty or unfilled one stops
 * the build.
 */
export function unfilledCredits(rules, rulesName) {
  if (rules.edition === undefined || !Array.isArray(rules.layers)) return [];
  return rules.layers
    .filter(isObject)
    .filter(
      (layer) =>
        typeof layer.work !== "string" ||
        layer.work.trim() === "" ||
        typeof layer.copyright !== "string" ||
        layer.copyright.trim() === "" ||
        layer.copyright.trim().startsWith(UNFILLED),
    )
    .map((layer) => `the ${layer.name}'s copyright line has not been filled in: ${rulesName}`);
}

/** The address of a named build's published source code, or null when it has none yet. */
export function sourceAddress(rules) {
  const s = rules.edition?.source;
  return typeof s === "string" && s.trim() !== "" ? s.trim() : null;
}

/**
 * What is wrong with a named build's source address, or null: it must be an
 * https:// address with a host; `required` (a build given to others) also
 * refuses none.
 */
export function sourceProblem(rules, rulesName, required) {
  if (rules.edition === undefined) return null;
  const a = sourceAddress(rules);
  if (a === null) {
    return required
      ? `the ${rules.edition.name} has no source address set in ${rulesName} ` +
          '("edition.source"); a build given to others must say where its source code is'
      : null;
  }
  let url = null;
  try {
    url = new URL(a);
  } catch {
    url = null;
  }
  if (url === null || url.protocol !== "https:" || url.hostname === "") {
    return (
      `the source address in ${rulesName} ("edition.source") is not an https:// address ` +
      `with a host: ${a}`
    );
  }
  return null;
}

/**
 * What is wrong with the rules' `aboutLead` (the About box's lead for a build
 * with preloaded files and no name), or null: it must be text that is not
 * empty, and a named build (`edition`) has its own lead instead.
 */
export function aboutLeadProblem(rules, rulesName) {
  if (rules.aboutLead === undefined) return null;
  if (rules.edition !== undefined) {
    return (
      `${rulesName} has both "edition" and "aboutLead"; a named build leads with its own ` +
      "lines, so remove one"
    );
  }
  if (!text(rules.aboutLead)) {
    return `"aboutLead" in ${rulesName} must be text that is not empty`;
  }
  return null;
}

/**
 * What is wrong with the rules' `client.icon`, or null: when given it is a
 * path that is not empty, to a file whose extension is one of ICON_TYPES'.
 */
export function iconProblem(rules, rulesName) {
  const icon = rules.client?.icon;
  if (icon === undefined) return null;
  if (!text(icon)) {
    return `client.icon in ${rulesName} must be a path to the icon file, not ${str(icon)}`;
  }
  const ext = path.extname(icon).toLowerCase();
  if (!Object.hasOwn(ICON_TYPES, ext)) {
    return (
      `client.icon in ${rulesName} names ${icon}, whose extension ${str(ext)} is not ` +
      `one of ${Object.keys(ICON_TYPES).join(", ")}`
    );
  }
  if (icon.includes("\\")) {
    return `client.icon in ${rulesName} is a path on disk and uses / , not \\: ${str(icon)}`;
  }
  return null;
}

/** The `web_access` entry that allows every HTTPS site, as `connect-src` writes it. */
export const ANY_HTTPS_SITE = "https:";

const IPV4_OCTET = "(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])";
const IPV4 = new RegExp(`^${IPV4_OCTET}(?:\\.${IPV4_OCTET}){3}$`);

// The last label must start with a letter, so a numeric form such as
// `2130706433` or `0x7f.1` that a browser reads as an address is refused.
function isDnsName(host) {
  if (host.length > 253) return false;
  const labels = host.split(".");
  return (
    labels.every((l) => /^[a-z0-9-]{1,63}$/.test(l) && !l.startsWith("-") && !l.endsWith("-")) &&
    /^[a-z]/.test(labels[labels.length - 1])
  );
}

/**
 * One `web_access` entry other than ANY_HTTPS_SITE, checked as the relay
 * checks it: `{ entry }`, the form the relay writes into the
 * Content-Security-Policy header (scheme and host in lower case, the
 * default port left out, "/" for an empty path), or `{ problem }`, the
 * reason the relay gives for refusing it, worded as the relay words it.
 * @param {string} s
 * @returns {{ entry: string } | { problem: string }}
 */
function checkWebAccessEntry(s) {
  const bad = (problem) => ({ problem });
  if (/\p{White_Space}/u.test(s)) return bad("has whitespace");
  if (s.includes(",") || s.includes(";")) return bad("has a comma or semicolon");
  if (s.includes('"') || s.includes("'")) return bad("has a quote");
  if (/[^\x20-\x7e]/.test(s)) return bad("has a character that is not printable ASCII");
  if (s.includes("\\")) return bad("has a backslash");
  if (s.length < 8 || s.slice(0, 8).toLowerCase() !== "https://") {
    return bad("does not start with https://");
  }
  const rest = s.slice(8);
  if (rest.includes("?")) return bad("has a query");
  if (rest.includes("#")) return bad("has a fragment");
  const slash = rest.indexOf("/");
  const authority = slash < 0 ? rest : rest.slice(0, slash);
  const tail = slash < 0 ? "" : rest.slice(slash);
  if (authority.includes("@")) return bad("has credentials");
  if (authority.startsWith("[")) return bad("is an IP address, not a host name");
  const colon = authority.indexOf(":");
  const rawHost = colon < 0 ? authority : authority.slice(0, colon);
  if (rawHost === "") return bad("has no host");
  let port = null;
  if (colon >= 0) {
    const p = authority.slice(colon + 1);
    const n = Number(p);
    if (!/^[0-9]+$/.test(p) || n < 1 || n > 65535) {
      return bad("has a port that is not a number from 1 to 65535");
    }
    port = n === 443 ? null : n;
  }
  const host = rawHost.toLowerCase();
  if (IPV4.test(host)) return bad("is an IP address, not a host name");
  if (host === "localhost" || host.endsWith(".localhost")) return bad("is localhost");
  if (!isDnsName(host)) return bad("does not have a host name in it");
  return { entry: `https://${host}${port === null ? "" : `:${port}`}${tail || "/"}` };
}

/**
 * Why the relay would refuse one `web_access` entry, worded as the relay
 * words it ("does not start with https://", "is localhost", ...), or null
 * when it takes it. The relay takes an HTTPS address with a host name (not
 * an IP address or localhost), an optional port from 1 to 65535 and a path,
 * and nothing else: no whitespace, comma, semicolon, quote, backslash,
 * character outside printable ASCII, query, fragment or credentials. The
 * entry ANY_HTTPS_SITE, in any case, allows every HTTPS site.
 * @param {unknown} s
 * @returns {string | null}
 */
export function webAccessEntryProblem(s) {
  if (typeof s !== "string") return "is not text";
  if (s.toLowerCase() === ANY_HTTPS_SITE) return null;
  const r = checkWebAccessEntry(s);
  return "problem" in r ? r.problem : null;
}

/**
 * A `web_access` list as the relay holds it once checked: each entry
 * normalized (see checkWebAccessEntry), duplicates dropped keeping the
 * first, and ANY_HTTPS_SITE alone when the list has it. Throws on an entry
 * the relay refuses.
 * @param {string[]} list
 * @returns {string[]}
 */
export function normalizeWebAccess(list) {
  const out = [];
  let any = false;
  for (const s of list) {
    if (s.toLowerCase() === ANY_HTTPS_SITE) {
      any = true;
      continue;
    }
    const r = checkWebAccessEntry(s);
    if ("problem" in r) throw new Error(`web_access: ${str(s)} ${r.problem}`);
    if (!out.includes(r.entry)) out.push(r.entry);
  }
  return any ? [ANY_HTTPS_SITE] : out;
}

/**
 * What is wrong with the rules' `proxy.webAccess`, one message per bad
 * entry, each naming the rules file, the key, the entry and the reason;
 * empty when it is absent or every entry is one the relay takes.
 * @param {unknown} list
 * @param {string} rulesName
 * @returns {string[]}
 */
export function webAccessProblems(list, rulesName) {
  if (list === undefined) return [];
  const where = `${rulesName}: "proxy.webAccess"`;
  if (!Array.isArray(list)) {
    return [`${where} must be a list of HTTPS addresses, not ${str(list)}`];
  }
  const out = [];
  for (const s of list) {
    const why = webAccessEntryProblem(s);
    if (why !== null) out.push(`${where}: ${str(s)} ${why}`);
  }
  return out;
}

/** Problems with one layer. */
function layerProblems(layer, i, name) {
  const where = `${name}: layers[${i}]${text(layer?.name) ? ` (${str(layer.name)})` : ""}`;
  if (!isObject(layer)) return [`${where} must be an object`];
  const out = keyProblems(layer, LAYER, where);
  if ("name" in layer && !text(layer.name)) out.push(`${where}: "name" must be text`);
  if ("input" in layer) {
    const v = layer.input;
    if (!text(v) || /[\\/]/.test(v) || v.startsWith(".")) {
      out.push(`${where}: "input" must be the name of an outside source, not ${str(v)}`);
    }
  }
  for (const k of ["work", "copyright"]) {
    if (k in layer && typeof layer[k] !== "string") out.push(`${where}: ${str(k)} must be text`);
  }
  const has = ["installer", "folder"].filter((k) => k in layer);
  if (has.length > 1 || (has.length === 0 && !("add" in layer))) {
    out.push(`${where} must have one of "installer" and "folder", or "add" alone`);
  }
  for (const k of has) {
    const p = diskPathProblem(layer[k], `${where}: ${str(k)}`, true);
    if (p !== null) out.push(p);
  }
  for (const k of ["exclude", "keep"]) {
    if (k in layer) out.push(...bundlePathsProblems(layer[k], `${where}: ${str(k)}`));
  }
  if ("add" in layer) {
    if (!Array.isArray(layer.add)) out.push(`${where}: "add" must be a list`);
    else {
      layer.add.forEach((a, j) => {
        const w = `${where}: add[${j}]`;
        if (!isObject(a)) {
          out.push(`${w} must be an object with "from" and "to"`);
          return;
        }
        out.push(...keyProblems(a, ADD, w));
        if ("from" in a) {
          const p = diskPathProblem(a.from, `${w}: "from"`, true);
          if (p !== null) out.push(p);
        }
        if ("to" in a) {
          const p = bundlePathProblem(a.to, `${w}: "to"`);
          if (p !== null) out.push(p);
        }
      });
    }
  }
  return out;
}

/**
 * Everything wrong with a rules file, one plain message each, every one
 * naming `name`; empty when it is well formed. `base` checks it as a base
 * file; `distributed` (a build given to others) also refuses a named build
 * without a source address. Every tool runs this before it uses a rules file
 * (loadRules runs it on each file and on the merged rules).
 * @param {any} rules
 * @param {string} [name]
 * @param {{ base?: boolean, distributed?: boolean }} [opts]
 * @returns {string[]}
 */
export function rulesProblems(rules, name = "the rules file", opts = {}) {
  if (!isObject(rules)) return [`${name} is not a JSON object`];
  const out = [];
  for (const k of Object.keys(rules)) {
    if (!TOP.includes(k)) out.push(`${name} has an unknown key ${str(k)}`);
  }
  if (opts.base) {
    for (const k of NOT_IN_BASE) {
      if (k in rules) out.push(`${name} is a base file and cannot have ${str(k)}`);
    }
  }
  if ("base" in rules && !opts.base) {
    const b = rules.base;
    if (!text(b) || /[\\/]/.test(b) || b.startsWith(".")) {
      out.push(`${name}: "base" must be the name of a base file beside the builder, not ${str(b)}`);
    }
  }
  if ("excludeExtensions" in rules) {
    const v = rules.excludeExtensions;
    if (!Array.isArray(v) || !v.every(isExtension)) {
      out.push(`${name}: "excludeExtensions" must be a list of ${EXTENSIONS}`);
    }
  }
  const never = neverReplacedProblem(rules, name);
  if (never !== null) out.push(never);
  if ("layers" in rules) {
    if (!Array.isArray(rules.layers)) out.push(`${name}: "layers" must be a list`);
    else rules.layers.forEach((l, i) => out.push(...layerProblems(l, i, name)));
  }
  if ("notices" in rules) {
    if (!Array.isArray(rules.notices)) out.push(`${name}: "notices" must be a list`);
    else {
      rules.notices.forEach((row, i) => {
        const where = `${name}: notices[${i}]`;
        if (!isObject(row)) {
          out.push(`${where} must be an object with "name" and "texts"`);
          return;
        }
        out.push(...keyProblems(row, NOTICE, where));
        if ("name" in row && !text(row.name)) out.push(`${where}: "name" must be text`);
        if ("texts" in row) {
          if (Array.isArray(row.texts) && row.texts.length === 0) {
            out.push(`${where}: "texts" names no file`);
          }
          out.push(...bundlePathsProblems(row.texts, `${where}: "texts"`));
        }
      });
    }
  }
  const e = rules.edition;
  if (e !== undefined) {
    const where = `${name}: "edition"`;
    if (!isObject(e)) out.push(`${where} must be an object`);
    else {
      out.push(...keyProblems(e, EDITION, where));
      for (const k of ["name", "license"]) {
        if (k in e && !text(e[k])) out.push(`${where}: ${str(k)} must be text that is not empty`);
      }
      if ("licenseFile" in e) {
        const p = bundlePathProblem(e.licenseFile, `${where}: "licenseFile"`);
        if (p !== null) out.push(p);
      }
      if ("licenseSha256" in e && !/^[0-9a-f]{64}$/.test(String(e.licenseSha256))) {
        out.push(`${where}: "licenseSha256" must be 64 hex digits, a-f in lower case`);
      }
      if ("source" in e && typeof e.source !== "string") {
        out.push(`${where}: "source" must be text ("" for none yet)`);
      } else if (text(e.name)) {
        const s = sourceProblem(rules, name, opts.distributed === true);
        if (s !== null) out.push(s);
      }
      out.push(...unfilledCredits(rules, name));
    }
  }
  const lead = aboutLeadProblem(rules, name);
  if (lead !== null) out.push(lead);
  const c = rules.client;
  if (c !== undefined) {
    const where = `${name}: "client"`;
    if (!isObject(c)) out.push(`${where} must be an object`);
    else {
      out.push(...keyProblems(c, CLIENT, where));
      for (const k of ["target", "title"]) {
        if (k in c && !text(c[k])) out.push(`${where}: ${str(k)} must be text that is not empty`);
      }
      if ("world" in c) {
        const p = bundlePathProblem(c.world, `${where}: "world"`);
        if (p !== null) out.push(p);
      }
      if ("skipPlugins" in c) {
        if (!Array.isArray(c.skipPlugins) || !c.skipPlugins.every(text)) {
          out.push(`${where}: "skipPlugins" must be a list of plugin file names`);
        }
      }
      const mask = maskTypingDefaultProblem(c.maskTypingDefault);
      if (mask !== null) out.push(`${mask} in ${name}`);
      if ("newWorld" in c) {
        if (!isObject(c.newWorld)) out.push(`${where}: "newWorld" must be an object`);
        else out.push(...keyProblems(c.newWorld, NEW_WORLD, `${where}: "newWorld"`));
      }
      const icon = iconProblem(rules, name);
      if (icon !== null) out.push(icon);
    }
    // Both at once is aboutLeadProblem's.
    if (!opts.base && rules.edition === undefined && rules.aboutLead === undefined) {
      out.push(`${name} has "client" and neither "edition" nor "aboutLead"; it needs one`);
    }
    if (rules.proxy === undefined && !opts.base) {
      out.push(`${name} has "client" and no "proxy"`);
    }
  }
  const p = rules.proxy;
  if (p !== undefined) {
    const where = `${name}: "proxy"`;
    if (!isObject(p)) out.push(`${where} must be an object`);
    else {
      out.push(...keyProblems(p, PROXY, where));
      if ("listen" in p && !/^.+:[0-9]+$/.test(String(p.listen))) {
        out.push(`${where}: "listen" must be a host and port, not ${str(p.listen)}`);
      }
      if ("address" in p && !/^.+:[0-9]+$/.test(String(p.address))) {
        out.push(`${where}: "address" must be the MUD's host and port, not ${str(p.address)}`);
      }
      const max = maxConnectionsProblem(p.maxConnections);
      if (max !== null) out.push(`${max} in ${name}`);
      out.push(...webAccessProblems(p.webAccess, name));
    }
    if (c === undefined) out.push(`${name} has "proxy" and no "client"`);
  }
  return out;
}

/** Reads a JSON file, or throws naming it. */
function readJson(file, name) {
  let t;
  try {
    t = fs.readFileSync(file, "utf8");
  } catch (e) {
    throw new Error(`cannot read ${name}: ${e.message}`);
  }
  try {
    return JSON.parse(t);
  } catch (e) {
    throw new Error(`${name} is not valid JSON: ${e.message}`);
  }
}

/**
 * The rules of a client's file over its base (both already checked): the
 * union of the excluded extensions, the client's neverReplaced when given
 * (else the base's), the base's layers and notices then the client's, and
 * the client's own keys. `base` is left out.
 */
export function mergeRules(base, own) {
  const out = {};
  const exts = [...(base.excludeExtensions ?? [])];
  const have = new Set(exts.map((x) => x.toLowerCase()));
  for (const x of own.excludeExtensions ?? []) {
    if (!have.has(x.toLowerCase())) {
      exts.push(x);
      have.add(x.toLowerCase());
    }
  }
  if (base.excludeExtensions !== undefined || own.excludeExtensions !== undefined) {
    out.excludeExtensions = exts;
  }
  const never = own.neverReplaced ?? base.neverReplaced;
  if (never !== undefined) out.neverReplaced = never;
  out.layers = [...(base.layers ?? []), ...(own.layers ?? [])];
  out.notices = [...(base.notices ?? []), ...(own.notices ?? [])];
  for (const k of ["edition", "aboutLead", "client", "proxy"]) {
    if (own[k] !== undefined) out[k] = own[k];
  }
  return out;
}

/**
 * Reads a rules file, checks it (and its base, found in `bases`) with
 * rulesProblems, merges it over its base and checks the result. Throws an
 * Error listing every problem, `; ` between them.
 * @param {string} file
 * @param {{ name?: string, bases?: string, distributed?: boolean }} [opts]
 *   `name` is how messages name the file (default: the path given)
 */
export function loadRules(file, opts = {}) {
  const name = opts.name ?? file;
  const own = readJson(file, name);
  const stop = (problems) => {
    if (problems.length > 0) throw new Error(problems.join("; "));
  };
  stop(rulesProblems(own, name, { distributed: opts.distributed }));
  let rules = own;
  if (own.base !== undefined) {
    const baseName = `${own.base}.json`;
    const baseFile = path.join(opts.bases ?? BASES, baseName);
    const base = readJson(baseFile, `the base file ${baseName} of ${name}`);
    stop(rulesProblems(base, baseName, { base: true }));
    rules = mergeRules(base, own);
  }
  stop(rulesProblems(rules, name, { distributed: opts.distributed }));
  return rules;
}

/**
 * The outside sources the given lists name, by name: each list is read and
 * checked as tools/external/fetch.mjs reads one. A name in two lists must be
 * the same entry in both. Throws naming the problem.
 * @param {string[]} [lists] default: the repository's external.json
 * @returns {Map<string, any>}
 */
export function readSources(lists = [OWN_LIST], opts = {}) {
  const out = new Map();
  for (const list of lists) {
    for (const entry of readList(list, opts)) {
      const had = out.get(entry.name);
      if (had !== undefined && str(had) !== str(entry)) {
        throw new Error(`the outside source ${str(entry.name)} is listed twice, differently`);
      }
      out.set(entry.name, entry);
    }
  }
  return out;
}

/**
 * The folder of the input named `name`: in `external` when that is a
 * folder, else in the folder `external(name)` gives (each list of outside
 * sources may have its own folder of sources).
 * @param {string | ((name: string) => string)} external
 * @param {string} name
 */
export function inputFolder(external, name) {
  return path.join(typeof external === "function" ? external(name) : external, name);
}

/**
 * What is wrong with the layers' inputs, one line each, empty when every
 * input is a source the lists name and its folder (see inputFolder) is a
 * clean git checkout of the listed commit.
 * @param {any} rules merged rules
 * @param {Map<string, any>} sources from readSources
 * @param {string | ((name: string) => string)} external the folder the
 *   inputs' folders are in, or the folder for each input's name
 */
export function inputProblems(rules, sources, external) {
  const out = [];
  const seen = new Set();
  for (const layer of rules.layers) {
    if (seen.has(layer.input)) continue;
    seen.add(layer.input);
    const entry = sources.get(layer.input);
    if (entry === undefined) {
      out.push(
        `layer "${layer.name}" reads the input ${str(layer.input)}, which no list of outside ` +
          "sources names",
      );
      continue;
    }
    if (!("git" in entry)) {
      out.push(`the input ${str(layer.input)} is not a git source with a pinned commit`);
      continue;
    }
    const dir = inputFolder(external, layer.input);
    const got = examine(entry, dir);
    if (got.state === "absent") {
      out.push(`the input ${str(layer.input)} is absent: no folder ${dir}`);
    } else if (got.state === "wrong") {
      out.push(
        `the input ${str(layer.input)} (${dir}) is not a clean checkout of the listed commit ` +
          `${entry.commit}: ${got.why}`,
      );
    }
  }
  return out;
}
