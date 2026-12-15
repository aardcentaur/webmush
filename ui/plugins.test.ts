// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The plugins list without the DOM: rows and sorting as MUSHclient's
// plugins dialog has them, "Show info", the plugin files found in an export
// of the plugins folder, which imported files are installed, the missing
// world functions in words, and installing against the stand-in (a failure's
// reason kept whole).

import assert from "node:assert/strict";
import { test } from "node:test";
import { PROTOCOL_VERSION } from "../protocol/envelope.ts";
import type { ReplyMessage } from "../protocol/requests.ts";
import { StandInItems } from "./dev/stand-in-items.ts";
import {
  changePlugin,
  coverageByOwner,
  coverageSummary,
  failureReport,
  installPlugin,
  languageName,
  loadPlugins,
  loadReportText,
  notLoadedRow,
  otherFilesNote,
  pluginFilesIn,
  pluginInfoLines,
  pluginRow,
  pluginsToInstall,
  sortPlugins,
} from "./plugins.ts";
import { RequestClient } from "./requests.ts";
import { asciiBytes } from "./text.ts";

const t = asciiBytes;

const ID = "0123456789abcdef01234567";
const PATH = "C:\\MUSHclient\\worlds\\plugins\\helper.xml";
const GOOD =
  `<plugin name="Helper" author="Someone" id="${ID}" purpose="Helps" version="1.5" ` +
  `requires="4.0" date_written="2026-12-09"><description>Does things.</description></plugin>`;

function standIn(files: Map<string, Uint8Array>) {
  const items = new StandInItems((p) => files.get(p));
  let saves = 0;
  const client: RequestClient = new RequestClient((m) => {
    const r = m.request;
    const a = r.op === "saveWorld" ? (saves++, { ok: { savedAt: 1 } }) : items.answer(r);
    const reply =
      a === null
        ? { outcome: "error", error: { code: "failed", message: "not here" } }
        : "ok" in a
          ? { outcome: "ok", result: a.ok }
          : { outcome: "error", error: a.error };
    queueMicrotask(() =>
      client.receive({
        version: PROTOCOL_VERSION,
        kind: "reply",
        id: m.id,
        op: r.op,
        ...reply,
      } as ReplyMessage),
    );
  });
  const changer = {
    requests: client,
    saveWorld: async () =>
      (await client.request<"saveWorld">({ op: "saveWorld" })).outcome === "ok",
  };
  return { client, changer, saves: () => saves };
}

test("a plugin's row has MUSHclient's columns, its version to two places, and its info in words", () => {
  const row = pluginRow(
    {
      id: ID,
      name: t("Helper"),
      enabled: false,
      language: t("lua"),
      file: t(PATH),
      header: {
        purpose: t("Helps"),
        author: t("Someone"),
        version: 1.5,
        requires: 4,
        description: t("Does."),
        save_state: false,
      },
    },
    "windows-1252",
  );
  assert.deepEqual(
    [row.name, row.purpose, row.author, row.version, row.enabled, row.file],
    ["Helper", "Helps", "Someone", "1.50", false, PATH],
  );
  const info = Object.fromEntries(pluginInfoLines(row, "windows-1252"));
  assert.equal(info["Needs MUSHclient version"], "4.00");
  assert.equal(info["Saves its state"], "No");
  assert.equal(info["Id"], ID);
  const other = { ...row, name: "alpha", versionNumber: 2, enabled: true };
  assert.deepEqual(
    sortPlugins([row, other], "name", false).map((r) => r.name),
    ["alpha", "Helper"],
  );
  assert.deepEqual(
    sortPlugins([row, other], "version", true).map((r) => r.name),
    ["alpha", "Helper"],
  );
  assert.deepEqual(
    sortPlugins([row, other], "enabled", false).map((r) => r.name),
    ["alpha", "Helper"],
  );
});

test("the plugin files in storage are the .xml files listed in the plugins folder", () => {
  const stored = (path: string) => ({
    path: t(path),
    size: 1,
    modifiedMs: 0,
    layer: "player" as const,
    state: "own" as const,
  });
  const files = [
    "worlds\\plugins\\b.xml",
    "worlds\\plugins\\A.XML",
    "worlds\\plugins\\a\\lib.lua",
    "worlds\\plugins\\x\\y.xml",
  ];
  assert.deepEqual(pluginFilesIn(files.map(stored)), [
    "worlds\\plugins\\A.XML",
    "worlds\\plugins\\b.xml",
    "worlds\\plugins\\x\\y.xml",
  ]);
});

test("an import installs its plugin files, kept ones included, and says where the rest went", () => {
  const r = {
    written: [t("C:\\M\\worlds\\plugins\\p.xml"), t("C:\\M\\worlds\\plugins\\p\\lib.lua")],
    kept: [t("C:\\M\\worlds\\plugins\\q.xml")],
    failed: [],
  };
  assert.deepEqual(pluginsToInstall(r), [
    "C:\\M\\worlds\\plugins\\p.xml",
    "C:\\M\\worlds\\plugins\\q.xml",
  ]);
  assert.match(otherFilesNote(r) ?? "", /^1 other file was put in the plugins folder/);
  assert.equal(otherFilesNote({ ...r, written: [r.written[0]!] }), null);
});

test("the missing world functions are counted and named, most called first; none, nothing shown", () => {
  // Nothing called that WebMUSH lacks: nothing to show.
  assert.equal(coverageSummary([]), null);
  const s = coverageSummary([
    { name: "Sound", calls: 1 },
    { name: "Accelerator", calls: 4 },
  ]);
  assert.match(s?.heading ?? "", /2 world functions/);
  assert.deepEqual(s?.names, ["Accelerator (4 calls)", "Sound (1 call)"]);
});

test("installing, disabling, reloading and removing a plugin, saving the world after each", async () => {
  const files = new Map([
    [PATH, t(GOOD)],
    ["C:\\MUSHclient\\worlds\\plugins\\bad.xml", t("<muclient/>")],
  ]);
  const { client, changer, saves } = standIn(files);
  const ok = await installPlugin(changer, "worlds\\plugins\\helper.xml");
  assert.ok(ok.ok && ok.saved);
  let list = await loadPlugins(client, "windows-1252");
  assert.ok("rows" in list);
  assert.deepEqual(
    list.rows.map((r) => [r.name, r.enabled, r.version]),
    [["Helper", true, "1.50"]],
  );
  assert.ok((await changePlugin(changer, ID, "disable")).ok);
  assert.ok((await changePlugin(changer, ID, "reload")).ok);
  assert.ok((await changePlugin(changer, ID, "remove")).ok);
  list = await loadPlugins(client, "windows-1252");
  assert.ok("rows" in list && list.rows.length === 0);
  assert.equal(saves(), 4);
  // A failure's reason is kept whole, every line of it, for the copy box.
  const bad = await installPlugin(changer, "worlds\\plugins\\bad.xml");
  assert.ok(!bad.ok);
  assert.match(
    bad.problem,
    /^The plugin was not loaded: there was a parsing .*bad\.xml, line 1: there is no <plugin>/,
  );
  // The loader's report, with file and line, for the copy box.
  assert.equal(
    bad.report,
    "Did not load: C:\\MUSHclient\\worlds\\plugins\\bad.xml, line 1: there is no <plugin> " +
      "element; is this a plugin file? (Cannot load)",
  );
  assert.equal(
    failureReport("bad.xml", "Installing", "why\nmore"),
    "Installing bad.xml\n\nwhy\nmore",
  );
  assert.equal(
    failureReport("bad.xml", "Installing", "why", "Did not load: x"),
    "Installing bad.xml\n\nwhy\n\nDid not load: x",
  );
  const missing = await installPlugin(changer, "worlds\\plugins\\none.xml");
  assert.ok(!missing.ok && /no plugin file/.test(missing.problem));
  assert.equal(saves(), 4);
});

test("the loader's report in words: failure, Lua error with its line, warnings; and who called what is missing", () => {
  const file = t("C:\\MUSHclient\\worlds\\plugins\\x.xml");
  const report = {
    file,
    failure: { file, line: 12, type: t("Cannot load"), message: t("Error parsing script") },
    warnings: [
      {
        file,
        line: 12,
        type: t("Script error"),
        message: t("[string \"Plugin: X\"]:3: unexpected symbol near '='"),
      },
    ],
  };
  assert.equal(
    loadReportText(report),
    "Did not load: C:\\MUSHclient\\worlds\\plugins\\x.xml, line 12: Error parsing script " +
      "(Cannot load)\nBefore that:\n  C:\\MUSHclient\\worlds\\plugins\\x.xml, line 12: " +
      "[string \"Plugin: X\"]:3: unexpected symbol near '=' (Script error)",
  );
  const row = notLoadedRow(report);
  assert.equal(row.reason, "[string \"Plugin: X\"]:3: unexpected symbol near '='");
  assert.equal(row.file, "C:\\MUSHclient\\worlds\\plugins\\x.xml");
  assert.deepEqual(
    coverageByOwner(
      [
        { owner: null, name: t(""), missing: [{ name: "A", calls: 1 }] },
        {
          owner: ID,
          name: t("Keys"),
          missing: [
            { name: "B", calls: 1 },
            { name: "C", calls: 4 },
          ],
        },
      ],
      "windows-1252",
    ),
    [
      { owner: ID, title: "Plugin “Keys”", names: ["C (4 calls)", "B (1 call)"] },
      { owner: null, title: "The world's own script", names: ["A (1 call)"] },
    ],
  );
  assert.equal(languageName("vbscript"), "VBscript");
});
