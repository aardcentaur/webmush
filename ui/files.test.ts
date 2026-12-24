// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Import and download without the DOM: the plan with the player's choices
// (nothing replaced unless ticked), the request it makes (a zip alone, or
// the files that can go in), what the import did in words, and the names
// downloads are saved under.

import assert from "node:assert/strict";
import { test } from "node:test";
import { FONT_FOLDER } from "../protocol/fonts.ts";
import type { PlannedImport } from "../protocol/requests.ts";
import {
  downloadName,
  everythingName,
  ImportPlan,
  importSummary,
  isZip,
  onlyFonts,
  sourceName,
} from "./files.ts";
import { asciiBytes } from "./text.ts";

const b = asciiBytes;
const file = (name: string, size = 3) => ({ name: b(name), data: new Uint8Array(size) });
const row = (
  source: string,
  target: string,
  status: PlannedImport["status"],
  reason: string | null = null,
): PlannedImport => ({ source: b(source), target: b(target), status, reason, size: 3 });

const picked = [file("New.mcl"), file("Old.mcl"), file("notes.txt")];
const planned = {
  files: [
    row("New.mcl", "C:\\MUSHclient\\worlds\\New.mcl", "new"),
    row("Old.mcl", "C:\\MUSHclient\\worlds\\Old.mcl", "replaces"),
    row("notes.txt", "", "refused", "name a folder for it"),
  ],
  folders: [],
};

test("the plan's rows, nothing replaced until the player ticks it", () => {
  const plan = new ImportPlan(picked, planned);
  assert.deepEqual(
    plan.rows.map((r) => [r.source, r.status, r.size]),
    [
      ["New.mcl", "new", "3 bytes"],
      ["Old.mcl", "replaces", "3 bytes"],
      ["notes.txt", "refused", "3 bytes"],
    ],
  );
  assert.equal(plan.summary, "1 new, 1 already there, 1 refused");
  assert.equal(plan.writes, 1);
  assert.equal(plan.replaces(1), false);
  plan.choose(1, true);
  plan.choose(2, true); // a refused row cannot be ticked
  plan.choose(0, true); // nor a new one
  assert.equal(plan.writes, 2);
  assert.deepEqual(
    [0, 1, 2].map((i) => plan.replaces(i)),
    [false, true, false],
  );
});

test("the import sends the files that can go in and replaces only what was ticked", () => {
  const plan = new ImportPlan(picked, planned);
  const first = plan.request();
  assert.ok(first?.op === "importFiles");
  assert.deepEqual(
    first.files.map((f) => new TextDecoder().decode(f.name)),
    ["New.mcl", "Old.mcl"],
  );
  assert.deepEqual(first.replace, []);
  plan.choose(1, true);
  const second = plan.request();
  assert.ok(second?.op === "importFiles");
  assert.deepEqual(second.replace, [b("C:\\MUSHclient\\worlds\\Old.mcl")]);
});

test("one zip goes as a zip; a plan that writes nothing makes no request", () => {
  const zip = file("backup.zip", 10);
  const plan = new ImportPlan([zip], {
    files: [
      row("backup.zip/worlds/A.mcl", "C:\\MUSHclient\\worlds\\A.mcl", "replaces"),
      row("backup.zip/worlds/B.mcl", "C:\\MUSHclient\\worlds\\B.mcl", "new"),
    ],
    folders: [b("C:\\MUSHclient\\worlds")],
  });
  assert.deepEqual(plan.folders, ["C:\\MUSHclient\\worlds"]);
  const r = plan.request();
  assert.ok(r?.op === "importZip");
  assert.equal(r.zip, zip.data);
  assert.deepEqual(r.replace, []);
  const nothing = new ImportPlan([file("Old.mcl")], {
    files: [row("Old.mcl", "C:\\MUSHclient\\worlds\\Old.mcl", "replaces")],
    folders: [],
  });
  assert.equal(nothing.request(), null);
  assert.equal(isZip("A.ZIP"), true);
  assert.equal(isZip("a.mcl"), false);
});

test("one zip planned into a folder is imported into that folder", () => {
  const zip = file("backup.zip", 10);
  const into = b("worlds\\plugins");
  const plan = new ImportPlan(
    [zip],
    {
      files: [row("backup.zip/x.lua", "C:\\MUSHclient\\worlds\\plugins\\x.lua", "new")],
      folders: [],
    },
    into,
  );
  const r = plan.request();
  assert.ok(r?.op === "importZip");
  assert.deepEqual(r.folder, into);
  // Without a folder the request names none, as before.
  const plain = new ImportPlan([zip], {
    files: [row("backup.zip/x.lua", "C:\\MUSHclient\\worlds\\plugins\\x.lua", "new")],
    folders: [],
  });
  const p = plain.request();
  assert.ok(p?.op === "importZip");
  assert.equal("folder" in p, false);
});

test("a zip among other files keeps its rows by its own name", () => {
  const plan = new ImportPlan([file("a.zip"), file("b.mcl"), file("c.txt")], {
    files: [
      row("a.zip/x.lua", "C:\\MUSHclient\\worlds\\plugins\\x.lua", "new"),
      row("b.mcl", "C:\\MUSHclient\\worlds\\b.mcl", "new"),
      row("c.txt", "", "refused", "no"),
    ],
    folders: [],
  });
  const r = plan.request();
  assert.ok(r?.op === "importFiles");
  assert.deepEqual(
    r.files.map((f) => new TextDecoder().decode(f.name)),
    ["a.zip", "b.mcl"],
  );
});

test("what the import did, in words", () => {
  assert.deepEqual(importSummary({ written: [b("a"), b("b")], kept: [b("c")], failed: [] }), {
    text: "Wrote 2 files. Kept 1 file already there, as you chose.",
    failed: [],
  });
  assert.deepEqual(
    importSummary({ written: [], kept: [], failed: [{ source: b("x.txt"), reason: "no room" }] }),
    { text: "Nothing was written. 1 file could not be imported:", failed: ["x.txt: no room"] },
  );
});

test("download names: no folders and no characters a file system refuses", () => {
  assert.equal(downloadName("worlds\\Dragon Lands.mcl"), "Dragon Lands.mcl");
  assert.equal(downloadName('a:b*c?"d<e>|.mcl'), "a_b_c__d_e__.mcl");
  assert.equal(downloadName("tab\there"), "tab_here");
  assert.equal(downloadName("..", "x.mcl"), "x.mcl");
  assert.equal(everythingName(new Date(2026, 0, 5)), "webmush-2026-01-05.zip");
});

test("font files alone go to the store's font folder", () => {
  assert.ok(onlyFonts(["Dina.fon", "x.TTF", "y.otf", "z.ttc", "v.otc", "w.fnt"]));
  assert.ok(!onlyFonts(["a.ttf", "b.xml"]) && !onlyFonts([]));
  const plan = new ImportPlan(
    [file("a.ttf")],
    {
      files: [
        {
          source: b("a.ttf"),
          target: b("C:\\Windows\\Fonts\\a.ttf"),
          status: "new",
          reason: null,
          size: 3,
        },
      ],
      folders: [],
    },
    b(FONT_FOLDER),
  );
  const r = plan.request();
  assert.ok(r !== null && r.op === "importFiles");
  assert.deepEqual(r.folder, b("C:\\Windows\\Fonts"));
});

test("files from a folder: rows by folder\\name, a zip in a folder sent as a file", () => {
  const inFolder = (folder: string, name: string) => ({ ...file(name), folder: b(folder) });
  const picked = [
    inFolder("Some_Plugin", "Some_Plugin.xml"),
    inFolder("Some_Plugin/modules", "a.lua"),
    inFolder("Some_Plugin", "extra.zip"),
    inFolder("Some_Plugin", "bad?.txt"),
  ];
  const P = "C:\\MUSHclient\\worlds\\plugins\\";
  const plan = new ImportPlan(picked, {
    files: [
      row("Some_Plugin\\Some_Plugin.xml", P + "Some_Plugin.xml", "new"),
      row("Some_Plugin\\modules\\a.lua", P + "modules\\a.lua", "new"),
      row("Some_Plugin\\extra.zip", P + "extra.zip", "new"),
      row("Some_Plugin\\bad?.txt", "", "refused", "a name Windows does not allow"),
    ],
    folders: [b(P + "modules")],
  });
  assert.equal(sourceName(picked[1]!), "Some_Plugin\\modules\\a.lua");
  assert.equal(plan.writes, 3);
  const r = plan.request();
  assert.ok(r?.op === "importFiles");
  assert.deepEqual(
    r.files.map((f) => sourceName(f)),
    ["Some_Plugin\\Some_Plugin.xml", "Some_Plugin\\modules\\a.lua", "Some_Plugin\\extra.zip"],
  );
  // one zip from a folder is a file like any other, not a zip to open
  const one = new ImportPlan([inFolder("Kit", "x.zip")], {
    files: [row("Kit\\x.zip", "C:\\MUSHclient\\Kit\\x.zip", "new")],
    folders: [],
  });
  assert.equal(one.request()?.op, "importFiles");
});
