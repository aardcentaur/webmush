// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The request kinds as data, the answer window's layout, and the stop
// signal's helper.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { AnswerValue, AskRequest } from "./ask.ts";
import { ANSWER_STATUS, ANSWER_VALUE_TAG, ANSWER_WINDOW, ASK_KINDS, isAnswerValue } from "./ask.ts";
import * as s from "./schema.ts";
import { requestStop, STOP_SIGNAL } from "./stop.ts";

const b = (text: string): Uint8Array => new Uint8Array([...text].map((c) => c.charCodeAt(0)));
const table = (array: AnswerValue[], keyed: [AnswerValue, AnswerValue][] = []): AnswerValue => ({
  kind: "table",
  array,
  keyed,
});

/** Every kind of call that waits for the player, each mapped to its kind. */
const WAITING_CALLS: Record<string, keyof typeof ASK_KINDS> = {
  "message box": "msgbox",
  "input box": "inputbox",
  "edit box": "editbox",
  "list box": "listbox",
  "multiple-choice list": "multilistbox",
  "choose-one": "choose",
  "colour picker": "colour",
  "font picker": "font",
  "file picker": "file",
  "folder picker": "folder",
  "the pop-up menu of WindowMenu": "menu",
  "reading the clipboard": "clipboard",
  "picking a file from the player's computer": "localFile",
  "a list narrowed by a filter box": "filter",
  "a web request, which the page makes": "web",
};

test("the kinds are exactly the calls that wait for the player", () => {
  assert.deepEqual(Object.keys(ASK_KINDS).sort(), Object.values(WAITING_CALLS).sort());
});

const inputFields = {
  message: b("Name?"),
  title: b("MUSHclient"),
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
const choices = [
  { key: b("a"), value: b("Apple") },
  { key: 2, value: b("Pear") },
];
const filters = [{ suffix: b("txt"), description: b("Text files") }];

/** One request and one answer of each kind, as a page and an engine would write them. */
const SAMPLES: { [K in keyof typeof ASK_KINDS]: [AskRequest & { type: K }, AnswerValue] } = {
  msgbox: [
    {
      type: "msgbox",
      message: b("Sure?"),
      title: b("MUSHclient"),
      buttons: "yesno",
      icon: "question",
      defaultButton: 2,
      utf8: false,
    },
    b("no"),
  ],
  inputbox: [{ type: "inputbox", ...inputFields }, b("Bilbo")],
  editbox: [{ type: "editbox", ...inputFields }, b("line 1\r\nline 2")],
  listbox: [{ type: "listbox", message: b("Pick"), title: b("T"), choices, default: null }, 1],
  choose: [{ type: "choose", message: b("Pick"), title: b("T"), choices, default: 0 }, null],
  multilistbox: [
    {
      type: "multilistbox",
      message: b("Pick"),
      title: b("T"),
      choices,
      defaults: [0],
    },
    table([0, 1]),
  ],
  colour: [{ type: "colour", suggested: null }, 0x00ff00],
  font: [
    { type: "font", name: b("Dina"), size: 10, colour: 0 },
    table(
      [],
      [
        [b("name"), b("Dina")],
        [b("size"), 10],
        [b("bold"), false],
      ],
    ),
  ],
  file: [
    {
      type: "file",
      title: b("Open"),
      defaultName: b(""),
      defaultExtension: b("txt"),
      filters,
      save: false,
    },
    b("C:\\MUSHclient\\worlds\\a.txt"),
  ],
  folder: [{ type: "folder", title: b("Folder"), defaultName: b("") }, b("C:\\MUSHclient\\logs")],
  menu: [
    {
      type: "menu",
      surface: 3,
      x: 100,
      y: 40,
      align: { horizontal: "left", vertical: "top" },
      entries: [
        { type: "item", label: b("Look"), checked: true, disabled: false },
        { type: "separator" },
        { type: "submenu", label: b("More") },
        { type: "item", label: b("Quit"), checked: false, disabled: true },
        { type: "end" },
      ],
    },
    1,
  ],
  clipboard: [{ type: "clipboard" }, b("copied text")],
  localFile: [
    { type: "localFile", title: b("Import"), filters },
    table(
      [],
      [
        [b("name"), b("map.db")],
        [b("data"), new Uint8Array([0, 1, 2, 255])],
      ],
    ),
  ],
  filter: [
    {
      type: "filter",
      title: b("Filter"),
      filter: b("pe"),
      choices,
      noSort: false,
      shown: [1],
      round: 2,
    },
    b("pea"),
  ],
  web: [
    {
      type: "web",
      url: "https://example.org/x",
      method: "POST",
      headers: [{ name: b("content-type"), value: b("text/plain") }],
      body: b("hi"),
      timeoutMs: 60000,
      redirect: true,
    },
    {
      kind: "table",
      array: [true, 200, b("HTTP/1.1 200 OK"), { kind: "table", array: [], keyed: [] }, b("ok")],
      keyed: [],
    },
  ],
};

test("each kind's request and answer schemas accept a real request and answer", () => {
  for (const [kind, [request, answer]] of Object.entries(SAMPLES)) {
    const entry = ASK_KINDS[kind as keyof typeof ASK_KINDS];
    assert.deepEqual(s.check(entry.request, request), [], kind);
    assert.deepEqual(s.check(entry.answer, answer), [], kind);
    assert.ok(isAnswerValue(answer), kind);
    assert.match(entry.source, /\.cpp \(|browser-only|\.lua \(/, kind);
  }
});

test("an answer of the wrong form is refused", () => {
  assert.notDeepEqual(s.check(ASK_KINDS.colour.answer, b("green")), []);
  assert.notDeepEqual(s.check(ASK_KINDS.inputbox.answer, null), []);
  assert.notDeepEqual(s.check(ASK_KINDS.msgbox.answer, b("maybe")), []);
  assert.notDeepEqual(s.check(ASK_KINDS.multilistbox.answer, [0, 1]), []);
  assert.equal(isAnswerValue({ kind: "table", array: [undefined], keyed: [] }), false);
});

test("the answer window's layout: a 64-byte header and a 64 KiB window", () => {
  assert.equal(ANSWER_WINDOW.HEADER_BYTES, 64);
  assert.equal(ANSWER_WINDOW.DATA_BYTES, 65536);
  assert.equal(ANSWER_WINDOW.BYTES, ANSWER_WINDOW.HEADER_BYTES + ANSWER_WINDOW.DATA_BYTES);
  const fields = [
    ANSWER_WINDOW.SIGNAL,
    ANSWER_WINDOW.ASK,
    ANSWER_WINDOW.STATUS,
    ANSWER_WINDOW.TOTAL,
    ANSWER_WINDOW.OFFSET,
    ANSWER_WINDOW.LENGTH,
  ];
  assert.equal(new Set(fields).size, fields.length);
  for (const f of fields) assert.ok(f >= 0 && f < ANSWER_WINDOW.HEADER_BYTES / 4);
  const statuses = Object.values(ANSWER_STATUS);
  assert.equal(new Set(statuses).size, 3);
  assert.ok(
    statuses.every((v) => (v as number) !== 0),
    "0 is never a status, so a zeroed header is not an answer",
  );
  assert.equal(new Set(Object.values(ANSWER_VALUE_TAG)).size, 6);
  assert.equal(ANSWER_WINDOW.BYTES, 65600);
});

test("requestStop asks the run in progress to stop, as engine/vm-host's requestStopOn does", () => {
  assert.equal(STOP_SIGNAL.RUNNING, 0);
  assert.equal(STOP_SIGNAL.REQUEST, 1);
  assert.equal(STOP_SIGNAL.DETAIL, 2);
  assert.equal(STOP_SIGNAL.BYTES, 12);
  const i32 = new Int32Array(new SharedArrayBuffer(STOP_SIGNAL.BYTES));
  assert.equal(requestStop(i32), 0, "nothing running");
  Atomics.store(i32, STOP_SIGNAL.RUNNING, 41);
  assert.equal(requestStop(i32), 41);
  assert.equal(Atomics.load(i32, STOP_SIGNAL.REQUEST), 41);
});
