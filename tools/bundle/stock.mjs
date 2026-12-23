// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// A stock MUSHclient install as its own installer lays it out. The installer
// script in MUSHclient's source tree (install/mushclient.nsi) names
// every file it copies and the folder it copies it to, and every folder it
// makes. A MUD's plugin package is an overlay on such an
// install (they leave out files a stock install has), so a bundle for one
// starts from this layout.
//
// Only the installer's own commands are read: `Section` (the uninstaller's
// section is skipped), `SetOutPath $INSTDIR...`, `CreateDirectory
// "$INSTDIR..."` and `File ["/oname=<name>"] "<source>"` (sources relative
// to the installer's folder). Every section is taken (a full install). A
// source the tree lacks is taken from this repository when it has a copy
// (SUPPLIED). Any other (the built program, its DLLs, the help file) is listed
// as missing and left out.

import fs from "node:fs";
import path from "node:path";
import { REPO_ROOT } from "../lib/repo-files.mjs";

/**
 * The files the installer copies that MUSHclient's source tree lacks and this
 * repository has. Each key is the path in the source tree, and its value is
 * the path in this repository.
 */
const SUPPLIED = new Map([["Dina.fon", "third_party/dina/Dina.fon"]]);

/** Strips a trailing `; comment` outside quotes, and surrounding space. */
function stripComment(line) {
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') quoted = !quoted;
    else if (c === ";" && !quoted) return line.slice(0, i).trim();
  }
  return line.trim();
}

/** The words of an installer line: quoted strings kept whole, without their quotes. */
function words(line) {
  const out = [];
  const re = /"([^"]*)"|(\S+)/g;
  let m;
  while ((m = re.exec(line)) !== null) out.push(m[1] ?? m[2]);
  return out;
}

/** A path under $INSTDIR as a Windows path relative to the install folder, or null. */
function underInstall(p) {
  const m = /^\$INSTDIR(?:\\(.*))?$/i.exec(p);
  if (!m) return null;
  return (m[1] ?? "").replace(/\\+$/, "");
}

/** `rel` (either separator) found under `root` ignoring case, or null. */
export function findCaseless(root, rel) {
  let cur = root;
  for (const part of rel.split(/[\\/]/).filter((x) => x !== "" && x !== ".")) {
    if (part === "..") {
      cur = path.dirname(cur);
      continue;
    }
    let entries;
    try {
      entries = fs.readdirSync(cur);
    } catch {
      return null;
    }
    const hit =
      entries.find((e) => e === part) ??
      entries.find((e) => e.toLowerCase() === part.toLowerCase());
    if (hit === undefined) return null;
    cur = path.join(cur, hit);
  }
  return cur;
}

/**
 * The stock install from an installer script: `files`, each [local file, path under the
 * install folder (backslashes)]; `folders`, the folders it makes; `supplied`, the files among
 * `files` that come from this repository (paths in it); `missing`, the sources it names that
 * neither has (paths relative to the source tree, forward slashes). Throws when this
 * repository's copy of a file is absent.
 * @param {string} script
 */
export function stockInstall(script) {
  const dir = path.dirname(script);
  const root = path.dirname(dir);
  const files = [];
  const folders = new Set();
  const supplied = [];
  const missing = [];
  let out = null;
  let skip = false;
  for (const raw of fs.readFileSync(script, "latin1").split(/\r?\n/)) {
    const line = stripComment(raw);
    if (line === "") continue;
    const w = words(line);
    const cmd = w[0].toLowerCase();
    if (cmd === "section") {
      const name = (w[1] ?? "").toLowerCase();
      skip = name === "uninstall" || name.startsWith("un.");
      out = null;
    } else if (cmd === "sectionend") {
      skip = false;
      out = null;
    } else if (skip) continue;
    else if (cmd === "setoutpath") {
      out = underInstall(w[1] ?? "");
      if (out !== null && out !== "") folders.add(out);
    } else if (cmd === "createdirectory") {
      const f = underInstall(w[1] ?? "");
      if (f !== null && f !== "") folders.add(f);
    } else if (cmd === "file" && out !== null) {
      let name = null;
      const args = w.slice(1).filter((a) => {
        const m = /^\/oname=(.+)$/i.exec(a);
        if (m) name = m[1];
        return !a.startsWith("/");
      });
      const src = args[0];
      if (src === undefined) continue;
      const base = name ?? src.split(/[\\/]/).pop();
      const rel = out === "" ? base : `${out}\\${base}`;
      const local = findCaseless(dir, src);
      if (local === null || !fs.statSync(local).isFile()) {
        const source = path.relative(root, path.resolve(dir, src.replace(/\\/g, "/")));
        const own = SUPPLIED.get(source);
        if (own === undefined) {
          missing.push(source);
          continue;
        }
        const file = path.join(REPO_ROOT, own);
        if (!fs.existsSync(file)) {
          throw new Error(`no file at ${file}, which the stock install needs for its ${rel}`);
        }
        files.push([file, rel]);
        supplied.push(own);
        continue;
      }
      files.push([local, rel]);
    }
  }
  return { files, folders: [...folders].sort(), supplied, missing };
}
