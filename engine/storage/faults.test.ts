// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Corner cases where the C library on Windows does something a simple store
// gets wrong, one test each, with the value Windows recorded
// (windows-oracle/analysis/compare-files.json).

import assert from "node:assert/strict";
import { test } from "node:test";
import { bytes, err, memoryStore, ok, read, str, write } from "./support.test.ts";

const DIR = "C:\\MUSHclient\\worlds\\plugins\\";

test("fault 1: text-mode seek('cur') after a line read is just after the line's end (Windows: 7, 8, 14)", async () => {
  const { store } = await memoryStore();
  write(store, DIR + "seek.txt", "line1\r\nline2\r\nline3\r\n");
  const f = ok(store.open(DIR + "seek.txt", "r"));
  // A C library reads ahead into its buffer; it gives the unread part back before asking the position.
  const buf = new Uint8Array(1024);
  const n = ok(store.read(f, buf));
  assert.equal(str(buf.subarray(0, n)), "line1\nline2\nline3\n");
  const used = "line1\n".length;
  assert.equal(ok(store.unread(f, n - used)), 7, "Windows: after_l1 = 7");
  assert.equal(ok(store.tell(f)), 7);
  const one = new Uint8Array(1);
  assert.equal(ok(store.read(f, one)), 1);
  assert.equal(str(one), "l", "Windows: the next read(1) is 'l' (not 'n')");
  assert.equal(ok(store.tell(f)), 8, "Windows: after_c = 8");
  const rest = new Uint8Array(5);
  assert.equal(
    str(rest.subarray(0, ok(store.read(f, rest)))),
    "ine2\n",
    "Windows: l2rest = 'ine2'",
  );
  assert.equal(ok(store.tell(f)), 14, "Windows: after_l2 = 14");
  // Giving back more than was read since the last seek is refused.
  ok(store.seek(f, 0, "cur"));
  assert.equal(err(store.unread(f, 1)).errno, 22);
  ok(store.close(f));
});

test("fault 2: writing on a handle opened for reading gives 'Bad file descriptor' 9", async () => {
  const { store } = await memoryStore();
  write(store, DIR + "plain.txt", "x");
  const f = ok(store.open(DIR + "plain.txt", "r"));
  const e = err(store.write(f, bytes("x")));
  assert.equal(e.errno, 9, "Windows: 9");
  assert.equal(e.message, "Bad file descriptor", "Windows: Bad file descriptor");
  // and reading a handle opened only for writing, the same
  const w = ok(store.open(DIR + "plain.txt", "a"));
  assert.equal(err(store.read(w, new Uint8Array(1))).errno, 9);
  ok(store.close(w));
  ok(store.close(f));
});

test("fault 3: a trailing backslash on a new file name creates the file (Windows: ok)", async () => {
  const { store } = await memoryStore();
  const f = ok(store.open(DIR + "trail.txt\\", "w"));
  ok(store.close(f));
  const s = ok(store.stat(DIR + "trail.txt"));
  assert.equal(s.kind, "file");
  assert.equal(s.size, 0, "Windows: trail.txt, size 0, in the listing");
});

test("fault 4: a folder opened with a trailing backslash gives ENOENT 2; without it EACCES 13", async () => {
  const { store } = await memoryStore();
  ok(store.mkdir(DIR + "dir_a"));
  for (const mode of ["r", "w"]) {
    const e = err(store.open(DIR + "dir_a\\", mode));
    assert.equal(e.errno, 2, `Windows: 2 for mode ${mode}`);
    assert.equal(e.message, "No such file or directory");
    assert.equal(err(store.open(DIR + "dir_a", mode)).errno, 13, `Windows: 13 for mode ${mode}`);
  }
});

test("fault 5: NUL and nul.txt are the null device and create no file (Windows: readdir('nul*') matches nothing)", async () => {
  const { store } = await memoryStore();
  for (const name of ["NUL", "nul.txt", "Nul .log", "con", "LPT1.txt"]) {
    const f = ok(store.open(DIR + name, "w"));
    assert.equal(ok(store.write(f, bytes("discarded"))), 9);
    ok(store.close(f));
    const r = ok(store.open(DIR + name, "r"));
    assert.equal(ok(store.read(r, new Uint8Array(4))), 0);
    ok(store.close(r));
  }
  const e = err(store.readdir(DIR + "nul*"));
  assert.equal(e.errno, 2, "Windows: 'File specification could not be matched'");
  // a name that only starts like a device is a file
  write(store, DIR + "nullish.txt", "x");
  assert.equal(read(store, DIR + "nullish.txt"), "x");
});

test("fault 6 (a:b.txt): an NTFS stream; the file 'a' appears empty and the stream holds the data", async () => {
  const { store } = await memoryStore();
  const f = ok(store.open(DIR + "a:b.txt", "w"));
  ok(store.write(f, bytes("in the stream")));
  ok(store.close(f));
  const list = ok(store.readdir(DIR + "*")).filter((e) => e.name === "a" || e.name.includes(":"));
  assert.deepEqual(
    list.map((e) => [e.name, e.size]),
    [["a", 0]],
    "Windows: 'a', size 0",
  );
  assert.equal(read(store, DIR + "a:b.txt"), "in the stream");
  assert.equal(read(store, DIR + "a"), "");
  assert.equal(read(store, DIR + "a::$DATA"), "");
  // removing the file removes its streams
  ok(store.remove(DIR + "a"));
  assert.equal(err(store.open(DIR + "a:b.txt", "r")).errno, 2);
});

test("fault 7: a name of 300 characters gives ENOENT 2 (Windows), not EINVAL", async () => {
  const { store } = await memoryStore();
  const e = err(store.open(DIR + "x".repeat(300) + ".txt", "w"));
  assert.equal(e.errno, 2, "Windows: 2");
  assert.equal(e.message, "No such file or directory");
  // 255 characters is a valid name; a full path of 260 or more is not (MAX_PATH)
  ok(store.close(ok(store.open("C:\\" + "y".repeat(255), "w"))));
  assert.equal(err(store.open(DIR + "z".repeat(240), "w")).errno, 2);
});

test("fault 8: readdir('*.') lists '.' and '..' and the names without a dot (Windows)", async () => {
  const { store } = await memoryStore();
  ok(store.mkdir(DIR + "scratch"));
  const d = DIR + "scratch\\";
  write(store, d + "a", "");
  write(store, d + "x.txt", "x");
  ok(store.mkdir(d + "dir_a"));
  const names = ok(store.readdir(d + "*.")).map((e) => e.name);
  assert.deepEqual(names, [".", "..", "a", "dir_a"], "Windows: ., .., a, dir_a, dir_ren");
});
