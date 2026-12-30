// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// What the page says about storage: sizes in units a player reads, the
// notices for storage running low and full, asking the browser to keep the
// data and each of its answers, and the storage part of the panel.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  fileCounts,
  fileCountText,
  formatBytes,
  persistenceNotice,
  spaceNotice,
  storageLine,
  usageSummary,
} from "./space.ts";

const MB = 1024 * 1024;

test("sizes are given in bytes, KB, MB or GB", () => {
  assert.equal(formatBytes(0), "0 bytes");
  assert.equal(formatBytes(1), "1 byte");
  assert.equal(formatBytes(1023), "1023 bytes");
  assert.equal(formatBytes(1536), "1.5 KB");
  assert.equal(formatBytes(50 * MB), "50 MB");
  assert.equal(formatBytes(2.5 * MB), "2.5 MB");
  assert.equal(formatBytes(1024 * MB), "1.0 GB");
  assert.equal(formatBytes(-1), "an unknown amount");
});

test("no notice at ok; a warning at low and a stronger one at full, with used and quota", () => {
  assert.equal(spaceNotice(null), null);
  assert.equal(spaceNotice({ level: "ok", used: 1, quota: 2 }), null);
  const low = spaceNotice({ level: "low", used: 50 * MB, quota: 60 * MB });
  assert.equal(low?.tone, "warning");
  assert.match(low?.text ?? "", /getting full \(50 MB of 60 MB used\)/);
  const full = spaceNotice({ level: "full", used: 60 * MB, quota: 60 * MB });
  assert.equal(full?.tone, "problem");
  assert.match(full?.text ?? "", /is full \(60 MB of 60 MB used\)\. Saving is failing now/);
  const noQuota = spaceNotice({ level: "full", used: 3 * MB, quota: null });
  assert.match(noQuota?.text ?? "", /\(3.0 MB used\)/);
  assert.equal(low?.download, true);
  assert.equal(full?.download, true);
});

test("storage that has stopped answering: a problem that says to reload, with no download offered", () => {
  const stopped = spaceNotice({ level: "stopped", used: 0, quota: null });
  assert.equal(stopped?.tone, "problem");
  assert.equal(stopped?.download, false);
  assert.match(
    stopped?.text ?? "",
    /stopped answering.*reload this page.*Nothing already saved is lost/,
  );
});

test("asking the browser: the question, then each answer and what it means", () => {
  const ask = persistenceNotice({ state: "ask" });
  assert.deepEqual(ask.actions, ["ask", "dismiss"]);
  assert.deepEqual(persistenceNotice({ state: "asking" }).actions, []);
  const granted = persistenceNotice({ state: "granted" });
  assert.equal(
    granted.text,
    "This browser will keep your client configuration. It stays until you clear this site's " +
      "data yourself.",
  );
  const unavailable = persistenceNotice({ state: "unavailable" });
  assert.equal(unavailable.text, "This browser can't be asked to keep your client configuration.");
  assert.deepEqual(unavailable.actions, ["dismiss"]);
  const failed = persistenceNotice({ state: "failed", detail: "blocked" });
  assert.equal(failed.tone, "warning");
  assert.equal(
    failed.text,
    "Couldn't ask the browser to keep your client configuration (blocked).",
  );
  assert.deepEqual(failed.actions, ["dismiss"]);
});

test("the panel's storage line says the size and the quota, and only a browser that may not keep it", () => {
  const base = { used: 2 * MB, quota: 1024 * MB, persistent: true };
  assert.equal(
    usageSummary({ ...base, evictionProtected: true }),
    "Your worlds and files use 2.0 MB of the 1.0 GB this browser allows this site.",
  );
  assert.match(
    usageSummary({ ...base, evictionProtected: false }),
    /does not guarantee it will keep your configuration files\. You should download a backup regularly\./,
  );
  assert.match(usageSummary({ ...base, quota: null, evictionProtected: null }), /not known/);
  assert.match(
    usageSummary({ ...base, persistent: false, evictionProtected: null }),
    /^Nothing is saved/,
  );
});

test("the files a browser that limits open files lets WebMUSH keep, in words; nothing when no limit is known", () => {
  const base = { used: 2 * MB, quota: 1024 * MB, persistent: true, evictionProtected: true };
  const counts = { ownFiles: 37, fileBudget: 221, handleLimit: 253 };
  assert.equal(
    fileCountText(fileCounts(counts)),
    "Your files: 37 of about 221 files and folders. This browser lets a site keep only so many " +
      "files, so new ones past about 221 are refused.",
  );
  assert.match(usageSummary({ ...base, ...counts }), /this site\. Your files: 37 of about 221/);
  // no limit known, or an engine that does not say: nothing new
  const none = { ownFiles: 37, fileBudget: null, handleLimit: null };
  assert.equal(fileCountText(fileCounts(none)), null);
  assert.equal(usageSummary({ ...base, ...none }), usageSummary(base));
  assert.equal(fileCounts({}), null, "an engine that does not give the figures");
});

test("the storage line the Options page and the file browser share: the figures, or why not", () => {
  const u = { used: 2 * MB, quota: 1024 * MB, persistent: true, evictionProtected: true };
  assert.equal(storageLine({ ok: u }), usageSummary(u));
  assert.equal(
    storageLine({ problem: "no world is open" }),
    "How much storage is used is not known: no world is open.",
  );
});
