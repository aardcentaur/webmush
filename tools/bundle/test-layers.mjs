// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Invented layers for the bundle builder's tests: an installer's layout and
// a package folder over it, in a fresh temporary folder that stands for the
// folder of outside sources (its "stock" and "pkg" folders are the inputs).

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { shippedFonts } from "./fonts.mjs";

/** Why a test that builds a bundle is skipped, or false when the shipped fonts are here. */
export const NO_FONTS = (() => {
  try {
    shippedFonts();
    return false;
  } catch (e) {
    return e.message;
  }
})();

/**
 * Runs the tool `script` of this folder as in a repository without
 * external/ and third_party/, which is laid at `dir` as links to this one's
 * folders.
 */
export function runWithoutExternal(dir, script, args) {
  const root = fileURLToPath(new URL("../..", import.meta.url));
  mkdirSync(dir);
  for (const name of ["engine", "node_modules", "protocol", "tools", "ui"]) {
    symlinkSync(path.join(root, name), path.join(dir, name));
  }
  return spawnSync(
    process.execPath,
    [
      "--disable-warning=ExperimentalWarning",
      "--preserve-symlinks",
      "--preserve-symlinks-main",
      path.join(dir, "tools/bundle", script),
      ...args,
    ],
    { encoding: "utf8" },
  );
}

export function put(root, rel, data) {
  const full = path.join(root, ...rel.split("/"));
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, data);
}

/** Two invented layers: an installer's layout, then a package folder over it. */
export function inventedLayers() {
  const root = mkdtempSync(path.join(tmpdir(), "bundle-layers-"));
  put(
    root,
    "stock/install/mushclient.nsi",
    [
      'Section "Program" ; the main part',
      'SetOutPath "$INSTDIR"',
      'File "..\\readme.txt"',
      'File "..\\bin\\prog.exe"',
      'File "/oname=prog.cnt" "..\\bin\\contents"',
      'SetOutPath "$INSTDIR\\lua"',
      'File "..\\lua\\a.lua"',
      'File "..\\lua\\gone.lua"',
      'SetOutPath "$INSTDIR\\licences"',
      'File "..\\licences\\Stock licence.txt"',
      'CreateDirectory "$INSTDIR\\logs"',
      'SetOutPath "$INSTDIR\\worlds\\plugins"',
      'File "..\\plugins\\Plug.xml"',
      "SectionEnd",
      'Section "Uninstall"',
      'File "..\\readme.txt"',
      "SectionEnd",
      "",
    ].join("\r\n"),
  );
  put(root, "stock/readme.txt", "stock readme");
  put(root, "stock/bin/prog.exe", "MZ");
  put(root, "stock/bin/contents", "help contents");
  put(root, "stock/lua/a.lua", "-- stock a");
  put(root, "stock/licences/Stock licence.txt", "stock licence");
  put(root, "stock/plugins/Plug.xml", "<plugin/>");

  put(root, "pkg/MUSHclient/LUA/A.LUA", "-- package a, longer");
  put(root, "pkg/MUSHclient/lua/b.lua", "-- package b");
  put(root, "pkg/MUSHclient/worlds/plugins/plug.XML", "<plugin new/>");
  put(root, "pkg/MUSHclient/worlds/Game.mcl", "<muclient/>");
  put(root, "pkg/MUSHclient/helper.dll", "MZ");
  put(root, "pkg/MUSHclient/needed.DLL", "MZ kept");
  put(root, "pkg/MUSHclient/private/notes.txt", "left out by path");
  put(root, "pkg/MUSHclient/logs/.gitignore", "");
  put(root, "pkg/MUSHclient/licenses/gpl3.txt", "gpl text");
  put(root, "pkg/MUSHclient/sounds/cache/.gitignore", "");
  put(root, "pkg/MUSHclient/data.bin", new Uint8Array([0, 255, 13, 10, 26]));
  put(root, "pkg/COPYING.txt", "copying");
  /** @type {any} a rules value as a rules file holds it, which the tests change freely */
  const rules = {
    excludeExtensions: [".dll", ".exe", ".cnt"],
    edition: {
      name: "Invented Edition",
      license: "an invented license, version 3",
      licenseFile: "COPYING.txt",
      source: "https://example.org/webmush-source",
    },
    layers: [
      {
        name: "Invented stock",
        work: "an invented stock",
        copyright: "Copyright Nobody",
        input: "stock",
        installer: "install/mushclient.nsi",
      },
      {
        name: "Invented package",
        work: "an invented package",
        copyright: "Copyright 2002 Nobody Else",
        input: "pkg",
        folder: "MUSHclient",
        exclude: ["Private\\"],
        keep: ["needed.dll"],
        add: [{ from: "COPYING.txt", to: "COPYING.txt" }],
      },
    ],
    notices: [
      { name: "Invented Stock 1.0", texts: ["licences\\Stock licence.txt"] },
      { name: "an invented package", texts: ["licenses\\gpl3.txt"] },
    ],
  };
  return { root, rules };
}

/** Makes the invented installer copy a Dina.fon, which its source tree lacks. */
export function withDina(root) {
  const script = "stock/install/mushclient.nsi";
  const text = readFileSync(path.join(root, script), "utf8");
  put(root, script, text.replace('File "..\\readme.txt"', '$&\r\nFile "..\\Dina.fon"'));
}

/** Runs git in `dir` with no configuration of the user's or the system's. */
export function git(dir, args) {
  const r = spawnSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
    },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

/**
 * Makes each input folder under `root` ("stock", "pkg") a git repository
 * with everything in it committed, and writes `root/inputs.json`, a list of
 * outside sources pinning each at that commit (at an invented address).
 * Run again after changing an input, it commits the change and pins that.
 * @returns {string} the list's path
 */
export function pinInputs(root, names = ["stock", "pkg"]) {
  const sources = names.map((name) => {
    const dir = path.join(root, name);
    git(dir, ["init", "-q"]);
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "--allow-empty", "--no-gpg-sign", "-m", "inputs"]);
    const commit = git(dir, ["rev-parse", "HEAD"]);
    return { name, git: `https://example.org/${name}.git`, commit };
  });
  const list = path.join(root, "inputs.json");
  writeFileSync(list, JSON.stringify({ sources }));
  return list;
}

/**
 * The invented layers with more license files, for the notices: one text
 * twice under a name (the same after line endings and trailing spaces are
 * normalised), a second, different text under that name in a later row of
 * the same name, a file in Windows-1252, and names in an order that is not
 * A to Z.
 */
export function noticeLayers() {
  const { root, rules } = inventedLayers();
  put(
    root,
    "pkg/MUSHclient/licenses/Shared.txt",
    "\r\n\r\nShared terms.  \r\n\r\nLine two.\t\r\n\r\n",
  );
  put(root, "pkg/MUSHclient/licenses/Shared copy.txt", "Shared terms.\n\nLine two.\n");
  put(root, "pkg/MUSHclient/licenses/Shared other.txt", "Other shared terms.\n");
  put(root, "pkg/MUSHclient/licenses/zeta.txt", new Uint8Array([...Buffer.from("Caf"), 0xe9, 10]));
  put(root, "pkg/MUSHclient/licenses/alpha.txt", "  Alpha terms,\n    indented.\n");
  rules.notices.push(
    { name: "Zeta Work", texts: ["licenses\\zeta.txt"] },
    { name: "Shared Work", texts: ["licenses\\Shared.txt", "licenses\\Shared copy.txt"] },
    { name: "alpha work", texts: ["licenses\\alpha.txt"] },
    { name: "Shared Work", texts: ["licenses\\Shared other.txt"] },
  );
  return { root, rules };
}
