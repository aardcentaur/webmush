// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Export to a zip and import from one, through the store.

import assert from "node:assert/strict";
import { test } from "node:test";
import { isError, plainReason } from "./errors.ts";
import { bytes, err, memoryStore, ok, read, str, write } from "./support.test.ts";
import {
  crc32,
  unzipEntries,
  ZIP_MAX_BYTES,
  ZIP_MAX_ENTRIES,
  zipEntries,
  zipLayout,
  zipRefusal,
  ZipTooLarge,
} from "./zip.ts";

test("crc32 is the zip one", () => {
  assert.equal(crc32(bytes("123456789")), 0xcbf43926);
  assert.equal(crc32(new Uint8Array(0)), 0);
});

test("a folder exported as a zip and imported into another store is the same", async () => {
  const { store } = await memoryStore([
    {
      path: "worlds\\plugins\\stock.xml",
      kind: "file",
      data: bytes("<s/>"),
    },
  ]);
  write(store, "worlds\\Acme.MCL", "<world/>\r\n".repeat(200));
  write(store, "worlds\\plugins\\state\\caf\xe9_state.lua", "x = 1");
  ok(store.mkdir("worlds\\empty"));
  const binary = Uint8Array.from({ length: 3000 }, (_, i) => (i * 7919) & 0xff);
  ok(store.writeFile("worlds\\map.db", binary));
  const entries = ok(await store.exportFolder("worlds"));
  assert.deepEqual(
    entries.map((e) => e.path),
    [
      "Acme.MCL",
      "empty",
      "map.db",
      "plugins",
      "plugins\\state",
      "plugins\\state\\caf\xe9_state.lua",
    ],
  );
  const zip = await zipEntries(entries);
  assert.ok(zip.length < 3000 + 2000 + 1000, "the repeated world file is deflated");
  const back = await unzipEntries(zip);
  assert.ok(!isError(back));
  const { store: other } = await memoryStore();
  const report = ok(await other.importEntries("C:\\Imported", back));
  assert.deepEqual([report.files, report.folders, report.failed.length], [3, 3, 0]);
  assert.equal(read(other, "C:\\Imported\\Acme.MCL"), "<world/>\r\n".repeat(200));
  assert.equal(read(other, "C:\\Imported\\plugins\\state\\caf\xe9_state.lua"), "x = 1");
  assert.deepEqual([...ok(other.readFile("C:\\Imported\\map.db"))], [...binary]);
  assert.equal(ok(other.stat("C:\\Imported\\empty")).kind, "folder");
  const t1 = ok(store.stat("worlds\\Acme.MCL")).modifiedMs;
  const t2 = ok(other.stat("C:\\Imported\\Acme.MCL")).modifiedMs;
  assert.ok(Math.abs(t1 - t2) <= 2000, "zip times are to two seconds");
});

test("a damaged or unsupported zip is refused", async () => {
  const zip = await zipEntries([
    {
      path: "a.txt",
      kind: "file",
      data: bytes("hello hello hello hello"),
    },
  ]);
  assert.equal(err(await unzipEntries(bytes("not a zip at all, not even close"))).errno, 5);
  const flipped = zip.slice();
  flipped[40] = flipped[40]! ^ 0xff;
  assert.ok(isError(await unzipEntries(flipped)));
  const encrypted = zip.slice();
  const cd = zip.length - 22 - 46 - 5;
  encrypted[cd + 8] = 1;
  assert.equal(err(await unzipEntries(encrypted)).errno, 22);
  const back = await unzipEntries(zip);
  assert.ok(!isError(back) && str(back[0]!.data!) === "hello hello hello hello");
});

// ---- the edges of a plain zip (no ZIP64) ----

test("a zip holds at most 65,534 entries: that many is written and read back; one more is refused before anything is built", async () => {
  const most = Array.from({ length: ZIP_MAX_ENTRIES }, (_, i) => ({
    path: `d${i}`,
    kind: "folder" as const,
  }));
  assert.equal(ZIP_MAX_ENTRIES, 65_534);
  const zip = await zipEntries(most);
  const back = ok(await unzipEntries(zip));
  assert.equal(back.length, ZIP_MAX_ENTRIES);
  // 65,535 in the count field means "see the ZIP64 record": refused, as this reader refuses it
  await assert.rejects(zipEntries([...most, { path: "one more", kind: "folder" }]), ZipTooLarge);
  const plain = zipRefusal(
    new ZipTooLarge("entries", "65535 files and folders, and a zip holds at most 65534"),
  );
  assert.ok(plain !== null);
  assert.match(
    plainReason(plain),
    /^WebMUSH could not put your files into one zip in this browser: 65535 files and folders, and a zip holds at most 65534\. Nothing has been changed\./,
  );
  assert.equal(zipRefusal(new Error("other")), null);
  assert.match(
    plainReason(zipRefusal(new RangeError("Array buffer allocation failed"))!),
    /could not hold the whole zip in memory/,
  );
});

test("4 GiB: a size or offset of 0xfffffffe fits, one more is refused; the archive's end offset never wraps", () => {
  const G = ZIP_MAX_BYTES; // 0xfffffffe
  // one entry whose stored body is the largest a size field holds
  assert.equal(zipLayout([{ nameLength: 1, stored: G - 31, raw: G }]).cdOffset, G);
  assert.throws(() => zipLayout([{ nameLength: 1, stored: G - 30, raw: G }]), ZipTooLarge);
  assert.throws(() => zipLayout([{ nameLength: 1, stored: G + 1, raw: 1 }]), ZipTooLarge);
  assert.throws(() => zipLayout([{ nameLength: 1, stored: 1, raw: G + 1 }]), ZipTooLarge);
  // the last entry starts at an offset that fits ...
  const first = G - 31 - 100; // local header 30 + name 1 + body: ends exactly at G - 100
  const ok2 = zipLayout([
    { nameLength: 1, stored: first, raw: first },
    { nameLength: 1, stored: 69, raw: 69 },
  ]);
  assert.equal(ok2.offsets[1], G - 100);
  assert.equal(ok2.cdOffset, G);
  // ... but ends past 4 GiB: the central directory's offset would wrap, so it is refused
  assert.throws(
    () =>
      zipLayout([
        { nameLength: 1, stored: first, raw: first },
        { nameLength: 1, stored: 70, raw: 70 },
      ]),
    ZipTooLarge,
  );
});
