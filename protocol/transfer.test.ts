// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Which byte arrays are handed over (transfer.ts). Large ones must be in a
// real message's transfer list, and small ones must not.

import assert from "node:assert/strict";
import { test } from "node:test";
import { PROTOCOL_VERSION } from "./envelope.ts";
import type { EngineToPage, PageToEngine } from "./messages.ts";
import { ANSWER_WINDOW } from "./ask.ts";
import { FILE_WINDOW } from "./thread-files.ts";
import { STOP_SIGNAL } from "./stop.ts";
import { THREAD_BLOCK } from "./thread.ts";
import { transferables } from "./transfer.ts";

const v = PROTOCOL_VERSION;

test("a sound file's bytes are handed over", () => {
  const data = new Uint8Array(44);
  const m: EngineToPage = {
    version: v,
    kind: "sound",
    sound: { op: "play", buffer: 1, file: new Uint8Array(1), data, loop: false, volume: 0, pan: 0 },
  };
  assert.deepEqual(transferables(m), [data.buffer]);
  const stop: EngineToPage = { version: v, kind: "sound", sound: { op: "stop", buffer: 0 } };
  assert.deepEqual(transferables(stop), []);
});

test("a notepad's text and a player's edit are handed over; titles and paths are copied", () => {
  const made = new Uint8Array(30);
  const added = new Uint8Array(10);
  const font = {
    name: new Uint8Array(1),
    size: 9,
    weight: 400,
    italic: false,
    underline: false,
    strikeout: false,
    charset: 0,
  };
  const properties = {
    readOnly: false,
    modified: true,
    path: new Uint8Array(4),
    textColour: 0,
    backColour: 0xffffff,
    font,
    place: { left: 0, top: 0, width: 0, height: 0 },
    asksToSave: true,
    related: true,
  };
  const m: EngineToPage = {
    version: v,
    kind: "notepad",
    changes: [
      { op: "create", id: 1, title: new Uint8Array(2), text: made, properties, front: true },
      { op: "append", id: 1, revision: 2, text: added },
      { op: "properties", id: 1, properties },
    ],
  };
  assert.deepEqual(transferables(m), [made.buffer, added.buffer]);
  const typed = new Uint8Array(3);
  const edit: PageToEngine = {
    version: v,
    kind: "notepadAction",
    action: { op: "edit", id: 1, revision: 2, start: 0, end: 0, text: typed },
  };
  assert.deepEqual(transferables(edit), [typed.buffer]);
  const save: PageToEngine = {
    version: v,
    kind: "notepadAction",
    action: { op: "save", id: 1, path: new Uint8Array(5) },
  };
  assert.deepEqual(transferables(save), []);
});

test("a font file for the output is handed over; the other answers carry nothing large", () => {
  const data = new Uint8Array(1200);
  const name = new Uint8Array([0x41]);
  const m: EngineToPage = {
    version: v,
    kind: "fontFile",
    family: name,
    bold: false,
    italic: false,
    answer: { kind: "file", path: new Uint8Array(3), data, format: "truetype" },
  };
  assert.deepEqual(transferables(m), [data.buffer]);
  const bitmap: EngineToPage = { ...m, answer: { kind: "bitmap", path: new Uint8Array(3) } };
  assert.deepEqual(transferables(bitmap), []);
  const wanted: PageToEngine = {
    version: v,
    kind: "fontWanted",
    family: name,
    bold: true,
    italic: false,
  };
  assert.deepEqual(transferables(wanted), []);
});

test("a thread's code and arguments are handed over; its shared memory never is", () => {
  const code = new Uint8Array(40);
  const args = new Uint8Array(90);
  const m: EngineToPage = {
    version: v,
    kind: "threadStart",
    id: 1,
    owner: "world",
    code,
    args,
    block: new SharedArrayBuffer(THREAD_BLOCK.BYTES),
    wake: new SharedArrayBuffer(4),
    stop: new SharedArrayBuffer(STOP_SIGNAL.BYTES),
    answer: new SharedArrayBuffer(ANSWER_WINDOW.BYTES),
    files: new SharedArrayBuffer(FILE_WINDOW.BYTES),
    joinable: true,
  };
  assert.deepEqual(transferables(m), [code.buffer, args.buffer]);
  assert.deepEqual(transferables({ version: v, kind: "threadEnd", id: 1 }), []);
});

test("pixels are handed over", () => {
  const rgba = new Uint8Array(4 * 300 * 200);
  const m: EngineToPage = {
    version: v,
    kind: "surface",
    change: { op: "pixels", surface: 1, width: 300, height: 200, rgba, hotspots: [] },
  };
  assert.deepEqual(transferables(m), [rgba.buffer]);
});

test("an exported file's bytes are handed over; a planned import's files are copied", () => {
  const data = new Uint8Array(30);
  const exported: EngineToPage = {
    version: v,
    kind: "reply",
    id: 4,
    op: "exportFile",
    outcome: "ok",
    result: { name: new Uint8Array([97]), data },
  };
  assert.deepEqual(transferables(exported), [data.buffer]);
  const plan: PageToEngine = {
    version: v,
    kind: "request",
    id: 5,
    request: { op: "planImport", files: [{ name: new Uint8Array(1), data: new Uint8Array(9) }] },
  };
  assert.deepEqual(transferables(plan), []);
});

test("a zip export and a file's bytes are handed over in an ok reply, not otherwise", () => {
  const zip = new Uint8Array(10);
  const data = new Uint8Array(20);
  const exported: EngineToPage = {
    version: v,
    kind: "reply",
    id: 1,
    op: "exportZip",
    outcome: "ok",
    result: { zip },
  };
  const read: EngineToPage = {
    version: v,
    kind: "reply",
    id: 2,
    op: "readFile",
    outcome: "ok",
    result: { data },
  };
  const failed: EngineToPage = {
    version: v,
    kind: "reply",
    id: 3,
    op: "readFile",
    outcome: "error",
    error: { code: "not-found", message: "no such file" },
  };
  assert.deepEqual(transferables(exported), [zip.buffer]);
  assert.deepEqual(transferables(read), [data.buffer]);
  assert.deepEqual(transferables(failed), []);
});

test("imported zips and files are handed over, each buffer once", () => {
  const zip = new Uint8Array(10);
  const a = new Uint8Array(5);
  const shared = new Uint8Array(64);
  const b = shared.subarray(0, 8);
  const c = shared.subarray(8, 16);
  const importZip: PageToEngine = {
    version: v,
    kind: "request",
    id: 1,
    request: { op: "importZip", folder: new Uint8Array(0), zip, replace: "all" },
  };
  const importFiles: PageToEngine = {
    version: v,
    kind: "request",
    id: 2,
    request: {
      op: "importFiles",
      folder: new Uint8Array(0),
      replace: [],
      files: [
        { name: new Uint8Array(1), data: a },
        { name: new Uint8Array(1), data: b },
        { name: new Uint8Array(1), data: c },
      ],
    },
  };
  assert.deepEqual(transferables(importZip), [zip.buffer]);
  assert.deepEqual(transferables(importFiles), [a.buffer, shared.buffer]);
});

test("small byte fields and shared memory are never handed over", () => {
  const text = new Uint8Array([104, 105]);
  const lines: EngineToPage = {
    version: v,
    kind: "lines",
    changes: [
      {
        op: "finish",
        line: {
          id: 1,
          kind: "mud",
          text,
          runs: [{ length: 2, fore: 0xc0c0c0, back: 0, flags: 0, link: null }],
          ended: true,
          time: 0,
        },
      },
    ],
  };
  assert.deepEqual(transferables(lines), []);
  const start: PageToEngine = {
    version: v,
    kind: "start",
    stopSignal: new SharedArrayBuffer(STOP_SIGNAL.BYTES),
    answerWindow: new SharedArrayBuffer(65600),
    servedFrom: "https://webmush.example/",
    found: { crossOriginIsolated: true, privateFileSystem: true, workers: true },
    page: {
      output: { width: 800, height: 600, columns: 100, rows: 35 },
      font: { family: "monospace", size: 14, charWidth: 8, lineHeight: 17 },
      focused: true,
      colourScheme: "light",
      devicePixelRatio: 1,
    },
  };
  assert.deepEqual(transferables(start), []);
  const pixelsInShared = new Uint8Array(new SharedArrayBuffer(16));
  const surface: EngineToPage = {
    version: v,
    kind: "surface",
    change: { op: "pixels", surface: 1, width: 2, height: 2, rgba: pixelsInShared, hotspots: [] },
  };
  assert.deepEqual(transferables(surface), []);
});
