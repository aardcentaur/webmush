// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// Every dialog answers with the kind of value the engine expects; cancel is
// not an empty answer; the value's bytes round-trip; a large answer goes
// through the window in pieces, each after the worker's acknowledgement.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { AnswerValue, AskKind, AskMessage, AskRequest } from "../protocol/ask.ts";
import { ANSWER_WINDOW } from "../protocol/ask.ts";
import { STOP_SIGNAL } from "../protocol/stop.ts";
import { PROTOCOL_VERSION } from "../protocol/envelope.ts";
import { decodeAnswer, encodeAnswer, takePiece } from "../protocol/answer.ts";
import { AnswerWriter } from "./answer.ts";
import { PageCore } from "./core.ts";
import type { DialogResult } from "./dialogs.ts";
import {
  askerLabel,
  choiceAnswer,
  choiceOrder,
  colourAnswer,
  fontAnswer,
  localFileAnswer,
  menuAnswer,
  menuTree,
  MSGBOX_ICON_SVG,
  msgboxAnswer,
  msgboxButtons,
  msgboxRow,
  multiAnswer,
  textAnswer,
} from "./dialogs.ts";
import { FakeEnv } from "./fakes.test.ts";
import { filterChanged, filterChoice } from "./filterpicker.ts";
import { asciiBytes, byteString } from "./text.ts";

const b = asciiBytes;

// a web request is answered by the page's fetch, never a dialog
type DialogKind = Exclude<AskKind, "web">;

/** One answer per kind, as the dialog makes it. A kind missing here is a type error. */
const ANSWERS: { readonly [K in DialogKind]: readonly DialogResult[] } = {
  msgbox: msgboxButtons("yesnocancel").map(msgboxAnswer),
  inputbox: [textAnswer("Bilbo", "windows-1252"), textAnswer("", "windows-1252")],
  editbox: [textAnswer("two\nlines", "utf-8")],
  listbox: [choiceAnswer(1), choiceAnswer(null)],
  choose: [choiceAnswer(0)],
  multilistbox: [multiAnswer([2, 0, 2]), multiAnswer([])],
  colour: [colourAnswer("#ff8000")],
  font: [
    fontAnswer(
      {
        name: "Courier New",
        size: 10,
        colour: 0xc0c0c0,
        bold: true,
        italic: false,
        underline: false,
        strikeout: true,
      },
      "windows-1252",
    ),
  ],
  file: [textAnswer("worlds\\notes.txt", "windows-1252")],
  folder: [textAnswer("worlds", "windows-1252")],
  menu: [menuAnswer(2)],
  clipboard: [textAnswer("pasted", "utf-8")],
  localFile: [localFileAnswer("map.png", new Uint8Array([1, 2, 3]), "utf-8")],
  filter: [filterChoice(3), filterChanged("swo", "windows-1252")],
};

const isBytes = (v: AnswerValue): boolean => v instanceof Uint8Array;
const isTable = (v: AnswerValue): boolean =>
  typeof v === "object" && v !== null && !(v instanceof Uint8Array);
const isIndexOrNone = (v: AnswerValue): boolean => v === null || Number.isInteger(v);
const BUTTON_NAMES = ["yes", "no", "ok", "retry", "ignore", "cancel", "abort", "other"];

/** The kind of value the engine expects back from each dialog. */
const FORM: { readonly [K in DialogKind]: (v: AnswerValue) => boolean } = {
  msgbox: (v) => v instanceof Uint8Array && BUTTON_NAMES.includes(byteString(v)),
  inputbox: isBytes,
  editbox: isBytes,
  listbox: isIndexOrNone,
  choose: isIndexOrNone,
  multilistbox: isTable,
  colour: (v) => Number.isInteger(v),
  font: isTable,
  file: isBytes,
  folder: isBytes,
  menu: (v) => Number.isInteger(v),
  clipboard: isBytes,
  localFile: isTable,
  filter: (v) => Number.isInteger(v) || isBytes(v),
};

for (const kind of Object.keys(ANSWERS) as DialogKind[]) {
  test(`a ${kind} dialog answers with the kind of value the engine expects`, () => {
    const answers = ANSWERS[kind];
    assert.ok(answers.length > 0);
    for (const a of answers) {
      assert.equal(a.status, "answered");
      if (a.status !== "answered") continue;
      assert.ok(FORM[kind](a.value), `${kind} answered ${String(a.value)}`);
      assert.deepEqual(decodeAnswer(encodeAnswer(a.value)), a.value, "round trip");
    }
  });
}

test("the answers carry the values the player chose", () => {
  assert.deepEqual(
    ANSWERS.msgbox.map((a) => a.status === "answered" && a.value),
    [b("yes"), b("no"), b("cancel")],
  );
  assert.deepEqual(msgboxButtons("abortretryignore"), ["abort", "retry", "ignore"]);
  const empty = textAnswer("", "windows-1252");
  assert.ok(empty.status === "answered" && empty.value instanceof Uint8Array);
  assert.equal(empty.value.length, 0, "an empty answer is answered, with empty bytes");
  const cp = textAnswer("é", "windows-1252");
  assert.ok(cp.status === "answered");
  assert.deepEqual(cp.value, new Uint8Array([0xe9]));
  const limited = textAnswer("abcdef", "utf-8", 3);
  assert.ok(limited.status === "answered");
  assert.deepEqual(limited.value, b("abc"));
  const multi = ANSWERS.multilistbox[0];
  assert.ok(multi?.status === "answered");
  assert.deepEqual(multi.value, { kind: "table", array: [0, 2], keyed: [] });
  const colour = ANSWERS.colour[0];
  assert.ok(colour?.status === "answered");
  assert.equal(colour.value, 0x0080ff);
  const font = ANSWERS.font[0];
  assert.ok(font?.status === "answered" && typeof font.value === "object" && font.value !== null);
  assert.ok(!(font.value instanceof Uint8Array));
  const fields = Object.fromEntries(
    font.value.keyed.map(([k, v]) => [byteString(k as Uint8Array), v]),
  );
  assert.deepEqual(Object.keys(fields), [
    "name",
    "style",
    "size",
    "colour",
    "charset",
    "bold",
    "italic",
    "underline",
    "strikeout",
  ]);
  assert.deepEqual(fields["style"], b("Bold"));
  assert.equal(fields["strikeout"], true);
});

test("menus number enabled items from 1 in order, sub-menus included", () => {
  const label = (t: string) => b(t);
  const tree = menuTree(
    [
      { type: "item", label: label("First"), checked: true, disabled: false },
      { type: "item", label: label("Greyed"), checked: false, disabled: true },
      { type: "separator" },
      { type: "submenu", label: label("More") },
      { type: "item", label: label("Second"), checked: false, disabled: false },
      { type: "end" },
      { type: "item", label: label("Third"), checked: false, disabled: false },
    ],
    "windows-1252",
  );
  assert.deepEqual(tree, [
    { type: "item", label: "First", checked: true, number: 1 },
    { type: "item", label: "Greyed", checked: false, number: null },
    { type: "separator" },
    {
      type: "submenu",
      label: "More",
      children: [{ type: "item", label: "Second", checked: false, number: 2 }],
    },
    { type: "item", label: "Third", checked: false, number: 3 },
  ]);
});

test("list choices are shown sorted, and answered by their index in the request", () => {
  const choices = [
    { key: b("r"), value: b("red") },
    { key: 2, value: b("green") },
    { key: b("b"), value: b("Blue") },
  ];
  assert.deepEqual(choiceOrder(choices, "windows-1252"), [2, 1, 0]);
});

test("each dialog names who asks", () => {
  assert.equal(askerLabel({ plugin: null }, "utf-8"), "Asked by the world's script");
  assert.equal(
    askerLabel({ plugin: { id: "x", name: b("Mapper") } }, "utf-8"),
    "Asked by plugin “Mapper”",
  );
});

/** A worker reading one answer: each piece copied, acknowledged until the whole is held. */
function readAll(
  window: SharedArrayBuffer,
  ack: (ask: number, received: number) => void,
): { pieces: number; status: string; bytes: Uint8Array } {
  let pieces = 0;
  let bytes = new Uint8Array(0);
  for (;;) {
    const piece = takePiece(window);
    assert.ok(piece !== null, "the page wrote the next piece after the acknowledgement");
    pieces++;
    if (piece.status !== "answered") return { pieces, status: piece.status, bytes };
    if (bytes.length !== piece.total) bytes = new Uint8Array(piece.total);
    bytes.set(piece.bytes, piece.offset);
    const received = piece.offset + piece.bytes.length;
    if (received >= piece.total) return { pieces, status: "answered", bytes };
    assert.equal(takePiece(window), null, "nothing more is written before the acknowledgement");
    ack(piece.ask, received);
  }
}

test("a large answer goes in pieces, each written only after the worker acknowledges the last", () => {
  const window = new SharedArrayBuffer(ANSWER_WINDOW.BYTES);
  const writer = new AnswerWriter(window, () => {});
  const big = new Uint8Array(200_000).map((_, i) => i % 251);
  const encoded = encodeAnswer(big);
  assert.equal(writer.answer(9, "answered", encoded), true);
  const before = new Uint8Array(window).slice();
  assert.equal(writer.answer(9, "answered", encoded), false, "the window is not empty");
  assert.deepEqual(new Uint8Array(window), before, "the unread piece is not written over");
  writer.acknowledged(8, 1); // another ask's acknowledgement changes nothing
  const got = readAll(window, (ask, received) => writer.acknowledged(ask, received));
  assert.equal(got.pieces, Math.ceil(encoded.length / ANSWER_WINDOW.DATA_BYTES));
  assert.deepEqual(decodeAnswer(got.bytes), big);
});

test("through the page: an edit box answer of 150 KB reaches the worker in three pieces", () => {
  const env = new FakeEnv();
  const core = new PageCore(env);
  const window = new SharedArrayBuffer(ANSWER_WINDOW.BYTES);
  core.start(
    { crossOriginIsolated: true, privateFileSystem: true, workers: true },
    { stopSignal: new SharedArrayBuffer(STOP_SIGNAL.BYTES), answerWindow: window },
    {
      output: { width: 800, height: 600, columns: 100, rows: 35 },
      font: { family: "monospace", size: 14, charWidth: 8, lineHeight: 17 },
      focused: true,
      colourScheme: "dark",
      devicePixelRatio: 1,
    },
    "http://127.0.0.1/",
  );
  const request: AskRequest = {
    type: "editbox",
    message: b("Edit"),
    title: b("t"),
    default: b(""),
    font: b(""),
    fontSize: 9,
    extra: {
      boxWidth: 0,
      boxHeight: 0,
      promptWidth: 0,
      promptHeight: 0,
      replyWidth: 0,
      replyHeight: 0,
      maxLength: 0,
      readOnly: false,
      okLabel: b(""),
      cancelLabel: b(""),
      okWidth: 0,
      cancelWidth: 0,
      noDefault: false,
    },
    validate: false,
  };
  const ask: AskMessage = {
    version: PROTOCOL_VERSION,
    kind: "ask",
    id: 3,
    from: { plugin: null },
    request,
  };
  core.receive(ask);
  core.receive({ version: PROTOCOL_VERSION, kind: "paused", ask: 3 });
  const text = "x".repeat(150 * 1024);
  core.answerDialog(textAnswer(text, "windows-1252"));
  const got = readAll(window, (id, received) =>
    core.receive({ version: PROTOCOL_VERSION, kind: "askAck", ask: id, received }),
  );
  assert.equal(got.pieces, 3);
  assert.equal(byteString(decodeAnswer(got.bytes) as Uint8Array), text);
  core.receive({ version: PROTOCOL_VERSION, kind: "resumed", ask: 3, status: "answered" });
  assert.equal(core.view.paused, null);
});

test("cancel is written as a status with no value, never as an empty answer", () => {
  const window = new SharedArrayBuffer(ANSWER_WINDOW.BYTES);
  const writer = new AnswerWriter(window, () => {});
  writer.answer(4, "cancelled", encodeAnswer(b("ignored")));
  const piece = takePiece(window);
  assert.deepEqual(piece && [piece.status, piece.total, piece.bytes.length], ["cancelled", 0, 0]);
});

test("a message box's row puts the icon before the message for each of the four kinds", () => {
  for (const kind of ["information", "question", "warning", "stop"] as const) {
    assert.deepEqual(msgboxRow(kind), ["icon", "message"], kind);
    assert.match(MSGBOX_ICON_SVG[kind], /^<svg [^>]*width="32" height="32"/, kind);
  }
});

test("a request with no icon draws none and the message stands alone", () => {
  assert.deepEqual(msgboxRow(undefined), ["message"]);
});
