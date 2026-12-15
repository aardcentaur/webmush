// Copyright (c) 2026 aardcentaur
// SPDX-License-Identifier: MIT

// The notepad functions through the real VM, core and store, against what
// MUSHclient's methods_notepad.cpp and TextDocument.cpp do: finding by title,
// making, appending and replacing, the edit control's limit, the window's
// place, colours, fonts, read-only, the save methods, saving (and the
// store's refusals), closing with and without the question, every return
// value; the send-to targets as the core asks for them; what the page is
// told, batched.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { NotepadChange, NotepadMessage } from "../protocol/notepads.ts";
import { NOTEPAD_TEXT_LIMIT } from "../protocol/notepads.ts";
import type { Storage } from "./api/storage.ts";
import { bytes, text } from "./script/bytes.ts";
import { createNotepadRegistry, notepadFromCore, worldLook } from "./script/functions/notepads.ts";
import { type TestWorld, testWorld, worldXml } from "./script/world-testing.test.ts";
import { ENOSPC, fail } from "./storage/errors.ts";
import { createStorageRegistry } from "./storage/registry.ts";
import { NotepadStore } from "./worker-notepads.ts";

interface Rig {
  readonly w: TestWorld;
  readonly store: NotepadStore;
  readonly posted: NotepadMessage[];
  /** Every change sent so far, after running the loop. */
  changes(): NotepadChange[];
  /** Runs Lua in the world's state, returning its values. */
  lua(source: string): unknown[];
  /** The store the notepads save in (a test may make it refuse). */
  storage: Storage;
}

async function rig(o: { asker?: "scripted" | "none"; world?: () => number } = {}): Promise<Rig> {
  const posted: NotepadMessage[] = [];
  let r: Rig | null = null;
  const store = new NotepadStore({
    post: (m) => posted.push(m),
    later: (run) => r?.w.loop.post(run),
    storage: () => r?.storage ?? null,
    defaultPlace: () => ({ left: 0, top: 0, width: 800, height: 600 }),
    log: () => {},
    openWorld: () => (o.world ?? (() => 1))(),
  });
  const w = await testWorld({
    files: { "worlds\\w.mcl": worldXml({}) },
    worldFile: "worlds\\w.mcl",
    ...(o.asker === undefined ? {} : { asker: o.asker }),
    setup: {
      sessionRegistries: (parts) => [
        createNotepadRegistry({ book: store, world: o.world ?? (() => 1) }),
        createStorageRegistry({ storage: parts.session.storage as Storage }),
      ],
    },
  });
  // The core's send-to targets reach the notepads as the worker routes them.
  w.output.notepad = (mode, title, t) =>
    notepadFromCore(
      store,
      (o.world ?? (() => 1))(),
      worldLook(w.core.model.options),
      mode,
      title,
      t,
    );
  r = {
    w,
    store,
    posted,
    storage: w.storage,
    changes() {
      w.loop.run();
      return posted.flatMap((m) => m.changes);
    },
    lua: (source) => w.lua(null, source),
  };
  return r;
}

/** The last properties the page was given for a notepad. */
function props(r: Rig, id: number) {
  const all = r
    .changes()
    .filter((c) => c.id === id && (c.op === "create" || c.op === "properties")) as Extract<
    NotepadChange,
    { op: "create" | "properties" }
  >[];
  const p = all.at(-1)?.properties;
  assert.ok(p, `no properties for ${id}`);
  return p;
}

test("SendToNotepad makes a new notepad every time; titles are found first made, any case", async () => {
  const r = await rig();
  assert.deepEqual(r.lua(`return SendToNotepad ("Notes", "one ", 2, " ", true)`), [true]);
  assert.deepEqual(r.lua(`return SendToNotepad ("notes", "second")`), [true]);
  assert.deepEqual(r.lua(`return GetNotepadText ("NOTES"), GetNotepadLength ("Notes")`), [
    "one 2 true",
    10,
  ]);
  const list = r.lua(`local t = GetNotepadList () return #t, t[1], t[2]`);
  assert.deepEqual(list, [2, "Notes", "notes"]);
  const made = r.changes().filter((c) => c.op === "create");
  assert.deepEqual(
    made.map((c) => [c.id, text(c.title), text(c.text), c.front]),
    [
      [1, "Notes", "one 2 true", true],
      [2, "notes", "second", true],
    ],
  );
  // Made with text, a notepad is changed; in the world's input font and colours.
  const first = props(r, 1);
  assert.equal(first.modified, true);
  assert.equal(text(first.font.name), "FixedSys");
  assert.equal(first.font.size, 12);
  assert.equal(first.textColour, 0);
  assert.equal(first.backColour, 0xffffff);
  assert.equal(first.related, true);
  assert.deepEqual(first.place, { left: 0, top: 0, width: 800, height: 600 });
  // An empty notepad is not changed.
  r.lua(`SendToNotepad ("Empty", "")`);
  assert.equal(props(r, 3).modified, false);
  // Only ASCII letters are compared without regard to case.
  r.lua(`SendToNotepad ("\\201t\\233", "accents")`);
  assert.deepEqual(
    r.lua(`return GetNotepadLength ("\\233t\\233"), GetNotepadLength ("\\201T\\233")`),
    [0, 7],
  );
});

test("the getters with no such notepad: empty text, 0, nil list, no position", async () => {
  const r = await rig();
  assert.deepEqual(
    r.lua(`return GetNotepadText ("x"), GetNotepadLength ("x"), GetNotepadList ()`),
    ["", 0, null],
  );
  assert.deepEqual(r.lua(`return select ("#", GetNotepadWindowPosition ("x"))`), [0]);
  assert.deepEqual(r.lua(`return GetNotepadList (true)`), [null]);
  assert.deepEqual(r.lua(`return ActivateNotepad ("x"), MoveNotepadWindow ("x", 1, 2, 3, 4)`), [
    false,
    false,
  ]);
  assert.deepEqual(
    r.lua(`return NotepadColour ("x", "red", "blue"), NotepadFont ("x", "Arial", 9, 0),
      NotepadReadOnly ("x"), NotepadSaveMethod ("x", 1), SaveNotepad ("x", "a.txt"),
      CloseNotepad ("x")`),
    [0, 0, 0, 0, 0, 0],
  );
  // Bad arguments are refused as MUSHclient's checks refuse them.
  assert.throws(() => r.lua(`GetNotepadText ()`), /bad argument #1 to 'GetNotepadText'/);
  assert.throws(() => r.lua(`MoveNotepadWindow ("x", 1, 2, 3)`), /bad argument #5/);
});

test("AppendToNotepad and ReplaceNotepad find or make, keep text as given, and the page gets one append per turn", async () => {
  const r = await rig();
  assert.deepEqual(r.lua(`return AppendToNotepad ("Log", "a\\r\\n", 1)`), [true]);
  // A notepad made by appending stays behind.
  const made = r.changes().find((c) => c.op === "create");
  assert.ok(made !== undefined && made.op === "create");
  assert.equal(made.front, false);
  r.posted.length = 0;
  r.lua(`for i = 1, 100 do AppendToNotepad ("log", i, "\\n") end`);
  const appends = r.changes().filter((c) => c.op === "append");
  assert.equal(appends.length, 1, "a hundred appends in one turn are sent as one");
  const all = r.lua(`return GetNotepadText ("Log")`)[0] as string;
  assert.ok(all.startsWith("a\r\n11\n2\n3\n"), "no line endings changed");
  assert.equal(appends[0]?.op === "append" ? text(appends[0].text) : "", all.slice(4));
  assert.equal(appends[0]?.op === "append" ? appends[0].revision : 0, 101);
  // ReplaceNotepad's Lua wrapper returns nothing.
  assert.deepEqual(r.lua(`return select ("#", ReplaceNotepad ("LOG", "new ", "text"))`), [0]);
  assert.deepEqual(r.lua(`return GetNotepadText ("log")`), ["new text"]);
  r.lua(`ReplaceNotepad ("Fresh", "made")`);
  assert.deepEqual(r.lua(`return GetNotepadText ("Fresh")`), ["made"]);
  const last = r
    .changes()
    .filter((c) => c.op === "replace")
    .at(-1);
  assert.ok(last !== undefined && last.op === "replace");
  assert.equal(last.revision, 102);
});

test("the edit control's limit cuts appends and replacements, not the text a notepad is made with", async () => {
  const r = await rig();
  r.lua(`SendToNotepad ("Big", string.rep ("x", ${NOTEPAD_TEXT_LIMIT - 3}))`);
  r.lua(`AppendToNotepad ("Big", "abcdef")`);
  assert.deepEqual(r.lua(`return GetNotepadLength ("Big")`), [NOTEPAD_TEXT_LIMIT]);
  assert.deepEqual(r.lua(`return GetNotepadText ("Big"):sub (-4)`), ["xabc"]);
  r.lua(`AppendToNotepad ("Big", "more")`);
  assert.deepEqual(r.lua(`return GetNotepadLength ("Big")`), [NOTEPAD_TEXT_LIMIT]);
  r.lua(`ReplaceNotepad ("Big", string.rep ("y", ${NOTEPAD_TEXT_LIMIT + 10}))`);
  assert.deepEqual(r.lua(`return GetNotepadLength ("Big")`), [NOTEPAD_TEXT_LIMIT]);
  r.lua(`SendToNotepad ("Huge", string.rep ("z", ${NOTEPAD_TEXT_LIMIT + 10}))`);
  assert.deepEqual(r.lua(`return GetNotepadLength ("Huge")`), [NOTEPAD_TEXT_LIMIT + 10]);
});

test("ActivateNotepad brings it to the front with the keyboard; the window's place is kept", async () => {
  const r = await rig();
  r.lua(`AppendToNotepad ("A", "x")`);
  assert.deepEqual(r.lua(`return ActivateNotepad ("a")`), [true]);
  assert.deepEqual(
    r.changes().filter((c) => c.op === "activate"),
    [{ op: "activate", id: 1, focus: true }],
  );
  assert.deepEqual(
    r.lua(`local p = GetNotepadWindowPosition ("A") return p.left, p.top, p.width, p.height`),
    [0, 0, 800, 600],
  );
  assert.deepEqual(r.lua(`return MoveNotepadWindow ("A", 10, -20, 300.9, 200)`), [true]);
  assert.deepEqual(
    r.lua(`local p = GetNotepadWindowPosition ("A") return p.left, p.top, p.width, p.height`),
    [10, -20, 300, 200],
  );
  assert.deepEqual(props(r, 1).place, { left: 10, top: -20, width: 300, height: 200 });
});

test("NotepadColour, NotepadFont, NotepadReadOnly and NotepadSaveMethod", async () => {
  const r = await rig();
  r.lua(`AppendToNotepad ("P", "x")`);
  assert.deepEqual(r.lua(`return NotepadColour ("P", "red", "#102030")`), [1]);
  let p = props(r, 1);
  assert.equal(p.textColour, 0x0000ff);
  assert.equal(p.backColour, 0x302010);
  // An unknown name refuses the pair and changes nothing.
  assert.deepEqual(r.lua(`return NotepadColour ("P", "blue", "nosuchcolour")`), [0]);
  assert.equal(props(r, 1).textColour, 0x0000ff);
  // An empty name passes and keeps that colour.
  assert.deepEqual(r.lua(`return NotepadColour ("P", "", " Green ")`), [1]);
  p = props(r, 1);
  assert.equal(p.textColour, 0x0000ff);
  assert.equal(p.backColour, 0x008000);

  assert.deepEqual(r.lua(`return NotepadFont ("P", "Courier New", 14, 1 + 4, 2)`), [1]);
  p = props(r, 1);
  assert.deepEqual(
    [text(p.font.name), p.font.size, p.font.weight, p.font.italic],
    ["Courier New", 14, 700, false],
  );
  assert.deepEqual([p.font.underline, p.font.strikeout, p.font.charset], [true, false, 2]);
  // An empty name and a size of 0 keep those; the style bits and charset are set anew.
  assert.deepEqual(r.lua(`return NotepadFont ("P", "", 0, 2 + 8)`), [1]);
  p = props(r, 1);
  assert.deepEqual(
    [text(p.font.name), p.font.size, p.font.weight, p.font.italic, p.font.underline],
    ["Courier New", 14, 400, true, false],
  );
  assert.deepEqual([p.font.strikeout, p.font.charset], [true, 0]);

  assert.deepEqual(r.lua(`return NotepadReadOnly ("P")`), [1]);
  assert.equal(props(r, 1).readOnly, true);
  assert.deepEqual(r.lua(`return NotepadReadOnly ("P", false)`), [1]);
  assert.equal(props(r, 1).readOnly, false);

  assert.equal(props(r, 1).asksToSave, true);
  assert.deepEqual(r.lua(`return NotepadSaveMethod ("P", 2)`), [1]);
  assert.equal(props(r, 1).asksToSave, false);
  assert.deepEqual(r.lua(`return NotepadSaveMethod ("P", 3), NotepadSaveMethod ("P", -1)`), [0, 0]);
  assert.deepEqual(r.lua(`return NotepadSaveMethod ("P", 1)`), [1]);
  assert.equal(props(r, 1).asksToSave, true);
});

test("SaveNotepad writes the bytes as they are; replace makes the file its path; the store's refusals give 0", async () => {
  const r = await rig();
  r.lua(`SendToNotepad ("Save me", "line 1\\r\\nline 2\\n\\255")`);
  assert.deepEqual(r.lua(`return SaveNotepad ("Save me", "copy.txt")`), [1]);
  const copy = r.storage.readFile("C:\\MUSHclient\\copy.txt");
  assert.ok(copy instanceof Uint8Array);
  assert.equal(text(copy), "line 1\r\nline 2\n\xff");
  let p = props(r, 1);
  assert.equal(p.modified, false, "saved: unchanged");
  assert.equal(p.path, null, "a copy does not become its path");
  // Relative to the folder a script made current.
  r.lua(`ChangeDir ("worlds")`);
  assert.deepEqual(r.lua(`return SaveNotepad ("Save me", "mine.txt", true)`), [1]);
  p = props(r, 1);
  assert.equal(text(p.path ?? new Uint8Array()), "C:\\MUSHclient\\worlds\\mine.txt");
  assert.ok(r.storage.readFile("C:\\MUSHclient\\worlds\\mine.txt") instanceof Uint8Array);
  // A name Windows does not allow: 0, and the page is told why in plain words.
  r.posted.length = 0;
  assert.deepEqual(r.lua(`return SaveNotepad ("Save me", "bad<name>.txt")`), [0]);
  const saved = r.changes().filter((c) => c.op === "saved");
  assert.equal(saved.length, 1);
  assert.ok(saved[0]?.op === "saved");
  assert.match(saved[0].problem ?? "", /cannot be used as a name/);
  // The browser's storage full.
  r.storage = new Proxy(r.storage, {
    get: (t, k) =>
      k === "writeFile"
        ? () => fail(ENOSPC, "no room")
        : (t as unknown as Record<string | symbol, unknown>)[k as string] instanceof Function
          ? (t as unknown as Record<string, (...a: unknown[]) => unknown>)[k as string]!.bind(t)
          : (t as unknown as Record<string | symbol, unknown>)[k as string],
  });
  r.lua(`AppendToNotepad ("Save me", "!")`);
  assert.deepEqual(r.lua(`return SaveNotepad ("Save me", "full.txt", true)`), [0]);
  const full = r
    .changes()
    .filter((c) => c.op === "saved")
    .at(-1);
  assert.ok(full?.op === "saved");
  assert.equal(full.problem, "The browser's storage for this site is full.");
  assert.equal(props(r, 1).modified, true, "not saved: still changed");
});

test("SaveNotepad with no file name asks for one, as MFC's save dialog does", async () => {
  const r = await rig();
  r.lua(`SendToNotepad ("Alias: a/b", "text")`);
  r.w.asker.answers.push({ status: "answered", value: bytes("picked.txt") });
  assert.deepEqual(r.lua(`return SaveNotepad ("Alias: a/b", "", true)`), [1]);
  const asked = r.w.asker.asked.at(-1)?.request;
  assert.ok(asked?.type === "file");
  assert.equal(text(asked.title), "Save As");
  assert.equal(text(asked.defaultName), "Alias-a-b", "the title made a file name");
  assert.equal(asked.save, true);
  assert.ok(r.storage.readFile("picked.txt") instanceof Uint8Array);
  // Dismissed: nothing saved.
  r.w.asker.answers.push({ status: "cancelled" });
  assert.deepEqual(r.lua(`return SaveNotepad ("Alias: a/b", "")`), [0]);
  const copy = r.w.asker.asked.at(-1)?.request;
  assert.ok(copy?.type === "file");
  assert.equal(text(copy.title), "Save a Copy As");
  assert.equal(text(copy.defaultName), "C:\\MUSHclient\\picked.txt", "its path, once it has one");
});

test("CloseNotepad: at once without the question; with it, Yes, No and Cancel as MUSHclient's", async () => {
  const r = await rig();
  const yes = { status: "answered" as const, value: bytes("yes") };
  const no = { status: "answered" as const, value: bytes("no") };
  const cancel = { status: "answered" as const, value: bytes("cancel") };
  // No question asked: closed, changes discarded.
  r.lua(`SendToNotepad ("A", "changed")`);
  assert.deepEqual(r.lua(`return CloseNotepad ("A")`), [1]);
  assert.deepEqual(r.lua(`return GetNotepadList ()`), [null]);
  assert.equal(r.w.asker.asked.length, 0);
  // Unchanged, or empty: closes without asking.
  r.lua(`SendToNotepad ("B", "")`);
  r.lua(`AppendToNotepad ("B", "")`);
  assert.deepEqual(r.lua(`return CloseNotepad ("B", true)`), [1]);
  r.lua(`SendToNotepad ("C", "x") SaveNotepad ("C", "c.txt")`);
  assert.deepEqual(r.lua(`return CloseNotepad ("C", true)`), [1]);
  assert.equal(r.w.asker.asked.length, 0);
  // Changed: the question.
  r.lua(`SendToNotepad ("Trigger: d", "x")`);
  r.w.asker.answers.push(cancel);
  assert.deepEqual(r.lua(`return CloseNotepad ("Trigger: d", true)`), [0]);
  const q = r.w.asker.asked.at(-1)?.request;
  assert.ok(q?.type === "msgbox");
  assert.equal(text(q.message), "Save changes to Trigger-d?");
  assert.equal(q.buttons, "yesnocancel");
  assert.equal(q.icon, "question");
  r.w.asker.answers.push({ status: "cancelled" });
  assert.deepEqual(r.lua(`return CloseNotepad ("Trigger: d", true)`), [0], "dismissed: Cancel");
  assert.deepEqual(r.lua(`return #GetNotepadList ()`), [1]);
  r.w.asker.answers.push(no);
  assert.deepEqual(r.lua(`return CloseNotepad ("Trigger: d", true)`), [1]);
  assert.deepEqual(r.lua(`return GetNotepadList ()`), [null]);
  // Yes with no path: the save dialog; dismissed keeps it open.
  r.lua(`SendToNotepad ("E", "keep")`);
  r.w.asker.answers.push(yes, { status: "cancelled" });
  assert.deepEqual(r.lua(`return CloseNotepad ("E", true)`), [0]);
  r.w.asker.answers.push(yes, { status: "answered", value: bytes("e.txt") });
  assert.deepEqual(r.lua(`return CloseNotepad ("E", true)`), [1]);
  assert.equal(text(r.storage.readFile("e.txt") as Uint8Array), "keep");
  // Yes with a path: saved there without a dialog.
  r.lua(
    `SendToNotepad ("F", "one") SaveNotepad ("F", "f.txt", true) AppendToNotepad ("F", " two")`,
  );
  const before = r.w.asker.asked.length;
  r.w.asker.answers.push(yes);
  assert.deepEqual(r.lua(`return CloseNotepad ("F", true)`), [1]);
  assert.equal(r.w.asker.asked.length, before + 1, "only the question");
  assert.equal(text(r.storage.readFile("f.txt") as Uint8Array), "one two");
});

test("save methods: 1 asks as 0 does; 2 never asks; packet debugging's notepad asks only under 1", async () => {
  const r = await rig();
  const no = { status: "answered" as const, value: bytes("no") };
  r.lua(`SendToNotepad ("M", "x") NotepadSaveMethod ("M", 1)`);
  r.w.asker.answers.push(no);
  assert.deepEqual(r.lua(`return CloseNotepad ("M", true)`), [1]);
  assert.equal(r.w.asker.asked.length, 1);
  r.lua(`SendToNotepad ("N", "x") NotepadSaveMethod ("N", 2)`);
  assert.deepEqual(r.lua(`return CloseNotepad ("N", true)`), [1]);
  assert.equal(r.w.asker.asked.length, 1);
  // Packet debugging appends under its own title.
  notepadFromCore(
    r.store,
    1,
    worldLook(r.w.core.model.options),
    "append",
    "Packet debug - Test World",
    "dump\r\n",
  );
  assert.equal(props(r, 3).asksToSave, false);
  assert.deepEqual(r.lua(`return CloseNotepad ("Packet debug - Test World", true)`), [1]);
  assert.equal(r.w.asker.asked.length, 1);
  notepadFromCore(r.store, 1, worldLook(r.w.core.model.options), "append", "Packet debug - X", "d");
  r.lua(`NotepadSaveMethod ("Packet debug - X", 1)`);
  r.w.asker.answers.push(no);
  assert.deepEqual(r.lua(`return CloseNotepad ("Packet debug - X", true)`), [1]);
  assert.equal(r.w.asker.asked.length, 2);
});

test("closing with the question in a page without shared memory raises, as the other asking functions do", async () => {
  const r = await rig({ asker: "none" });
  r.lua(`SendToNotepad ("Q", "x")`);
  assert.throws(() => r.lua(`CloseNotepad ("Q", true)`), /CloseNotepad cannot wait for the player/);
  assert.deepEqual(r.lua(`return CloseNotepad ("Q", false)`), [1]);
});

test("a stopped question stops the script", async () => {
  const r = await rig();
  r.lua(`SendToNotepad ("S", "x")`);
  r.w.asker.answers.push({ status: "stopped" });
  const out = r.w.core.runAs(null, () =>
    r.w.scripts.run(null, `CloseNotepad ("S", true) Note ("after")`, "=test"),
  );
  assert.equal(out.kind, "stopped");
  assert.deepEqual(r.lua(`return #GetNotepadList ()`), [1], "still open");
});

test("send-to targets 4, 5 and 7 from a trigger, an alias and a timer", async () => {
  const r = await rig();
  r.w.lua(
    null,
    `
    AddTriggerEx ("t4", "^new (.*)$", "%1", 1 + 32, -1, 0, "", "", 4, 100)
    AddTriggerEx ("t5", "^add (.*)$", "%1", 1 + 32, -1, 0, "", "", 5, 100)
    AddTriggerEx ("t7", "^set (.*)$", "%1", 1 + 32, -1, 0, "", "", 7, 100)
    AddAlias ("a5", "jot *", "%1", 1 + 1024, "")
    SetAliasOption ("a5", "send_to", 5)
    AddTimer ("tick", 0, 0, 1, "tock", 1 + 32 + 1024, "")
    SetTimerOption ("tick", "send_to", 5)
  `,
  );
  r.w.lua(null, `Simulate ("new one\\r\\nnew two\\r\\nadd a\\r\\nadd b\\r\\nset c\\r\\n")`);
  r.w.loop.run();
  r.w.type("jot hello");
  r.w.loop.advance(1100);
  const list = r.lua(`local t = GetNotepadList () return table.concat (t, "|")`);
  assert.deepEqual(list, ["Trigger: t4|Trigger: t4|Trigger: t5|Trigger: t7|Alias: a5|Timer: tick"]);
  assert.deepEqual(r.lua(`return GetNotepadText ("Trigger: t4")`), ["one\r\n"]);
  assert.deepEqual(r.lua(`return GetNotepadText ("Trigger: t5")`), ["a\r\nb\r\n"]);
  assert.deepEqual(r.lua(`return GetNotepadText ("Trigger: t7")`), ["c\r\n"]);
  assert.deepEqual(r.lua(`return GetNotepadText ("Alias: a5")`), ["hello\r\n"]);
  assert.match(r.lua(`return GetNotepadText ("Timer: tick")`)[0] as string, /^(tock\r\n)+$/);
  const made = r
    .changes()
    .filter((c) => c.op === "create")
    .map((c) => (c.op === "create" ? c.front : null));
  // A new notepad (4) comes to the front; one made by appending (5) or replacing (7) stays behind.
  assert.deepEqual(made, [true, true, false, false, false, false]);
});
