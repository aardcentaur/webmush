// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// A bundle made of layers: each layer is a set of files laid out as a
// MUSHclient install folder, and a later layer replaces an earlier one's file
// at the same path. Paths compare as Windows compares them, ignoring the case
// of ASCII letters (as the engine's store does). As on Windows, a replaced
// file keeps the name it first had and takes the later layer's bytes; a
// folder keeps its first spelling.
//
// The files are copied by path and never interpreted: what is left out is
// decided by extension and by path only (the rules file, see rules.mjs),
// never by content. Each layer is read from its input's folder in the folder
// of outside sources the caller gives (one folder, or a folder for each
// input's name); paths in the bundle use `\`.

import fs from "node:fs";
import path from "node:path";
import { packEntries } from "./pack.mjs";
import { inputFolder, rulesProblems, sourceAddress } from "./rules.mjs";
import { stockInstall } from "./stock.mjs";

/** The Windows comparison key of a path: ASCII letters in upper case. */
export function fold(p) {
  return p.replace(/[a-z]/g, (c) => c.toUpperCase());
}

/** A path with `\` separators and no leading, trailing or doubled separator. */
function winPath(p) {
  return p
    .split(/[\\/]+/)
    .filter((x) => x !== "" && x !== ".")
    .join("\\");
}

/** The lower-case extension of a bundle path, with its dot, or "". */
export function extensionOf(p) {
  const name = p.slice(p.lastIndexOf("\\") + 1);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot).toLowerCase() : "";
}

/**
 * Whether a bundle path (`\` separators) is one `neverReplaced` names: its
 * extension is one of `extensions`, or one of the folders above it has a
 * name in `folders`; both without regard to case. Without `neverReplaced`,
 * nothing is.
 */
export function neverReplacedTest(rules) {
  const n = rules.neverReplaced ?? {};
  const exts = new Set((n.extensions ?? []).map((e) => e.toLowerCase()));
  const folders = new Set((n.folders ?? []).map((f) => fold(f)));
  return (rel) => {
    if (exts.has(extensionOf(rel))) return true;
    return rel
      .split("\\")
      .slice(0, -1)
      .some((seg) => folders.has(fold(seg)));
  };
}

/** The path, inside its input's folder, that a layer is read from. */
function layerSource(layer) {
  return layer.installer ?? layer.folder;
}

/** A path inside a layer's input folder, on disk. */
function inInput(external, layer, rel) {
  return path.join(inputFolder(external, layer.input), ...rel.split("/"));
}

/**
 * What a named build is based on, in one sentence ("Based on X, Copyright A,
 * and Y, Copyright B."), or null for a build without an `edition` or
 * layers.
 */
export function basedOn(rules) {
  const layers = rules.layers ?? [];
  if (rules.edition === undefined || layers.length === 0) return null;
  const credits = layers.map((l) => `${l.work}, ${l.copyright}`);
  const last = credits.pop();
  return `Based on ${credits.length === 0 ? last : `${credits.join(", ")}, and ${last}`}.`;
}

/** WebMUSH's own license, as every named build states it. */
export const OWN_LICENSE = "WebMUSH's own source code is under the MIT license.";

/**
 * The lines a named build leads with, in order: its name and license, what
 * it is based on, WebMUSH's own license, and that it comes with no warranty
 * and may be redistributed under its license. Empty for a build without an
 * `edition`.
 */
export function leadLines(rules) {
  const e = rules.edition;
  if (e === undefined || typeof e.license !== "string") return [];
  const based = basedOn(rules);
  return [
    `${e.name} is licensed under ${e.license}.`,
    ...(based === null ? [] : [based]),
    OWN_LICENSE,
    "This program comes with no warranty. You may redistribute it under the terms of " +
      `${e.license}, reproduced below.`,
  ];
}

/** The heading over a named build's license text: its license without "the". */
export function licenseHeading(rules) {
  return String(rules.edition?.license ?? "").replace(/^the /, "");
}

/** "Source code: <address>", or null when the build has no source address yet. */
export function sourceLine(rules) {
  const a = sourceAddress(rules);
  return a === null ? null : `Source code: ${a}`;
}

/**
 * What the layers need that is not on disk, one line each, naming the path
 * as `<input>/<path in it>`. Empty when everything is present.
 * @param {any} rules
 * @param {string | ((name: string) => string)} external the folder holding
 *   each input's folder, or the folder for each input's name
 */
export function missingInputs(rules, external) {
  const out = [];
  for (const layer of rules.layers) {
    const src = layerSource(layer);
    if (src === undefined) {
      out.push(`layer "${layer.name}" names neither an installer nor a folder`);
      continue;
    }
    const want = layer.installer !== undefined ? "file" : "folder";
    let st = null;
    try {
      st = fs.statSync(inInput(external, layer, src));
    } catch {
      // absent
    }
    if (st === null || (want === "file" ? !st.isFile() : !st.isDirectory())) {
      out.push(`layer "${layer.name}": no ${want} at ${layer.input}/${src}`);
    }
    for (const a of layer.add ?? []) {
      if (!fs.existsSync(inInput(external, layer, a.from))) {
        out.push(`layer "${layer.name}": no file at ${layer.input}/${a.from}`);
      }
    }
  }
  return out;
}

/**
 * The files and folders a layer offers, before any rule: files as
 * { rel, abs }, folders as rel paths, the count of dot files and dot folders
 * passed over (`.gitignore` and the like are not part of an install), and the
 * files that come from this repository (see `stockInstall`).
 */
export function layerContents(layer, external) {
  const files = [];
  const folders = [];
  let dotNames = 0;
  /** @type {string[]} */
  let supplied = [];
  if (layer.installer !== undefined) {
    const stock = stockInstall(inInput(external, layer, layer.installer));
    for (const [abs, rel] of stock.files) files.push({ rel: winPath(rel), abs });
    for (const f of stock.folders) folders.push(winPath(f));
    supplied = stock.supplied;
  } else {
    const walk = (abs, rel) => {
      for (const name of fs.readdirSync(abs).sort()) {
        if (name.startsWith(".")) {
          dotNames++;
          continue;
        }
        const full = path.join(abs, name);
        const r = rel === "" ? name : `${rel}\\${name}`;
        const st = fs.statSync(full);
        if (st.isDirectory()) {
          folders.push(r);
          walk(full, r);
        } else if (st.isFile()) {
          files.push({ rel: r, abs: full });
        }
      }
    };
    walk(inInput(external, layer, layer.folder), "");
  }
  for (const a of layer.add ?? []) {
    files.push({ rel: winPath(a.to), abs: inInput(external, layer, a.from) });
  }
  return { files, folders, dotNames, supplied };
}

/** True when `rel` is named by one of `paths` (a trailing `\` names a folder and all in it). */
function named(rel, paths) {
  return namedItself(rel, paths) || underNamedFolder(rel, paths);
}

/** True when one of `paths` (not a folder's) is `rel` itself. */
function namedItself(rel, paths) {
  const key = fold(rel);
  return (paths ?? []).some((p) => !p.endsWith("\\") && fold(p) === key);
}

/** True when one of `paths` names a folder `rel` lies under. */
function underNamedFolder(rel, paths) {
  const key = fold(rel);
  return (paths ?? []).some((p) => p.endsWith("\\") && key.startsWith(fold(p)));
}

/**
 * An entry of a laid bundle. A layer's file has its path on disk in `abs`; a
 * file the build added (see `addGenerated`) has `layer: -1` and its bytes in
 * `data`.
 * @typedef {{ path: string, kind: "file" | "folder", abs?: string, data?: Uint8Array,
 *   layer: number, size: number, modifiedMs: number, keep?: true }} LaidEntry
 */

/**
 * Lays the layers one over another.
 * @returns {{
 *   entries: LaidEntry[],
 *   layers: { name: string, offered: number, inBundle: number, replaced: number,
 *             excluded: number, dotNames: number, supplied: string[] }[],
 *   excludedByExtension: Record<string, number>,
 *   excludedByPath: number,
 *   generated?: { path: string, size: number, what: string }[],
 * }}
 *   `entries` in byte order of their paths; `replaced` counts the files of
 *   earlier layers a layer replaced. A file `neverReplaced` names has
 *   `keep: true`; no other entry has `keep`. `generated` is absent until
 *   `addGenerated` adds a file.
 */
export function layBundle(rules, external) {
  const problems = rulesProblems(rules);
  if (problems.length > 0) throw new Error(problems.join("; "));
  const missing = missingInputs(rules, external);
  if (missing.length > 0) throw new Error(missing.join("\n"));
  const neverReplaced = neverReplacedTest(rules);
  const drop = new Set((rules.excludeExtensions ?? []).map((e) => e.toLowerCase()));
  /** @type {Map<string, any>} folded path -> entry */
  const byKey = new Map();
  /** @type {Record<string, number>} */
  const excludedByExtension = {};
  let excludedByPath = 0;
  const layers = [];

  const conflict = (what) => {
    throw new Error(what);
  };
  /** The entry's path with each existing folder's first spelling; makes missing folders. */
  const placeFolders = (rel, layer, modifiedMs) => {
    const segs = rel.split("\\");
    let shown = "";
    for (let i = 0; i < segs.length; i++) {
      const want = shown === "" ? segs[i] : `${shown}\\${segs[i]}`;
      const key = fold(want);
      const have = byKey.get(key);
      if (have === undefined) {
        byKey.set(key, { path: want, kind: "folder", layer, size: 0, modifiedMs });
        shown = want;
      } else if (have.kind !== "folder") {
        conflict(`${rel}: ${have.path} is a file in an earlier layer`);
      } else {
        shown = have.path;
      }
    }
    return shown;
  };

  rules.layers.forEach((layer, n) => {
    const { files, folders, dotNames, supplied } = layerContents(layer, external);
    const stat = { name: layer.name, offered: files.length, inBundle: 0, replaced: 0, excluded: 0 };
    for (const f of folders) {
      if (named(f + "\\", layer.exclude)) continue;
      placeFolders(f, n, mtimeOf(inInput(external, layer, layerSource(layer)), f, layer));
    }
    const seen = new Set();
    for (const f of files) {
      const ext = extensionOf(f.rel);
      // A path `keep` names is kept although a folder above it is left out,
      // but not when `exclude` names the path itself.
      const kept = named(f.rel, layer.keep);
      if (namedItself(f.rel, layer.exclude) || (underNamedFolder(f.rel, layer.exclude) && !kept)) {
        excludedByPath++;
        stat.excluded++;
        continue;
      }
      if (drop.has(ext) && !kept) {
        excludedByExtension[ext] = (excludedByExtension[ext] ?? 0) + 1;
        stat.excluded++;
        continue;
      }
      const key = fold(f.rel);
      if (seen.has(key)) conflict(`layer "${layer.name}" names ${f.rel} twice`);
      seen.add(key);
      const st = fs.statSync(f.abs);
      const slash = f.rel.lastIndexOf("\\");
      const parent = slash < 0 ? "" : placeFolders(f.rel.slice(0, slash), n, 0);
      const name = f.rel.slice(slash + 1);
      const have = byKey.get(key);
      const entry = {
        path: parent === "" ? name : `${parent}\\${name}`,
        kind: "file",
        abs: f.abs,
        layer: n,
        size: st.size,
        modifiedMs: Math.floor(st.mtimeMs),
      };
      if (have !== undefined) {
        if (have.kind === "folder") conflict(`${f.rel}: a folder in an earlier layer`);
        entry.path = have.path;
        stat.replaced++;
      }
      byKey.set(key, entry);
    }
    stat.dotNames = dotNames;
    stat.supplied = supplied;
    layers.push(stat);
  });

  const entries = [...byKey.values()].sort((a, b) => compareBytes(a.path, b.path));
  for (const e of entries) {
    if (e.kind !== "file") continue;
    layers[e.layer].inBundle++;
    if (neverReplaced(e.path)) e.keep = true;
  }
  return { entries, layers, excludedByExtension, excludedByPath };
}

/** The modified time of a layer's folder, or 0 when the layer is an installer's layout. */
function mtimeOf(src, rel, layer) {
  if (layer.installer !== undefined) return 0;
  try {
    return Math.floor(fs.statSync(path.join(src, ...rel.split("\\"))).mtimeMs);
  } catch {
    return 0;
  }
}

const utf8 = new TextEncoder();

function compareBytes(a, b) {
  const x = utf8.encode(a);
  const y = utf8.encode(b);
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return x.length - y.length;
}

/**
 * Adds a file of the build itself (not of any layer) to a laid bundle
 * at `rel`, with `what` saying what it is for the build's report. Missing
 * folders are made and existing ones keep their first spelling. The drive of
 * a full path gets no entry. The entry
 * has `layer: -1`, no `abs`, its bytes in `data`, and a modified time of 0 so
 * that every build gives the same bundle. Throws when a file or folder is
 * already at that path: a layer's file always wins, so the caller adds one
 * only where there is none.
 * @param {ReturnType<typeof layBundle>} laid
 * @param {string} rel
 * @param {Uint8Array} data
 * @param {string} what
 */
export function addGenerated(laid, rel, data, what) {
  const want = winPath(rel);
  const byKey = new Map(laid.entries.map((e) => [fold(e.path), e]));
  if (byKey.has(fold(want))) throw new Error(`${want} is already in the bundle`);
  const segs = want.split("\\");
  let shown = "";
  for (const seg of segs.slice(0, -1)) {
    const next = shown === "" ? seg : `${shown}\\${seg}`;
    const have = byKey.get(fold(next));
    if (shown === "" && /^[A-Za-z]:$/.test(seg)) {
      shown = seg;
    } else if (have === undefined) {
      /** @type {LaidEntry} */
      const folder = { path: next, kind: "folder", layer: -1, size: 0, modifiedMs: 0 };
      byKey.set(fold(next), folder);
      laid.entries.push(folder);
      shown = next;
    } else if (have.kind !== "folder") {
      throw new Error(`${want}: ${have.path} is a file in the bundle`);
    } else {
      shown = have.path;
    }
  }
  const name = segs[segs.length - 1];
  /** @type {LaidEntry} */
  const entry = {
    path: shown === "" ? name : `${shown}\\${name}`,
    kind: "file",
    data,
    layer: -1,
    size: data.length,
    modifiedMs: 0,
  };
  laid.entries.push(entry);
  laid.entries.sort((a, b) => compareBytes(a.path, b.path));
  laid.generated = [...(laid.generated ?? []), { path: entry.path, size: data.length, what }];
  return entry;
}

/** Packs a laid bundle, reading each file's bytes by path (or a generated file's own bytes). */
export function packLaid(laid) {
  return packEntries(
    laid.entries.map((e) => ({
      path: utf8.encode(e.path),
      kind: e.kind,
      data: e.kind === "file" ? (e.data ?? fs.readFileSync(e.abs)) : undefined,
      modifiedMs: e.modifiedMs,
      keep: e.kind === "file" && e.keep === true,
    })),
  );
}

/** The `count` largest files, largest first: { path, size }. */
export function largestFiles(laid, count = 10) {
  return laid.entries
    .filter((e) => e.kind === "file")
    .sort((a, b) => b.size - a.size || compareBytes(a.path, b.path))
    .slice(0, count)
    .map((e) => ({ path: e.path, size: e.size }));
}

/**
 * The bundle's license files a layer supplied, found by name: anything in a
 * folder called `licences` or `licenses`, and any file whose name mentions a
 * license, `copying` or the GPL.
 */
export function licenseFiles(laid, layer) {
  return laid.entries
    .filter((e) => e.kind === "file" && e.layer === layer)
    .map((e) => e.path)
    .filter((p) => {
      const segs = p.split("\\");
      const name = segs[segs.length - 1].toLowerCase();
      const inFolder = segs.slice(0, -1).some((s) => /^licen[cs]es$/i.test(s));
      return inFolder || /licen[cs]e|copying|gpl/.test(name);
    });
}

/** A byte count in MB with one decimal. */
export function mb(bytes) {
  return `${(bytes / 1e6).toFixed(1)} MB`;
}

/** `text` broken at spaces into lines of at most `width` characters, later lines indented. */
export function wrap(text, width = 79, indent = "  ") {
  const lines = [];
  let line = "";
  for (const word of text.split(" ")) {
    if (line !== "" && line.length + 1 + word.length > width) {
      lines.push(line);
      line = indent + word;
    } else {
      line = line === "" ? word : `${line} ${word}`;
    }
  }
  lines.push(line);
  return lines.join("\n");
}

/**
 * A license file's text as the notices reproduce it: UTF-8 when the bytes
 * are valid UTF-8 and Windows-1252 otherwise, line endings made LF, spaces
 * and tabs at the end of each line removed, leading and trailing blank lines
 * dropped. Nothing else is changed.
 * @param {Uint8Array} bytes
 */
export function noticeText(bytes) {
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    text = new TextDecoder("windows-1252").decode(bytes);
  }
  return normaliseNotice(text);
}

/** A decoded license text normalised as `noticeText` normalises it. */
function normaliseNotice(text) {
  const lines = text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.replace(/[ \t]+$/, ""));
  while (lines.length > 0 && lines[0] === "") lines.shift();
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines.join("\n");
}

/**
 * The notices' entries: each software name in the rules file's `notices`
 * rows, in the order the rows are written, with the texts of the license
 * files its rows name, each distinct text once. Rows of one name are one
 * entry. Every license file in the bundle (`licenseFiles`) but the
 * edition's own license text (`edition.licenseFile`, shown on its own) must
 * be named by a row, and every path a row names must be one of those files,
 * named once; otherwise this throws, naming the paths, and the build stops.
 * @returns {{ entries: { name: string, files: string[], texts: string[] }[],
 *   reproduced: number, identical: number }}
 */
export function noticeEntries(rules, laid, rulesName = "the rules file") {
  const rows = rules.notices ?? [];
  const inBundle = new Map();
  rules.layers.forEach((_, n) => {
    for (const p of licenseFiles(laid, n)) inBundle.set(fold(p), p);
  });
  const ownFile = rules.edition?.licenseFile;
  if (ownFile !== undefined) inBundle.delete(fold(winPath(ownFile)));
  const named = new Set();
  const problems = [];
  for (const row of rows) {
    for (const p of row.texts) {
      const key = fold(winPath(p));
      if (named.has(key)) problems.push(`${p} is named by two rows`);
      named.add(key);
      if (!inBundle.has(key)) {
        problems.push(`${p} is in the notices table but not in the bundle`);
      }
    }
  }
  for (const [key, p] of inBundle) {
    if (!named.has(key)) problems.push(`${p} is a license file in the bundle with no row`);
  }
  if (problems.length > 0) {
    throw new Error(`${rulesName}, "notices": ${problems.join("; ")}`);
  }
  const byPath = new Map(
    laid.entries.filter((e) => e.kind === "file").map((e) => [fold(e.path), e]),
  );
  const byName = new Map();
  let reproduced = 0;
  let identical = 0;
  for (const row of rows) {
    const e = byName.get(row.name) ?? { name: row.name, files: [], texts: [] };
    for (const p of row.texts) {
      const entry = byPath.get(fold(winPath(p)));
      const text = noticeText(fs.readFileSync(entry.abs));
      if (text === "") throw new Error(`${rulesName}, "notices": ${p} is empty`);
      e.files.push(entry.path);
      if (e.texts.includes(text)) identical++;
      else {
        e.texts.push(text);
        reproduced++;
      }
    }
    byName.set(row.name, e);
  }
  return { entries: [...byName.values()], reproduced, identical };
}

/**
 * The notices file: the title, the build's lead lines, then one entry per
 * name in the layout of THIRD_PARTY_NOTICES.txt (a rule, the name, a rule, a
 * blank line, the license text whole). Throws as `noticeEntries` does.
 */
export function noticesText(rules, laid, rulesName = "the rules file") {
  return noticesLayout(rules, noticeEntries(rules, laid, rulesName).entries);
}

/** The rule above and below each name in a notices file. */
const RULE = "-".repeat(79);

/** The notices file's layout for `entries` ({ name, texts }), as `noticesText` lays it out. */
function noticesLayout(rules, entries) {
  const out = ["FILES PRELOADED IN THIS BUILD", "=============================", ""];
  const source = sourceLine(rules);
  for (const line of [...leadLines(rules), ...(source === null ? [] : [source])]) {
    out.push(wrap(line, 79, ""), "");
  }
  for (const e of entries) {
    out.push("", RULE, e.name, RULE, "", e.texts.join("\n\n"), "");
  }
  return out.join("\n");
}

/**
 * The entries of a notices file in the layout of THIRD_PARTY_NOTICES.txt: a
 * title line underlined with `=`, blank lines, then entries, each a rule of
 * 79 dashes, the name, a rule, a blank line and the text up to the next
 * entry. Each text is normalised as `noticeText` normalises one. Throws,
 * saying where, when the text is not in that layout: anything else before
 * the first entry, a rule that does not open or close a name, an entry with
 * no text, or no entries at all.
 * @param {string} text
 * @returns {{ name: string, text: string }[]}
 */
export function noticesFileEntries(text, fileName = "THIRD_PARTY_NOTICES.txt") {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  const fail = (why) => {
    throw new Error(`${fileName} is not in the notices layout: ${why}`);
  };
  const starts = [];
  const ruled = new Set();
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] !== RULE || ruled.has(i)) continue;
    const name = lines[i + 1];
    if (
      name === undefined ||
      name.trim() === "" ||
      name === RULE ||
      lines[i + 2] !== RULE ||
      lines[i + 3] !== ""
    ) {
      fail(`line ${i + 1} is a rule that does not open a name, a rule and a blank line`);
    }
    starts.push(i);
    ruled.add(i + 2);
  }
  if (starts.length === 0) fail("it has no entries");
  const [title, underline, ...blank] = lines.slice(0, starts[0]);
  if (
    title === undefined ||
    title.trim() === "" ||
    underline !== "=".repeat(title.length) ||
    blank.some((l) => l.trim() !== "")
  ) {
    fail("it does not start with a title line underlined with = and blank lines");
  }
  return starts.map((start, n) => {
    const body = normaliseNotice(lines.slice(start + 4, starts[n + 1] ?? lines.length).join("\n"));
    if (body === "") fail(`the entry ${lines[start + 1]} (line ${start + 2}) has no text`);
    return { name: lines[start + 1], text: body };
  });
}

/**
 * The preloaded files' notices as a build shows them after the text of
 * THIRD_PARTY_NOTICES.txt (`thirdParty`): the notices file's title and
 * layout and its entries in its order (as `noticesText`), less each license
 * text equal to the whole text of an entry of `thirdParty`; an entry left
 * with no text is left out with its name. Throws as `noticeEntries` and
 * `noticesFileEntries` do. `entries` says, per entry of the notices file,
 * how many texts it had and how many are shown.
 * @returns {{ text: string, entries: { name: string, texts: number, shown: number }[] }}
 */
export function preloadedNotices(rules, laid, thirdParty, rulesName = "the rules file") {
  const shown = new Set(noticesFileEntries(thirdParty).map((e) => e.text));
  const all = noticeEntries(rules, laid, rulesName).entries;
  const kept = all.map((e) => ({ name: e.name, texts: e.texts.filter((t) => !shown.has(t)) }));
  return {
    text: noticesLayout(
      rules,
      kept.filter((e) => e.texts.length > 0),
    ),
    entries: all.map((e, i) => ({
      name: e.name,
      texts: e.texts.length,
      shown: kept[i].texts.length,
    })),
  };
}

/**
 * Where a layer came from, for the build's report: its input's repository
 * and commit (from `source`, the input's entry in a list of outside
 * sources) and what of it the layer takes.
 */
export function originLine(layer, source) {
  const what =
    layer.installer !== undefined
      ? `laid out as its installer script ${layer.installer} lays out a full install`
      : `its folder ${layer.folder}`;
  const adds = (layer.add ?? []).map((a) => `${a.from} as ${a.to}`);
  return (
    `${layer.input}, ${source.git}, commit ${source.commit}: ${what}` +
    (adds.length === 0 ? "" : `, and ${adds.join(", ")}`)
  );
}

/**
 * A summary for the console and the build's report file. `sources` (the
 * outside sources by name, as readSources gives them) gives each layer's
 * origin line; a layer whose input is not in it has none.
 */
export function summaryText(rules, laid, packedBytes, sources = new Map()) {
  const files = laid.entries.filter((e) => e.kind === "file");
  const out = [];
  out.push(
    `bundle: ${files.length} files, ${laid.entries.length - files.length} folders, ` +
      `${packedBytes} bytes (${mb(packedBytes)}) packed`,
  );
  out.push(`bundle: the read-only layer holds the packed file in memory: ${mb(packedBytes)}`);
  rules.layers.forEach((layer, n) => {
    const s = laid.layers[n];
    out.push(
      `bundle: layer ${
        n + 1
      }, ${layer.name}: ${s.offered} files offered, ${s.excluded} left out, ` +
        `${s.replaced} replacing earlier ones, ${s.inBundle} in the bundle` +
        (s.dotNames > 0 ? `, ${s.dotNames} dot files passed over` : ""),
    );
    const source = sources.get(layer.input);
    if (source !== undefined && "git" in source) {
      out.push(
        `  ${wrap(`origin: ${originLine(layer, source)}`, 77, "  ")
          .split("\n")
          .join("\n  ")}`,
      );
    }
    if (s.supplied.length > 0) {
      out.push(`  not in that source, taken from WebMUSH's own files: ${s.supplied.join(", ")}`);
    }
    const lic = licenseFiles(laid, n);
    if (lic.length > 0) {
      out.push("  license files in the bundle (paths in the install folder):");
      for (const p of lic) out.push(`    ${p}`);
    }
  });
  for (const g of laid.generated ?? []) {
    out.push(`bundle: added by the build, in no layer: ${g.path}, ${g.size} bytes (${g.what})`);
  }
  const ext = Object.entries(laid.excludedByExtension).sort(([a], [b]) => (a < b ? -1 : 1));
  out.push(
    `bundle: left out by extension: ${
      ext.length === 0 ? "none" : ext.map(([e, c]) => `${e} ${c}`).join(", ")
    }`,
  );
  if (laid.excludedByPath > 0) out.push(`bundle: left out by path: ${laid.excludedByPath}`);
  if (rules.neverReplaced !== undefined) {
    out.push(
      `bundle: never replaced by a newer build's file: ${files.filter((e) => e.keep).length} ` +
        "files (neverReplaced)",
    );
  }
  out.push("bundle: largest files:");
  for (const f of largestFiles(laid)) out.push(`  ${String(f.size).padStart(10)}  ${f.path}`);
  return out.join("\n");
}
