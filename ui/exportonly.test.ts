// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { test } from "node:test";
import { PROTOCOL_VERSION } from "../protocol/envelope.ts";
import type { ReplyMessage, RequestMessage } from "../protocol/requests.ts";
import {
  copyName,
  DOWNLOAD_BUTTON,
  downloadButton,
  EXPORT_ONLY_HEADING,
  ExportOnlyFlow,
  exportOnlyHeading,
  exportOnlyMessage,
  stepText,
} from "./exportonly.ts";
import { RequestClient } from "./requests.ts";
import { asciiBytes } from "./text.ts";

type Answer = (m: RequestMessage) => ReplyMessage;

/** A flow whose requests are answered by `answers`, in order; what was asked and downloaded is kept. */
function rig(answers: Answer[]) {
  const asked: RequestMessage[] = [];
  const downloads: Array<[string, number]> = [];
  let changes = 0;
  const client: RequestClient = new RequestClient((m) => {
    asked.push(m);
    const next = answers.shift();
    assert.ok(next !== undefined, `no answer for ${m.request.op}`);
    queueMicrotask(() => client.receive(next(m)));
  });
  const flow = new ExportOnlyFlow({
    files: 300,
    folders: 12,
    requests: client,
    download: (name, zip) => downloads.push([name, zip.length]),
    changed: () => changes++,
    now: () => new Date(2026, 11, 10, 14, 5, 9),
  });
  return { flow, asked, downloads, changes: () => changes };
}

const exported =
  (
    files: number,
    left: string[],
    extra: { streams?: string[]; marks?: number; unsure?: string[] } = {},
  ): Answer =>
  (m) => ({
    version: PROTOCOL_VERSION,
    kind: "reply",
    id: m.id,
    op: "exportEverything",
    outcome: "ok",
    result: {
      zip: new Uint8Array(22),
      files,
      notExported: left.map((p) => ({ path: asciiBytes(p), reason: "it could not be opened" })),
      notLatest: (extra.unsure ?? []).map((p) => ({ path: asciiBytes(p), reason: "no handle" })),
      notCarried: (extra.streams ?? []).map((p) => ({ path: asciiBytes(p), reason: "a stream" })),
      marks: extra.marks ?? 0,
    },
  });

const failed =
  (message: string): Answer =>
  (m) => ({
    version: PROTOCOL_VERSION,
    kind: "reply",
    id: m.id,
    op: "exportEverything",
    outcome: "error",
    error: { code: "failed", message, detail: "the browser said no" },
  });

test("the one message: what happened, nothing lost, the counts the player knows, what to do, and the last resort", () => {
  assert.equal(EXPORT_ONLY_HEADING, "WebMUSH could not open all of its files just now");
  const m = exportOnlyMessage(1300, 1);
  assert.equal(
    m,
    "WebMUSH could not open all of its files in this browser just now, so it has not opened " +
      "your world. Nothing has been changed or lost: WebMUSH holds 1,300 files and 1 folder of " +
      "yours here. This happens when another tab or window of this site is open, or a page has " +
      "only just been reloaded, or, rarely, when WebMUSH holds more files than this browser lets " +
      "a site have open at once. Close the other tabs and windows of this site, then reload this " +
      "page. Meanwhile, “Download everything” saves a copy of all your files as one zip. If this " +
      "keeps happening with no other tab open, bring that copy into another browser (open " +
      "WebMUSH there and import the zip); once it is safe there, you can remove this browser's " +
      "stored data for this site in the browser's own settings (in Safari on a Mac: Settings, " +
      "Privacy, Manage Website Data), after which WebMUSH starts empty here.",
  );
  assert.ok(m.includes(DOWNLOAD_BUTTON));
  assert.ok(!/start again|empty storage|delete all/i.test(m));
});

test("an error reading the files has a heading and a message of its own, which say what can still be downloaded", () => {
  assert.equal(exportOnlyHeading(), EXPORT_ONLY_HEADING);
  assert.equal(exportOnlyHeading(true), "WebMUSH could not read all of your files");
  assert.equal(
    exportOnlyMessage(12, 3, true),
    "WebMUSH encountered an error reading your files, so it has not opened your world. You can " +
      "download the files it can still read: databases, logs and large files.",
  );
  assert.equal(exportOnlyMessage(12, 3, false), exportOnlyMessage(12, 3));
  // not everything can be downloaded then, and the button does not say so
  assert.equal(downloadButton(true), "Download Files");
  assert.equal(downloadButton(), DOWNLOAD_BUTTON);
});

test("a download where every file was read through a handle is called complete, with what a zip cannot hold", async () => {
  const r = rig([exported(300, [], { streams: ["worlds\\a.txt:s"], marks: 2 })]);
  await r.flow.downloadEverything();
  assert.deepEqual(r.downloads, [["webmush-copy-2026-12-10-140509.zip", 22]]);
  assert.deepEqual(
    r.asked.map((m) => m.request),
    [{ op: "exportEverything" }],
  );
  assert.equal(
    stepText(r.flow.step),
    "Downloaded 300 files as webmush-copy-2026-12-10-140509.zip (22 bytes). Every one of your " +
      "files is in it. It does not hold your deletions of 2 preloaded files or folders (a zip " +
      "cannot hold a deletion): where it is imported into WebMUSH in another browser, those " +
      "would be back. 1 file is not in it, because a zip cannot hold a file's second stream: " +
      "worlds\\a.txt:s.",
  );
});

test("a file read without a handle is named after the download, and the copy is never called complete", async () => {
  const r = rig([exported(300, [], { unsure: ["worlds\\x.mcl", "logs\\y.txt"] })]);
  await r.flow.downloadEverything();
  const said = stepText(r.flow.step)!;
  assert.ok(!said.includes("Every one"));
  assert.match(
    said,
    /2 files in it were read without a handle \(the browser would not open them just now\), so they may not hold the latest changes: worlds\\x\.mcl; logs\\y\.txt\./,
  );
  assert.match(said, /For a copy WebMUSH can be sure of, close the other tabs/);
  assert.ok(r.flow.step.step === "exported" && r.flow.step.notLatest.length === 2);
});

test("a file left out is named with why; the download still saves the rest", async () => {
  const r = rig([exported(299, ["worlds\\far.mcl"], { unsure: ["a.txt"] })]);
  await r.flow.downloadEverything();
  assert.equal(r.downloads.length, 1);
  const said = stepText(r.flow.step)!;
  assert.match(said, /^Downloaded 299 files as /);
  assert.match(
    said,
    /One file in it was read without a handle .* may not hold the latest changes: a\.txt\./,
  );
  assert.match(
    said,
    /One file could not be read and is not in the zip: worlds\\far\.mcl \(it could not be opened\)\./,
  );
  assert.ok(!said.includes("Every one"));
});

test("a download that failed says so with the engine's sentence; the action stays offered", async () => {
  const r = rig([failed("The zip would be too large."), exported(300, [])]);
  await r.flow.downloadEverything();
  assert.equal(
    stepText(r.flow.step),
    "Your files could not be downloaded: The zip would be too large.",
  );
  assert.ok(!r.flow.busy);
  assert.equal(r.downloads.length, 0);
  await r.flow.downloadEverything();
  assert.equal(r.downloads.length, 1);
});

test("one download at a time; every change is told", async () => {
  const r = rig([exported(300, [])]);
  const first = r.flow.downloadEverything();
  assert.ok(r.flow.busy);
  await r.flow.downloadEverything();
  await first;
  assert.equal(r.asked.length, 1);
  assert.equal(r.changes(), 2);
  assert.equal(stepText({ step: "start" }), null);
  assert.equal(stepText({ step: "exporting" }), "Reading your files and putting them in a zip…");
});

test("the copy's name carries the date and the time", () => {
  assert.equal(copyName(new Date(2026, 0, 2, 3, 4, 5)), "webmush-copy-2026-01-02-030405.zip");
});
