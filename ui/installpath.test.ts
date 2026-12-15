// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Paths as the page lists them: inside the install folder relative to it,
// compared without regard to case; elsewhere whole. The plugins list and the
// notice about a plugin that did not load show the short form, and keep the
// full path for the engine and for the reports that quote it.

import assert from "node:assert/strict";
import { test } from "node:test";
import { insideInstall, INSTALL_FOLDER, shownPath } from "./installpath.ts";
import { installRelative } from "./client.ts";
import {
  loadReportText,
  notLoadedRow,
  pluginInfoLines,
  pluginRow,
  sortPlugins,
} from "./plugins.ts";
import { asciiBytes } from "./text.ts";
import { describeNotice } from "./words.ts";

const t = asciiBytes;

test("a path inside the install folder is shown relative to it, whatever its case", () => {
  assert.equal(INSTALL_FOLDER, "C:\\MUSHclient\\");
  assert.equal(
    shownPath("C:\\MUSHclient\\worlds\\plugins\\Some_Plugin.xml"),
    "worlds\\plugins\\Some_Plugin.xml",
  );
  assert.equal(shownPath("c:\\mushclient\\worlds\\plugins\\x.xml"), "worlds\\plugins\\x.xml");
  assert.equal(shownPath("C:/MUSHclient/worlds/x.mcl"), "worlds/x.mcl");
  // Elsewhere, already relative, a folder that only starts the same, or the folder itself: whole.
  assert.equal(shownPath("D:\\games\\x.xml"), "D:\\games\\x.xml");
  assert.equal(shownPath("worlds\\plugins\\x.xml"), "worlds\\plugins\\x.xml");
  assert.equal(shownPath("C:\\MUSHclient2\\x.xml"), "C:\\MUSHclient2\\x.xml");
  assert.equal(shownPath("C:\\MUSHclient\\"), "C:\\MUSHclient\\");
  // Another install folder, with or without its last separator.
  assert.equal(shownPath("E:\\Mush\\a.xml", "e:\\mush"), "a.xml");
  assert.equal(insideInstall("C:\\MUSHclient\\worlds\\a.mcl"), "worlds\\a.mcl");
  assert.equal(insideInstall("D:\\a.mcl"), null);
  assert.equal(installRelative("C:\\MUSHCLIENT\\worlds\\a.mcl"), "worlds\\a.mcl");
});

test("the plugins list shows a plugin's file relative to the install folder and keeps the full path", () => {
  const plugin = (name: string, file: string) =>
    pluginRow(
      {
        id: name.padEnd(24, "0"),
        name: t(name),
        enabled: true,
        language: t("lua"),
        file: t(file),
        header: {},
      },
      "windows-1252",
    );
  const a = plugin("Alpha", "C:\\MUSHclient\\worlds\\plugins\\zeta.xml");
  const b = plugin("Beta", "C:\\MUSHclient\\worlds\\plugins\\Alpha_Bits.xml");
  const c = plugin("Gamma", "D:\\elsewhere\\gamma.xml");
  assert.equal(a.shownFile, "worlds\\plugins\\zeta.xml");
  assert.equal(a.file, "C:\\MUSHclient\\worlds\\plugins\\zeta.xml");
  assert.equal(c.shownFile, "D:\\elsewhere\\gamma.xml");
  // Sorted by what the column shows.
  assert.deepEqual(
    sortPlugins([a, b, c], "file", false).map((r) => r.name),
    ["Gamma", "Beta", "Alpha"],
  );
  // "Show info" reports the full path.
  assert.equal(
    Object.fromEntries(pluginInfoLines(a, "windows-1252"))["File"],
    "C:\\MUSHclient\\worlds\\plugins\\zeta.xml",
  );
});

test("a plugin that did not load is listed short, and its notice too; the loader's lines stay whole", () => {
  const file = t("C:\\MUSHclient\\worlds\\plugins\\broken.xml");
  const report = {
    file,
    failure: { file, line: 3, message: t("bad"), type: t("Cannot load") },
    warnings: [],
  };
  const row = notLoadedRow(report);
  assert.equal(row.shownFile, "worlds\\plugins\\broken.xml");
  assert.equal(row.file, "C:\\MUSHclient\\worlds\\plugins\\broken.xml");
  assert.equal(
    loadReportText(report),
    "Did not load: C:\\MUSHclient\\worlds\\plugins\\broken.xml, line 3: bad (Cannot load)",
  );
  const words = describeNotice({ notice: "pluginNotLoaded", report }, "windows-1252");
  assert.equal(words.text, "The plugin worlds\\plugins\\broken.xml did not load: bad (line 3).");
  assert.match(words.detail ?? "", /^C:\\MUSHclient\\worlds\\plugins\\broken\.xml, line 3: bad/);
});
