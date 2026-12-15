// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Text mode, slot headers and the packed bundle format.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { BundleEntry } from "../api/storage.ts";
import { packBundle, unpackBundle } from "./bundle.ts";
import { isError } from "./errors.ts";
import { COPY, decodeHeader, encodeHeader, HEADER, newestHeader, T_FILE } from "./header.ts";
import { memoryStore, read } from "./support.test.ts";
import { decodeText, encodeText, rawLengthOfLast } from "./textmode.ts";
import { bytes, hex, str } from "./support.test.ts";

test("text mode: encode LF as CR LF; decode CR LF, keep a lone CR, stop at Ctrl-Z", () => {
  assert.equal(str(encodeText(bytes("a\nb\r\nc"))), "a\r\nb\r\r\nc");
  const into = new Uint8Array(16);
  const raw = bytes("a\r\nb\nc\r\r\nd\re\r\n");
  const d = decodeText(raw, raw.length, true, into);
  assert.equal(hex(into.subarray(0, d.written)), "610a620a630d0a640d650a");
  assert.equal(d.consumed, raw.length);
  const z = decodeText(bytes("ab\x1acd"), 5, true, into);
  assert.deepEqual([z.written, z.consumed, z.ctrlZ], [2, 2, true]);
  // a CR at the end of what was read waits for the next read unless the file ends there
  const cr = decodeText(bytes("ab\r"), 3, false, into);
  assert.deepEqual([cr.written, cr.consumed], [2, 2]);
  const crEnd = decodeText(bytes("ab\r"), 3, true, into);
  assert.deepEqual([crEnd.written, crEnd.consumed], [3, 3]);
  // giving back: LF from CR LF is two bytes
  assert.equal(rawLengthOfLast(bytes("x\r\ny\n"), 2), 2);
  assert.equal(rawLengthOfLast(bytes("x\r\ny\n"), 3), 4);
  assert.equal(rawLengthOfLast(bytes("\r\r\n"), 2), 3);
  assert.equal(rawLengthOfLast(bytes("ab"), 3), null);
});

test("headers: two copies, the newest good one wins, a torn copy is ignored", () => {
  const h = (seq: number, name: string) =>
    encodeHeader({ seq, type: T_FILE, opaque: false, uid: 7, parent: 0, ctime: 1, mtime: 2, name });
  const raw = new Uint8Array(HEADER);
  raw.set(h(1, "one"), COPY);
  raw.set(h(2, "two"), 0);
  assert.equal(newestHeader(raw)?.name, "two");
  raw[10] = raw[10]! ^ 0xff; // damage the newer copy
  assert.equal(newestHeader(raw)?.name, "one");
  assert.equal(decodeHeader(new Uint8Array(COPY)), null);
  // sequence numbers wrap
  raw.set(h(0xffffffff, "old"), COPY);
  raw.set(h(0, "new"), 0);
  assert.equal(newestHeader(raw)?.name, "new");
  const name = Array.from({ length: 256 }, (_, i) => String.fromCharCode(i)).join("");
  assert.equal(decodeHeader(h(5, name))?.name, name);
});

test("bundle: pack and unpack round trip; damage is refused", async () => {
  const entries: BundleEntry[] = [
    { path: "lua\\json.lua", kind: "file", data: bytes("return {}"), modifiedMs: 1700000000000 },
    { path: "worlds\\plugins\\images", kind: "folder", modifiedMs: 5 },
    { path: "worlds\\plugins\\caf\xe9.xml", kind: "file", data: bytes("<\x00\xff>") },
    { path: "empty.txt", kind: "file", data: new Uint8Array(0) },
  ];
  const packed = packBundle(entries);
  const back = unpackBundle(packed);
  assert.ok(!isError(back));
  assert.deepEqual(
    back.map((e) => [e.path, e.kind, e.data && str(e.data), e.modifiedMs]),
    [
      ["lua\\json.lua", "file", "return {}", 1700000000000],
      ["worlds\\plugins\\images", "folder", undefined, 5],
      ["worlds\\plugins\\caf\xe9.xml", "file", "<\x00\xff>", 0],
      ["empty.txt", "file", "", 0],
    ],
  );
  for (const at of [0, 9, 30, packed.length - 1]) {
    const bad = packed.slice();
    bad[at] = bad[at]! ^ 1;
    const r = unpackBundle(bad);
    assert.ok(isError(r) && r.errno === 5, `damage at ${at}`);
  }
  assert.ok(isError(unpackBundle(packed.subarray(0, 10))));
  assert.throws(() => packBundle([{ path: "\u0101", kind: "folder" }]));
  // and the store reads it
  const { store } = await memoryStore(back);
  assert.equal(read(store, "C:\\MUSHclient\\lua\\json.lua"), "return {}");
});

test("bundle: invalid or clashing entries are left out and reported", async () => {
  const { store } = await memoryStore([
    { path: "a<b.lua", kind: "file", data: bytes("x") },
    { path: "lua\\x.lua", kind: "file", data: bytes("1") },
    { path: "lua\\X.LUA", kind: "file", data: bytes("2") },
    { path: "lua\\x.lua\\y", kind: "file", data: bytes("3") },
    { path: "C:\\", kind: "folder" },
  ]);
  assert.equal(read(store, "lua\\x.lua"), "1");
  assert.equal(store.repairs.length, 4);
});
