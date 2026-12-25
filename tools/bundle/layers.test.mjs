// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { bundleTree, unpackBundle } from "../../engine/storage/bundle.ts";
import {
  addGenerated,
  extensionOf,
  largestFiles,
  layBundle,
  leadLines,
  licenseFiles,
  licenseHeading,
  missingInputs,
  noticeEntries,
  noticesFileEntries,
  noticesText,
  noticeText,
  packLaid,
  preloadedNotices,
  sourceLine,
  summaryText,
  wrap,
} from "./layers.mjs";
import { loadRules, neverReplacedProblem, sourceProblem, unfilledCredits } from "./rules.mjs";
import { packEntries } from "./pack.mjs";
import { inventedLayers, noticeLayers, put, withDina } from "./test-layers.mjs";

test("later layers replace earlier files at the same path, ignoring case", () => {
  const { root, rules } = inventedLayers();
  try {
    const laid = layBundle(rules, root);
    const shown = laid.entries.map((e) => `${e.kind === "file" ? "f" : "d"} ${e.path} ${e.layer}`);
    assert.deepEqual(
      shown,
      [
        "f COPYING.txt 1",
        "d licences 0",
        "f licences\\Stock licence.txt 0",
        "d licenses 1",
        "f licenses\\gpl3.txt 1",
        "d logs 0",
        "d lua 0",
        "f lua\\a.lua 1",
        "f lua\\b.lua 1",
        "f needed.DLL 1",
        "f readme.txt 0",
        "d sounds 1",
        "d sounds\\cache 1",
        "d worlds 0",
        "f worlds\\Game.mcl 1",
        "d worlds\\plugins 0",
        "f worlds\\plugins\\Plug.xml 1",
        "f data.bin 1",
      ].sort((a, b) => (a.slice(2) < b.slice(2) ? -1 : 1)),
    );
    const a = laid.entries.find((e) => e.path === "lua\\a.lua");
    assert.ok(a);
    assert.equal(a.size, "-- package a, longer".length);
    assert.deepEqual(
      laid.layers.map((l) => [l.offered, l.excluded, l.replaced, l.inBundle]),
      [
        [6, 2, 0, 2],
        [10, 2, 2, 8],
      ],
    );
    assert.equal(laid.layers[1].dotNames, 2);
    assert.deepEqual(laid.excludedByExtension, { ".exe": 1, ".cnt": 1, ".dll": 1 });
    assert.equal(laid.excludedByPath, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the stock install's Dina.fon is this repository's where the source lacks it, and a later layer's wins", () => {
  const { root, rules } = inventedLayers();
  try {
    withDina(root);
    const dinaOf = (laid) => {
      const entries = unpackBundle(packLaid(laid));
      assert.ok(Array.isArray(entries));
      const found = entries.filter((e) => e.path.toLowerCase() === "dina.fon");
      return found.map((e) => [e.path, Buffer.from(e.data ?? [])]);
    };
    const own = readFileSync(new URL("../../third_party/dina/Dina.fon", import.meta.url));
    const laid = layBundle(rules, root);
    assert.deepEqual(dinaOf(laid), [["Dina.fon", own]]);
    assert.match(
      summaryText(rules, laid, 1),
      /^ {2}not in that source, taken from WebMUSH's own files: third_party\/dina\/Dina\.fon$/m,
    );
    put(root, "pkg/MUSHclient/DINA.FON", "the package's font");
    const over = layBundle(rules, root);
    assert.deepEqual(dinaOf(over), [["Dina.fon", Buffer.from("the package's font")]]);
    // A source tree that has the file gives its own.
    rmSync(path.join(root, "pkg/MUSHclient/DINA.FON"));
    put(root, "stock/Dina.fon", "the source's font");
    const stock = layBundle(rules, root);
    assert.deepEqual(dinaOf(stock), [["Dina.fon", Buffer.from("the source's font")]]);
    assert.doesNotMatch(summaryText(rules, stock, 1), /not in that source/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the packed bundle reads back through the engine's reader, every byte intact", () => {
  const { root, rules } = inventedLayers();
  try {
    const laid = layBundle(rules, root);
    const packed = packLaid(laid);
    const entries = unpackBundle(packed);
    assert.ok(Array.isArray(entries), `the reader refused it: ${JSON.stringify(entries)}`);
    assert.deepEqual(
      entries.map((e) => e.path),
      laid.entries.map((e) => e.path),
    );
    const want = {
      "COPYING.txt": "copying",
      "lua\\a.lua": "-- package a, longer",
      "lua\\b.lua": "-- package b",
      "readme.txt": "stock readme",
      "worlds\\plugins\\Plug.xml": "<plugin new/>",
      "licences\\Stock licence.txt": "stock licence",
    };
    for (const [p, text] of Object.entries(want)) {
      const e = entries.find((x) => x.path === p);
      assert.ok(e);
      assert.equal(new TextDecoder().decode(e.data), text, p);
    }
    const bin = entries.find((e) => e.path === "data.bin");
    assert.ok(bin?.data);
    assert.deepEqual([...bin.data], [0, 255, 13, 10, 26]);
    const tree = bundleTree(entries, 1);
    assert.deepEqual(tree.problems, []);
    assert.equal(tree.files, laid.entries.filter((e) => e.kind === "file").length);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const LEAD =
  "FILES PRELOADED IN THIS BUILD\n=============================\n\n" +
  "Invented Edition is licensed under an invented license, version 3.\n\n" +
  "Based on an invented stock, Copyright Nobody, and an invented package,\n" +
  "Copyright 2002 Nobody Else.\n\n" +
  "WebMUSH's own source code is under the MIT license.\n\n" +
  "This program comes with no warranty. You may redistribute it under the terms of\n" +
  "an invented license, version 3, reproduced below.\n\n" +
  "Source code: https://example.org/webmush-source\n\n";
const RULE = "-".repeat(79);

test("the notices: the title, the lead, then each name between rules with its license text whole", () => {
  const { root, rules } = inventedLayers();
  try {
    const laid = layBundle(rules, root);
    assert.equal(
      noticesText(rules, laid),
      LEAD +
        `\n${RULE}\nInvented Stock 1.0\n${RULE}\n\nstock licence\n` +
        `\n\n${RULE}\nan invented package\n${RULE}\n\ngpl text\n`,
    );
    // The build's own license text (COPYING.txt here) is shown on its own, not repeated.
    assert.deepEqual(licenseFiles(laid, 1), ["COPYING.txt", "licenses\\gpl3.txt"]);
    // The facts about the build are in its report instead, each layer's
    // origin made from its input's entry in the list of outside sources.
    const sources = new Map([
      ["stock", { name: "stock", git: "https://example.org/stock.git", commit: "a".repeat(40) }],
    ]);
    const summary = summaryText(rules, laid, 1234, sources);
    assert.match(summary, /layer 2, Invented package: 10 files offered, 2 left out, 2 replacing/);
    assert.match(
      summary.replace(/\n {4}/g, " "),
      new RegExp(
        `\\n {2}origin: stock, https://example\\.org/stock\\.git, commit a{40}: laid out as ` +
          "its installer script install/mushclient\\.nsi lays out a full install\\n",
      ),
    );
    assert.equal(
      summary.match(/origin:/g)?.length,
      1,
      "a layer whose input is not listed has none",
    );
    assert.match(summary, /\n {4}COPYING\.txt\n {4}licenses\\gpl3\.txt\n/);
    assert.match(summary, /left out by extension: \.cnt 1, \.dll 1, \.exe 1/);
    assert.match(summary, /left out by path: 1/);
    assert.equal(largestFiles(laid, 1)[0].path, "lua\\a.lua");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the notices: names in the order the rows are written, rows of one name merged, each distinct text once", () => {
  const { root, rules } = noticeLayers();
  try {
    const laid = layBundle(rules, root);
    const { entries, reproduced, identical } = noticeEntries(rules, laid);
    assert.deepEqual(
      entries.map((e) => e.name),
      ["Invented Stock 1.0", "an invented package", "Zeta Work", "Shared Work", "alpha work"],
    );
    assert.equal(reproduced, 6);
    assert.equal(identical, 1);
    const shared = entries.find((e) => e.name === "Shared Work");
    assert.deepEqual(shared?.texts, ["Shared terms.\n\nLine two.", "Other shared terms."]);
    const text = noticesText(rules, laid);
    assert.ok(
      text.includes(
        `\n${RULE}\nShared Work\n${RULE}\n\nShared terms.\n\nLine two.\n\nOther shared terms.\n`,
      ),
    );
    // Windows-1252 when not UTF-8; leading spaces and indenting kept.
    assert.ok(text.includes(`\n${RULE}\nZeta Work\n${RULE}\n\nCaf\u00e9\n`));
    assert.ok(text.includes("\n\n  Alpha terms,\n    indented.\n"));
    // No line outside the title, the lead and the names is ours: every other
    // non-blank line is a line of one of the invented license files.
    const fileLines = new Set([
      "stock licence",
      "gpl text",
      "Shared terms.",
      "Line two.",
      "Other shared terms.",
      "Caf\u00e9",
      "  Alpha terms,",
      "    indented.",
    ]);
    const names = new Set(entries.map((e) => e.name));
    const body = text
      .slice(LEAD.length)
      .split("\n")
      .filter((l) => l !== "");
    for (const line of body) {
      assert.ok(line === RULE || names.has(line) || fileLines.has(line), line);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a license file with no row, or a row with no file, stops the build, naming the path", () => {
  const { root, rules } = noticeLayers();
  try {
    const laid = layBundle(rules, root);
    const noRow = { ...rules, notices: rules.notices.filter((r) => r.name !== "Zeta Work") };
    assert.throws(
      () => noticesText(noRow, laid, "rules.json"),
      /^Error: rules\.json, "notices": licenses\\zeta\.txt is a license file in the bundle with no row$/,
    );
    const noFile = {
      ...rules,
      notices: [...rules.notices, { name: "Gone", texts: ["licenses\\gone.txt"] }],
    };
    assert.throws(
      () => noticesText(noFile, laid, "rules.json"),
      /licenses\\gone\.txt is in the notices table but not in the bundle/,
    );
    const twice = {
      ...rules,
      notices: [...rules.notices, { name: "Again", texts: ["licenses\\ZETA.txt"] }],
    };
    assert.throws(
      () => noticesText(twice, laid, "rules.json"),
      /licenses\\ZETA\.txt is named by two rows/,
    );
    // The edition's own license text is shown on its own: a row naming it is refused.
    const own = {
      ...rules,
      notices: [...rules.notices, { name: "Own", texts: ["COPYING.txt"] }],
    };
    assert.throws(
      () => noticesText(own, laid, "rules.json"),
      /COPYING\.txt is in the notices table but not in the bundle/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a license file's text: UTF-8 or else Windows-1252, LF, no trailing spaces or blank ends", () => {
  assert.equal(noticeText(Buffer.from("\uFEFF\r\n  a  \r\n\r\n\tb\t\r\r\n")), "  a\n\n\tb");
  assert.equal(noticeText(new Uint8Array([0x93, 0x41, 0x94])), "\u201cA\u201d");
});

test("a named build's copyright lines must be filled in; a build without a name needs none", () => {
  const { root, rules } = inventedLayers();
  try {
    assert.deepEqual(unfilledCredits(rules, "rules.json"), []);
    rules.layers[1].copyright = "FILL IN: the package's copyright line";
    rules.layers[0].copyright = " ";
    assert.deepEqual(unfilledCredits(rules, "rules.json"), [
      "the Invented stock's copyright line has not been filled in: rules.json",
      "the Invented package's copyright line has not been filled in: rules.json",
    ]);
    delete rules.layers[0].copyright;
    assert.equal(unfilledCredits(rules, "rules.json").length, 2);
    delete rules.edition;
    assert.deepEqual(unfilledCredits(rules, "rules.json"), []);
    assert.deepEqual(leadLines(rules), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a named build's lead credits every layer with its copyright line", () => {
  const { root, rules } = inventedLayers();
  try {
    assert.deepEqual(unfilledCredits(rules, "rules.json"), []);
    assert.deepEqual(leadLines(rules), [
      "Invented Edition is licensed under an invented license, version 3.",
      "Based on an invented stock, Copyright Nobody, and an invented package, Copyright 2002 " +
        "Nobody Else.",
      "WebMUSH's own source code is under the MIT license.",
      "This program comes with no warranty. You may redistribute it under the terms of an " +
        "invented license, version 3, reproduced below.",
    ]);
    assert.equal(licenseHeading(rules), "an invented license, version 3");
    rules.edition.license = "the Invented Public License, version 3";
    assert.equal(licenseHeading(rules), "Invented Public License, version 3");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the source address: none is allowed locally and refused for a build given to others", () => {
  const { root, rules } = inventedLayers();
  try {
    assert.equal(sourceLine(rules), "Source code: https://example.org/webmush-source");
    assert.equal(sourceProblem(rules, "r.json", true), null);
    rules.edition.source = "";
    assert.equal(sourceLine(rules), null);
    assert.equal(sourceProblem(rules, "r.json", false), null);
    assert.equal(
      sourceProblem(rules, "r.json", true),
      'the Invented Edition has no source address set in r.json ("edition.source"); a build ' +
        "given to others must say where its source code is",
    );
    for (const bad of ["http://example.org/x", "example.org/x", "https://", "ftp://example.org"]) {
      rules.edition.source = bad;
      assert.match(sourceProblem(rules, "r.json", false) ?? "", /not an https:\/\/ address/, bad);
    }
    const none = { ...rules, edition: { ...rules.edition, source: "" } };
    const laid = layBundle(none, root);
    assert.ok(!noticesText(none, laid).includes("Source code"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an absent layer is named, and nothing is laid", () => {
  const { root, rules } = inventedLayers();
  try {
    rmSync(path.join(root, "pkg", "MUSHclient"), { recursive: true });
    rmSync(path.join(root, "stock", "install"), { recursive: true });
    const missing = missingInputs(rules, root);
    assert.deepEqual(missing, [
      'layer "Invented stock": no file at stock/install/mushclient.nsi',
      'layer "Invented package": no folder at pkg/MUSHclient',
    ]);
    assert.throws(() => layBundle(rules, root), /no folder at pkg\/MUSHclient/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a layer of added files alone lays them, and a missing one is named", () => {
  const { root, rules } = inventedLayers();
  try {
    put(root, "lib/src/a.lua", "-- library a");
    put(root, "lib/src/new.lua", "-- library new");
    rules.layers.splice(1, 0, {
      name: "Invented library",
      work: "an invented library",
      copyright: "Copyright Somebody",
      input: "lib",
      add: [
        { from: "src/a.lua", to: "lua\\a.lua" },
        { from: "src/new.lua", to: "lua\\extra\\new.lua" },
      ],
    });
    assert.deepEqual(missingInputs(rules, root), []);
    const laid = layBundle(rules, root);
    const layerOf = (p) => laid.entries.find((e) => e.path === p)?.layer;
    assert.equal(layerOf("lua\\a.lua"), 2);
    assert.equal(layerOf("lua\\extra"), 1);
    assert.equal(layerOf("lua\\extra\\new.lua"), 1);
    assert.deepEqual(
      laid.layers.map((l) => [l.offered, l.excluded, l.replaced, l.inBundle]),
      [
        [6, 2, 0, 2],
        [2, 0, 1, 1],
        [10, 2, 2, 8],
      ],
    );
    rmSync(path.join(root, "lib", "src", "new.lua"));
    assert.deepEqual(missingInputs(rules, root), [
      'layer "Invented library": no file at lib/src/new.lua',
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("keep: a path under a folder left out is kept, as is one whose extension is left out", () => {
  const { root, rules } = inventedLayers();
  try {
    put(root, "pkg/MUSHclient/docs/kept.txt", "kept");
    put(root, "pkg/MUSHclient/docs/other.txt", "left out with its folder");
    put(root, "pkg/MUSHclient/docs/named.txt", "left out by its own path");
    put(root, "pkg/MUSHclient/docs/deep/tool.EXE", "MZ kept");
    const layer = rules.layers[1];
    layer.exclude = [...layer.exclude, "Docs\\", "docs\\named.txt"];
    layer.keep = [...layer.keep, "DOCS\\kept.txt", "docs\\named.txt", "docs\\deep\\tool.exe"];
    const laid = layBundle(rules, root);
    const paths = laid.entries.map((e) => `${e.kind === "file" ? "f" : "d"} ${e.path}`);
    assert.deepEqual(
      paths.filter((p) => /docs/i.test(p)),
      ["d docs", "d docs\\deep", "f docs\\deep\\tool.EXE", "f docs\\kept.txt"],
    );
    assert.ok(paths.includes("f needed.DLL"));
    assert.equal(laid.layers[1].excluded, 4, "helper.dll, private\\notes.txt and two in docs");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a file where an earlier layer has a folder is refused", () => {
  const { root, rules } = inventedLayers();
  try {
    rmSync(path.join(root, "pkg", "MUSHclient", "logs"), { recursive: true, force: true });
    put(root, "pkg/MUSHclient/LOGS", "a file named like a folder");
    assert.throws(() => layBundle(rules, root), /LOGS: a folder in an earlier layer/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("extensions are compared without case", () => {
  assert.equal(extensionOf("a\\B.DLL"), ".dll");
  assert.equal(extensionOf("a.b\\noext"), "");
  assert.equal(extensionOf(".hidden"), "");
});

test("long notices lines are broken at spaces", () => {
  assert.equal(wrap("aaa bbb ccc", 7), "aaa bbb\n  ccc");
  assert.equal(wrap("short", 79), "short");
  assert.equal(wrap("aaa bbb", 3, ""), "aaa\nbbb");
});

test("neverReplaced marks files by extension and by a folder's name at any depth, never folders", () => {
  const { root, rules } = inventedLayers();
  try {
    put(root, "pkg/MUSHclient/worlds/plugins/State/x.xml", "<x/>");
    put(root, "pkg/MUSHclient/a/b/STATE/c/d.txt", "deep");
    put(root, "pkg/MUSHclient/data/Cache.DB", "db");
    put(root, "pkg/MUSHclient/statement.txt", "not a folder named state");
    put(root, "pkg/MUSHclient/state", "a file named state");
    put(root, "pkg/MUSHclient/old.db.bak", "another extension");
    put(root, "pkg/MUSHclient/nostate/e.txt", "another folder");
    const marked = { ...rules, neverReplaced: { extensions: [".db"], folders: ["state"] } };
    const laid = layBundle(marked, root);
    const kept = laid.entries
      .filter((e) => e.keep === true)
      .map((e) => e.path)
      .sort();
    assert.deepEqual(kept, [
      "a\\b\\STATE\\c\\d.txt",
      "data\\Cache.DB",
      "worlds\\plugins\\State\\x.xml",
    ]);
    assert.ok(
      laid.entries.every((e) => e.kind === "file" || !("keep" in e)),
      "no folder marked",
    );
    // the flag reaches the engine's reader, on those files only
    const read = unpackBundle(packLaid(laid));
    assert.ok(Array.isArray(read), JSON.stringify(read));
    assert.deepEqual(
      read
        .filter((e) => e.keep === true)
        .map((e) => e.path)
        .sort(),
      kept,
    );
    assert.match(
      summaryText(marked, laid, 1),
      /bundle: never replaced by a newer build's file: 3 files \(neverReplaced\)/,
    );
    // either list alone
    const byFolder = layBundle({ ...rules, neverReplaced: { folders: ["STATE"] } }, root);
    assert.deepEqual(
      byFolder.entries
        .filter((e) => e.keep)
        .map((e) => e.path)
        .sort(),
      ["a\\b\\STATE\\c\\d.txt", "worlds\\plugins\\State\\x.xml"],
    );
    const byExt = layBundle({ ...rules, neverReplaced: { extensions: [".Db"] } }, root);
    assert.deepEqual(
      byExt.entries.filter((e) => e.keep).map((e) => e.path),
      ["data\\Cache.DB"],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("without neverReplaced nothing is marked and the pack is what it was before flags", () => {
  const { root, rules } = inventedLayers();
  try {
    put(root, "pkg/MUSHclient/data/Cache.db", "db");
    put(root, "pkg/MUSHclient/worlds/plugins/state/x.xml", "<x/>");
    const laid = layBundle(rules, root);
    assert.ok(laid.entries.every((e) => !("keep" in e)));
    const packed = packLaid(laid);
    const plain = packEntries(
      laid.entries.map((e) => ({
        path: new TextEncoder().encode(e.path),
        kind: e.kind,
        data: e.kind === "file" ? readFileSync(/** @type {string} */ (e.abs)) : undefined,
        modifiedMs: e.modifiedMs,
      })),
    );
    assert.deepEqual(packed, plain);
    // every record's flags byte is 0
    const dv = new DataView(packed.buffer, packed.byteOffset);
    let p = 24;
    for (let i = 0; i < dv.getUint32(8, true); i++) {
      assert.equal(packed[p + 1], 0);
      p += 20 + dv.getUint16(p + 2, true);
    }
    assert.doesNotMatch(summaryText(rules, laid, 1), /never replaced/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a malformed neverReplaced is refused with a plain message; the stock install's is accepted", () => {
  const problem = (n) => neverReplacedProblem({ neverReplaced: n }, "rules.json");
  assert.equal(neverReplacedProblem({}, "rules.json"), null);
  assert.equal(problem({ extensions: [".db"], folders: ["state"] }), null);
  assert.equal(problem({}), null);
  assert.equal(
    problem([".db"]),
    '"neverReplaced" in rules.json must be an object with "extensions" and "folders" lists',
  );
  assert.equal(
    problem({ extension: [".db"] }),
    '"neverReplaced" in rules.json has keys it does not know: extension (only "extensions" and ' +
      '"folders")',
  );
  assert.equal(
    problem({ extensions: ".db" }),
    '"neverReplaced" in rules.json: "extensions" must be a list of extensions, each a dot and ' +
      'the ending after it (".db")',
  );
  assert.match(
    /** @type {string} */ (problem({ extensions: ["db", ".a.b", 3] })),
    /; not: "db", "\.a\.b", 3$/,
  );
  assert.match(
    /** @type {string} */ (problem({ folders: ["a\\b", "", ".."] })),
    /"folders" must be a list of folder names, each one name without a separator; not: "a\\\\b", "", "\.\."$/,
  );
  const mid = loadRules(fileURLToPath(new URL("./midgaard.json", import.meta.url)));
  assert.equal(neverReplacedProblem(mid, "midgaard.json"), null);
  assert.deepEqual(mid.neverReplaced, { extensions: [".db"], folders: ["state"] });
  const { root, rules } = inventedLayers();
  try {
    assert.throws(
      () => layBundle({ ...rules, neverReplaced: { folders: "state" } }, root),
      /"folders" must be a list of folder names/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a generated file joins the laid bundle in byte order, with new folders and no layer", () => {
  const { root, rules } = inventedLayers();
  try {
    const laid = layBundle(rules, root);
    const before = laid.layers.map((l) => l.inBundle);
    addGenerated(laid, "WORLDS\\New.mcl", new Uint8Array([1, 2, 3]), "a test file");
    addGenerated(laid, "made/deep/x.txt", new Uint8Array([4]), "another");
    const paths = laid.entries.map((e) => e.path);
    assert.ok(paths.includes("worlds\\New.mcl"), "an existing folder keeps its spelling");
    assert.ok(paths.includes("made") && paths.includes("made\\deep"));
    assert.deepEqual(
      paths,
      [...paths].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))),
    );
    assert.deepEqual(
      laid.layers.map((l) => l.inBundle),
      before,
    );
    assert.throws(() => addGenerated(laid, "worlds\\game.MCL", new Uint8Array(), "x"), /already/);
    const entries = unpackBundle(packLaid(laid));
    assert.ok(Array.isArray(entries));
    const made = entries.find((e) => e.path === "worlds\\New.mcl");
    assert.ok(made?.data);
    assert.deepEqual([...made.data], [1, 2, 3]);
    assert.equal(made.modifiedMs, 0);
    assert.match(
      summaryText(rules, laid, 1),
      /^bundle: added by the build, in no layer: worlds\\New\.mcl, 3 bytes \(a test file\)$/m,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** An invented THIRD_PARTY_NOTICES.txt in its layout, from [name, text] pairs. */
function thirdParty(entries) {
  return (
    "INVENTED NOTICES\n================\n\n" +
    entries.map(([n, t]) => `\n${RULE}\n${n}\n${RULE}\n\n${t}\n`).join("")
  );
}

test("a notices file's entries: name and normalised text each; a file not in the layout is refused", () => {
  assert.deepEqual(
    noticesFileEntries(
      thirdParty([
        ["One", "a\r\nb  \n\n"],
        ["Two", "c"],
      ]),
    ),
    [
      { name: "One", text: "a\nb" },
      { name: "Two", text: "c" },
    ],
  );
  for (const [bad, want] of /** @type {[string, RegExp][]} */ ([
    ["no entries at all\n", /has no entries/],
    ["TITLE\n=====\n\nstray words\n" + `${RULE}\nA\n${RULE}\n\nx\n`, /does not start/],
    ["T\n=\n\n" + `${RULE}\nA\n${RULE}\n\nx\n${RULE}\n`, /line 9 is a rule/],
    ["T\n=\n\n" + `${RULE}\nA\n${RULE}\nx\n`, /line 4 is a rule/],
    ["T\n=\n\n" + `${RULE}\nA\n${RULE}\n\n\n${RULE}\nB\n${RULE}\n\ny\n`, /entry A .* no text/],
  ])) {
    assert.throws(() => noticesFileEntries(bad), want);
  }
});

test("the preloaded notices after the third-party ones: texts already shown left out, order kept", () => {
  const { root, rules } = noticeLayers();
  try {
    delete rules.edition;
    rules.notices.push({ name: "an invented package", texts: ["COPYING.txt"] });
    const laid = layBundle(rules, root);
    const shown = thirdParty([
      ["Some work", "gpl text"],
      ["Another", "Shared terms.\r\n\r\nLine two.  "],
      ["Near", "stock licencE"],
      ["Copying", "copying"],
    ]);
    const r = preloadedNotices(rules, laid, shown, "rules.json");
    assert.deepEqual(r.entries, [
      { name: "Invented Stock 1.0", texts: 1, shown: 1 },
      { name: "an invented package", texts: 2, shown: 0 },
      { name: "Zeta Work", texts: 1, shown: 1 },
      { name: "Shared Work", texts: 2, shown: 1 },
      { name: "alpha work", texts: 1, shown: 1 },
    ]);
    assert.equal(
      r.text,
      [
        "FILES PRELOADED IN THIS BUILD",
        "=============================",
        "",
        "",
        RULE,
        "Invented Stock 1.0",
        RULE,
        "",
        "stock licence",
        "",
        "",
        RULE,
        "Zeta Work",
        RULE,
        "",
        "Caf\u00e9",
        "",
        "",
        RULE,
        "Shared Work",
        RULE,
        "",
        "Other shared terms.",
        "",
        "",
        RULE,
        "alpha work",
        RULE,
        "",
        "  Alpha terms,\n    indented.",
        "",
      ].join("\n"),
    );
    // With nothing in common it is the notices file itself.
    const none = preloadedNotices(rules, laid, thirdParty([["X", "unrelated"]]));
    assert.equal(none.text, noticesText(rules, laid));
    assert.throws(
      () => preloadedNotices(rules, laid, "not notices\n"),
      /not in the notices layout/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
