// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The files a plugin that did not load asked for and did not get, in words,
// and that they reach the notice.

import assert from "node:assert/strict";
import { test } from "node:test";
import { missingText } from "./missing.ts";
import { noticeFromEngine } from "./notices.ts";
import { notLoadedRow } from "./plugins.ts";
import { asciiBytes as b } from "./text.ts";

const REPORT = {
  file: b("C:\\MUSHclient\\worlds\\plugins\\gizmo.xml"),
  failure: {
    file: b("C:\\MUSHclient\\worlds\\plugins\\gizmo.xml"),
    line: 0,
    type: b("Cannot load"),
    message: b("Could not find all required script routines"),
  },
  warnings: [],
  missing: {
    files: [
      {
        kind: "module" as const,
        name: b("gizmo_core"),
        folder: b("C:\\MUSHclient\\worlds\\plugins\\gizmo_lib\\"),
      },
      {
        kind: "file" as const,
        use: "open" as const,
        asked: b("gizmo_lib\\colours.txt"),
        resolved: b("C:\\MUSHclient\\gizmo_lib\\colours.txt"),
      },
      {
        kind: "file" as const,
        use: "database" as const,
        asked: b("C:\\MUSHclient\\gizmo.db"),
        resolved: b("C:\\MUSHclient\\gizmo.db"),
      },
    ],
    total: 5,
  },
};

test("each missing file in plain words: a module by name and folder, a file by its full path", () => {
  assert.equal(
    missingText(REPORT.missing),
    [
      "The module “gizmo_core”, looked for first in C:\\MUSHclient\\worlds\\plugins\\gizmo_lib\\",
      "C:\\MUSHclient\\gizmo_lib\\colours.txt (asked for as gizmo_lib\\colours.txt)",
      "C:\\MUSHclient\\gizmo.db, a database",
      "and 2 more",
    ].join("\n"),
  );
  assert.equal(missingText(undefined), null);
  assert.equal(missingText({ files: [], total: 0 }), null);
});

test("the notice and the Plugins tab's row carry them; a report without them carries none", () => {
  const notice = noticeFromEngine({ notice: "pluginNotLoaded", report: REPORT }, "windows-1252");
  assert.match(notice.missing ?? "", /^The module “gizmo_core”/);
  assert.match(notLoadedRow(REPORT).missing ?? "", /and 2 more$/);
  const { missing: _gone, ...plain } = REPORT;
  assert.equal(notLoadedRow(plain).missing, null);
  assert.equal(
    noticeFromEngine({ notice: "pluginNotLoaded", report: plain }, "windows-1252").missing,
    null,
  );
});
