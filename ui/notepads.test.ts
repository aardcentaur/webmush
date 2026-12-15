// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The page's notepads without a browser: what the engine sends becomes text
// and work for a text box; what the player types becomes edits in bytes,
// with line breaks as CR LF, sent once a frame and before any change from
// the engine; appends while the player types; an edit lost to a replacement;
// text that is not valid UTF-8; closing and saving; which notepad is in front.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Encoding } from "../protocol/envelope.ts";
import type { PageToEngine } from "../protocol/messages.ts";
import type { NotepadAction, NotepadChange, NotepadProperties } from "../protocol/notepads.ts";
import type { NotepadEvent } from "./notepads.ts";
import { boxText, byteLength, Notepads, textIndex } from "./notepads.ts";

const b = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0));
const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);
const latin = (u: Uint8Array): string => String.fromCharCode(...u);

const PROPS: NotepadProperties = {
  readOnly: false,
  modified: true,
  path: null,
  textColour: 0,
  backColour: 0xffffff,
  font: {
    name: b("FixedSys"),
    size: 9,
    weight: 400,
    italic: false,
    underline: false,
    strikeout: false,
    charset: 0,
  },
  place: { left: 0, top: 0, width: 0, height: 0 },
  asksToSave: true,
  related: true,
};

function page(encoding: Encoding = "windows-1252") {
  const sent: NotepadAction[] = [];
  const frames: (() => void)[] = [];
  const events: NotepadEvent[] = [];
  const pads = new Notepads({
    post: (m: PageToEngine) => {
      if (m.kind === "notepadAction") sent.push(m.action);
    },
    encoding: () => encoding,
    frame: (run) => frames.push(run),
  });
  pads.listen((e) => events.push(e));
  const boxes = new Map<number, { value: string }>();
  return {
    pads,
    sent,
    events,
    /** Runs the next frame: the pending sends. */
    frame() {
      const due = frames.splice(0);
      for (const f of due) f();
    },
    engine(...changes: NotepadChange[]) {
      pads.receive(changes);
    },
    /** A text box for a notepad, drawn now. */
    box(id: number) {
      let box = boxes.get(id);
      if (box === undefined) {
        const made = { value: "" };
        box = made;
        boxes.set(id, made);
        pads.attach(id, () => made.value);
      }
      const work = pads.takeWork(id);
      if (work?.kind === "set") box.value = work.value;
      else if (work?.kind === "append") box.value += work.text;
      return box;
    },
    /** The player makes the box hold `value`. */
    type(id: number, value: string) {
      const box = boxes.get(id);
      assert.ok(box);
      box.value = value;
      pads.typed(id);
    },
  };
}

const create = (id: number, text: Uint8Array, front = true): NotepadChange => ({
  op: "create",
  id,
  title: b(`Pad ${id}`),
  text,
  properties: PROPS,
  front,
});

test("line endings: the box shows one LF for each; positions map back to the text as written", () => {
  assert.equal(boxText("a\r\nb\nc\rd"), "a\nb\nc\nd");
  const text = "a\r\nb\nc\rd";
  assert.deepEqual(
    [0, 1, 2, 3, 4, 5, 6, 7].map((n) => textIndex(text, n)),
    [0, 1, 3, 4, 5, 6, 7, 8],
  );
  assert.equal(byteLength("aé€😀", "utf-8"), 1 + 2 + 3 + 4);
  assert.equal(byteLength("aé€😀", "windows-1252"), 4);
});

test("made, appended and replaced: the box is set, appended to, set again with the caret at the end", () => {
  const p = page();
  p.engine(create(1, b("one\r\ntwo")));
  assert.deepEqual(p.pads.takeWork(1), { kind: "set", value: "one\ntwo", caret: "start" });
  p.engine({ op: "append", id: 1, revision: 2, text: b("\r") });
  p.engine({ op: "append", id: 1, revision: 3, text: b("\nthree") });
  // A CR at the end and an LF arriving next are one line break.
  assert.deepEqual(p.pads.takeWork(1), { kind: "append", text: "\nthree" });
  assert.equal(p.pads.pad(1)?.text, "one\r\ntwo\r\nthree");
  p.engine({ op: "replace", id: 1, revision: 4, text: b("new") });
  assert.deepEqual(p.pads.takeWork(1), { kind: "set", value: "new", caret: "end" });
  assert.equal(p.pads.takeWork(1), null);
});

test("typing is sent once a frame, as bytes changed, with a typed line break as CR LF", () => {
  const p = page();
  p.engine(create(1, b("ab\r\ncd")));
  const box = p.box(1);
  assert.equal(box.value, "ab\ncd");
  p.type(1, "ab\nXcd");
  p.type(1, "ab\nXYcd");
  assert.equal(p.sent.length, 0, "nothing before the frame");
  p.frame();
  assert.equal(p.sent.length, 1);
  const e = p.sent[0];
  assert.ok(e?.op === "edit");
  assert.deepEqual([e.start, e.end, latin(e.text), e.revision], [4, 4, "XY", 1]);
  // Enter in the middle of a line.
  p.type(1, "a\nb\nXYcd");
  p.frame();
  const enter = p.sent[1];
  assert.ok(enter?.op === "edit");
  assert.deepEqual([enter.start, enter.end, latin(enter.text)], [1, 1, "\r\n"]);
  assert.equal(p.pads.pad(1)?.text, "a\r\nb\r\nXYcd");
  // Deleting a line break deletes its CR LF.
  p.type(1, "a\nbXYcd");
  p.frame();
  const join = p.sent[2];
  assert.ok(join?.op === "edit");
  assert.deepEqual([join.start, join.end, latin(join.text)], [4, 6, ""]);
  assert.equal(p.pads.pad(1)?.look.modified, true);
});

test("UTF-8: offsets in bytes; text that is not valid UTF-8 is sent whole on the next edit", () => {
  const p = page("utf-8");
  p.engine(create(1, utf8("é€x")));
  p.box(1);
  p.type(1, "é€yx");
  p.frame();
  const e = p.sent[0];
  assert.ok(e?.op === "edit");
  assert.deepEqual([e.start, e.end, latin(e.text)], [5, 5, "y"]);
  p.engine(create(2, Uint8Array.of(0x61, 0xff, 0x62)));
  const box = p.box(2);
  assert.equal(box.value, "a\ufffdb");
  p.type(2, "a\ufffdbc");
  p.frame();
  const whole = p.sent[1];
  assert.ok(whole?.op === "edit");
  assert.deepEqual([whole.start, whole.end], [0, 3]);
  assert.deepEqual([...whole.text], [...utf8("a\ufffdbc")]);
  // Exact again after that: the next edit is a small one.
  p.type(2, "a\ufffdbcd");
  p.frame();
  const next = p.sent[2];
  assert.ok(next?.op === "edit");
  assert.deepEqual([next.start, next.end, latin(next.text)], [6, 6, "d"]);
});

test("appends while the player types: the typing is sent first, on the revision it was typed on", () => {
  const p = page();
  p.engine(create(1, b("abc")));
  p.box(1);
  // The engine's append arrives before the frame in which the typing would go.
  p.type(1, "aXbc");
  p.engine({ op: "append", id: 1, revision: 2, text: b("DEF") });
  const e = p.sent[0];
  assert.ok(e?.op === "edit");
  assert.deepEqual([e.start, e.end, latin(e.text), e.revision], [1, 1, "X", 1]);
  // Typed again before the append is drawn: positions within what the box has.
  p.type(1, "aXbcZ");
  p.frame();
  const z = p.sent[1];
  assert.ok(z?.op === "edit");
  assert.deepEqual([z.start, z.end, latin(z.text), z.revision], [4, 4, "Z", 2]);
  // The engine put Z before DEF too (an append never moves what is before it).
  assert.equal(p.pads.pad(1)?.text, "aXbcZDEF");
  const box = p.box(1);
  assert.equal(box.value, "aXbcZDEF");
});

test("typing that a replacement will overwrite is dropped, as the engine drops it", () => {
  const p = page();
  p.engine(create(1, b("old")));
  p.box(1);
  p.engine({ op: "replace", id: 1, revision: 2, text: b("new") });
  p.type(1, "oldX");
  p.frame();
  assert.equal(p.sent.length, 0);
  assert.equal(p.box(1).value, "new");
});

test("closing: asked only with unsaved changes, text, and a method that asks; typing sent first", () => {
  const p = page();
  p.engine(create(1, b("text")));
  assert.deepEqual(p.pads.closeStep(1), { kind: "ask", name: "Pad1" });
  p.engine({ op: "properties", id: 1, properties: { ...PROPS, asksToSave: false } });
  assert.deepEqual(p.pads.closeStep(1), { kind: "close" });
  p.engine({ op: "properties", id: 1, properties: { ...PROPS, modified: false } });
  assert.deepEqual(p.pads.closeStep(1), { kind: "close" });
  p.engine(create(2, b("")));
  assert.deepEqual(p.pads.closeStep(2), { kind: "close" }, "nothing in it");
  p.engine({
    op: "properties",
    id: 1,
    properties: { ...PROPS, path: b("C:\\MUSHclient\\notes.txt") },
  });
  assert.deepEqual(p.pads.closeStep(1), { kind: "ask", name: "notes.txt" });
  p.box(1);
  p.type(1, "text!");
  p.pads.close(1, "C:\\MUSHclient\\notes.txt");
  assert.deepEqual(
    p.sent.map((a) => a.op),
    ["edit", "close"],
  );
  const close = p.sent[1];
  assert.ok(close?.op === "close");
  assert.equal(latin(close.save ?? new Uint8Array()), "C:\\MUSHclient\\notes.txt");
  p.pads.save(2, "two.txt");
  const save = p.sent[2];
  assert.ok(save?.op === "save");
  assert.equal(latin(save.path), "two.txt");
});

test("which notepad is in front: the first always; a new one only when the engine says; a closed one's neighbour", () => {
  const p = page();
  p.engine(create(1, b("a"), false));
  assert.equal(p.pads.front, 1);
  p.engine(create(2, b("b"), false));
  assert.equal(p.pads.front, 1);
  p.engine(create(3, b("c"), true));
  assert.equal(p.pads.front, 3);
  p.engine({ op: "activate", id: 2, focus: true });
  assert.deepEqual(p.events.filter((e) => e.kind === "front").at(-1), {
    kind: "front",
    id: 2,
    focus: true,
  });
  p.engine({ op: "close", id: 2 });
  assert.equal(p.pads.front, 3, "the one after it");
  p.engine({ op: "close", id: 3 });
  assert.equal(p.pads.front, 1, "the one before it");
  p.engine({ op: "close", id: 1 });
  assert.equal(p.pads.front, null);
  assert.deepEqual(p.pads.pads, []);
  p.pads.choose(9);
  assert.equal(p.pads.front, null);
});

test("a save's outcome is kept for the presentation", () => {
  const p = page();
  p.engine(create(1, b("x")));
  p.engine({
    op: "saved",
    id: 1,
    path: null,
    problem: "The browser's storage for this site is full.",
  });
  assert.deepEqual(p.pads.pad(1)?.saved, {
    path: null,
    problem: "The browser's storage for this site is full.",
  });
  assert.ok(p.events.some((e) => e.kind === "saved" && e.id === 1));
});

test("typing not yet sent goes at once when the page sends anything else", () => {
  const p = page();
  p.engine(create(1, b("abc")));
  p.box(1);
  p.type(1, "abcd");
  p.pads.sendTyping();
  assert.equal(p.sent.length, 1);
  p.frame();
  assert.equal(p.sent.length, 1, "nothing left for the frame");
});
